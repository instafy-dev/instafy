use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use axum::body::Body;
use axum::extract::{DefaultBodyLimit, Multipart, Path as AxumPath, Query, Request, State};
use axum::http::{header, HeaderName, HeaderValue, Method};
use axum::middleware::Next;
use axum::response::{IntoResponse, Json, Response};
use axum::routing::{get, post};
use axum::{Extension, Router};
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use serde::Deserialize;
use serde::Serialize;
use std::fs::Metadata;
use tokio::io::AsyncReadExt;
use tokio::sync::{Mutex, Semaphore};
use tokio_util::io::ReaderStream;
use tower_http::cors::{Any, CorsLayer};
use tracing::{info, warn};
use uuid::Uuid;

use crate::apply::{
    apply_changes_transactional, apply_changes_transactional_file, changed_since_read,
    normalize_relative_path, normalized_expected, portable_key, ApplyManifest, ApplySummary,
    PATH_ALIAS_MESSAGE,
};
use crate::apply_idempotency::{
    abort_apply_idempotency_claim, claim_apply_idempotency, complete_apply_idempotency_claim,
    lookup_apply_idempotency, normalize_apply_idempotency_key, normalize_apply_request_fingerprint,
    ApplyIdempotencyClaimOutcome, ApplyIdempotencyLookup, ApplyIdempotencySuccess,
};
use crate::apply_request::{
    read_apply_json, read_apply_multipart, validate_apply_lease, ApplyArchive,
};
use crate::auth::{OriginClaims, TokenValidator};
use crate::browser;
use crate::checkout_versions;
use crate::config::ServerConfig;
use crate::error::OriginError;
use crate::git;
use crate::git_tokens;
use crate::paths::is_reserved_path;
use crate::publish::{self, PublishContext, PublishReport, PublishRequest, Selection, SyncStatus};
use crate::publish_policy::MAX_PUBLISH_BLOB_BYTES;
use crate::recovery_view;
use crate::route_auth::{self, bearer_token_from_headers, OriginAccessToken, RouteAuth};
use crate::working_state::{PersistReason, StopFlag, WorkingMemory, WorkingState};
use crate::workspace_fs::{WorkspaceDir, WorkspaceEntryKind};
use crate::workspace_git::{
    blob_oid, workspace_file_blob_oid, GitIdentity, WorkspaceGit, MAX_LISTED_BLOB_BYTES,
};
use crate::workspace_lock::{
    acquire_workspace_apply_lock_within, try_acquire_workspace_apply_lock,
};

const GIT_WORKSPACE_SYNC_TTL_SECONDS: u64 = 120;

#[derive(Clone)]
pub struct AppState {
    pub config: Arc<ServerConfig>,
    pub token_validator: TokenValidator,
    pub http_client: reqwest::Client,
    pub workspace_root: Arc<PathBuf>,
    pub workspace_fs: WorkspaceDir,
    pub browser_collaboration: crate::browser_collaboration::BrowserCollaborationHub,
    pub commit_receipt_url: Option<reqwest::Url>,
    pub apply_locks: Arc<Mutex<std::collections::HashMap<Uuid, Arc<Mutex<()>>>>>,
    pub git_last_sync: Arc<Mutex<std::collections::HashMap<Uuid, Instant>>>,
    /// What each recent save answered, or that it still runs, for callers
    /// that stopped waiting first (`/git/sync/status`).
    pub sync_answers: SyncAnswers,
    pub apply_slots: Arc<Semaphore>,
    /// A pre-stop flush kept this workspace's work on recovery refs: a
    /// later save would publish the same work (or an interrupted turn's
    /// files) to `main` and leave its recovery copy behind, so saves are
    /// refused until the stop happens, or a refresh or the controller's
    /// resume lifts the fence.
    pub stopping: StopFence,
    /// Raised while a stop keeps the workspace's work: a rolling save in
    /// flight gives up so the stop can take the locks.
    pub stop_flag: StopFlag,
    /// What this process last confirmed about the working folder's own save.
    pub working_memory: WorkingMemory,
    /// The browser host on this machine, when the process hosting the origin
    /// runs one (see [`crate::browser_host`]). `None` serves no host routes
    /// and leaves the browser transports unguarded.
    pub browser_host: Option<crate::browser_host::BrowserHostHandle>,
    /// The boot-time browser on this machine, when the process hosting the
    /// origin keeps one running (see [`crate::boot_browser`]). `None` leaves
    /// the browser transports as they are without a lazy host.
    pub boot_browser: Option<crate::boot_browser::BootBrowserHandle>,
    /// What reads a page a person sends to the chat (see
    /// [`crate::browser_page_capture`]). `None` answers that route with 404.
    pub browser_page_capture_script: Option<crate::browser_page_capture::BrowserPageCaptureScript>,
    /// Told what a person's `/git/revert` put back or removed, once it did,
    /// when the process hosting the origin wants to act on it (see
    /// [`FilesReverted`]). `None` tells nobody.
    pub files_reverted: Option<FilesRevertedHook>,
}

/// The files a person's revert put back as `HEAD` has them, or removed, in
/// this origin's checkout. The process hosting the origin may act on them:
/// a runtime sends the sites they belong to their reload, so the views open
/// on them load them again, and pictures their open previews again.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FilesReverted {
    pub project_id: Uuid,
    pub workspace_root: PathBuf,
    pub paths: Vec<String>,
}

/// See [`AppState::files_reverted`].
pub type FilesRevertedHook = Arc<dyn Fn(FilesReverted) + Send + Sync>;

/// How many saves [`SyncAnswers`] keeps.
const KEPT_SYNC_ANSWERS: usize = 16;

/// The longest save id a caller may name (a UUID has 36 characters).
const MAX_SAVE_ID_CHARS: usize = 64;

/// What each recent save (a `/git/sync` that names its own `saveId`) answered,
/// or that it still runs, by that id and the workspace lease it ran under. A
/// save runs on after its caller stops waiting for it once its publish has
/// begun: under load a turn's save reached `main` while the runtime had
/// already given up on its answer and told the person it was not saved. Such a
/// caller asks for that save's answer again (`/git/sync/status`). Each save
/// answers for itself alone, never for another save or refresh under the same
/// lease (a job saves again under a lease the controller renewed). Only a save
/// that ran to its report has an answer, never its credential or its files, in
/// this process alone.
#[derive(Clone, Default)]
pub struct SyncAnswers(Arc<std::sync::Mutex<std::collections::VecDeque<KeptSave>>>);

struct KeptSave {
    lease_id: String,
    save_id: String,
    state: tokio::sync::watch::Receiver<SaveState>,
}

#[derive(Clone)]
enum SaveState {
    /// The save came in and has not answered.
    Running,
    /// The save ran to its report.
    Answered {
        report: PublishReport,
        refresh: bool,
    },
}

/// A save's place in [`SyncAnswers`] while it runs. Dropped before
/// [`Self::answer`] (its request was dropped or refused before its publish
/// began, or the publish failed), the save has no answer.
struct SaveSlot(tokio::sync::watch::Sender<SaveState>);

impl SaveSlot {
    fn answer(self, report: &PublishReport, refresh: bool) {
        self.0.send_replace(SaveState::Answered {
            report: report.clone(),
            refresh,
        });
    }
}

impl SyncAnswers {
    /// Keep the save `save_id` under `lease_id`, running until its slot
    /// answers or is dropped.
    fn start(&self, lease_id: &str, save_id: &str) -> SaveSlot {
        let (sender, state) = tokio::sync::watch::channel(SaveState::Running);
        let mut saves = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        saves.retain(|save| !(save.lease_id == lease_id && save.save_id == save_id));
        saves.push_back(KeptSave {
            lease_id: lease_id.to_string(),
            save_id: save_id.to_string(),
            state,
        });
        while saves.len() > KEPT_SYNC_ANSWERS {
            saves.pop_front();
        }
        SaveSlot(sender)
    }

    /// The save `save_id` under `lease_id`, if this process kept it.
    fn watch(
        &self,
        lease_id: &str,
        save_id: &str,
    ) -> Option<tokio::sync::watch::Receiver<SaveState>> {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .iter()
            .find(|save| save.lease_id == lease_id && save.save_id == save_id)
            .map(|save| save.state.clone())
    }
}

/// A save id as a caller names it: up to [`MAX_SAVE_ID_CHARS`] letters,
/// digits and dashes.
fn checked_save_id(save_id: &str) -> Result<&str, OriginError> {
    let save_id = save_id.trim();
    let valid = !save_id.is_empty()
        && save_id.len() <= MAX_SAVE_ID_CHARS
        && save_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-');
    if valid {
        Ok(save_id)
    } else {
        Err(OriginError::bad_request("invalid saveId"))
    }
}

/// The workspace lease a request's token was minted under, if any.
fn claims_lease_id(claims: &OriginClaims) -> Option<&str> {
    claims
        .lease_id
        .as_deref()
        .map(str::trim)
        .filter(|lease_id| !lease_id.is_empty())
}

/// How long the fence a pre-stop flush raises holds without a refresh or a
/// resume: longer than the controller's flush and provider release, so it
/// lasts until the runtime is gone, yet a stop that never comes (the
/// controller died between its flush and its quarantine) does not refuse
/// saves forever.
pub const STOP_FENCE_TTL: Duration = Duration::from_secs(600);

/// The save fence a pre-stop flush raises (see [`AppState::stopping`]).
#[derive(Clone, Default)]
pub struct StopFence(Arc<std::sync::Mutex<Option<Instant>>>);

impl StopFence {
    #[cfg(test)]
    fn raised_at(at: Instant) -> Self {
        Self(Arc::new(std::sync::Mutex::new(Some(at))))
    }

    fn guard(&self) -> std::sync::MutexGuard<'_, Option<Instant>> {
        self.0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn raise(&self) {
        *self.guard() = Some(Instant::now());
    }

    /// Lift the fence; whether it was up.
    pub fn lift(&self) -> bool {
        self.guard().take().is_some()
    }

    pub fn is_up(&self) -> bool {
        let mut raised = self.guard();
        match *raised {
            Some(at) if at.elapsed() < STOP_FENCE_TTL => true,
            Some(_) => {
                *raised = None;
                false
            }
            None => false,
        }
    }
}

impl AppState {
    /// The state of a single-tenant origin: one checkout at `workspace_root`.
    /// A multi-tenant configuration is refused; the gateway serves
    /// [`crate::hosted`] routes and keeps no checkout.
    pub fn new(
        config: Arc<ServerConfig>,
        token_validator: TokenValidator,
        http_client: reqwest::Client,
        workspace_root: PathBuf,
        commit_receipt_url: Option<reqwest::Url>,
    ) -> std::io::Result<Self> {
        if config.multi_tenant {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "the single-tenant routes do not serve a multi-tenant gateway",
            ));
        }
        let workspace_fs = WorkspaceDir::open(&workspace_root)?;
        Ok(Self {
            config,
            token_validator,
            http_client,
            workspace_root: Arc::new(workspace_root),
            workspace_fs,
            browser_collaboration: crate::browser_collaboration::BrowserCollaborationHub::new(),
            commit_receipt_url,
            apply_locks: Arc::new(Mutex::new(std::collections::HashMap::new())),
            git_last_sync: Arc::new(Mutex::new(std::collections::HashMap::new())),
            sync_answers: SyncAnswers::default(),
            // Archive parsing and staging can be memory and I/O intensive:
            // one apply at a time.
            apply_slots: Arc::new(Semaphore::new(1)),
            stopping: StopFence::default(),
            stop_flag: StopFlag::default(),
            working_memory: WorkingMemory::default(),
            browser_host: None,
            boot_browser: None,
            browser_page_capture_script: None,
            files_reverted: None,
        })
    }

    /// What the route middleware needs to authorize a request.
    pub(crate) fn route_auth(&self) -> RouteAuth {
        RouteAuth {
            config: self.config.clone(),
            token_validator: self.token_validator.clone(),
            http_client: self.http_client.clone(),
        }
    }
}

#[derive(Debug, Deserialize)]
pub struct EntriesQuery {
    pub path: Option<String>,
    pub sync: Option<String>,
    /// List this commit instead of the work tree (single-tenant origins).
    pub rev: Option<String>,
    /// List the commit a recovery ref names (single-tenant origins).
    #[serde(rename = "ref")]
    pub reference: Option<String>,
}

