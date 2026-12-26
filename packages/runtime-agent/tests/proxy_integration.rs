// Checking Send on a spawned native-agent job needs the same depth as runtime-agent.
#![recursion_limit = "256"]

use std::convert::Infallible;
use std::fs;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;

use anyhow::{Context, Result};
use axum::Router;
use axum::extract::{Json, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::response::sse::{Event, Sse};
use axum::routing::post;
use futures_util::stream;
use openai_proxy_server::{auth, proxy};
use reqwest::Url;
use runtime_agent::codex::{CodexClient, CodexRunOptions};
use runtime_agent::config::Config;
use runtime_agent::controller::{LeaseJob, Registration};
use runtime_agent::job_cancel::JobCancelSignal;
use runtime_agent::jobs::{
    JobProcessor, JobProgress, extract_job_failure_artifacts, extract_job_failure_message,
};
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::net::TcpListener;
use tokio::sync::Mutex;
use tokio::sync::oneshot;
use tokio::time::{Instant, sleep};
use uuid::Uuid;

static ENV_MUTEX: OnceLock<Mutex<()>> = OnceLock::new();

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[path = "proxy_integration/browser_hand_back.rs"]
mod browser_hand_back;
#[cfg(any(target_os = "linux", target_os = "macos"))]
#[path = "proxy_integration/client_timezone.rs"]
mod client_timezone;
#[cfg(any(target_os = "linux", target_os = "macos"))]
#[path = "support/code_mode_host.rs"]
mod code_mode_host_support;
#[cfg(any(target_os = "linux", target_os = "macos"))]
#[path = "proxy_integration/codex_never_starts_claude.rs"]
mod codex_never_starts_claude;
#[cfg(any(target_os = "linux", target_os = "macos"))]
#[path = "proxy_integration/evidence_retry.rs"]
mod evidence_retry;
#[path = "support/fixture_git.rs"]
mod fixture_git;
#[cfg(any(target_os = "linux", target_os = "macos"))]
#[path = "proxy_integration/granted_turns.rs"]
mod granted_turns;
#[cfg(any(target_os = "linux", target_os = "macos"))]
#[path = "proxy_integration/isolated_tool_workers.rs"]
mod isolated_tool_workers;
#[path = "proxy_integration/native_compaction.rs"]
mod native_compaction;
#[path = "proxy_integration/native_images.rs"]
mod native_images;
#[cfg(any(target_os = "linux", target_os = "macos"))]
#[path = "proxy_integration/native_subagents.rs"]
mod native_subagents;
#[cfg(any(target_os = "linux", target_os = "macos"))]
#[path = "proxy_integration/page_cards.rs"]
mod page_cards;
#[cfg(any(target_os = "linux", target_os = "macos"))]
#[path = "proxy_integration/pages_of_their_own_chats.rs"]
mod pages_of_their_own_chats;
#[path = "proxy_integration/proxy_stream.rs"]
mod proxy_stream;
#[cfg(any(target_os = "linux", target_os = "macos"))]
#[path = "proxy_integration/saved_change_reload.rs"]
mod saved_change_reload;
#[cfg(any(target_os = "linux", target_os = "macos"))]
#[path = "proxy_integration/stopped_turn.rs"]
mod stopped_turn;
#[cfg(any(target_os = "linux", target_os = "macos"))]
#[path = "proxy_integration/thread_mode.rs"]
mod thread_mode;
#[cfg(any(target_os = "linux", target_os = "macos"))]
#[path = "proxy_integration/turn_wrap_up.rs"]
mod turn_wrap_up;

#[path = "proxy_integration/reply_draft_stream.rs"]
mod reply_draft_stream;

async fn env_guard() -> tokio::sync::MutexGuard<'static, ()> {
    ENV_MUTEX.get_or_init(|| Mutex::new(())).lock().await
}

struct EnvGuard {
    key: String,
    old: Option<String>,
}

impl EnvGuard {
    fn remove(key: &str) -> Self {
        let old = std::env::var(key).ok();
        unsafe { std::env::remove_var(key) };
        Self {
            key: key.to_string(),
            old,
        }
    }

    fn set(key: &str, value: impl AsRef<str>) -> Self {
        let old = std::env::var(key).ok();
        unsafe { std::env::set_var(key, value.as_ref()) };
        Self {
            key: key.to_string(),
            old,
        }
    }
}

impl Drop for EnvGuard {
    fn drop(&mut self) {
        if let Some(ref value) = self.old {
            unsafe { std::env::set_var(&self.key, value) };
        } else {
            unsafe { std::env::remove_var(&self.key) };
        }
    }
}

struct ChildGuard {
    shutdown: Option<oneshot::Sender<()>>,
}

impl ChildGuard {
    fn new(shutdown: oneshot::Sender<()>) -> Self {
        Self {
            shutdown: Some(shutdown),
        }
    }
}

impl Drop for ChildGuard {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown.take() {
            let _ = tx.send(());
        }
    }
}

const PROXY_RESPONSE_FIXTURE: &str = include_str!("fixtures/proxy_responses_success.sse");

#[derive(Clone, Copy)]
enum StubResponse {
    Success,
    HttpError(u16),
    ReadReference,
    EmptyFinal,
    /// A final answer that is a retryable gateway error, with no files.
    UpstreamErrorSummary,
    /// A stop cuts the turn off while this request is open (optionally after
    /// the turn wrote `UNPUBLISHED_FILE`): the stub cancels `stop` and answers
    /// only once `stopped_request_released` is cancelled.
    CutOff {
        writes_file: bool,
    },
}

struct StubState {
    workspace: PathBuf,
    expected_token: String,
    expected_account_id: Option<String>,
    responses: Vec<StubResponse>,
    request_index: AtomicUsize,
    stop: JobCancelSignal,
    stopped_request_released: JobCancelSignal,
}

impl StubState {
    fn new(
        workspace: PathBuf,
        expected_token: String,
        expected_account_id: Option<String>,
        responses: Vec<StubResponse>,
    ) -> Self {
        assert!(
            !responses.is_empty(),
            "stub server must be configured with at least one response"
        );
        Self {
            workspace,
            expected_token,
            expected_account_id,
            responses,
            request_index: AtomicUsize::new(0),
            stop: JobCancelSignal::new(),
            stopped_request_released: JobCancelSignal::new(),
        }
    }

    fn next_response(&self) -> StubResponse {
        let index = self.request_index.fetch_add(1, Ordering::SeqCst);
        *self
            .responses
            .get(index)
            .or_else(|| self.responses.last())
            .expect("stub responses configuration missing fallback")
    }
}

async fn spawn_stub_chatgpt_server_with_responses(
    workspace: PathBuf,
    expected_token: String,
    expected_account_id: Option<String>,
    responses: Vec<StubResponse>,
) -> Result<(SocketAddr, oneshot::Sender<()>, Arc<StubState>)> {
    let state = Arc::new(StubState::new(
        workspace,
        expected_token,
        expected_account_id,
        responses,
    ));
    let app = Router::new()
        .route("/backend-api/codex/responses", post(handle_stub_chatgpt))
        .with_state(state.clone());

    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .context("failed to bind stub ChatGPT listener")?;
    let addr = listener.local_addr()?;
    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();

    tokio::spawn(async move {
        if let Err(error) = axum::serve(listener, app.into_make_service())
            .with_graceful_shutdown(async move {
                let _ = shutdown_rx.await;
            })
            .await
        {
            eprintln!("[proxy-integration] stub ChatGPT server exited with error: {error}");
        }
    });

    Ok((addr, shutdown_tx, state))
}

async fn spawn_stub_chatgpt_server(
    workspace: PathBuf,
    expected_token: String,
    expected_account_id: Option<String>,
) -> Result<(SocketAddr, oneshot::Sender<()>)> {
    let (addr, shutdown, _) = spawn_stub_chatgpt_server_with_responses(
        workspace,
        expected_token,
        expected_account_id,
        vec![StubResponse::Success],
    )
    .await?;
    Ok((addr, shutdown))
}

async fn handle_stub_chatgpt(
    State(state): State<Arc<StubState>>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> impl IntoResponse {
    println!("[stub] received proxy request");
    let expected_header = format!("Bearer {}", state.expected_token);
    let auth_value = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_string();
    println!(
        "[stub] auth header present: {}",
        if auth_value.is_empty() { "no" } else { "yes" }
    );
    assert_eq!(
        auth_value, expected_header,
        "proxy forwarded unexpected authorization header"
    );
    let account_id_header = headers
        .get("chatgpt-account-id")
        .or_else(|| headers.get("ChatGPT-Account-Id"))
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_string())
        .filter(|value| !value.is_empty());
    println!(
        "[stub] account id header: {:?} (expected {:?})",
        account_id_header, state.expected_account_id
    );
    match (&state.expected_account_id, account_id_header.as_ref()) {
        (Some(expected), Some(actual)) => assert_eq!(
            actual, expected,
            "proxy forwarded unexpected chatgpt account id header"
        ),
        (None, None) => {}
        (None, Some(actual)) => panic!(
            "proxy forwarded unexpected chatgpt account id header: {}",
            actual
        ),
        (Some(expected), None) => panic!(
            "proxy omitted chatgpt account id header; expected {}",
            expected
        ),
    }
    match state.next_response() {
        StubResponse::Success => {
            let target_file = state.workspace.join("abc.md");
            if let Some(parent) = target_file.parent() {
                if let Err(error) = fs::create_dir_all(parent) {
                    panic!("failed to prepare stub workspace directory: {error}");
                }
            }
            if let Err(error) = fs::write(&target_file, "xyz\n") {
                panic!(
                    "failed to write stub file {}: {error}",
                    target_file.display()
                );
            }
            println!(
                "[stub] wrote file {} exists={}",
                target_file.display(),
                target_file.exists()
            );

            let payloads = load_fixture_payloads();

            let stream = stream::iter(payloads.into_iter().map(|payload| {
                println!("[stub] sending data: {}", payload);
                Ok::<Event, Infallible>(Event::default().data(payload))
            }));

            Sse::new(stream).into_response()
        }
        StubResponse::HttpError(code) => {
            let status = StatusCode::from_u16(code).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
            (
                status,
                Json(json!({
                    "error": format!("stubbed failure with status {code}")
                })),
            )
                .into_response()
        }
        StubResponse::CutOff { writes_file } => {
            if writes_file {
                fs::write(
                    state.workspace.join(UNPUBLISHED_FILE),
                    UNPUBLISHED_FILE_CONTENT,
                )
                .expect("write the cut-off attempt's file");
            }
            // The stop requeues the job while this request is open: the turn
            // loses its lease and never reads this answer.
            state.stop.cancel();
            state.stopped_request_released.cancelled().await;
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "the turn was stopped" })),
            )
                .into_response()
        }
        response @ (StubResponse::ReadReference
        | StubResponse::EmptyFinal
        | StubResponse::UpstreamErrorSummary) => {
            // Unlike Success, this fixture never changes the workspace. Any
            // changed bytes therefore came from processing the final descriptor.
            // The API-key proxy leg requests JSON, even when native Codex asks
            // the proxy for SSE. Returning the ChatGPT SSE fixture here would
            // test transport retries instead of final-result normalization.
            assert_eq!(payload.get("stream"), Some(&Value::Bool(false)));
            assert!(
                payload
                    .pointer("/text/format/schema/properties/requiresContextLookup")
                    .is_none(),
                "read-reference fixtures must bypass routing"
            );
            Json(read_reference_fixture_response(match response {
                StubResponse::ReadReference => Some(read_reference_answer()),
                StubResponse::UpstreamErrorSummary => Some(json!({
                    "summary": "unexpected status 502 Bad Gateway: upstream request failed",
                    "code": "",
                    "suggestions": [],
                    "actions": [],
                    "files": [],
                })),
                _ => None,
            }))
            .into_response()
        }
    }
}

const READ_REFERENCE_CONTENT: &str = "deployment_status=READY_FOR_REVIEW\n";

fn read_reference_answer() -> Value {
    json!({
        "summary": "Read reference.txt: deployment_status is READY_FOR_REVIEW.",
        "code": "",
        "suggestions": [],
        "actions": [],
        "files": [{
            "path": "reference.txt",
            "workspacePath": "reference.txt",
            "change": "read",
            // Reproduce the bug: a display reference includes a model's copy
            // of the file with its final newline missing.
            "content": READ_REFERENCE_CONTENT.trim_end_matches('\n'),
        }],
    })
}

/// A Responses API answer whose final message is `answer`, or one with no
/// final message.
fn read_reference_fixture_response(answer: Option<Value>) -> Value {
    let include_final = answer.is_some();
    let answer = answer.unwrap_or_default();
    let output = if include_final {
        vec![json!({
            "id": format!("msg_{}", Uuid::new_v4()),
            "type": "message",
            "role": "assistant",
            "status": "completed",
            "phase": "final_answer",
            "content": [{ "type": "output_text", "text": answer.to_string() }],
        })]
    } else {
        Vec::new()
    };
    json!({
        "id": format!("resp_{}", Uuid::new_v4()),
        "object": "response",
        "status": "completed",
        "model": "gpt-5.5",
        "output": output,
        "metadata": if include_final { json!({ "codex": { "final": answer } }) } else { json!({}) },
        "usage": { "input_tokens": 42, "output_tokens": 12, "total_tokens": 54 },
    })
}

fn load_fixture_payloads() -> Vec<String> {
    PROXY_RESPONSE_FIXTURE
        .split("\n\n")
        .filter_map(|chunk| {
            let data = chunk
                .lines()
                .filter_map(|line| line.strip_prefix("data:").map(|value| value.trim()))
                .collect::<Vec<_>>();

            if data.is_empty() {
                return None;
            }

            Some(data.join("\n"))
        })
        .collect()
}

fn count_playwright_cli_command_executions(artifacts: &[Value]) -> usize {
    artifacts
        .iter()
        .filter(|artifact| {
            artifact
                .get("kind")
                .and_then(Value::as_str)
                .map(|kind| kind == "codex/run-log")
                .unwrap_or(false)
        })
        .flat_map(|artifact| {
            artifact
                .get("events")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
        })
        .filter(|event| is_playwright_cli_command_execution_event(event))
        .count()
}

