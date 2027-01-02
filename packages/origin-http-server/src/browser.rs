use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::io::SeekFrom;
use std::sync::Mutex;
use std::time::Duration;

use axum::extract::ws::{Message as WsMessage, WebSocket, WebSocketUpgrade};
use axum::extract::{DefaultBodyLimit, Path, Query, State};
use axum::http::{header::CACHE_CONTROL, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Json, Response};
use axum::routing::{get, post};
use axum::{Extension, Router};
use futures_util::{SinkExt, StreamExt};
use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::time::{interval, timeout, MissedTickBehavior};
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message as TungMessage;
use tracing::warn;

use crate::auth::OriginClaims;
use crate::browser_host::BrowserHostReady;
use crate::error::OriginError;
use crate::routes::AppState;

#[derive(Debug, Deserialize)]
pub(crate) struct BrowserTargetPathParams {
    pub(crate) page_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BrowserPagesQuery {
    #[serde(default)]
    include_placeholder: bool,
}

#[derive(Clone, Debug, Deserialize)]
pub(crate) struct BrowserCdpTargetDescriptor {
    pub(crate) id: String,
    #[serde(rename = "type")]
    target_type: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    url: String,
    #[serde(rename = "webSocketDebuggerUrl", default)]
    pub(crate) websocket_debugger_url: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct BrowserPageResponse {
    id: String,
    url: String,
    host: String,
    label: String,
    title: Option<String>,
    /// The tab is still on its way to `url` (see [`browser_page_loading`]):
    /// Studio says Octo is opening the site there, not reading it. Always
    /// listed, so Studio can tell it from a list that does not say.
    loading: bool,
    is_active: bool,
    can_go_back: bool,
    can_go_forward: bool,
    /// "agent" on one of the tabs Octo opened in the running turn, or that an
    /// earlier run left open: shown with Octo's badge to every viewer. Absent
    /// on a person's tab.
    #[serde(skip_serializing_if = "Option::is_none")]
    opened_by: Option<&'static str>,
    /// A tab of Octo's that a person kept open past the end of the turn.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    kept: bool,
    /// The number one of Octo's tabs was opened with, which it keeps while it
    /// is open: Studio, prompts and Octo all call it "Octo's tab <number>".
    #[serde(skip_serializing_if = "Option::is_none")]
    agent_tab_number: Option<u64>,
    /// One of Octo's tabs that an earlier run left open (badged, with no
    /// number): Octo is not reading it, and Keep tab makes it an ordinary tab.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    leftover: bool,
    /// The run that left this ordinary tab open as its chat's page: the tab
    /// of its own Octo read in last. Studio shows it as that chat's page.
    #[serde(skip_serializing_if = "Option::is_none")]
    left_by_run: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct BrowserPagesResponse {
    pages: Vec<BrowserPageResponse>,
    active_page_id: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct BrowserCapabilitiesResponse {
    version: u8,
    approval_modes: [&'static str; 2],
    viewer_kinds: Vec<&'static str>,
    preferred_viewer: &'static str,
    viewport_only: bool,
    rfb: BrowserRfbCapabilitiesResponse,
    #[serde(skip_serializing_if = "Option::is_none")]
    webrtc: Option<crate::browser_webrtc::BrowserWebRtcCapabilities>,
    controls: BrowserControlsResponse,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct BrowserRfbCapabilitiesResponse {
    /// Fixed Chromium/X11 device scale for this runtime. The viewer must use
    /// the same multiplier when it requests an RFB desktop resize so page CSS
    /// geometry and input coordinates remain aligned.
    render_scale: f64,
    /// Hard ceiling for a remotely requested framebuffer. The client preserves
    /// aspect ratio when it needs to fit a larger local surface under this cap.
    max_framebuffer_pixels: u64,
    /// `/browser/vnc/view` serves a view-only RFB lane to anyone with
    /// `browser.view`, so a person who does not drive still sees the page.
    view_only: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct BrowserControlsResponse {
    navigate: bool,
    history: bool,
    reload: bool,
    focus_page: bool,
    /// `POST /browser/pages/new` opens a blank tab (a chat's own tab).
    new_page: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct BrowserNewPageResponse {
    id: String,
}

#[derive(Debug, Deserialize)]
struct BrowserCdpVersion {
    #[serde(rename = "webSocketDebuggerUrl")]
    websocket_debugger_url: String,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "lowercase")]
enum BrowserPageCommandAction {
    Navigate,
    Back,
    Forward,
    Reload,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BrowserPageCommandRequest {
    action: BrowserPageCommandAction,
    url: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
struct BrowserNavigationState {
    can_go_back: bool,
    can_go_forward: bool,
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct BrowserNavigationHistory {
    current_index: usize,
    entry_ids: Vec<i64>,
}

#[derive(Debug, Deserialize)]
struct BrowserActionsQuery {
    /// Byte offset returned as `cursor` from the previous poll. The actions log
    /// is append-only, so the offset is a naturally monotonic, cross-process
    /// tail cursor.
    since: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct BrowserActionResponse {
    seq: u64,
    ts: i64,
    /// Exact CDP target that produced the action. Older logs may be unscoped;
    /// viewers must not attribute those events to their selected page.
    page_id: Option<String>,
    #[serde(rename = "type")]
    action_type: String,
    label: String,
    url: Option<String>,
    x: Option<f64>,
    y: Option<f64>,
    viewport_w: Option<f64>,
    viewport_h: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    human_input_request: Option<BrowserHumanInputRequest>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BrowserHumanInputRequest {
    version: u8,
    handoff_id: String,
    run_id: String,
    initiator_user_id: String,
    browser_page_id: String,
    origin: String,
    created_at_ms: u64,
    expires_at_ms: u64,
    /// `cookies` on a pause on a cookie notice the browser could not decline,
    /// whose buttons the person answers; none on a pause on fields.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    kind: Option<String>,
    fields: Vec<BrowserHumanInputField>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct BrowserHumanInputField {
    label: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct BrowserActionsResponse {
    actions: Vec<BrowserActionResponse>,
    cursor: u64,
}

/// Cap the events returned in one poll so a long session can't return a huge
/// backlog; the UI only ever shows the most recent handful.
const BROWSER_ACTIONS_MAX_RETURNED: usize = 200;
const BROWSER_ACTIONS_READ_WINDOW_BYTES: usize = 256 * 1024;
const BROWSER_ACTION_LABEL_MAX_BYTES: usize = 1024;
const BROWSER_ACTION_URL_MAX_BYTES: usize = 16 * 1024;
const BROWSER_ACTION_PAGE_ID_MAX_BYTES: usize = 256;
/// Browser CDP lives on loopback, so a command taking longer than this is a
/// broken browser/session. Keep every websocket operation bounded instead of
/// tying up an origin request indefinitely.
const BROWSER_CDP_COMMAND_TIMEOUT: Duration = Duration::from_secs(2);
const BROWSER_CDP_LIST_BODY_MAX_BYTES: usize = 1024 * 1024;
const BROWSER_CDP_ACTIVATE_BODY_MAX_BYTES: usize = 64 * 1024;
const BROWSER_CDP_VERSION_BODY_MAX_BYTES: usize = 64 * 1024;
/// A new blank tab is refused once the browser has this many: a tab per chat,
/// and Octo's own few, stay well below it.
const BROWSER_NEW_PAGE_MAX_PAGES: usize = 24;
/// `409` codes for a refused new tab, so Studio can say which in plain words.
const BROWSER_NEW_PAGE_IN_USE_CODE: &str = "browser_in_use";
const BROWSER_NEW_PAGE_LIMIT_CODE: &str = "browser_tab_limit";
const BROWSER_CDP_ERROR_PREVIEW_MAX_BYTES: usize = 2048;
const BROWSER_CDP_TARGET_MAX_COUNT: usize = 128;
const BROWSER_CDP_TARGET_TITLE_MAX_BYTES: usize = 1024;
const BROWSER_CDP_TARGET_URL_MAX_BYTES: usize = 32 * 1024;
const BROWSER_NAVIGATION_URL_MAX_BYTES: usize = 8 * 1024;
const BROWSER_PAGE_COMMAND_BODY_LIMIT_BYTES: usize = 12 * 1024;
const BROWSER_PAGE_CAPTURE_BODY_LIMIT_BYTES: usize = 1024;
const BROWSER_APPROVAL_DECISION_BODY_LIMIT_BYTES: usize = 4 * 1024;
const BROWSER_WEBRTC_OFFER_BODY_LIMIT_BYTES: usize = 256 * 1024;
const DEFAULT_BROWSER_RFB_RENDER_SCALE: f64 = 1.0;
const MAX_BROWSER_RFB_RENDER_SCALE: f64 = 2.0;
const DEFAULT_BROWSER_RFB_MAX_FRAMEBUFFER_PIXELS: u64 = 8_294_400; // 3840 × 2160
const MIN_BROWSER_RFB_MAX_FRAMEBUFFER_PIXELS: u64 = 921_600; // 1280 × 720
const MAX_BROWSER_RFB_MAX_FRAMEBUFFER_PIXELS: u64 = 16_777_216; // 4096 × 4096

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct BrowserActionsReadPlan {
    start: u64,
    length: usize,
    discard_initial_partial_line: bool,
}

/// Metadata and observation-only browser endpoints. These never send input to
/// Chromium and are safe to expose to a `browser.view` grant.
pub fn view_routes() -> Router<AppState> {
    Router::new()
        .route("/browser/capabilities", get(handle_browser_capabilities))
        .route(
            "/browser/host",
            get(crate::browser_host::handle_browser_host),
        )
        .route("/browser/pages", get(handle_browser_pages))
        // RFB for a person who does not drive: the pixels only, every input
        // message dropped on the way in (`browser_rfb_view`).
        .route(
            "/browser/vnc/view",
            get(crate::browser_rfb_view::handle_vnc_view_ws),
        )
        .route("/browser/actions", get(handle_browser_actions))
        .route(
            "/browser/approval/pending",
            get(crate::browser_approval::handle_pending_approval),
        )
        .route(
            "/browser/collaboration",
            get(crate::browser_collaboration::handle_collaboration_ws),
        )
        .route(
            "/browser/screencast",
            get(crate::browser_screencast::handle_browser_screencast_ws),
        )
        .route(
            "/browser/webrtc/offer",
            post(crate::browser_webrtc::handle_offer)
                .layer(DefaultBodyLimit::max(BROWSER_WEBRTC_OFFER_BODY_LIMIT_BYTES)),
        )
}

/// Browser endpoints that mutate the active page or inject input. They require
/// `browser.control`, independently of workspace write access.
pub fn control_routes() -> Router<AppState> {
    Router::new()
        .route(
            "/browser/host/start",
            post(crate::browser_host::handle_browser_host_start).layer(DefaultBodyLimit::max(
                crate::browser_host::BROWSER_HOST_START_BODY_LIMIT_BYTES,
            )),
        )
        .route(
            "/browser/input",
            get(crate::browser_screencast::handle_browser_input_ws),
        )
        // A chat's own tab: one blank tab, opened behind the one on screen.
        .route("/browser/pages/new", post(handle_open_browser_page))
        .route(
            "/browser/pages/:page_id/focus",
            post(handle_focus_browser_page),
        )
        .route(
            "/browser/pages/:page_id/command",
            post(handle_browser_page_command)
                .layer(DefaultBodyLimit::max(BROWSER_PAGE_COMMAND_BODY_LIMIT_BYTES)),
        )
        // Send page to Octo: one read of one page, for the person who asks.
        // It sends no input, but page text is more than the pixels a viewer
        // sees and it goes into a chat message, so it needs control.
        .route(
            "/browser/pages/:page_id/capture",
            post(crate::browser_page_capture::handle_browser_page_capture)
                .layer(DefaultBodyLimit::max(BROWSER_PAGE_CAPTURE_BODY_LIMIT_BYTES)),
        )
        // Keep tab: one of Octo's tabs stays open when the turn ends.
        .route(
            "/browser/pages/:page_id/keep",
            post(crate::browser_approval::handle_keep_agent_tab),
        )
        // A Stop ended the turn that paused on the person's fields: the
        // outlines that pause drew come off the page.
        .route(
            "/browser/pages/:page_id/end-pause",
            post(handle_end_browser_human_input).layer(DefaultBodyLimit::max(
                BROWSER_HUMAN_INPUT_END_BODY_LIMIT_BYTES,
            )),
        )
        .route(
            "/browser/approval/decision",
            post(crate::browser_approval::handle_approval_decision).layer(DefaultBodyLimit::max(
                BROWSER_APPROVAL_DECISION_BODY_LIMIT_BYTES,
            )),
        )
}

/// RFB multiplexes pixels and raw input on one stream, so the lane that
/// passes the client's bytes through stays driver-exclusive. Everyone else
/// watches on `/browser/vnc/view`, which reads the client's half of the
/// protocol and drops its input. CDP screencast and WebRTC are observation
/// routes; their bounded input is separately lease-gated.
pub fn interactive_transport_routes() -> Router<AppState> {
    Router::new().route("/browser/vnc", get(handle_vnc_ws))
}

const BROWSER_HUMAN_INPUT_END_BODY_LIMIT_BYTES: usize = 256;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BrowserHumanInputEndRequest {
    handoff_id: String,
}

/// Takes a pause's outlines off the page: each highlighted control gets back
/// the outline it had, unless the page has changed it since. The same steps
/// as the browser tools' own `clearHumanInputHighlights`
/// (runtime-agent `assets/shared-browser-cli.js`), which runs them before a
/// page is next read; a test holds the two together. It reads nothing of the
/// page and answers nothing.
const CLEAR_HUMAN_INPUT_HIGHLIGHTS_SCRIPT: &str = r#"(() => {
    const key = "__instafyHumanInputHighlights";
    const records = Array.isArray(globalThis[key]) ? globalThis[key].slice(0, 8) : [];
    for (const record of records) {
      if (!(record?.element instanceof HTMLElement)) continue;
      if (record.cue instanceof HTMLElement && record.cue.inert) record.cue.remove();
      if (record.element.style.outline === record.appliedOutline) record.element.style.outline = typeof record.outline === "string" ? record.outline : "";
      if (record.element.style.outlineOffset === "3px") record.element.style.outlineOffset = typeof record.offset === "string" ? record.offset : "";
    }
    globalThis[key] = [];
  })()"#;

/// Whether `handoff_id` is the pause this page waits on, and `user_id` the
/// person it asked: the page's newest pause in the browser's own log, with no
/// reading of the page or move to another since (either took the outlines
/// off already, and the page may be a later turn's by then). Never an older
/// pause, another person's, or another page's.
fn pause_is_the_pages_latest(
    actions: &[BrowserActionResponse],
    page_id: &str,
    handoff_id: &str,
    user_id: &str,
) -> bool {
    let on_page = |action: &&BrowserActionResponse| action.page_id.as_deref() == Some(page_id);
    let Some(latest) = actions
        .iter()
        .rposition(|action| on_page(&action) && action.action_type == "human_input")
    else {
        return false;
    };
    let asked = actions[latest]
        .human_input_request
        .as_ref()
        .is_some_and(|request| {
            request.handoff_id == handoff_id && request.initiator_user_id == user_id
        });
    asked
        && !actions[latest + 1..]
            .iter()
            .filter(on_page)
            .any(|action| matches!(action.action_type.as_str(), "navigate" | "nav_result"))
}

async fn clear_human_input_highlights(websocket_url: &str) -> Result<(), OriginError> {
    send_browser_cdp_command(
        websocket_url,
        "Runtime.evaluate",
        serde_json::json!({
            "expression": CLEAR_HUMAN_INPUT_HIGHLIGHTS_SCRIPT,
            "silent": true,
            "returnByValue": false,
            "awaitPromise": false,
            "userGesture": false
        }),
    )
    .await
    .map(|_| ())
}

fn browser_actions_file_path() -> String {
    std::env::var("INSTAFY_BROWSER_ACTIONS_FILE")
        .unwrap_or_else(|_| "/tmp/instafy/playwright/actions.jsonl".to_string())
}

fn truncate_utf8_bytes(value: &str, max_bytes: usize) -> String {
    if value.len() <= max_bytes {
        return value.to_string();
    }
    let mut end = max_bytes.min(value.len());
    while end > 0 && !value.is_char_boundary(end) {
        end -= 1;
    }
    value[..end].to_string()
}

fn parse_browser_action_line(line: &str) -> Option<BrowserActionResponse> {
    let value = serde_json::from_str::<JsonValue>(line.trim()).ok()?;
    let action_type = value.get("type").and_then(JsonValue::as_str)?.to_string();
    if action_type.is_empty() {
        return None;
    }
    // Reject invalid IDs instead of truncating/normalizing them into the
    // identity of a different target. Unscoped legacy events remain readable.
    let page_id = value
        .get("pageId")
        .and_then(JsonValue::as_str)
        .filter(|id| valid_browser_action_page_id(id))
        .map(str::to_string);
    let human_input_request = if action_type == "human_input" {
        let request = serde_json::from_value::<BrowserHumanInputRequest>(
            value.get("humanInputRequest")?.clone(),
        )
        .ok()?;
        if !valid_browser_human_input_request(&request)
            || page_id.as_deref() != Some(request.browser_page_id.as_str())
        {
            return None;
        }
        Some(request)
    } else {
        None
    };
    Some(BrowserActionResponse {
        seq: value.get("seq").and_then(JsonValue::as_u64).unwrap_or(0),
        ts: value.get("ts").and_then(JsonValue::as_i64).unwrap_or(0),
        page_id,
        action_type,
        label: value
            .get("label")
            .and_then(JsonValue::as_str)
            .map(|label| truncate_utf8_bytes(label, BROWSER_ACTION_LABEL_MAX_BYTES))
            .unwrap_or_default(),
        url: value
            .get("url")
            .and_then(JsonValue::as_str)
            .map(|url| truncate_utf8_bytes(url, BROWSER_ACTION_URL_MAX_BYTES)),
        x: value.get("x").and_then(JsonValue::as_f64),
        y: value.get("y").and_then(JsonValue::as_f64),
        viewport_w: value.get("viewportW").and_then(JsonValue::as_f64),
        viewport_h: value.get("viewportH").and_then(JsonValue::as_f64),
        human_input_request,
    })
}

fn valid_browser_action_page_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= BROWSER_ACTION_PAGE_ID_MAX_BYTES
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn valid_browser_human_input_request(request: &BrowserHumanInputRequest) -> bool {
    let canonical_uuid = |value: &str| {
        uuid::Uuid::parse_str(value)
            .map(|id| id.to_string() == value)
            .unwrap_or(false)
    };
    let valid_origin = reqwest::Url::parse(&request.origin)
        .map(|url| {
            matches!(url.scheme(), "http" | "https")
                && url.username().is_empty()
                && url.password().is_none()
                && url.origin().ascii_serialization() == request.origin
        })
        .unwrap_or(false);
    request.version == 1
        && canonical_uuid(&request.handoff_id)
        && canonical_uuid(&request.run_id)
        && canonical_uuid(&request.initiator_user_id)
        && valid_browser_action_page_id(&request.browser_page_id)
        && request.origin.len() <= 512
        && valid_origin
        && request.created_at_ms > 0
        && request.expires_at_ms <= 9_007_199_254_740_991
        && request.expires_at_ms > request.created_at_ms
        && request.expires_at_ms - request.created_at_ms <= 600_000
        && request.kind.as_deref().is_none_or(|kind| kind == "cookies")
        && !request.fields.is_empty()
        && request.fields.len() <= 8
        && request.fields.iter().all(|field| {
            !field.label.trim().is_empty()
                && field.label.len() <= 80
                && !field.label.chars().any(char::is_control)
        })
}

fn browser_actions_read_plan(file_len: u64, since: u64) -> BrowserActionsReadPlan {
    // `since` past the end means the log was truncated/rotated (new session) —
    // reset to the start so the client re-syncs instead of missing everything.
    let logical_start = if since > file_len { 0 } else { since };
    let bounded_floor = file_len.saturating_sub(BROWSER_ACTIONS_READ_WINDOW_BYTES as u64);
    let start = logical_start.max(bounded_floor);
    BrowserActionsReadPlan {
        start,
        length: file_len
            .saturating_sub(start)
            .min(BROWSER_ACTIONS_READ_WINDOW_BYTES as u64) as usize,
        discard_initial_partial_line: start > logical_start,
    }
}

fn tail_browser_actions(
    bytes: &[u8],
    absolute_start: u64,
    discard_initial_partial_line: bool,
) -> BrowserActionsResponse {
    let (discarded, slice) = if discard_initial_partial_line {
        match bytes.iter().position(|&byte| byte == b'\n') {
            Some(index) => (index + 1, &bytes[index + 1..]),
            None => {
                return BrowserActionsResponse {
                    actions: Vec::new(),
                    cursor: absolute_start,
                };
            }
        }
    } else {
        (0, bytes)
    };
    // Only consume through the last newline. A trailing line with no newline is a
    // torn read while the agent is mid-append; leaving it (and not advancing the
    // cursor past it) means it is retried on the next poll instead of being
    // permanently skipped. Newlines are ASCII, so this is always a valid UTF-8
    // boundary regardless of where `start` fell.
    let consumed = match slice.iter().rposition(|&byte| byte == b'\n') {
        Some(index) => index + 1,
        None => 0,
    };
    let text = String::from_utf8_lossy(&slice[..consumed]);
    let mut actions: Vec<BrowserActionResponse> =
        text.lines().filter_map(parse_browser_action_line).collect();
    if actions.len() > BROWSER_ACTIONS_MAX_RETURNED {
        actions.drain(0..actions.len() - BROWSER_ACTIONS_MAX_RETURNED);
    }
    BrowserActionsResponse {
        actions,
        cursor: absolute_start + discarded as u64 + consumed as u64,
    }
}

async fn read_browser_actions(path: &str, since: u64) -> std::io::Result<BrowserActionsResponse> {
    let mut file = tokio::fs::File::open(path).await?;
    let file_len = file.metadata().await?.len();
    let plan = browser_actions_read_plan(file_len, since);
    if plan.start > 0 {
        file.seek(SeekFrom::Start(plan.start)).await?;
    }
    let mut bytes = Vec::with_capacity(plan.length);
    file.take(plan.length as u64)
        .read_to_end(&mut bytes)
        .await?;
    Ok(tail_browser_actions(
        &bytes,
        plan.start,
        plan.discard_initial_partial_line,
    ))
}

fn normalize_vnc_host(raw: Option<String>) -> String {
    let host = raw
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "127.0.0.1".to_string());
    let lowered = host.to_ascii_lowercase();
    if lowered == "host.docker.internal"
        || lowered == "0.0.0.0"
        || lowered == "::"
        || lowered == "[::]"
    {
        // Browser sessions run in the same runtime container as origin-http-server.
        // Treat host-gateway / wildcard host values as a misconfiguration and force loopback.
        return "127.0.0.1".to_string();
    }
    host
}

pub(crate) fn resolve_vnc_target() -> (String, u16) {
    let host = normalize_vnc_host(std::env::var("INSTAFY_VNC_HOST").ok());
    let port = std::env::var("INSTAFY_VNC_PORT")
        .ok()
        .and_then(|raw| raw.trim().parse::<u16>().ok())
        .filter(|value| *value > 0)
        .unwrap_or(5900);
    (host, port)
}

async fn handle_vnc_ws(
    _ready: BrowserHostReady,
    State(state): State<AppState>,
    Extension(claims): Extension<OriginClaims>,
    ws: WebSocketUpgrade,
) -> Result<Response, OriginError> {
    state
        .browser_collaboration
        .assert_human_control(&claims)
        .await?;
    let pixel_admission = state.browser_collaboration.admit_pixel_stream(&claims)?;
    let (host, port) = resolve_vnc_target();
    Ok(ws.on_upgrade(move |socket| {
        bridge_vnc_ws(socket, host, port, state, claims, pixel_admission)
    }))
}

fn resolve_browser_cdp_base_url() -> String {
    let port = std::env::var("INSTAFY_PLAYWRIGHT_CDP_PORT")
        .ok()
        .and_then(|raw| raw.trim().parse::<u16>().ok())
        .filter(|value| *value > 0)
        .unwrap_or(9223);
    format!("http://127.0.0.1:{port}")
}

async fn read_bounded_http_body(
    mut response: reqwest::Response,
    max_bytes: usize,
    context: &str,
) -> Result<Vec<u8>, OriginError> {
    if response
        .content_length()
        .is_some_and(|length| length > max_bytes as u64)
    {
        return Err(OriginError::unavailable(format!(
            "{context} response exceeds {max_bytes} bytes"
        )));
    }

    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|error| {
        OriginError::unavailable(format!("failed to read {context} response: {error}"))
    })? {
        if body.len().saturating_add(chunk.len()) > max_bytes {
            return Err(OriginError::unavailable(format!(
                "{context} response exceeds {max_bytes} bytes"
            )));
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

fn bounded_error_preview(body: &[u8]) -> String {
    let preview_len = body.len().min(BROWSER_CDP_ERROR_PREVIEW_MAX_BYTES);
    let preview = String::from_utf8_lossy(&body[..preview_len]);
    if body.len() > preview_len {
        format!("{preview}…")
    } else {
        preview.into_owned()
    }
}

fn browser_capabilities(
    viewport_only: bool,
    cdp_screencast_enabled: bool,
    webrtc: Option<crate::browser_webrtc::BrowserWebRtcCapabilities>,
    requested_preferred_viewer: Option<&str>,
) -> BrowserCapabilitiesResponse {
    let mut viewer_kinds = Vec::with_capacity(3);
    if webrtc.is_some() {
        viewer_kinds.push("webrtc");
    }
    if cdp_screencast_enabled {
        viewer_kinds.push("cdp-screencast");
    }
    viewer_kinds.push("rfb");
    let preferred_viewer = requested_preferred_viewer
        .map(|value| value.trim().to_ascii_lowercase())
        .and_then(|value| match value.as_str() {
            "webrtc" if viewer_kinds.contains(&"webrtc") => Some("webrtc"),
            "cdp-screencast" if viewer_kinds.contains(&"cdp-screencast") => Some("cdp-screencast"),
            "rfb" => Some("rfb"),
            _ => None,
        })
        .unwrap_or(viewer_kinds[0]);
    BrowserCapabilitiesResponse {
        version: 2,
        approval_modes: ["ask", "routine"],
        viewer_kinds,
        preferred_viewer,
        viewport_only,
        rfb: BrowserRfbCapabilitiesResponse {
            render_scale: browser_rfb_render_scale(),
            max_framebuffer_pixels: browser_rfb_max_framebuffer_pixels(),
            view_only: true,
        },
        webrtc,
        controls: BrowserControlsResponse {
            navigate: true,
            history: true,
            reload: true,
            focus_page: true,
            new_page: true,
        },
    }
}

fn browser_rfb_render_scale() -> f64 {
    std::env::var("INSTAFY_BROWSER_RENDER_SCALE")
        .ok()
        .and_then(|value| value.parse::<f64>().ok())
        .filter(|value| value.is_finite())
        .map(|value| {
            value.clamp(
                DEFAULT_BROWSER_RFB_RENDER_SCALE,
                MAX_BROWSER_RFB_RENDER_SCALE,
            )
        })
        .unwrap_or(DEFAULT_BROWSER_RFB_RENDER_SCALE)
}

fn browser_rfb_max_framebuffer_pixels() -> u64 {
    std::env::var("INSTAFY_BROWSER_MAX_FRAMEBUFFER_PIXELS")
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .map(|value| {
            value.clamp(
                MIN_BROWSER_RFB_MAX_FRAMEBUFFER_PIXELS,
                MAX_BROWSER_RFB_MAX_FRAMEBUFFER_PIXELS,
            )
        })
        .unwrap_or(DEFAULT_BROWSER_RFB_MAX_FRAMEBUFFER_PIXELS)
}

async fn handle_browser_capabilities(headers: HeaderMap) -> Response {
    let requested_preferred_viewer = std::env::var("INSTAFY_BROWSER_PREFERRED_VIEWER").ok();
    (
        [(CACHE_CONTROL, "no-store")],
        Json(browser_capabilities(
            std::env::var("INSTAFY_BROWSER_VIEWPORT_ONLY")
                .ok()
                .as_deref()
                == Some("1"),
            crate::browser_screencast::browser_screencast_enabled(),
            crate::browser_webrtc::capabilities_for_headers(&headers),
            requested_preferred_viewer.as_deref(),
        )),
    )
        .into_response()
}

/// A page's title, or None when it names nothing: a bare media type, or a
/// blank tab's address. While a blank tab loads its first page, DevTools
/// lists the new address with the blank tab's title ("about:blank") until
/// the page arrives, so the tab is named by the site it is opening.
fn normalize_browser_page_title(raw: &str) -> Option<String> {
    let normalized = raw.trim().replace('\n', " ");
    let collapsed = normalized
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .trim()
        .trim_matches('.')
        .to_string();
    if collapsed.is_empty() || is_bare_media_type(&collapsed) || is_blank_page_address(&collapsed) {
        return None;
    }
    Some(collapsed)
}

/// A title as the page set it. DevTools' `/json/list` writes each title
/// escaped for HTML (`&` as `&amp;`, and `<`, `>`, `"` and `'` likewise), and
/// a title is shown as text, never as markup, so the escapes are read back
/// once: "Laptops &amp; PCs" is "Laptops & PCs".
fn devtools_list_title(raw: &str) -> String {
    const ESCAPES: [(&str, char); 5] = [
        ("&amp;", '&'),
        ("&lt;", '<'),
        ("&gt;", '>'),
        ("&quot;", '"'),
        ("&#39;", '\''),
    ];
    let mut title = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(at) = rest.find('&') {
        title.push_str(&rest[..at]);
        rest = &rest[at..];
        match ESCAPES.iter().find(|(escape, _)| rest.starts_with(escape)) {
            Some((escape, character)) => {
                title.push(*character);
                rest = &rest[escape.len()..];
            }
            None => {
                title.push('&');
                rest = &rest[1..];
            }
        }
    }
    title.push_str(rest);
    title
}

/// A title that is only a media type ("image/svg+xml"), as an image or svg
/// shown on its own can leave: it names nothing, so the tab is named by its
/// site instead (`@instafy/browser-action-policy`'s `isPlaceholderName`).
/// Software writes the type in lower case, so a title that joins two words
/// with a slash ("Audio/Video") stays a title.
fn is_bare_media_type(title: &str) -> bool {
    let essence = title.split(';').next().unwrap_or_default().trim();
    let Some((kind, subtype)) = essence.split_once('/') else {
        return false;
    };
    const KINDS: [&str; 8] = [
        "image",
        "video",
        "audio",
        "application",
        "text",
        "font",
        "model",
        "multipart",
    ];
    KINDS.contains(&kind)
        && subtype
            .chars()
            .next()
            .is_some_and(|first| first.is_ascii_alphanumeric())
        && subtype
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || ".+-".contains(character))
}

fn normalize_browser_page_host(url: &str) -> String {
    reqwest::Url::parse(url)
        .ok()
        .and_then(|parsed| {
            parsed
                .host_str()
                .map(|value| value.trim().to_ascii_lowercase())
        })
        .map(|host| host.trim_start_matches("www.").to_string())
        .unwrap_or_default()
}

fn derive_browser_page_label(title: Option<&str>, host: &str, url: &str) -> String {
    let trimmed_title = title.unwrap_or("").trim();
    if !trimmed_title.is_empty() {
        for separator in [" | ", " — ", " – ", " - ", " · "] {
            if let Some((prefix, _)) = trimmed_title.split_once(separator) {
                let candidate = prefix.trim();
                if (3..=48).contains(&candidate.len()) {
                    return candidate.to_string();
                }
            }
        }
        if let Some((prefix, _)) = trimmed_title.split_once(',') {
            let candidate = prefix.trim();
            if (3..=40).contains(&candidate.len()) {
                return candidate.to_string();
            }
        }
        return trimmed_title.to_string();
    }

    if !host.is_empty() {
        return host.to_string();
    }

    let normalized_url = url.trim();
    if normalized_url.eq_ignore_ascii_case("about:blank") {
        return "New tab".to_string();
    }
    if normalized_url.is_empty() {
        return "Browser page".to_string();
    }
    normalized_url.to_string()
}

/// The address of a tab that shows no page yet: a blank or new tab.
fn is_blank_page_address(address: &str) -> bool {
    matches!(
        address.trim().to_ascii_lowercase().as_str(),
        "" | "about:blank" | "chrome://newtab/" | "chrome://new-tab-page/" | "edge://newtab/"
    )
}

fn browser_target_is_placeholder(target: &BrowserCdpTargetDescriptor) -> bool {
    is_blank_page_address(&target.url)
}

/// Whether a tab is still on its way to the address it lists: its listed
/// title is the page it is leaving (`still_loading`, see
/// [`pages_still_loading`]), or the blank tab's ("about:blank", or none),
/// which DevTools keeps until the first page arrives. A page that has arrived
/// lists a title of its own: its `<title>`, its address when it has none, or
/// a bare media type when it is an image or svg shown on its own. That last
/// one names nothing, so the page has no `title`, but it is not loading.
fn browser_page_loading(
    target: &BrowserCdpTargetDescriptor,
    still_loading: &HashSet<String>,
) -> bool {
    !browser_target_is_placeholder(target)
        && (still_loading.contains(&target.id) || is_blank_page_address(&target.title))
}

fn filter_browser_page_targets(
    mut targets: Vec<BrowserCdpTargetDescriptor>,
    include_placeholder: bool,
) -> Vec<BrowserCdpTargetDescriptor> {
    if include_placeholder {
        return targets;
    }

    let has_real_page = targets
        .iter()
        .any(|target| !browser_target_is_placeholder(target));
    if has_real_page {
        targets.retain(|target| !browser_target_is_placeholder(target));
        targets
    } else {
        Vec::new()
    }
}

fn normalize_browser_cdp_targets(
    targets: Vec<BrowserCdpTargetDescriptor>,
) -> Vec<BrowserCdpTargetDescriptor> {
    targets
        .into_iter()
        .filter(|target| target.target_type == "page")
        .take(BROWSER_CDP_TARGET_MAX_COUNT)
        .map(|mut target| {
            target.title = truncate_utf8_bytes(
                &devtools_list_title(&target.title),
                BROWSER_CDP_TARGET_TITLE_MAX_BYTES,
            );
            target.url = truncate_utf8_bytes(&target.url, BROWSER_CDP_TARGET_URL_MAX_BYTES);
            target
        })
        .collect()
}

pub(crate) async fn fetch_browser_cdp_targets(
    state: &AppState,
) -> Result<Vec<BrowserCdpTargetDescriptor>, OriginError> {
    let url = format!("{}/json/list", resolve_browser_cdp_base_url());
    timeout(BROWSER_CDP_COMMAND_TIMEOUT, async {
        let response = state.http_client.get(url).send().await.map_err(|error| {
            OriginError::unavailable(format!("browser cdp unavailable: {error}"))
        })?;
        let status = response.status();
        let body = read_bounded_http_body(
            response,
            BROWSER_CDP_LIST_BODY_MAX_BYTES,
            "browser cdp list",
        )
        .await?;
        if !status.is_success() {
            return Err(OriginError::unavailable(format!(
                "browser cdp list unavailable ({status}): {}",
                bounded_error_preview(&body)
            )));
        }

        let targets =
            serde_json::from_slice::<Vec<BrowserCdpTargetDescriptor>>(&body).map_err(|error| {
                OriginError::unavailable(format!("invalid browser cdp list: {error}"))
            })?;
        Ok(normalize_browser_cdp_targets(targets))
    })
    .await
    .map_err(|_| OriginError::unavailable("browser cdp list timed out"))?
}

async fn send_browser_cdp_command(
    websocket_url: &str,
    method: &'static str,
    params: JsonValue,
) -> Result<JsonValue, OriginError> {
    timeout(BROWSER_CDP_COMMAND_TIMEOUT, async {
        let (mut socket, _response) = connect_async(websocket_url).await.map_err(|error| {
            OriginError::unavailable(format!("browser cdp connection failed: {error}"))
        })?;
        let command = serde_json::json!({
            "id": 1,
            "method": method,
            "params": params,
        });

        socket
            .send(TungMessage::Text(command.to_string()))
            .await
            .map_err(|error| {
                OriginError::unavailable(format!("browser cdp command failed: {error}"))
            })?;

        while let Some(message) = socket.next().await {
            let message = message.map_err(|error| {
                OriginError::unavailable(format!("browser cdp response failed: {error}"))
            })?;
            let payload = match message {
                TungMessage::Text(text) => serde_json::from_str::<JsonValue>(&text).ok(),
                TungMessage::Binary(bytes) => serde_json::from_slice::<JsonValue>(&bytes).ok(),
                TungMessage::Ping(payload) => {
                    socket
                        .send(TungMessage::Pong(payload))
                        .await
                        .map_err(|error| {
                            OriginError::unavailable(format!("browser cdp pong failed: {error}"))
                        })?;
                    None
                }
                TungMessage::Close(_) => break,
                _ => None,
            };
            let Some(payload) = payload else {
                continue;
            };
            if payload.get("id").and_then(JsonValue::as_i64) != Some(1) {
                continue;
            }
            if let Some(error) = payload.get("error") {
                let message = error
                    .get("message")
                    .and_then(JsonValue::as_str)
                    .unwrap_or("unknown CDP error");
                return Err(OriginError::unavailable(format!(
                    "browser cdp rejected {method}: {message}"
                )));
            }
            return Ok(payload.get("result").cloned().unwrap_or(JsonValue::Null));
        }

        Err(OriginError::unavailable(
            "browser cdp closed before responding",
        ))
    })
    .await
    .map_err(|_| OriginError::unavailable("browser cdp command timed out"))?
}

async fn browser_target_has_focus(websocket_url: &str) -> Option<bool> {
    send_browser_cdp_command(
        websocket_url,
        "Runtime.evaluate",
        serde_json::json!({
            "expression": "document.hasFocus()",
            "returnByValue": true,
            "awaitPromise": false,
            "userGesture": false
        }),
    )
    .await
    .ok()?
    .get("result")
    .and_then(|result| result.get("value"))
    .and_then(JsonValue::as_bool)
}

async fn resolve_browser_active_page_id(targets: &[BrowserCdpTargetDescriptor]) -> Option<String> {
    // A user-controlled tab count must not multiply the per-command timeout
    // into an unbounded pages poll. Bound the entire focus scan as well.
    timeout(BROWSER_CDP_COMMAND_TIMEOUT, async {
        for target in targets {
            let websocket_url = target
                .websocket_debugger_url
                .as_deref()
                .unwrap_or("")
                .trim();
            if websocket_url.is_empty() {
                continue;
            }
            if browser_target_has_focus(websocket_url).await == Some(true) {
                return Some(target.id.clone());
            }
        }
        None
    })
    .await
    .ok()
    .flatten()
}

fn parse_browser_navigation_history(result: &JsonValue) -> Option<BrowserNavigationHistory> {
    let current_index = result.get("currentIndex")?.as_i64()?;
    let current_index = usize::try_from(current_index).ok()?;
    let entry_ids = result
        .get("entries")?
        .as_array()?
        .iter()
        .map(|entry| entry.get("id").and_then(JsonValue::as_i64))
        .collect::<Option<Vec<_>>>()?;
    if entry_ids.is_empty() || current_index >= entry_ids.len() {
        return None;
    }
    Some(BrowserNavigationHistory {
        current_index,
        entry_ids,
    })
}

fn browser_navigation_state(history: &BrowserNavigationHistory) -> BrowserNavigationState {
    BrowserNavigationState {
        can_go_back: history.current_index > 0,
        can_go_forward: history.current_index + 1 < history.entry_ids.len(),
    }
}

/// The address a tab shows now: its history's current entry. While a tab
/// loads another address, DevTools lists that one already, with the title of
/// the page the tab still shows.
async fn fetch_browser_shown_address(websocket_url: String) -> Option<String> {
    let result = send_browser_cdp_command(
        &websocket_url,
        "Page.getNavigationHistory",
        serde_json::json!({}),
    )
    .await
    .ok()?;
    let current = usize::try_from(result.get("currentIndex")?.as_i64()?).ok()?;
    result
        .get("entries")?
        .as_array()?
        .get(current)?
        .get("url")?
        .as_str()
        .map(|url| url.trim().to_string())
}

/// What the tab list last said of a page, and whether its title was the
/// listed address's own.
#[derive(Clone, Debug, PartialEq, Eq)]
struct ListedTitle {
    url: String,
    title: String,
    own: bool,
}

/// What `/browser/pages` last listed, by page id (see [`pages_still_loading`]).
static LISTED_TITLES: Lazy<Mutex<HashMap<String, ListedTitle>>> = Lazy::new(Default::default);

/// The pages whose listed title may be the page they are leaving, so they are
/// named by their site alone. While a tab loads another address, DevTools
/// lists that address with the title of the page the tab last showed
/// (Chromium keeps a tab's title until the new page arrives): "metrodoporto.pt"
/// next to the bookshop's title, for as long as the slow page takes. A page is
/// still loading while its listed address is not the one it shows
/// (`shown_address`, its history's current entry).
///
/// A page's history is read only when its address or title changed since the
/// last list confirmed its title, so a steady list opens no socket. The pages
/// are read together, each for at most `read_timeout`, so one busy tab does not
/// use up the time of the others. A page whose history could not be read in
/// that time keeps no title until a later list confirms it: a busy tab is often
/// the one still loading, and a title that is not confirmed may be the page it
/// is leaving. A page with no DevTools socket, or no title of its own to show,
/// keeps the title it has.
///
/// A tab whose new page arrives between the list and the read of its history
/// was listed with the title of the page it was leaving, and its history
/// already shows the new address. So once a read confirms a title, the tabs
/// are listed again (`relist`), and a title is the page's own only when its
/// tab still lists the same address and title. Otherwise, or when the tabs
/// cannot be listed again, it keeps no title until a later list confirms it.
async fn pages_still_loading<F, Fut, L, LFut>(
    targets: &[BrowserCdpTargetDescriptor],
    listed: &Mutex<HashMap<String, ListedTitle>>,
    shown_address: F,
    relist: L,
    read_timeout: Duration,
) -> HashSet<String>
where
    F: Fn(String) -> Fut,
    Fut: Future<Output = Option<String>>,
    L: FnOnce() -> LFut,
    LFut: Future<Output = Option<Vec<BrowserCdpTargetDescriptor>>>,
{
    let known = listed.lock().map(|known| known.clone()).unwrap_or_default();
    let mut reads = Vec::new();
    let mut seen = HashMap::new();
    for target in targets {
        let url = target.url.trim().to_string();
        let title = target.title.clone();
        let unchanged = known
            .get(&target.id)
            .is_some_and(|known| known.own && known.url == url && known.title == title);
        let websocket_url = target
            .websocket_debugger_url
            .as_deref()
            .map(str::trim)
            .filter(|websocket_url| !websocket_url.is_empty());
        match websocket_url {
            // A page with no title of its own to show has nothing to hide.
            Some(websocket_url) if !unchanged && normalize_browser_page_title(&title).is_some() => {
                let shown = shown_address(websocket_url.to_string());
                reads.push(async move {
                    let own = timeout(read_timeout, shown)
                        .await
                        .ok()
                        .flatten()
                        .is_some_and(|shown| shown == url);
                    (target.id.clone(), ListedTitle { url, title, own })
                });
            }
            _ => {
                seen.insert(
                    target.id.clone(),
                    ListedTitle {
                        url,
                        title,
                        own: true,
                    },
                );
            }
        }
    }
    let mut reads = futures_util::future::join_all(reads).await;
    if reads.iter().any(|(_, read)| read.own) {
        let now = relist().await;
        for (id, read) in reads.iter_mut().filter(|(_, read)| read.own) {
            read.own = now.as_ref().is_some_and(|now| {
                now.iter().any(|target| {
                    &target.id == id && target.url.trim() == read.url && target.title == read.title
                })
            });
        }
    }
    let mut loading = HashSet::new();
    for (id, read) in reads {
        if !read.own {
            loading.insert(id.clone());
        }
        seen.insert(id, read);
    }
    if let Ok(mut known) = listed.lock() {
        *known = seen;
    }
    loading
}

async fn fetch_browser_navigation_history(
    websocket_url: &str,
) -> Result<BrowserNavigationHistory, OriginError> {
    let result = send_browser_cdp_command(
        websocket_url,
        "Page.getNavigationHistory",
        serde_json::json!({}),
    )
    .await?;
    parse_browser_navigation_history(&result)
        .ok_or_else(|| OriginError::unavailable("invalid browser navigation history response"))
}

fn normalize_browser_navigation_url(raw: &str) -> Result<String, OriginError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(OriginError::bad_request("navigation url is required"));
    }
    if trimmed.len() > BROWSER_NAVIGATION_URL_MAX_BYTES {
        return Err(OriginError::bad_request("navigation url is too long"));
    }
    if trimmed.eq_ignore_ascii_case("about:blank") {
        return Ok("about:blank".to_string());
    }

    let parsed = reqwest::Url::parse(trimmed)
        .map_err(|_| OriginError::bad_request("navigation url is invalid"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(OriginError::bad_request(
            "navigation url must use http or https",
        ));
    }
    if parsed.host_str().is_none() {
        return Err(OriginError::bad_request(
            "navigation url must include a host",
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(OriginError::bad_request(
            "navigation url must not include credentials",
        ));
    }
    Ok(parsed.to_string())
}

fn validate_browser_page_command(
    command: &BrowserPageCommandRequest,
) -> Result<Option<String>, OriginError> {
    match command.action {
        BrowserPageCommandAction::Navigate => command
            .url
            .as_deref()
            .ok_or_else(|| OriginError::bad_request("navigation url is required"))
            .and_then(normalize_browser_navigation_url)
            .map(Some),
        BrowserPageCommandAction::Back
        | BrowserPageCommandAction::Forward
        | BrowserPageCommandAction::Reload => {
            if command.url.is_some() {
                return Err(OriginError::bad_request(
                    "url is only allowed for navigate commands",
                ));
            }
            Ok(None)
        }
    }
}

async fn handle_browser_pages(
    _ready: BrowserHostReady,
    State(state): State<AppState>,
    Query(query): Query<BrowserPagesQuery>,
) -> Result<Json<BrowserPagesResponse>, OriginError> {
    let targets = filter_browser_page_targets(
        fetch_browser_cdp_targets(&state).await?,
        query.include_placeholder,
    );

    let active_page_id = resolve_browser_active_page_id(&targets).await;
    let history_target_id = if targets.len() == 1 {
        targets.first().map(|target| target.id.clone())
    } else {
        active_page_id.clone()
    };
    // History is only needed for the page the toolbar controls. Avoid exposing
    // history entries and avoid opening a CDP socket for every background tab.
    let history_state = if let Some(target) = history_target_id.as_deref().and_then(|id| {
        targets
            .iter()
            .find(|target| target.id == id)
            .and_then(|target| target.websocket_debugger_url.as_deref())
    }) {
        fetch_browser_navigation_history(target)
            .await
            .ok()
            .map(|history| browser_navigation_state(&history))
            .unwrap_or_default()
    } else {
        BrowserNavigationState::default()
    };
    let agent_tabs = state
        .browser_collaboration
        .approval_bridge()
        .agent_tabs()
        .await;
    // A page still loading another address is named by the site it opens:
    // its listed title is the page it is leaving. Each page's read is bounded
    // like the focus scan, and a page not read in time keeps no title.
    let still_loading = pages_still_loading(
        &targets,
        &LISTED_TITLES,
        fetch_browser_shown_address,
        || async { fetch_browser_cdp_targets(&state).await.ok() },
        BROWSER_CDP_COMMAND_TIMEOUT,
    )
    .await;
    let pages = targets
        .into_iter()
        .map(|target| {
            let title = if still_loading.contains(&target.id) {
                None
            } else {
                normalize_browser_page_title(&target.title)
            };
            let loading = browser_page_loading(&target, &still_loading);
            let host = normalize_browser_page_host(&target.url);
            let has_history_state = history_target_id.as_deref() == Some(target.id.as_str());
            BrowserPageResponse {
                id: target.id.clone(),
                url: target.url.trim().to_string(),
                host: host.clone(),
                label: derive_browser_page_label(title.as_deref(), &host, &target.url),
                title,
                loading,
                is_active: active_page_id.as_deref() == Some(target.id.as_str()),
                can_go_back: has_history_state && history_state.can_go_back,
                can_go_forward: has_history_state && history_state.can_go_forward,
                opened_by: agent_tabs.tab_ids.contains(&target.id).then_some("agent"),
                kept: agent_tabs.kept.contains(&target.id),
                agent_tab_number: agent_tabs.number_of(&target.id),
                leftover: agent_tabs.is_leftover(&target.id),
                left_by_run: agent_tabs.left_by_run(&target.id).map(str::to_string),
            }
        })
        .collect();

    Ok(Json(BrowserPagesResponse {
        pages,
        active_page_id,
    }))
}

async fn handle_browser_actions(
    State(_state): State<AppState>,
    Query(query): Query<BrowserActionsQuery>,
) -> Result<Json<BrowserActionsResponse>, OriginError> {
    // Like /browser/pages, the source is a fixed container-local OS resource
    // (the agent's append-only actions log), not the per-project git workspace,
    // so no project/workspace/apply-lock plumbing is needed.
    let path = browser_actions_file_path();
    let since = query.since.unwrap_or(0);
    let response = match read_browser_actions(&path, since).await {
        Ok(response) => response,
        // No session/log yet — return an empty tail rather than an error.
        Err(_) => {
            return Ok(Json(BrowserActionsResponse {
                actions: Vec::new(),
                cursor: 0,
            }));
        }
    };
    Ok(Json(response))
}

async fn handle_focus_browser_page(
    _ready: BrowserHostReady,
    State(state): State<AppState>,
    Extension(claims): Extension<OriginClaims>,
    Path(params): Path<BrowserTargetPathParams>,
) -> Result<StatusCode, OriginError> {
    state
        .browser_collaboration
        .assert_human_control(&claims)
        .await?;
    let page_id = params.page_id.trim();
    if page_id.is_empty() {
        return Err(OriginError::bad_request("page id is required"));
    }

    let targets = fetch_browser_cdp_targets(&state).await?;
    if !targets.iter().any(|target| target.id == page_id) {
        return Err(OriginError::not_found("browser page not found"));
    }

    let url = format!(
        "{}/json/activate/{}",
        resolve_browser_cdp_base_url(),
        page_id
    );
    // Target discovery is asynchronous. Re-check the live owner immediately
    // before the activating request so a handoff during discovery cannot use
    // the old participant's authority.
    state
        .browser_collaboration
        .assert_human_control(&claims)
        .await?;
    timeout(BROWSER_CDP_COMMAND_TIMEOUT, async {
        let response = state.http_client.get(url).send().await.map_err(|error| {
            OriginError::unavailable(format!("failed to focus browser page: {error}"))
        })?;
        let status = response.status();
        let body = read_bounded_http_body(
            response,
            BROWSER_CDP_ACTIVATE_BODY_MAX_BYTES,
            "browser page focus",
        )
        .await?;
        if !status.is_success() {
            return Err(OriginError::unavailable(format!(
                "browser page focus unavailable ({status}): {}",
                bounded_error_preview(&body)
            )));
        }
        Ok(())
    })
    .await
    .map_err(|_| OriginError::unavailable("browser page focus timed out"))??;

    Ok(StatusCode::NO_CONTENT)
}

/// `POST /browser/pages/new`: one blank tab, for a chat whose browser turn has
/// no tab of its own yet. Instafy's browser is shared by the space's chats, so
/// Studio gives each chat a tab, and a turn never starts on a page another
/// chat left there. The tab opens behind the one on screen: whoever watches or
/// drives keeps their page, and Studio brings the new tab forward itself when
/// the person's view shows that chat. A blank page shows and sends nothing, so
/// opening one asks for `browser.control` and no approval. It is refused while
/// an agent run holds the browser (see [`new_browser_page_refusal`]), and at
/// the limit it takes the place of the tab used least recently (see
/// [`open_chat_browser_tab`]).
async fn handle_open_browser_page(
    _ready: BrowserHostReady,
    State(state): State<AppState>,
) -> Result<(StatusCode, Json<BrowserNewPageResponse>), OriginError> {
    let approvals = state.browser_collaboration.approval_bridge();
    if let Some(refusal) = new_browser_page_refusal(&approvals.read_agent_control().await) {
        return Err(refusal);
    }
    let pages = filter_browser_page_targets(fetch_browser_cdp_targets(&state).await?, true);
    let (active_page_id, agent_tab_ids) = if pages.len() >= BROWSER_NEW_PAGE_MAX_PAGES {
        (
            resolve_browser_active_page_id(&pages).await,
            approvals.agent_tabs().await.tab_ids,
        )
    } else {
        (None, Vec::new())
    };
    let id = open_chat_browser_tab(
        &state.http_client,
        &resolve_browser_cdp_base_url(),
        &pages,
        active_page_id.as_deref(),
        &agent_tab_ids,
    )
    .await?;
    Ok((StatusCode::CREATED, Json(BrowserNewPageResponse { id })))
}

/// Why a new blank tab is refused now, if it is: while an agent run holds the
/// browser (or its marker cannot be read). The run's step guard takes any page
/// that appears during a step for a window the step opened: it closes that
/// page and fails the step. A new tab then would end another chat's step, and
/// leave this chat's turn bound to a tab that is gone. Studio says the browser
/// is busy instead.
fn new_browser_page_refusal(
    agent_control: &crate::browser_approval::AgentControlMarkerObservation,
) -> Option<OriginError> {
    (!matches!(
        agent_control,
        crate::browser_approval::AgentControlMarkerObservation::Inactive
    ))
    .then(|| {
        OriginError::with_report(
            StatusCode::CONFLICT,
            BROWSER_NEW_PAGE_IN_USE_CODE,
            "Instafy's browser is busy with another task",
            serde_json::json!({}),
        )
    })
}

/// The tab used least recently, which makes room for a chat's new tab: the
/// browser lists its tabs by last use, newest first. Never the tab on screen,
/// the one used last, or one of Octo's (a kept or leftover one included).
fn least_recently_used_browser_page(
    pages: &[BrowserCdpTargetDescriptor],
    active_page_id: Option<&str>,
    agent_tab_ids: &[String],
) -> Option<String> {
    pages
        .iter()
        .skip(1)
        .rev()
        .find(|page| Some(page.id.as_str()) != active_page_id && !agent_tab_ids.contains(&page.id))
        .map(|page| page.id.clone())
}

/// The browser's own CDP endpoint, as `/json/version` names it, when it is a
/// plain loopback websocket on the CDP port Instafy's browser listens on.
fn browser_cdp_websocket_url(raw: &str, cdp_base_url: &str) -> Result<String, OriginError> {
    let refused = || OriginError::unavailable("browser cdp endpoint is not the local browser");
    let parsed = reqwest::Url::parse(raw.trim()).map_err(|_| refused())?;
    let base = reqwest::Url::parse(cdp_base_url).map_err(|_| refused())?;
    let host = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
    if parsed.scheme() != "ws"
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || !matches!(host.as_str(), "127.0.0.1" | "localhost" | "[::1]" | "::1")
        || parsed.port_or_known_default() != base.port_or_known_default()
        || !parsed.path().starts_with("/devtools/browser/")
    {
        return Err(refused());
    }
    Ok(parsed.to_string())
}

/// A chat's own tab: `about:blank` in a new tab of the browser at
/// `cdp_base_url`, behind the tab on screen; returns its target id. Once the
/// browser has [`BROWSER_NEW_PAGE_MAX_PAGES`] tabs, the tab used least
/// recently closes once the new one is open: each chat keeps a tab, nobody
/// closes one by hand, and the browser brings its tabs back when it starts
/// again under new ids no chat knows, so they would otherwise pile up until no
/// chat could get one. A chat whose tab closed gets a new one next time.
async fn open_chat_browser_tab(
    client: &reqwest::Client,
    cdp_base_url: &str,
    pages: &[BrowserCdpTargetDescriptor],
    active_page_id: Option<&str>,
    agent_tab_ids: &[String],
) -> Result<String, OriginError> {
    let make_room = if pages.len() >= BROWSER_NEW_PAGE_MAX_PAGES {
        Some(
            least_recently_used_browser_page(pages, active_page_id, agent_tab_ids).ok_or_else(
                || {
                    OriginError::with_report(
                        StatusCode::CONFLICT,
                        BROWSER_NEW_PAGE_LIMIT_CODE,
                        "Instafy's browser has too many tabs open to add another",
                        serde_json::json!({}),
                    )
                },
            )?,
        )
    } else {
        None
    };
    let version_url = format!("{cdp_base_url}/json/version");
    let browser_websocket = timeout(BROWSER_CDP_COMMAND_TIMEOUT, async {
        let response = client.get(version_url).send().await.map_err(|error| {
            OriginError::unavailable(format!("browser cdp unavailable: {error}"))
        })?;
        let status = response.status();
        let body = read_bounded_http_body(
            response,
            BROWSER_CDP_VERSION_BODY_MAX_BYTES,
            "browser cdp version",
        )
        .await?;
        if !status.is_success() {
            return Err(OriginError::unavailable(format!(
                "browser cdp version unavailable ({status}): {}",
                bounded_error_preview(&body)
            )));
        }
        serde_json::from_slice::<BrowserCdpVersion>(&body)
            .map(|version| version.websocket_debugger_url)
            .map_err(|error| {
                OriginError::unavailable(format!("invalid browser cdp version: {error}"))
            })
    })
    .await
    .map_err(|_| OriginError::unavailable("browser cdp version timed out"))??;
    let browser_websocket = browser_cdp_websocket_url(&browser_websocket, cdp_base_url)?;
    let created = send_browser_cdp_command(
        &browser_websocket,
        "Target.createTarget",
        serde_json::json!({ "url": "about:blank", "background": true }),
    )
    .await?;
    let id = created
        .get("targetId")
        .and_then(JsonValue::as_str)
        .map(str::trim)
        .unwrap_or_default();
    if !valid_browser_action_page_id(id) {
        return Err(OriginError::unavailable(
            "browser cdp opened a tab without a usable id",
        ));
    }
    if let Some(oldest) = make_room {
        // A tab that does not close leaves one more open, and the next new
        // tab tries again.
        if let Err(error) = send_browser_cdp_command(
            &browser_websocket,
            "Target.closeTarget",
            serde_json::json!({ "targetId": oldest }),
        )
        .await
        {
            warn!(%error, "Shared Browser could not close the tab used least recently");
        }
    }
    Ok(id.to_string())
}

fn browser_history_destination(
    history: &BrowserNavigationHistory,
    action: BrowserPageCommandAction,
) -> Option<i64> {
    let index = match action {
        BrowserPageCommandAction::Back => history.current_index.checked_sub(1)?,
        BrowserPageCommandAction::Forward => history.current_index.checked_add(1)?,
        _ => return None,
    };
    history.entry_ids.get(index).copied()
}

async fn handle_browser_page_command(
    _ready: BrowserHostReady,
    State(state): State<AppState>,
    Extension(claims): Extension<OriginClaims>,
    Path(params): Path<BrowserTargetPathParams>,
    Json(command): Json<BrowserPageCommandRequest>,
) -> Result<StatusCode, OriginError> {
    state
        .browser_collaboration
        .assert_human_control(&claims)
        .await?;
    let page_id = params.page_id.trim();
    if page_id.is_empty() {
        return Err(OriginError::bad_request("page id is required"));
    }
    let normalized_url = validate_browser_page_command(&command)?;

    let targets = fetch_browser_cdp_targets(&state).await?;
    let target = targets
        .iter()
        .find(|target| target.id == page_id)
        .ok_or_else(|| OriginError::not_found("browser page not found"))?;
    let websocket_url = target
        .websocket_debugger_url
        .as_deref()
        .map(str::trim)
        .filter(|url| !url.is_empty())
        .ok_or_else(|| OriginError::unavailable("browser page CDP endpoint is unavailable"))?;

    match command.action {
        BrowserPageCommandAction::Navigate => {
            let url = normalized_url
                .ok_or_else(|| OriginError::bad_request("navigation url is required"))?;
            state
                .browser_collaboration
                .assert_human_control(&claims)
                .await?;
            let result = send_browser_cdp_command(
                websocket_url,
                "Page.navigate",
                serde_json::json!({ "url": url }),
            )
            .await?;
            if let Some(error_text) = result
                .get("errorText")
                .and_then(JsonValue::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                return Err(OriginError::unavailable(format!(
                    "browser navigation failed: {error_text}"
                )));
            }
        }
        BrowserPageCommandAction::Back | BrowserPageCommandAction::Forward => {
            let history = fetch_browser_navigation_history(websocket_url).await?;
            let boundary_error = match command.action {
                BrowserPageCommandAction::Back => "browser page cannot go back",
                BrowserPageCommandAction::Forward => "browser page cannot go forward",
                _ => "browser page history command is invalid",
            };
            let entry_id = browser_history_destination(&history, command.action)
                .ok_or_else(|| OriginError::conflict(boundary_error))?;
            state
                .browser_collaboration
                .assert_human_control(&claims)
                .await?;
            send_browser_cdp_command(
                websocket_url,
                "Page.navigateToHistoryEntry",
                serde_json::json!({ "entryId": entry_id }),
            )
            .await?;
        }
        BrowserPageCommandAction::Reload => {
            state
                .browser_collaboration
                .assert_human_control(&claims)
                .await?;
            send_browser_cdp_command(
                websocket_url,
                "Page.reload",
                serde_json::json!({ "ignoreCache": false }),
            )
            .await?;
        }
    }

    Ok(StatusCode::NO_CONTENT)
}

/// `POST /browser/pages/:page_id/end-pause`: a Stop ended the turn that
/// paused on a person's fields or step, so the outlines that pause drew on
/// the page come off. The Stop itself went to the controller and stopped the
/// turn; this only puts the page's own outline styles back, sends it no
/// input, reads nothing of it and needs no approval. It asks for
/// `browser.control`, and acts only for the person the pause asked, on the
/// page's latest pause ([`pause_is_the_pages_latest`]): never another
/// person's pause, another page's, or one a later pause replaced.
async fn handle_end_browser_human_input(
    _ready: BrowserHostReady,
    State(state): State<AppState>,
    Extension(claims): Extension<OriginClaims>,
    Path(params): Path<BrowserTargetPathParams>,
    Json(request): Json<BrowserHumanInputEndRequest>,
) -> Result<StatusCode, OriginError> {
    let page_id = params.page_id.trim();
    if !valid_browser_action_page_id(page_id) {
        return Err(OriginError::bad_request("page id is required"));
    }
    let actions = read_browser_actions(&browser_actions_file_path(), 0)
        .await
        .map(|log| log.actions)
        .unwrap_or_default();
    if !pause_is_the_pages_latest(&actions, page_id, request.handoff_id.trim(), &claims.sub) {
        return Err(OriginError::conflict(
            "this page waits on no such pause of yours",
        ));
    }

    let targets = fetch_browser_cdp_targets(&state).await?;
    let websocket_url = targets
        .iter()
        .find(|target| target.id == page_id)
        .ok_or_else(|| OriginError::not_found("browser page not found"))?
        .websocket_debugger_url
        .as_deref()
        .map(str::trim)
        .filter(|url| !url.is_empty())
        .ok_or_else(|| OriginError::unavailable("browser page CDP endpoint is unavailable"))?;
    clear_human_input_highlights(websocket_url).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn bridge_vnc_ws(
    socket: WebSocket,
    host: String,
    port: u16,
    state: AppState,
    claims: OriginClaims,
    _pixel_admission: crate::browser_collaboration::PixelStreamAdmission,
) {
    let tcp = match TcpStream::connect((host.as_str(), port)).await {
        Ok(stream) => stream,
        Err(primary_error) => {
            // Fall back to loopback when INSTAFY_VNC_HOST is misconfigured.
            if host != "127.0.0.1" {
                match TcpStream::connect(("127.0.0.1", port)).await {
                    Ok(stream) => {
                        warn!(
                            ?primary_error,
                            original_host = %host,
                            fallback_host = "127.0.0.1",
                            port = port,
                            "failed to connect to configured VNC host; using loopback fallback"
                        );
                        stream
                    }
                    Err(fallback_error) => {
                        warn!(
                            ?primary_error,
                            ?fallback_error,
                            original_host = %host,
                            fallback_host = "127.0.0.1",
                            port = port,
                            "failed to connect to VNC target"
                        );
                        let _ = socket.close().await;
                        return;
                    }
                }
            } else {
                warn!(
                    ?primary_error,
                    host = %host,
                    port = port,
                    "failed to connect to VNC target"
                );
                let _ = socket.close().await;
                return;
            }
        }
    };

    if let Err(error) = tcp.set_nodelay(true) {
        warn!(?error, "failed to set TCP_NODELAY for VNC connection");
    }

    let (mut socket_sender, mut socket_receiver) = socket.split();
    let (mut tcp_reader, mut tcp_writer) = tcp.into_split();
    let mut tcp_buf = vec![0u8; 32 * 1024];
    let mut control_check = interval(Duration::from_secs(1));
    control_check.set_missed_tick_behavior(MissedTickBehavior::Skip);

    loop {
        tokio::select! {
            ws_message = socket_receiver.next() => {
                let Some(message_result) = ws_message else {
                    break;
                };
                match message_result {
                    Ok(WsMessage::Binary(data)) => {
                        match forward_vnc_client_packet(&mut tcp_writer, &data, || {
                            state.browser_collaboration.has_human_control(&claims)
                        })
                        .await
                        {
                            Ok(true) => {}
                            Ok(false) => break,
                            Err(error) => {
                                warn!(?error, "failed to write WebSocket data to VNC TCP stream");
                                break;
                            }
                        }
                    }
                    Ok(WsMessage::Text(_)) => {
                        // noVNC speaks binary; ignore text messages.
                    }
                    Ok(WsMessage::Ping(payload)) => {
                        let _ = socket_sender.send(WsMessage::Pong(payload)).await;
                    }
                    Ok(WsMessage::Pong(_)) => {}
                    Ok(WsMessage::Close(_)) => break,
                    Err(error) => {
                        warn!(?error, "WebSocket receive error");
                        break;
                    }
                }
            }
            tcp_read = tcp_reader.read(&mut tcp_buf) => {
                match tcp_read {
                    Ok(0) => break,
                    Ok(n) => {
                        if socket_sender.send(WsMessage::Binary(tcp_buf[..n].to_vec())).await.is_err() {
                            break;
                        }
                    }
                    Err(error) => {
                        warn!(?error, "failed to read from VNC TCP stream");
                        break;
                    }
                }
            }
            _ = control_check.tick() => {
                if !state.browser_collaboration.has_human_control(&claims).await {
                    break;
                }
            }
        }
    }

    let _ = socket_sender.send(WsMessage::Close(None)).await;
}

async fn forward_vnc_client_packet<W, Authorize, Authorization>(
    writer: &mut W,
    data: &[u8],
    authorize: Authorize,
) -> std::io::Result<bool>
where
    W: AsyncWrite + Unpin,
    Authorize: FnOnce() -> Authorization,
    Authorization: Future<Output = bool>,
{
    // The periodic check closes idle/stale bridges, but it is not an input
    // authorization boundary. Re-evaluate the exact live collaboration owner
    // immediately before forwarding every client-to-VNC packet.
    if !authorize().await {
        return Ok(false);
    }
    writer.write_all(data).await?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn vnc_client_packets_recheck_live_control_before_every_write() {
        let (mut writer, mut target) = tokio::io::duplex(64);

        assert!(
            forward_vnc_client_packet(&mut writer, b"allowed", || async { true })
                .await
                .expect("authorized write")
        );
        assert!(
            !forward_vnc_client_packet(&mut writer, b"blocked", || async { false })
                .await
                .expect("revoked write")
        );

        let mut allowed = [0_u8; 7];
        target
            .read_exact(&mut allowed)
            .await
            .expect("read authorized packet");
        assert_eq!(&allowed, b"allowed");
        let mut blocked = [0_u8; 7];
        assert!(
            timeout(Duration::from_millis(20), target.read_exact(&mut blocked))
                .await
                .is_err()
        );
    }

    async fn local_http_response(body: &[u8], include_content_length: bool) -> reqwest::Response {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .expect("bind local HTTP server");
        let address = listener.local_addr().expect("local server address");
        let body = body.to_vec();
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.expect("accept HTTP client");
            let mut request = [0u8; 2048];
            let _ = stream.read(&mut request).await;
            let headers = if include_content_length {
                format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                )
            } else {
                "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n".to_string()
            };
            stream
                .write_all(headers.as_bytes())
                .await
                .expect("write HTTP headers");
            stream.write_all(&body).await.expect("write HTTP body");
        });
        reqwest::Client::new()
            .get(format!("http://{address}/"))
            .send()
            .await
            .expect("request local HTTP server")
    }

    /// A browser's CDP port, as much of it as opening a tab uses: its
    /// `/json/version` names its own websocket, which answers
    /// `Target.createTarget`. Each command it receives is sent on `commands`.
    async fn fake_cdp_browser(
        target_id: &'static str,
    ) -> (String, tokio::sync::mpsc::UnboundedReceiver<JsonValue>) {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .expect("bind fake CDP");
        let port = listener.local_addr().expect("fake CDP address").port();
        let (commands, received) = tokio::sync::mpsc::unbounded_channel::<JsonValue>();
        let router = Router::new()
            .route(
                "/json/version",
                get(move || async move {
                    Json(serde_json::json!({
                        "Browser": "Chrome/140.0.0.0",
                        "webSocketDebuggerUrl": format!("ws://127.0.0.1:{port}/devtools/browser/fake"),
                    }))
                }),
            )
            .route(
                "/devtools/browser/fake",
                get(move |ws: WebSocketUpgrade| async move {
                    ws.on_upgrade(move |mut socket| async move {
                        while let Some(Ok(WsMessage::Text(text))) = socket.next().await {
                            let command: JsonValue =
                                serde_json::from_str(&text).expect("CDP command JSON");
                            let id = command["id"].clone();
                            let _ = commands.send(command);
                            let reply = serde_json::json!({ "id": id, "result": { "targetId": target_id } });
                            if socket.send(WsMessage::Text(reply.to_string())).await.is_err() {
                                break;
                            }
                        }
                    })
                }),
            );
        tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        (format!("http://127.0.0.1:{port}"), received)
    }

    /// Local drive, Oct 29: a new chat's browser turn started on the page
    /// another chat had left on screen. A chat's first browser turn now gets a
    /// blank tab of its own, opened behind the one on screen.
    #[tokio::test]
    async fn a_new_tab_opens_blank_behind_the_tab_on_screen() {
        let (cdp_base_url, mut commands) = fake_cdp_browser("NEW-TAB-1").await;
        let id = open_chat_browser_tab(&reqwest::Client::new(), &cdp_base_url, &[], None, &[])
            .await
            .expect("open a blank tab");
        assert_eq!(id, "NEW-TAB-1");
        let command = commands.recv().await.expect("one CDP command");
        assert_eq!(command["method"], "Target.createTarget");
        assert_eq!(
            command["params"],
            serde_json::json!({ "url": "about:blank", "background": true })
        );
    }

    #[tokio::test]
    async fn a_new_tab_without_a_usable_id_is_an_error() {
        let (cdp_base_url, _commands) = fake_cdp_browser("../NOT AN ID").await;
        assert!(
            open_chat_browser_tab(&reqwest::Client::new(), &cdp_base_url, &[], None, &[])
                .await
                .is_err()
        );
    }

    /// While Octo works in another chat's tab, a tab that appears during its
    /// step is closed as a window the step opened, and the step fails. So a
    /// new tab is refused then (also when the run's marker cannot be read),
    /// with a code Studio words plainly.
    #[tokio::test]
    async fn a_new_tab_waits_for_an_agent_run_to_let_go_of_the_browser() {
        use crate::browser_approval::{AgentControlMarker, AgentControlMarkerObservation};
        async fn refusal_body(refusal: Option<OriginError>) -> (StatusCode, JsonValue) {
            let response = refusal.expect("a refusal").into_response();
            let status = response.status();
            let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .expect("refusal body");
            (
                status,
                serde_json::from_slice(&bytes).expect("refusal JSON"),
            )
        }
        let marker = AgentControlMarker {
            version: 2,
            owner_id: "owner-1".to_string(),
            run_id: "run-1".to_string(),
            initiator_user_id: "user-1".to_string(),
            browser_page_id: "PAGE-OTHER-CHAT".to_string(),
            display_name: "Octo".to_string(),
            expires_at_ms: u64::MAX,
        };
        for agent_control in [
            AgentControlMarkerObservation::Active(marker),
            AgentControlMarkerObservation::Unavailable("unreadable".to_string()),
        ] {
            let (status, body) = refusal_body(new_browser_page_refusal(&agent_control)).await;
            assert_eq!(status, StatusCode::CONFLICT);
            assert_eq!(body["code"], "browser_in_use");
        }
        assert!(new_browser_page_refusal(&AgentControlMarkerObservation::Inactive).is_none());
    }

    /// Each chat keeps a tab, and the browser brings its tabs back when it
    /// starts again, with new ids no chat knows. So at the limit a new chat's
    /// tab takes the place of the tab used least recently (the browser lists
    /// its tabs by last use, newest first), never the tab on screen, the one
    /// used last, or one of Octo's; there is no other way to close one.
    #[tokio::test]
    async fn a_new_tab_at_the_limit_takes_the_place_of_the_tab_used_least_recently() {
        let page = |id: String| BrowserCdpTargetDescriptor {
            id,
            target_type: "page".to_string(),
            title: String::new(),
            url: "https://example.com/".to_string(),
            websocket_debugger_url: None,
        };
        // Newest first: TAB-0 was used last, TAB-23 longest ago.
        let pages: Vec<_> = (0..BROWSER_NEW_PAGE_MAX_PAGES)
            .map(|index| page(format!("TAB-{index}")))
            .collect();
        let (cdp_base_url, mut commands) = fake_cdp_browser("NEW-TAB-1").await;
        let client = reqwest::Client::new();
        let id = open_chat_browser_tab(&client, &cdp_base_url, &pages, Some("TAB-0"), &[])
            .await
            .expect("a tab at the limit");
        assert_eq!(id, "NEW-TAB-1");
        let created = commands.recv().await.expect("the new tab");
        assert_eq!(created["method"], "Target.createTarget");
        let closed = commands.recv().await.expect("room made");
        assert_eq!(closed["method"], "Target.closeTarget");
        assert_eq!(
            closed["params"],
            serde_json::json!({ "targetId": "TAB-23" })
        );

        // Never the tab on screen, the one used last, or one of Octo's.
        let octo = vec!["TAB-23".to_string(), "TAB-22".to_string()];
        assert_eq!(
            least_recently_used_browser_page(&pages, Some("TAB-21"), &octo).as_deref(),
            Some("TAB-20")
        );
        let two = vec![page("TAB-0".to_string()), page("TAB-1".to_string())];
        assert_eq!(
            least_recently_used_browser_page(&two, None, &[]).as_deref(),
            Some("TAB-1")
        );
        assert_eq!(
            least_recently_used_browser_page(&two, Some("TAB-1"), &[]),
            None
        );

        // Below the limit, nothing closes.
        let (cdp_base_url, mut commands) = fake_cdp_browser("NEW-TAB-2").await;
        open_chat_browser_tab(&client, &cdp_base_url, &pages[1..], None, &[])
            .await
            .expect("a tab below the limit");
        assert_eq!(
            commands.recv().await.expect("the new tab")["method"],
            "Target.createTarget"
        );
        assert!(commands.try_recv().is_err());

        // A browser with no tab to spare refuses, in a code Studio words.
        let (cdp_base_url, _commands) = fake_cdp_browser("NEW-TAB-3").await;
        let ids: Vec<String> = pages.iter().map(|page| page.id.clone()).collect();
        let refused = open_chat_browser_tab(&client, &cdp_base_url, &pages, Some("TAB-0"), &ids)
            .await
            .expect_err("no tab to spare");
        let response = refused.into_response();
        assert_eq!(response.status(), StatusCode::CONFLICT);
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .expect("refusal body");
        let body: JsonValue = serde_json::from_slice(&bytes).expect("refusal JSON");
        assert_eq!(body["code"], "browser_tab_limit");
    }

    #[test]
    fn only_the_local_browser_endpoint_opens_tabs() {
        let base = "http://127.0.0.1:9223";
        assert_eq!(
            browser_cdp_websocket_url("ws://127.0.0.1:9223/devtools/browser/ABC", base)
                .expect("the browser's own endpoint"),
            "ws://127.0.0.1:9223/devtools/browser/ABC"
        );
        for refused in [
            "ws://attacker.test:9223/devtools/browser/ABC",
            "ws://127.0.0.1:9999/devtools/browser/ABC",
            "wss://127.0.0.1:9223/devtools/browser/ABC",
            "ws://user:pass@127.0.0.1:9223/devtools/browser/ABC",
            "ws://127.0.0.1:9223/devtools/page/ABC",
            "not a url",
        ] {
            assert!(
                browser_cdp_websocket_url(refused, base).is_err(),
                "{refused}"
            );
        }
    }

    #[tokio::test]
    async fn bounded_http_body_rejects_declared_and_streamed_oversize_responses() {
        let declared = local_http_response(b"123456789", true).await;
        assert!(read_bounded_http_body(declared, 8, "test").await.is_err());

        let streamed = local_http_response(b"123456789", false).await;
        assert!(read_bounded_http_body(streamed, 8, "test").await.is_err());

        let allowed = local_http_response(b"12345678", false).await;
        assert_eq!(
            read_bounded_http_body(allowed, 8, "test")
                .await
                .expect("bounded body"),
            b"12345678"
        );
    }

    #[test]
    fn tail_browser_actions_returns_only_events_after_the_cursor() {
        let first = b"{\"seq\":1,\"ts\":10,\"type\":\"navigate\",\"label\":\"Go\",\"url\":\"https://x.test\"}\n";
        let second = b"{\"seq\":2,\"ts\":20,\"type\":\"click\",\"label\":\"Click Apply\",\"x\":40,\"y\":12,\"viewportW\":1280,\"viewportH\":640}\n";
        let mut log = Vec::new();
        log.extend_from_slice(first);
        log.extend_from_slice(second);

        // Fresh poll: everything, cursor advances to the end.
        let all = tail_browser_actions(&log, 0, false);
        assert_eq!(all.actions.len(), 2);
        assert_eq!(all.cursor, log.len() as u64);
        assert_eq!(all.actions[1].action_type, "click");
        assert_eq!(all.actions[1].x, Some(40.0));
        assert_eq!(all.actions[1].viewport_h, Some(640.0));

        // Resume from the first line's end: only the click, cursor unchanged.
        let tail = tail_browser_actions(&log[first.len()..], first.len() as u64, false);
        assert_eq!(tail.actions.len(), 1);
        assert_eq!(tail.actions[0].seq, 2);
        assert_eq!(tail.cursor, log.len() as u64);
    }

    #[test]
    fn browser_actions_preserve_exact_page_identity_in_the_response() {
        let action = parse_browser_action_line(
            r#"{"seq":1,"type":"click","pageId":"target_A-1","x":40,"y":12}"#,
        )
        .expect("parse scoped action");
        assert_eq!(action.page_id.as_deref(), Some("target_A-1"));
        let response = serde_json::to_value(action).expect("serialize action");
        assert_eq!(response["pageId"], "target_A-1");
    }

    #[test]
    fn browser_actions_leave_legacy_and_invalid_page_ids_unscoped() {
        for page_id in [
            JsonValue::Null,
            serde_json::json!(false),
            serde_json::json!(""),
            serde_json::json!(" target_A-1 "),
            serde_json::json!("target/A-1"),
            serde_json::json!("x".repeat(BROWSER_ACTION_PAGE_ID_MAX_BYTES + 1)),
        ] {
            let line = serde_json::json!({"seq": 1, "type": "click", "pageId": page_id});
            let action = parse_browser_action_line(&line.to_string()).expect("parse action");
            assert!(action.page_id.is_none());
        }
        let legacy =
            parse_browser_action_line(r#"{"seq":1,"type":"click"}"#).expect("parse legacy action");
        assert!(legacy.page_id.is_none());
        assert!(serde_json::to_value(legacy).unwrap()["pageId"].is_null());
    }

    fn human_input_action_fixture() -> JsonValue {
        serde_json::json!({
            "seq": 1,
            "type": "human_input",
            "pageId": "page-1",
            "humanInputRequest": {
                "version": 1,
                "handoffId": "00000000-0000-4000-8000-000000000001",
                "runId": "00000000-0000-4000-8000-000000000002",
                "initiatorUserId": "00000000-0000-4000-8000-000000000003",
                "browserPageId": "page-1",
                "origin": "https://example.test",
                "createdAtMs": 1000,
                "expiresAtMs": 601000,
                "fields": [{"label": "Highlighted field 1"}]
            }
        })
    }

    /// A local test, Nov 20: a Stop during a sign-in pause stopped the turn at
    /// once, and the page kept its outlined fields. The pause a Stop ended
    /// loses its outlines: the page's latest pause, for the person it asked.
    #[test]
    fn a_stopped_pause_is_ended_only_as_the_pages_latest_and_only_for_its_person() {
        const HANDOFF: &str = "00000000-0000-4000-8000-000000000001";
        const PERSON: &str = "00000000-0000-4000-8000-000000000003";
        let action =
            |value: JsonValue| parse_browser_action_line(&value.to_string()).expect("a log line");
        let step = |kind: &str, page: &str| {
            action(serde_json::json!({ "seq": 2, "type": kind, "pageId": page }))
        };
        let pause = || action(human_input_action_fixture());
        let later_pause = || {
            let mut value = human_input_action_fixture();
            value["humanInputRequest"]["handoffId"] =
                serde_json::json!("00000000-0000-4000-8000-000000000009");
            action(value)
        };

        let log = vec![step("click", "page-1"), pause()];
        assert!(pause_is_the_pages_latest(&log, "page-1", HANDOFF, PERSON));
        // What another chat's turn does in its own tab changes nothing here.
        let log = vec![
            pause(),
            step("nav_result", "page-2"),
            step("click", "page-1"),
        ];
        assert!(pause_is_the_pages_latest(&log, "page-1", HANDOFF, PERSON));

        // Never another person's pause, another page's, or one no log holds.
        let log = vec![pause()];
        assert!(!pause_is_the_pages_latest(
            &log,
            "page-1",
            HANDOFF,
            "00000000-0000-4000-8000-000000000004"
        ));
        assert!(!pause_is_the_pages_latest(&log, "page-2", HANDOFF, PERSON));
        assert!(!pause_is_the_pages_latest(&[], "page-1", HANDOFF, PERSON));
        // A later pause on the page took its place: that one's outlines stay.
        let log = vec![pause(), later_pause()];
        assert!(!pause_is_the_pages_latest(&log, "page-1", HANDOFF, PERSON));
        // The page was read again or moved on: a later turn has it, and the
        // outlines went with that reading.
        for moved in ["nav_result", "navigate"] {
            let log = vec![pause(), step(moved, "page-1")];
            assert!(
                !pause_is_the_pages_latest(&log, "page-1", HANDOFF, PERSON),
                "{moved}"
            );
        }
    }

    #[tokio::test]
    async fn ending_a_pause_sends_the_page_only_the_fixed_outline_script() {
        let (base, mut commands) = fake_cdp_browser("page-1").await;
        let socket = format!("{}/devtools/browser/fake", base.replacen("http", "ws", 1));
        clear_human_input_highlights(&socket)
            .await
            .expect("the page answers");
        let command = commands.recv().await.expect("one command");
        assert_eq!(command["method"], "Runtime.evaluate");
        assert_eq!(
            command["params"]["expression"],
            CLEAR_HUMAN_INPUT_HIGHLIGHTS_SCRIPT
        );
        assert_eq!(command["params"]["returnByValue"], false);
        assert_eq!(command["params"]["userGesture"], false);
        assert!(commands.try_recv().is_err(), "nothing else is sent");
        // It takes nothing in and reads nothing of the page but the outlines
        // the pause recorded.
        for word in [
            "fetch(",
            "XMLHttpRequest",
            "document.cookie",
            ".value",
            "innerText",
            "textContent",
            "return ",
        ] {
            assert!(
                !CLEAR_HUMAN_INPUT_HIGHLIGHTS_SCRIPT.contains(word),
                "{word}"
            );
        }
    }

    /// The browser tools take a pause's outlines off before a page is next
    /// read; ending a stopped pause takes the same steps.
    #[test]
    fn ending_a_pause_takes_the_browser_tools_own_steps() {
        let tools = std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../runtime-agent/assets/shared-browser-cli.js"
        ))
        .expect("the browser tools");
        let start = tools
            .find("async function clearHumanInputHighlights(page) {")
            .expect("the tools' own clearing");
        let body_start = start
            + tools[start..]
                .find("page.evaluate(() => {")
                .expect("its page step")
            + "page.evaluate(() => {".len();
        let body_end = body_start + tools[body_start..].find("\n  });").expect("the step's end");
        let squeeze = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
        let ours = CLEAR_HUMAN_INPUT_HIGHLIGHTS_SCRIPT
            .strip_prefix("(() => {")
            .and_then(|script| script.strip_suffix("})()"))
            .expect("one function, called once");
        assert_eq!(squeeze(ours), squeeze(&tools[body_start..body_end]));
    }

    #[test]
    fn browser_actions_preserve_only_page_bound_human_input_guidance() {
        let mut value = human_input_action_fixture();
        let action = parse_browser_action_line(&value.to_string()).expect("valid handoff");
        let response = serde_json::to_value(action).expect("serialize handoff");
        assert_eq!(response["humanInputRequest"], value["humanInputRequest"]);
        assert!(response["humanInputRequest"].get("kind").is_none());
        // A pause on a cookie notice the browser could not decline says so, for
        // Studio to ask the person to answer it.
        let mut notice = human_input_action_fixture();
        notice["humanInputRequest"]["kind"] = serde_json::json!("cookies");
        let action = parse_browser_action_line(&notice.to_string()).expect("valid notice handoff");
        let response = serde_json::to_value(action).expect("serialize notice handoff");
        assert_eq!(response["humanInputRequest"], notice["humanInputRequest"]);

        value["pageId"] = serde_json::json!("other-page");
        assert!(parse_browser_action_line(&value.to_string()).is_none());
        value["pageId"] = JsonValue::Null;
        assert!(parse_browser_action_line(&value.to_string()).is_none());

        value["type"] = serde_json::json!("click");
        let action = parse_browser_action_line(&value.to_string()).expect("ordinary action");
        assert!(action.human_input_request.is_none());
        let response = serde_json::to_value(action).expect("serialize ordinary action");
        assert!(response.get("humanInputRequest").is_none());
    }

    #[test]
    fn browser_actions_reject_malformed_or_unbounded_human_input_guidance() {
        for (key, invalid) in [
            ("version", serde_json::json!(2)),
            ("handoffId", serde_json::json!("not-a-uuid")),
            (
                "runId",
                serde_json::json!("00000000-0000-4000-8000-00000000000A"),
            ),
            ("initiatorUserId", serde_json::json!("")),
            ("browserPageId", serde_json::json!(" page-1")),
            ("origin", serde_json::json!("https://example.test/path")),
            (
                "origin",
                serde_json::json!("https://user:password@example.test"),
            ),
            ("origin", serde_json::json!("file:///tmp/example")),
            ("origin", serde_json::json!("https://example.test/")),
            ("createdAtMs", serde_json::json!(0)),
            ("createdAtMs", serde_json::json!(1.5)),
            ("expiresAtMs", serde_json::json!(1000)),
            ("expiresAtMs", serde_json::json!(601001)),
            ("expiresAtMs", serde_json::json!(9_007_199_254_740_992_u64)),
            ("fields", serde_json::json!([])),
            ("fields", serde_json::json!([{"label": ""}])),
            ("fields", serde_json::json!([{"label": "ü".repeat(41)}])),
            ("fields", serde_json::json!([{"label": "\n"}])),
            (
                "fields",
                serde_json::json!([{"label": "Field", "value": "must not be forwarded"}]),
            ),
            ("instructions", serde_json::json!("must not be forwarded")),
            ("kind", serde_json::json!("fields")),
            ("kind", serde_json::json!("")),
            ("kind", serde_json::json!(true)),
        ] {
            let mut value = human_input_action_fixture();
            value["humanInputRequest"][key] = invalid;
            assert!(
                parse_browser_action_line(&value.to_string()).is_none(),
                "accepted {key}"
            );
        }
        let mut value = human_input_action_fixture();
        value["humanInputRequest"]["fields"] = serde_json::json!((0..9)
            .map(|_| serde_json::json!({"label": "Field"}))
            .collect::<Vec<_>>());
        assert!(parse_browser_action_line(&value.to_string()).is_none());
        value.as_object_mut().unwrap().remove("humanInputRequest");
        assert!(parse_browser_action_line(&value.to_string()).is_none());
    }

    #[test]
    fn tail_browser_actions_leaves_a_torn_trailing_line_for_the_next_poll() {
        // The agent appended a complete line, then a second line the server read
        // mid-write (no trailing newline yet).
        let complete = b"{\"seq\":1,\"ts\":1,\"type\":\"navigate\",\"label\":\"Go\"}\n";
        let torn = b"{\"seq\":2,\"ts\":2,\"type\":\"cli"; // partial, no newline
        let mut log = Vec::new();
        log.extend_from_slice(complete);
        log.extend_from_slice(torn);

        let first = tail_browser_actions(&log, 0, false);
        assert_eq!(first.actions.len(), 1, "only the complete line is returned");
        assert_eq!(
            first.cursor,
            complete.len() as u64,
            "cursor stops before the torn line, not at end-of-file"
        );

        // Next poll: the rest of line 2 has now been flushed with its newline.
        log.extend_from_slice(b"ck\",\"label\":\"Click\"}\n");
        let second = tail_browser_actions(&log[first.cursor as usize..], first.cursor, false);
        assert_eq!(
            second.actions.len(),
            1,
            "the previously-torn line is now delivered"
        );
        assert_eq!(second.actions[0].seq, 2);
        assert_eq!(second.cursor, log.len() as u64);
    }

    #[test]
    fn tail_browser_actions_resets_when_the_log_was_truncated() {
        // A new session truncates the file, so a stale (larger) cursor must
        // re-sync from the start rather than read past the end.
        let log = b"{\"seq\":1,\"ts\":1,\"type\":\"navigate\",\"label\":\"Go\"}\n";
        let plan = browser_actions_read_plan(log.len() as u64, 9_999);
        let result = tail_browser_actions(log, plan.start, plan.discard_initial_partial_line);
        assert_eq!(result.actions.len(), 1);
        assert_eq!(result.cursor, log.len() as u64);
    }

    #[test]
    fn tail_browser_actions_skips_unparseable_and_typeless_lines_and_caps_output() {
        let mut log = Vec::new();
        log.extend_from_slice(b"not json at all\n");
        log.extend_from_slice(b"{\"seq\":1,\"label\":\"no type field\"}\n");
        for seq in 0..(BROWSER_ACTIONS_MAX_RETURNED + 25) {
            log.extend_from_slice(
                format!("{{\"seq\":{seq},\"ts\":1,\"type\":\"scroll\",\"label\":\"Scroll\"}}\n")
                    .as_bytes(),
            );
        }
        let result = tail_browser_actions(&log, 0, false);
        assert_eq!(result.actions.len(), BROWSER_ACTIONS_MAX_RETURNED);
        // The cap keeps the MOST RECENT events (drops from the front).
        assert_eq!(
            result.actions.last().unwrap().label,
            "Scroll",
            "kept the newest events"
        );
        assert!(result.actions.iter().all(|a| a.action_type == "scroll"));
    }

    #[test]
    fn browser_actions_read_plan_bounds_io_and_preserves_absolute_offsets() {
        let file_len = BROWSER_ACTIONS_READ_WINDOW_BYTES as u64 + 4_096;
        let plan = browser_actions_read_plan(file_len, 0);
        assert_eq!(plan.start, 4_096);
        assert_eq!(plan.length, BROWSER_ACTIONS_READ_WINDOW_BYTES);
        assert!(plan.discard_initial_partial_line);

        let near_tail = browser_actions_read_plan(file_len, file_len - 100);
        assert_eq!(near_tail.start, file_len - 100);
        assert_eq!(near_tail.length, 100);
        assert!(!near_tail.discard_initial_partial_line);

        let after_truncation = browser_actions_read_plan(file_len, file_len + 1);
        assert_eq!(after_truncation, plan);
    }

    #[test]
    fn tail_browser_actions_discards_a_partial_window_prefix_with_absolute_cursor() {
        let bytes = b"middle of old line\n{\"seq\":9,\"ts\":1,\"type\":\"click\",\"label\":\"Recent\"}\npartial";
        let absolute_start = 8_000;
        let result = tail_browser_actions(bytes, absolute_start, true);
        let last_newline = bytes.iter().rposition(|byte| *byte == b'\n').unwrap();
        assert_eq!(result.actions.len(), 1);
        assert_eq!(result.actions[0].seq, 9);
        assert_eq!(result.cursor, absolute_start + last_newline as u64 + 1);
    }

    #[tokio::test]
    async fn read_browser_actions_returns_only_the_recent_bounded_window() {
        let sandbox = tempfile::tempdir().expect("create temp dir");
        let path = sandbox.path().join("actions.jsonl");
        let mut log = vec![b'x'; BROWSER_ACTIONS_READ_WINDOW_BYTES + 128];
        log.push(b'\n');
        for seq in 0..250 {
            log.extend_from_slice(
                format!("{{\"seq\":{seq},\"ts\":1,\"type\":\"scroll\",\"label\":\"Recent\"}}\n")
                    .as_bytes(),
            );
        }
        std::fs::write(&path, &log).expect("write actions log");

        let result = read_browser_actions(path.to_str().unwrap(), 0)
            .await
            .expect("read bounded actions");
        assert_eq!(result.actions.len(), BROWSER_ACTIONS_MAX_RETURNED);
        assert_eq!(result.actions.last().map(|action| action.seq), Some(249));
        assert_eq!(result.cursor, log.len() as u64);
    }

    #[test]
    fn browser_action_strings_are_utf8_safe_and_bounded() {
        let label = "🦀".repeat(BROWSER_ACTION_LABEL_MAX_BYTES);
        let url = format!(
            "https://example.com/{}",
            "ü".repeat(BROWSER_ACTION_URL_MAX_BYTES)
        );
        let line = serde_json::json!({
            "seq": 1,
            "ts": 1,
            "type": "navigate",
            "label": label,
            "url": url
        })
        .to_string();
        let action = parse_browser_action_line(&line).expect("parse action");
        assert!(action.label.len() <= BROWSER_ACTION_LABEL_MAX_BYTES);
        assert!(!action.label.contains('\u{fffd}'));
        let action_url = action.url.unwrap();
        assert!(action_url.len() <= BROWSER_ACTION_URL_MAX_BYTES);
        assert!(!action_url.contains('\u{fffd}'));
    }

    #[test]
    fn browser_target_placeholder_detects_blank_tabs() {
        let placeholder = BrowserCdpTargetDescriptor {
            id: "blank".to_string(),
            target_type: "page".to_string(),
            title: String::new(),
            url: "about:blank".to_string(),
            websocket_debugger_url: None,
        };
        let real_page = BrowserCdpTargetDescriptor {
            id: "wiki".to_string(),
            target_type: "page".to_string(),
            title: "Pear".to_string(),
            url: "https://en.wikipedia.org/wiki/Pear".to_string(),
            websocket_debugger_url: None,
        };

        assert!(browser_target_is_placeholder(&placeholder));
        assert!(!browser_target_is_placeholder(&real_page));
    }

    #[test]
    fn browser_cdp_targets_are_count_and_descriptor_bounded() {
        let mut targets: Vec<_> = (0..BROWSER_CDP_TARGET_MAX_COUNT + 20)
            .map(|index| BrowserCdpTargetDescriptor {
                id: format!("page-{index}"),
                target_type: "page".to_string(),
                title: format!("Page {index}"),
                url: format!("https://example.com/{index}"),
                websocket_debugger_url: Some(format!("ws://127.0.0.1/page/{index}")),
            })
            .collect();
        targets[0].title = "🦀".repeat(BROWSER_CDP_TARGET_TITLE_MAX_BYTES);
        targets[0].url = format!(
            "https://example.com/{}",
            "ü".repeat(BROWSER_CDP_TARGET_URL_MAX_BYTES)
        );
        let normalized = normalize_browser_cdp_targets(targets);

        assert_eq!(normalized.len(), BROWSER_CDP_TARGET_MAX_COUNT);
        assert!(normalized
            .iter()
            .all(|target| target.title.len() <= BROWSER_CDP_TARGET_TITLE_MAX_BYTES));
        assert!(normalized
            .iter()
            .all(|target| target.url.len() <= BROWSER_CDP_TARGET_URL_MAX_BYTES));
        assert!(normalized
            .iter()
            .all(|target| !target.title.contains('\u{fffd}') && !target.url.contains('\u{fffd}')));

        let normal = BrowserCdpTargetDescriptor {
            id: "normal".to_string(),
            target_type: "page".to_string(),
            title: "Instafy Studio".to_string(),
            url: "https://example.com/path?q=1".to_string(),
            websocket_debugger_url: None,
        };
        let normalized = normalize_browser_cdp_targets(vec![normal]);
        assert_eq!(normalized[0].title, "Instafy Studio");
        assert_eq!(normalized[0].url, "https://example.com/path?q=1");
    }

    #[test]
    fn browser_capabilities_serialize_the_versioned_rfb_contract() {
        let capabilities = serde_json::to_value(browser_capabilities(true, false, None, None))
            .expect("serialize capabilities");
        assert_eq!(
            capabilities,
            serde_json::json!({
                "version": 2,
                "approvalModes": ["ask", "routine"],
                "viewerKinds": ["rfb"],
                "preferredViewer": "rfb",
                "viewportOnly": true,
                "rfb": {
                    "renderScale": 1.0,
                    "maxFramebufferPixels": 8294400,
                    "viewOnly": true
                },
                "controls": {
                    "navigate": true,
                    "history": true,
                    "reload": true,
                    "focusPage": true,
                    "newPage": true
                }
            })
        );
    }

    #[test]
    fn browser_capabilities_prefer_feature_gated_cdp_screencast_with_rfb_fallback() {
        let capabilities = serde_json::to_value(browser_capabilities(true, true, None, None))
            .expect("serialize capabilities");
        assert_eq!(
            capabilities.get("viewerKinds"),
            Some(&serde_json::json!(["cdp-screencast", "rfb"]))
        );
        assert_eq!(
            capabilities.get("preferredViewer"),
            Some(&serde_json::json!("cdp-screencast"))
        );
    }

    #[test]
    fn browser_capabilities_prefer_webrtc_and_keep_pixel_fallbacks() {
        let capabilities = serde_json::to_value(browser_capabilities(
            true,
            true,
            Some(crate::browser_webrtc::BrowserWebRtcCapabilities {
                ice_servers: Vec::new(),
                relay_only: false,
            }),
            Some("webrtc"),
        ))
        .expect("serialize capabilities");
        assert_eq!(
            capabilities.get("viewerKinds"),
            Some(&serde_json::json!(["webrtc", "cdp-screencast", "rfb"]))
        );
        assert_eq!(
            capabilities.get("preferredViewer"),
            Some(&serde_json::json!("webrtc"))
        );
        assert_eq!(
            capabilities.get("webrtc"),
            Some(&serde_json::json!({ "iceServers": [], "relayOnly": false }))
        );
    }

    #[test]
    fn browser_page_filter_only_includes_placeholders_when_requested() {
        let target = |id: &str, url: &str| BrowserCdpTargetDescriptor {
            id: id.to_string(),
            target_type: "page".to_string(),
            title: String::new(),
            url: url.to_string(),
            websocket_debugger_url: None,
        };

        let filtered = filter_browser_page_targets(
            vec![
                target("blank", "about:blank"),
                target("real", "https://example.com/"),
            ],
            false,
        );
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].id, "real");

        let included = filter_browser_page_targets(
            vec![
                target("blank", "about:blank"),
                target("real", "https://example.com/"),
            ],
            true,
        );
        assert_eq!(included.len(), 2);

        let hidden_blank = filter_browser_page_targets(vec![target("blank", "about:blank")], false);
        assert!(hidden_blank.is_empty());
    }

    #[test]
    fn browser_page_serialization_includes_camel_case_history_controls() {
        let page = BrowserPageResponse {
            id: "page-1".to_string(),
            url: "https://example.com/".to_string(),
            host: "example.com".to_string(),
            label: "Example".to_string(),
            title: Some("Example".to_string()),
            loading: false,
            is_active: true,
            can_go_back: true,
            can_go_forward: false,
            opened_by: None,
            kept: false,
            agent_tab_number: None,
            leftover: false,
            left_by_run: None,
        };
        let value = serde_json::to_value(page).expect("serialize browser page");
        assert_eq!(
            value.get("canGoBack").and_then(|value| value.as_bool()),
            Some(true)
        );
        assert_eq!(
            value.get("canGoForward").and_then(|value| value.as_bool()),
            Some(false)
        );
        assert!(value.get("can_go_back").is_none());
        // Whether the tab is still on its way is listed when it is not, too.
        assert_eq!(value.get("loading"), Some(&serde_json::json!(false)));
        // A page that is not one of Octo's tabs carries no badge fields.
        assert!(value.get("openedBy").is_none());
        assert!(value.get("kept").is_none());
        assert!(value.get("agentTabNumber").is_none());
        assert!(value.get("leftover").is_none());
        assert!(value.get("leftByRun").is_none());
    }

    #[test]
    fn a_tab_a_run_left_its_chat_names_that_run_in_the_page_list() {
        let page = BrowserPageResponse {
            id: "page-4".to_string(),
            url: "https://www.trams.example/planner".to_string(),
            host: "www.trams.example".to_string(),
            label: "Planner".to_string(),
            title: None,
            loading: false,
            is_active: true,
            can_go_back: false,
            can_go_forward: false,
            opened_by: None,
            kept: false,
            agent_tab_number: None,
            leftover: false,
            left_by_run: Some("7a1f6f0e-2c4b-4c1e-9a43-0d6c2b1e5f10".to_string()),
        };
        let value = serde_json::to_value(page).expect("serialize browser page");
        assert_eq!(value["leftByRun"], "7a1f6f0e-2c4b-4c1e-9a43-0d6c2b1e5f10");
        assert!(value.get("openedBy").is_none());
    }

    #[test]
    fn octos_tabs_are_badged_in_the_page_list() {
        let page = BrowserPageResponse {
            id: "page-2".to_string(),
            url: "https://example.com/".to_string(),
            host: "example.com".to_string(),
            label: "Example".to_string(),
            title: None,
            loading: false,
            is_active: false,
            can_go_back: false,
            can_go_forward: false,
            opened_by: Some("agent"),
            kept: true,
            agent_tab_number: Some(2),
            leftover: false,
            left_by_run: None,
        };
        let value = serde_json::to_value(page).expect("serialize browser page");
        assert_eq!(value["openedBy"], "agent");
        assert_eq!(value["kept"], true);
        assert_eq!(value["agentTabNumber"], 2);
        assert!(value.get("leftover").is_none());

        // A tab an earlier run left open is badged as Octo's, with no number.
        let earlier = BrowserPageResponse {
            id: "page-3".to_string(),
            url: "https://example.com/".to_string(),
            host: "example.com".to_string(),
            label: "Example".to_string(),
            title: None,
            loading: false,
            is_active: false,
            can_go_back: false,
            can_go_forward: false,
            opened_by: Some("agent"),
            kept: false,
            agent_tab_number: None,
            leftover: true,
            left_by_run: None,
        };
        let value = serde_json::to_value(earlier).expect("serialize browser page");
        assert_eq!(value["openedBy"], "agent");
        assert_eq!(value["leftover"], true);
        assert!(value.get("agentTabNumber").is_none());
    }

    #[test]
    fn browser_navigation_urls_allow_only_safe_page_schemes_without_credentials() {
        assert_eq!(
            normalize_browser_navigation_url(" about:blank ").expect("about blank"),
            "about:blank"
        );
        assert_eq!(
            normalize_browser_navigation_url("https://example.com/docs?q=1").expect("https URL"),
            "https://example.com/docs?q=1"
        );
        assert!(normalize_browser_navigation_url("https://user:secret@example.com/").is_err());
        assert!(normalize_browser_navigation_url("javascript:alert(1)").is_err());
        assert!(normalize_browser_navigation_url("file:///etc/passwd").is_err());
        assert!(normalize_browser_navigation_url("chrome://settings/").is_err());
        assert!(normalize_browser_navigation_url("about:config").is_err());
    }

    #[test]
    fn browser_commands_reject_urls_for_non_navigation_actions() {
        let command = BrowserPageCommandRequest {
            action: BrowserPageCommandAction::Reload,
            url: Some("https://example.com".to_string()),
        };
        assert!(validate_browser_page_command(&command).is_err());
    }

    #[test]
    fn browser_command_body_rejects_unlisted_actions_and_fields() {
        assert!(
            serde_json::from_value::<BrowserPageCommandRequest>(serde_json::json!({
                "action": "evaluate",
                "url": "https://example.com/"
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<BrowserPageCommandRequest>(serde_json::json!({
                "action": "reload",
                "expression": "document.cookie"
            }))
            .is_err()
        );
    }

    #[test]
    fn browser_navigation_history_exposes_only_direction_availability() {
        let history = parse_browser_navigation_history(&serde_json::json!({
            "currentIndex": 1,
            "entries": [{"id": 10}, {"id": 11}, {"id": 12}]
        }))
        .expect("valid navigation history");
        let state = browser_navigation_state(&history);
        assert!(state.can_go_back);
        assert!(state.can_go_forward);
        assert_eq!(
            browser_history_destination(&history, BrowserPageCommandAction::Back),
            Some(10)
        );
        assert_eq!(
            browser_history_destination(&history, BrowserPageCommandAction::Forward),
            Some(12)
        );

        assert!(parse_browser_navigation_history(&serde_json::json!({
            "currentIndex": 3,
            "entries": [{"id": 10}]
        }))
        .is_none());
    }

    #[test]
    fn a_bare_media_type_is_no_page_title() {
        for title in [
            "image/svg+xml",
            "image/png",
            " image/PNG ",
            "application/pdf; charset=binary",
        ] {
            assert_eq!(normalize_browser_page_title(title), None, "{title}");
        }
        // The tab is named by its site instead.
        let title = normalize_browser_page_title("image/svg+xml");
        assert_eq!(
            derive_browser_page_label(
                title.as_deref(),
                "visitlisboa.com",
                "https://www.visitlisboa.com/logo.svg"
            ),
            "visitlisboa.com"
        );
        // Software writes a media type in lower case: a title that joins two
        // words with a slash is a title.
        for title in [
            "Pesquisa",
            "image/svg+xml editor",
            "TCP/IP basics",
            "a/b",
            "Audio/Video",
            "Model/Year",
            "Image/SVG+XML",
        ] {
            assert_eq!(
                normalize_browser_page_title(title).as_deref(),
                Some(title),
                "{title}"
            );
        }
    }

    // A local test: Studio's reading row said "Opening visitlisboa.com…" for
    // as long as Octo read an svg shown on its own. Its tab lists the bare
    // media type as its title, so the page list gives it no title, as it
    // gives none to a tab still on its way. Only the second is loading.
    #[test]
    fn a_page_is_loading_only_while_its_title_is_the_one_it_is_leaving() {
        let target = |url: &str, title: &str| BrowserCdpTargetDescriptor {
            id: "page".to_string(),
            target_type: "page".to_string(),
            title: title.to_string(),
            url: url.to_string(),
            websocket_debugger_url: None,
        };
        let none = HashSet::new();
        let leaving = HashSet::from(["page".to_string()]);
        // On its way from the blank tab: the blank tab's title, or none.
        for title in ["about:blank", "", " "] {
            assert!(
                browser_page_loading(&target("https://www.visitporto.travel/", title), &none),
                "{title:?}"
            );
        }
        // On its way from another page, whose title it still lists.
        assert!(browser_page_loading(
            &target("https://www.metrodoporto.pt/", "Livraria Lello & Co"),
            &leaving
        ));
        // Arrived: a title of its own, its address, or a bare media type,
        // which names nothing and so is no title to show.
        for title in [
            "Visit Lisboa",
            "www.visitlisboa.com/logo.svg",
            "image/svg+xml",
        ] {
            assert!(
                !browser_page_loading(
                    &target("https://www.visitlisboa.com/logo.svg", title),
                    &none
                ),
                "{title}"
            );
        }
        assert_eq!(normalize_browser_page_title("image/svg+xml"), None);
        // A blank tab is on its way nowhere.
        assert!(!browser_page_loading(
            &target("about:blank", "about:blank"),
            &none
        ));
        assert!(!browser_page_loading(&target("about:blank", ""), &leaving));
    }

    // A local test: a tab's title read "Modular Laptops &amp; PCs". DevTools'
    // tab list escapes every title for HTML.
    #[test]
    fn a_title_from_the_tab_list_reads_as_the_page_set_it() {
        let listed = |title: &str| BrowserCdpTargetDescriptor {
            id: "page".to_string(),
            target_type: "page".to_string(),
            title: title.to_string(),
            url: "https://frame.example/".to_string(),
            websocket_debugger_url: None,
        };
        let normalized = normalize_browser_cdp_targets(vec![
            listed("Modular Laptops &amp; PCs"),
            listed("&lt;b&gt; &quot;Fish&quot; &amp; &#39;Chips&#39;"),
            // A page whose own title says "&amp;" is listed as "&amp;amp;".
            listed("AT&amp;amp;T"),
            // Only the listing's own escapes are read back.
            listed("Q&A &nbsp; &amp"),
        ]);
        let titles: Vec<_> = normalized
            .iter()
            .map(|target| target.title.as_str())
            .collect();
        assert_eq!(
            titles,
            [
                "Modular Laptops & PCs",
                "<b> \"Fish\" & 'Chips'",
                "AT&amp;T",
                "Q&A &nbsp; &amp",
            ]
        );
        let title = normalize_browser_page_title(&normalized[0].title);
        assert_eq!(title.as_deref(), Some("Modular Laptops & PCs"));
        assert_eq!(
            derive_browser_page_label(title.as_deref(), "frame.example", "https://frame.example/"),
            "Modular Laptops & PCs"
        );
    }

    // Checked against Chromium 149 with a local page that answers after 6 s:
    // while a tab on one page loads another, DevTools lists the new address
    // with the title of the page it is leaving ("metrodoporto.pt" next to the
    // bookshop's title), and the tab's history still shows the page it is
    // leaving, until the new page arrives.
    #[tokio::test]
    async fn a_page_still_loading_another_address_has_no_title_of_its_own() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        const LELLO: &str = "https://www.livrarialello.pt/";
        const METRO: &str = "https://www.metrodoporto.pt/";
        const METRO_LINES: &str = "https://www.metrodoporto.pt/lines";
        let listed = Mutex::new(HashMap::new());
        let reads = AtomicUsize::new(0);
        let shown_now = Mutex::new(Some(LELLO.to_string()));
        let shown = |_websocket_url: String| {
            reads.fetch_add(1, Ordering::SeqCst);
            let shown = shown_now.lock().unwrap().clone();
            async move { shown }
        };
        let page = |url: &str, title: &str| {
            vec![BrowserCdpTargetDescriptor {
                id: "page".to_string(),
                target_type: "page".to_string(),
                title: title.to_string(),
                url: url.to_string(),
                websocket_debugger_url: Some("ws://127.0.0.1:9/devtools/page/page".to_string()),
            }]
        };
        let loading = |targets: Vec<BrowserCdpTargetDescriptor>| {
            let listed = &listed;
            let shown = &shown;
            async move {
                let again = targets.clone();
                pages_still_loading(
                    &targets,
                    listed,
                    shown,
                    || async move { Some(again) },
                    BROWSER_CDP_COMMAND_TIMEOUT,
                )
                .await
                .contains("page")
            }
        };

        // On the bookshop's page: its own title. A steady list reads nothing.
        assert!(!loading(page(LELLO, "Livraria Lello & Co")).await);
        assert!(!loading(page(LELLO, "Livraria Lello & Co")).await);
        assert_eq!(reads.load(Ordering::SeqCst), 1);

        // Loading the metro's page: the title is the bookshop's, read again
        // until the page arrives.
        assert!(loading(page(METRO, "Livraria Lello & Co")).await);
        assert!(loading(page(METRO, "Livraria Lello & Co")).await);
        assert_eq!(reads.load(Ordering::SeqCst), 3);
        *shown_now.lock().unwrap() = Some(METRO.to_string());
        assert!(!loading(page(METRO, "Metro do Porto")).await);

        // Another page of the same site with the same title: hidden while it
        // loads, its own once it arrives.
        assert!(loading(page(METRO_LINES, "Metro do Porto")).await);
        *shown_now.lock().unwrap() = Some(METRO_LINES.to_string());
        assert!(!loading(page(METRO_LINES, "Metro do Porto")).await);

        // A page whose history cannot be read keeps no title, and is read
        // again on the next list until a read confirms it: the title may be
        // the page it is leaving.
        *shown_now.lock().unwrap() = None;
        assert!(loading(page(LELLO, "Livraria Lello & Co")).await);
        let before = reads.load(Ordering::SeqCst);
        assert!(loading(page(LELLO, "Livraria Lello & Co")).await);
        assert_eq!(reads.load(Ordering::SeqCst), before + 1);
        *shown_now.lock().unwrap() = Some(LELLO.to_string());
        assert!(!loading(page(LELLO, "Livraria Lello & Co")).await);

        // One with no title of its own is not read at all.
        let before = reads.load(Ordering::SeqCst);
        assert!(!loading(page(METRO, "about:blank")).await);
        assert!(!loading(page(METRO, "")).await);
        assert_eq!(reads.load(Ordering::SeqCst), before);
    }

    // A local test: while a comparison read reviews in several tabs, the
    // reading row showed PCWorld's title next to tomshardware.com for 2.6 s.
    // The tab list was read in one 2 s budget for every tab in turn, and when
    // it ran out, every listed title was shown, the one the tab was leaving
    // included.
    #[tokio::test]
    async fn a_tab_whose_history_does_not_answer_in_time_has_no_title_and_holds_up_no_other() {
        const TOMS: &str = "https://www.tomshardware.com/laptops/framework-laptop-13-pro-review";
        const FRAME: &str = "https://frame.work/at/en/laptop13pro";
        let listed = Mutex::new(HashMap::new());
        let target = |id: &str, url: &str, title: &str| BrowserCdpTargetDescriptor {
            id: id.to_string(),
            target_type: "page".to_string(),
            title: title.to_string(),
            url: url.to_string(),
            websocket_debugger_url: Some(format!("ws://127.0.0.1:9/devtools/page/{id}")),
        };
        // The review tab is busy loading Tom's Hardware: its history never
        // answers. The other tab shows its own page.
        let shown = |websocket_url: String| async move {
            if websocket_url.ends_with("/reviews") {
                std::future::pending::<()>().await;
            }
            Some(FRAME.to_string())
        };
        let started = std::time::Instant::now();
        let tabs = [
            target("reviews", TOMS, "Framework Laptop 13 Pro review | PCWorld"),
            target("frame", FRAME, "Framework Laptop 13 Pro"),
        ];
        let loading = pages_still_loading(
            &tabs,
            &listed,
            shown,
            || async { Some(tabs.to_vec()) },
            Duration::from_millis(200),
        )
        .await;
        assert!(started.elapsed() < Duration::from_secs(2));
        assert_eq!(loading, HashSet::from(["reviews".to_string()]));
        // The tab that answered is remembered as showing its own title; the
        // one that did not is read again next time.
        let known = listed.lock().unwrap().clone();
        assert!(known["frame"].own);
        assert!(!known["reviews"].own);

        // A page that was steady before keeps its title when nothing changed.
        let steady = pages_still_loading(
            &[target("frame", FRAME, "Framework Laptop 13 Pro")],
            &listed,
            |_websocket_url: String| async move {
                std::future::pending::<()>().await;
                None
            },
            || async { None },
            Duration::from_millis(200),
        )
        .await;
        assert!(steady.is_empty());
    }

    // A local test: the reading row showed frame.work's title next to
    // phoronix.com for 2.2 s. The tab list was read while the tab still showed
    // frame.work's page, and the tab's history after Phoronix's page arrived:
    // the title the list gave was the one the tab was leaving, and the history
    // confirmed the address. Checked against Chromium with a page that answers
    // 2.5 s late, reading the history 40 ms after the list.
    #[tokio::test]
    async fn a_page_that_arrives_between_the_list_and_the_read_keeps_no_title_until_listed_again() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        const FRAME: &str = "https://frame.work/at/en/laptop13pro";
        const PHORONIX: &str = "https://www.phoronix.com/review/framework-laptop-13-pro";
        const FRAME_TITLE: &str =
            "Framework | Framework Laptop 13 Pro: Intel Core Ultra 3 & LPCAMM2";
        const PHORONIX_TITLE: &str =
            "Framework Laptop 13 Pro: Aiming To Be One Of The Best Upgradeable Linux Laptops";
        let listed = Mutex::new(HashMap::new());
        let relists = AtomicUsize::new(0);
        let tab = |url: &str, title: &str| BrowserCdpTargetDescriptor {
            id: "reviews".to_string(),
            target_type: "page".to_string(),
            title: title.to_string(),
            url: url.to_string(),
            websocket_debugger_url: Some("ws://127.0.0.1:9/devtools/page/reviews".to_string()),
        };
        // Steady on frame.work's page.
        let frame = [tab(FRAME, FRAME_TITLE)];
        let shown_frame = |_websocket_url: String| async { Some(FRAME.to_string()) };
        assert!(pages_still_loading(
            &frame,
            &listed,
            shown_frame,
            || async { Some(frame.to_vec()) },
            BROWSER_CDP_COMMAND_TIMEOUT
        )
        .await
        .is_empty());
        // Listed while Phoronix's page was on its way; by the read, it had
        // arrived, with no title of its own yet. Listed again: its own.
        let leaving = [tab(PHORONIX, FRAME_TITLE)];
        let shown_phoronix = |_websocket_url: String| async { Some(PHORONIX.to_string()) };
        let loading = pages_still_loading(
            &leaving,
            &listed,
            shown_phoronix,
            || {
                relists.fetch_add(1, Ordering::SeqCst);
                async {
                    Some(vec![tab(
                        PHORONIX,
                        "www.phoronix.com/review/framework-laptop-13-pro",
                    )])
                }
            },
            BROWSER_CDP_COMMAND_TIMEOUT,
        )
        .await;
        assert_eq!(
            loading,
            HashSet::from(["reviews".to_string()]),
            "the title it was leaving is not shown"
        );
        assert_eq!(relists.load(Ordering::SeqCst), 1);
        // The next list names it by its own title, and keeps it.
        let arrived = [tab(PHORONIX, PHORONIX_TITLE)];
        assert!(pages_still_loading(
            &arrived,
            &listed,
            shown_phoronix,
            || async { Some(arrived.to_vec()) },
            BROWSER_CDP_COMMAND_TIMEOUT
        )
        .await
        .is_empty());
        // A list that cannot be read again confirms nothing.
        let elsewhere = [tab(FRAME, FRAME_TITLE)];
        assert_eq!(
            pages_still_loading(
                &elsewhere,
                &listed,
                shown_frame,
                || async { None },
                BROWSER_CDP_COMMAND_TIMEOUT
            )
            .await,
            HashSet::from(["reviews".to_string()])
        );
        // A steady list reads nothing and lists nothing again.
        let before = relists.load(Ordering::SeqCst);
        assert!(pages_still_loading(
            &arrived,
            &listed,
            shown_phoronix,
            || async { Some(arrived.to_vec()) },
            BROWSER_CDP_COMMAND_TIMEOUT
        )
        .await
        .is_empty());
        assert!(pages_still_loading(
            &arrived,
            &listed,
            shown_phoronix,
            || {
                relists.fetch_add(1, Ordering::SeqCst);
                async { None }
            },
            BROWSER_CDP_COMMAND_TIMEOUT
        )
        .await
        .is_empty());
        assert_eq!(relists.load(Ordering::SeqCst), before);
    }

    // The tabs a list no longer has are forgotten, and each page is judged on
    // its own.
    #[tokio::test]
    async fn each_page_of_the_list_is_judged_on_its_own() {
        let listed = Mutex::new(HashMap::new());
        let target = |id: &str, url: &str| BrowserCdpTargetDescriptor {
            id: id.to_string(),
            target_type: "page".to_string(),
            title: "Visit Porto".to_string(),
            url: url.to_string(),
            websocket_debugger_url: Some(format!("ws://127.0.0.1:9/devtools/page/{id}")),
        };
        let shown = |websocket_url: String| async move {
            // Tab "a" shows its address; tab "b" still shows the page it left.
            Some(if websocket_url.ends_with("/a") {
                "https://visitporto.travel/a".to_string()
            } else {
                "https://visitporto.travel/".to_string()
            })
        };
        let tabs = [
            target("a", "https://visitporto.travel/a"),
            target("b", "https://visitporto.travel/b"),
        ];
        let loading = pages_still_loading(
            &tabs,
            &listed,
            shown,
            || async { Some(tabs.to_vec()) },
            BROWSER_CDP_COMMAND_TIMEOUT,
        )
        .await;
        assert_eq!(loading, HashSet::from(["b".to_string()]));
        let tab = [target("a", "https://visitporto.travel/a")];
        pages_still_loading(
            &tab,
            &listed,
            shown,
            || async { Some(tab.to_vec()) },
            BROWSER_CDP_COMMAND_TIMEOUT,
        )
        .await;
        assert_eq!(
            listed.lock().unwrap().keys().cloned().collect::<Vec<_>>(),
            vec!["a".to_string()]
        );
    }

    // A local test: while a blank tab loaded a slow site, its title read
    // "about:blank" next to the site's address for 27 s.
    #[test]
    fn a_blank_tabs_address_is_no_page_title() {
        for title in ["about:blank", " About:Blank ", "chrome://newtab/"] {
            assert_eq!(normalize_browser_page_title(title), None, "{title}");
        }
        // The tab is named by the site it is opening.
        let title = normalize_browser_page_title("about:blank");
        assert_eq!(
            derive_browser_page_label(
                title.as_deref(),
                "visitporto.travel",
                "https://www.visitporto.travel/"
            ),
            "visitporto.travel"
        );
        assert_eq!(
            normalize_browser_page_title("About blank pages").as_deref(),
            Some("About blank pages")
        );
    }

    #[test]
    fn derive_browser_page_label_prefers_human_title_prefix() {
        assert_eq!(
            derive_browser_page_label(
                Some("BBC Home - Breaking News, World News, US News"),
                "bbc.com",
                "https://www.bbc.com/"
            ),
            "BBC Home".to_string()
        );
        assert_eq!(
            derive_browser_page_label(
                None,
                "en.wikipedia.org",
                "https://en.wikipedia.org/wiki/Pear"
            ),
            "en.wikipedia.org".to_string()
        );
    }
}