/// `?rev=` / `?ref=` of a file read (see [`EntriesQuery`]).
#[derive(Debug, Default, Deserialize)]
pub struct VersionQuery {
    pub rev: Option<String>,
    #[serde(rename = "ref")]
    pub reference: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct FileEntryResponse {
    pub name: String,
    pub path: String,
    pub kind: String,
    pub size: Option<u64>,
    pub modified: Option<String>,
    pub extension: Option<String>,
    #[serde(rename = "hasChildren")]
    pub has_children: bool,
    #[serde(rename = "mimeType", skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    /// Git blob id of the file's current content (single-tenant origins),
    /// for `expected` on a later `/apply`.
    #[serde(rename = "blobOid", skip_serializing_if = "Option::is_none")]
    pub blob_oid: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct FileContentResponse {
    pub path: String,
    pub encoding: String,
    pub content_base64: String,
    pub size: u64,
    pub mime_type: Option<String>,
    pub modified: Option<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum WorkspaceSyncBehavior {
    BlockingForced,
    RefreshInBackground,
}

/// How long a browser may reuse a preflight answer, as the controller's own
/// CORS policy says. Studio calls an origin it reaches directly (one the
/// controller does not proxy) with an `Authorization` header, and reads the
/// browser approval prompt every 400 ms while one is shown: without this every
/// read costs an OPTIONS first.
const CORS_PREFLIGHT_MAX_AGE: Duration = Duration::from_secs(600);

pub fn router(state: AppState) -> Router {
    let cors_layer = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods([Method::GET, Method::POST, Method::OPTIONS])
        .allow_headers(Any)
        .max_age(CORS_PREFLIGHT_MAX_AGE);

    let health_routes = Router::new().route("/healthz", get(|| async { "ok" }));

    let read_routes = Router::new()
        .route("/entries", get(handle_entries))
        .route("/files/*path", get(handle_file))
        .route("/raw/*path", get(handle_raw))
        .route("/git/status", get(handle_git_status))
        .route("/git/diff", get(handle_git_diff))
        .route("/git/history", get(handle_git_history))
        .route("/git/history/review", get(handle_git_history_review))
        .merge(unsaved_work_read_routes())
        .route_layer(axum::middleware::from_fn_with_state(
            state.clone(),
            require_read,
        ));

    let apply_routes = Router::new()
        // Multipart uploads use the server-level RequestBodyLimitLayer cap.
        // Disable Axum's small default extractor cap for this route.
        .route(
            "/apply",
            post(handle_apply).layer(DefaultBodyLimit::disable()),
        )
        .route("/apply-json", post(handle_apply_json))
        .route_layer(axum::middleware::from_fn_with_state(
            state.clone(),
            limit_apply_concurrency,
        ));

    let write_routes = Router::new()
        .merge(apply_routes)
        .route("/apply/status", post(handle_apply_status))
        .route("/git/revert", post(handle_git_revert))
        .route("/git/revert-commit", post(handle_git_revert_commit))
        .route("/git/sync", post(handle_git_sync))
        .route("/git/sync/status", post(handle_git_sync_status))
        .merge(unsaved_work_write_routes())
        .route_layer(axum::middleware::from_fn_with_state(
            state.clone(),
            require_write,
        ));

    let flush_routes = Router::new()
        .route("/git/flush", post(handle_git_flush))
        .route("/git/flush/resume", post(handle_git_flush_resume))
        .route_layer(axum::middleware::from_fn_with_state(
            state.clone(),
            require_flush,
        ));

    let persist_routes = Router::new()
        .route("/workspace/persist", post(handle_workspace_persist))
        .route_layer(axum::middleware::from_fn_with_state(
            state.clone(),
            require_persist,
        ));

    let browser_view_routes = browser::view_routes().route_layer(
        axum::middleware::from_fn_with_state(state.clone(), require_browser_view),
    );

    let browser_control_routes = browser::control_routes().route_layer(
        axum::middleware::from_fn_with_state(state.clone(), require_browser_control),
    );

    let browser_interactive_transport_routes = browser::interactive_transport_routes().route_layer(
        axum::middleware::from_fn_with_state(state.clone(), require_browser_view_and_control),
    );

    Router::new()
        .merge(health_routes)
        .merge(read_routes)
        .merge(write_routes)
        .merge(flush_routes)
        .merge(persist_routes)
        .merge(browser_view_routes)
        .merge(browser_control_routes)
        .merge(browser_interactive_transport_routes)
        // Multipart uses Axum's limited-body extractor path by default (2MB).
        // Keep the effective cap controlled by RequestBodyLimitLayer in server.rs.
        .layer(DefaultBodyLimit::disable())
        .layer(cors_layer)
        .with_state(state)
}

/// Unsaved work kept on canonical for this checkout (Desktop and workspace
/// runtimes): the list, behind `require_read`. The gateway serves its own
/// from [`crate::hosted`].
fn unsaved_work_read_routes() -> Router<AppState> {
    Router::new().route("/git/recovery", get(handle_git_recovery))
}

/// Restoring and dismissing unsaved work on this checkout, behind
/// `require_write`.
fn unsaved_work_write_routes() -> Router<AppState> {
    Router::new()
        .route("/git/recovery/restore", post(handle_git_recovery_restore))
        .route("/git/recovery/dismiss", post(handle_git_recovery_dismiss))
}

async fn limit_apply_concurrency(
    State(state): State<AppState>,
    request: Request,
    next: Next,
) -> Result<Response, OriginError> {
    let _permit = state
        .apply_slots
        .clone()
        .acquire_owned()
        .await
        .map_err(|_| OriginError::unavailable("apply admission is unavailable"))?;
    Ok(next.run(request).await)
}

async fn require_read(
    State(state): State<AppState>,
    request: Request,
    next: Next,
) -> Result<Response, OriginError> {
    authorize_and_continue(state, request, next, &["fs.read"]).await
}

async fn require_write(
    State(state): State<AppState>,
    request: Request,
    next: Next,
) -> Result<Response, OriginError> {
    authorize_and_continue(state, request, next, &["fs.write"]).await
}

/// The scope of the save-only permission the controller's own stop path
/// issues when nobody holds a workspace lease (the controller's
/// `PRE_STOP_SAVE_SCOPE`). It opens `/git/flush` and nothing else, here or
/// at the controller, which exchanges it for `git.write` only while the
/// runtime generation it names is still active.
pub const PRE_STOP_SAVE_SCOPE: &str = "workspace.flush";

/// `/git/flush` takes either an `fs.write` token under a live workspace lease
/// (checked like every other write) or the controller's save-only
/// permission. The latter needs no workspace lease: the controller checks it
/// again, against the runtime generation, before it grants any push.
async fn require_flush(
    State(state): State<AppState>,
    mut request: Request,
    next: Next,
) -> Result<Response, OriginError> {
    if !state.config.skip_auth {
        let claims = state
            .token_validator
            .authorize(&state.config, request.headers(), &[])
            .await?;
        if claims
            .scopes
            .iter()
            .any(|scope| scope == PRE_STOP_SAVE_SCOPE)
        {
            let token = bearer_token_from_headers(request.headers()).unwrap_or_default();
            request.extensions_mut().insert(claims);
            request.extensions_mut().insert(OriginAccessToken { token });
            return Ok(next.run(request).await);
        }
    }
    authorize_and_continue(state, request, next, &["fs.write"]).await
}

/// The scope of the save-only grant the controller issues to a running write
/// job for the working folder's rolling save (the controller's
/// `WORKSPACE_PERSIST_SCOPE`). It opens `/workspace/persist` and nothing
/// else, here or at the controller, which exchanges it only while that job
/// and its runtime generation are still current, and then for `git.persist`
/// instead of `git.write`: a token whose pushes may only create recovery refs
/// and replace or delete a working slot. The shard hook applies that rule to
/// every working set in the repository, not only this folder's.
pub const WORKSPACE_PERSIST_SCOPE: &str = "workspace.persist";

/// `/workspace/persist` takes either an `fs.write` token under a live
/// workspace lease (checked like every other write) or the controller's
/// save-only grant for the running job, which needs no workspace lease: the
/// controller checks the job again before it grants any push.
async fn require_persist(
    State(state): State<AppState>,
    mut request: Request,
    next: Next,
) -> Result<Response, OriginError> {
    if !state.config.skip_auth {
        let claims = state
            .token_validator
            .authorize(&state.config, request.headers(), &[])
            .await?;
        if claims
            .scopes
            .iter()
            .any(|scope| scope == WORKSPACE_PERSIST_SCOPE)
        {
            let token = bearer_token_from_headers(request.headers()).unwrap_or_default();
            request.extensions_mut().insert(claims);
            request.extensions_mut().insert(OriginAccessToken { token });
            return Ok(next.run(request).await);
        }
    }
    authorize_and_continue(state, request, next, &["fs.write"]).await
}

async fn require_browser_view(
    State(state): State<AppState>,
    request: Request,
    next: Next,
) -> Result<Response, OriginError> {
    authorize_and_continue(state, request, next, &["browser.view"]).await
}

async fn require_browser_control(
    State(state): State<AppState>,
    request: Request,
    next: Next,
) -> Result<Response, OriginError> {
    authorize_and_continue(state, request, next, &["browser.control"]).await
}

async fn require_browser_view_and_control(
    State(state): State<AppState>,
    request: Request,
    next: Next,
) -> Result<Response, OriginError> {
    authorize_and_continue(state, request, next, &["browser.view", "browser.control"]).await
}

async fn authorize_and_continue(
    state: AppState,
    request: Request,
    next: Next,
    required_scopes: &[&str],
) -> Result<Response, OriginError> {
    route_auth::authorize_and_continue(&state.route_auth(), request, next, required_scopes).await
}

#[cfg(test)]
async fn authorize_active_write_lease(
    state: &AppState,
    claims: &OriginClaims,
    access_token: &str,
) -> Result<(), OriginError> {
    route_auth::authorize_active_write_lease(&state.route_auth(), claims, access_token).await
}

async fn handle_entries(
    State(state): State<AppState>,
    Extension(claims): Extension<OriginClaims>,
    Extension(access_token): Extension<OriginAccessToken>,
    Query(query): Query<EntriesQuery>,
) -> Result<Response, OriginError> {
    let EntriesQuery {
        path,
        sync,
        rev,
        reference,
    } = query;
    if let Some(version) = requested_version(rev, reference) {
        let relative = match path.as_deref().map(str::trim) {
            Some(relative) if !relative.is_empty() => normalize_relative_path(relative)
                .ok_or_else(|| OriginError::bad_request("invalid path"))?,
            _ => String::new(),
        };
        return entries_at_version(&state, &claims, &access_token, version, relative).await;
    }
    let sync_behavior = match sync
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        Some(value) if value.eq_ignore_ascii_case("blocking") => {
            WorkspaceSyncBehavior::BlockingForced
        }
        _ => WorkspaceSyncBehavior::RefreshInBackground,
    };
    let project_id = project_id_for_request(&state, &claims)?;
    ensure_workspace_ready(
        &state,
        project_id,
        &["git.read"],
        (!access_token.token.trim().is_empty()).then_some(access_token.token.as_str()),
        sync_behavior,
    )
    .await?;

    let relative = path.unwrap_or_default();
    let normalized = if relative.trim().is_empty() {
        None
    } else {
        Some(
            normalize_relative_path(&relative)
                .ok_or_else(|| OriginError::bad_request("invalid path"))?,
        )
    };

    if let Some(path) = normalized.as_deref() {
        if is_reserved_path(path) {
            return Err(OriginError::not_found("path not found"));
        }
    }

    let workspace = state.workspace_fs.clone();
    if let Some(relative) = normalized.as_deref() {
        match workspace
            .entry_kind(relative)
            .map_err(|error| worktree_miss(&error, "path not found"))?
        {
            WorkspaceEntryKind::File => {
                let mut entry = build_file_entry(&workspace, relative)?;
                add_blob_oids(&workspace, &mut entry);
                return Ok(Json(entry).into_response());
            }
            WorkspaceEntryKind::Directory => {}
        }
    }

    let mut entries = list_directory(&workspace, normalized.as_deref())?;
    add_blob_oids(&workspace, &mut entries);
    Ok(Json(entries).into_response())
}

async fn handle_file(
    State(state): State<AppState>,
    Extension(claims): Extension<OriginClaims>,
    Extension(access_token): Extension<OriginAccessToken>,
    AxumPath(path): AxumPath<String>,
    Query(version): Query<VersionQuery>,
) -> Result<Response, OriginError> {
    if let Some(version) = requested_version(version.rev, version.reference) {
        let normalized = normalize_relative_path(&path)
            .ok_or_else(|| OriginError::bad_request("invalid file path"))?;
        return file_at_version(&state, &claims, &access_token, version, normalized, false).await;
    }
    let project_id = project_id_for_request(&state, &claims)?;
    ensure_workspace_ready(
        &state,
        project_id,
        &["git.read"],
        (!access_token.token.trim().is_empty()).then_some(access_token.token.as_str()),
        WorkspaceSyncBehavior::RefreshInBackground,
    )
    .await?;

    let normalized = normalize_relative_path(&path)
        .ok_or_else(|| OriginError::bad_request("invalid file path"))?;

    if is_reserved_path(&normalized) {
        return Err(OriginError::not_found("file not found"));
    }

    let workspace = state.workspace_fs.clone();
    let file = workspace
        .open_file(&normalized)
        .map_err(|_| worktree_file_miss(&workspace, &normalized))?;
    let metadata = file
        .metadata()
        .map_err(|_| OriginError::not_found("file not found"))?;
    let mut file = tokio::fs::File::from_std(file);
    let mut data = Vec::new();
    file.read_to_end(&mut data)
        .await
        .map_err(|error| OriginError::internal(format!("failed to read file: {error}")))?;

    let base64 = BASE64_STANDARD.encode(&data);
    let mime = mime_type_for_path(&normalized);
    let modified = metadata.modified().ok().map(format_system_time);
    // The id of exactly the bytes served, from the same no-follow read.
    let blob = blob_oid(&data);

    let mut response = Json(FileContentResponse {
        path: normalized,
        encoding: "base64".to_string(),
        content_base64: base64,
        size: data.len() as u64,
        mime_type: mime,
        modified,
    })
    .into_response();
    set_blob_header(&mut response, &blob);
    Ok(response)
}

/// The 404 for a work-tree path that could not be opened as a regular
/// file: `not_found` only when nothing is there, otherwise
/// `unsupported_entry` (a symlink, a folder or nested repository, a special
/// file, or a file this origin cannot open).
fn worktree_file_miss(workspace: &WorkspaceDir, relative: &str) -> OriginError {
    match workspace.entry_kind(relative) {
        Err(error) => worktree_miss(&error, "file not found"),
        Ok(WorkspaceEntryKind::Directory) => {
            OriginError::unsupported_entry("a folder is at this path, not a file")
        }
        Ok(WorkspaceEntryKind::File) => {
            OriginError::unsupported_entry("the file at this path cannot be read")
        }
    }
}

/// The 404 for a work-tree lookup that failed with `error`: `not_found`
/// (with `absent`) when the path or one of its folders does not exist,
/// `unsupported_entry` when something that is never served is in the way
/// (a symlink at the path or above it, or a special file).
fn worktree_miss(error: &std::io::Error, absent: &str) -> OriginError {
    match error.kind() {
        std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory => {
            OriginError::not_found(absent)
        }
        _ => OriginError::unsupported_entry("a symlink or special file is at this path"),
    }
}

pub(crate) const INSTAFY_BLOB_HEADER: &str = "x-instafy-blob";
/// `/raw` reads files up to this size into memory to send `X-Instafy-Blob`;
/// larger files stream without it.
const MAX_RAW_HASHED_BYTES: u64 = 32 * 1024 * 1024;

fn set_blob_header(response: &mut Response, blob: &str) {
    if let Ok(value) = HeaderValue::from_str(blob) {
        response
            .headers_mut()
            .insert(HeaderName::from_static(INSTAFY_BLOB_HEADER), value);
    }
}

fn add_blob_oids(workspace: &WorkspaceDir, entries: &mut [FileEntryResponse]) {
    for entry in entries.iter_mut().filter(|entry| entry.kind == "file") {
        entry.blob_oid = workspace_file_blob_oid(workspace, &entry.path, MAX_LISTED_BLOB_BYTES)
            .ok()
            .flatten();
    }
}

async fn handle_raw(
    State(state): State<AppState>,
    Extension(claims): Extension<OriginClaims>,
    Extension(access_token): Extension<OriginAccessToken>,
    AxumPath(path): AxumPath<String>,
    Query(version): Query<VersionQuery>,
) -> Result<Response, OriginError> {
    if let Some(version) = requested_version(version.rev, version.reference) {
        let normalized = normalize_relative_path(&path)
            .ok_or_else(|| OriginError::bad_request("invalid file path"))?;
        return file_at_version(&state, &claims, &access_token, version, normalized, true).await;
    }
    let project_id = project_id_for_request(&state, &claims)?;
    ensure_workspace_ready(
        &state,
        project_id,
        &["git.read"],
        (!access_token.token.trim().is_empty()).then_some(access_token.token.as_str()),
        WorkspaceSyncBehavior::RefreshInBackground,
    )
    .await?;

    let normalized = normalize_relative_path(&path)
        .ok_or_else(|| OriginError::bad_request("invalid file path"))?;

    if is_reserved_path(&normalized) {
        return Err(OriginError::not_found("file not found"));
    }

    let workspace = state.workspace_fs.clone();
    let file = workspace
        .open_file(&normalized)
        .map_err(|_| worktree_file_miss(&workspace, &normalized))?;
    let size = file
        .metadata()
        .map_err(|_| OriginError::not_found("file not found"))?
        .len();
    let mut file = tokio::fs::File::from_std(file);

    let mut blob = None;
    let body = if size <= MAX_RAW_HASHED_BYTES {
        let mut data = Vec::with_capacity(size as usize);
        file.read_to_end(&mut data)
            .await
            .map_err(|error| OriginError::internal(format!("failed to read file: {error}")))?;
        blob = Some(blob_oid(&data));
        Body::from(data)
    } else {
        Body::from_stream(ReaderStream::new(file))
    };

    let mut response = Response::new(body);
    if let Some(blob) = blob.as_deref() {
        set_blob_header(&mut response, blob);
    }
    let mime = mime_type_for_path(&normalized);
    if let Some(mime) = mime.as_deref() {
        if let Ok(value) = mime.parse() {
            response
                .headers_mut()
                .insert(axum::http::header::CONTENT_TYPE, value);
        }
    }
    apply_raw_security_headers(&mut response, &normalized, mime.as_deref());

    Ok(response)
}

/// The commit a single-tenant read reports it read.
const INSTAFY_REV_HEADER: &str = "x-instafy-rev";

fn set_rev_header(response: &mut Response, rev: &str) {
    if let Ok(value) = HeaderValue::from_str(rev) {
        response
            .headers_mut()
            .insert(HeaderName::from_static(INSTAFY_REV_HEADER), value);
    }
}

/// `(rev, ref)` when a read names a saved version (an empty value counts as
/// absent; sending both is refused when it is resolved).
fn requested_version(
    rev: Option<String>,
    reference: Option<String>,
) -> Option<(Option<String>, Option<String>)> {
    let rev = rev.filter(|value| !value.is_empty());
    let reference = reference.filter(|value| !value.is_empty());
    (rev.is_some() || reference.is_some()).then_some((rev, reference))
}

/// Run `read` on the commit a single-tenant read at a version names: a
/// `rev` the checkout holds (or canonical `main` holds), or the tip of a
/// recovery ref fetched by its exact name. The checkout is
/// locked like other git work, objects are read from `.instafy/.git`, and
/// the work tree is never touched. Returns the id for `X-Instafy-Rev` and
/// what `read` found.
async fn read_at_version<T: Send + 'static>(
    state: &AppState,
    claims: &OriginClaims,
    access_token: &OriginAccessToken,
    (rev, reference): (Option<String>, Option<String>),
    read: impl FnOnce(&WorkspaceGit<'_>, &str) -> Result<T, recovery_view::ViewError> + Send + 'static,
) -> Result<(String, T), OriginError> {
    let project_id = project_id_for_request(state, claims)?;
    let root = checkout_root(state);
    let remote = state.config.git_remote_url_for_project(project_id);
    let caller = (!access_token.token.trim().is_empty()).then_some(access_token.token.as_str());
    if remote.is_some() && !has_git_checkout(state) {
        ensure_workspace_ready(
            state,
            project_id,
            &["git.read"],
            caller,
            WorkspaceSyncBehavior::BlockingForced,
        )
        .await?;
    }
    let token = match remote {
        Some(_) => git_tokens::mint_git_access_token(
            &state.http_client,
            state.config.as_ref(),
            project_id,
            &["git.read"],
            caller,
        )
        .await?
        .map(|minted| minted.token),
        None => None,
    };
    let apply_lock = project_apply_lock(state, project_id).await;
    let apply_guard = apply_lock.lock_owned().await;
    tokio::task::spawn_blocking(move || {
        let _apply_guard = apply_guard;
        let _workspace_guard = try_acquire_workspace_apply_lock(&root)?
            .ok_or_else(|| OriginError::conflict("workspace is already mutating"))?;
        let git = WorkspaceGit::new(&root, token.as_deref());
        let at = recovery_view::ReadAt::from_query(&git, rev.as_deref(), reference.as_deref())?;
        let resolved = checkout_versions::resolve_read(&git, remote.as_deref(), &at)?
            .ok_or_else(|| OriginError::internal("a read at a version named no version"))?;
        let found = read(&git, &resolved.commit)?;
        Ok((resolved.served_rev, found))
    })
    .await
    .map_err(|error| OriginError::internal(format!("git read task failed: {error}")))?
}

/// The 404 for a path a commit holds no servable entry at: `not_found`
/// only when it is absent there.
fn missing_at_version(kind: recovery_view::PathKind, absent: &str) -> OriginError {
    match kind {
        recovery_view::PathKind::Absent => OriginError::not_found(absent),
        recovery_view::PathKind::Directory => {
            OriginError::unsupported_entry("a folder is at this path, not a file")
        }
        recovery_view::PathKind::File | recovery_view::PathKind::Unsupported => {
            OriginError::unsupported_entry("a symlink, submodule or reserved entry is at this path")
        }
    }
}

/// `/files` or `/raw` (`raw`) of a file of a saved version: the blob's
/// bytes, `X-Instafy-Blob` and `X-Instafy-Rev`, or the coded 404 (also
/// with `X-Instafy-Rev`), or 413 `too_large` past the publish size cap.
async fn file_at_version(
    state: &AppState,
    claims: &OriginClaims,
    access_token: &OriginAccessToken,
    version: (Option<String>, Option<String>),
    normalized: String,
    raw: bool,
) -> Result<Response, OriginError> {
    let path = normalized.clone();
    let (served_rev, file) =
        read_at_version(state, claims, access_token, version, move |git, commit| {
            checkout_versions::file_at(git, commit, &path, MAX_PUBLISH_BLOB_BYTES)
        })
        .await?;
    let mut response = match file {
        checkout_versions::FileAt::Found { oid, data } => {
            let mime = mime_type_for_path(&normalized);
            let mut response = if raw {
                let mut response = Response::new(Body::from(data));
                if let Some(value) = mime.as_deref().and_then(|mime| mime.parse().ok()) {
                    response.headers_mut().insert(header::CONTENT_TYPE, value);
                }
                apply_raw_security_headers(&mut response, &normalized, mime.as_deref());
                response
            } else {
                Json(FileContentResponse {
                    path: normalized.clone(),
                    encoding: "base64".to_string(),
                    content_base64: BASE64_STANDARD.encode(&data),
                    size: data.len() as u64,
                    mime_type: mime,
                    modified: None,
                })
                .into_response()
            };
            set_blob_header(&mut response, &oid);
            response
        }
        checkout_versions::FileAt::TooLarge { size } => OriginError::with_report(
            axum::http::StatusCode::PAYLOAD_TOO_LARGE,
            "too_large",
            format!("the file is larger than {MAX_PUBLISH_BLOB_BYTES} bytes"),
            serde_json::json!({ "size": size }),
        )
        .into_response(),
        checkout_versions::FileAt::Missing(kind) => {
            missing_at_version(kind, "file not found").into_response()
        }
    };
    set_rev_header(&mut response, &served_rev);
    Ok(response)
}

/// `/entries` of a saved version: a folder's children (folders always say
/// they have children) or a file's own entry, with blob ids and
/// `X-Instafy-Rev`; symlinks, submodules and reserved paths are hidden.
async fn entries_at_version(
    state: &AppState,
    claims: &OriginClaims,
    access_token: &OriginAccessToken,
    version: (Option<String>, Option<String>),
    relative: String,
) -> Result<Response, OriginError> {
    let (served_rev, listed) =
        read_at_version(state, claims, access_token, version, move |git, commit| {
            checkout_versions::entries_at(git, commit, &relative)
        })
        .await?;
    let mut response = match listed {
        checkout_versions::EntriesAt::Listed(objects) => {
            let mut entries: Vec<FileEntryResponse> =
                objects.iter().map(object_entry_response).collect();
            entries.sort_by_key(|entry| entry.name.to_lowercase());
            Json(entries).into_response()
        }
        checkout_versions::EntriesAt::Missing(kind) => {
            missing_at_version(kind, "path not found").into_response()
        }
    };
    set_rev_header(&mut response, &served_rev);
    Ok(response)
}

fn object_entry_response(entry: &recovery_view::ObjectEntry) -> FileEntryResponse {
    let name = entry
        .path
        .rsplit('/')
        .next()
        .unwrap_or(entry.path.as_str())
        .to_string();
    match entry.kind {
        recovery_view::ObjectKind::Directory => FileEntryResponse {
            name,
            path: entry.path.clone(),
            kind: "directory".to_string(),
            size: None,
            modified: None,
            extension: None,
            has_children: true,
            mime_type: None,
            blob_oid: None,
        },
        recovery_view::ObjectKind::File => {
            let extension = Path::new(&entry.path)
                .extension()
                .and_then(|extension| extension.to_str())
                .map(str::to_string);
            FileEntryResponse {
                name,
                path: entry.path.clone(),
                kind: "file".to_string(),
                size: entry.size,
                modified: None,
                mime_type: extension.as_deref().and_then(mime_type_for_extension),
                extension,
                has_children: false,
                blob_oid: Some(entry.oid.clone()),
            }
        }
    }
}

/// Fetch the recovery ref a single-tenant review or diff names
/// (`ref=`), so the commits it compares are here. The caller holds the
/// project's apply lock.
async fn fetch_ref_for_review(
    state: &AppState,
    project_id: Uuid,
    access_token: &OriginAccessToken,
    reference: String,
) -> Result<(), OriginError> {
    let root = checkout_root(state);
    let remote = state.config.git_remote_url_for_project(project_id);
    let caller = (!access_token.token.trim().is_empty()).then_some(access_token.token.as_str());
    let token = match remote {
        Some(_) => git_tokens::mint_git_access_token(
            &state.http_client,
            state.config.as_ref(),
            project_id,
            &["git.read"],
            caller,
        )
        .await?
        .map(|minted| minted.token),
        None => None,
    };
    tokio::task::spawn_blocking(move || {
        let _workspace_guard = try_acquire_workspace_apply_lock(&root)?
            .ok_or_else(|| OriginError::conflict("workspace is already mutating"))?;
        let git = WorkspaceGit::new(&root, token.as_deref());
        checkout_versions::fetch_ref_for_review(&git, remote.as_deref(), &reference)?;
        Ok::<_, OriginError>(())
    })
    .await
    .map_err(|error| OriginError::internal(format!("git fetch task failed: {error}")))?
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct GitStatusResponse {
    supported: bool,
    dirty_count: usize,
    dirty_paths: Vec<git::DirtyPathEntry>,
    dirty_groups: Vec<git::DirtyPathGroup>,
    #[serde(skip_serializing_if = "Option::is_none")]
    scope_prefix: Option<String>,
    page_offset: usize,
    page_limit: usize,
    has_more_files: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[derive(Debug, Deserialize)]
struct GitStatusQuery {
    scope: Option<String>,
    limit: Option<usize>,
    offset: Option<usize>,
}

#[derive(Debug, Deserialize)]
struct GitDiffQuery {
    path: Option<String>,
    commit: Option<String>,
    base: Option<String>,
    /// A recovery ref to fetch first, so its commits can be compared
    /// (single-tenant origins).
    #[serde(rename = "ref")]
    reference: Option<String>,
}

#[derive(Debug, Deserialize)]
struct GitHistoryQuery {
    limit: Option<usize>,
    /// Commits to skip before the page (single-tenant origins).
    skip: Option<usize>,
}

#[derive(Debug, Deserialize)]
struct GitHistoryReviewQuery {
    commit: Option<String>,
    /// A recovery ref to fetch first (single-tenant origins).
    #[serde(rename = "ref")]
    reference: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct GitDiffResponse {
    supported: bool,
    path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    commit: Option<String>,
    diff: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    truncated: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct GitHistoryResponse {
    supported: bool,
    entries: Vec<git::GitHistoryEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    head_ref: Option<String>,
    /// Older commits follow this page (single-tenant origins).
    #[serde(skip_serializing_if = "Option::is_none")]
    has_more: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct GitHistoryReviewResponse {
    supported: bool,
    commit: Option<String>,
    entries: Vec<git::DirtyPathEntry>,
    /// How many parents the commit has (single-tenant origins): a merge
    /// cannot be reverted without a base.
    #[serde(skip_serializing_if = "Option::is_none")]
    parent_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

async fn handle_git_status(
    State(state): State<AppState>,
    Extension(claims): Extension<OriginClaims>,
    Extension(access_token): Extension<OriginAccessToken>,
    Query(query): Query<GitStatusQuery>,
) -> Result<Json<GitStatusResponse>, OriginError> {
    let project_id = project_id_for_request(&state, &claims)?;
    let workspace_root = checkout_root(&state);

    if state
        .config
        .git_remote_url_for_project(project_id)
        .is_none()
    {
        return Ok(Json(GitStatusResponse {
            supported: false,
            dirty_count: 0,
            dirty_paths: Vec::new(),
            dirty_groups: Vec::new(),
            scope_prefix: None,
            page_offset: 0,
            page_limit: query.limit.unwrap_or(100).clamp(1, 200),
            has_more_files: false,
            error: None,
        }));
    }

    let needs_checkout = !has_git_checkout(&state);

    if needs_checkout {
        let _ = ensure_workspace_ready(
            &state,
            project_id,
            &["git.read"],
            (!access_token.token.trim().is_empty()).then_some(access_token.token.as_str()),
            WorkspaceSyncBehavior::RefreshInBackground,
        )
        .await?;
    }

    // `git status` touches the repo index; ensure we never run it concurrently with a sync
    // (rebase/merge) operation for the same project.
    let apply_lock = project_apply_lock(&state, project_id).await;
    let _guard = match apply_lock.try_lock() {
        Ok(guard) => guard,
        Err(_) => {
            return Ok(Json(GitStatusResponse {
                supported: true,
                dirty_count: 0,
                dirty_paths: Vec::new(),
                dirty_groups: Vec::new(),
                scope_prefix: query.scope.clone(),
                page_offset: query.offset.unwrap_or(0),
                page_limit: query.limit.unwrap_or(100).clamp(1, 200),
                has_more_files: false,
                error: Some(
                    "Workspace is busy applying/syncing changes. Try Refresh in a moment."
                        .to_string(),
                ),
            }));
        }
    };

    let canonical_root = Arc::new(workspace_root);
    let dirty = tokio::task::spawn_blocking(move || {
        let _workspace_guard = try_acquire_workspace_apply_lock(canonical_root.as_path())?
            .ok_or_else(|| OriginError::conflict("workspace is already mutating"))?;
        git::list_dirty_files(canonical_root.as_path(), None)
    })
    .await
    .map_err(|error| OriginError::internal(format!("git status task failed: {error}")));

    match dirty {
        Ok(Ok(entries)) => {
            let view = git::summarize_dirty_files(
                &entries,
                query.scope.as_deref(),
                query.offset.unwrap_or(0),
                query.limit.unwrap_or(100),
            );
            Ok(Json(GitStatusResponse {
                supported: true,
                dirty_count: view.dirty_count,
                dirty_paths: view.dirty_paths,
                dirty_groups: view.dirty_groups,
                scope_prefix: view.scope_prefix,
                page_offset: view.page_offset,
                page_limit: view.page_limit,
                has_more_files: view.has_more_files,
                error: None,
            }))
        }
        Ok(Err(error)) => Ok(Json(GitStatusResponse {
            supported: true,
            dirty_count: 0,
            dirty_paths: Vec::new(),
            dirty_groups: Vec::new(),
            scope_prefix: query.scope.clone(),
            page_offset: query.offset.unwrap_or(0),
            page_limit: query.limit.unwrap_or(100).clamp(1, 200),
            has_more_files: false,
            error: Some(error.to_string()),
        })),
        Err(error) => Err(error),
    }
}

async fn handle_git_diff(
    State(state): State<AppState>,
    Extension(claims): Extension<OriginClaims>,
    Extension(access_token): Extension<OriginAccessToken>,
    Query(query): Query<GitDiffQuery>,
) -> Result<Json<GitDiffResponse>, OriginError> {
    let project_id = project_id_for_request(&state, &claims)?;
    let workspace_root = checkout_root(&state);

    if state
        .config
        .git_remote_url_for_project(project_id)
        .is_none()
    {
        return Ok(Json(GitDiffResponse {
            supported: false,
            path: None,
            commit: query.commit.clone(),
            diff: String::new(),
            truncated: None,
            error: None,
        }));
    }

    let normalized = match query.path.as_deref().map(str::trim) {
        Some(path) if !path.is_empty() => {
            let normalized = normalize_relative_path(path)
                .ok_or_else(|| OriginError::bad_request("invalid git diff path"))?;
            if is_reserved_path(&normalized) {
                return Err(OriginError::not_found("path not found"));
            }
            Some(normalized)
        }
        _ => None,
    };

    let needs_checkout = !has_git_checkout(&state);
    if needs_checkout {
        let _ = ensure_workspace_ready(
            &state,
            project_id,
            &["git.read"],
            (!access_token.token.trim().is_empty()).then_some(access_token.token.as_str()),
            WorkspaceSyncBehavior::RefreshInBackground,
        )
        .await?;
    }

    let apply_lock = project_apply_lock(&state, project_id).await;
    let _guard = match apply_lock.try_lock() {
        Ok(guard) => guard,
        Err(_) => {
            return Ok(Json(GitDiffResponse {
                supported: true,
                path: normalized,
                commit: query.commit.clone(),
                diff: String::new(),
                truncated: None,
                error: Some(
                    "Workspace is busy applying/syncing changes. Try again in a moment."
                        .to_string(),
                ),
            }));
        }
    };
    if let Some(reference) =
        requested_version(None, query.reference.clone()).and_then(|(_, reference)| reference)
    {
        fetch_ref_for_review(&state, project_id, &access_token, reference).await?;
    }

    let canonical_root = Arc::new(workspace_root);
    let commit = query.commit.clone();
    let base = query.base.clone();
    let path = normalized.clone();
    let diff_result = tokio::task::spawn_blocking(move || {
        let _workspace_guard = try_acquire_workspace_apply_lock(canonical_root.as_path())?
            .ok_or_else(|| OriginError::conflict("workspace is already mutating"))?;
        match path.as_deref() {
            Some(value) => {
                let commit = commit
                    .as_deref()
                    .map(str::trim)
                    .filter(|value| !value.is_empty());
                let base = base
                    .as_deref()
                    .map(str::trim)
                    .filter(|value| !value.is_empty());
                // A caller-supplied base pins the diff to that run's change (tree-to-tree,
                // correct on snapshot-history origins). When both revs resolve, an empty
                // diff is the truth — the run made no net change to this path — so return
                // it rather than falling back to a parent-based diff that can fabricate a
                // wholly-added rendering. Only invalid/unknown/GC'd revs fall back to the
                // legacy chain so the card still shows something on re-created workspaces.
                if let Some(base) = base {
                    match git::diff_for_path_between(
                        canonical_root.as_path(),
                        base,
                        commit,
                        value,
                        None,
                    ) {
                        Ok(output) => return Ok(output),
                        Err(_) => {}
                    }
                }
                if let Some(commit) = commit {
                    git::diff_for_path_at_commit(canonical_root.as_path(), commit, value, None)
                } else {
                    git::diff_for_path(canonical_root.as_path(), value, None)
                }
            }
            None => Ok(git::GitDiffOutput {
                diff: String::new(),
                truncated: false,
            }),
        }
    })
    .await
    .map_err(|error| OriginError::internal(format!("git diff task failed: {error}")))?;

    match diff_result {
        Ok(output) => Ok(Json(GitDiffResponse {
            supported: true,
            path: normalized,
            commit: query.commit.clone(),
            diff: output.diff,
            truncated: output.truncated.then_some(true),
            error: None,
        })),
        Err(error) => Ok(Json(GitDiffResponse {
            supported: true,
            path: normalized,
            commit: query.commit.clone(),
            diff: String::new(),
            truncated: None,
            error: Some(error.to_string()),
        })),
    }
}

async fn handle_git_history_review(
    State(state): State<AppState>,
    Extension(claims): Extension<OriginClaims>,
    Extension(access_token): Extension<OriginAccessToken>,
    Query(query): Query<GitHistoryReviewQuery>,
) -> Result<Json<GitHistoryReviewResponse>, OriginError> {
    let project_id = project_id_for_request(&state, &claims)?;
    let workspace_root = checkout_root(&state);

    let normalized_commit = query.commit.as_deref().map(str::trim).unwrap_or("");
    if normalized_commit.is_empty() {
        return Ok(Json(GitHistoryReviewResponse {
            supported: true,
            commit: None,
            entries: Vec::new(),
            parent_count: None,
            error: Some("missing commit".to_string()),
        }));
    }
    // A version id, full or abbreviated: git gets a copy of its digits, never
    // the request's text (which could be an option such as `--output=`).
    let Some(commit_id) = git::is_safe_git_rev(normalized_commit)
        .then(|| {
            recovery_view::copy_from_alphabet(
                &normalized_commit.to_ascii_lowercase(),
                b"0123456789abcdef",
            )
        })
        .flatten()
    else {
        return Ok(Json(GitHistoryReviewResponse {
            supported: true,
            commit: Some(normalized_commit.to_string()),
            entries: Vec::new(),
            parent_count: None,
            error: Some("invalid commit: expected a version id".to_string()),
        }));
    };

    if state
        .config
        .git_remote_url_for_project(project_id)
        .is_none()
    {
        return Ok(Json(GitHistoryReviewResponse {
            supported: false,
            commit: Some(normalized_commit.to_string()),
            entries: Vec::new(),
            parent_count: None,
            error: None,
        }));
    }

    let needs_checkout = !has_git_checkout(&state);
    if needs_checkout {
        let _ = ensure_workspace_ready(
            &state,
            project_id,
            &["git.read"],
            (!access_token.token.trim().is_empty()).then_some(access_token.token.as_str()),
            WorkspaceSyncBehavior::RefreshInBackground,
        )
        .await?;
    }

    let apply_lock = project_apply_lock(&state, project_id).await;
    let _guard = match apply_lock.try_lock() {
        Ok(guard) => guard,
        Err(_) => {
            return Ok(Json(GitHistoryReviewResponse {
                supported: true,
                commit: Some(normalized_commit.to_string()),
                entries: Vec::new(),
                parent_count: None,
                error: Some(
                    "Workspace is busy applying/syncing changes. Try Refresh in a moment."
                        .to_string(),
                ),
            }));
        }
    };
    if let Some(reference) =
        requested_version(None, query.reference.clone()).and_then(|(_, reference)| reference)
    {
        fetch_ref_for_review(&state, project_id, &access_token, reference).await?;
    }

    let canonical_root = Arc::new(workspace_root);
    let commit = commit_id;
    let review = tokio::task::spawn_blocking(move || {
        let _workspace_guard = try_acquire_workspace_apply_lock(canonical_root.as_path())?
            .ok_or_else(|| OriginError::conflict("workspace is already mutating"))?;
        let entries = git::list_commit_files(canonical_root.as_path(), &commit, None)?;
        let parent_count = commit_parent_count(canonical_root.as_path(), &commit);
        Ok::<_, OriginError>((entries, parent_count))
    })
    .await
    .map_err(|error| OriginError::internal(format!("git history review task failed: {error}")))?;

    match review {
        Ok((entries, parent_count)) => Ok(Json(GitHistoryReviewResponse {
            supported: true,
            commit: Some(normalized_commit.to_string()),
            entries,
            parent_count,
            error: None,
        })),
        Err(error) => Ok(Json(GitHistoryReviewResponse {
            supported: true,
            commit: Some(normalized_commit.to_string()),
            entries: Vec::new(),
            parent_count: None,
            error: Some(error.to_string()),
        })),
    }
}

/// How many parents `commit` has in the checkout at `root`, when it names a
/// commit there.
fn commit_parent_count(root: &Path, commit: &str) -> Option<usize> {
    let git = WorkspaceGit::new(root, None);
    let id = git.commit_id(commit).ok()??;
    let listed = git
        .stdout(&[
            "rev-list",
            "--parents",
            "--max-count=1",
            "--end-of-options",
            &id,
            "--",
        ])
        .ok()?;
    Some(listed.split_whitespace().count().saturating_sub(1))
}

async fn handle_git_history(
    State(state): State<AppState>,
    Extension(claims): Extension<OriginClaims>,
    Extension(access_token): Extension<OriginAccessToken>,
    Query(query): Query<GitHistoryQuery>,
) -> Result<Json<GitHistoryResponse>, OriginError> {
    let project_id = project_id_for_request(&state, &claims)?;
    let workspace_root = checkout_root(&state);

    if state
        .config
        .git_remote_url_for_project(project_id)
        .is_none()
    {
        return Ok(Json(GitHistoryResponse {
            supported: false,
            entries: Vec::new(),
            branch: None,
            head_ref: None,
            has_more: None,
            error: None,
        }));
    }

    let needs_checkout = !has_git_checkout(&state);
    if needs_checkout {
        let _ = ensure_workspace_ready(
            &state,
            project_id,
            &["git.read"],
            (!access_token.token.trim().is_empty()).then_some(access_token.token.as_str()),
            WorkspaceSyncBehavior::RefreshInBackground,
        )
        .await?;
    }

    let apply_lock = project_apply_lock(&state, project_id).await;
    let _guard = match apply_lock.try_lock() {
        Ok(guard) => guard,
        Err(_) => {
            return Ok(Json(GitHistoryResponse {
                supported: true,
                entries: Vec::new(),
                branch: None,
                head_ref: None,
                has_more: None,
                error: Some(
                    "Workspace is busy applying/syncing changes. Try Refresh in a moment."
                        .to_string(),
                ),
            }));
        }
    };

    let canonical_root = Arc::new(workspace_root);
    Ok(Json(
        checkout_history_page(&state, canonical_root, query.limit, query.skip).await?,
    ))
}

/// A single-tenant checkout's history page: up to
/// [`recovery_view::MAX_HISTORY_PAGE`] commits (8 by default) after `skip`,
/// in `git log` order as before, each with its first parent, its parent
/// count and who made it, and whether older commits follow. The caller holds
/// the project's apply lock.
async fn checkout_history_page(
    state: &AppState,
    root: Arc<PathBuf>,
    limit: Option<usize>,
    skip: Option<usize>,
) -> Result<GitHistoryResponse, OriginError> {
    let limit = limit.unwrap_or(8).clamp(1, recovery_view::MAX_HISTORY_PAGE);
    let skip = skip.unwrap_or(0);
    let service_email = state.config.git_author_email.clone();
    let has_checkout = has_git_checkout(state);
    let history = tokio::task::spawn_blocking(move || {
        let _workspace_guard = try_acquire_workspace_apply_lock(root.as_path())?
            .ok_or_else(|| OriginError::conflict("workspace is already mutating"))?;
        let head = git::resolve_history_head_ref(root.as_path(), None)?;
        if !has_checkout {
            return Ok::<_, OriginError>((head, recovery_view::HistoryPage::default()));
        }
        let git = WorkspaceGit::new(root.as_path(), None);
        let tip = git
            .commit_id("HEAD")
            .map_err(|error| OriginError::internal(format!("{error:#}")))?;
        let mut page = match tip {
            Some(tip) => recovery_view::history_page(
                &git,
                &tip,
                limit,
                skip,
                recovery_view::HistoryWalk::All,
            )?,
            None => recovery_view::HistoryPage::default(),
        };
        for entry in &mut page.entries {
            entry.actor = Some(git::HistoryActor::of_author(
                &entry.author_email,
                &service_email,
            ));
        }
        Ok((head, page))
    })
    .await
    .map_err(|error| OriginError::internal(format!("git history task failed: {error}")))?;

    Ok(match history {
        Ok((head, page)) => GitHistoryResponse {
            supported: true,
            entries: page.entries,
            branch: head.branch,
            head_ref: head.head_ref,
            has_more: Some(page.has_more),
            error: None,
        },
        Err(error) => GitHistoryResponse {
            supported: true,
            entries: Vec::new(),
            branch: None,
            head_ref: None,
            has_more: None,
            error: Some(error.to_string()),
        },
    })
}

async fn handle_apply(
    State(state): State<AppState>,
    Extension(claims): Extension<OriginClaims>,
    Extension(access_token): Extension<OriginAccessToken>,
    mut multipart: Multipart,
) -> Result<Json<serde_json::Value>, OriginError> {
    let (manifest, archive) =
        read_apply_multipart(&mut multipart, state.config.max_archive_bytes, None).await?;
    apply_manifest_archive(state, claims, access_token, manifest, archive).await
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ApplyStatusRequest {
    idempotency_key: String,
    request_fingerprint: Option<String>,
}

async fn handle_apply_status(
    State(state): State<AppState>,
    Extension(claims): Extension<OriginClaims>,
    Json(payload): Json<ApplyStatusRequest>,
) -> Result<Json<serde_json::Value>, OriginError> {
    project_id_for_request(&state, &claims)?;
    let idempotency_key = normalize_apply_idempotency_key(Some(&payload.idempotency_key))?
        .ok_or_else(|| OriginError::bad_request("idempotencyKey is required"))?;
    let request_fingerprint =
        normalize_apply_request_fingerprint(payload.request_fingerprint.as_deref())?;
    let workspace_root = checkout_root(&state);
    tokio::fs::create_dir_all(&workspace_root)
        .await
        .map_err(|error| {
            OriginError::internal(format!("failed to create workspace directory: {error}"))
        })?;
    let lookup = tokio::task::spawn_blocking(move || {
        lookup_apply_idempotency(
            &workspace_root,
            &idempotency_key,
            request_fingerprint.as_deref(),
        )
    })
    .await
    .map_err(|error| OriginError::internal(format!("apply status task failed: {error}")))??;

    match lookup {
        None => Err(OriginError::not_found("apply receipt not found")),
        Some(ApplyIdempotencyLookup::Pending) => {
            Ok(Json(serde_json::json!({ "status": "pending" })))
        }
        Some(ApplyIdempotencyLookup::Succeeded(success)) => Ok(Json(serde_json::json!({
            "status": "succeeded",
            "rev": success.rev,
            "baseRev": success.base_rev,
            "fileCount": success.file_count,
            "bytesWritten": success.bytes_written,
        }))),
    }
}

/// How long an apply or a sync waits for another holder of the workspace
/// (a rolling save, maybe a sibling runtime's on the same folder) to let it
/// go before it answers 409: a background save never fails a turn's
/// checkpoint or a person's save.
const FOREGROUND_WORKSPACE_WAIT: Duration = Duration::from_secs(10);

async fn handle_apply_json(
    State(state): State<AppState>,
    Extension(claims): Extension<OriginClaims>,
    Extension(access_token): Extension<OriginAccessToken>,
    request: Request,
) -> Result<Json<serde_json::Value>, OriginError> {
    let (manifest, archive) = read_apply_json(request, state.config.max_archive_bytes).await?;
    apply_manifest_archive(state, claims, access_token, manifest, archive).await
}

async fn apply_manifest_archive(
    state: AppState,
    claims: OriginClaims,
    access_token: OriginAccessToken,
    mut manifest: ApplyManifest,
    archive: ApplyArchive,
) -> Result<Json<serde_json::Value>, OriginError> {
    let project_id = project_id_for_request(&state, &claims)?;
    let origin_id = state.config.origin_id;
    let config = state.config.clone();
    if let Some(manifest_project) = manifest.project_id.as_deref() {
        if manifest_project.trim() != claims.project_id.trim() {
            return Err(OriginError::bad_request("manifest project mismatch"));
        }
    }
    validate_apply_lease(manifest.lease_id.as_deref(), claims.lease_id.as_deref())?;
    // Everything downstream, including commit receipts, uses the authenticated
    // lease claim rather than caller-controlled manifest metadata.
    manifest.lease_id = claims.lease_id.clone();

    let idempotency_key = normalize_apply_idempotency_key(manifest.idempotency_key.as_deref())?;
    let request_fingerprint =
        normalize_apply_request_fingerprint(manifest.request_fingerprint.as_deref())?;
    if idempotency_key.is_none() && request_fingerprint.is_some() {
        return Err(OriginError::bad_request(
            "requestFingerprint requires idempotencyKey",
        ));
    }

    // Establish only the workspace directory itself before the write-ahead
    // claim. Git fetch/checkout/reset is intentionally deferred into the same
    // guarded blocking closure as apply and commit.
    let workspace_path = checkout_root(&state);
    tokio::fs::create_dir_all(&workspace_path)
        .await
        .map_err(|error| {
            OriginError::internal(format!("failed to create workspace directory: {error}"))
        })?;
    let workspace_root = Arc::new(workspace_path);

    let apply_lock = project_apply_lock(&state, project_id).await;
    let apply_guard = apply_lock.lock_owned().await;

    let lock_workspace = workspace_root.clone();
    let workspace_apply_guard = tokio::task::spawn_blocking(move || {
        acquire_workspace_apply_lock_within(lock_workspace.as_path(), FOREGROUND_WORKSPACE_WAIT)
    })
    .await
    .map_err(|error| OriginError::internal(format!("workspace lock task failed: {error}")))??
    .ok_or_else(|| OriginError::conflict("workspace is already applying changes"))?;

    let idempotency_claim = if let Some(key) = idempotency_key.as_deref() {
        let receipt_workspace = workspace_root.clone();
        let receipt_key = key.to_string();
        let receipt_fingerprint = request_fingerprint.clone();
        let outcome = tokio::task::spawn_blocking(move || {
            claim_apply_idempotency(
                receipt_workspace.as_path(),
                &receipt_key,
                receipt_fingerprint.as_deref(),
            )
        })
        .await
        .map_err(|error| {
            OriginError::internal(format!("apply idempotency claim task failed: {error}"))
        })??;
        match outcome {
            ApplyIdempotencyClaimOutcome::Acquired(claim) => Some(claim),
            ApplyIdempotencyClaimOutcome::Pending => {
                return Err(OriginError::conflict(
                    "an apply with this idempotencyKey is still pending",
                ));
            }
            ApplyIdempotencyClaimOutcome::Succeeded(success) => {
                return Ok(Json(serde_json::json!({
                    "rev": success.rev,
                    "baseRev": success.base_rev,
                    "fileCount": success.file_count,
                    "bytesWritten": success.bytes_written,
                })));
            }
        }
    } else {
        None
    };

    // Cached success above is deliberately resolved before any controller/Git
    // network dependency. If token minting now fails, the failure is known and
    // the owned pending claim is removed immediately for a clean retry.
    let checkout = if let Some(remote_url) = config.git_remote_url_for_project(project_id) {
        let minted_token = git_tokens::mint_git_access_token(
            &state.http_client,
            config.as_ref(),
            project_id,
            &["git.read"],
            (!access_token.token.trim().is_empty()).then_some(access_token.token.as_str()),
        )
        .await;
        let token = match minted_token {
            Ok(token) => token.map(|minted| minted.token),
            Err(error) => {
                if let Some(claim) = idempotency_claim.as_ref() {
                    if let Err(abort_error) =
                        abort_apply_idempotency_claim(workspace_root.as_path(), claim)
                    {
                        warn!(?abort_error, "failed to abort token-failed apply claim");
                    }
                }
                return Err(error);
            }
        };
        let has_checkout =
            tokio::fs::symlink_metadata(workspace_root.join(".instafy").join(".git"))
                .await
                .map(|metadata| metadata.is_dir() && !metadata.file_type().is_symlink())
                .unwrap_or(false);
        let mut checkout_config = (*config).clone();
        checkout_config.workspace_root = workspace_root.as_ref().clone();
        checkout_config.git_remote_url = Some(remote_url);
        Some((checkout_config, token, has_checkout))
    } else {
        None
    };

    // What each changed path held when the client read it. The apply checks
    // each path again as it changes it; this check, before anything is
    // staged, names them all and tells a hidden link apart.
    let keep_changed = manifest.keep_changed;
    let expected = (!keep_changed).then(|| manifest.expected.clone()).flatten();
    let manifest_deletes = manifest.deletes.clone();
    let auto_commit_after_apply = manifest.auto_commit_after_apply;
    // A person's save (the controller's imports and managed-files bootstrap
    // commit theirs, `autoCommitAfterApply`) never writes or deletes a path
    // the folder holds under another spelling: see `check_destination_names`.
    let person_destinations: Vec<String> = if auto_commit_after_apply {
        Vec::new()
    } else {
        manifest
            .files
            .iter()
            .map(|file| file.path.as_str())
            .chain(manifest.deletes.iter().map(String::as_str))
            .filter_map(normalize_relative_path)
            .collect()
    };
    // The version the client read at: it tells a link the client could
    // never have seen from one that changed since (see
    // `check_expected_blobs`).
    let read_at = (!auto_commit_after_apply)
        .then(|| manifest.base_rev.clone())
        .flatten();
    // Committed by the origin's identity: the caller's text never carries
    // a trailer the origin or the gateway trusts (a restore, a receipt).
    let commit_message = manifest
        .commit_message
        .as_deref()
        .map(recovery_view::without_origin_trailers)
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| "instafy: apply imported files".to_string());

    let blocking_workspace = workspace_root.clone();
    let (apply_result, apply_base_rev) = tokio::task::spawn_blocking(move || {
        // Both guards live inside the blocking task. Dropping/cancelling the
        // request's JoinHandle detaches this closure but cannot release either
        // lock until apply, commit, and receipt completion have all finished.
        let _apply_guard = apply_guard;
        let _workspace_apply_guard = workspace_apply_guard;
        let operation = (|| -> Result<_, OriginError> {
            // Clear artifacts left by an interrupted earlier apply only while
            // the cross-process workspace lock is held and before this apply
            // creates its rollback snapshot. Cleaning from the commit path
            // would delete the live snapshot needed if that commit fails.
            let _ = git::cleanup_origin_staging(blocking_workspace.as_path());
            if let Some((checkout_config, checkout_token, has_checkout)) = checkout {
                if let Err(error) =
                    git::ensure_git_checkout(&checkout_config, checkout_token.as_deref())
                {
                    if has_checkout {
                        warn!(
                            ?error,
                            "git checkout refresh failed; continuing with existing workspace"
                        );
                    } else {
                        return Err(error);
                    }
                }
            }
            check_destination_names(blocking_workspace.as_path(), &person_destinations)?;
            if let Some(expected) = expected.as_ref() {
                check_expected_blobs(
                    blocking_workspace.as_path(),
                    expected,
                    &manifest_deletes,
                    read_at.as_deref(),
                )?;
            }
            let (mut apply_result, mut apply_transaction) = match archive {
                ApplyArchive::InMemory(archive_bytes) => apply_changes_transactional(
                    &config,
                    blocking_workspace.as_path(),
                    manifest,
                    &archive_bytes,
                )?,
                ApplyArchive::TempFile { file, size } => apply_changes_transactional_file(
                    &config,
                    blocking_workspace.as_path(),
                    manifest,
                    file,
                    size,
                )?,
            };
            let mut apply_base_rev = None;
            if auto_commit_after_apply {
                // HEAD before this apply's own commit: the base for rendering this
                // run's change as a tree-to-tree diff later. Both are local git,
                // so neither carries the caller's bearer.
                let base = git::head_rev(blocking_workspace.as_path(), None);
                let baseline_commit = match git::commit_apply_locally(
                    blocking_workspace.as_path(),
                    &apply_result.applied_paths,
                    &apply_result.deleted_paths,
                    &commit_message,
                ) {
                    Ok(commit) => commit,
                    Err(error) => {
                        if let Err(rollback_error) = apply_transaction.rollback() {
                            return Err(OriginError::internal(format!(
                                "local apply commit failed ({error}); workspace rollback also failed ({rollback_error})"
                            )));
                        }
                        return Err(error);
                    }
                };
                if let Some(commit_hash) = baseline_commit {
                    apply_base_rev = base.filter(|base| *base != commit_hash);
                    apply_result.rev = commit_hash;
                }
            }
            Ok((apply_result, apply_base_rev, apply_transaction))
        })();
        let (apply_result, apply_base_rev, apply_transaction) = match operation {
            Ok(result) => result,
            Err(error) => {
                if let Some(claim) = idempotency_claim.as_ref() {
                    if let Err(abort_error) =
                        abort_apply_idempotency_claim(blocking_workspace.as_path(), claim)
                    {
                        warn!(?abort_error, "failed to abort known-failed apply claim");
                    }
                }
                return Err(error);
            }
        };
        if let Some(idempotency_claim) = idempotency_claim {
            let success = ApplyIdempotencySuccess {
                rev: apply_result.rev.clone(),
                base_rev: apply_base_rev.clone(),
                file_count: Some(apply_result.file_count),
                bytes_written: Some(apply_result.bytes_written),
            };
            if let Err(error) = complete_apply_idempotency_claim(
                blocking_workspace.as_path(),
                &idempotency_claim,
                &success,
            ) {
                // Receipt replacement can fail after the atomic rename but
                // before its directory fsync. Treat that as ambiguous: retain
                // the committed workspace and pending/succeeded receipt for
                // status/TTL recovery rather than rolling back a possibly
                // published revision or deleting the claim.
                apply_transaction.finish();
                return Err(error);
            }
        }
        apply_transaction.finish();
        Ok::<_, OriginError>((apply_result, apply_base_rev))
    })
    .await
    .map_err(|error| OriginError::internal(format!("apply task failed: {error}")))??;

    if let Some(url) = state.commit_receipt_url.clone() {
        let lease_id = claims.lease_id.clone();
        tokio::spawn(post_commit_receipt(
            state.http_client.clone(),
            url,
            state.config.clone(),
            project_id,
            origin_id,
            lease_id,
            Some(claims.sub.clone()),
            apply_result.clone(),
        ));
    }

    let mut answer = serde_json::json!({
        "rev": apply_result.rev,
        "baseRev": apply_base_rev,
        "fileCount": apply_result.file_count,
        "bytesWritten": apply_result.bytes_written,
    });
    if keep_changed {
        answer["keptPaths"] = serde_json::json!(apply_result.kept_paths);
    }
    Ok(Json(answer))
}

/// Refuse an apply when any path no longer holds the blob its client read.
/// A deleted directory must list every file it holds, so a file someone else
/// added under it is never removed unseen.
///
/// A symlink, which listings hide, never matches what a client read: 409
/// `head_moved`, unless `read_at` (the `baseRev` the client read at; `None`
/// for an `autoCommitAfterApply` apply, whose bootstrap reads again and
/// leaves the path alone) had this same link there. Then reading again
/// cannot help, and the write is 400 `unsupported_entry`, as on the hosted
/// gateway.
fn check_expected_blobs(
    workspace_root: &Path,
    expected: &std::collections::BTreeMap<String, Option<String>>,
    deletes: &[String],
    read_at: Option<&str>,
) -> Result<(), OriginError> {
    let workspace = WorkspaceDir::open(workspace_root)
        .map_err(|error| OriginError::internal(format!("failed to open workspace: {error}")))?;
    let mut stale = Vec::new();
    let mut unsupported = Vec::new();
    let expected = normalized_expected(expected)?;
    for (path, wanted) in &expected {
        let current = match workspace.entry_kind(path) {
            Ok(WorkspaceEntryKind::Directory) => Some("directory".to_string()),
            // A link or special file never matches a blob a client read.
            _ => workspace_file_blob_oid(&workspace, path, u64::MAX)
                .unwrap_or_else(|_| Some("unreadable".to_string())),
        };
        if current != *wanted {
            if read_at.is_some_and(|base| {
                hidden_link_unchanged_since(workspace_root, &workspace, path, base)
            }) {
                unsupported.push(path.clone());
            } else {
                stale.push(path.clone());
            }
        }
    }
    for delete in deletes {
        let Some(normalized) = normalize_relative_path(delete) else {
            continue;
        };
        if !matches!(
            workspace.entry_kind(&normalized),
            Ok(WorkspaceEntryKind::Directory)
        ) {
            continue;
        }
        for file in files_below(&workspace, &normalized) {
            if !expected.contains_key(&file) {
                stale.push(file);
            }
        }
    }
    // A 409 the client can act on (read again) comes before a refusal.
    if stale.is_empty() {
        if unsupported.is_empty() {
            return Ok(());
        }
        return Err(OriginError::with_report(
            axum::http::StatusCode::BAD_REQUEST,
            "unsupported_entry",
            "a link or a submodule cannot be changed here",
            serde_json::json!({ "paths": unsupported }),
        ));
    }
    Err(changed_since_read(stale))
}

/// Refuse (409 `path_alias`, before anything is written) a write or delete
/// of a path the folder does not hold by its own name but holds under
/// another spelling a disk ignoring case or Unicode form takes for it: an
/// entry of its folded name ([`portable_key`]), or a folder it would lie in
/// taken for a file. On such a disk the write would land in that other
/// entry, which may hold edits that exist in no commit and that the
/// client's checks, made for the path as named, never saw; on any disk the
/// two names could not both be checked out there. The rule is the one the
/// hosted gateway applies to a save over `main`'s tree
/// ([`crate::restore_plan::alias_clashes`]), over the folder's entries.
/// Links and special files, which listings never show, are left to the
/// apply's own checks.
///
/// A path the checkout's `HEAD` tracks under exactly the name asked for is
/// held by that name whatever the disk calls it (a folder pair `Shared/`
/// and `shared/` kept as one folder, a name a native editor left
/// decomposed): git takes that entry for the tracked file, so the client's
/// checks of the path saw it. That holds only while `HEAD` has no other
/// entry the same rule takes for it ([`crate::restore_plan::alias_clashes`]
/// over `HEAD`'s tree); `HEAD` is read only when the disk shows another
/// spelling.
///
/// A path reached only through a folder the disk spells otherwise is
/// judged by `HEAD`'s tree as well: the disk shows a submodule's folder,
/// which may hold a repository of the person's own, as a plain folder, so
/// `Vendor/x.c` beside a submodule entry `vendor` is refused as the
/// gateway refuses it, never written into that repository.
fn check_destination_names(workspace_root: &Path, paths: &[String]) -> Result<(), OriginError> {
    if paths.is_empty() {
        return Ok(());
    }
    let workspace = WorkspaceDir::open(workspace_root)
        .map_err(|error| OriginError::internal(format!("failed to open workspace: {error}")))?;
    let mut listings = std::collections::HashMap::new();
    let (mut aliased, mut respelled) = (Vec::new(), Vec::new());
    for path in paths {
        match name_on_disk(&workspace, &mut listings, path) {
            NameOnDisk::Own => {}
            NameOnDisk::Alias => aliased.push(path.clone()),
            NameOnDisk::Respelled => respelled.push(path.clone()),
        }
    }
    if aliased.is_empty() && respelled.is_empty() {
        return Ok(());
    }
    let tracked = head_entries(workspace_root);
    aliased.retain(|path| !tracked_by_its_own_name(&tracked, path));
    aliased.extend(
        respelled
            .into_iter()
            .filter(|path| tracked_takes_another_entry_for(&tracked, path)),
    );
    if aliased.is_empty() {
        return Ok(());
    }
    aliased.sort();
    aliased.dedup();
    Err(OriginError::conflict_paths(
        "path_alias",
        PATH_ALIAS_MESSAGE,
        aliased,
    ))
}

/// The entries of the checkout's `HEAD`, each path with its kind (`blob`,
/// `tree` or `commit`); none when `HEAD` cannot be read (a folder with no
/// commit yet). Local git only.
fn head_entries(workspace_root: &Path) -> Vec<(String, String)> {
    WorkspaceGit::new(workspace_root, None)
        .bytes(&[
            "ls-tree",
            "-r",
            "-t",
            "-z",
            "--full-tree",
            "--end-of-options",
            "HEAD",
        ])
        .map(|raw| {
            crate::workspace_git::parse_ls_tree(&raw)
                .into_iter()
                .map(|entry| (entry.path, entry.kind))
                .collect()
        })
        .unwrap_or_default()
}

/// Whether `tracked` (`HEAD`'s entries, by [`head_entries`]) holds a file,
/// link or folder at exactly `path`, and no other entry that a disk
/// ignoring case or Unicode form takes for it or for a folder it lies in.
fn tracked_by_its_own_name(tracked: &[(String, String)], path: &str) -> bool {
    let held = tracked
        .iter()
        .any(|(name, kind)| name == path && kind != "commit");
    held && crate::restore_plan::alias_clashes(
        tracked
            .iter()
            .map(|(name, kind)| (name.clone(), kind == "tree")),
        &[path],
    )
    .is_empty()
}

/// Whether `tracked` (`HEAD`'s entries, by [`head_entries`]), with `path`
/// and the folders above it added where it lacks them, holds another entry
/// a disk ignoring case or Unicode form takes for `path` or for a folder it
/// lies in ([`crate::restore_plan::alias_clashes`]), as the gateway judges
/// a new path over `main`'s tree.
fn tracked_takes_another_entry_for(tracked: &[(String, String)], path: &str) -> bool {
    let mut entries: Vec<(String, bool)> = tracked
        .iter()
        .map(|(name, kind)| (name.clone(), kind == "tree"))
        .collect();
    let held = |name: &str| tracked.iter().any(|(other, _)| other == name);
    for (index, _) in path.match_indices('/') {
        if !held(&path[..index]) {
            entries.push((path[..index].to_string(), true));
        }
    }
    if !held(path) {
        entries.push((path.to_string(), false));
    }
    !crate::restore_plan::alias_clashes(entries, &[path]).is_empty()
}

/// What the folder holds at a path, as [`name_on_disk`] reads it.
#[derive(Debug, PartialEq, Eq)]
enum NameOnDisk {
    /// The path by its own name, or nothing a disk ignoring case or
    /// Unicode form takes for it.
    Own,
    /// The path only under another spelling (see
    /// [`check_destination_names`]).
    Alias,
    /// Nothing at the path, but a folder it lies in only under another
    /// spelling.
    Respelled,
}

/// What the folder holds at `path` (normalized), by its names on the disk
/// (see [`check_destination_names`]). Each folder is listed once
/// (`listings`, by its path in the folder); a folder that cannot be listed
/// holds nothing.
fn name_on_disk(
    workspace: &WorkspaceDir,
    listings: &mut std::collections::HashMap<String, Vec<(String, bool)>>,
    path: &str,
) -> NameOnDisk {
    let components: Vec<&str> = path.split('/').collect();
    // The folders the path so far names under its folded name, and whether
    // by its own spelling all the way.
    let mut folders: Vec<(String, bool)> = vec![(String::new(), true)];
    let (mut exact, mut alias, mut respelled) = (false, false, false);
    for (index, component) in components.iter().enumerate() {
        let last = index + 1 == components.len();
        let key = portable_key(component);
        let mut next = Vec::new();
        for (folder, spelled) in &folders {
            let entries = listings.entry(folder.clone()).or_insert_with(|| {
                workspace
                    .list((!folder.is_empty()).then_some(folder.as_str()))
                    .map(|entries| {
                        entries
                            .into_iter()
                            .map(|entry| {
                                (
                                    entry.name.to_string_lossy().to_string(),
                                    entry.kind == WorkspaceEntryKind::Directory,
                                )
                            })
                            .collect()
                    })
                    .unwrap_or_default()
            });
            for (name, is_folder) in entries.iter() {
                if portable_key(name) != key {
                    continue;
                }
                let same = *spelled && name == component;
                if last {
                    exact |= same;
                    alias |= !same;
                } else if *is_folder {
                    let below = if folder.is_empty() {
                        name.clone()
                    } else {
                        format!("{folder}/{name}")
                    };
                    respelled |= !same;
                    next.push((below, same));
                } else if !same {
                    // A folder the path lies in, taken for a file.
                    alias = true;
                }
            }
        }
        if next.is_empty() {
            break;
        }
        folders = next;
    }
    if exact {
        NameOnDisk::Own
    } else if alias {
        NameOnDisk::Alias
    } else if respelled {
        NameOnDisk::Respelled
    } else {
        NameOnDisk::Own
    }
}

/// Whether the work tree holds a symlink at `relative` (below real folders
/// only) that is exactly the link the commit `base` of the checkout had
/// there: the same mode and the same target.
fn hidden_link_unchanged_since(
    workspace_root: &Path,
    workspace: &WorkspaceDir,
    relative: &str,
    base: &str,
) -> bool {
    let Ok(base) = recovery_view::parse_rev(base) else {
        return false;
    };
    let parent_is_folder = match relative.rsplit_once('/') {
        Some((parent, _)) => matches!(
            workspace.entry_kind(parent),
            Ok(WorkspaceEntryKind::Directory)
        ),
        None => true,
    };
    if !parent_is_folder {
        return false;
    }
    let path = workspace_root.join(relative);
    let is_link = std::fs::symlink_metadata(&path).is_ok_and(|meta| meta.file_type().is_symlink());
    if !is_link {
        return false;
    }
    let Ok(target) = std::fs::read_link(&path) else {
        return false;
    };
    #[cfg(unix)]
    let target_bytes = {
        use std::os::unix::ffi::OsStrExt as _;
        target.as_os_str().as_bytes().to_vec()
    };
    #[cfg(not(unix))]
    let target_bytes = target.to_string_lossy().replace('\\', "/").into_bytes();
    let link_oid = blob_oid(&target_bytes);
    // The base's entry is found with the path on stdin: the path is the
    // request's own text and never an argument of git.
    let Ok(mut found) =
        WorkspaceGit::new(workspace_root, None).entries_by_path(&base, &[relative.to_string()])
    else {
        return false;
    };
    found
        .remove(relative)
        .is_some_and(|entry| entry.mode == "120000" && entry.oid == link_oid)
}

/// Regular files below a workspace directory (no links followed).
fn files_below(workspace: &WorkspaceDir, directory: &str) -> Vec<String> {
    let mut files = Vec::new();
    let mut pending = vec![directory.to_string()];
    while let Some(current) = pending.pop() {
        let Ok(entries) = workspace.list(Some(&current)) else {
            continue;
        };
        for entry in entries {
            let path = format!("{current}/{}", entry.name.to_string_lossy());
            if is_reserved_path(&path) {
                continue;
            }
            match entry.kind {
                WorkspaceEntryKind::Directory => pending.push(path),
                WorkspaceEntryKind::File => files.push(path),
            }
        }
    }
    files
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GitSyncRequest {
    message: Option<String>,
    paths: Option<Vec<String>>,
    expected_rev: Option<String>,
    /// `"refresh"`: publish nothing new; push parked work, publish commits
    /// already on the local branch and move the checkout to `main`.
    mode: Option<String>,
    /// The caller's own id for this save, to ask for its answer again
    /// (`/git/sync/status`) if it stops waiting first.
    save_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GitSyncStatusRequest {
    /// The id the save named (`GitSyncRequest::save_id`).
    save_id: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GitFlushRequest {
    /// A turn was running (or was cancelled by this stop): its local commits
    /// go to a recovery ref instead of `main`.
    #[serde(default)]
    turn_active: bool,
    /// End the stop with the working folder's own save and answer
    /// `workingState` (see [`crate::working_state`]). Without it the flush
    /// is what it always was.
    #[serde(default)]
    working_state: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspacePersistRequest {
    reason: PersistReason,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GitRevertRequest {
    paths: Vec<String>,
    /// Keep what the revert undoes: the paths' work-tree copies that differ
    /// from `HEAD` go to an `undone` recovery ref first, which the next
    /// publish, refresh or stop pushes, so History lists it under Unsaved
    /// work to restore. Studio sends it when Undo puts back a change no
    /// save took (a turn's edits a Stop left unsaved). A path a save never
    /// keeps (a secret file, build output) is refused (422 `excluded_path`),
    /// never put back unkept.
    #[serde(default)]
    keep: bool,
    /// Put back only work these paths still hold as a stopped turn left it:
    /// each path's blob id, or null for nothing there, as the turn's report
    /// recorded it. It names every path of `paths`. A path changed since
    /// refuses the revert (409 `head_moved`); one that reads as `HEAD` has
    /// it is left alone.
    #[serde(default)]
    expected: Option<std::collections::BTreeMap<String, Option<String>>>,
    /// Undo of a saved change: the new saved version that undid it on
    /// canonical `main`. This checkout then follows `main` as a refresh
    /// with read access does: it moves only when it holds nothing
    /// unpublished and no local edit is in the way, so it never takes back
    /// anyone's work, and pushes nothing. `paths` are the change's files;
    /// the answer says which of them the move put back or removed, and
    /// `moved` whether it moved. Studio sends it after the saved revert,
    /// so the page this machine serves loses the change at once instead of
    /// at the next turn. Not with `keep` or `expected`.
    #[serde(default)]
    saved: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GitRevertCommitRequest {
    commit: String,
    /// The parent to revert against; required for merge and root commits.
    base: Option<String>,
}

/// Check the controller for an active workspace lease held by someone other
/// than this caller. Returns a human-readable reason when the sync should be
/// rejected. Fails open (None) when the controller is unreachable or no
/// credentials are available — the git service's fast-forward-only rule
/// remains the hard backstop.
async fn active_lease_blocks_sync(
    state: &AppState,
    project_id: uuid::Uuid,
    claims_lease_id: Option<&str>,
    fallback_token: Option<&str>,
) -> Option<String> {
    // Live, not the spawn-time snapshot (issue #144).
    let token = state
        .config
        .current_controller_token()
        .map(|token| token.trim().to_string())
        .filter(|token| !token.is_empty())
        .or_else(|| {
            fallback_token
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string)
        })?;

    let mut url = state.config.controller_base_url.clone();
    url.path_segments_mut()
        .ok()?
        .extend(["projects", &project_id.to_string(), "lease"]);

    let response = state
        .http_client
        .get(url)
        .bearer_auth(token)
        .send()
        .await
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    let payload = response.json::<serde_json::Value>().await.ok()?;
    let lease = payload.get("lease")?;
    if lease.is_null() {
        return None;
    }
    let lease_id = lease.get("leaseId").and_then(|value| value.as_str())?;
    if let Some(claimed) = claims_lease_id
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        if claimed.eq_ignore_ascii_case(lease_id) {
            return None;
        }
    }
    let expires_at = lease
        .get("expiresAt")
        .and_then(|value| value.as_str())
        .unwrap_or("soon");
    Some(format!(
        "workspace is locked by another active session (lease {lease_id}, expires {expires_at}); retry shortly or save from that session"
    ))
}

/// Forward-revert a commit that already landed on canonical `main` and push
/// the revert. Never rewrites history; mirrors /git/sync semantics (409 on
/// conflict, commit receipt on success).
async fn handle_git_revert_commit(
    State(state): State<AppState>,
    Extension(claims): Extension<OriginClaims>,
    Extension(access_token): Extension<OriginAccessToken>,
    Json(payload): Json<GitRevertCommitRequest>,
) -> Result<Json<serde_json::Value>, OriginError> {
    let project_id = project_id_for_request(&state, &claims)?;
    let origin_id = state.config.origin_id;
    let apply_lock = project_apply_lock(&state, project_id).await;
    let apply_guard = apply_lock.lock_owned().await;

    let config = state.config.clone();
    let workspace_root = checkout_root(&state);
    let lock_workspace = workspace_root.clone();
    let workspace_apply_guard =
        tokio::task::spawn_blocking(move || try_acquire_workspace_apply_lock(&lock_workspace))
            .await
            .map_err(|error| {
                OriginError::internal(format!("workspace lock task failed: {error}"))
            })??
            .ok_or_else(|| OriginError::conflict("workspace is already mutating"))?;

    let remote_url = config
        .git_remote_url_for_project(project_id)
        .ok_or_else(|| OriginError::bad_request("git remote is not configured for this project"))?;

    if let Some(reason) = active_lease_blocks_sync(
        &state,
        project_id,
        claims.lease_id.as_deref(),
        (!access_token.token.trim().is_empty()).then_some(access_token.token.as_str()),
    )
    .await
    {
        return Err(OriginError::conflict(reason));
    }

    let token = mint_git_write_token(&state, project_id, &access_token).await?;

    let mut config_clone = (*config).clone();
    config_clone.workspace_root = workspace_root.clone();
    config_clone.git_remote_url = Some(remote_url);

    let canonical_root = Arc::new(workspace_root);
    let target_commit = payload.commit.clone();
    let base = payload.base.clone();
    // A person's revert carries the per-space pseudonym from their token;
    // jobs and tokens without one commit as the origin. User ids never
    // enter history.
    let author = claims.user_author();
    let report = tokio::task::spawn_blocking(move || {
        let _apply_guard = apply_guard;
        let _workspace_apply_guard = workspace_apply_guard;
        ensure_checkout_for_publish(&config_clone, token.as_deref())?;
        publish::revert_commit(
            &PublishContext {
                config: &config_clone,
                workspace_root: canonical_root.as_path(),
                token: token.as_deref(),
                can_write: token.is_some() || config_clone.skip_auth,
            },
            &target_commit,
            base.as_deref(),
            author,
        )
    })
    .await
    .map_err(|error| OriginError::internal(format!("git revert task failed: {error}")))??;
    publish_response(&state, &claims, project_id, origin_id, report, false)
}

/// A revert's `expected`, by the same normalized paths as its `paths`: it
/// names each of them, and only them, with a blob id or null.
fn revert_expectations(
    paths: &[String],
    expected: std::collections::BTreeMap<String, Option<String>>,
) -> Result<std::collections::BTreeMap<String, Option<String>>, OriginError> {
    let mut normalized = std::collections::BTreeMap::new();
    for (path, oid) in expected {
        let path = normalize_relative_path(&path)
            .ok_or_else(|| OriginError::bad_request("invalid path in expected"))?;
        let oid = match oid.map(|oid| oid.trim().to_ascii_lowercase()) {
            Some(oid) if git::is_safe_git_rev(&oid) => Some(oid),
            Some(_) => {
                return Err(OriginError::bad_request(
                    "expected blob ids must be hexadecimal",
                ))
            }
            None => None,
        };
        normalized.insert(path, oid);
    }
    let named: std::collections::BTreeSet<&String> = paths.iter().collect();
    if normalized.len() != named.len() || !normalized.keys().all(|path| named.contains(path)) {
        return Err(OriginError::bad_request(
            "expected names each path of the revert, and only those",
        ));
    }
    Ok(normalized)
}

async fn handle_git_revert(
    State(state): State<AppState>,
    Extension(claims): Extension<OriginClaims>,
    Extension(access_token): Extension<OriginAccessToken>,
    Json(payload): Json<GitRevertRequest>,
) -> Result<Json<serde_json::Value>, OriginError> {
    let project_id = project_id_for_request(&state, &claims)?;
    let workspace_root = checkout_root(&state);

    let config = state.config.clone();
    let remote_url = config
        .git_remote_url_for_project(project_id)
        .ok_or_else(|| OriginError::bad_request("git remote is not configured for this project"))?;

    let mut paths = Vec::new();
    for path in payload.paths {
        let normalized_path = normalize_relative_path(&path)
            .ok_or_else(|| OriginError::bad_request("invalid git revert path"))?;
        if normalized_path == ".instafy"
            || normalized_path.starts_with(".instafy/")
            || is_reserved_path(&normalized_path)
        {
            return Err(OriginError::not_found("path not found"));
        }
        paths.push(normalized_path);
    }
    if let Some(saved) = payload.saved {
        if payload.keep || payload.expected.is_some() {
            return Err(OriginError::bad_request(
                "saved cannot be combined with keep or expected",
            ));
        }
        let saved = saved.trim().to_ascii_lowercase();
        if !git::is_safe_git_rev(&saved) {
            return Err(OriginError::bad_request("saved must be a version id"));
        }
        return follow_saved_revert(
            &state,
            project_id,
            workspace_root,
            remote_url,
            &access_token,
            paths,
            saved,
        )
        .await;
    }
    let expected = payload
        .expected
        .map(|expected| revert_expectations(&paths, expected))
        .transpose()?;
    if payload.keep {
        // What a save never keeps is never put back here either: it would
        // be gone for good.
        let refused: Vec<String> = paths
            .iter()
            .filter(|path| {
                crate::publish_policy::is_unpublishable(path)
                    || crate::publish_policy::is_unsafe_path(path)
            })
            .cloned()
            .collect();
        if !refused.is_empty() {
            return Err(OriginError::with_report(
                axum::http::StatusCode::UNPROCESSABLE_ENTITY,
                "excluded_path",
                "these files are never saved, so Undo cannot keep what it would take back",
                serde_json::json!({ "paths": refused }),
            ));
        }
    }

    let apply_lock = project_apply_lock(&state, project_id).await;
    let apply_guard = apply_lock.lock_owned().await;
    let lock_workspace = workspace_root.clone();
    let workspace_apply_guard =
        tokio::task::spawn_blocking(move || try_acquire_workspace_apply_lock(&lock_workspace))
            .await
            .map_err(|error| {
                OriginError::internal(format!("workspace lock task failed: {error}"))
            })??
            .ok_or_else(|| OriginError::conflict("workspace is already mutating"))?;

    let token = git_tokens::mint_git_access_token(
        &state.http_client,
        config.as_ref(),
        project_id,
        &["git.read"],
        (!access_token.token.trim().is_empty()).then_some(access_token.token.as_str()),
    )
    .await?
    .map(|minted| minted.token);
    let mut config_clone = (*config).clone();
    config_clone.workspace_root = workspace_root.clone();
    config_clone.git_remote_url = Some(remote_url);

    let canonical_root = Arc::new(workspace_root);
    let revert_root = canonical_root.clone();
    let revert_paths = paths.clone();
    let keep = payload.keep;
    let revert_result = tokio::task::spawn_blocking(move || {
        let _apply_guard = apply_guard;
        let _workspace_apply_guard = workspace_apply_guard;
        git::ensure_git_checkout(&config_clone, token.as_deref())?;
        // Checked here, under the locks, right before anything moves.
        let revert_paths = match expected.as_ref() {
            Some(expected) => git::paths_still_as_expected(revert_root.as_path(), expected)?,
            None => revert_paths,
        };
        if revert_paths.is_empty() {
            let nothing = git::GitRevertSummary {
                reverted: Vec::new(),
                removed: Vec::new(),
            };
            return Ok::<_, OriginError>((nothing, None));
        }
        let kept = if keep {
            git::keep_worktree_copies(&config_clone, revert_root.as_path(), &revert_paths)?
        } else {
            None
        };
        let summary = git::revert_paths(revert_root.as_path(), &revert_paths)?;
        Ok::<_, OriginError>((summary, kept))
    })
    .await
    .map_err(|error| OriginError::internal(format!("git revert task failed: {error}")))?;

    let (summary, kept) = revert_result?;
    if let Some(hook) = state.files_reverted.as_ref() {
        let mut changed = summary.reverted.clone();
        changed.extend(summary.removed.iter().cloned());
        if !changed.is_empty() {
            hook(FilesReverted {
                project_id,
                workspace_root: canonical_root.as_ref().clone(),
                paths: changed,
            });
        }
    }
    Ok(Json(serde_json::json!({
        "ok": true,
        "reverted": summary.reverted,
        "removed": summary.removed,
        "kept": kept.map(|report| serde_json::json!({
            "ref": report.reference,
            "rev": report.rev,
            "paths": report.paths,
        })),
    })))
}

/// Undo of a saved change, on this checkout (`saved` in `/git/revert`): the
/// new saved version undid the change on canonical `main`, and the checkout
/// follows `main` as a refresh with read access does (`publish::refresh`
/// without write access). It moves only when it holds nothing unpublished,
/// and `reset --keep` keeps every local edit, refusing the move when one is
/// in the way, so it never takes back anyone's work; nothing is pushed. The
/// files the move changed go to the process hosting the origin, as a path
/// revert's do, so the previews of their sites are pictured again.
async fn follow_saved_revert(
    state: &AppState,
    project_id: Uuid,
    workspace_root: PathBuf,
    remote_url: String,
    access_token: &OriginAccessToken,
    paths: Vec<String>,
    saved: String,
) -> Result<Json<serde_json::Value>, OriginError> {
    if state.stopping.is_up() {
        // A stop has kept this checkout's work: it follows `main` when it
        // starts again, with the refresh before its next turn.
        return Err(OriginError::with_report(
            axum::http::StatusCode::SERVICE_UNAVAILABLE,
            WORKSPACE_STOPPING_CODE,
            "the workspace is stopping; it follows the saved version when it restarts",
            serde_json::json!({ "retryable": true }),
        ));
    }
    let apply_lock = project_apply_lock(state, project_id).await;
    let apply_guard = apply_lock.lock_owned().await;
    let lock_workspace = workspace_root.clone();
    let workspace_apply_guard =
        tokio::task::spawn_blocking(move || try_acquire_workspace_apply_lock(&lock_workspace))
            .await
            .map_err(|error| {
                OriginError::internal(format!("workspace lock task failed: {error}"))
            })??
            .ok_or_else(|| OriginError::conflict("workspace is already mutating"))?;
    let token = git_tokens::mint_git_access_token(
        &state.http_client,
        state.config.as_ref(),
        project_id,
        &["git.read"],
        (!access_token.token.trim().is_empty()).then_some(access_token.token.as_str()),
    )
    .await?
    .map(|minted| minted.token);
    let mut config = (*state.config).clone();
    config.workspace_root = workspace_root.clone();
    config.git_remote_url = Some(remote_url);

    let root = workspace_root.clone();
    let followed = tokio::task::spawn_blocking(move || {
        let _apply_guard = apply_guard;
        let _workspace_apply_guard = workspace_apply_guard;
        let internal = |error: anyhow::Error| OriginError::internal(format!("{error:#}"));
        let git = WorkspaceGit::new(&root, None);
        // Before the checkout is made sure of, which already follows `main`
        // when no tracked file is changed.
        let before = git.commit_id("HEAD").ok().flatten();
        ensure_checkout_for_publish(&config, token.as_deref())?;
        publish::refresh(&PublishContext {
            config: &config,
            workspace_root: root.as_path(),
            token: token.as_deref(),
            can_write: false,
        })?;
        let after = git.commit_id("HEAD").map_err(internal)?;
        let holds_saved = match after.as_deref() {
            Some(head) => git
                .run(&["merge-base", "--is-ancestor", &saved, head])
                .map_err(internal)?
                .status
                .success(),
            None => false,
        };
        let changed = match (before.as_deref(), after.as_deref()) {
            (Some(before), Some(after)) if before != after => {
                crate::tree_merge::changed_paths(&git, before, after).map_err(internal)?
            }
            _ => Vec::new(),
        };
        let undone: Vec<String> = paths
            .into_iter()
            .filter(|path| changed.contains(path))
            .collect();
        let present = match after.as_deref() {
            Some(head) => git.tree_entries(head, &undone).map_err(internal)?,
            None => Default::default(),
        };
        let (reverted, removed): (Vec<String>, Vec<String>) = undone
            .into_iter()
            .partition(|path| present.contains_key(path));
        Ok::<_, OriginError>((holds_saved, changed, reverted, removed))
    })
    .await
    .map_err(|error| OriginError::internal(format!("git revert task failed: {error}")))?;

    let (moved, changed, reverted, removed) = followed?;
    if let Some(hook) = state.files_reverted.as_ref() {
        if !changed.is_empty() {
            hook(FilesReverted {
                project_id,
                workspace_root,
                paths: changed,
            });
        }
    }
    Ok(Json(serde_json::json!({
        "ok": true,
        "moved": moved,
        "reverted": reverted,
        "removed": removed,
    })))
}

/// The code of a save refused because a stop has already kept the
/// workspace's work: clients say the workspace is stopping, never that it
/// has conflicts.
pub const WORKSPACE_STOPPING_CODE: &str = "workspace_stopping";

async fn handle_git_sync(
    State(state): State<AppState>,
    Extension(claims): Extension<OriginClaims>,
    Extension(access_token): Extension<OriginAccessToken>,
    Json(payload): Json<GitSyncRequest>,
) -> Result<Json<serde_json::Value>, OriginError> {
    let project_id = project_id_for_request(&state, &claims)?;
    let origin_id = state.config.origin_id;
    // Kept from the moment the save comes in: one that waits for the
    // workspace still runs, and one dropped or refused before its publish
    // has no answer.
    let save_slot = match (payload.save_id.as_deref(), claims_lease_id(&claims)) {
        (Some(save_id), Some(lease_id)) => Some(
            state
                .sync_answers
                .start(lease_id, checked_save_id(save_id)?),
        ),
        _ => None,
    };
    let apply_lock = project_apply_lock(&state, project_id).await;
    let apply_guard = apply_lock.lock_owned().await;

    let config = state.config.clone();
    let workspace_root = checkout_root(&state);
    let lock_workspace = workspace_root.clone();
    let workspace_apply_guard = tokio::task::spawn_blocking(move || {
        acquire_workspace_apply_lock_within(&lock_workspace, FOREGROUND_WORKSPACE_WAIT)
    })
    .await
    .map_err(|error| OriginError::internal(format!("workspace lock task failed: {error}")))??
    .ok_or_else(|| OriginError::conflict("workspace is already mutating"))?;

    let remote_url = config
        .git_remote_url_for_project(project_id)
        .ok_or_else(|| OriginError::bad_request("git remote is not configured for this project"))?;

    if let Some(reason) = active_lease_blocks_sync(
        &state,
        project_id,
        claims.lease_id.as_deref(),
        (!access_token.token.trim().is_empty()).then_some(access_token.token.as_str()),
    )
    .await
    {
        return Err(OriginError::conflict(reason));
    }

    let token = mint_git_write_token(&state, project_id, &access_token).await?;

    let GitSyncRequest {
        message: message_override,
        paths,
        expected_rev,
        mode,
        save_id: _,
    } = payload;
    // Saves are committed by the origin's identity: the caller's text never
    // carries a trailer the origin or the gateway trusts (see
    // `recovery_view::without_origin_trailers`).
    let message_override = message_override
        .as_deref()
        .map(recovery_view::without_origin_trailers);

    let refresh = match mode
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        None => false,
        Some(value) if value.eq_ignore_ascii_case("refresh") => true,
        Some(other) => {
            return Err(OriginError::bad_request(format!(
                "unknown git sync mode {other:?}"
            )))
        }
    };
    if refresh && (expected_rev.is_some() || paths.is_some()) {
        return Err(OriginError::bad_request(
            "refresh cannot be combined with paths or expectedRev",
        ));
    }
    if expected_rev.is_some() && paths.is_some() {
        return Err(OriginError::bad_request(
            "expectedRev cannot be combined with paths",
        ));
    }

    let selected_paths = if let Some(paths) = paths {
        let mut normalized = Vec::new();
        for path in paths {
            let normalized_path = normalize_relative_path(&path)
                .ok_or_else(|| OriginError::bad_request("invalid git sync path"))?;
            normalized.push(normalized_path);
        }
        Some(normalized)
    } else {
        None
    };
    // A publish without a message gets a plain subject; user ids stay out of
    // permanent history.
    let publish_message = message_override.unwrap_or_default();

    let mut config_clone = (*config).clone();
    config_clone.workspace_root = workspace_root.clone();
    config_clone.git_remote_url = Some(remote_url);

    let canonical_root = Arc::new(workspace_root);

    let Some(expected_rev) = expected_rev else {
        let selection = if refresh {
            Selection::None
        } else {
            match selected_paths {
                Some(paths) => Selection::Paths(paths),
                None => Selection::AllDirty,
            }
        };
        if refresh {
            state.stopping.lift();
        } else if state.stopping.is_up() {
            // Not a merge conflict: nothing needs resolving, the save just
            // waits for the next start (whose refresh lifts this).
            return Err(OriginError::with_report(
                axum::http::StatusCode::SERVICE_UNAVAILABLE,
                WORKSPACE_STOPPING_CODE,
                "the workspace is stopping and its work is kept on recovery refs; save again after it restarts",
                serde_json::json!({ "retryable": true }),
            ));
        }
        // A person's save is authored by the per-space pseudonym the
        // controller put in their token; a job's save, or one with a token
        // that has no pseudonym, by the origin's own identity. User ids
        // never enter permanent history.
        let author: Option<GitIdentity> = claims.user_author();
        let report = tokio::task::spawn_blocking(move || {
            let _apply_guard = apply_guard;
            let _workspace_apply_guard = workspace_apply_guard;
            ensure_checkout_for_publish(&config_clone, token.as_deref())?;
            let ctx = PublishContext {
                config: &config_clone,
                workspace_root: canonical_root.as_path(),
                token: token.as_deref(),
                can_write: token.is_some() || config_clone.skip_auth,
            };
            let report = if refresh {
                publish::refresh(&ctx)
            } else {
                publish::publish(
                    &ctx,
                    PublishRequest {
                        selection,
                        message: publish_message,
                        author,
                        budget: publish::DEFAULT_PUBLISH_BUDGET,
                    },
                )
            };
            // The save's answer, whether or not its caller still waits: a
            // publish, once begun, runs to its end.
            if let (Ok(report), Some(slot)) = (&report, save_slot) {
                slot.answer(report, refresh);
            }
            report
        })
        .await
        .map_err(|error| OriginError::internal(format!("git sync task failed: {error}")))??;
        return publish_response(&state, &claims, project_id, origin_id, report, refresh);
    };

    // `expectedRev`: push exactly the commit an earlier apply made here
    // (imports), never anything else in the checkout.
    let (base_rev, commit_hash) = tokio::task::spawn_blocking(move || {
        let _apply_guard = apply_guard;
        let _workspace_apply_guard = workspace_apply_guard;
        let base = git::head_rev(canonical_root.as_path(), token.as_deref());
        let commit = git::push_existing_head(
            &config_clone,
            canonical_root.as_path(),
            &expected_rev,
            token.as_deref(),
        )?;
        Ok::<_, OriginError>((base, commit))
    })
    .await
    .map_err(|error| OriginError::internal(format!("git sync task failed: {error}")))??;
    let base_rev = base_rev.filter(|base| *base != commit_hash);

    let summary = ApplySummary {
        rev: commit_hash.clone(),
        bytes_written: 0,
        file_count: 0,
        lease_id: claims.lease_id.clone(),
        applied_paths: Vec::new(),
        deleted_paths: Vec::new(),
        kept_paths: Vec::new(),
    };

    if let Some(url) = state.commit_receipt_url.clone() {
        tokio::spawn(post_commit_receipt(
            state.http_client.clone(),
            url,
            state.config.clone(),
            project_id,
            origin_id,
            claims.lease_id.clone(),
            Some(claims.sub.clone()),
            summary,
        ));
    }

    Ok(Json(serde_json::json!({
        "rev": commit_hash,
        "baseRev": base_rev,
    })))
}

/// `GET /git/recovery`: unsaved work kept on recovery refs of canonical,
/// newest first (see [`checkout_versions::list_unsaved_work`]),
/// as `{entries: [...]}`. 502 `canonical_unreachable` when canonical cannot
/// be listed: the list is never answered from stale data. Without a
/// canonical repository there is nothing to list: 404 `not_supported`,
/// which clients read as an origin without the route.
async fn handle_git_recovery(
    State(state): State<AppState>,
    Extension(claims): Extension<OriginClaims>,
    Extension(access_token): Extension<OriginAccessToken>,
) -> Result<Json<serde_json::Value>, OriginError> {
    let project_id = project_id_for_request(&state, &claims)?;
    let Some(remote) = state.config.git_remote_url_for_project(project_id) else {
        return Err(OriginError::with_report(
            axum::http::StatusCode::NOT_FOUND,
            "not_supported",
            "unsaved work needs a canonical repository, and this workspace has none",
            serde_json::json!({}),
        ));
    };
    let caller = (!access_token.token.trim().is_empty()).then_some(access_token.token.as_str());
    if !has_git_checkout(&state) {
        ensure_workspace_ready(
            &state,
            project_id,
            &["git.read"],
            caller,
            WorkspaceSyncBehavior::BlockingForced,
        )
        .await?;
    }
    let token = git_tokens::mint_git_access_token(
        &state.http_client,
        state.config.as_ref(),
        project_id,
        &["git.read"],
        caller,
    )
    .await?
    .map(|minted| minted.token);
    let root = checkout_root(&state);
    let service_email = state.config.git_author_email.clone();
    // What the checkout last saw of canonical `main`.
    let canonical_main = format!(
        "refs/remotes/{}/{}",
        state.config.git_remote_name, state.config.git_branch
    );
    let apply_lock = project_apply_lock(&state, project_id).await;
    let apply_guard = apply_lock.lock_owned().await;
    let items = tokio::task::spawn_blocking(move || {
        let _apply_guard = apply_guard;
        let _workspace_guard = try_acquire_workspace_apply_lock(&root)?
            .ok_or_else(|| OriginError::conflict("workspace is already mutating"))?;
        let git = WorkspaceGit::new(&root, token.as_deref());
        Ok::<_, OriginError>(checkout_versions::list_unsaved_work(
            &git,
            &remote,
            &canonical_main,
            &service_email,
        )?)
    })
    .await
    .map_err(|error| OriginError::internal(format!("recovery list task failed: {error}")))??;
    Ok(Json(serde_json::json!({ "entries": items })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecoveryRestoreRequest {
    #[serde(rename = "ref")]
    reference: String,
    /// The tip the person saw.
    rev: Option<String>,
    /// Paths that keep the saved version.
    #[serde(default)]
    keep: Vec<String>,
}

/// `POST /git/recovery/restore {ref, rev?, baseRev?, keep?}`: restore
/// unsaved work onto the checkout and publish it (see
/// [`publish::restore`]). A checkout restores onto its own branch and
/// merges on publish, so `baseRev` (the newest saved version the client
/// knew, which the hosted gateway compares against) is not needed here.
/// The answer is the publish report plus `committed`, `notRestored` and
/// `refDeleted`; a restore that could not reach `main` answers like
/// `/git/sync` (`not_saved`, the ref kept).
async fn handle_git_recovery_restore(
    State(state): State<AppState>,
    Extension(claims): Extension<OriginClaims>,
    Extension(access_token): Extension<OriginAccessToken>,
    Json(payload): Json<RecoveryRestoreRequest>,
) -> Result<Json<serde_json::Value>, OriginError> {
    // Refused before any lock is taken (and again by the restore itself).
    if payload.keep.len() > publish::MAX_RESTORE_KEEP_PATHS {
        return Err(OriginError::bad_request(format!(
            "a restore keeps at most {} paths",
            publish::MAX_RESTORE_KEEP_PATHS
        )));
    }
    let project_id = project_id_for_request(&state, &claims)?;
    let origin_id = state.config.origin_id;
    let apply_lock = project_apply_lock(&state, project_id).await;
    let apply_guard = apply_lock.lock_owned().await;
    let config = state.config.clone();
    let workspace_root = checkout_root(&state);
    let lock_workspace = workspace_root.clone();
    let workspace_apply_guard =
        tokio::task::spawn_blocking(move || try_acquire_workspace_apply_lock(&lock_workspace))
            .await
            .map_err(|error| {
                OriginError::internal(format!("workspace lock task failed: {error}"))
            })??
            .ok_or_else(|| OriginError::conflict("workspace is already mutating"))?;
    let remote_url = config
        .git_remote_url_for_project(project_id)
        .ok_or_else(|| OriginError::bad_request("git remote is not configured for this project"))?;
    if let Some(reason) = active_lease_blocks_sync(
        &state,
        project_id,
        claims.lease_id.as_deref(),
        (!access_token.token.trim().is_empty()).then_some(access_token.token.as_str()),
    )
    .await
    {
        return Err(OriginError::conflict(reason));
    }
    if state.stopping.is_up() {
        return Err(OriginError::with_report(
            axum::http::StatusCode::SERVICE_UNAVAILABLE,
            WORKSPACE_STOPPING_CODE,
            "the workspace is stopping and its work is kept on recovery refs; restore again after it restarts",
            serde_json::json!({ "retryable": true }),
        ));
    }
    let token = mint_git_write_token(&state, project_id, &access_token).await?;
    let mut config_clone = (*config).clone();
    config_clone.workspace_root = workspace_root.clone();
    config_clone.git_remote_url = Some(remote_url);
    let request = publish::RestoreRequest {
        reference: payload.reference,
        rev: payload.rev,
        keep: payload.keep,
        // A person's restore is theirs; jobs and tokens without a
        // pseudonym restore as the origin.
        author: claims.user_author(),
    };
    let report = tokio::task::spawn_blocking(move || {
        let _apply_guard = apply_guard;
        let _workspace_apply_guard = workspace_apply_guard;
        ensure_checkout_for_publish(&config_clone, token.as_deref())?;
        publish::restore(
            &PublishContext {
                config: &config_clone,
                workspace_root: workspace_root.as_path(),
                token: token.as_deref(),
                can_write: token.is_some() || config_clone.skip_auth,
            },
            request,
        )
    })
    .await
    .map_err(|error| OriginError::internal(format!("git restore task failed: {error}")))??;
    let extra = serde_json::json!({
        "committed": report.committed,
        "notRestored": report.not_restored,
        "refDeleted": report.ref_deleted,
    });
    let merge = |body: &mut serde_json::Value| {
        if let (Some(body), Some(extra)) = (body.as_object_mut(), extra.as_object()) {
            for (key, value) in extra {
                body.insert(key.clone(), value.clone());
            }
        }
    };
    match publish_response(
        &state,
        &claims,
        project_id,
        origin_id,
        report.publish,
        false,
    ) {
        Ok(Json(mut body)) => {
            merge(&mut body);
            Ok(Json(body))
        }
        Err(OriginError::WithReport {
            status,
            code,
            message,
            mut report,
        }) => {
            merge(&mut report);
            Err(OriginError::WithReport {
                status,
                code,
                message,
                report,
            })
        }
        Err(other) => Err(other),
    }
}

#[derive(Debug, Deserialize)]
struct RecoveryDismissRequest {
    #[serde(rename = "ref")]
    reference: String,
    /// The tip the person saw: only that is removed.
    rev: Option<String>,
}

/// `POST /git/recovery/dismiss {ref, rev}`: remove unsaved work for
/// everyone (see [`recovery_view::dismiss`]), with git.write minted from
/// the caller's fs.write token.
async fn handle_git_recovery_dismiss(
    State(state): State<AppState>,
    Extension(claims): Extension<OriginClaims>,
    Extension(access_token): Extension<OriginAccessToken>,
    Json(payload): Json<RecoveryDismissRequest>,
) -> Result<Json<recovery_view::Dismissed>, OriginError> {
    let project_id = project_id_for_request(&state, &claims)?;
    let rev = payload
        .rev
        .filter(|rev| !rev.trim().is_empty())
        .ok_or(recovery_view::ViewError::InvalidRev)?;
    let remote = state
        .config
        .git_remote_url_for_project(project_id)
        .ok_or_else(|| OriginError::bad_request("git remote is not configured for this project"))?;
    let token = mint_git_write_token(&state, project_id, &access_token).await?;
    let root = checkout_root(&state);
    let apply_lock = project_apply_lock(&state, project_id).await;
    let apply_guard = apply_lock.lock_owned().await;
    tokio::task::spawn_blocking(move || {
        let _apply_guard = apply_guard;
        let _workspace_guard = try_acquire_workspace_apply_lock(&root)?
            .ok_or_else(|| OriginError::conflict("workspace is already mutating"))?;
        let git = WorkspaceGit::new(&root, token.as_deref());
        let reference = recovery_view::RecoveryRef::validate(&git, payload.reference.trim())?;
        recovery_view::dismiss(&git, &remote, &reference, rev.trim()).map(Json)
    })
    .await
    .map_err(|error| OriginError::internal(format!("recovery dismiss task failed: {error}")))?
}

/// Exchange the caller's `fs.write` token for a short-lived `git.write`
/// token. With `ORIGIN_SKIP_AUTH` (local development without a controller)
/// there is nothing to exchange, and git runs without a credential.
async fn mint_git_write_token(
    state: &AppState,
    project_id: Uuid,
    access_token: &OriginAccessToken,
) -> Result<Option<String>, OriginError> {
    if state.config.skip_auth && access_token.token.trim().is_empty() {
        return Ok(None);
    }
    Ok(git_tokens::mint_git_access_token(
        &state.http_client,
        state.config.as_ref(),
        project_id,
        &["git.read", "git.write"],
        (!access_token.token.trim().is_empty()).then_some(access_token.token.as_str()),
    )
    .await?
    .map(|minted| minted.token))
}

/// Bring a single-tenant checkout up to date before a publish. The publish
/// fetches on its own and keeps the work on a local recovery ref when the
/// remote cannot be reached, so a failure here only matters when there is
/// no checkout to publish from yet.
fn ensure_checkout_for_publish(
    config: &ServerConfig,
    token: Option<&str>,
) -> Result<(), OriginError> {
    match git::ensure_git_checkout(config, token) {
        Ok(()) => Ok(()),
        Err(error) => {
            let has_checkout =
                std::fs::symlink_metadata(config.workspace_root.join(".instafy").join(".git"))
                    .map(|metadata| metadata.is_dir() && !metadata.file_type().is_symlink())
                    .unwrap_or(false);
            if has_checkout {
                warn!(
                    ?error,
                    "git checkout refresh failed; publishing from the existing checkout"
                );
                Ok(())
            } else {
                Err(error)
            }
        }
    }
}

/// Turn a publish report into the HTTP response ([`publish_answer`]), and
/// tell the controller of a `main` it moved.
fn publish_response(
    state: &AppState,
    claims: &OriginClaims,
    project_id: Uuid,
    origin_id: Uuid,
    report: PublishReport,
    refresh: bool,
) -> Result<Json<serde_json::Value>, OriginError> {
    let body = publish_answer(&report, refresh)?;
    let moved = report.rev.is_some() && report.rev != report.base_rev;
    if let (true, Some(rev), Some(url)) =
        (moved, report.rev.clone(), state.commit_receipt_url.clone())
    {
        tokio::spawn(post_commit_receipt(
            state.http_client.clone(),
            url,
            state.config.clone(),
            project_id,
            origin_id,
            claims.lease_id.clone(),
            Some(claims.sub.clone()),
            ApplySummary {
                rev,
                bytes_written: 0,
                file_count: 0,
                lease_id: claims.lease_id.clone(),
                applied_paths: Vec::new(),
                deleted_paths: Vec::new(),
                kept_paths: Vec::new(),
            },
        ));
    }
    Ok(body)
}

/// A publish report as `/git/sync` answers it: 200 with the report when
/// anything was saved (or nothing needed saving), otherwise an error that
/// still carries the report so the caller can say where the work is kept.
fn publish_answer(
    report: &PublishReport,
    refresh: bool,
) -> Result<Json<serde_json::Value>, OriginError> {
    let body = serde_json::to_value(report)
        .map_err(|error| OriginError::internal(format!("failed to encode the report: {error}")))?;
    if report.git_sync_status == SyncStatus::Unpublished && !refresh {
        let status = if report.retryable {
            axum::http::StatusCode::SERVICE_UNAVAILABLE
        } else {
            axum::http::StatusCode::CONFLICT
        };
        let message = match (&report.failure, &report.recovery_ref) {
            (Some(failure), Some(reference)) => {
                format!("Not saved: {failure} (kept at {reference})")
            }
            (Some(failure), None) => format!("Not saved: {failure}"),
            (None, Some(reference)) => format!("Not saved (kept at {reference})"),
            (None, None) => "Not saved".to_string(),
        };
        return Err(OriginError::with_report(status, "not_saved", message, body));
    }
    Ok(Json(body))
}

/// How long `/git/sync/status` waits for a save that still runs: below the
/// runtime's own wait for its answer.
const SYNC_STATUS_WAIT: Duration = Duration::from_secs(45);

/// The code of a `/git/sync/status` that has no save's answer to give.
pub const NO_SYNC_ANSWER_CODE: &str = "no_answer";

/// `POST /git/sync/status {saveId}`: what the save that named `saveId` under
/// the caller's workspace lease answered, as it answered it, for a caller that
/// stopped waiting before the answer came (see [`SyncAnswers`]). While that
/// save still runs this waits for it alone, up to [`SYNC_STATUS_WAIT`], then
/// answers 503 `save_running`. 404 [`NO_SYNC_ANSWER_CODE`] when that save has
/// no answer here: it never reached this origin, it was dropped or refused
/// before its publish began, its publish failed, or this process started
/// since. It changes nothing and publishes nothing.
async fn handle_git_sync_status(
    State(state): State<AppState>,
    Extension(claims): Extension<OriginClaims>,
    Json(payload): Json<GitSyncStatusRequest>,
) -> Result<Json<serde_json::Value>, OriginError> {
    project_id_for_request(&state, &claims)?;
    let no_answer = || {
        OriginError::with_report(
            axum::http::StatusCode::NOT_FOUND,
            NO_SYNC_ANSWER_CODE,
            "this save has no answer here",
            serde_json::json!({}),
        )
    };
    let save_id = checked_save_id(
        payload
            .save_id
            .as_deref()
            .ok_or_else(|| OriginError::bad_request("saveId is required"))?,
    )?;
    let lease_id = claims_lease_id(&claims).ok_or_else(no_answer)?;
    let mut save = state
        .sync_answers
        .watch(lease_id, save_id)
        .ok_or_else(no_answer)?;
    let deadline = tokio::time::Instant::now() + SYNC_STATUS_WAIT;
    loop {
        let current = save.borrow_and_update().clone();
        if let SaveState::Answered { report, refresh } = current {
            return publish_answer(&report, refresh);
        }
        match tokio::time::timeout_at(deadline, save.changed()).await {
            Ok(Ok(())) => {}
            // The save let go of its slot without an answer.
            Ok(Err(_)) => return Err(no_answer()),
            Err(_) => {
                return Err(OriginError::retry_later(
                    "save_running",
                    "the save is still running",
                    5,
                ))
            }
        }
    }
}

/// Before the controller stops a workspace runtime: publish finished local
/// commits, park unsaved and unfinished work on recovery refs, and push
/// them. Never publishes dirty files to `main`. Hosted checkouts only: a
/// Desktop folder belongs to the user and is never flushed.
async fn handle_git_flush(
    State(state): State<AppState>,
    Extension(claims): Extension<OriginClaims>,
    Extension(access_token): Extension<OriginAccessToken>,
    payload: Option<Json<GitFlushRequest>>,
) -> Result<Json<serde_json::Value>, OriginError> {
    if !state.config.hosted_checkout {
        return Err(OriginError::bad_request(
            "flush is only available on a hosted workspace runtime",
        ));
    }
    let request = payload.map(|Json(request)| request).unwrap_or_default();
    let turn_active = request.turn_active;
    let project_id = project_id_for_request(&state, &claims)?;
    if !request.working_state {
        return flush_checkout(&state, project_id, turn_active, &access_token, None).await;
    }
    // A rolling save in flight gives up at its next step, so the stop gets
    // the locks quickly; the fence this flush raises keeps saves out after.
    // The flag goes down with this request, also when the controller gives
    // up on it and the request is dropped.
    let started = Instant::now();
    let _stopping = state.stop_flag.raise();
    flush_checkout(
        &state,
        project_id,
        turn_active,
        &access_token,
        Some(started),
    )
    .await
}

/// The flush itself. With `saving_since` (the stop asked for the working
/// folder's own save at that time) it waits for a rolling save to let the
/// workspace go, keeps the whole stop under [`STOP_FLUSH_DEADLINE`] and
/// ends with that save.
async fn flush_checkout(
    state: &AppState,
    project_id: Uuid,
    turn_active: bool,
    access_token: &OriginAccessToken,
    saving_since: Option<Instant>,
) -> Result<Json<serde_json::Value>, OriginError> {
    let apply_lock = project_apply_lock(state, project_id).await;
    let apply_guard = match saving_since {
        // Within the stop's deadline, whoever holds the project.
        Some(since) => tokio::time::timeout(stop_time_left(since), apply_lock.lock_owned())
            .await
            .map_err(|_| OriginError::conflict("workspace is already mutating"))?,
        None => apply_lock.lock_owned().await,
    };
    let config = state.config.clone();
    let workspace_root = checkout_root(state);
    let lock_workspace = workspace_root.clone();
    let workspace_apply_guard = tokio::task::spawn_blocking(move || match saving_since {
        Some(since) => acquire_workspace_apply_lock_within(&lock_workspace, stop_time_left(since)),
        None => try_acquire_workspace_apply_lock(&lock_workspace),
    })
    .await
    .map_err(|error| OriginError::internal(format!("workspace lock task failed: {error}")))??
    .ok_or_else(|| OriginError::conflict("workspace is already mutating"))?;
    let remote_url = config
        .git_remote_url_for_project(project_id)
        .ok_or_else(|| OriginError::bad_request("git remote is not configured for this project"))?;

    // Without write access the flush still parks everything locally. A stop
    // waits for it only within what is left of its deadline.
    let minted = mint_git_write_token(state, project_id, access_token);
    let minted = match saving_since {
        Some(since) => match tokio::time::timeout(stop_time_left(since), minted).await {
            Ok(minted) => minted,
            Err(_) => {
                warn!("flush got no answer about write access in time; keeping work locally");
                Ok(None)
            }
        },
        None => minted.await,
    };
    let token = match minted {
        Ok(token) => token,
        Err(error) => {
            warn!(
                ?error,
                "flush could not get write access; keeping work locally"
            );
            None
        }
    };
    let mut config_clone = (*config).clone();
    config_clone.workspace_root = workspace_root.clone();
    config_clone.git_remote_url = Some(remote_url);
    let stopping = state.stopping.clone();
    let memory = state.working_memory.clone();
    let report = tokio::task::spawn_blocking(move || {
        let _apply_guard = apply_guard;
        let _workspace_apply_guard = workspace_apply_guard;
        let ctx = PublishContext {
            config: &config_clone,
            workspace_root: workspace_root.as_path(),
            token: token.as_deref(),
            can_write: token.is_some() || config_clone.skip_auth,
        };
        let report = match saving_since {
            // The whole stop stays under the controller's wait.
            Some(since) => publish::flush_saving(
                &ctx,
                turn_active,
                stop_time_left(since).min(publish::STOP_FLUSH_BUDGET),
                Some(&memory),
            )?,
            None => publish::flush(&ctx, turn_active)?,
        };
        // Set before the locks are released, so no save slips in between.
        stopping.raise();
        Ok::<_, OriginError>(report)
    })
    .await
    .map_err(|error| OriginError::internal(format!("git flush task failed: {error}")))??;
    serde_json::to_value(&report)
        .map(Json)
        .map_err(|error| OriginError::internal(format!("failed to encode the report: {error}")))
}

/// The stop a flush prepared for did not happen (it was skipped, or someone
/// opened the space meanwhile): accept saves again. Takes the same
/// credential as the flush, changes nothing on disk, and is a no-op when no
/// fence is up.
async fn handle_git_flush_resume(
    State(state): State<AppState>,
    Extension(claims): Extension<OriginClaims>,
) -> Result<Json<serde_json::Value>, OriginError> {
    if !state.config.hosted_checkout {
        return Err(OriginError::bad_request(
            "flush is only available on a hosted workspace runtime",
        ));
    }
    project_id_for_request(&state, &claims)?;
    let resumed = state.stopping.lift();
    if resumed {
        info!("the stop did not happen; saves are accepted again");
    }
    Ok(Json(serde_json::json!({ "ok": true, "resumed": resumed })))
}

/// How long a stop that ends with the working folder's own save may take in
/// all, waiting for the locks and for write access included: below the
/// controller's 25 s wait.
const STOP_FLUSH_DEADLINE: Duration = Duration::from_secs(22);

/// What is left of [`STOP_FLUSH_DEADLINE`] for a stop that began at `since`.
fn stop_time_left(since: Instant) -> Duration {
    STOP_FLUSH_DEADLINE.saturating_sub(since.elapsed())
}

fn busy() -> OriginError {
    OriginError::with_report(
        axum::http::StatusCode::CONFLICT,
        "busy",
        "the workspace is busy; the save waits for the next one",
        serde_json::json!({ "retryable": true }),
    )
}

fn stopping_now() -> OriginError {
    OriginError::with_report(
        axum::http::StatusCode::SERVICE_UNAVAILABLE,
        "stopping",
        "the workspace is stopping; its stop keeps the work",
        serde_json::json!({ "retryable": false }),
    )
}

/// `POST /workspace/persist {reason}`: save the working folder's unfinished
/// work to canonical now (see [`crate::working_state`]). `tick` is a rolling
/// save while a turn runs: it takes the locks only when they are free (409
/// `busy` otherwise) and gives up when a stop begins. `turn_end` waits for
/// them. Hosted checkouts only; 503 `stopping` while a stop's fence is up.
/// Git access is minted only when something must be pushed.
async fn handle_workspace_persist(
    State(state): State<AppState>,
    Extension(claims): Extension<OriginClaims>,
    Extension(access_token): Extension<OriginAccessToken>,
    Json(payload): Json<WorkspacePersistRequest>,
) -> Result<Json<WorkingState>, OriginError> {
    if !state.config.hosted_checkout {
        return Err(OriginError::bad_request(
            "rolling saves are only available on a hosted workspace runtime",
        ));
    }
    let reason = payload.reason;
    if reason == PersistReason::Stop {
        return Err(OriginError::bad_request(
            "a stop saves through its flush, not this route",
        ));
    }
    let project_id = project_id_for_request(&state, &claims)?;
    if state.stopping.is_up() || state.stop_flag.is_raised() {
        return Err(stopping_now());
    }
    let memory = state.working_memory.clone();
    let Some(remote_url) = state.config.git_remote_url_for_project(project_id) else {
        return Ok(Json(crate::working_state::refused(
            &memory,
            crate::working_state::SaveError::NoBackend,
        )));
    };

    let wait = crate::working_state::lock_wait(reason);
    let workspace_root = checkout_root(&state);
    let guards = save_locks(&state, project_id, &workspace_root, wait).await?;
    // A stop may have raised its fence while this save waited.
    if state.stopping.is_up() || state.stop_flag.is_raised() {
        return Err(stopping_now());
    }

    let mut config = (*state.config).clone();
    config.workspace_root = workspace_root.clone();
    config.git_remote_url = Some(remote_url);
    let config = Arc::new(config);
    let budget = crate::working_state::budget(reason);
    let stop = state.stop_flag.clone();

    let planned = {
        let config = config.clone();
        let root = workspace_root.clone();
        let memory = memory.clone();
        let stop = stop.clone();
        tokio::task::spawn_blocking(move || {
            let _guards = guards;
            let ctx = PublishContext {
                config: &config,
                workspace_root: root.as_path(),
                token: None,
                can_write: false,
            };
            let mut publisher = crate::working_state::publisher(&ctx, budget);
            crate::working_state::plan_route_save(&mut publisher, reason, &memory, &stop)
        })
        .await
        .map_err(|error| OriginError::internal(format!("working save task failed: {error}")))?
    };
    let plan = match planned {
        crate::working_state::Planned::Network(plan) => plan,
        crate::working_state::Planned::Answered(answer) => {
            if answer.error.as_deref() == Some("stopping") {
                return Err(stopping_now());
            }
            return Ok(Json(answer));
        }
    };

    // The controller is asked for write access with the workspace let go,
    // within the save's own budget: a stop that comes meanwhile takes the
    // workspace at once, and this save gives up when the answer comes.
    let token = match tokio::time::timeout(
        budget,
        mint_git_write_token(&state, project_id, &access_token),
    )
    .await
    {
        Ok(Ok(token)) => Some(token),
        Ok(Err(error)) => {
            warn!(?error, "a working save could not get write access");
            None
        }
        Err(_) => {
            warn!("a working save got no answer about write access in time");
            None
        }
    };
    if state.stopping.is_up() || state.stop_flag.is_raised() {
        return Err(stopping_now());
    }
    let Some(token) = token else {
        return Ok(Json(crate::working_state::refused(
            &memory,
            crate::working_state::SaveError::NoCredential,
        )));
    };
    let guards = save_locks(&state, project_id, &workspace_root, wait).await?;
    if state.stopping.is_up() || state.stop_flag.is_raised() {
        return Err(stopping_now());
    }
    let answer = tokio::task::spawn_blocking(move || {
        let _guards = guards;
        let ctx = PublishContext {
            config: &config,
            workspace_root: workspace_root.as_path(),
            token: token.as_deref(),
            can_write: token.is_some() || config.skip_auth,
        };
        let mut publisher = crate::working_state::publisher(&ctx, budget);
        // The turn may have published, or another save of the folder (a
        // runtime sharing it) moved the slot, while the workspace was let
        // go: take the snapshot again.
        let plan = match publisher.plan_still_current(&plan) {
            Ok(true) => plan,
            _ => {
                match crate::working_state::plan_route_save(&mut publisher, reason, &memory, &stop)
                {
                    crate::working_state::Planned::Network(plan) => plan,
                    crate::working_state::Planned::Answered(answer) => return answer,
                }
            }
        };
        publisher
            .execute_working_save(plan, &memory, Some(&stop))
            .state
    })
    .await
    .map_err(|error| OriginError::internal(format!("working save task failed: {error}")))?;
    if answer.error.as_deref() == Some("stopping") {
        return Err(stopping_now());
    }
    Ok(Json(answer))
}

/// The project apply lock and the workspace lock a working save holds: a
/// tick (`wait` of `None`) takes them only when free and answers 409 `busy`
/// otherwise; a turn-end save waits up to `wait` for each.
async fn save_locks(
    state: &AppState,
    project_id: Uuid,
    workspace_root: &Path,
    wait: Option<Duration>,
) -> Result<
    (
        tokio::sync::OwnedMutexGuard<()>,
        crate::workspace_lock::WorkspaceApplyLock,
    ),
    OriginError,
> {
    let apply_lock = project_apply_lock(state, project_id).await;
    let apply_guard = match wait {
        None => apply_lock.try_lock_owned().map_err(|_| busy())?,
        Some(wait) => tokio::time::timeout(wait, apply_lock.lock_owned())
            .await
            .map_err(|_| busy())?,
    };
    let lock_workspace = workspace_root.to_path_buf();
    let workspace_guard = tokio::task::spawn_blocking(move || match wait {
        None => try_acquire_workspace_apply_lock(&lock_workspace),
        Some(wait) => acquire_workspace_apply_lock_within(&lock_workspace, wait),
    })
    .await
    .map_err(|error| OriginError::internal(format!("workspace lock task failed: {error}")))??
    .ok_or_else(busy)?;
    Ok((apply_guard, workspace_guard))
}

/// Bring a single-tenant checkout up to date without write access: fetch
/// canonical `main` with the origin's own read credential and move the
/// checkout only when everything it holds is already on `main`. Nothing is
/// pushed. The process that hosts the origin calls this before a turn that
/// could not get a workspace lease, such as a read-only run. Not reachable
/// over HTTP.
pub(crate) async fn refresh_checkout_read_only(
    state: &AppState,
) -> Result<PublishReport, OriginError> {
    let project_id = state.config.project_id;
    let Some(remote_url) = state.config.git_remote_url_for_project(project_id) else {
        return Ok(PublishReport::default());
    };
    let apply_lock = project_apply_lock(state, project_id).await;
    let apply_guard = apply_lock.lock_owned().await;
    let token = git_tokens::mint_git_access_token(
        &state.http_client,
        state.config.as_ref(),
        project_id,
        &["git.read"],
        None,
    )
    .await?
    .map(|minted| minted.token);
    let workspace_root = checkout_root(state);
    let mut config = (*state.config).clone();
    config.workspace_root = workspace_root.clone();
    config.git_remote_url = Some(remote_url);
    // A new turn: the workspace is not stopping after all.
    state.stopping.lift();
    tokio::task::spawn_blocking(move || {
        let _apply_guard = apply_guard;
        let _workspace_apply_guard = try_acquire_workspace_apply_lock(&workspace_root)?
            .ok_or_else(|| OriginError::conflict("workspace is already mutating"))?;
        ensure_checkout_for_publish(&config, token.as_deref())?;
        publish::refresh(&PublishContext {
            config: &config,
            workspace_root: workspace_root.as_path(),
            token: token.as_deref(),
            can_write: false,
        })
    })
    .await
    .map_err(|error| OriginError::internal(format!("git refresh task failed: {error}")))?
}

/// A stopped turn's unsaved change, put back by the process hosting this
/// single-tenant origin before the chat's next turn changes anything: what a
/// person's Undo of it does (`/git/revert` with `keep` and `expected`), in
/// process, under the same locks. `expected` names what the turn left in
/// each file (see [`git::put_back_kept`]). A path a save never keeps is left
/// as it is, as that Undo refuses it. A folder something else is writing
/// refuses it (409), and nothing moves. The process is told which files
/// changed, as after a person's Undo, so their sites are pictured again.
pub(crate) async fn put_back_unsaved(
    state: &AppState,
    expected: std::collections::BTreeMap<String, Option<String>>,
) -> Result<git::GitRevertSummary, OriginError> {
    let project_id = state.config.project_id;
    let mut wanted = std::collections::BTreeMap::new();
    for (path, oid) in expected {
        let Some(path) = normalize_relative_path(&path) else {
            continue;
        };
        if path == ".instafy"
            || path.starts_with(".instafy/")
            || is_reserved_path(&path)
            || crate::publish_policy::is_unpublishable(&path)
            || crate::publish_policy::is_unsafe_path(&path)
        {
            continue;
        }
        let oid = match oid.map(|oid| oid.trim().to_ascii_lowercase()) {
            Some(oid) if git::is_safe_git_rev(&oid) => Some(oid),
            Some(_) => {
                return Err(OriginError::bad_request(
                    "expected blob ids must be hexadecimal",
                ))
            }
            None => None,
        };
        wanted.insert(path, oid);
    }
    if wanted.is_empty() {
        return Ok(git::GitRevertSummary {
            reverted: Vec::new(),
            removed: Vec::new(),
        });
    }
    let apply_lock = project_apply_lock(state, project_id).await;
    let apply_guard = apply_lock.lock_owned().await;
    let workspace_root = checkout_root(state);
    let config = state.config.clone();
    let root = workspace_root.clone();
    let summary = tokio::task::spawn_blocking(move || {
        let _apply_guard = apply_guard;
        let _workspace_apply_guard = try_acquire_workspace_apply_lock(&root)?
            .ok_or_else(|| OriginError::conflict("workspace is already mutating"))?;
        git::put_back_kept(
            root.as_path(),
            &wanted,
            crate::workspace_git::GitIdentity::new(
                &config.git_author_name,
                &config.git_author_email,
            ),
            config.origin_id,
        )
    })
    .await
    .map_err(|error| OriginError::internal(format!("put back task failed: {error}")))??;
    if let Some(hook) = state.files_reverted.as_ref() {
        let mut changed = summary.reverted.clone();
        changed.extend(summary.removed.iter().cloned());
        if !changed.is_empty() {
            hook(FilesReverted {
                project_id,
                workspace_root,
                paths: changed,
            });
        }
    }
    Ok(summary)
}

/// Whether a path a turn folder names may reach the working folder or a
/// recovery ref at all: never the origin's own `.instafy/`, nor a reserved,
/// unpublishable or unsafe path, as a put-back leaves them out.
fn turn_folder_path(path: &str) -> Option<String> {
    let path = normalize_relative_path(path)?;
    if path == ".instafy"
        || path.starts_with(".instafy/")
        || is_reserved_path(&path)
        || crate::publish_policy::is_unpublishable(&path)
        || crate::publish_policy::is_unsafe_path(&path)
    {
        return None;
    }
    Some(path)
}

/// A Claude Code turn's folder of its own (docs/Local-Engine-Turns.md
/// 11.23): its copies of `paths`, which the working folder changed meanwhile
/// and could not take, kept on a `conflict` recovery ref of this origin's
/// repository, as a publish keeps the version that conflicted with `main`.
/// The ref's tree is HEAD's with those copies, a path gone from the turn
/// folder kept as removed, so History lists them. The working folder, its
/// index and HEAD are not touched. `None` when there is nothing to keep: the
/// copies are HEAD's, or a person dismissed the same ones before. A repository
/// with no commit yet takes no ref, which is an error, as no repository is.
pub(crate) async fn keep_turn_folder_copies(
    state: &AppState,
    turn_folder: PathBuf,
    paths: Vec<String>,
) -> Result<Option<crate::recovery::RecoveryRefReport>, OriginError> {
    let mut kept: Vec<String> = paths
        .iter()
        .filter_map(|path| turn_folder_path(path))
        .collect();
    kept.sort();
    kept.dedup();
    if kept.is_empty() || !turn_folder.is_absolute() {
        return Ok(None);
    }
    let apply_lock = project_apply_lock(state, state.config.project_id).await;
    let apply_guard = apply_lock.lock_owned().await;
    let git_dir = checkout_root(state).join(".instafy").join(".git");
    let config = state.config.clone();
    tokio::task::spawn_blocking(move || {
        let _apply_guard = apply_guard;
        let git = WorkspaceGit::bare(&git_dir, None).with_work_tree(&turn_folder);
        let internal = |error: anyhow::Error| OriginError::internal(format!("{error:#}"));
        let Some(head) = git.commit_id("HEAD").map_err(internal)? else {
            return Err(OriginError::not_found("the repository has no commit yet"));
        };
        crate::recovery::park_worktree_paths(
            &git,
            &head,
            &kept,
            crate::recovery::RecoveryKind::Conflict,
            GitIdentity::new(&config.git_author_name, &config.git_author_email),
            config.origin_id,
        )
        .map_err(internal)
    })
    .await
    .map_err(|error| OriginError::internal(format!("keep task failed: {error}")))?
}

/// What [`put_turn_changes_unsaved`] did: the paths it put into the working
/// folder, and those the folder changed since the turn began, which it left
/// as they are.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct TurnChangesPut {
    pub put: Vec<String>,
    pub changed: Vec<String>,
}

/// Puts a Claude Code turn's changes from its folder of its own into the
/// working folder, unsaved, as a turn that ran in the working folder leaves
/// them (docs/Local-Engine-Turns.md 11.23): each of `files`, its bytes or
/// `None` to remove it, only while the working folder still holds
/// `expected[path]` there (its blob id, or `None` for nothing), under the
/// locks an apply takes, which no editor does: the apply checks each path
/// again as it changes it. Nothing is committed. A path the folder changed
/// since is left alone and named in [`TurnChangesPut::changed`].
pub(crate) async fn put_turn_changes_unsaved(
    state: &AppState,
    files: Vec<(String, Option<Vec<u8>>)>,
    expected: std::collections::BTreeMap<String, Option<String>>,
) -> Result<TurnChangesPut, OriginError> {
    let mut wanted: Vec<(String, Option<Vec<u8>>, Option<String>)> = Vec::new();
    for (path, bytes) in files {
        let Some(path) = turn_folder_path(&path) else {
            continue;
        };
        let oid = match expected
            .get(&path)
            .cloned()
            .flatten()
            .map(|oid| oid.trim().to_ascii_lowercase())
        {
            Some(oid) if git::is_safe_git_rev(&oid) => Some(oid),
            Some(_) => {
                return Err(OriginError::bad_request(
                    "expected blob ids must be hexadecimal",
                ))
            }
            None => None,
        };
        wanted.push((path, bytes, oid));
    }
    if wanted.is_empty() {
        return Ok(TurnChangesPut::default());
    }
    let apply_lock = project_apply_lock(state, state.config.project_id).await;
    let apply_guard = apply_lock.lock_owned().await;
    let root = checkout_root(state);
    let config = state.config.clone();
    tokio::task::spawn_blocking(move || {
        let _apply_guard = apply_guard;
        // Another process's apply holds the folder for a moment: wait for it, as `/apply` does.
        let _workspace_apply_guard =
            acquire_workspace_apply_lock_within(&root, std::time::Duration::from_secs(30))?
                .ok_or_else(|| OriginError::conflict("workspace is already mutating"))?;
        let workspace = WorkspaceDir::open(&root)
            .map_err(|error| OriginError::internal(format!("failed to open workspace: {error}")))?;
        let mut done = TurnChangesPut::default();
        let mut writes: Vec<(String, Vec<u8>)> = Vec::new();
        let mut deletes: Vec<String> = Vec::new();
        let mut unchanged = std::collections::BTreeMap::new();
        for (path, bytes, oid) in wanted {
            let current = match workspace.entry_kind(&path) {
                Ok(WorkspaceEntryKind::Directory) => Some("directory".to_string()),
                _ => workspace_file_blob_oid(&workspace, &path, u64::MAX)
                    .unwrap_or_else(|_| Some("unreadable".to_string())),
            };
            if current != oid {
                done.changed.push(path);
                continue;
            }
            match bytes {
                Some(bytes) => writes.push((path.clone(), bytes)),
                None => deletes.push(path.clone()),
            }
            unchanged.insert(path.clone(), oid);
            done.put.push(path);
        }
        if writes.is_empty() && deletes.is_empty() {
            return Ok(done);
        }
        let archive = turn_changes_archive(&writes)?;
        let manifest = ApplyManifest {
            project_id: Some(config.project_id.to_string()),
            lease_id: None,
            files: writes
                .iter()
                .map(|(path, bytes)| crate::apply::ManifestFileEntry {
                    path: path.clone(),
                    size: Some(bytes.len() as u64),
                    encoding: Some(
                        if std::str::from_utf8(bytes).is_ok() {
                            "utf8"
                        } else {
                            "binary"
                        }
                        .to_string(),
                    ),
                })
                .collect(),
            deletes,
            generated_at: None,
            source_device_id: None,
            auto_commit_after_apply: false,
            commit_message: None,
            idempotency_key: None,
            request_fingerprint: None,
            expected: Some(unchanged),
            keep_changed: true,
            base_rev: None,
        };
        let (summary, transaction) =
            apply_changes_transactional(&config, root.as_path(), manifest, &archive)?;
        transaction.finish();
        done.put.retain(|path| !summary.kept_paths.contains(path));
        done.changed.extend(summary.kept_paths);
        Ok(done)
    })
    .await
    .map_err(|error| OriginError::internal(format!("put task failed: {error}")))?
}

/// A zip archive of `files` for an apply in this process. It says nothing of
/// their modes, so a script that is replaced stays runnable.
fn turn_changes_archive(files: &[(String, Vec<u8>)]) -> Result<Vec<u8>, OriginError> {
    use std::io::Write as _;
    let mut cursor = std::io::Cursor::new(Vec::new());
    {
        let mut zip = zip::ZipWriter::new(&mut cursor);
        let options = zip::write::FileOptions::<()>::default()
            .compression_method(zip::CompressionMethod::Deflated)
            .external_attributes(0);
        for (path, bytes) in files {
            zip.start_file(path.as_str(), options)
                .and_then(|()| zip.write_all(bytes).map_err(Into::into))
                .map_err(|error| {
                    OriginError::internal(format!("failed to package {path}: {error}"))
                })?;
        }
        zip.finish().map_err(|error| {
            OriginError::internal(format!("failed to package changes: {error}"))
        })?;
    }
    Ok(cursor.into_inner())
}

async fn post_commit_receipt(
    client: reqwest::Client,
    url: reqwest::Url,
    config: Arc<ServerConfig>,
    project_id: Uuid,
    origin_id: Uuid,
    lease_id: Option<String>,
    user_id: Option<String>,
    summary: ApplySummary,
) {
    // Live, not the spawn-time snapshot (issue #144).
    let Some(token) = config.current_controller_token() else {
        return;
    };

    let payload = serde_json::json!({
        "projectId": project_id,
        "originId": origin_id,
        "leaseId": lease_id,
        "userId": user_id,
        "rev": summary.rev,
        "bytesWritten": summary.bytes_written,
        "fileCount": summary.file_count,
        "durationMs": null,
        "metadata": null,
    });

    let request = client.post(url).bearer_auth(token).json(&payload);

    if let Err(error) = request.send().await {
        warn!(?error, "commit receipt request failed");
    }
}

fn project_id_for_request(state: &AppState, claims: &OriginClaims) -> Result<Uuid, OriginError> {
    route_auth::project_id_for_claims(&state.config, claims)
}

/// The origin's one checkout.
fn checkout_root(state: &AppState) -> PathBuf {
    state.workspace_root.as_ref().clone()
}

fn has_git_checkout(state: &AppState) -> bool {
    state
        .workspace_fs
        .entry_kind(".instafy/.git")
        .is_ok_and(|kind| kind == WorkspaceEntryKind::Directory)
}

pub(crate) async fn project_apply_lock(state: &AppState, project_id: Uuid) -> Arc<Mutex<()>> {
    let mut locks = state.apply_locks.lock().await;
    locks
        .entry(project_id)
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone()
}

async fn ensure_workspace_ready(
    state: &AppState,
    project_id: Uuid,
    git_scopes: &[&str],
    origin_access_token: Option<&str>,
    sync_behavior: WorkspaceSyncBehavior,
) -> Result<PathBuf, OriginError> {
    let workspace_root = checkout_root(state);

    let Some(remote_url) = state.config.git_remote_url_for_project(project_id) else {
        return Ok(workspace_root);
    };

    let sync_ttl = Duration::from_secs(GIT_WORKSPACE_SYNC_TTL_SECONDS);
    let now = Instant::now();
    let git_scopes_owned: Vec<String> = git_scopes
        .iter()
        .map(|scope| (*scope).to_string())
        .collect();

    let force_sync = matches!(sync_behavior, WorkspaceSyncBehavior::BlockingForced);
    let needs_sync = {
        let guard = state.git_last_sync.lock().await;
        match guard.get(&project_id) {
            Some(last) => now.duration_since(*last) >= sync_ttl,
            None => true,
        }
    };

    if !needs_sync && !force_sync {
        return Ok(workspace_root);
    }

    let has_checkout = has_git_checkout(state);

    if has_checkout && matches!(sync_behavior, WorkspaceSyncBehavior::RefreshInBackground) {
        let apply_lock = project_apply_lock(state, project_id).await;
        if apply_lock.try_lock().is_ok() {
            {
                let mut guard = state.git_last_sync.lock().await;
                guard.insert(project_id, now);
            }

            let state_clone = state.clone();
            let workspace_root_clone = workspace_root.clone();
            let remote_url_clone = remote_url.clone();
            let token_clone = origin_access_token.map(|token| token.to_string());
            let scopes_clone = git_scopes_owned.clone();

            tokio::spawn(async move {
                let _guard = apply_lock.lock().await;
                if let Err(error) = refresh_git_checkout(
                    &state_clone,
                    project_id,
                    workspace_root_clone,
                    remote_url_clone,
                    scopes_clone,
                    token_clone,
                    true,
                    Instant::now(),
                )
                .await
                {
                    warn!(?error, %project_id, "background workspace git refresh failed");
                }
            });
        }

        return Ok(workspace_root);
    }

    let apply_lock = project_apply_lock(state, project_id).await;
    let _guard = apply_lock.lock().await;

    let needs_sync = {
        let guard = state.git_last_sync.lock().await;
        match guard.get(&project_id) {
            Some(last) => now.duration_since(*last) >= sync_ttl,
            None => true,
        }
    };

    if !needs_sync && !force_sync {
        return Ok(workspace_root);
    }

    refresh_git_checkout(
        state,
        project_id,
        workspace_root.clone(),
        remote_url,
        git_scopes_owned,
        origin_access_token.map(|token| token.to_string()),
        has_checkout,
        now,
    )
    .await?;

    Ok(workspace_root)
}

async fn refresh_git_checkout(
    state: &AppState,
    project_id: Uuid,
    workspace_root: PathBuf,
    remote_url: String,
    git_scopes: Vec<String>,
    origin_access_token: Option<String>,
    has_checkout: bool,
    now: Instant,
) -> Result<(), OriginError> {
    if has_checkout {
        let workspace = &state.workspace_fs;
        let operation_in_progress = [
            ".instafy/.git/rebase-apply",
            ".instafy/.git/rebase-merge",
            ".instafy/.git/MERGE_HEAD",
            ".instafy/.git/CHERRY_PICK_HEAD",
            ".instafy/.git/REVERT_HEAD",
        ]
        .iter()
        .any(|path| workspace.entry_kind(path).is_ok());
        if operation_in_progress {
            let mut guard = state.git_last_sync.lock().await;
            guard.insert(project_id, now);
            return Ok(());
        }
    }

    let git_scope_refs: Vec<&str> = git_scopes.iter().map(String::as_str).collect();
    let token = git_tokens::mint_git_access_token(
        &state.http_client,
        state.config.as_ref(),
        project_id,
        &git_scope_refs,
        origin_access_token.as_deref(),
    )
    .await?
    .map(|minted| minted.token);

    let mut config_clone = (*state.config).clone();
    config_clone.workspace_root = workspace_root.clone();
    config_clone.git_remote_url = Some(remote_url);

    let checkout_result = tokio::task::spawn_blocking(move || {
        let _workspace_guard = try_acquire_workspace_apply_lock(&workspace_root)?
            .ok_or_else(|| OriginError::conflict("workspace is already mutating"))?;
        git::ensure_git_checkout(&config_clone, token.as_deref())
    })
    .await
    .map_err(|error| OriginError::internal(format!("git checkout task failed: {error}")))?;

    if let Err(error) = checkout_result {
        if has_checkout {
            warn!(
                ?error,
                "git checkout refresh failed; continuing with existing workspace"
            );
            let mut guard = state.git_last_sync.lock().await;
            guard.insert(project_id, now);
            return Ok(());
        }
        return Err(error);
    }

    let mut guard = state.git_last_sync.lock().await;
    guard.insert(project_id, now);
    Ok(())
}

fn list_directory(
    workspace: &WorkspaceDir,
    relative: Option<&str>,
) -> Result<Vec<FileEntryResponse>, OriginError> {
    let mut entries = Vec::new();
    let listed = workspace
        .list(relative)
        .map_err(|error| OriginError::internal(format!("failed to list directory: {error}")))?;

    for child in listed {
        let name = child.name;
        let name_str = name.to_string_lossy().to_string();

        let child_relative = if let Some(rel) = relative {
            format!("{}/{}", rel, name_str)
        } else {
            name_str.clone()
        };

        if is_reserved_path(&child_relative) {
            continue;
        }

        if child.kind == WorkspaceEntryKind::Directory {
            entries.push(FileEntryResponse {
                name: name_str,
                path: child_relative,
                kind: "directory".to_string(),
                size: None,
                modified: None,
                extension: None,
                has_children: child.has_children,
                mime_type: None,
                blob_oid: None,
            });
        } else if let Some(metadata) = child.metadata {
            entries.push(file_entry_from_metadata(name_str, child_relative, metadata));
        }
    }

    entries.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(entries)
}

fn build_file_entry(
    workspace: &WorkspaceDir,
    relative: &str,
) -> Result<Vec<FileEntryResponse>, OriginError> {
    let file = workspace
        .open_file(relative)
        .map_err(|_| worktree_file_miss(workspace, relative))?;
    let metadata = file
        .metadata()
        .map_err(|_| OriginError::not_found("file not found"))?;

    Ok(vec![file_entry_from_metadata(
        Path::new(relative)
            .file_name()
            .map(|value| value.to_string_lossy().to_string())
            .unwrap_or_else(|| relative.to_string()),
        relative.to_string(),
        metadata,
    )])
}

fn file_entry_from_metadata(
    name: String,
    relative: String,
    metadata: Metadata,
) -> FileEntryResponse {
    let extension = Path::new(&relative)
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.to_string());
    let modified = metadata.modified().ok().map(format_system_time);

    FileEntryResponse {
        name,
        path: relative,
        kind: "file".to_string(),
        size: Some(metadata.len()),
        modified,
        extension: extension.clone(),
        has_children: false,
        mime_type: extension.and_then(|ext| mime_type_for_extension(&ext)),
        blob_oid: None,
    }
}

pub(crate) fn apply_raw_security_headers(
    response: &mut Response,
    relative: &str,
    mime: Option<&str>,
) {
    let headers = response.headers_mut();
    headers.insert(
        HeaderName::from_static("content-security-policy"),
        HeaderValue::from_static(
            "sandbox; default-src 'none'; base-uri 'none'; form-action 'none'",
        ),
    );
    headers.insert(
        HeaderName::from_static("x-content-type-options"),
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        HeaderName::from_static("referrer-policy"),
        HeaderValue::from_static("no-referrer"),
    );
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store, max-age=0"),
    );
    if is_active_raw_content(relative, mime) {
        headers.insert(
            header::CONTENT_DISPOSITION,
            HeaderValue::from_static("attachment"),
        );
    }
}

fn is_active_raw_content(relative: &str, mime: Option<&str>) -> bool {
    let active_mime = matches!(
        mime.unwrap_or_default(),
        "text/html"
            | "image/svg+xml"
            | "text/javascript"
            | "application/javascript"
            | "text/css"
            | "application/xml"
            | "text/xml"
            | "application/xhtml+xml"
            | "application/pdf"
    );
    let active_extension = Path::new(relative)
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| {
            matches!(
                extension.to_ascii_lowercase().as_str(),
                "html" | "htm" | "xhtml" | "svg" | "xml" | "js" | "mjs" | "cjs" | "css" | "pdf"
            )
        });
    active_mime || active_extension
}

pub(crate) fn mime_type_for_path(relative: &str) -> Option<String> {
    let ext = Path::new(relative)
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.to_string());
    ext.and_then(|e| mime_type_for_extension(&e))
}

pub(crate) fn mime_type_for_extension(ext: &str) -> Option<String> {
    let mime = match ext.to_ascii_lowercase().as_str() {
        "txt" => "text/plain",
        "md" | "mdx" => "text/markdown",
        "json" => "application/json",
        "ts" | "tsx" => "text/typescript",
        "js" | "mjs" => "text/javascript",
        "css" => "text/css",
        "html" => "text/html",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        _ => "application/octet-stream",
    };
    Some(mime.to_string())
}

fn format_system_time(time: SystemTime) -> String {
    chrono::DateTime::<chrono::Utc>::from(time).to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

#[cfg(test)]
mod tests {
    use std::io::{Cursor, Write};
    #[cfg(unix)]
    use std::os::unix::fs::symlink;
    use std::sync::Arc;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    use axum::http::{HeaderMap, StatusCode as AxumStatusCode};
    use axum::routing::get;
    use axum::{Json, Router};
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use base64::Engine as _;
    use jsonwebtoken::{Algorithm, EncodingKey, Header};
    use reqwest::StatusCode;
    use ring::rand::SystemRandom;
    use ring::signature::{Ed25519KeyPair, KeyPair};
    use serde_json::json;
    use tempfile::TempDir;
    use tokio::net::TcpListener;
    use uuid::Uuid;
    use zip::write::{FileOptions, ZipWriter};

    use super::{
        apply_raw_security_headers, authorize_active_write_lease, mime_type_for_extension,
        mime_type_for_path, validate_apply_lease, AppState, GitSyncRequest,
    };
    use crate::apply_idempotency::{
        claim_apply_idempotency, complete_apply_idempotency_claim, ApplyIdempotencyClaimOutcome,
        ApplyIdempotencySuccess,
    };
    use crate::auth::{OriginClaims, TokenValidator};
    use crate::config::ServerConfig;

    fn run_test_git(workspace: &std::path::Path, args: &[&str]) -> std::process::Output {
        let output = crate::test_support::plain_git()
            .current_dir(workspace)
            .args(args)
            .output()
            .expect("run test git command");
        assert!(
            output.status.success(),
            "git {args:?} failed: {}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        output
    }

    fn run_test_instafy_git(workspace: &std::path::Path, args: &[&str]) -> std::process::Output {
        let mut command = crate::test_support::plain_git();
        command
            .current_dir(workspace)
            .arg("--git-dir")
            .arg(workspace.join(".instafy/.git"))
            .arg("--work-tree")
            .arg(workspace)
            .args(args);
        let output = command.output().expect("run test Instafy git command");
        assert!(
            output.status.success(),
            "git {args:?} failed: {}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        output
    }

    #[test]
    fn git_sync_request_parses_optional_expected_rev_in_camel_case() {
        let legacy: GitSyncRequest = serde_json::from_value(json!({
            "message": "sync",
            "paths": ["README.md"]
        }))
        .unwrap();
        assert_eq!(legacy.expected_rev, None);

        let exact: GitSyncRequest = serde_json::from_value(json!({
            "expectedRev": "0123456789abcdef0123456789abcdef01234567"
        }))
        .unwrap();
        assert_eq!(
            exact.expected_rev.as_deref(),
            Some("0123456789abcdef0123456789abcdef01234567")
        );
    }

    #[test]
    fn apply_lease_must_match_authenticated_claim_exactly() {
        assert!(validate_apply_lease(None, None).is_ok());
        assert!(validate_apply_lease(Some("lease-1"), Some("lease-1")).is_ok());
        assert!(validate_apply_lease(Some("lease-1"), Some("lease-2")).is_err());
        assert!(validate_apply_lease(Some("lease-1"), None).is_err());
        assert!(validate_apply_lease(None, Some("lease-1")).is_err());
    }

    #[tokio::test]
    async fn cached_apply_replay_does_not_require_git_or_controller_network() {
        let workspace = TempDir::new().unwrap();
        let project_id = Uuid::new_v4();
        let origin_id = Uuid::new_v4();
        let key = "github-import-v1:cached-before-network";
        let fingerprint = "sha256:cached-before-network";
        let ApplyIdempotencyClaimOutcome::Acquired(claim) =
            claim_apply_idempotency(workspace.path(), key, Some(fingerprint)).unwrap()
        else {
            panic!("seed claim should be acquired");
        };
        complete_apply_idempotency_claim(
            workspace.path(),
            &claim,
            &ApplyIdempotencySuccess {
                rev: "cached-rev".to_string(),
                base_rev: Some("cached-base".to_string()),
                file_count: Some(1),
                bytes_written: Some(10),
            },
        )
        .unwrap();
        drop(claim);

        let config = Arc::new(ServerConfig {
            project_id,
            origin_id,
            workspace_root: workspace.path().to_path_buf(),
            git_remote_url: Some("https://example.invalid/private.git".to_string()),
            git_remote_base_url: None,
            git_branch: "main".to_string(),
            git_remote_name: "origin".to_string(),
            git_author_name: "Instafy Test".to_string(),
            git_author_email: "test@instafy.dev".to_string(),
            bind_host: "127.0.0.1".to_string(),
            bind_port: 0,
            controller_base_url: "http://127.0.0.1:1".parse().unwrap(),
            controller_internal_token: None,
            controller_token_source: None,
            jwks_url: "http://127.0.0.1:1/jwks".parse().unwrap(),
            skip_auth: true,
            enable_presence_heartbeat: false,
            presence_interval: Duration::from_secs(30),
            max_archive_bytes: 1024,
            staging_base: None,
            multi_tenant: false,
            hosted_checkout: false,
        });
        let client = reqwest::Client::new();
        let state = AppState::new(
            config.clone(),
            TokenValidator::new(client.clone(), config.jwks_url.clone()),
            client,
            workspace.path().to_path_buf(),
            None,
        )
        .expect("open workspace root");
        let claims = crate::auth::OriginClaims {
            aud: origin_id.to_string(),
            sub: "cached-user".to_string(),
            project_id: project_id.to_string(),
            origin_id: Some(origin_id.to_string()),
            runtime_id: None,
            protocol: Some("http".to_string()),
            scopes: vec!["fs.write".to_string()],
            lease_id: None,
            run_id: None,
            prefer_runtime: None,
            iat: None,
            exp: None,
            jti: None,
            actor_label: None,
            browser_session_id: None,
            author_name: None,
            author_email: None,
        };
        let response = tokio::time::timeout(
            Duration::from_secs(2),
            super::apply_manifest_archive(
                state,
                claims,
                super::OriginAccessToken {
                    token: "unreachable-controller-token".to_string(),
                },
                super::ApplyManifest {
                    project_id: Some(project_id.to_string()),
                    lease_id: None,
                    files: Vec::new(),
                    deletes: Vec::new(),
                    generated_at: None,
                    source_device_id: None,
                    auto_commit_after_apply: true,
                    commit_message: None,
                    idempotency_key: Some(key.to_string()),
                    request_fingerprint: Some(fingerprint.to_string()),
                    expected: None,
                    keep_changed: false,
                    base_rev: None,
                },
                crate::apply_request::ApplyArchive::InMemory(Vec::new()),
            ),
        )
        .await
        .expect("cached replay should not wait on network")
        .expect("cached replay should succeed");
        assert_eq!(response.0["rev"], "cached-rev");
    }

    #[tokio::test]
    async fn apply_route_restores_existing_file_when_local_commit_fails() {
        let workspace = TempDir::new().expect("workspace");
        let workspace_path = workspace.path();
        let project_id = Uuid::new_v4();
        let origin_id = Uuid::new_v4();
        let original = b"original\0private bytes\n";
        let replacement = b"replacement bytes that must be rolled back\n";

        run_test_git(workspace_path, &["init", "-b", "main"]);
        run_test_git(
            workspace_path,
            &["config", "user.name", "Instafy Route Test"],
        );
        run_test_git(
            workspace_path,
            &["config", "user.email", "route-test@instafy.dev"],
        );
        std::fs::write(workspace_path.join("existing.bin"), original).expect("seed existing file");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(
                workspace_path.join("existing.bin"),
                std::fs::Permissions::from_mode(0o640),
            )
            .expect("set seed permissions");
        }
        run_test_git(workspace_path, &["add", "existing.bin"]);
        run_test_git(workspace_path, &["commit", "-m", "seed existing file"]);
        std::fs::create_dir_all(workspace_path.join(".instafy")).expect("create Instafy dir");
        std::fs::rename(
            workspace_path.join(".git"),
            workspace_path.join(".instafy/.git"),
        )
        .expect("move git metadata");

        let head_before = run_test_instafy_git(workspace_path, &["rev-parse", "HEAD"]).stdout;
        #[cfg(unix)]
        let mode_before = {
            use std::os::unix::fs::PermissionsExt;
            std::fs::metadata(workspace_path.join("existing.bin"))
                .expect("seed metadata")
                .permissions()
                .mode()
        };

        // A held index lock deterministically injects a local commit failure
        // after the route has installed the replacement over an existing file.
        std::fs::write(workspace_path.join(".instafy/.git/index.lock"), b"held")
            .expect("inject commit failure");

        let mut archive_writer = ZipWriter::new(Cursor::new(Vec::new()));
        archive_writer
            .start_file("existing.bin", FileOptions::<()>::default())
            .expect("start replacement archive entry");
        archive_writer
            .write_all(replacement)
            .expect("write replacement archive entry");
        let archive = archive_writer
            .finish()
            .expect("finish archive")
            .into_inner();

        let config = Arc::new(ServerConfig {
            project_id,
            origin_id,
            workspace_root: workspace_path.to_path_buf(),
            git_remote_url: None,
            git_remote_base_url: None,
            git_branch: "main".to_string(),
            git_remote_name: "origin".to_string(),
            git_author_name: "Instafy Test".to_string(),
            git_author_email: "test@instafy.dev".to_string(),
            bind_host: "127.0.0.1".to_string(),
            bind_port: 0,
            controller_base_url: "http://127.0.0.1:1".parse().expect("controller url"),
            controller_internal_token: None,
            controller_token_source: None,
            jwks_url: "http://127.0.0.1:1/jwks".parse().expect("jwks url"),
            skip_auth: true,
            enable_presence_heartbeat: false,
            presence_interval: Duration::from_secs(30),
            max_archive_bytes: 16 * 1024 * 1024,
            staging_base: None,
            multi_tenant: false,
            hosted_checkout: false,
        });
        let client = reqwest::Client::new();
        let state = AppState::new(
            config.clone(),
            TokenValidator::new(client.clone(), config.jwks_url.clone()),
            client.clone(),
            workspace_path.to_path_buf(),
            None,
        )
        .expect("open workspace root");
        let app = super::router(state);
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind origin route test");
        let address = listener.local_addr().expect("origin route test address");
        let server = tokio::spawn(async move {
            axum::serve(listener, app)
                .await
                .expect("serve origin route test");
        });

        let response = client
            .post(format!("http://{address}/apply-json"))
            .json(&json!({
                "manifest": {
                    "projectId": project_id,
                    "files": [{ "path": "existing.bin", "size": replacement.len() }],
                    "deletes": [],
                    "autoCommitAfterApply": true,
                    "commitMessage": "test: injected route commit failure",
                },
                "archiveBase64": base64::engine::general_purpose::STANDARD.encode(archive),
            }))
            .send()
            .await
            .expect("apply route request");
        assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);

        assert_eq!(
            std::fs::read(workspace_path.join("existing.bin")).expect("restored existing file"),
            original
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(workspace_path.join("existing.bin"))
                    .expect("restored metadata")
                    .permissions()
                    .mode(),
                mode_before
            );
        }

        std::fs::remove_file(workspace_path.join(".instafy/.git/index.lock"))
            .expect("release injected index lock");
        assert_eq!(
            run_test_instafy_git(workspace_path, &["rev-parse", "HEAD"]).stdout,
            head_before
        );
        assert!(
            run_test_instafy_git(
                workspace_path,
                &["status", "--porcelain", "--untracked-files=no"]
            )
            .stdout
            .is_empty(),
            "failed apply must leave the original worktree and index clean"
        );

        server.abort();
    }

    #[test]
    fn mime_type_for_extension_matches_known_types() {
        assert_eq!(
            mime_type_for_extension("ts").as_deref(),
            Some("text/typescript")
        );
        assert_eq!(
            mime_type_for_extension("json").as_deref(),
            Some("application/json")
        );
        assert_eq!(mime_type_for_extension("png").as_deref(), Some("image/png"));
    }

    #[test]
    fn mime_type_for_path_falls_back_to_octet_stream() {
        assert_eq!(
            mime_type_for_path("assets/logo.svg"),
            Some("image/svg+xml".to_string())
        );
        assert_eq!(
            mime_type_for_path("downloads/archive.bin"),
            Some("application/octet-stream".to_string())
        );
        assert_eq!(mime_type_for_path("LICENSE"), None);
    }

    #[test]
    fn raw_responses_apply_browser_isolation_headers() {
        let mut active = axum::response::Response::new(axum::body::Body::empty());
        apply_raw_security_headers(&mut active, "preview/index.html", Some("text/html"));
        let headers = active.headers();
        assert_eq!(
            headers
                .get("content-security-policy")
                .and_then(|value| value.to_str().ok()),
            Some("sandbox; default-src 'none'; base-uri 'none'; form-action 'none'")
        );
        assert_eq!(
            headers
                .get("x-content-type-options")
                .and_then(|value| value.to_str().ok()),
            Some("nosniff")
        );
        assert_eq!(
            headers
                .get("referrer-policy")
                .and_then(|value| value.to_str().ok()),
            Some("no-referrer")
        );
        assert!(headers
            .get("cache-control")
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.contains("no-store")));
        assert_eq!(
            headers
                .get("content-disposition")
                .and_then(|value| value.to_str().ok()),
            Some("attachment")
        );

        let mut passive = axum::response::Response::new(axum::body::Body::empty());
        apply_raw_security_headers(&mut passive, "assets/logo.png", Some("image/png"));
        assert!(passive.headers().get("content-disposition").is_none());
        assert_eq!(
            passive
                .headers()
                .get("x-content-type-options")
                .and_then(|value| value.to_str().ok()),
            Some("nosniff")
        );
    }

    fn origin_token(
        private_key_der: &[u8],
        project_id: Uuid,
        origin_id: Uuid,
        scopes: &[&str],
    ) -> String {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock after unix epoch")
            .as_secs();
        let header = Header {
            kid: Some("browser-scope-test".to_string()),
            alg: Algorithm::EdDSA,
            ..Header::default()
        };
        let claims = json!({
            "aud": origin_id.to_string(),
            "sub": "browser-scope-test-user",
            "project_id": project_id.to_string(),
            "origin_id": origin_id.to_string(),
            "protocol": "http",
            "scopes": scopes,
            "iat": now,
            "exp": now + 600,
            "jti": Uuid::new_v4().to_string(),
        });
        let private_pem = format!(
            "-----BEGIN PRIVATE KEY-----\n{}\n-----END PRIVATE KEY-----\n",
            base64::engine::general_purpose::STANDARD.encode(private_key_der)
        );
        let key = EncodingKey::from_ed_pem(private_pem.as_bytes()).expect("encoding key");
        jsonwebtoken::encode(&header, &claims, &key).expect("sign origin token")
    }

    fn origin_write_token(
        private_key_der: &[u8],
        project_id: Uuid,
        origin_id: Uuid,
        user_id: Uuid,
        lease_id: Uuid,
        runtime_id: Option<Uuid>,
    ) -> String {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock after unix epoch")
            .as_secs();
        let header = Header {
            kid: Some("browser-scope-test".to_string()),
            alg: Algorithm::EdDSA,
            ..Header::default()
        };
        let claims = json!({
            "aud": origin_id.to_string(),
            "sub": user_id.to_string(),
            "project_id": project_id.to_string(),
            "origin_id": origin_id.to_string(),
            "runtime_id": runtime_id.map(|value| value.to_string()),
            "protocol": "http",
            "scopes": ["fs.write"],
            "lease_id": lease_id.to_string(),
            "iat": now,
            "exp": now + 600,
            "jti": Uuid::new_v4().to_string(),
        });
        let private_pem = format!(
            "-----BEGIN PRIVATE KEY-----\n{}\n-----END PRIVATE KEY-----\n",
            base64::engine::general_purpose::STANDARD.encode(private_key_der)
        );
        let key = EncodingKey::from_ed_pem(private_pem.as_bytes()).expect("encoding key");
        jsonwebtoken::encode(&header, &claims, &key).expect("sign origin write token")
    }

    fn test_app_state(
        project_id: Uuid,
        origin_id: Uuid,
        workspace: &TempDir,
        controller_base_url: reqwest::Url,
        skip_auth: bool,
    ) -> AppState {
        let client = reqwest::Client::new();
        let config = Arc::new(ServerConfig {
            project_id,
            origin_id,
            workspace_root: workspace.path().to_path_buf(),
            git_remote_url: None,
            git_remote_base_url: None,
            git_branch: "main".to_string(),
            git_remote_name: "origin".to_string(),
            git_author_name: "Instafy Test".to_string(),
            git_author_email: "test@instafy.dev".to_string(),
            bind_host: "127.0.0.1".to_string(),
            bind_port: 0,
            controller_base_url: controller_base_url.clone(),
            controller_internal_token: None,
            controller_token_source: None,
            jwks_url: controller_base_url,
            skip_auth,
            enable_presence_heartbeat: false,
            presence_interval: Duration::from_secs(30),
            max_archive_bytes: 16 * 1024 * 1024,
            staging_base: None,
            multi_tenant: false,
            hosted_checkout: false,
        });
        let validator = TokenValidator::new(client.clone(), config.jwks_url.clone());
        AppState::new(
            config,
            validator,
            client,
            workspace.path().to_path_buf(),
            None,
        )
        .expect("open workspace root")
    }

    /// Studio reads the browser approval prompt with an `Authorization`
    /// header every 400 ms while one is shown. An origin it reaches directly
    /// (not through the controller) must let the browser cache the preflight,
    /// as the controller does, or every read costs an OPTIONS first.
    #[tokio::test]
    async fn a_preflight_for_the_approval_read_is_cached_for_ten_minutes() {
        let workspace = TempDir::new().expect("workspace");
        let state = test_app_state(
            Uuid::new_v4(),
            Uuid::new_v4(),
            &workspace,
            "http://127.0.0.1:1".parse().expect("controller url"),
            false,
        );
        let app = super::router(state);
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind origin");
        let address = listener.local_addr().expect("origin address");
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve origin");
        });
        let response = reqwest::Client::new()
            .request(
                reqwest::Method::OPTIONS,
                format!("http://{address}/browser/approval/pending?runtimeId=r&browserPageId=p"),
            )
            .header("origin", "http://localhost:5174")
            .header("access-control-request-method", "GET")
            .header("access-control-request-headers", "authorization")
            .send()
            .await
            .expect("preflight");
        server.abort();
        assert_eq!(response.status(), StatusCode::OK);
        let header = |name: &str| {
            response
                .headers()
                .get(name)
                .and_then(|value| value.to_str().ok())
                .map(str::to_string)
        };
        assert_eq!(header("access-control-max-age").as_deref(), Some("600"));
        // The policy is otherwise the same: any origin, these methods.
        assert_eq!(header("access-control-allow-origin").as_deref(), Some("*"));
        assert_eq!(
            header("access-control-allow-methods").as_deref(),
            Some("GET,POST,OPTIONS")
        );
    }

    const HELLO_BLOB: &str = "ce013625030ba8dba906f756967f9e9ca394464a";

    #[tokio::test]
    async fn single_tenant_reads_carry_the_blob_id_of_the_served_bytes() {
        let workspace = TempDir::new().expect("workspace");
        std::fs::create_dir_all(workspace.path().join("docs")).unwrap();
        std::fs::write(workspace.path().join("docs/hello.txt"), b"hello\n").unwrap();
        let state = test_app_state(
            Uuid::new_v4(),
            Uuid::new_v4(),
            &workspace,
            "http://127.0.0.1:1".parse().expect("controller url"),
            true,
        );
        let app = super::router(state);
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind origin");
        let address = listener.local_addr().expect("origin address");
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve origin");
        });
        let client = reqwest::Client::new();
        for path in ["/files/docs/hello.txt", "/raw/docs/hello.txt"] {
            let response = client
                .get(format!("http://{address}{path}"))
                .send()
                .await
                .expect("origin request");
            assert_eq!(response.status(), StatusCode::OK, "{path}");
            assert_eq!(
                response
                    .headers()
                    .get("x-instafy-blob")
                    .and_then(|value| value.to_str().ok()),
                Some(HELLO_BLOB),
                "{path}"
            );
        }
        let entries = client
            .get(format!("http://{address}/entries?path=docs"))
            .send()
            .await
            .expect("entries")
            .json::<serde_json::Value>()
            .await
            .expect("entries json");
        assert_eq!(entries[0]["blobOid"], HELLO_BLOB);
        server.abort();
    }

    #[test]
    fn stale_expected_blob_refuses_the_apply_and_keeps_the_edit() {
        let workspace = TempDir::new().expect("workspace");
        std::fs::write(
            workspace.path().join("README.md"),
            b"agent's unsaved edit\n",
        )
        .unwrap();
        std::fs::create_dir_all(workspace.path().join("old")).unwrap();
        std::fs::write(workspace.path().join("old/seen.txt"), b"hello\n").unwrap();
        std::fs::write(workspace.path().join("old/added.txt"), b"added later\n").unwrap();

        let mut expected = std::collections::BTreeMap::new();
        expected.insert("README.md".to_string(), Some(HELLO_BLOB.to_string()));
        expected.insert("new.txt".to_string(), None);
        let error = super::check_expected_blobs(workspace.path(), &expected, &[], None)
            .expect_err("a stale read must be refused");
        match error {
            crate::error::OriginError::ConflictPaths { code, paths, .. } => {
                assert_eq!(code, "head_moved");
                assert_eq!(paths, vec!["README.md".to_string()]);
            }
            other => panic!("unexpected error {other:?}"),
        }
        assert_eq!(
            std::fs::read(workspace.path().join("README.md")).unwrap(),
            b"agent's unsaved edit\n"
        );

        // A directory delete must have seen every file below it.
        let mut expected = std::collections::BTreeMap::new();
        expected.insert("old/seen.txt".to_string(), Some(HELLO_BLOB.to_string()));
        let error =
            super::check_expected_blobs(workspace.path(), &expected, &["old".to_string()], None)
                .expect_err("an unseen file must block the delete");
        match error {
            crate::error::OriginError::ConflictPaths { paths, .. } => {
                assert_eq!(paths, vec!["old/added.txt".to_string()]);
            }
            other => panic!("unexpected error {other:?}"),
        }
        // Matching reads pass.
        let mut expected = std::collections::BTreeMap::new();
        expected.insert("old/seen.txt".to_string(), Some(HELLO_BLOB.to_string()));
        expected.insert("missing.txt".to_string(), None);
        super::check_expected_blobs(workspace.path(), &expected, &[], None)
            .expect("fresh reads pass");
    }

    /// A path in `expected` is the request's own text. Telling whether a
    /// hidden link is the one the base had finds the base's entry with the
    /// path on stdin, so git's command line never holds it, even when it
    /// reads as an option; the write is still 400 `unsupported_entry`.
    #[cfg(unix)]
    #[test]
    fn a_hidden_link_check_never_hands_git_the_path() {
        use crate::test_support::{commit_files, init_workspace_repo, with_entry, GitWrapper};

        let workspace = TempDir::new().expect("workspace");
        let root = workspace.path();
        init_workspace_repo(root);
        let path = "--output=from-request";
        let seeded = commit_files(root, None, &[("README.md", Some("hello\n"))]);
        let base = with_entry(root, &seeded, path, "120000", Some("README.md"));
        symlink("README.md", root.join(path)).expect("link");

        let calls = TempDir::new().expect("calls");
        let log = calls.path().join("argv.log");
        let wrapper = GitWrapper::install(
            calls.path(),
            &format!("printf '%s\\n' \"$*\" >> '{}'", log.display()),
        );
        let mut expected = std::collections::BTreeMap::new();
        expected.insert(path.to_string(), Some(HELLO_BLOB.to_string()));
        let error = super::check_expected_blobs(root, &expected, &[], Some(&base))
            .expect_err("a link the base had is unsupported");
        drop(wrapper);
        match error {
            crate::error::OriginError::WithReport {
                status,
                code,
                report,
                ..
            } => {
                assert_eq!((status.as_u16(), code), (400, "unsupported_entry"));
                assert_eq!(report["paths"], json!([path]));
            }
            other => panic!("unexpected error {other:?}"),
        }
        let argv = std::fs::read_to_string(&log).unwrap_or_default();
        assert!(!argv.is_empty(), "git was never asked");
        assert!(!argv.contains("from-request"), "{argv}");
        assert!(!root.join("from-request").exists());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn file_routes_never_follow_outbound_workspace_symlinks() {
        let project_id = Uuid::new_v4();
        let origin_id = Uuid::new_v4();
        let workspace = TempDir::new().expect("workspace");
        let outside = TempDir::new().expect("outside");
        std::fs::write(outside.path().join("secret.txt"), b"outside-secret")
            .expect("outside secret");
        symlink(
            outside.path().join("secret.txt"),
            workspace.path().join("file-link"),
        )
        .expect("file link");
        symlink(outside.path(), workspace.path().join("dir-link")).expect("directory link");

        let state = test_app_state(
            project_id,
            origin_id,
            &workspace,
            "http://127.0.0.1:1".parse().expect("controller url"),
            true,
        );
        let app = super::router(state);
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind origin");
        let address = listener.local_addr().expect("origin address");
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve origin");
        });
        let client = reqwest::Client::new();
        let base = format!("http://{address}");

        for path in [
            "/files/file-link",
            "/raw/file-link",
            "/files/dir-link/secret.txt",
            "/raw/dir-link/secret.txt",
            "/entries?path=dir-link",
        ] {
            let response = client
                .get(format!("{base}{path}"))
                .send()
                .await
                .expect("origin request");
            assert_eq!(response.status(), StatusCode::NOT_FOUND, "path {path}");
        }

        let entries = client
            .get(format!("{base}/entries"))
            .send()
            .await
            .expect("root entries")
            .json::<serde_json::Value>()
            .await
            .expect("entries json");
        let entries = entries.as_array().expect("entry array");
        assert!(entries.iter().all(|entry| {
            !matches!(
                entry.get("name").and_then(serde_json::Value::as_str),
                Some("file-link" | "dir-link")
            )
        }));

        assert_eq!(
            std::fs::read(outside.path().join("secret.txt")).unwrap(),
            b"outside-secret"
        );
        server.abort();
    }

    /// A read answers 404 `not_found` only when nothing is at the path; a
    /// symlink, a folder (a nested repository included) or a special file
    /// is 404 `unsupported_entry`, which a client must never read as a
    /// missing file.
    #[cfg(unix)]
    #[tokio::test]
    async fn worktree_read_misses_tell_an_absent_path_from_an_unsupported_entry() {
        let workspace = TempDir::new().expect("workspace");
        let root = workspace.path();
        std::fs::write(root.join("real.txt"), b"hello\n").unwrap();
        symlink(root.join("real.txt"), root.join("file-link")).unwrap();
        std::fs::create_dir_all(root.join("docs/inner")).unwrap();
        std::fs::write(root.join("docs/inner/a.txt"), b"a\n").unwrap();
        std::fs::create_dir_all(root.join("vendor/lib/.git")).unwrap();
        std::fs::write(root.join("vendor/lib/.git/HEAD"), b"ref: refs/heads/main\n").unwrap();
        let state = test_app_state(
            Uuid::new_v4(),
            Uuid::new_v4(),
            &workspace,
            "http://127.0.0.1:1".parse().expect("controller url"),
            true,
        );
        let app = super::router(state);
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind origin");
        let address = listener.local_addr().expect("origin address");
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve origin");
        });
        let client = reqwest::Client::new();
        let cases = [
            ("/files/missing.txt", "not_found"),
            ("/raw/missing.txt", "not_found"),
            ("/files/docs/missing/a.txt", "not_found"),
            // A file where a folder would be: the path cannot exist.
            ("/files/real.txt/a.txt", "not_found"),
            ("/entries?path=missing", "not_found"),
            ("/files/file-link", "unsupported_entry"),
            ("/raw/file-link", "unsupported_entry"),
            ("/entries?path=file-link", "unsupported_entry"),
            ("/files/docs", "unsupported_entry"),
            ("/raw/docs/inner", "unsupported_entry"),
            ("/files/vendor/lib", "unsupported_entry"),
        ];
        for (path, code) in cases {
            let response = client
                .get(format!("http://{address}{path}"))
                .send()
                .await
                .expect("origin request");
            assert_eq!(response.status(), StatusCode::NOT_FOUND, "{path}");
            let body: serde_json::Value = response.json().await.expect("json body");
            assert_eq!(body["code"], code, "{path}: {body}");
            assert!(body["error"].is_string(), "{path}: {body}");
        }
        server.abort();
    }

    #[tokio::test]
    async fn binder_state_next_to_a_bound_site_is_never_served_or_listed() {
        let workspace = TempDir::new().expect("workspace");
        let root = workspace.path();
        std::fs::create_dir_all(root.join("sites/shoes/.bind")).unwrap();
        std::fs::write(root.join("sites/shoes/index.html"), b"<p>shoes</p>\n").unwrap();
        std::fs::write(
            root.join("sites/shoes/.bind/admin-token"),
            b"secret-admin\n",
        )
        .unwrap();
        std::fs::write(root.join("sites/shoes/.bind/binder.log"), b"{}\n").unwrap();
        let state = test_app_state(
            Uuid::new_v4(),
            Uuid::new_v4(),
            &workspace,
            "http://127.0.0.1:1".parse().expect("controller url"),
            true,
        );
        let app = super::router(state);
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind origin");
        let address = listener.local_addr().expect("origin address");
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve origin");
        });
        let client = reqwest::Client::new();
        for path in [
            "/files/sites/shoes/.bind/admin-token",
            "/raw/sites/shoes/.bind/admin-token",
            "/raw/sites/shoes/.BIND/binder.log",
            "/entries?path=sites/shoes/.bind",
        ] {
            let response = client
                .get(format!("http://{address}{path}"))
                .send()
                .await
                .expect("origin request");
            assert_eq!(response.status(), StatusCode::NOT_FOUND, "{path}");
            let body = response.text().await.unwrap_or_default();
            assert!(!body.contains("secret-admin"), "{path}: {body}");
        }
        let listing: serde_json::Value = client
            .get(format!("http://{address}/entries?path=sites/shoes"))
            .send()
            .await
            .expect("origin request")
            .json()
            .await
            .expect("json listing");
        let text = listing.to_string();
        assert!(text.contains("index.html"), "{text}");
        assert!(!text.contains(".bind"), "binder state is listed: {text}");
        server.abort();
    }

    #[tokio::test]
    async fn write_lease_authorization_fails_closed_and_requires_exact_claim_bindings() {
        let project_id = Uuid::new_v4();
        let origin_id = Uuid::new_v4();
        let lease_id = Uuid::new_v4();
        let runtime_id = Uuid::new_v4();
        let user_id = Uuid::new_v4();
        let payload = json!({
            "lease": {
                "leaseId": lease_id,
                "projectId": project_id,
                "userId": user_id,
                "runtimeId": runtime_id,
                "expiresAt": (chrono::Utc::now() + chrono::Duration::minutes(5)).to_rfc3339(),
            }
        });
        let controller = Router::new().route(
            "/projects/:project_id/lease",
            get(move |headers: HeaderMap| {
                let payload = payload.clone();
                async move {
                    let authorized = headers
                        .get(axum::http::header::AUTHORIZATION)
                        .and_then(|value| value.to_str().ok())
                        == Some("Bearer origin-write-token");
                    if authorized {
                        (AxumStatusCode::OK, Json(payload))
                    } else {
                        (
                            AxumStatusCode::UNAUTHORIZED,
                            Json(json!({ "error": "missing token" })),
                        )
                    }
                }
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind controller");
        let address = listener.local_addr().expect("controller address");
        let controller_server = tokio::spawn(async move {
            axum::serve(listener, controller)
                .await
                .expect("serve controller");
        });

        let workspace = TempDir::new().expect("workspace");
        let state = test_app_state(
            project_id,
            origin_id,
            &workspace,
            format!("http://{address}").parse().expect("controller url"),
            false,
        );
        let claims = OriginClaims {
            aud: origin_id.to_string(),
            sub: user_id.to_string(),
            project_id: project_id.to_string(),
            origin_id: Some(origin_id.to_string()),
            runtime_id: Some(runtime_id.to_string()),
            protocol: Some("http".to_string()),
            scopes: vec!["fs.write".to_string()],
            lease_id: Some(lease_id.to_string()),
            run_id: Some(Uuid::new_v4().to_string()),
            prefer_runtime: Some(runtime_id.to_string()),
            iat: None,
            exp: None,
            jti: None,
            actor_label: None,
            browser_session_id: None,
            author_name: None,
            author_email: None,
        };

        authorize_active_write_lease(&state, &claims, "origin-write-token")
            .await
            .expect("exact active lease must authorize");

        let mut mismatched = claims.clone();
        mismatched.lease_id = Some(Uuid::new_v4().to_string());
        assert!(
            authorize_active_write_lease(&state, &mismatched, "origin-write-token")
                .await
                .is_err()
        );

        let mut mismatched = claims.clone();
        mismatched.runtime_id = Some(Uuid::new_v4().to_string());
        assert!(
            authorize_active_write_lease(&state, &mismatched, "origin-write-token")
                .await
                .is_err()
        );

        let mut mismatched = claims.clone();
        mismatched.sub = Uuid::new_v4().to_string();
        assert!(
            authorize_active_write_lease(&state, &mismatched, "origin-write-token")
                .await
                .is_err()
        );

        assert!(authorize_active_write_lease(&state, &claims, "")
            .await
            .is_err());

        let unavailable_state = test_app_state(
            project_id,
            origin_id,
            &workspace,
            "http://127.0.0.1:1".parse().expect("unavailable url"),
            false,
        );
        assert!(
            authorize_active_write_lease(&unavailable_state, &claims, "origin-write-token")
                .await
                .is_err()
        );

        controller_server.abort();
    }

    #[tokio::test]
    async fn write_route_rejects_missing_controller_lease_before_mutating_workspace() {
        let rng = SystemRandom::new();
        let private_key = Ed25519KeyPair::generate_pkcs8(&rng).expect("generate keypair");
        let key_pair = Ed25519KeyPair::from_pkcs8(private_key.as_ref()).expect("construct keypair");
        let jwks = json!({
            "keys": [{
                "kty": "OKP",
                "crv": "Ed25519",
                "alg": "EdDSA",
                "use": "sig",
                "kid": "browser-scope-test",
                "x": URL_SAFE_NO_PAD.encode(key_pair.public_key().as_ref()),
            }]
        });
        let controller = Router::new()
            .route(
                "/jwks",
                get(move || {
                    let jwks = jwks.clone();
                    async move { Json(jwks) }
                }),
            )
            .route(
                "/projects/:project_id/lease",
                get(|| async { Json(json!({ "lease": null })) }),
            );
        let controller_listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind controller");
        let controller_address = controller_listener
            .local_addr()
            .expect("controller address");
        let controller_server = tokio::spawn(async move {
            axum::serve(controller_listener, controller)
                .await
                .expect("serve controller");
        });

        let project_id = Uuid::new_v4();
        let origin_id = Uuid::new_v4();
        let user_id = Uuid::new_v4();
        let lease_id = Uuid::new_v4();
        let workspace = TempDir::new().expect("workspace");
        let protected_path = workspace.path().join("protected.txt");
        std::fs::write(&protected_path, b"must remain").expect("write protected file");
        let controller_base_url: reqwest::Url = format!("http://{controller_address}")
            .parse()
            .expect("controller url");
        let client = reqwest::Client::new();
        let config = Arc::new(ServerConfig {
            project_id,
            origin_id,
            workspace_root: workspace.path().to_path_buf(),
            git_remote_url: None,
            git_remote_base_url: None,
            git_branch: "main".to_string(),
            git_remote_name: "origin".to_string(),
            git_author_name: "Instafy Test".to_string(),
            git_author_email: "test@instafy.dev".to_string(),
            bind_host: "127.0.0.1".to_string(),
            bind_port: 0,
            controller_base_url: controller_base_url.clone(),
            controller_internal_token: None,
            controller_token_source: None,
            jwks_url: controller_base_url.join("jwks").expect("jwks url"),
            skip_auth: false,
            enable_presence_heartbeat: false,
            presence_interval: Duration::from_secs(30),
            max_archive_bytes: 16 * 1024 * 1024,
            staging_base: None,
            multi_tenant: false,
            hosted_checkout: false,
        });
        let validator = TokenValidator::new(client.clone(), config.jwks_url.clone());
        let app = super::router(
            AppState::new(
                config,
                validator,
                client.clone(),
                workspace.path().to_path_buf(),
                None,
            )
            .expect("open workspace root"),
        );
        let origin_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind origin");
        let origin_address = origin_listener.local_addr().expect("origin address");
        let origin_server = tokio::spawn(async move {
            axum::serve(origin_listener, app)
                .await
                .expect("serve origin");
        });

        let archive = ZipWriter::new(Cursor::new(Vec::new()))
            .finish()
            .expect("finish empty zip")
            .into_inner();
        let token = origin_write_token(
            private_key.as_ref(),
            project_id,
            origin_id,
            user_id,
            lease_id,
            None,
        );
        let response = client
            .post(format!("http://{origin_address}/apply-json"))
            .bearer_auth(token)
            .json(&json!({
                "manifest": {
                    "projectId": project_id,
                    "leaseId": lease_id,
                    "files": [],
                    "deletes": ["protected.txt"],
                },
                "archiveBase64": base64::engine::general_purpose::STANDARD.encode(archive),
            }))
            .send()
            .await
            .expect("write request");

        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(
            std::fs::read(&protected_path).expect("protected file remains"),
            b"must remain"
        );

        origin_server.abort();
        controller_server.abort();
    }

    #[tokio::test]
    async fn browser_routes_enforce_dedicated_scope_matrix() {
        let rng = SystemRandom::new();
        let private_key = Ed25519KeyPair::generate_pkcs8(&rng).expect("generate keypair");
        let key_pair = Ed25519KeyPair::from_pkcs8(private_key.as_ref()).expect("construct keypair");
        let project_id = Uuid::new_v4();
        let origin_id = Uuid::new_v4();
        let user_id = Uuid::new_v4();
        let lease_id = Uuid::new_v4();
        let jwks = json!({
            "keys": [{
                "kty": "OKP",
                "crv": "Ed25519",
                "alg": "EdDSA",
                "use": "sig",
                "kid": "browser-scope-test",
                "x": URL_SAFE_NO_PAD.encode(key_pair.public_key().as_ref()),
            }]
        });
        // The controller mock serves both the JWKS and an active workspace
        // lease so write-scoped routes pass the live-lease authorization gate.
        let lease_payload = json!({
            "lease": {
                "leaseId": lease_id,
                "projectId": project_id,
                "userId": user_id,
                "runtimeId": null,
                "expiresAt": (chrono::Utc::now() + chrono::Duration::minutes(5)).to_rfc3339(),
            }
        });
        let jwks_app = Router::new()
            .route(
                "/jwks",
                get(move || {
                    let jwks = jwks.clone();
                    async move { Json(jwks) }
                }),
            )
            .route(
                "/projects/:project_id/lease",
                get(move || {
                    let lease_payload = lease_payload.clone();
                    async move { Json(lease_payload) }
                }),
            );
        let jwks_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind jwks");
        let jwks_address = jwks_listener.local_addr().expect("jwks address");
        let jwks_server = tokio::spawn(async move {
            axum::serve(jwks_listener, jwks_app)
                .await
                .expect("serve jwks");
        });

        let workspace = TempDir::new().expect("workspace");
        let client = reqwest::Client::new();
        let config = Arc::new(ServerConfig {
            project_id,
            origin_id,
            workspace_root: workspace.path().to_path_buf(),
            git_remote_url: None,
            git_remote_base_url: None,
            git_branch: "main".to_string(),
            git_remote_name: "origin".to_string(),
            git_author_name: "Instafy Test".to_string(),
            git_author_email: "test@instafy.dev".to_string(),
            bind_host: "127.0.0.1".to_string(),
            bind_port: 0,
            controller_base_url: format!("http://{jwks_address}")
                .parse()
                .expect("controller url"),
            controller_internal_token: None,
            controller_token_source: None,
            jwks_url: format!("http://{jwks_address}/jwks")
                .parse()
                .expect("jwks url"),
            skip_auth: false,
            enable_presence_heartbeat: false,
            presence_interval: Duration::from_secs(30),
            max_archive_bytes: 16 * 1024 * 1024,
            staging_base: None,
            multi_tenant: false,
            hosted_checkout: false,
        });
        let validator = TokenValidator::new(client.clone(), config.jwks_url.clone());
        let status_key = "github-import-v1:status-route";
        let status_fingerprint = "sha256:status-route";
        let ApplyIdempotencyClaimOutcome::Acquired(status_claim) =
            claim_apply_idempotency(workspace.path(), status_key, Some(status_fingerprint))
                .expect("seed status receipt")
        else {
            panic!("status receipt claim should be acquired");
        };
        complete_apply_idempotency_claim(
            workspace.path(),
            &status_claim,
            &ApplyIdempotencySuccess {
                rev: "status-rev".to_string(),
                base_rev: Some("status-base".to_string()),
                file_count: Some(16),
                bytes_written: Some(2048),
            },
        )
        .expect("complete status receipt");
        drop(status_claim);
        let app = super::router(
            AppState::new(
                config,
                validator,
                client.clone(),
                workspace.path().to_path_buf(),
                None,
            )
            .expect("open workspace root"),
        );
        let origin_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind origin");
        let origin_address = origin_listener.local_addr().expect("origin address");
        let origin_server = tokio::spawn(async move {
            axum::serve(origin_listener, app)
                .await
                .expect("serve origin");
        });
        let base = format!("http://{origin_address}");
        let token =
            |scopes: &[&str]| origin_token(private_key.as_ref(), project_id, origin_id, scopes);
        // Write-scoped routes additionally require an active workspace lease
        // binding, so writes use a lease-bound token.
        let write_token = origin_write_token(
            private_key.as_ref(),
            project_id,
            origin_id,
            user_id,
            lease_id,
            None,
        );

        let fs_read = token(&["fs.read"]);
        assert_eq!(
            client
                .get(format!("{base}/browser/capabilities"))
                .bearer_auth(fs_read)
                .send()
                .await
                .expect("fs token request")
                .status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            client
                .post(format!("{base}/apply/status"))
                .bearer_auth(token(&["fs.read"]))
                .json(&json!({ "idempotencyKey": status_key }))
                .send()
                .await
                .expect("read-only apply status request")
                .status(),
            StatusCode::UNAUTHORIZED
        );
        let status_response = client
            .post(format!("{base}/apply/status"))
            .bearer_auth(&write_token)
            .json(&json!({
                "idempotencyKey": status_key,
                "requestFingerprint": status_fingerprint,
            }))
            .send()
            .await
            .expect("write-scoped apply status request");
        assert_eq!(status_response.status(), StatusCode::OK);
        assert_eq!(
            status_response.json::<serde_json::Value>().await.unwrap(),
            json!({
                "status": "succeeded",
                "rev": "status-rev",
                "baseRev": "status-base",
                "fileCount": 16,
                "bytesWritten": 2048,
            })
        );

        let view = token(&["browser.view"]);
        assert_eq!(
            client
                .get(format!("{base}/browser/capabilities"))
                .bearer_auth(&view)
                .send()
                .await
                .expect("view request")
                .status(),
            StatusCode::OK
        );
        // The browser host routes keep the browser scopes, and an origin
        // without a host answers 404 behind them.
        assert_eq!(
            client
                .get(format!("{base}/browser/host"))
                .bearer_auth(token(&["fs.read"]))
                .send()
                .await
                .expect("fs host request")
                .status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            client
                .get(format!("{base}/browser/host"))
                .bearer_auth(&view)
                .send()
                .await
                .expect("view host request")
                .status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            client
                .post(format!("{base}/browser/host/start"))
                .bearer_auth(&view)
                .json(&json!({ "version": 1 }))
                .send()
                .await
                .expect("view host start request")
                .status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            client
                .post(format!("{base}/browser/host/start"))
                .bearer_auth(token(&["browser.control"]))
                .json(&json!({ "version": 1 }))
                .send()
                .await
                .expect("control host start request")
                .status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            client
                .get(format!("{base}/browser/input"))
                .bearer_auth(&view)
                .send()
                .await
                .expect("view control request")
                .status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            client
                .get(format!("{base}/browser/approval/pending"))
                .bearer_auth(&view)
                .send()
                .await
                .expect("view approval route request")
                .status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            client
                .post(format!("{base}/browser/approval/decision"))
                .bearer_auth(&view)
                .json(&json!({}))
                .send()
                .await
                .expect("view-only approval decision request")
                .status(),
            StatusCode::UNAUTHORIZED
        );
        // Keep tab changes what stays open in the browser, so it needs control.
        assert_eq!(
            client
                .post(format!("{base}/browser/pages/TAB-A/keep"))
                .bearer_auth(&view)
                .send()
                .await
                .expect("view-only keep tab request")
                .status(),
            StatusCode::UNAUTHORIZED
        );
        // Ending a stopped pause changes the page's outlines, so it needs control.
        assert_eq!(
            client
                .post(format!("{base}/browser/pages/TAB-A/end-pause"))
                .bearer_auth(&view)
                .json(&json!({ "handoffId": "00000000-0000-4000-8000-000000000001" }))
                .send()
                .await
                .expect("view-only end pause request")
                .status(),
            StatusCode::UNAUTHORIZED
        );
        // A chat's new tab changes the browser too, so it needs control.
        assert_eq!(
            client
                .post(format!("{base}/browser/pages/new"))
                .bearer_auth(&view)
                .send()
                .await
                .expect("view-only new tab request")
                .status(),
            StatusCode::UNAUTHORIZED
        );

        let control = token(&["browser.control"]);
        assert_eq!(
            client
                .get(format!("{base}/browser/capabilities"))
                .bearer_auth(&control)
                .send()
                .await
                .expect("control view request")
                .status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            client
                .get(format!("{base}/browser/input"))
                .bearer_auth(&control)
                .send()
                .await
                .expect("control request")
                .status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            client
                .get(format!("{base}/browser/screencast"))
                .bearer_auth(&control)
                .send()
                .await
                .expect("single-scope transport request")
                .status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            client
                .get(format!("{base}/browser/approval/pending"))
                .bearer_auth(&control)
                .send()
                .await
                .expect("control-only approval observation request")
                .status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            client
                .post(format!("{base}/browser/approval/decision"))
                .bearer_auth(&control)
                .json(&json!({}))
                .send()
                .await
                .expect("control approval route request")
                .status(),
            StatusCode::UNPROCESSABLE_ENTITY
        );
        // With control, keeping a tab when no turn holds the browser finds
        // no tab of Octo's to keep.
        assert_eq!(
            client
                .post(format!("{base}/browser/pages/TAB-A/keep"))
                .bearer_auth(&control)
                .send()
                .await
                .expect("control keep tab request")
                .status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            client
                .post(format!("{base}/browser/approval/decision"))
                .bearer_auth(&control)
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .body("x".repeat(4 * 1024 + 1))
                .send()
                .await
                .expect("oversized approval decision request")
                .status(),
            StatusCode::PAYLOAD_TOO_LARGE
        );

        let interactive = token(&["browser.view", "browser.control"]);
        assert_eq!(
            client
                .get(format!("{base}/browser/screencast"))
                .bearer_auth(interactive)
                .send()
                .await
                .expect("interactive transport request")
                .status(),
            StatusCode::BAD_REQUEST
        );

        let mut archive_writer = ZipWriter::new(Cursor::new(Vec::new()));
        archive_writer
            .start_file("streamed.txt", FileOptions::<()>::default())
            .unwrap();
        archive_writer.write_all(b"streamed archive").unwrap();
        let streamed_archive = archive_writer.finish().unwrap().into_inner();
        let streamed_manifest = serde_json::to_vec(&json!({
            "projectId": project_id,
            "leaseId": lease_id,
            "files": [{ "path": "streamed.txt", "size": 16 }],
            "deletes": [],
        }))
        .unwrap();
        let boundary = "instafy-origin-stream-test";
        let mut multipart_body = Vec::new();
        multipart_body.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"manifest\"\r\nContent-Type: application/json\r\n\r\n"
            )
            .as_bytes(),
        );
        multipart_body.extend_from_slice(&streamed_manifest);
        multipart_body.extend_from_slice(
            format!(
                "\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"archive\"; filename=\"workspace.zip\"\r\nContent-Type: application/zip\r\n\r\n"
            )
            .as_bytes(),
        );
        multipart_body.extend_from_slice(&streamed_archive);
        multipart_body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
        let apply_response = client
            .post(format!("{base}/apply"))
            .bearer_auth(&write_token)
            .header(
                reqwest::header::CONTENT_TYPE,
                format!("multipart/form-data; boundary={boundary}"),
            )
            .body(multipart_body)
            .send()
            .await
            .expect("streaming multipart apply request");
        assert_eq!(apply_response.status(), StatusCode::OK);
        assert_eq!(
            std::fs::read(workspace.path().join("streamed.txt")).unwrap(),
            b"streamed archive"
        );

        origin_server.abort();
        jwks_server.abort();
    }

    #[test]
    fn the_stop_fence_holds_until_lifted_or_lapsed() {
        let fence = super::StopFence::default();
        assert!(!fence.is_up());
        fence.raise();
        assert!(fence.is_up());
        assert!(fence.lift());
        assert!(!fence.is_up());
        assert!(!fence.lift(), "nothing to lift");

        let old = std::time::Instant::now()
            .checked_sub(super::STOP_FENCE_TTL + std::time::Duration::from_secs(1));
        if let Some(old) = old {
            let lapsed = super::StopFence::raised_at(old);
            assert!(!lapsed.is_up(), "a fence lapses on its own");
            assert!(!lapsed.lift());
        }
    }
}