fn count_playwright_cli_command_executions_in_events(events: &[Value]) -> usize {
    events
        .iter()
        .filter(|event| is_playwright_cli_command_execution_event(event))
        .count()
}

fn count_command_executions_in_events(events: &[Value]) -> usize {
    events
        .iter()
        .filter(|event| {
            event
                .pointer("/item/type")
                .and_then(Value::as_str)
                .is_some_and(|kind| kind == "command_execution")
        })
        .count()
}

fn is_playwright_cli_command_execution_event(event: &Value) -> bool {
    let event_type = event
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if !matches!(
        event_type,
        "item.started" | "item.updated" | "item.completed"
    ) {
        return false;
    }

    let Some(item) = event.get("item").and_then(Value::as_object) else {
        return false;
    };
    if item
        .get("type")
        .and_then(Value::as_str)
        .map(|kind| kind != "command_execution")
        .unwrap_or(true)
    {
        return false;
    }

    // Heuristic: Playwright CLI runs connect to the shared headed browser via CDP.
    // Detect the CDP attach snippet in the logged command payload.
    serde_json::to_string(event)
        .unwrap_or_default()
        .contains("connectOverCDP")
}

fn count_mcp_tool_calls_in_events_by_tool_prefix(events: &[Value], tool_prefix: &str) -> usize {
    events
        .iter()
        .filter(|event| {
            let event_type = event
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if !matches!(
                event_type,
                "item.started" | "item.updated" | "item.completed"
            ) {
                return false;
            }

            let Some(item) = event.get("item").and_then(Value::as_object) else {
                return false;
            };
            if item
                .get("type")
                .and_then(Value::as_str)
                .map(|kind| kind != "mcp_tool_call")
                .unwrap_or(true)
            {
                return false;
            }

            item.get("tool")
                .and_then(Value::as_str)
                .map(|tool| tool.to_ascii_lowercase().starts_with(tool_prefix))
                .unwrap_or(false)
        })
        .count()
}

fn dump_codex_events_tail(label: &str, events: &[Value]) {
    let total_events = events.len();
    let playwright_cli_calls = count_playwright_cli_command_executions_in_events(events);
    let tail = events
        .iter()
        .rev()
        .take(12)
        .cloned()
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect::<Vec<_>>();
    eprintln!(
        "[{label}] events={} playwright_cli_calls={} tail={}",
        total_events,
        playwright_cli_calls,
        serde_json::to_string_pretty(&tail).unwrap_or_else(|_| "[]".to_string())
    );
}

fn escape_toml_string(value: &str) -> String {
    value.replace('\\', "\\\\").replace('\"', "\\\"")
}

fn extract_browser_thread_id(state: &Value) -> Option<String> {
    state
        .as_object()
        .and_then(|map| map.get("browserThreadId").or_else(|| map.get("threadId")))
        .and_then(Value::as_str)
        .map(ToString::to_string)
}

fn dump_job_failure_debug(error: &anyhow::Error) {
    if let Some(message) = extract_job_failure_message(error) {
        eprintln!("[live-browser-sim] structured failure message: {message}");
    }
    let Some(artifacts) = extract_job_failure_artifacts(error) else {
        eprintln!("[live-browser-sim] no structured artifacts attached to failure");
        return;
    };
    eprintln!(
        "[live-browser-sim] structured artifacts: {} (playwright_cli_calls={})",
        artifacts.len(),
        count_playwright_cli_command_executions(artifacts)
    );
    let artifact_kinds = artifacts
        .iter()
        .filter_map(|artifact| {
            artifact
                .get("kind")
                .and_then(Value::as_str)
                .map(ToString::to_string)
        })
        .collect::<Vec<_>>();
    eprintln!("[live-browser-sim] artifact kinds: {:?}", artifact_kinds);

    let mut codex_log_found = false;
    for artifact in artifacts.iter() {
        if artifact
            .get("kind")
            .and_then(Value::as_str)
            .map(|kind| kind == "codex/run-log")
            .unwrap_or(false)
        {
            codex_log_found = true;
            if let Some(events) = artifact.get("events").and_then(Value::as_array) {
                let total_events = events.len();
                let tail = events
                    .iter()
                    .rev()
                    .take(8)
                    .cloned()
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                    .collect::<Vec<_>>();
                eprintln!(
                    "[live-browser-sim] codex/run-log events={} tail={}",
                    total_events,
                    serde_json::to_string_pretty(&tail).unwrap_or_else(|_| "[]".to_string())
                );
            }
        } else {
            eprintln!(
                "[live-browser-sim] artifact detail: {}",
                serde_json::to_string_pretty(artifact).unwrap_or_else(|_| "{}".to_string())
            );
        }
    }
    if !codex_log_found {
        eprintln!("[live-browser-sim] no codex/run-log artifact found");
    }
}

/// The host's real Codex login, for the opt-in live tests only.
fn locate_codex_home() -> Result<PathBuf> {
    let home = std::env::var("HOME").context("$HOME environment variable is not set")?;
    let source_dir = Path::new(&home).join(".codex");
    let source_auth = source_dir.join("auth.json");

    if !source_auth.exists() {
        anyhow::bail!(
            "Codex credentials not found at {}; run `codex login` before executing this test.",
            source_auth.display()
        );
    }

    Ok(source_dir)
}

/// The ChatGPT login the stub ChatGPT server accepts. It has no refresh token,
/// so the proxy never calls the real token endpoint.
const INERT_CHATGPT_ACCESS_TOKEN: &str = "inert-proxy-chatgpt-access-token";
const INERT_CHATGPT_ACCOUNT_ID: &str = "inert-proxy-chatgpt-account";

/// Writes that login as `dir/auth.json`, a Codex home of the proxy's own.
fn write_inert_chatgpt_login(dir: &Path) -> Result<PathBuf> {
    let auth_path = dir.join("auth.json");
    fs::write(
        &auth_path,
        json!({
            "auth_mode": "chatgpt",
            "tokens": {
                "access_token": INERT_CHATGPT_ACCESS_TOKEN,
                "account_id": INERT_CHATGPT_ACCOUNT_ID,
            },
        })
        .to_string(),
    )
    .context("failed to write the proxy's inert ChatGPT login")?;
    Ok(auth_path)
}

/// Code-mode-only models run every tool in `codex-code-mode-host`, which runtime-agent looks for
/// beside its own executable: in these tests the test binary. Links the host that
/// `cargo build --features code-mode-host -p runtime-agent -p codex-code-mode-host` left in the
/// Cargo profile directory above it (support/code_mode_host.rs), as proxy_retry_budget does, and
/// fails naming that command when it is missing.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn stage_code_mode_host() -> Result<()> {
    static STAGED: OnceLock<std::result::Result<(), String>> = OnceLock::new();
    STAGED
        .get_or_init(|| {
            let stage = || -> Result<()> {
                let executable = std::env::current_exe()?;
                let deps = executable.parent().context("test binary directory")?;
                let name = runtime_agent::code_mode_host::EXECUTABLE_NAME;
                let built = code_mode_host_support::built_code_mode_host(deps, name).with_context(|| {
                    format!(
                        "a code-mode model needs {name} in the Cargo profile directory above {}; build it with `cargo build --features code-mode-host -p runtime-agent -p codex-code-mode-host` (see DEV_SETUP.md)",
                        deps.display()
                    )
                })?;
                let staged = deps.join(name);
                // Replace any earlier copy so a rebuilt host is the one under test.
                let _ = fs::remove_file(&staged);
                if fs::hard_link(&built, &staged).is_err() {
                    fs::copy(&built, &staged)?;
                }
                Ok(())
            };
            stage().map_err(|error| format!("{error:#}"))
        })
        .clone()
        .map_err(anyhow::Error::msg)
}

/// An embedded turn's job names no model, so the runtime runs it on the model it falls back
/// to, the own-AI default, which needs the code-mode host while it is code-mode-only.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn stage_code_mode_host_for_own_ai_default() -> Result<()> {
    if runtime_agent::code_mode_host::bundled_model_is_code_mode_only(
        runtime_contracts::own_ai_model::OWN_AI_DEFAULT_MODEL_ID,
    )? {
        stage_code_mode_host()?;
    }
    Ok(())
}

/// Runs this binary's `test_name` again in a child process that sets
/// `child_flag=1`, so the child runs the fixture itself. As in
/// proxy_retry_budget, the whole model-capable run has an owned HOME and an
/// empty inherited environment: it never consults host auth.
fn run_isolated_fixture(child_flag: &str, test_name: &str, label: &str) -> Result<()> {
    run_isolated_fixture_with(child_flag, test_name, label, |_| {})
}

fn run_isolated_fixture_with(
    child_flag: &str,
    test_name: &str,
    label: &str,
    configure: impl FnOnce(&mut std::process::Command),
) -> Result<()> {
    let isolated = TempDir::new()?;
    let home = isolated.path().join("home");
    let scratch = isolated.path().join("tmp");
    fs::create_dir_all(&home)?;
    fs::create_dir_all(&scratch)?;
    // macOS login zsh runs path_helper in /etc/zprofile, putting installed
    // tools ahead of the fixture's fake executables on PATH.
    #[cfg(target_os = "macos")]
    fs::write(home.join(".zshenv"), "unsetopt GLOBAL_RCS\n")?;
    let output_path = isolated.path().join("fixture-output.txt");
    let output = fs::File::create(&output_path)?;
    let mut command = std::process::Command::new(std::env::current_exe()?);
    command
        .args(["--exact", test_name, "--nocapture", "--test-threads=1"])
        .env_clear()
        .env(child_flag, "1")
        .env("HOME", &home)
        .env("TMPDIR", &scratch)
        .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
        .env("SHELL", "/bin/sh")
        .env("LANG", "C.UTF-8")
        .env("RUST_MIN_STACK", "33554432")
        .current_dir(&home)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::from(output.try_clone()?))
        .stderr(std::process::Stdio::from(output));
    configure(&mut command);
    let mut child = command.spawn()?;
    let deadline = std::time::Instant::now() + Duration::from_secs(120);
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if std::time::Instant::now() >= deadline {
            child.kill()?;
            child.wait()?;
            anyhow::bail!("isolated {label} fixture timed out");
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    anyhow::ensure!(
        status.success(),
        "isolated {label} fixture failed:\n{}",
        fs::read_to_string(output_path)?
    );
    Ok(())
}

fn reserve_port() -> Result<u16> {
    let socket = std::net::TcpListener::bind(("127.0.0.1", 0))
        .context("failed to bind ephemeral port for proxy")?;
    let port = socket.local_addr()?.port();
    drop(socket);
    Ok(port)
}

async fn wait_for_port(port: u16) -> Result<()> {
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        if Instant::now() > deadline {
            anyhow::bail!(
                "proxy did not start listening on port {} within timeout",
                port
            );
        }

        match tokio::net::TcpStream::connect(("127.0.0.1", port)).await {
            Ok(stream) => {
                drop(stream);
                return Ok(());
            }
            Err(_) => sleep(Duration::from_millis(100)).await,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ReadReferenceCase {
    Initial,
    Recovery,
    RequiredWrite,
    /// A required write on a job's first lease, in a checkout that already
    /// holds a file no turn published.
    RequiredWriteBesideUnpublishedFile,
    /// A required write on a job a stop requeued mid-turn: the cut-off
    /// attempt wrote `UNPUBLISHED_FILE`, and this attempt changes nothing.
    /// Each resumed case's checkout also holds `PARKED_FILE` from before the
    /// job, and main lacks the runtime's memory scaffold.
    ResumedRequiredWrite,
    /// The same, with this attempt's first answer a retryable gateway error.
    ResumedRequiredWriteAfterTransientError,
    /// The same, with no final answer from this attempt or its retry.
    ResumedRequiredWriteWithoutAFinalAnswer,
    /// A resumed required write whose cut-off attempt wrote nothing.
    ResumedRequiredWriteWithNothingNew,
}

impl ReadReferenceCase {
    fn required_write(self) -> bool {
        !matches!(self, Self::Initial | Self::Recovery)
    }

    fn resumed(self) -> bool {
        matches!(
            self,
            Self::ResumedRequiredWrite
                | Self::ResumedRequiredWriteAfterTransientError
                | Self::ResumedRequiredWriteWithoutAFinalAnswer
                | Self::ResumedRequiredWriteWithNothingNew
        )
    }

    fn in_git_checkout(self) -> bool {
        self.resumed() || self == Self::RequiredWriteBesideUnpublishedFile
    }

    /// The cut-off attempt wrote `UNPUBLISHED_FILE`.
    fn cut_off_attempt_writes(self) -> bool {
        self.resumed() && self != Self::ResumedRequiredWriteWithNothingNew
    }

    /// This attempt saves the file the cut-off attempt wrote.
    fn saves_the_cut_off_attempts_file(self) -> bool {
        self.cut_off_attempt_writes() && self != Self::ResumedRequiredWriteWithoutAFinalAnswer
    }

    /// The job's answer reads the reference file.
    fn reads_the_reference(self) -> bool {
        self != Self::ResumedRequiredWriteWithoutAFinalAnswer
    }

    /// How the job fails, when it does.
    fn failure(self) -> Option<&'static str> {
        (self == Self::ResumedRequiredWriteWithoutAFinalAnswer)
            .then_some("without returning a final assistant message")
    }

    /// A required write whose attempts only read the reference: after its recovery pass, its
    /// reply stands, with the runtime's "Nothing was changed." under it.
    fn changed_nothing(self) -> bool {
        self.required_write() && !self.saves_the_cut_off_attempts_file() && self.failure().is_none()
    }

    /// Why the job's last attempt retried, where the case checks it.
    fn retry_reason(self) -> Option<&'static str> {
        match self {
            Self::Initial | Self::Recovery | Self::ResumedRequiredWrite => None,
            Self::ResumedRequiredWriteAfterTransientError => Some("transient_upstream_error"),
            Self::ResumedRequiredWriteWithoutAFinalAnswer => {
                Some("missing_final_assistant_message")
            }
            Self::RequiredWrite
            | Self::RequiredWriteBesideUnpublishedFile
            | Self::ResumedRequiredWriteWithNothingNew => Some("no_file_changes"),
        }
    }
}

const UNPUBLISHED_FILE: &str = "ALIAS.md";
const UNPUBLISHED_FILE_CONTENT: &str = "# Alias\n";
/// Work in the folder before the job's first attempt: another turn's unsaved
/// work, or the person's own edit.
const PARKED_FILE: &str = "notes/parked.md";
const PARKED_FILE_CONTENT: &str = "# Parked\n";

/// Runs git in `dir` without the operator's own git configuration.
fn git_in(dir: &Path, args: &[&str]) -> Result<()> {
    let status = fixture_git::git_command()
        .args(args)
        .current_dir(dir)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .status()
        .context("failed to run git")?;
    anyhow::ensure!(status.success(), "git {args:?} failed: {status}");
    Ok(())
}

#[test]
fn codex_read_reference_preserves_file_bytes_via_proxy() -> Result<()> {
    run_read_reference_proxy_case(ReadReferenceCase::Initial)
}

#[test]
fn codex_read_reference_preserves_file_bytes_after_recovery_via_proxy() -> Result<()> {
    run_read_reference_proxy_case(ReadReferenceCase::Recovery)
}

#[test]
fn codex_read_reference_does_not_satisfy_required_write_via_proxy() -> Result<()> {
    run_read_reference_proxy_case(ReadReferenceCase::RequiredWrite)
}

#[test]
fn codex_read_reference_beside_unpublished_file_does_not_satisfy_required_write_via_proxy()
-> Result<()> {
    run_read_reference_proxy_case(ReadReferenceCase::RequiredWriteBesideUnpublishedFile)
}

#[test]
fn codex_read_reference_on_resumed_job_saves_the_interrupted_attempts_file_via_proxy() -> Result<()>
{
    run_read_reference_proxy_case(ReadReferenceCase::ResumedRequiredWrite)
}

#[test]
fn codex_read_reference_on_resumed_job_retries_a_transient_gateway_error_via_proxy() -> Result<()> {
    run_read_reference_proxy_case(ReadReferenceCase::ResumedRequiredWriteAfterTransientError)
}

#[test]
fn codex_read_reference_on_resumed_job_without_a_final_answer_fails_via_proxy() -> Result<()> {
    run_read_reference_proxy_case(ReadReferenceCase::ResumedRequiredWriteWithoutAFinalAnswer)
}

#[test]
fn codex_read_reference_on_resumed_job_with_nothing_new_does_not_satisfy_required_write_via_proxy()
-> Result<()> {
    run_read_reference_proxy_case(ReadReferenceCase::ResumedRequiredWriteWithNothingNew)
}

fn run_read_reference_proxy_case(case: ReadReferenceCase) -> Result<()> {
    const STACK_SIZE: usize = 32 * 1024 * 1024;
    std::thread::Builder::new()
        .name("codex-read-reference-proxy-test".to_string())
        .stack_size(STACK_SIZE)
        .spawn(move || {
            tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .worker_threads(2)
                .thread_stack_size(STACK_SIZE)
                .build()?
                .block_on(read_reference_proxy_case(case))
        })?
        .join()
        .map_err(|_| anyhow::anyhow!("read-reference proxy test panicked"))?
}

async fn read_reference_proxy_case(case: ReadReferenceCase) -> Result<()> {
    let _env_guard = env_guard().await;
    let workspace_root = TempDir::new()?;
    let runtime_home = TempDir::new()?;
    let project_id = Uuid::new_v4();
    let workspace = workspace_root.path().join(project_id.to_string());
    fs::create_dir_all(&workspace)?;
    fs::write(workspace.join("reference.txt"), READ_REFERENCE_CONTENT)?;
    let sentinel = b"untouched sentinel\r\n";
    fs::write(workspace.join("sentinel.txt"), sentinel)?;
    if case.in_git_checkout() {
        // Main holds neither the runtime's memory scaffold nor anything the
        // job wrote: the turn's own scaffold copies stay unpublished.
        git_in(&workspace, &["init", "-q", "-b", "main"])?;
        git_in(&workspace, &["add", "reference.txt", "sentinel.txt"])?;
        git_in(
            &workspace,
            &[
                "-c",
                "user.name=Instafy Test",
                "-c",
                "user.email=test@instafy.invalid",
                "commit",
                "-q",
                "-m",
                "main",
            ],
        )?;
    }
    if case == ReadReferenceCase::RequiredWriteBesideUnpublishedFile {
        fs::write(workspace.join(UNPUBLISHED_FILE), UNPUBLISHED_FILE_CONTENT)?;
    }
    if case.resumed() {
        fs::create_dir_all(workspace.join("notes"))?;
        fs::write(workspace.join(PARKED_FILE), PARKED_FILE_CONTENT)?;
    }

    // This path is entirely local and uses constructed inert credentials. It
    // must not load the operator's auth.json or enable controller integration.
    let mut settings = [
        "PROXY_CONTROLLER_BASE_URL",
        "CONTROLLER_BASE_URL",
        "CONTROLLER_INTERNAL_TOKEN",
        "PROXY_CREDENTIAL_LEASE_TOKEN",
        "PROXY_SIGNING_SECRET",
        "PROXY_PINNED_MODEL",
        "CODEX_PROFILE",
        "CODEX_BASE_INSTRUCTIONS",
    ]
    .into_iter()
    .map(EnvGuard::remove)
    .collect::<Vec<_>>();
    for (key, value) in [
        ("PROXY_REQUIRE_CONTROLLER_AUTH", "false"),
        ("PROXY_REQUIRE_CREDENTIAL_CLAIM", "false"),
        ("OPENAI_API_KEY", "inert-runtime-proxy-key"),
        ("CODEX_API_KEY", "inert-runtime-proxy-key"),
        ("CODEX_MODEL", "gpt-5.5"),
        ("CODEX_MODEL_PROVIDER", "openai"),
        ("CODEX_DISABLED", "false"),
        ("CODEX_SANDBOX_MODE", "workspace-write"),
        ("CODEX_RUNTIME_REASONING_EFFORT", "low"),
    ] {
        settings.push(EnvGuard::set(key, value));
    }
    settings.push(EnvGuard::set(
        "CODEX_HOME",
        runtime_home.path().to_string_lossy(),
    ));
    let runtime_auth = runtime_home.path().join("auth.json");
    fs::write(
        &runtime_auth,
        json!({ "OPENAI_API_KEY": "inert-runtime-proxy-key" }).to_string(),
    )?;
    settings.push(EnvGuard::set(
        "CODEX_AUTH_PATH",
        runtime_auth.to_string_lossy(),
    ));

    let mut responses = Vec::new();
    if case.resumed() {
        responses.push(StubResponse::CutOff {
            writes_file: case.cut_off_attempt_writes(),
        });
    }
    responses.extend(match case {
        ReadReferenceCase::Recovery => vec![StubResponse::EmptyFinal, StubResponse::ReadReference],
        ReadReferenceCase::ResumedRequiredWriteWithoutAFinalAnswer => {
            vec![StubResponse::EmptyFinal]
        }
        ReadReferenceCase::ResumedRequiredWriteAfterTransientError => {
            vec![
                StubResponse::UpstreamErrorSummary,
                StubResponse::ReadReference,
            ]
        }
        _ => vec![StubResponse::ReadReference],
    });
    let (stub_addr, stub_shutdown, stub_state) = spawn_stub_chatgpt_server_with_responses(
        workspace.clone(),
        "inert-canned-provider-key".to_string(),
        None,
        responses,
    )
    .await?;
    let stub_guard = ChildGuard::new(stub_shutdown);
    let proxy_port = reserve_port()?;
    let proxy_addr = SocketAddr::from(([127, 0, 0, 1], proxy_port));
    let credentials = auth::Credentials::ApiKey {
        key: "inert-canned-provider-key".to_string(),
        endpoint: Some(format!("http://{stub_addr}/backend-api/codex/responses")),
        default_model: Some("gpt-5.5".to_string()),
    };
    let (shutdown_tx, shutdown_rx) = oneshot::channel();
    let proxy_task = tokio::spawn(proxy::run_proxy_with_shutdown(
        proxy_addr,
        Some(credentials),
        async move {
            let _ = shutdown_rx.await;
        },
    ));
    let proxy_guard = ChildGuard::new(shutdown_tx);
    wait_for_port(proxy_port).await?;
    settings.push(EnvGuard::set(
        "OPENAI_BASE_URL",
        format!("http://{proxy_addr}/v1"),
    ));

    let processor = JobProcessor::new(Arc::new(Config {
        controller_base_url: Url::parse("http://127.0.0.1:9")?,
        controller_jwks_url: Url::parse("http://127.0.0.1:9/.well-known/jwks.json")?,
        project_id,
        runtime_id: None,
        runtime_lease_id: None,
        provider: "test-runtime".to_string(),
        runtime_version: "test".to_string(),
        capabilities: json!({}),
        metadata: json!({}),
        lease_scope: None,
        workspace_manifest: None,
        tenant_projects: Vec::new(),
        parent_lease_id: None,
        poll_interval: Duration::from_millis(10),
        lease_wait: Duration::ZERO,
        lease_max_jobs: 1,
        lease_seconds: 30,
        heartbeat_seconds: 30,
        workspace_root: workspace_root.path().to_path_buf(),
        project_workspace_override: None,
        strict_mode: false,
        dev_isolation_mode: false,
        display_name: None,
        origin: None,
        codex_bin: None,
        require_codex_bin: false,
        runtime_access_token: None,
        parent_dispositions_runtime_on_shutdown: false,
    }));
    let required_write = case.required_write();
    let job = LeaseJob {
        id: Uuid::new_v4(),
        intent: Some("feature".to_string()),
        project_id: Some(project_id),
        run_id: Some(Uuid::new_v4()),
        conversation_id: None,
        session_id: None,
        credential_id: None,
        payload: json!({
            "prompt_text": if required_write {
                "Change the deployment_status in reference.txt to APPROVED."
            } else {
                "Read reference.txt and report deployment_status; do not edit any files."
            },
            "metadata": {
                "execution_mode": "apply",
                // Isolate final-result normalization from the routing model.
                "agentRoutingPreflight": {},
                "runtimeExpectations": {
                    "workspaceFileChanges": required_write,
                    "commandExecution": false,
                    "genericMcpToolExecution": false,
                },
            },
        }),
        proxy: None,
        controller_token: None,
        controller_token_scopes: None,
        controller_token_expires_at: None,
        workspace_token: None,
        workspace_token_scopes: None,
        workspace_token_expires_at: None,
        lease_attempts: 1,
        grants: Vec::new(),
        grant_token: None,
        engine: None,
        claude_code_login_id: None,
    };
    let registration = registration_for_live(Uuid::new_v4());
    // Where a write turn records how its folder began, until its job ends.
    let start_record = workspace
        .join(".git/instafy-turn-baselines")
        .join(format!("{}.json", job.id));
    let mut cut_off_attempt_kept_its_start_record = None;
    let job = if case.resumed() {
        // The job's first lease: a stop requeues the job mid-turn.
        let cut_off = tokio::time::timeout(
            Duration::from_secs(60),
            processor.run_apply_job(
                &registration,
                &job,
                true,
                None,
                Some(stub_state.stop.clone()),
                None,
            ),
        )
        .await
        .context("cut-off attempt timed out")?;
        stub_state.stopped_request_released.cancel();
        let error = cut_off
            .err()
            .context("the stop should cut the first attempt off")?;
        assert!(
            error
                .chain()
                .any(|cause| cause.to_string().contains("lease lost")),
            "the cut-off attempt should end on its lost lease: {error:?}"
        );
        cut_off_attempt_kept_its_start_record = Some(start_record.exists());
        // The lease that resumes it.
        LeaseJob {
            lease_attempts: 2,
            ..job
        }
    } else {
        job
    };
    let (sender, mut messages) = tokio::sync::mpsc::unbounded_channel();
    let result = tokio::time::timeout(
        Duration::from_secs(60),
        processor.run_apply_job(
            &registration,
            &job,
            true,
            Some(JobProgress {
                sender,
                status: Arc::new(AtomicBool::new(true)),
                reply_draft: None,
            }),
            None,
            None,
        ),
    )
    .await
    .context("read-reference apply job timed out")?;

    assert_eq!(
        fs::read(workspace.join("reference.txt"))?,
        READ_REFERENCE_CONTENT.as_bytes()
    );
    assert_eq!(fs::read(workspace.join("sentinel.txt"))?, sentinel);
    if case == ReadReferenceCase::RequiredWriteBesideUnpublishedFile
        || case.cut_off_attempt_writes()
    {
        assert_eq!(
            fs::read_to_string(workspace.join(UNPUBLISHED_FILE))?,
            UNPUBLISHED_FILE_CONTENT
        );
    }
    if case.resumed() {
        assert_eq!(
            fs::read_to_string(workspace.join(PARKED_FILE))?,
            PARKED_FILE_CONTENT
        );
    }
    let mut retries = Vec::new();
    while let Ok(message) = messages.try_recv() {
        if let Some(metadata) = message.metadata
            && metadata.get("kind").and_then(Value::as_str) == Some("codex_retry")
        {
            retries.push(metadata);
        }
    }
    let expected_retries = usize::from(!matches!(
        case,
        ReadReferenceCase::Initial | ReadReferenceCase::ResumedRequiredWrite
    ));
    let result_diagnostics = match &result {
        Ok(execution) => json!({
            "status": "completed",
            "expectedReadSummary": execution.summary == "Read reference.txt: deployment_status is READY_FOR_REVIEW.",
            "artifactKinds": execution.artifacts.iter().filter_map(|artifact| artifact.get("kind").and_then(Value::as_str)).collect::<Vec<_>>(),
        }),
        Err(error) => json!({
            "status": "failed",
            "kind": if extract_job_failure_message(error).is_some() { "job_failure" } else { "execution_error" },
            "jobFailureMessage": extract_job_failure_message(error).map(|message| message.chars().take(240).collect::<String>()),
            "errorChainDepth": error.chain().count(),
        }),
    };
    assert_eq!(
        retries.len(),
        expected_retries,
        "result={result_diagnostics}; retry metadata={retries:?}"
    );
    if let Some(reason) = case.retry_reason() {
        assert_eq!(
            retries[0]["reason"], reason,
            "result={result_diagnostics}; retry metadata={retries:?}"
        );
    }
    assert_eq!(
        stub_state.request_index.load(Ordering::SeqCst),
        1 + expected_retries + usize::from(case.resumed()),
        "result={result_diagnostics}; retry metadata={retries:?}"
    );

    let artifacts = if let Some(failure) = case.failure() {
        let error = result.expect_err("the job should fail");
        let message = extract_job_failure_message(&error)
            .map(str::to_owned)
            .unwrap_or_else(|| error.to_string());
        assert!(message.contains(failure), "job failure: {message}");
        extract_job_failure_artifacts(&error)
            .context("required-write failure should preserve the read artifact")?
            .to_vec()
    } else {
        let execution = result.context("read-reference apply job failed")?;
        let reply = "Read reference.txt: deployment_status is READY_FOR_REVIEW.";
        if case.changed_nothing() {
            assert_eq!(
                execution.summary,
                format!("{reply}\n\nNothing was changed.")
            );
        } else {
            assert_eq!(execution.summary, reply);
        }
        execution.artifacts
    };
    if case.reads_the_reference() {
        let files = artifacts
            .iter()
            .find(|artifact| artifact.get("kind").and_then(Value::as_str) == Some("apply/files"))
            .and_then(|artifact| artifact.get("files"))
            .and_then(Value::as_array)
            .context("read reference should remain visible in apply/files")?;
        let reference = files
            .iter()
            .find(|file| file["workspacePath"] == "reference.txt")
            .context("apply/files should list the read reference")?;
        assert_eq!(reference["path"], "reference.txt");
        assert_eq!(reference["change"], "read");
        assert_eq!(reference["changeType"], "read");
        assert!(
            reference.get("content").is_none(),
            "display references must not retain inline write content"
        );
        let saves_unpublished_file = case.saves_the_cut_off_attempts_file();
        // Nothing the folder held before the job (the parked file, the memory
        // scaffold) counts as the turn's.
        assert_eq!(
            files.len(),
            1 + usize::from(saves_unpublished_file),
            "apply/files={files:?}"
        );
        if saves_unpublished_file {
            // The resumed turn counts the cut-off attempt's file as its own and
            // hands it to the save (this harness has no controller to save to).
            let unpublished = files
                .iter()
                .find(|file| file["workspacePath"] == UNPUBLISHED_FILE)
                .context("apply/files should list the interrupted attempt's file")?;
            assert_eq!(unpublished["changeType"], "created");
            assert!(
                artifacts.iter().any(|artifact| {
                    artifact.get("kind").and_then(Value::as_str) == Some("origin/apply-skipped")
                        && artifact.pointer("/metadata/reason").and_then(Value::as_str)
                            == Some("missing_controller_token")
                }),
                "the turn should hand the file to the save"
            );
        }
    }
    if let Some(kept) = cut_off_attempt_kept_its_start_record {
        assert!(
            kept,
            "the cut-off attempt should keep the record of how its folder began"
        );
        assert!(
            !start_record.exists(),
            "the job's end should remove that record"
        );
    }

    drop(stub_guard);
    drop(proxy_guard);
    proxy_task
        .await
        .context("read-reference proxy task failed")??;
    Ok(())
}

#[test]
fn codex_embedded_via_proxy_creates_file() -> Result<()> {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    stage_code_mode_host_for_own_ai_default()?;
    const STACK_SIZE: usize = 32 * 1024 * 1024;
    let handle = std::thread::Builder::new()
        .name("codex-embedded-proxy-test".to_string())
        .stack_size(STACK_SIZE)
        .spawn(|| {
            let runtime = tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .thread_stack_size(STACK_SIZE)
                .build()
                .expect("failed to build tokio runtime for proxy test");
            runtime.block_on(codex_embedded_via_proxy_creates_file_inner())
        })
        .context("failed to spawn proxy test thread")?;

    handle
        .join()
        .map_err(|_| anyhow::anyhow!("proxy test thread panicked"))?
}

async fn codex_embedded_via_proxy_creates_file_inner() -> Result<()> {
    let _env_guard = env_guard().await;
    // The proxy loads an inert login of its own, never the host's login or key.
    let _guard_host_api_key = EnvGuard::remove("OPENAI_API_KEY");
    let proxy_auth_dir = TempDir::new().context("failed to create proxy credential directory")?;
    let proxy_auth_path = write_inert_chatgpt_login(proxy_auth_dir.path())?;

    let proxy_port = reserve_port()?;
    let proxy_addr: SocketAddr = format!("127.0.0.1:{}", proxy_port)
        .parse()
        .context("failed to parse proxy address")?;

    let project_id = Uuid::new_v4();
    let runtime_id = Uuid::new_v4();
    let credentials = auth::load_credentials(Some(&proxy_auth_path))
        .context("failed to load Codex credentials")?;

    let workspace_dir = TempDir::new().context("failed to create workspace directory")?;
    let _workspace_root = workspace_dir.path().to_path_buf();
    let runtime_codex_home =
        TempDir::new().context("failed to create temporary runtime Codex home directory")?;
    let runtime_auth_path = runtime_codex_home.path().join("auth.json");
    fs::write(
        &runtime_auth_path,
        json!({ "OPENAI_API_KEY": "integration-proxy-dummy-key" }).to_string(),
    )
    .context("failed to write runtime auth.json with dummy API key")?;

    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    let proxy_task = tokio::spawn({
        let proxy_credentials = credentials.clone();
        async move {
            proxy::run_proxy_with_shutdown(proxy_addr, Some(proxy_credentials), async move {
                let _ = shutdown_rx.await;
            })
            .await
        }
    });
    let proxy_guard = ChildGuard::new(shutdown_tx);

    wait_for_port(proxy_port).await?;

    let _guard_openai_base = EnvGuard::set("OPENAI_BASE_URL", format!("http://{proxy_addr}/v1"));
    let _guard_codex_api_key = EnvGuard::set("CODEX_API_KEY", "integration-proxy-dummy-key");
    let _guard_agent_key = EnvGuard::set("AGENT_LOGIN_KEY", "integration-agent-key");
    let _guard_runtime_token = EnvGuard::set("RUNTIME_ACCESS_TOKEN", "integration-runtime-token");
    let _guard_origin_id = EnvGuard::set("ORIGIN_ID", Uuid::new_v4().to_string());
    let _guard_project = EnvGuard::set("SPACE_ID", project_id.to_string());
    let _guard_workspace = EnvGuard::set(
        "WORKSPACE_DIR",
        _workspace_root.as_os_str().to_string_lossy(),
    );
    let _guard_runtime_type = EnvGuard::set("RUNTIME_TYPE", "integration-runtime");
    let _guard_runtime_version = EnvGuard::set("RUNTIME_VERSION", "integration-test");
    let _guard_strict = EnvGuard::set("RUNTIME_STRICT_MODE", "0");
    let _guard_isolation = EnvGuard::set("RUNTIME_DEV_ISOLATION", "0");
    let _guard_codex_home = EnvGuard::set(
        "CODEX_HOME",
        runtime_codex_home.path().as_os_str().to_string_lossy(),
    );
    let _guard_codex_auth = EnvGuard::set(
        "CODEX_AUTH_PATH",
        runtime_auth_path.as_os_str().to_string_lossy(),
    );

    let config = Config::from_env().context("failed to load runtime-agent config in test")?;
    let config = std::sync::Arc::new(config);
    let processor = JobProcessor::new(config.clone());

    let project_workspace = config.workspace_root.join(project_id.to_string());
    fs::create_dir_all(&project_workspace).with_context(|| {
        format!(
            "failed to prepare project workspace {:?}",
            project_workspace
        )
    })?;

    let (stub_addr, stub_shutdown) = spawn_stub_chatgpt_server(
        project_workspace.clone(),
        INERT_CHATGPT_ACCESS_TOKEN.to_string(),
        Some(INERT_CHATGPT_ACCOUNT_ID.to_string()),
    )
    .await
    .context("failed to start stub ChatGPT server")?;
    let stub_guard = ChildGuard::new(stub_shutdown);
    let stub_base = format!("http://{}", stub_addr);
    let _guard_chatgpt_endpoint = EnvGuard::set(
        "CODEX_CHATGPT_ENDPOINT",
        format!("{}/backend-api/codex/responses", stub_base),
    );
    let _guard_proxy_chatgpt_endpoint = EnvGuard::set(
        "CODEX_PROXY_CHATGPT_ENDPOINT",
        format!("{}/backend-api/codex/responses", stub_base),
    );

    let registration = registration_for_live(runtime_id);

    let job_id = Uuid::new_v4();
    let run_id = Uuid::new_v4();
    let prompt = "Create a markdown file named abc.md that contains only the text \"xyz\". Overwrite existing content if needed.";

    let job = LeaseJob {
        id: job_id,
        intent: Some("feature".to_string()),
        project_id: Some(project_id),
        run_id: Some(run_id),
        conversation_id: None,
        session_id: None,
        credential_id: None,
        payload: json!({
            "prompt_text": prompt,
            "metadata": {
                "execution_mode": "apply",
                "runtimeExpectations": {
                    "workspaceFileChanges": true
                }
            }
        }),
        proxy: None,
        controller_token: None,
        controller_token_scopes: None,
        controller_token_expires_at: None,
        workspace_token: None,
        workspace_token_scopes: None,
        workspace_token_expires_at: None,
        lease_attempts: 1,
        grants: Vec::new(),
        grant_token: None,
        engine: None,
        claude_code_login_id: None,
    };

    let execution = tokio::time::timeout(
        Duration::from_secs(300),
        processor.run_apply_job(&registration, &job, true, None, None, None),
    )
    .await
    .context("proxy-backed embedded job timed out")?
    .map_err(|error| {
        eprintln!("[test] run_apply_job error: {error}");
        eprintln!("[test] run_apply_job debug: {error:?}");
        for (idx, cause) in error.chain().enumerate() {
            eprintln!("[test]   cause {idx}: {cause}");
        }
        error
    })
    .context("proxy-backed embedded job failed")?;

    assert_eq!(
        execution.summary, "Created abc.md with the requested contents.",
        "stub run should surface the fixture-provided summary"
    );

    let apply_artifact = execution
        .artifacts
        .iter()
        .find(|artifact| {
            artifact
                .get("kind")
                .and_then(|value| value.as_str())
                .map(|kind| kind == "apply/files")
                .unwrap_or(false)
        })
        .unwrap_or_else(|| {
            eprintln!("[test] execution artifacts: {:#?}", execution.artifacts);
            panic!(
                "apply/files artifact missing from execution metadata: {:?}",
                execution.artifacts
            )
        });

    let files = apply_artifact
        .get("files")
        .and_then(|value| value.as_array())
        .unwrap_or_else(|| {
            panic!(
                "apply/files artifact missing files array: {:?}",
                apply_artifact
            )
        });
    assert_eq!(
        files.len(),
        1,
        "apply/files artifact should include a single file description: {:?}",
        files
    );

    let file_entry = &files[0];
    let file_path = file_entry
        .get("path")
        .and_then(|value| value.as_str())
        .expect("apply/files entry missing path");
    assert_eq!(
        file_path, "abc.md",
        "unexpected file path in apply artifact"
    );

    let workspace_path = file_entry
        .get("workspacePath")
        .and_then(|value| value.as_str())
        .expect("apply/files entry missing workspacePath");
    assert_eq!(
        workspace_path, "abc.md",
        "apply/files entry target workspace path mismatch"
    );

    let change_type = file_entry
        .get("change")
        .and_then(|value| value.get("type"))
        .and_then(|value| value.as_str())
        .or_else(|| {
            file_entry
                .get("changeType")
                .and_then(|value| value.as_str())
        })
        .unwrap_or_else(|| {
            panic!(
                "apply/files entry missing change metadata: {:?}",
                file_entry
            )
        });
    assert_eq!(
        change_type, "created",
        "apply/files entry should record a created change: {:?}",
        file_entry
    );

    drop(stub_guard);
    drop(proxy_guard);

    let proxy_result = proxy_task
        .await
        .context("proxy task join failed")?
        .context("proxy server returned error");
    proxy_result?;

    Ok(())
}

#[test]
fn codex_embedded_retries_after_stream_error() -> Result<()> {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    stage_code_mode_host_for_own_ai_default()?;
    const STACK_SIZE: usize = 32 * 1024 * 1024;
    let handle = std::thread::Builder::new()
        .name("codex-embedded-retry-test".to_string())
        .stack_size(STACK_SIZE)
        .spawn(|| {
            let runtime = tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .thread_stack_size(STACK_SIZE)
                .build()
                .expect("failed to build tokio runtime for retry test");
            runtime.block_on(codex_embedded_retries_after_stream_error_inner())
        })
        .context("failed to spawn retry test thread")?;

    handle
        .join()
        .map_err(|_| anyhow::anyhow!("retry test thread panicked"))?
}

async fn codex_embedded_retries_after_stream_error_inner() -> Result<()> {
    let _env_guard = env_guard().await;
    // The proxy loads an inert login of its own, never the host's login or key.
    let _guard_host_api_key = EnvGuard::remove("OPENAI_API_KEY");
    let proxy_auth_dir = TempDir::new().context("failed to create proxy credential directory")?;
    let proxy_auth_path = write_inert_chatgpt_login(proxy_auth_dir.path())?;

    let proxy_port = reserve_port()?;
    let proxy_addr: SocketAddr = format!("127.0.0.1:{}", proxy_port)
        .parse()
        .context("failed to parse proxy address")?;

    let project_id = Uuid::new_v4();
    let runtime_id = Uuid::new_v4();
    let credentials = auth::load_credentials(Some(&proxy_auth_path))
        .context("failed to load Codex credentials")?;

    let workspace_dir = TempDir::new().context("failed to create workspace directory")?;
    let workspace_root = workspace_dir.path().to_path_buf();
    let runtime_codex_home =
        TempDir::new().context("failed to create temporary runtime Codex home directory")?;
    let runtime_auth_path = runtime_codex_home.path().join("auth.json");
    fs::write(
        &runtime_auth_path,
        json!({ "OPENAI_API_KEY": "integration-proxy-dummy-key" }).to_string(),
    )
    .context("failed to write runtime auth.json with dummy API key")?;

    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    let proxy_task = tokio::spawn({
        let proxy_credentials = credentials.clone();
        async move {
            proxy::run_proxy_with_shutdown(proxy_addr, Some(proxy_credentials), async move {
                let _ = shutdown_rx.await;
            })
            .await
        }
    });
    let proxy_guard = ChildGuard::new(shutdown_tx);

    wait_for_port(proxy_port).await?;

    let _guard_openai_base = EnvGuard::set("OPENAI_BASE_URL", format!("http://{proxy_addr}/v1"));
    let _guard_codex_api_key = EnvGuard::set("CODEX_API_KEY", "integration-proxy-dummy-key");
    let _guard_agent_key = EnvGuard::set("AGENT_LOGIN_KEY", "integration-agent-key");
    let _guard_runtime_token = EnvGuard::set("RUNTIME_ACCESS_TOKEN", "integration-runtime-token");
    let _guard_origin_id = EnvGuard::set("ORIGIN_ID", Uuid::new_v4().to_string());
    let _guard_project = EnvGuard::set("SPACE_ID", project_id.to_string());
    let _guard_workspace = EnvGuard::set(
        "WORKSPACE_DIR",
        workspace_root.as_os_str().to_string_lossy(),
    );
    let _guard_runtime_type = EnvGuard::set("RUNTIME_TYPE", "integration-runtime");
    let _guard_runtime_version = EnvGuard::set("RUNTIME_VERSION", "integration-test");
    let _guard_strict = EnvGuard::set("RUNTIME_STRICT_MODE", "0");
    let _guard_isolation = EnvGuard::set("RUNTIME_DEV_ISOLATION", "0");
    let _guard_codex_home = EnvGuard::set(
        "CODEX_HOME",
        runtime_codex_home.path().as_os_str().to_string_lossy(),
    );
    let _guard_codex_auth = EnvGuard::set(
        "CODEX_AUTH_PATH",
        runtime_auth_path.as_os_str().to_string_lossy(),
    );

    let config = Config::from_env().context("failed to load runtime-agent config in retry test")?;
    let config = std::sync::Arc::new(config);
    let processor = JobProcessor::new(config.clone());

    let project_workspace = config.workspace_root.join(project_id.to_string());
    fs::create_dir_all(&project_workspace).with_context(|| {
        format!(
            "failed to prepare project workspace {:?}",
            project_workspace
        )
    })?;

    let (stub_addr, stub_shutdown, stub_state) = spawn_stub_chatgpt_server_with_responses(
        project_workspace.clone(),
        INERT_CHATGPT_ACCESS_TOKEN.to_string(),
        Some(INERT_CHATGPT_ACCOUNT_ID.to_string()),
        vec![StubResponse::HttpError(502), StubResponse::Success],
    )
    .await
    .context("failed to start stub ChatGPT server with retry behavior")?;
    let stub_guard = ChildGuard::new(stub_shutdown);
    let stub_base = format!("http://{}", stub_addr);
    let _guard_chatgpt_endpoint = EnvGuard::set(
        "CODEX_CHATGPT_ENDPOINT",
        format!("{}/backend-api/codex/responses", stub_base),
    );
    let _guard_proxy_chatgpt_endpoint = EnvGuard::set(
        "CODEX_PROXY_CHATGPT_ENDPOINT",
        format!("{}/backend-api/codex/responses", stub_base),
    );

    let registration = registration_for_live(runtime_id);

    let job_id = Uuid::new_v4();
    let run_id = Uuid::new_v4();
    let prompt = "Create a markdown file named abc.md that contains only the text \"xyz\". Overwrite existing content if needed.";

    let job = LeaseJob {
        id: job_id,
        intent: Some("feature".to_string()),
        project_id: Some(project_id),
        run_id: Some(run_id),
        conversation_id: None,
        session_id: None,
        credential_id: None,
        payload: json!({
            "prompt_text": prompt,
            "metadata": {
                "execution_mode": "apply"
            }
        }),
        proxy: None,
        controller_token: None,
        controller_token_scopes: None,
        controller_token_expires_at: None,
        workspace_token: None,
        workspace_token_scopes: None,
        workspace_token_expires_at: None,
        lease_attempts: 1,
        grants: Vec::new(),
        grant_token: None,
        engine: None,
        claude_code_login_id: None,
    };

    let execution = tokio::time::timeout(
        Duration::from_secs(300),
        processor.run_apply_job(&registration, &job, true, None, None, None),
    )
    .await
    .context("retry scenario job timed out")?
    .map_err(|error| {
        eprintln!("[retry-test] run_apply_job error: {error}");
        eprintln!("[retry-test] run_apply_job debug: {error:?}");
        for (idx, cause) in error.chain().enumerate() {
            eprintln!("[retry-test]   cause {idx}: {cause}");
        }
        error
    })
    .context("retry scenario job failed")?;

    assert_eq!(
        execution.summary, "Created abc.md with the requested contents.",
        "retry scenario should still surface the fixture-provided summary"
    );

    let request_attempts = stub_state.request_index.load(Ordering::SeqCst);
    assert!(
        request_attempts >= 2,
        "proxy should have been retried at least once, observed {} request(s)",
        request_attempts
    );

    let generated_file = project_workspace.join("abc.md");
    assert!(
        generated_file.exists(),
        "retry scenario did not create expected file at {}",
        generated_file.display()
    );

    drop(stub_guard);
    drop(proxy_guard);

    let proxy_result = proxy_task
        .await
        .context("proxy task join failed")?
        .context("proxy server returned error");
    proxy_result?;

    Ok(())
}

/// Runs a hand-run probe on a thread with the runtime agent's own stack. `#[tokio::test]` would
/// pin the probe's future on libtest's 2 MiB thread stack, and a probe holds a whole Codex turn:
/// one too large for that stack overflows before its first line runs, its `RUN_*` gate included,
/// and aborts every test after it in this binary.
fn run_probe<Fut>(
    name: &str,
    mut runtime: tokio::runtime::Builder,
    probe: fn() -> Fut,
) -> Result<()>
where
    Fut: std::future::Future<Output = Result<()>> + 'static,
{
    const RUNTIME_AGENT_STACK_SIZE: usize = 16 * 1024 * 1024;
    std::thread::Builder::new()
        .name(name.to_string())
        .stack_size(RUNTIME_AGENT_STACK_SIZE)
        .spawn(move || {
            runtime
                .enable_all()
                .thread_stack_size(RUNTIME_AGENT_STACK_SIZE)
                .build()?
                .block_on(probe())
        })
        .with_context(|| format!("failed to spawn the {name} thread"))?
        .join()
        .map_err(|_| anyhow::anyhow!("the {name} thread panicked"))?
}

#[test]
fn codex_proxy_live_creates_file() -> Result<()> {
    run_probe(
        "live-proxy-test",
        tokio::runtime::Builder::new_multi_thread(),
        codex_proxy_live_creates_file_inner,
    )
}

async fn codex_proxy_live_creates_file_inner() -> Result<()> {
    let _env_guard = env_guard().await;
    if std::env::var("RUN_LIVE_PROXY_TEST").ok().as_deref() != Some("1") {
        eprintln!(
            "[live-proxy-test] skipping (set RUN_LIVE_PROXY_TEST=1 to enable this integration check)"
        );
        return Ok(());
    }

    let auth_path = locate_codex_home()?.join("auth.json");
    let auth_contents =
        fs::read_to_string(&auth_path).context("failed to read host auth.json for proxy setup")?;
    let mut proxy_auth_json: Value =
        serde_json::from_str(&auth_contents).context("failed to parse host auth.json")?;

    let tokens = proxy_auth_json
        .get("tokens")
        .and_then(Value::as_object)
        .context("auth.json missing tokens; run `codex login`")?;
    if tokens
        .get("access_token")
        .and_then(Value::as_str)
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
        .is_none()
    {
        eprintln!(
            "[live-proxy-test] skipping (auth.json tokens missing access_token; run `codex login`)",
        );
        return Ok(());
    }

    if let Value::Object(ref mut obj) = proxy_auth_json {
        obj.remove("OPENAI_API_KEY");
    }

    let proxy_auth_dir = TempDir::new().context("failed to create proxy credential directory")?;
    let proxy_auth_path = proxy_auth_dir.path().join("auth.json");
    fs::write(&proxy_auth_path, serde_json::to_string(&proxy_auth_json)?)
        .context("failed to write sanitized proxy auth.json")?;

    let proxy_port = reserve_port()?;
    let proxy_addr: SocketAddr = format!("127.0.0.1:{proxy_port}")
        .parse()
        .context("failed to parse proxy address")?;

    let credentials = auth::load_credentials(Some(&proxy_auth_path))
        .context("failed to load Codex credentials")?;

    let workspace_dir = TempDir::new().context("failed to create workspace directory")?;
    let workspace_root = workspace_dir.path().to_path_buf();
    let runtime_codex_home =
        TempDir::new().context("failed to create temporary runtime Codex home directory")?;
    let runtime_auth_path = runtime_codex_home.path().join("auth.json");
    fs::write(
        &runtime_auth_path,
        json!({ "OPENAI_API_KEY": "integration-proxy-dummy-key" }).to_string(),
    )
    .context("failed to write runtime auth.json with dummy API key")?;

    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    let proxy_task = tokio::spawn({
        let credentials = credentials.clone();
        async move {
            proxy::run_proxy_with_shutdown(proxy_addr, Some(credentials), async move {
                let _ = shutdown_rx.await;
            })
            .await
        }
    });
    let proxy_guard = ChildGuard::new(shutdown_tx);

    wait_for_port(proxy_port).await?;

    let _guard_chatgpt_endpoint = EnvGuard::set(
        "CODEX_CHATGPT_ENDPOINT",
        format!("http://{proxy_addr}/backend-api/codex/responses"),
    );
    let _guard_proxy_endpoint = EnvGuard::set("CODEX_PROXY_CHATGPT_ENDPOINT", "");
    let _guard_openai_base = EnvGuard::set("OPENAI_BASE_URL", format!("http://{proxy_addr}/v1"));
    let _guard_openai_api_key = EnvGuard::set("OPENAI_API_KEY", "integration-proxy-dummy-key");
    let _guard_workspace = EnvGuard::set(
        "WORKSPACE_DIR",
        workspace_root.as_os_str().to_string_lossy(),
    );
    let project_id = Uuid::new_v4();
    let runtime_id = Uuid::new_v4();
    let _guard_project = EnvGuard::set("SPACE_ID", project_id.to_string());
    let _guard_agent_key = EnvGuard::set("AGENT_LOGIN_KEY", "integration-agent-key");
    let _guard_runtime_token = EnvGuard::set("RUNTIME_ACCESS_TOKEN", "integration-runtime-token");
    let _guard_origin_id = EnvGuard::set("ORIGIN_ID", Uuid::new_v4().to_string());
    let _guard_runtime_type = EnvGuard::set("RUNTIME_TYPE", "integration-runtime-live");
    let _guard_runtime_version = EnvGuard::set("RUNTIME_VERSION", "integration-test-live");
    let _guard_strict = EnvGuard::set("RUNTIME_STRICT_MODE", "0");
    let _guard_isolation = EnvGuard::set("RUNTIME_DEV_ISOLATION", "0");
    let _guard_codex_home = EnvGuard::set(
        "CODEX_HOME",
        runtime_codex_home.path().as_os_str().to_string_lossy(),
    );
    let _guard_codex_auth = EnvGuard::set(
        "CODEX_AUTH_PATH",
        runtime_auth_path.as_os_str().to_string_lossy(),
    );

    let config = Config::from_env().context("failed to load runtime-agent config in live test")?;
    let config = std::sync::Arc::new(config);
    let processor = JobProcessor::new(config.clone());

    let project_workspace = config.workspace_root.join(project_id.to_string());
    fs::create_dir_all(&project_workspace).with_context(|| {
        format!(
            "failed to prepare live project workspace {:?}",
            project_workspace
        )
    })?;

    let job_id = Uuid::new_v4();
    let run_id = Uuid::new_v4();
    let prompt = "Create a markdown file named abc.md that contains only the text \"xyz\". Overwrite existing content if needed.";

    let job = LeaseJob {
        id: job_id,
        intent: Some("feature".to_string()),
        project_id: Some(project_id),
        run_id: Some(run_id),
        conversation_id: None,
        session_id: None,
        credential_id: None,
        payload: json!({
            "prompt_text": prompt,
            "metadata": {
                "execution_mode": "apply"
            }
        }),
        proxy: None,
        controller_token: None,
        controller_token_scopes: None,
        controller_token_expires_at: None,
        workspace_token: None,
        workspace_token_scopes: None,
        workspace_token_expires_at: None,
        lease_attempts: 1,
        grants: Vec::new(),
        grant_token: None,
        engine: None,
        claude_code_login_id: None,
    };

    let execution = tokio::time::timeout(
        Duration::from_secs(300),
        processor.run_apply_job(
            &registration_for_live(runtime_id),
            &job,
            true,
            None,
            None,
            None,
        ),
    )
    .await
    .context("live proxy job timed out")??;

    let generated_file = config
        .workspace_root
        .join(project_id.to_string())
        .join("abc.md");

    if !generated_file.exists() {
        eprintln!(
            "[live-proxy-test] generated file not found at {}",
            generated_file.display()
        );
        eprintln!("[live-proxy-test] job summary: {}", execution.summary);
        eprintln!("[live-proxy-test] job artifacts: {:?}", execution.artifacts);
        anyhow::bail!("live proxy test did not create expected file");
    }

    println!(
        "[live-proxy-test] generated file at {} ({} bytes)",
        generated_file.display(),
        fs::metadata(&generated_file)?.len()
    );

    drop(proxy_guard);

    let proxy_result = proxy_task
        .await
        .context("proxy task join failed")?
        .context("proxy server returned error");
    proxy_result?;

    Ok(())
}

#[test]
fn codex_proxy_live_browser_prompt_simulation() -> Result<()> {
    run_probe(
        "live-browser-sim",
        tokio::runtime::Builder::new_current_thread(),
        codex_proxy_live_browser_prompt_simulation_inner,
    )
}

async fn codex_proxy_live_browser_prompt_simulation_inner() -> Result<()> {
    let _env_guard = env_guard().await;
    if std::env::var("RUN_LIVE_BROWSER_SIM_TEST").ok().as_deref() != Some("1") {
        eprintln!(
            "[live-browser-sim] skipping (set RUN_LIVE_BROWSER_SIM_TEST=1 to enable this simulation)"
        );
        return Ok(());
    }

    let auth_path = locate_codex_home()?.join("auth.json");
    let auth_contents =
        fs::read_to_string(&auth_path).context("failed to read host auth.json for proxy setup")?;
    let mut proxy_auth_json: Value =
        serde_json::from_str(&auth_contents).context("failed to parse host auth.json")?;

    let tokens = proxy_auth_json
        .get("tokens")
        .and_then(Value::as_object)
        .context("auth.json missing tokens; run `codex login`")?;
    if tokens
        .get("access_token")
        .and_then(Value::as_str)
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
        .is_none()
    {
        anyhow::bail!("live browser simulation requires a Codex access token; run `codex login`");
    }

    if let Value::Object(ref mut obj) = proxy_auth_json {
        obj.remove("OPENAI_API_KEY");
    }

    let proxy_auth_dir = TempDir::new().context("failed to create proxy credential directory")?;
    let proxy_auth_path = proxy_auth_dir.path().join("auth.json");
    fs::write(&proxy_auth_path, serde_json::to_string(&proxy_auth_json)?)
        .context("failed to write sanitized proxy auth.json")?;

    let proxy_port = reserve_port()?;
    let proxy_addr: SocketAddr = format!("127.0.0.1:{proxy_port}")
        .parse()
        .context("failed to parse proxy address")?;
    let credentials = auth::load_credentials(Some(&proxy_auth_path))
        .context("failed to load Codex credentials")?;

    let workspace_dir = TempDir::new().context("failed to create workspace directory")?;
    let workspace_root = workspace_dir.path().to_path_buf();
    let runtime_codex_home =
        TempDir::new().context("failed to create temporary runtime Codex home directory")?;
    let runtime_auth_path = runtime_codex_home.path().join("auth.json");
    let runtime_auth_mode = std::env::var("LIVE_BROWSER_DIRECT_AUTH_MODE")
        .ok()
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "api_key".to_string());
    if runtime_auth_mode == "chatgpt_tokens" {
        let mut runtime_auth_json = proxy_auth_json.clone();
        if let Value::Object(ref mut obj) = runtime_auth_json {
            obj.remove("OPENAI_API_KEY");
        }
        fs::write(
            &runtime_auth_path,
            serde_json::to_string(&runtime_auth_json)?,
        )
        .context("failed to write runtime auth.json with chatgpt tokens")?;
    } else {
        fs::write(
            &runtime_auth_path,
            json!({ "OPENAI_API_KEY": "integration-proxy-dummy-key" }).to_string(),
        )
        .context("failed to write runtime auth.json with dummy API key")?;
    }

    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    let proxy_task = tokio::spawn(async move {
        proxy::run_proxy_with_shutdown(proxy_addr, Some(credentials), async move {
            let _ = shutdown_rx.await;
        })
        .await
    });
    let proxy_guard = ChildGuard::new(shutdown_tx);

    wait_for_port(proxy_port).await?;

    let project_id = Uuid::new_v4();
    let runtime_id = Uuid::new_v4();
    let _guard_chatgpt_endpoint = EnvGuard::set(
        "CODEX_CHATGPT_ENDPOINT",
        format!("http://{proxy_addr}/backend-api/codex/responses"),
    );
    let _guard_proxy_endpoint = EnvGuard::set("CODEX_PROXY_CHATGPT_ENDPOINT", "");
    let _guard_openai_base = EnvGuard::set("OPENAI_BASE_URL", format!("http://{proxy_addr}/v1"));
    let _guard_openai_api_key = if runtime_auth_mode == "chatgpt_tokens" {
        EnvGuard::set("OPENAI_API_KEY", "")
    } else {
        EnvGuard::set("OPENAI_API_KEY", "integration-proxy-dummy-key")
    };
    let _guard_workspace = EnvGuard::set(
        "WORKSPACE_DIR",
        workspace_root.as_os_str().to_string_lossy(),
    );
    let _guard_project = EnvGuard::set("SPACE_ID", project_id.to_string());
    let _guard_agent_key = EnvGuard::set("AGENT_LOGIN_KEY", "integration-agent-key");
    let _guard_runtime_token = EnvGuard::set("RUNTIME_ACCESS_TOKEN", "integration-runtime-token");
    let _guard_origin_id = EnvGuard::set("ORIGIN_ID", Uuid::new_v4().to_string());
    let _guard_runtime_type = EnvGuard::set("RUNTIME_TYPE", "integration-runtime-live-browser-sim");
    let _guard_runtime_version = EnvGuard::set("RUNTIME_VERSION", "integration-test-live");
    let _guard_strict = EnvGuard::set("RUNTIME_STRICT_MODE", "0");
    let _guard_isolation = EnvGuard::set("RUNTIME_DEV_ISOLATION", "0");
    let _guard_codex_home = EnvGuard::set(
        "CODEX_HOME",
        runtime_codex_home.path().as_os_str().to_string_lossy(),
    );
    let _guard_codex_auth = EnvGuard::set(
        "CODEX_AUTH_PATH",
        runtime_auth_path.as_os_str().to_string_lossy(),
    );

    let runtime_flavor = std::env::var("LIVE_BROWSER_SIM_RUNTIME_FLAVOR")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "base".to_string());
    let _guard_runtime_flavor = EnvGuard::set("INSTAFY_RUNTIME_FLAVOR", &runtime_flavor);

    let config = Config::from_env().context("failed to load runtime-agent config in live test")?;
    let config = std::sync::Arc::new(config);
    let processor = JobProcessor::new(config.clone());

    let project_workspace = config.workspace_root.join(project_id.to_string());
    fs::create_dir_all(&project_workspace).with_context(|| {
        format!(
            "failed to prepare live project workspace {:?}",
            project_workspace
        )
    })?;

    let prompt = std::env::var("LIVE_BROWSER_SIM_PROMPT")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "Open a browser session and go to example.com".to_string());
    let expect_playwright_cli = std::env::var("LIVE_BROWSER_SIM_EXPECT_PLAYWRIGHT_CLI")
        .ok()
        .as_deref()
        == Some("1");
    let expect_browser_request = std::env::var("LIVE_BROWSER_SIM_EXPECT_HANDOFF")
        .ok()
        .as_deref()
        == Some("1");
    let expected_provider = std::env::var("LIVE_BROWSER_SIM_EXPECT_PROVIDER")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());

    let codex_config_path = runtime_codex_home.path().join("config.toml");
    if let Ok(codex_config_preview) = fs::read_to_string(&codex_config_path) {
        eprintln!(
            "[live-browser-sim] preflight CODEX_HOME={} config.toml:\n{}",
            runtime_codex_home.path().display(),
            codex_config_preview
        );
    }

    let job = LeaseJob {
        id: Uuid::new_v4(),
        intent: Some("feature".to_string()),
        project_id: Some(project_id),
        run_id: Some(Uuid::new_v4()),
        conversation_id: None,
        session_id: None,
        credential_id: None,
        payload: json!({
            "prompt_text": prompt,
            "metadata": {
                "execution_mode": "apply"
            }
        }),
        proxy: None,
        controller_token: None,
        controller_token_scopes: None,
        controller_token_expires_at: None,
        workspace_token: None,
        workspace_token_scopes: None,
        workspace_token_expires_at: None,
        lease_attempts: 1,
        grants: Vec::new(),
        grant_token: None,
        engine: None,
        claude_code_login_id: None,
    };

    let execution = tokio::time::timeout(
        Duration::from_secs(300),
        processor.run_apply_job(
            &registration_for_live(runtime_id),
            &job,
            true,
            None,
            None,
            None,
        ),
    )
    .await
    .context("live browser simulation job timed out")?
    .map_err(|error| {
        eprintln!("[live-browser-sim] run_apply_job error: {error}");
        eprintln!("[live-browser-sim] run_apply_job debug: {error:?}");
        for (idx, cause) in error.chain().enumerate() {
            eprintln!("[live-browser-sim]   cause {idx}: {cause}");
        }
        dump_job_failure_debug(&error);
        error
    })?;

    let playwright_cli_calls = count_playwright_cli_command_executions(&execution.artifacts);
    eprintln!(
        "[live-browser-sim] provider={} runtime_flavor={} playwright_cli_calls={} summary={}",
        execution.provider, runtime_flavor, playwright_cli_calls, execution.summary
    );

    if let Some(expected) = expected_provider.as_deref() {
        assert_eq!(
            execution.provider, expected,
            "unexpected provider for browser simulation"
        );
    }

    if expect_browser_request {
        let requests: Vec<_> = execution
            .messages
            .iter()
            .chain(execution.final_messages.iter())
            .filter(|message| {
                message
                    .metadata
                    .as_ref()
                    .and_then(|metadata| metadata.get("details"))
                    .and_then(|details| details.get("browserRequest"))
                    .is_some()
            })
            .collect();
        assert_eq!(
            requests.len(),
            1,
            "expected one browser handoff card from a real model turn"
        );
        let request = &requests[0].metadata.as_ref().unwrap()["details"]["browserRequest"];
        let expected_location =
            std::env::var("LIVE_BROWSER_SIM_EXPECT_LOCATION").unwrap_or_else(|_| "auto".to_owned());
        assert_eq!(request["location"], expected_location);
        assert!(
            !request["task"]
                .as_str()
                .unwrap_or_default()
                .trim()
                .is_empty()
        );
        eprintln!("[live-browser-sim] verified browser handoff: {}", request);
    }

    if expect_playwright_cli {
        assert!(
            playwright_cli_calls > 0,
            "expected Playwright CLI command executions, observed none. provider={} summary={}",
            execution.provider,
            execution.summary
        );
    }

    drop(proxy_guard);

    let proxy_result = proxy_task
        .await
        .context("proxy task join failed")?
        .context("proxy server returned error");
    proxy_result?;

    Ok(())
}

#[test]
fn codex_proxy_live_browser_prompt_direct_codex_client_probe() -> Result<()> {
    run_probe(
        "live-browser-direct",
        tokio::runtime::Builder::new_current_thread(),
        codex_proxy_live_browser_prompt_direct_codex_client_probe_inner,
    )
}

async fn codex_proxy_live_browser_prompt_direct_codex_client_probe_inner() -> Result<()> {
    let _env_guard = env_guard().await;
    if std::env::var("RUN_LIVE_BROWSER_DIRECT_PROBE_TEST")
        .ok()
        .as_deref()
        != Some("1")
    {
        eprintln!(
            "[live-browser-direct] skipping (set RUN_LIVE_BROWSER_DIRECT_PROBE_TEST=1 to enable this probe)"
        );
        return Ok(());
    }

    let auth_path = locate_codex_home()?.join("auth.json");
    let auth_contents =
        fs::read_to_string(&auth_path).context("failed to read host auth.json for proxy setup")?;
    let mut proxy_auth_json: Value =
        serde_json::from_str(&auth_contents).context("failed to parse host auth.json")?;

    let tokens = proxy_auth_json
        .get("tokens")
        .and_then(Value::as_object)
        .context("auth.json missing tokens; run `codex login`")?;
    if tokens
        .get("access_token")
        .and_then(Value::as_str)
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
        .is_none()
    {
        eprintln!(
            "[live-browser-direct] skipping (auth.json tokens missing access_token; run `codex login`)",
        );
        return Ok(());
    }

    if let Value::Object(ref mut obj) = proxy_auth_json {
        obj.remove("OPENAI_API_KEY");
    }

    let proxy_auth_dir = TempDir::new().context("failed to create proxy credential directory")?;
    let proxy_auth_path = proxy_auth_dir.path().join("auth.json");
    fs::write(&proxy_auth_path, serde_json::to_string(&proxy_auth_json)?)
        .context("failed to write sanitized proxy auth.json")?;

    let proxy_port = reserve_port()?;
    let proxy_addr: SocketAddr = format!("127.0.0.1:{proxy_port}")
        .parse()
        .context("failed to parse proxy address")?;
    let credentials = auth::load_credentials(Some(&proxy_auth_path))
        .context("failed to load Codex credentials")?;

    let workspace_dir = TempDir::new().context("failed to create workspace directory")?;
    let workspace_root = workspace_dir.path().to_path_buf();
    let runtime_codex_home =
        TempDir::new().context("failed to create temporary runtime Codex home directory")?;
    let runtime_auth_path = runtime_codex_home.path().join("auth.json");
    let runtime_auth_mode = std::env::var("LIVE_BROWSER_DIRECT_AUTH_MODE")
        .ok()
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "api_key".to_string());
    if runtime_auth_mode == "chatgpt_tokens" {
        let mut runtime_auth_json = proxy_auth_json.clone();
        if let Value::Object(ref mut obj) = runtime_auth_json {
            obj.remove("OPENAI_API_KEY");
        }
        fs::write(
            &runtime_auth_path,
            serde_json::to_string(&runtime_auth_json)?,
        )
        .context("failed to write runtime auth.json with chatgpt tokens")?;
    } else {
        fs::write(
            &runtime_auth_path,
            json!({ "OPENAI_API_KEY": "integration-proxy-dummy-key" }).to_string(),
        )
        .context("failed to write runtime auth.json with dummy API key")?;
    }

    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    let proxy_task = tokio::spawn(async move {
        proxy::run_proxy_with_shutdown(proxy_addr, Some(credentials), async move {
            let _ = shutdown_rx.await;
        })
        .await
    });
    let proxy_guard = ChildGuard::new(shutdown_tx);

    wait_for_port(proxy_port).await?;

    let project_id = Uuid::new_v4();
    let _guard_chatgpt_endpoint = EnvGuard::set(
        "CODEX_CHATGPT_ENDPOINT",
        format!("http://{proxy_addr}/backend-api/codex/responses"),
    );
    let _guard_proxy_endpoint = EnvGuard::set("CODEX_PROXY_CHATGPT_ENDPOINT", "");
    let _guard_openai_base = EnvGuard::set("OPENAI_BASE_URL", format!("http://{proxy_addr}/v1"));
    let _guard_openai_api_key = if runtime_auth_mode == "chatgpt_tokens" {
        EnvGuard::set("OPENAI_API_KEY", "")
    } else {
        EnvGuard::set("OPENAI_API_KEY", "integration-proxy-dummy-key")
    };
    let _guard_workspace = EnvGuard::set(
        "WORKSPACE_DIR",
        workspace_root.as_os_str().to_string_lossy(),
    );
    let _guard_project = EnvGuard::set("PROJECT_ID", project_id.to_string());
    let _guard_agent_key = EnvGuard::set("AGENT_LOGIN_KEY", "integration-agent-key");
    let _guard_runtime_token = EnvGuard::set("RUNTIME_ACCESS_TOKEN", "integration-runtime-token");
    let _guard_origin_id = EnvGuard::set("ORIGIN_ID", Uuid::new_v4().to_string());
    let _guard_runtime_type =
        EnvGuard::set("RUNTIME_TYPE", "integration-runtime-live-browser-direct");
    let _guard_runtime_version = EnvGuard::set("RUNTIME_VERSION", "integration-test-live");
    let _guard_strict = EnvGuard::set("RUNTIME_STRICT_MODE", "0");
    let _guard_isolation = EnvGuard::set("RUNTIME_DEV_ISOLATION", "0");
    let _guard_codex_home = EnvGuard::set(
        "CODEX_HOME",
        runtime_codex_home.path().as_os_str().to_string_lossy(),
    );
    let _guard_codex_auth = EnvGuard::set(
        "CODEX_AUTH_PATH",
        runtime_auth_path.as_os_str().to_string_lossy(),
    );

    let runtime_flavor = std::env::var("LIVE_BROWSER_DIRECT_RUNTIME_FLAVOR")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "base".to_string());
    let _guard_runtime_flavor = EnvGuard::set("INSTAFY_RUNTIME_FLAVOR", &runtime_flavor);

    let project_workspace = workspace_root.join(project_id.to_string());
    fs::create_dir_all(&project_workspace).with_context(|| {
        format!(
            "failed to prepare live project workspace {:?}",
            project_workspace
        )
    })?;

    let browser_request = std::env::var("LIVE_BROWSER_DIRECT_PROMPT")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "Open a browser session and go to example.com".to_string());
    let expect_playwright_cli = std::env::var("LIVE_BROWSER_DIRECT_EXPECT_PLAYWRIGHT_CLI")
        .ok()
        .as_deref()
        == Some("1");
    let disable_shell_tool = std::env::var("LIVE_BROWSER_DIRECT_DISABLE_SHELL")
        .ok()
        .map(|value| value.trim().to_ascii_lowercase())
        .map(|value| !matches!(value.as_str(), "0" | "false" | "no"))
        .unwrap_or(false);

    let prompt = browser_request.clone();

    let codex_client = CodexClient::from_env(&project_workspace)
        .context("failed to construct direct Codex client for live browser probe")?;

    let codex_config_path = runtime_codex_home.path().join("config.toml");
    let codex_config_preview = fs::read_to_string(&codex_config_path)
        .unwrap_or_else(|_| "<missing config.toml>".to_string());
    eprintln!(
        "[live-browser-direct] preflight CODEX_HOME={} runtime_auth_mode={} disable_shell_tool={} config.toml:\n{}",
        runtime_codex_home.path().display(),
        runtime_auth_mode,
        disable_shell_tool,
        codex_config_preview
    );

    let direct_timeout_secs = std::env::var("LIVE_BROWSER_DIRECT_TIMEOUT_SECONDS")
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .filter(|value| *value > 0)
        .unwrap_or(300);
    let output_result = tokio::time::timeout(
        Duration::from_secs(direct_timeout_secs),
        codex_client.execute_with_options(
            &prompt,
            None,
            CodexRunOptions {
                disable_shell_tool,
                expect_browser_session: true,
                expect_mcp_tools: false,
                persist_conversation_thread: true,
                ..Default::default()
            },
        ),
    )
    .await
    .context("direct codex browser probe timed out")?;

    let output = match output_result {
        Ok(output) => Some(output),
        Err(error) => {
            return Err(error);
        }
    };

    let (playwright_cli_calls, summary) = if let Some(output) = output.as_ref() {
        let playwright_cli_calls =
            count_playwright_cli_command_executions_in_events(&output.events);
        let summary = output
            .final_json
            .get("summary")
            .and_then(Value::as_str)
            .unwrap_or("<missing summary>")
            .to_string();
        (playwright_cli_calls, summary)
    } else {
        (0usize, "<probe aborted before final JSON>".to_string())
    };
    eprintln!(
        "[live-browser-direct] runtime_flavor={} playwright_cli_calls={} summary={}",
        runtime_flavor, playwright_cli_calls, summary
    );

    let mut followup_playwright_cli_calls = 0usize;
    if let Some(first_output) = output.as_ref()
        && let Some(first_state) = first_output.provider_conversation_state.clone()
    {
        let followup_request = std::env::var("LIVE_BROWSER_DIRECT_FOLLOWUP_PROMPT")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| {
                "Read the page title from the existing browser session and reply only with the title.".to_string()
            });
        let followup_output = tokio::time::timeout(
            Duration::from_secs(direct_timeout_secs),
            codex_client.execute_with_options(
                &followup_request,
                None,
                CodexRunOptions {
                    disable_shell_tool,
                    disable_final_output_json_schema: false,
                    expect_browser_session: true,
                    expect_mcp_tools: false,
                    persist_conversation_thread: true,
                    provider_conversation_state: Some(first_state.clone()),
                    allow_plain_text_final_fallback: false,
                    cancel_signal: None,
                    ..Default::default()
                },
            ),
        )
        .await
        .context("direct codex browser follow-up probe timed out")??;

        followup_playwright_cli_calls =
            count_playwright_cli_command_executions_in_events(&followup_output.events);
        let followup_summary = followup_output
            .final_json
            .get("summary")
            .and_then(Value::as_str)
            .unwrap_or("<missing summary>")
            .to_string();
        let first_thread = extract_browser_thread_id(&first_state);
        let second_thread = followup_output
            .provider_conversation_state
            .as_ref()
            .and_then(extract_browser_thread_id);
        eprintln!(
            "[live-browser-direct] followup playwright_cli_calls={} summary={} first_thread={:?} second_thread={:?}",
            followup_playwright_cli_calls, followup_summary, first_thread, second_thread
        );
        if first_thread.is_some() && second_thread.is_some() {
            assert_eq!(
                first_thread, second_thread,
                "expected follow-up run to reuse the same browser thread"
            );
        }
    }

    if playwright_cli_calls == 0
        && let Some(output) = output.as_ref()
    {
        dump_codex_events_tail("live-browser-direct", &output.events);
    }

    if expect_playwright_cli {
        assert!(
            playwright_cli_calls > 0,
            "expected Playwright CLI command executions in direct codex probe, observed none. summary={summary}"
        );
        assert!(
            followup_playwright_cli_calls > 0,
            "expected Playwright CLI command executions in direct codex follow-up probe, observed none"
        );
    }

    drop(proxy_guard);

    let proxy_result = proxy_task
        .await
        .context("proxy task join failed")?
        .context("proxy server returned error");
    proxy_result?;

    Ok(())
}

#[test]
fn codex_proxy_direct_custom_mcp_server_probe() -> Result<()> {
    run_probe(
        "custom-mcp-direct",
        tokio::runtime::Builder::new_current_thread(),
        codex_proxy_direct_custom_mcp_server_probe_inner,
    )
}

async fn codex_proxy_direct_custom_mcp_server_probe_inner() -> Result<()> {
    let _env_guard = env_guard().await;
    if std::env::var("RUN_CUSTOM_MCP_DIRECT_PROBE_TEST")
        .ok()
        .as_deref()
        != Some("1")
    {
        eprintln!(
            "[custom-mcp-direct] skipping (set RUN_CUSTOM_MCP_DIRECT_PROBE_TEST=1 to enable this probe)"
        );
        return Ok(());
    }

    let auth_path = locate_codex_home()?.join("auth.json");
    let auth_contents =
        fs::read_to_string(&auth_path).context("failed to read host auth.json for proxy setup")?;
    let mut proxy_auth_json: Value =
        serde_json::from_str(&auth_contents).context("failed to parse host auth.json")?;

    let tokens = proxy_auth_json
        .get("tokens")
        .and_then(Value::as_object)
        .context("auth.json missing tokens; run `codex login`")?;
    if tokens
        .get("access_token")
        .and_then(Value::as_str)
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
        .is_none()
    {
        eprintln!(
            "[custom-mcp-direct] skipping (auth.json tokens missing access_token; run `codex login`)",
        );
        return Ok(());
    }

    if let Value::Object(ref mut obj) = proxy_auth_json {
        obj.remove("OPENAI_API_KEY");
    }

    let proxy_auth_dir = TempDir::new().context("failed to create proxy credential directory")?;
    let proxy_auth_path = proxy_auth_dir.path().join("auth.json");
    fs::write(&proxy_auth_path, serde_json::to_string(&proxy_auth_json)?)
        .context("failed to write sanitized proxy auth.json")?;

    let proxy_port = reserve_port()?;
    let proxy_addr: SocketAddr = format!("127.0.0.1:{proxy_port}")
        .parse()
        .context("failed to parse proxy address")?;
    let credentials = auth::load_credentials(Some(&proxy_auth_path))
        .context("failed to load Codex credentials")?;

    let workspace_dir = TempDir::new().context("failed to create workspace directory")?;
    let workspace_root = workspace_dir.path().to_path_buf();
    let runtime_codex_home =
        TempDir::new().context("failed to create temporary runtime Codex home directory")?;
    let runtime_auth_path = runtime_codex_home.path().join("auth.json");
    fs::write(
        &runtime_auth_path,
        json!({ "OPENAI_API_KEY": "integration-proxy-dummy-key" }).to_string(),
    )
    .context("failed to write runtime auth.json with dummy API key")?;

    let config_path = runtime_codex_home.path().join("config.toml");
    let path_env = std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin".to_string());
    let config_toml = format!(
        r#"[mcp_servers.probe]
command = "npx"
args = ["-y", "@modelcontextprotocol/server-everything", "stdio"]
env = {{ PATH = "{}" }}
required = true
startup_timeout_sec = 45
tool_timeout_sec = 20

project_doc_max_bytes = 0
"#,
        escape_toml_string(&path_env),
    );
    fs::write(&config_path, config_toml).context("failed to write probe config.toml")?;

    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    let proxy_task = tokio::spawn(async move {
        proxy::run_proxy_with_shutdown(proxy_addr, Some(credentials), async move {
            let _ = shutdown_rx.await;
        })
        .await
    });
    let proxy_guard = ChildGuard::new(shutdown_tx);

    wait_for_port(proxy_port).await?;

    let project_id = Uuid::new_v4();
    let _guard_chatgpt_endpoint = EnvGuard::set(
        "CODEX_CHATGPT_ENDPOINT",
        format!("http://{proxy_addr}/backend-api/codex/responses"),
    );
    let _guard_proxy_endpoint = EnvGuard::set("CODEX_PROXY_CHATGPT_ENDPOINT", "");
    let _guard_openai_base = EnvGuard::set("OPENAI_BASE_URL", format!("http://{proxy_addr}/v1"));
    let _guard_openai_api_key = EnvGuard::set("OPENAI_API_KEY", "integration-proxy-dummy-key");
    let _guard_workspace = EnvGuard::set(
        "WORKSPACE_DIR",
        workspace_root.as_os_str().to_string_lossy(),
    );
    let _guard_project = EnvGuard::set("PROJECT_ID", project_id.to_string());
    let _guard_agent_key = EnvGuard::set("AGENT_LOGIN_KEY", "integration-agent-key");
    let _guard_runtime_token = EnvGuard::set("RUNTIME_ACCESS_TOKEN", "integration-runtime-token");
    let _guard_origin_id = EnvGuard::set("ORIGIN_ID", Uuid::new_v4().to_string());
    let _guard_runtime_type = EnvGuard::set("RUNTIME_TYPE", "integration-runtime-custom-mcp");
    let _guard_runtime_version = EnvGuard::set("RUNTIME_VERSION", "integration-test-custom-mcp");
    let _guard_strict = EnvGuard::set("RUNTIME_STRICT_MODE", "0");
    let _guard_isolation = EnvGuard::set("RUNTIME_DEV_ISOLATION", "0");
    let _guard_codex_home = EnvGuard::set(
        "CODEX_HOME",
        runtime_codex_home.path().as_os_str().to_string_lossy(),
    );
    let _guard_codex_auth = EnvGuard::set(
        "CODEX_AUTH_PATH",
        runtime_auth_path.as_os_str().to_string_lossy(),
    );
    let project_workspace = workspace_root.join(project_id.to_string());
    fs::create_dir_all(&project_workspace).with_context(|| {
        format!(
            "failed to prepare custom mcp project workspace {:?}",
            project_workspace
        )
    })?;

    let prompt = std::env::var("CUSTOM_MCP_DIRECT_PROMPT")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| {
            "Call mcp__probe__echo with {\"message\":\"hello\"} and reply with only Echo: hello."
                .to_string()
        });

    let codex_client = CodexClient::from_env(&project_workspace)
        .context("failed to construct direct Codex client for custom MCP probe")?;

    let output = tokio::time::timeout(
        Duration::from_secs(180),
        codex_client.execute(&prompt, None),
    )
    .await
    .context("custom mcp direct probe timed out")??;

    let probe_mcp_calls = count_mcp_tool_calls_in_events_by_tool_prefix(&output.events, "echo");
    let summary = output
        .final_json
        .get("summary")
        .and_then(Value::as_str)
        .unwrap_or("<missing summary>");
    eprintln!(
        "[custom-mcp-direct] probe_mcp_calls={} summary={}",
        probe_mcp_calls, summary
    );

    if probe_mcp_calls == 0 {
        dump_codex_events_tail("custom-mcp-direct", &output.events);
    }

    assert!(
        probe_mcp_calls > 0,
        "expected at least one custom MCP tool call, observed none. summary={summary}"
    );

    drop(proxy_guard);

    let proxy_result = proxy_task
        .await
        .context("proxy task join failed")?
        .context("proxy server returned error");
    proxy_result?;

    Ok(())
}

struct PersonalBrowserMcpProbeState {
    expected_token: String,
    expected_project_id: String,
    completed_calls: AtomicUsize,
}

const PERSONAL_BROWSER_MCP_PROBE_URL: &str = "https://example.test/personal";

async fn handle_personal_browser_mcp_probe(
    State(state): State<Arc<PersonalBrowserMcpProbeState>>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> axum::response::Response {
    let expected_authorization = format!("Bearer {}", state.expected_token);
    if headers
        .get("authorization")
        .and_then(|value| value.to_str().ok())
        != Some(expected_authorization.as_str())
        || headers
            .get("x-instafy-project-id")
            .and_then(|value| value.to_str().ok())
            != Some(state.expected_project_id.as_str())
    {
        return StatusCode::UNAUTHORIZED.into_response();
    }

    let id = payload.get("id").cloned().unwrap_or(Value::Null);
    match payload.get("method").and_then(Value::as_str) {
        Some(method) if method.starts_with("notifications/") => {
            StatusCode::ACCEPTED.into_response()
        }
        Some("initialize") => (
            StatusCode::OK,
            Json(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "protocolVersion": "2025-06-18",
                    "capabilities": { "tools": { "listChanged": false } },
                    "serverInfo": { "name": "instafy-personal-browser", "version": "1.0.0" },
                }
            })),
        )
            .into_response(),
        Some("tools/list") => (
            StatusCode::OK,
            Json(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "tools": [{
                        "name": "snapshot",
                        "description": "Read the visible Personal Browser page.",
                        "inputSchema": {
                            "type": "object",
                            "properties": {},
                            "additionalProperties": false
                        }
                    }]
                }
            })),
        )
            .into_response(),
        Some("tools/call")
            if payload.pointer("/params/name").and_then(Value::as_str) == Some("snapshot") =>
        {
            state.completed_calls.fetch_add(1, Ordering::SeqCst);
            let snapshot = json!({
                "status": { "state": "ready" },
                "url": PERSONAL_BROWSER_MCP_PROBE_URL,
                "title": "Personal Browser MCP probe",
                "visibleText": "Personal Browser dedicated tool reached",
                "elements": [],
            });
            (
                StatusCode::OK,
                Json(json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "content": [{ "type": "text", "text": snapshot.to_string() }],
                        "structuredContent": snapshot,
                        "isError": false,
                    }
                })),
            )
                .into_response()
        }
        _ => (
            StatusCode::OK,
            Json(json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": -32601, "message": "Method not found" }
            })),
        )
            .into_response(),
    }
}

#[test]
fn codex_proxy_direct_personal_browser_mcp_probe() -> Result<()> {
    run_probe(
        "personal-browser-mcp-direct-probe",
        tokio::runtime::Builder::new_multi_thread(),
        codex_proxy_direct_personal_browser_mcp_probe_inner,
    )
}

async fn codex_proxy_direct_personal_browser_mcp_probe_inner() -> Result<()> {
    let _env_guard = env_guard().await;
    if std::env::var("RUN_PERSONAL_BROWSER_MCP_DIRECT_PROBE_TEST")
        .ok()
        .as_deref()
        != Some("1")
    {
        eprintln!(
            "[personal-browser-mcp-direct] skipping (set RUN_PERSONAL_BROWSER_MCP_DIRECT_PROBE_TEST=1 to enable this probe)"
        );
        return Ok(());
    }

    let auth_path = locate_codex_home()?.join("auth.json");
    let auth_contents =
        fs::read_to_string(&auth_path).context("failed to read host auth.json for proxy setup")?;
    let mut proxy_auth_json: Value =
        serde_json::from_str(&auth_contents).context("failed to parse host auth.json")?;
    if proxy_auth_json
        .pointer("/tokens/access_token")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .is_none()
    {
        eprintln!("[personal-browser-mcp-direct] skipping (run `codex login` first)");
        return Ok(());
    }
    if let Value::Object(ref mut object) = proxy_auth_json {
        object.remove("OPENAI_API_KEY");
    }

    let proxy_auth_dir = TempDir::new().context("failed to create proxy credential directory")?;
    let proxy_auth_path = proxy_auth_dir.path().join("auth.json");
    fs::write(&proxy_auth_path, serde_json::to_string(&proxy_auth_json)?)?;
    let credentials = auth::load_credentials(Some(&proxy_auth_path))?;

    let proxy_port = reserve_port()?;
    let proxy_addr: SocketAddr = format!("127.0.0.1:{proxy_port}").parse()?;
    let (proxy_shutdown_tx, proxy_shutdown_rx) = oneshot::channel::<()>();
    let proxy_task = tokio::spawn(async move {
        proxy::run_proxy_with_shutdown(proxy_addr, Some(credentials), async move {
            let _ = proxy_shutdown_rx.await;
        })
        .await
    });
    let proxy_guard = ChildGuard::new(proxy_shutdown_tx);

    let project_id = Uuid::new_v4();
    let personal_token = format!("personal-probe-{}", Uuid::new_v4());
    let mcp_state = Arc::new(PersonalBrowserMcpProbeState {
        expected_token: personal_token.clone(),
        expected_project_id: project_id.to_string(),
        completed_calls: AtomicUsize::new(0),
    });
    let mcp_listener = TcpListener::bind(("127.0.0.1", 0)).await?;
    let mcp_addr = mcp_listener.local_addr()?;
    let (mcp_shutdown_tx, mcp_shutdown_rx) = oneshot::channel::<()>();
    let mcp_app = Router::new()
        .route("/mcp", post(handle_personal_browser_mcp_probe))
        .with_state(mcp_state.clone());
    let mcp_task = tokio::spawn(async move {
        axum::serve(mcp_listener, mcp_app.into_make_service())
            .with_graceful_shutdown(async move {
                let _ = mcp_shutdown_rx.await;
            })
            .await
    });
    let mcp_guard = ChildGuard::new(mcp_shutdown_tx);

    wait_for_port(proxy_port).await?;
    let workspace_dir = TempDir::new()?;
    let runtime_codex_home = TempDir::new()?;
    fs::write(
        runtime_codex_home.path().join("auth.json"),
        json!({ "OPENAI_API_KEY": "integration-proxy-dummy-key" }).to_string(),
    )?;
    fs::write(
        runtime_codex_home.path().join("config.toml"),
        "project_doc_max_bytes = 0\n",
    )?;

    let _guard_chatgpt_endpoint = EnvGuard::set(
        "CODEX_CHATGPT_ENDPOINT",
        format!("http://{proxy_addr}/backend-api/codex/responses"),
    );
    let _guard_proxy_endpoint = EnvGuard::set("CODEX_PROXY_CHATGPT_ENDPOINT", "");
    let _guard_openai_base = EnvGuard::set("OPENAI_BASE_URL", format!("http://{proxy_addr}/v1"));
    let _guard_openai_api_key = EnvGuard::set("OPENAI_API_KEY", "integration-proxy-dummy-key");
    let _guard_workspace = EnvGuard::set("WORKSPACE_DIR", workspace_dir.path().to_string_lossy());
    let _guard_project = EnvGuard::set("PROJECT_ID", project_id.to_string());
    let _guard_agent_key = EnvGuard::set("AGENT_LOGIN_KEY", "integration-agent-key");
    let _guard_runtime_token = EnvGuard::set("RUNTIME_ACCESS_TOKEN", "integration-runtime-token");
    let _guard_origin_id = EnvGuard::set("ORIGIN_ID", Uuid::new_v4().to_string());
    let _guard_runtime_type = EnvGuard::set("RUNTIME_TYPE", "desktop");
    let _guard_runtime_version = EnvGuard::set("RUNTIME_VERSION", "personal-mcp-probe");
    let _guard_strict = EnvGuard::set("RUNTIME_STRICT_MODE", "0");
    let _guard_isolation = EnvGuard::set("RUNTIME_DEV_ISOLATION", "0");
    let _guard_codex_home =
        EnvGuard::set("CODEX_HOME", runtime_codex_home.path().to_string_lossy());
    let _guard_codex_auth = EnvGuard::set(
        "CODEX_AUTH_PATH",
        runtime_codex_home
            .path()
            .join("auth.json")
            .to_string_lossy(),
    );
    let _guard_personal_url = EnvGuard::set(
        "INSTAFY_PERSONAL_BROWSER_CONTROL_URL",
        format!("http://{mcp_addr}"),
    );
    let _guard_personal_token =
        EnvGuard::set("INSTAFY_PERSONAL_BROWSER_CONTROL_TOKEN", &personal_token);
    let _guard_personal_project = EnvGuard::set(
        "INSTAFY_PERSONAL_BROWSER_PROJECT_ID",
        project_id.to_string(),
    );
    let probe_binary =
        std::env::current_exe().context("failed to resolve the Personal Browser probe binary")?;
    let _guard_runtime_bin =
        EnvGuard::set("INSTAFY_RUNTIME_AGENT_BIN", probe_binary.to_string_lossy());

    let project_workspace = workspace_dir.path().join(project_id.to_string());
    fs::create_dir_all(&project_workspace)?;
    let codex_client = CodexClient::from_env(&project_workspace)
        .context("failed to construct Personal Browser Codex client")?;
    let output = tokio::time::timeout(
        Duration::from_secs(180),
        codex_client.execute_with_options(
            "Use the Personal Browser snapshot tool, read the URL from its result, and set the final JSON summary field to exactly that observed URL with no other text.",
            None,
            CodexRunOptions {
                disable_shell_tool: true,
                expect_browser_session: true,
                personal_browser: true,
                require_first_tool_call: true,
                ..Default::default()
            },
        ),
    )
    .await
    .context("Personal Browser MCP direct probe timed out")??;

    let completed_calls = mcp_state.completed_calls.load(Ordering::SeqCst);
    let reported_url = output
        .final_json
        .get("summary")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default();
    if completed_calls == 0 || reported_url != PERSONAL_BROWSER_MCP_PROBE_URL {
        dump_codex_events_tail("personal-browser-mcp-direct", &output.events);
    }
    assert!(
        completed_calls > 0,
        "model did not execute the dedicated Personal Browser MCP tool; summary={}",
        output
            .final_json
            .get("summary")
            .and_then(Value::as_str)
            .unwrap_or("<missing>")
    );
    assert_eq!(
        reported_url, PERSONAL_BROWSER_MCP_PROBE_URL,
        "Personal Browser direct probe did not report the exact URL observed through the dedicated MCP snapshot tool"
    );
    assert_eq!(
        count_command_executions_in_events(&output.events),
        0,
        "Personal Browser direct probe unexpectedly exposed a command tool"
    );

    drop(mcp_guard);
    mcp_task.await.context("MCP probe task join failed")??;
    drop(proxy_guard);
    proxy_task.await.context("proxy task join failed")??;
    Ok(())
}

fn registration_for_live(runtime_id: Uuid) -> Registration {
    Registration {
        runtime_id,
        agent_token: "integration-agent-token".to_string(),
        runtime_token: None,
        lease_url: Url::parse("http://127.0.0.1/lease").unwrap(),
        heartbeat_url: Url::parse("http://127.0.0.1/heartbeat").unwrap(),
        stop_url: None,
        lease_id: None,
        proxy: None,
        lease_scope: None,
        tenant_projects: Vec::new(),
        workspace_manifest: None,
        parent_lease_id: None,
        agent_token_scopes: vec![
            "agent.lease".into(),
            "agent.heartbeat".into(),
            "agent.complete".into(),
        ],
        agent_token_issued_at: Some("2024-01-01T00:00:00Z".into()),
        agent_token_expires_at: Some("2024-01-01T01:00:00Z".into()),
        agent_token_ttl: Some(3600),
    }
}

/// The grant the controller signs for every model job, which the job loop
/// refuses to run one without. Signed with an inert secret: the proxies these
/// tests start have no controller, so they never check it, and the runtime
/// checks only that its scope matches the lease. `proxy_origin` is the proxy
/// without `/v1`, which the runtime adds, as the controller's grants name it.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn job_grant(
    job: &LeaseJob,
    registration: &Registration,
    proxy_origin: &str,
) -> runtime_contracts::ProxyEnvelopePayload {
    let project_id = job.project_id.expect("a model job belongs to a space");
    let expires_at = chrono::Utc::now() + chrono::Duration::minutes(30);
    let token = jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &json!({
            "aud": "proxy",
            "iss": "runtime-controller",
            "sub": format!("proxy:{project_id}:{}", registration.runtime_id),
            "project_id": project_id,
            "runtime_id": registration.runtime_id,
            "job_id": job.id,
            "lease_attempt": job.lease_attempts,
            "run_id": job.run_id,
            "credential_id": job.credential_id,
            "exp": expires_at.timestamp(),
        }),
        &jsonwebtoken::EncodingKey::from_secret(b"inert-integration-signer"),
    )
    .expect("sign an inert grant");
    runtime_contracts::ProxyEnvelopePayload {
        url: proxy_origin.to_string(),
        token,
        expires_at: Some(expires_at.to_rfc3339()),
    }
}
