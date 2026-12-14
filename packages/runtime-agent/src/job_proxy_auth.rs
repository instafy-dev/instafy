//! One in-memory proxy grant shared by a leased Codex job and its native helpers.
//! Provider credentials and refresh tokens remain exclusively controller-owned.

use std::fmt;
use std::io;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Weak};

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::{DateTime, Utc};
use codex_login::{
    AuthManager, CodexAuth, ExternalAuth, ExternalAuthFuture, ExternalAuthRefreshContext,
    RefreshTokenError,
};
use reqwest::Url;
use runtime_contracts::ProxyEnvelopePayload;
use serde::Deserialize;
use tokio::sync::Mutex;
use uuid::Uuid;

use crate::controller::{ControllerClient, LeaseJob, Registration};
use crate::job_cancel::JobCancelSignal;

const REFRESH_MARGIN_SECONDS: i64 = 60;

tokio::task_local! {
    static CURRENT: Option<Arc<JobProxyAuth>>;
}

/// A task-local avoids putting a runtime bearer in a model's environment or
/// sharing a sibling worker's credentials. Codex captures this before spawning
/// its own task, and then shares the source through its AuthManager.
pub fn current() -> Option<Arc<JobProxyAuth>> {
    CURRENT.try_with(Clone::clone).ok().flatten()
}

pub async fn scope<T>(
    auth: Option<Arc<JobProxyAuth>>,
    future: impl std::future::Future<Output = T>,
) -> T {
    CURRENT.scope(auth, future).await
}

pub(crate) fn for_job(
    client: Arc<ControllerClient>,
    registration: &Registration,
    job: &LeaseJob,
    cancel: Option<JobCancelSignal>,
) -> io::Result<(Option<Arc<JobProxyAuth>>, Option<JobProxyAuthGuard>)> {
    // A job that can reach a model never runs without its grant, whatever runs it.
    // `RuntimeAgent::handle_job` refuses one before it starts; this is the second check.
    if job.proxy.is_some() || registration.proxy.is_some() || needs_grant(job) {
        let (auth, guard) = JobProxyAuth::new(client, registration, job, cancel)?;
        Ok((Some(auth), Some(guard)))
    } else {
        Ok((None, None))
    }
}

/// The intent of a job that runs one terminal command and never a model, as the controller's
/// dispatch counts it (`dispatch_requires_ai_access`).
const TERMINAL_COMMAND_INTENT: &str = "terminal_command";

/// What a job that needs a grant (`needs_grant`) fails with when it came without one.
pub(crate) const MISSING_GRANT: &str = "This turn didn't start: it came without the controller's grant for the Instafy proxy, which every model call needs.";

/// Whether `job` can reach a model, and so runs only on a grant of its own. Every model call of a
/// leased job goes through the Instafy proxy on the grant the controller signed for that job and
/// lease, and a runtime has no key of its own to fall back to
/// (docs/Self-Hosted-Runtime-Security.md). A local-engine turn reaches its person's own Claude
/// Code, never the proxy (docs/Local-Engine-Turns.md 3.1), and a terminal-command job runs its
/// command without a model.
pub(crate) fn needs_grant(job: &LeaseJob) -> bool {
    !crate::claude_code::job::has_engine(job) && !is_terminal_command(job)
}

/// Whether `job` is a terminal-command job, which never reaches a model (`needs_grant`).
pub(crate) fn is_terminal_command(job: &LeaseJob) -> bool {
    job.intent
        .as_deref()
        .is_some_and(|intent| intent.trim().eq_ignore_ascii_case(TERMINAL_COMMAND_INTENT))
}

/// A job's own grant, with a token: what each of its model calls presents, and the only
/// credential they may present.
pub(crate) fn require_grant(
    envelope: Option<&ProxyEnvelopePayload>,
) -> anyhow::Result<&ProxyEnvelopePayload> {
    envelope
        .filter(|envelope| !envelope.token.trim().is_empty())
        .ok_or_else(|| anyhow::anyhow!(MISSING_GRANT))
}

/// Provider-local credentials outrank AuthManager. Remove those static paths
/// so every model request, including a native helper's, resolves the live grant.
pub(crate) fn bind_provider(
    provider: &mut codex_model_provider_info::ModelProviderInfo,
) -> io::Result<()> {
    if provider.aws.is_some() || provider.is_amazon_bedrock() {
        return Err(invalid_grant(
            "job-scoped proxy authentication requires an OpenAI-compatible provider",
        ));
    }
    provider.env_key = None;
    provider.env_key_instructions = None;
    provider.experimental_bearer_token = None;
    provider.auth = None;
    provider.requires_openai_auth = true;
    if let Some(headers) = provider.http_headers.as_mut() {
        headers.retain(|name, _| !name.eq_ignore_ascii_case("authorization"));
    }
    if let Some(headers) = provider.env_http_headers.as_mut() {
        headers.retain(|name, _| !name.eq_ignore_ascii_case("authorization"));
    }
    Ok(())
}

// A proxy that predates the shared request allowance rejects the new audience
// before any request, including the routing step, can reach a provider.
const PERSISTENT_AUDIENCE: &str = "proxy-persistent";
const SUPPORT_AUDIENCE: &str = "proxy-support-subscription";
pub(crate) const SUPPORT_MARKER: &str = "support_subscription_only";
// Reserved by runtime-controller and openai-proxy-server for hosted AI.
const MANAGED_AI_CREDENTIAL: Uuid = Uuid::from_u128(0x4d414e41_4745_4441_8949_4e5354414659);

/// A subscription-only lease and its signed audience must occur together. Never
/// infer this from user metadata, the environment or a credential name.
fn audience_matches(job: &LeaseJob, scope: &GrantScope) -> bool {
    let Some(marker) = job.payload.get(SUPPORT_MARKER) else {
        return matches!(scope.aud.as_str(), "proxy" | PERSISTENT_AUDIENCE);
    };
    marker.as_bool() == Some(true)
        && scope.aud == SUPPORT_AUDIENCE
        && !scope.native_web_search
        && scope
            .credential_id
            .is_some_and(|id| !id.is_nil() && id != MANAGED_AI_CREDENTIAL)
        && scope.run_id.is_some_and(|id| !id.is_nil())
        && !scope.job_id.is_nil()
        && !scope.project_id.is_nil()
        && !scope.runtime_id.is_nil()
        && crate::jobs::is_support_subscription_turn(job)
}

// Decoding here checks consistency, not authenticity. Only the controller may
// mint a grant and only the proxy verifies its signature. Never log these fields.
#[derive(Deserialize, PartialEq, Eq)]
struct GrantScope {
    aud: String,
    iss: String,
    sub: String,
    project_id: Uuid,
    runtime_id: Uuid,
    job_id: Uuid,
    lease_attempt: i32,
    run_id: Option<Uuid>,
    credential_id: Option<Uuid>,
    #[serde(default)]
    native_web_search: bool,
    agent_handle: Option<String>,
    agent_display_name: Option<String>,
    agent_description: Option<String>,
}

#[derive(Deserialize)]
struct GrantClaims {
    #[serde(flatten)]
    scope: GrantScope,
    exp: i64,
}

struct CachedGrant {
    token: String,
    expires_at: DateTime<Utc>,
}

pub struct JobProxyAuth {
    client: Arc<ControllerClient>,
    registration: Registration,
    job_id: Uuid,
    url: Url,
    scope: GrantScope,
    cached: Mutex<CachedGrant>,
    generation: AtomicU64,
    active: Arc<AtomicBool>,
    revoked: Arc<tokio::sync::Notify>,
    cancel_signal: Option<JobCancelSignal>,
    clock: Arc<dyn Fn() -> DateTime<Utc> + Send + Sync>,
    /// Set once a renewal took search away from a job that started with it (the controller's
    /// `MANAGED_AI_NATIVE_WEB_SEARCH` went off): the job goes on, and no later run of it is
    /// offered search.
    search_withdrawn: AtomicBool,
}

impl fmt::Debug for JobProxyAuth {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("JobProxyAuth")
            .finish_non_exhaustive()
    }
}

/// Held by the parent job, never by a helper. Dropping the parent execution
/// future invalidates the shared source even if a helper retains its Arc.
pub struct JobProxyAuthGuard {
    active: Arc<AtomicBool>,
    revoked: Arc<tokio::sync::Notify>,
}

impl Drop for JobProxyAuthGuard {
    fn drop(&mut self) {
        self.active.store(false, Ordering::SeqCst);
        self.revoked.notify_waiters();
    }
}

impl JobProxyAuth {
    /// Each Codex run has its own manager. Only the job's grant can supply its credentials,
    /// even if Codex reloads stored credentials after the grant is revoked.
    pub(crate) async fn install(
        self: &Arc<Self>,
        manager: &Arc<AuthManager>,
    ) -> anyhow::Result<()> {
        manager.restrict_auth_modes(Vec::new())?;
        manager
            .set_external_auth(Arc::new(JobAuthBinding {
                grant: self.clone(),
                manager: Arc::downgrade(manager),
            }))
            .await
            .map_err(|_| anyhow::anyhow!("failed to initialize job-scoped proxy authentication"))
    }

    /// The controller's job-bound grant advertises provider-hosted retrieval, on one of the two
    /// lanes the proxy serves it on: a person's own credential, or a managed run (a run id and no
    /// credential of its own), which the controller grants only with its
    /// `MANAGED_AI_NATIVE_WEB_SEARCH` switch on. The proxy verifies the signature again, and the
    /// stored ChatGPT credential or its own `PROXY_MANAGED_NATIVE_WEB_SEARCH` switch, before
    /// running any search, and asks the controller before each managed one. A renewal that took
    /// search away leaves it off for the rest of the job.
    pub(crate) fn allows_native_web_search(&self) -> bool {
        self.scope.native_web_search
            && !self.search_withdrawn.load(Ordering::SeqCst)
            && (self.scope.credential_id.is_some() || self.scope.run_id.is_some())
    }

    /// Whether the grant lets a managed run (Instafy AI: a run id and no credential of its own)
    /// search, whose searches cost the person credits and keep to a message's allowance
    /// (`managed_web_search`). A person's own ChatGPT login searches on their own plan.
    pub(crate) fn allows_managed_web_search(&self) -> bool {
        self.allows_native_web_search()
            && self.scope.credential_id.is_none()
            && self.scope.run_id.is_some()
    }

    /// Persistent usage is counted by the proxy against this exact personal job.
    /// Renewal must preserve this audience along with the rest of the grant scope.
    pub(crate) fn allows_persistent(&self, job_id: Uuid) -> bool {
        self.scope.aud == PERSISTENT_AUDIENCE
            && self.scope.job_id == job_id
            && self.scope.credential_id.is_some()
            && self.scope.run_id.is_some()
    }

    pub(crate) fn support_subscription_job(&self) -> Option<Uuid> {
        (self.scope.aud == SUPPORT_AUDIENCE).then_some(self.job_id)
    }

    pub fn new(
        client: Arc<ControllerClient>,
        registration: &Registration,
        job: &LeaseJob,
        cancel_signal: Option<JobCancelSignal>,
    ) -> io::Result<(Arc<Self>, JobProxyAuthGuard)> {
        Self::with_clock(client, registration, job, cancel_signal, Arc::new(Utc::now))
    }

    fn with_clock(
        client: Arc<ControllerClient>,
        registration: &Registration,
        job: &LeaseJob,
        cancel_signal: Option<JobCancelSignal>,
        clock: Arc<dyn Fn() -> DateTime<Utc> + Send + Sync>,
    ) -> io::Result<(Arc<Self>, JobProxyAuthGuard)> {
        let envelope = job
            .proxy
            .as_ref()
            .ok_or_else(|| invalid_grant("job is missing its scoped proxy grant"))?;
        let (url, claims, cached) = parse_grant(envelope)?;
        if !audience_matches(job, &claims.scope)
            || claims.scope.iss != "runtime-controller"
            || claims.scope.sub
                != format!(
                    "proxy:{}:{}",
                    claims.scope.project_id, registration.runtime_id
                )
            || Some(claims.scope.project_id) != job.project_id
            || claims.scope.runtime_id != registration.runtime_id
            || claims.scope.job_id != job.id
            || claims.scope.lease_attempt != job.lease_attempts
            || claims.scope.lease_attempt <= 0
            || claims.scope.run_id != job.run_id
            || claims.scope.credential_id != job.credential_id
        {
            return Err(invalid_grant(
                "job proxy grant scope does not match its lease",
            ));
        }
        let active = Arc::new(AtomicBool::new(true));
        let revoked = Arc::new(tokio::sync::Notify::new());
        let auth = Arc::new(Self {
            client,
            registration: registration.clone(),
            job_id: job.id,
            url,
            scope: claims.scope,
            cached: Mutex::new(cached),
            generation: AtomicU64::new(0),
            active: active.clone(),
            revoked: revoked.clone(),
            cancel_signal,
            clock,
            search_withdrawn: AtomicBool::new(false),
        });
        Ok((auth, JobProxyAuthGuard { active, revoked }))
    }

    fn ensure_active(&self) -> io::Result<()> {
        if !self.active.load(Ordering::SeqCst)
            || self
                .cancel_signal
                .as_ref()
                .is_some_and(JobCancelSignal::is_canceled)
        {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "job proxy grant is no longer active",
            ));
        }
        Ok(())
    }

    /// Tells the controller, for the message's count of web searches, which the proxy asks it
    /// for before each one, that this job's routing step read the person's own words as asking
    /// for deeper research, or that this lease attempt starts over, holding none of an earlier
    /// attempt's searches. Fenced to this job's lease attempt, as a renewal is.
    pub(crate) async fn report_web_searches(
        &self,
        deeper_research: bool,
        starts_over: bool,
    ) -> anyhow::Result<()> {
        self.ensure_active()?;
        self.client
            .report_web_searches(
                &self.registration,
                self.job_id,
                self.scope.lease_attempt,
                deeper_research,
                starts_over,
            )
            .await
    }

    /// Direct HTTP workers use the same renewable source as native Codex.
    pub async fn token(&self) -> io::Result<String> {
        self.current_auth(false).await?.get_token()
    }

    /// An isolated child cannot renew. Mint its bounded capability immediately
    /// before spawn instead of handing it a nearly-expired cached grant.
    pub async fn fresh_token(&self) -> io::Result<String> {
        self.current_auth(true).await?.get_token()
    }

    async fn while_active<T>(&self, future: impl std::future::Future<Output = T>) -> io::Result<T> {
        let revoked = self.revoked.notified();
        tokio::pin!(revoked);
        revoked.as_mut().enable();
        self.ensure_active()?;
        let cancelled = async {
            match &self.cancel_signal {
                Some(signal) => signal.cancelled().await,
                None => std::future::pending::<()>().await,
            }
        };
        tokio::select! {
            biased;
            _ = revoked => Err(io::Error::new(io::ErrorKind::PermissionDenied, "job proxy grant is no longer active")),
            _ = cancelled => Err(io::Error::new(io::ErrorKind::PermissionDenied, "job proxy grant is no longer active")),
            result = future => Ok(result),
        }
    }

    async fn current_auth(&self, force_refresh: bool) -> io::Result<CodexAuth> {
        self.ensure_active()?;
        // Overlapping refresh callbacks share a renewal. AuthManager may
        // serialize callbacks before reaching us; each Codex request still has
        // its own bounded UnauthorizedRecovery, not a global helper retry cap.
        let observed_generation = self.generation.load(Ordering::SeqCst);
        let mut cached = self.while_active(self.cached.lock()).await?;
        self.ensure_active()?;
        let now = (self.clock)();
        let needs_refresh = cached.expires_at
            <= now + chrono::Duration::seconds(REFRESH_MARGIN_SECONDS)
            || (force_refresh && observed_generation == self.generation.load(Ordering::SeqCst));
        if needs_refresh {
            let renewal = self.client.renew_job_proxy_token(
                &self.registration,
                self.job_id,
                self.scope.lease_attempt,
            );
            let refreshed = self.while_active(renewal).await?;
            self.ensure_active()?;
            let replacement = refreshed
                .map_err(|error| io::Error::other(error.to_string()))
                .and_then(|envelope| {
                    let (url, mut claims, grant) = parse_grant(&envelope)?;
                    // Search is the one part of the boundary a renewal may change, and only
                    // to off. A grant renewed without it (the controller's switch went off)
                    // keeps the job running: the proxy answers its later searches as not run.
                    // A rolling controller upgrade may first advertise search on renewal: the
                    // job keeps its initial tool policy (off).
                    let withdrawn = self.scope.native_web_search && !claims.scope.native_web_search;
                    if self.scope.aud != SUPPORT_AUDIENCE {
                        claims.scope.native_web_search = self.scope.native_web_search;
                    }
                    if url != self.url || claims.scope != self.scope {
                        return Err(invalid_grant(
                            "renewed job proxy grant changed its boundary",
                        ));
                    }
                    if grant.expires_at <= (self.clock)() {
                        return Err(invalid_grant("renewed job proxy grant is expired"));
                    }
                    Ok((grant, withdrawn))
                });
            match replacement {
                Ok((grant, withdrawn)) => {
                    *cached = grant;
                    self.generation.fetch_add(1, Ordering::SeqCst);
                    if withdrawn && !self.search_withdrawn.swap(true, Ordering::SeqCst) {
                        tracing::info!(
                            job_id = %self.job_id,
                            "the renewed proxy grant has no web search: the job goes on, and its later searches are not run"
                        );
                    }
                }
                Err(error) => {
                    // A failed renewal must not fall back to an older cached
                    // key or independently retry from every native helper.
                    self.active.store(false, Ordering::SeqCst);
                    self.revoked.notify_waiters();
                    cached.token.clear();
                    if let Some(signal) = &self.cancel_signal {
                        signal.cancel();
                    }
                    return Err(error);
                }
            }
        }
        self.ensure_active()?;
        if cached.expires_at <= (self.clock)() {
            return Err(invalid_grant("job proxy grant is expired"));
        }
        Ok(CodexAuth::from_api_key(&cached.token))
    }
}

/// Codex retains cached credentials on external provider errors. A failed grant renewal or
/// lost lease invalidates the old token immediately. Evict it from this manager as well as
/// the job's cache. The manager owns this binding, so the back reference must be weak.
struct JobAuthBinding {
    grant: Arc<JobProxyAuth>,
    manager: Weak<AuthManager>,
}

impl ExternalAuth for JobAuthBinding {
    fn resolve(&self) -> ExternalAuthFuture<'_, CodexAuth> {
        self.grant.resolve()
    }

    fn refresh(&self, context: ExternalAuthRefreshContext) -> ExternalAuthFuture<'_, CodexAuth> {
        self.grant.refresh(context)
    }

    fn classify_error(&self, error: io::Error) -> RefreshTokenError {
        if let Some(manager) = self.manager.upgrade() {
            manager.clear_external_auth();
        }
        RefreshTokenError::Transient(error)
    }
}

impl ExternalAuth for JobProxyAuth {
    fn resolve(&self) -> ExternalAuthFuture<'_, CodexAuth> {
        Box::pin(self.current_auth(false))
    }

    fn refresh(&self, _context: ExternalAuthRefreshContext) -> ExternalAuthFuture<'_, CodexAuth> {
        Box::pin(self.current_auth(true))
    }
}

fn invalid_grant(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

fn parse_grant(envelope: &ProxyEnvelopePayload) -> io::Result<(Url, GrantClaims, CachedGrant)> {
    if envelope.token.len() > 16 * 1024 {
        return Err(invalid_grant("invalid job proxy grant"));
    }
    let url = Url::parse(&envelope.url).map_err(|_| invalid_grant("invalid job proxy URL"))?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(invalid_grant("invalid job proxy URL"));
    }
    let expires_at = envelope
        .expires_at
        .as_deref()
        .and_then(|value| DateTime::parse_from_rfc3339(value).ok())
        .map(|value| value.with_timezone(&Utc))
        .ok_or_else(|| invalid_grant("job proxy grant is missing a valid expiry"))?;
    let mut parts = envelope.token.split('.');
    let header = parts.next().unwrap_or_default();
    let payload = parts.next().unwrap_or_default();
    let signature = parts.next().unwrap_or_default();
    if header.is_empty() || payload.is_empty() || signature.is_empty() || parts.next().is_some() {
        return Err(invalid_grant("invalid job proxy grant"));
    }
    let claims: GrantClaims = URL_SAFE_NO_PAD
        .decode(payload)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .ok_or_else(|| invalid_grant("invalid job proxy grant"))?;
    if claims.exp != expires_at.timestamp() {
        return Err(invalid_grant(
            "job proxy grant expiry does not match its token",
        ));
    }
    // JWT exp has whole-second precision; never use envelope fractional seconds
    // to extend the usable lifetime of the signed token.
    let expires_at = DateTime::from_timestamp(claims.exp, 0)
        .ok_or_else(|| invalid_grant("invalid job proxy grant expiry"))?;
    Ok((
        url,
        claims,
        CachedGrant {
            token: envelope.token.clone(),
            expires_at,
        },
    ))
}

/// `job`'s grant as the controller would sign it (no signature is checked here), with
/// `native_web_search` as given, for tests elsewhere in the crate. Nothing renews it. Keep the
/// guard for as long as the grant is used.
#[cfg(test)]
pub(crate) fn granted_for_test(
    job: &mut LeaseJob,
    native_web_search: bool,
) -> (Arc<JobProxyAuth>, JobProxyAuthGuard) {
    let (client, registration) = crate::controller::proxy_test_client(
        Url::parse("http://127.0.0.1:9").expect("an inert controller address"),
    );
    job.proxy = Some(inert_grant_for_test(
        job,
        registration.runtime_id,
        native_web_search,
    ));
    JobProxyAuth::with_clock(
        Arc::new(client),
        &registration,
        job,
        None,
        Arc::new(Utc::now),
    )
    .expect("the job's grant")
}

/// The envelope of `job`'s grant on the runtime `runtime_id`, shaped as the controller signs one
/// for that job and lease, for tests elsewhere in the crate. It is inert and unsigned: the
/// runtime reads a grant's claims for consistency, never its signature, and the address is
/// reserved, so it reaches no model or proxy.
#[cfg(test)]
pub(crate) fn inert_grant_for_test(
    job: &LeaseJob,
    runtime_id: Uuid,
    native_web_search: bool,
) -> ProxyEnvelopePayload {
    inert_grant_with_audience(job, runtime_id, native_web_search, "proxy")
}

#[cfg(test)]
pub(crate) fn inert_grant_with_audience(
    job: &LeaseJob,
    runtime_id: Uuid,
    native_web_search: bool,
    audience: &str,
) -> ProxyEnvelopePayload {
    let expires = Utc::now() + chrono::Duration::seconds(1800);
    let payload = serde_json::json!({
        "aud": audience,
        "iss": "runtime-controller",
        "sub": format!(
            "proxy:{}:{runtime_id}",
            job.project_id.expect("a job of a space")
        ),
        "project_id": job.project_id,
        "runtime_id": runtime_id,
        "job_id": job.id,
        "lease_attempt": job.lease_attempts,
        "run_id": job.run_id,
        "credential_id": job.credential_id,
        "native_web_search": native_web_search,
        "exp": expires.timestamp(),
    });
    ProxyEnvelopePayload {
        url: "https://proxy.example.invalid/v1".into(),
        token: format!(
            "e30.{}.inert-test-signature",
            URL_SAFE_NO_PAD.encode(serde_json::to_vec(&payload).expect("claims"))
        ),
        expires_at: Some(expires.to_rfc3339()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex as StdMutex;
    use std::time::Duration;

    use axum::body::Bytes;
    use axum::extract::{Path, State};
    use axum::http::{HeaderMap, StatusCode};
    use axum::response::IntoResponse;
    use axum::routing::post;
    use codex_login::ExternalAuthRefreshReason;
    use serde_json::{Value, json};
    use tokio::sync::Notify;

    use crate::controller::proxy_test_client;

    struct MockController {
        reply: StdMutex<(StatusCode, Value)>,
        requests: StdMutex<Vec<(String, String, Value)>>,
        probe_headers: StdMutex<Vec<String>>,
        hold: AtomicBool,
        started: Notify,
        release: Notify,
    }

    async fn renew(
        State(mock): State<Arc<MockController>>,
        Path(job_id): Path<String>,
        headers: HeaderMap,
        body: Bytes,
    ) -> axum::response::Response {
        mock.requests.lock().unwrap().push((
            job_id,
            headers["authorization"].to_str().unwrap().to_owned(),
            serde_json::from_slice(&body).unwrap(),
        ));
        mock.started.notify_one();
        if mock.hold.load(Ordering::SeqCst) {
            mock.release.notified().await;
        }
        // Give simultaneously-polled helper futures a real in-flight request
        // to coalesce around, without model calls or wall-clock TTL waits.
        tokio::time::sleep(Duration::from_millis(10)).await;
        let (status, body) = mock.reply.lock().unwrap().clone();
        (status, axum::Json(body)).into_response()
    }

    async fn auth_header_probe(
        State(mock): State<Arc<MockController>>,
        headers: HeaderMap,
    ) -> StatusCode {
        let bearer = headers["authorization"].to_str().unwrap().to_owned();
        mock.probe_headers.lock().unwrap().push(bearer.clone());
        let reply = mock.reply.lock().unwrap();
        if reply.1["token"]
            .as_str()
            .map(|token| format!("Bearer {token}"))
            == Some(bearer)
        {
            StatusCode::OK
        } else {
            StatusCode::UNAUTHORIZED
        }
    }

    struct Fixture {
        auth: Arc<JobProxyAuth>,
        guard: Option<JobProxyAuthGuard>,
        clock: Arc<StdMutex<DateTime<Utc>>>,
        mock: Arc<MockController>,
        job: LeaseJob,
        registration: Registration,
        signal: JobCancelSignal,
        server: tokio::task::JoinHandle<()>,
    }

    impl Fixture {
        async fn new() -> Self {
            Self::with_native_search(None).await
        }

        async fn with_native_search(native_search: Option<bool>) -> Self {
            Self::with_settings(native_search, "proxy").await
        }

        async fn with_settings(native_search: Option<bool>, audience: &str) -> Self {
            let mock = Arc::new(MockController {
                reply: StdMutex::new((StatusCode::OK, Value::Null)),
                requests: StdMutex::new(Vec::new()),
                probe_headers: StdMutex::new(Vec::new()),
                hold: AtomicBool::new(false),
                started: Notify::new(),
                release: Notify::new(),
            });
            let app = axum::Router::new()
                .route("/agent/jobs/:job_id/proxy-token", post(renew))
                .route("/auth-header-probe", post(auth_header_probe))
                .with_state(mock.clone());
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let base_url =
                Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
            let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
            let (client, registration) = proxy_test_client(base_url);
            let now = DateTime::from_timestamp(1_800_000_000, 0).unwrap();
            let clock = Arc::new(StdMutex::new(now));
            let mut job: LeaseJob = serde_json::from_value(json!({
                "id": Uuid::new_v4(),
                "project_id": Uuid::new_v4(),
                "run_id": Uuid::new_v4(),
                "credential_id": Uuid::new_v4(),
                "lease_attempts": 1,
            }))
            .unwrap();
            let mut initial = envelope(
                &job,
                registration.runtime_id,
                now + chrono::Duration::seconds(1800),
            );
            if audience == "proxy-support-subscription" {
                job.intent = Some("feature".to_owned());
                job.payload = json!({"support_subscription_only":true});
            }
            change_claim(&mut initial, "aud", json!(audience));
            if let Some(enabled) = native_search {
                change_claim(&mut initial, "native_web_search", json!(enabled));
            }
            job.proxy = Some(initial.clone());
            *mock.reply.lock().unwrap() = (StatusCode::OK, serde_json::to_value(initial).unwrap());
            let signal = JobCancelSignal::new();
            let (auth, guard) = JobProxyAuth::with_clock(
                Arc::new(client),
                &registration,
                &job,
                Some(signal.clone()),
                {
                    let clock = clock.clone();
                    Arc::new(move || *clock.lock().unwrap())
                },
            )
            .unwrap();
            Self {
                auth,
                guard: Some(guard),
                clock,
                mock,
                job,
                registration,
                signal,
                server,
            }
        }

        fn advance(&self, seconds: i64) {
            *self.clock.lock().unwrap() += chrono::Duration::seconds(seconds);
        }

        fn replacement(&self) -> ProxyEnvelopePayload {
            envelope(
                &self.job,
                self.registration.runtime_id,
                *self.clock.lock().unwrap() + chrono::Duration::seconds(1800),
            )
        }

        fn reply(&self, grant: ProxyEnvelopePayload) {
            *self.mock.reply.lock().unwrap() =
                (StatusCode::OK, serde_json::to_value(grant).unwrap());
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            self.server.abort();
        }
    }

    // Inert, intentionally unsigned fixture. The consistency reader is not a
    // signature verifier, and these tokens never reach a model or proxy.
    fn envelope(job: &LeaseJob, runtime_id: Uuid, expires: DateTime<Utc>) -> ProxyEnvelopePayload {
        let payload = json!({
            "aud": "proxy",
            "iss": "runtime-controller",
            "sub": format!("proxy:{}:{runtime_id}", job.project_id.unwrap()),
            "project_id": job.project_id,
            "runtime_id": runtime_id,
            "job_id": job.id,
            "lease_attempt": job.lease_attempts,
            "run_id": job.run_id,
            "credential_id": job.credential_id,
            "agent_handle": "test-reviewer",
            "agent_display_name": "Test Reviewer",
            "agent_description": "Inert job proxy renewal fixture",
            "exp": expires.timestamp(),
        });
        ProxyEnvelopePayload {
            url: "https://proxy.example.invalid/v1".into(),
            token: format!(
                "e30.{}.inert-test-signature",
                URL_SAFE_NO_PAD.encode(serde_json::to_vec(&payload).unwrap())
            ),
            expires_at: Some(expires.to_rfc3339()),
        }
    }

    fn change_claim(grant: &mut ProxyEnvelopePayload, key: &str, value: Value) {
        let encoded = grant.token.split('.').nth(1).unwrap();
        let mut payload: Value =
            serde_json::from_slice(&URL_SAFE_NO_PAD.decode(encoded).unwrap()).unwrap();
        payload[key] = value;
        grant.token = format!(
            "e30.{}.inert-test-signature",
            URL_SAFE_NO_PAD.encode(serde_json::to_vec(&payload).unwrap())
        );
    }

    fn unauthorized() -> ExternalAuthRefreshContext {
        ExternalAuthRefreshContext {
            reason: ExternalAuthRefreshReason::Unauthorized,
            previous_account_id: None,
        }
    }

    #[tokio::test]
    async fn initial_grant_is_cached_and_debug_is_redacted() {
        let fixture = Fixture::new().await;
        assert_eq!(
            fixture.auth.resolve().await.unwrap().api_key(),
            Some(fixture.job.proxy.as_ref().unwrap().token.as_str())
        );
        assert_eq!(fixture.mock.requests.lock().unwrap().len(), 0);
        let debug = format!("{:?}", fixture.auth);
        assert!(!debug.contains(&fixture.job.proxy.as_ref().unwrap().token));
        assert!(!debug.contains("test-spawn-time-agent"));
        assert!(!debug.contains("proxy.example.invalid"));
    }

    #[tokio::test]
    async fn native_search_uses_only_the_job_grant_and_defaults_off() {
        let fixture = Fixture::new().await;
        assert!(!fixture.auth.allows_native_web_search());
        assert!(!fixture.auth.allows_managed_web_search());
        // Whether the job may search, and whether its searches keep to a message's allowance
        // and cost the person credits (only a managed run's: a person's own credential searches
        // on their own plan).
        for (claim, credential, run, expected, managed) in [
            // A person's own credential, as before.
            (false, true, true, false, false),
            (true, true, true, true, false),
            (true, true, false, true, false),
            // A managed run: the grant decides, on a run with no credential of its own.
            (false, false, true, false, false),
            (true, false, true, true, true),
            // A token on neither lane never searches, whatever it claims.
            (true, false, false, false, false),
        ] {
            let mut job = fixture.job.clone();
            job.payload = json!({"metadata": {"native_web_search": true, "nativeWebSearch": true}});
            if !credential {
                job.credential_id = None;
            }
            if !run {
                job.run_id = None;
            }
            let mut grant = envelope(
                &job,
                fixture.registration.runtime_id,
                *fixture.clock.lock().unwrap() + chrono::Duration::seconds(1800),
            );
            change_claim(&mut grant, "native_web_search", json!(claim));
            job.proxy = Some(grant);
            let (auth, _guard) = JobProxyAuth::with_clock(
                fixture.auth.client.clone(),
                &fixture.registration,
                &job,
                None,
                {
                    let clock = fixture.clock.clone();
                    Arc::new(move || *clock.lock().unwrap())
                },
            )
            .unwrap();
            assert_eq!(
                auth.allows_native_web_search(),
                expected,
                "claim {claim}, credential {credential}, run {run}"
            );
            assert_eq!(
                auth.allows_managed_web_search(),
                managed,
                "managed: claim {claim}, credential {credential}, run {run}"
            );
        }
    }

    #[tokio::test]
    async fn helpers_share_one_renewal_after_more_than_thirty_minutes() {
        let fixture = Fixture::new().await;
        fixture.advance(1900);
        let replacement = fixture.replacement();
        fixture.reply(replacement.clone());
        let results = futures_util::future::join_all((0..8).map(|_| fixture.auth.resolve())).await;
        for result in results {
            assert_eq!(result.unwrap().api_key(), Some(replacement.token.as_str()));
        }
        assert_eq!(
            *fixture.mock.requests.lock().unwrap(),
            [(
                fixture.job.id.to_string(),
                "Bearer test-spawn-time-agent".into(),
                json!({"lease_attempt": 1})
            )]
        );
    }

    #[tokio::test]
    async fn refreshes_before_expiry_and_coalesces_overlapping_unauthorized_callbacks() {
        let fixture = Fixture::new().await;
        fixture.advance(1740);
        let replacement = fixture.replacement();
        fixture.reply(replacement.clone());
        assert_eq!(
            fixture.auth.resolve().await.unwrap().api_key(),
            Some(replacement.token.as_str())
        );
        assert_eq!(fixture.mock.requests.lock().unwrap().len(), 1);
        fixture.advance(1);
        let next = fixture.replacement();
        fixture.reply(next.clone());
        let results =
            futures_util::future::join_all((0..8).map(|_| fixture.auth.refresh(unauthorized())))
                .await;
        for result in results {
            assert_eq!(result.unwrap().api_key(), Some(next.token.as_str()));
        }
        assert_eq!(fixture.mock.requests.lock().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn auth_manager_retries_once_with_new_grant_then_clears_shared_auth_on_rejection() {
        let fixture = Fixture::new().await;
        let manager = codex_login::AuthManager::from_auth_for_testing(CodexAuth::from_api_key(
            "inert-fallback-must-not-be-used",
        ));
        fixture.auth.install(&manager).await.unwrap();
        let helper_manager = manager.clone();
        let initial = fixture.job.proxy.as_ref().unwrap().token.clone();
        assert_eq!(
            manager.auth().await.unwrap().api_key(),
            Some(initial.as_str())
        );

        fixture.advance(1);
        let replacement = fixture.replacement();
        fixture.reply(replacement.clone());
        let probe_url = fixture
            .registration
            .lease_url
            .join("/auth-header-probe")
            .unwrap();
        let http = reqwest::Client::new();
        // This loopback service only checks inert Authorization headers. It is
        // not a model endpoint or a claim of full Codex network integration.
        let first = http
            .post(probe_url.clone())
            .bearer_auth(manager.auth().await.unwrap().get_token().unwrap())
            .send()
            .await
            .unwrap();
        assert_eq!(first.status().as_u16(), 401);
        let mut recovery = manager.unauthorized_recovery();
        assert!(recovery.has_next());
        assert_eq!(recovery.step_name(), "external_refresh");
        recovery.next().await.unwrap();
        assert!(!recovery.has_next());
        assert_eq!(recovery.unavailable_reason(), "recovery_exhausted");
        let second = http
            .post(probe_url)
            .bearer_auth(helper_manager.auth().await.unwrap().get_token().unwrap())
            .send()
            .await
            .unwrap();
        assert_eq!(second.status().as_u16(), 200);
        assert!(recovery.next().await.is_err());
        assert_eq!(fixture.mock.requests.lock().unwrap().len(), 1);
        assert_eq!(
            *fixture.mock.probe_headers.lock().unwrap(),
            [
                format!("Bearer {initial}"),
                format!("Bearer {}", replacement.token)
            ]
        );
        assert_eq!(
            manager.auth_cached().unwrap().api_key(),
            Some(replacement.token.as_str())
        );

        fixture.advance(1800);
        *fixture.mock.reply.lock().unwrap() = (
            StatusCode::CONFLICT,
            json!({"message": "inert-revoked-lease"}),
        );
        assert!(helper_manager.auth().await.is_none());
        assert!(manager.auth_cached().is_none());
        assert!(fixture.signal.is_canceled());
        assert!(fixture.auth.cached.lock().await.token.is_empty());
        assert_eq!(fixture.mock.requests.lock().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn a_revoked_job_cannot_reload_an_ambient_key_or_reuse_a_cached_grant() {
        let home = tempfile::tempdir().unwrap();
        std::fs::write(
            home.path().join("auth.json"),
            r#"{"OPENAI_API_KEY":"inert-stored-key"}"#,
        )
        .unwrap();
        let manager = AuthManager::from_auth_for_testing_with_home(
            CodexAuth::from_api_key("inert-initial-key"),
            home.path().to_owned(),
        );
        manager.reload().await;
        assert_eq!(
            manager.auth_cached().unwrap().api_key(),
            Some("inert-stored-key")
        );
        let mut fixture = Fixture::new().await;
        fixture.auth.install(&manager).await.unwrap();
        drop(fixture.guard.take());
        assert!(manager.auth().await.is_none());
        manager.reload().await;
        assert!(manager.auth_cached().is_none());
        assert!(fixture.mock.requests.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn parent_drop_and_cancellation_revoke_cached_grants_without_a_request() {
        for cancel in [false, true] {
            let mut fixture = Fixture::new().await;
            let helper = fixture.auth.clone();
            if cancel {
                fixture.signal.cancel();
            } else {
                drop(fixture.guard.take());
            }
            assert_eq!(
                helper.resolve().await.unwrap_err().kind(),
                io::ErrorKind::PermissionDenied
            );
            assert!(helper.refresh(unauthorized()).await.is_err());
            assert_eq!(fixture.mock.requests.lock().unwrap().len(), 0);
        }
    }

    #[tokio::test]
    async fn cancellation_or_parent_drop_during_renewal_cannot_install_a_new_grant() {
        for cancel in [false, true] {
            let mut fixture = Fixture::new().await;
            fixture.advance(1900);
            let replacement = fixture.replacement();
            fixture.reply(replacement.clone());
            fixture.mock.hold.store(true, Ordering::SeqCst);
            let pending = {
                let helper = fixture.auth.clone();
                tokio::spawn(async move { helper.resolve().await })
            };
            fixture.mock.started.notified().await;
            if cancel {
                fixture.signal.cancel();
            } else {
                drop(fixture.guard.take());
            }
            assert!(
                tokio::time::timeout(Duration::from_millis(250), pending)
                    .await
                    .expect("revocation must cancel an in-flight renewal without its response")
                    .unwrap()
                    .is_err()
            );
            fixture.mock.release.notify_one();
            assert!(fixture.auth.resolve().await.is_err());
            assert_ne!(fixture.auth.cached.lock().await.token, replacement.token);
            assert_eq!(fixture.mock.requests.lock().unwrap().len(), 1);
        }
    }

    #[tokio::test]
    async fn controller_rejection_clears_grant_and_cancels_all_helpers() {
        for status in [
            StatusCode::CONFLICT,
            StatusCode::NOT_FOUND,
            StatusCode::SERVICE_UNAVAILABLE,
        ] {
            let fixture = Fixture::new().await;
            fixture.advance(1740);
            *fixture.mock.reply.lock().unwrap() =
                (status, json!({"message": "never-log-this-token-body"}));
            let error = fixture.auth.resolve().await.unwrap_err();
            assert!(!format!("{error:?} {error}").contains("never-log-this"));
            assert!(fixture.signal.is_canceled());
            assert!(fixture.auth.cached.lock().await.token.is_empty());
            assert!(fixture.auth.resolve().await.is_err());
            assert!(fixture.auth.refresh(unauthorized()).await.is_err());
            assert_eq!(fixture.mock.requests.lock().unwrap().len(), 1);
        }
    }

    #[tokio::test]
    async fn renewal_rejects_scope_identity_and_url_changes() {
        for key in [
            "aud",
            "iss",
            "sub",
            "project_id",
            "runtime_id",
            "job_id",
            "lease_attempt",
            "run_id",
            "credential_id",
            "agent_handle",
            "agent_display_name",
            "agent_description",
            "url",
        ] {
            let fixture = Fixture::new().await;
            fixture.advance(1740);
            let mut replacement = fixture.replacement();
            if key == "url" {
                replacement.url = "https://different.example.invalid/v1".into();
            } else if key == "lease_attempt" {
                change_claim(&mut replacement, key, json!(2));
            } else {
                change_claim(&mut replacement, key, json!(Uuid::new_v4().to_string()));
            }
            fixture.reply(replacement);
            assert!(
                fixture.auth.resolve().await.is_err(),
                "accepted changed {key}"
            );
            assert!(fixture.signal.is_canceled());
        }
    }

    #[tokio::test]
    async fn support_subscription_renewal_refuses_a_downgrade_or_search() {
        let valid = Fixture::with_settings(Some(false), "proxy-support-subscription").await;
        valid.advance(1740);
        let mut renewal = valid.replacement();
        change_claim(&mut renewal, "aud", json!("proxy-support-subscription"));
        valid.reply(renewal);
        assert!(valid.auth.resolve().await.is_ok());
        assert!(!valid.auth.allows_native_web_search());
        assert!(!valid.auth.allows_persistent(valid.job.id));
        assert_eq!(valid.auth.support_subscription_job(), Some(valid.job.id));

        for (field, value) in [
            ("aud", json!("proxy")),
            ("aud", json!("proxy-persistent")),
            ("native_web_search", json!(true)),
        ] {
            let fixture = Fixture::with_settings(None, "proxy-support-subscription").await;
            fixture.advance(1740);
            let mut renewal = fixture.replacement();
            change_claim(&mut renewal, "aud", json!("proxy-support-subscription"));
            change_claim(&mut renewal, field, value);
            fixture.reply(renewal);
            assert!(fixture.auth.resolve().await.is_err());
            assert!(fixture.signal.is_canceled());
        }
    }

    #[tokio::test]
    async fn persistent_audience_cannot_be_added_or_dropped_at_renewal() {
        for (initial, changed) in [("proxy", "proxy-persistent"), ("proxy-persistent", "proxy")] {
            let fixture = Fixture::with_settings(None, initial).await;
            assert_eq!(
                fixture.auth.allows_persistent(fixture.job.id),
                initial == "proxy-persistent"
            );
            assert!(!fixture.auth.allows_persistent(Uuid::new_v4()));
            fixture.advance(1740);
            let mut replacement = fixture.replacement();
            change_claim(&mut replacement, "aud", json!(changed));
            fixture.reply(replacement);
            assert!(fixture.auth.resolve().await.is_err());
            assert!(fixture.signal.is_canceled());
        }
    }

    /// A renewal never turns search on for a job that started without it (a rolling controller
    /// upgrade), and a renewal that takes it away (the controller's switch went off) keeps the
    /// job running: it is not cancelled, its renewed grant is used, and no later run of it is
    /// offered search.
    #[tokio::test]
    async fn renewal_keeps_the_job_running_when_search_is_taken_away() {
        for (initial, renewed, searches_after) in [
            (None, true, false),
            (Some(false), true, false),
            (Some(true), true, true),
            (Some(true), false, false),
        ] {
            let fixture = Fixture::with_native_search(initial).await;
            assert_eq!(
                fixture.auth.allows_native_web_search(),
                initial.unwrap_or(false)
            );
            fixture.advance(1740);
            let mut replacement = fixture.replacement();
            change_claim(&mut replacement, "native_web_search", json!(renewed));
            fixture.reply(replacement.clone());
            let renewed_auth = fixture
                .auth
                .resolve()
                .await
                .expect("the job keeps its grant");
            assert_eq!(
                renewed_auth.get_token().unwrap(),
                replacement.token,
                "the renewed grant is the one used"
            );
            assert_eq!(fixture.auth.allows_native_web_search(), searches_after);
            assert!(!fixture.signal.is_canceled(), "{initial:?} -> {renewed}");
        }
    }

    #[tokio::test]
    async fn renewal_rejects_missing_invalid_and_expired_expiry() {
        for invalid in ["missing", "invalid", "expired", "mismatch"] {
            let fixture = Fixture::new().await;
            fixture.advance(1900);
            let mut replacement = fixture.replacement();
            match invalid {
                "missing" => replacement.expires_at = None,
                "invalid" => replacement.expires_at = Some("not-a-time".into()),
                "expired" => replacement = fixture.job.proxy.as_ref().unwrap().clone(),
                "mismatch" => change_claim(&mut replacement, "exp", json!(1)),
                _ => unreachable!(),
            }
            fixture.reply(replacement);
            assert!(
                fixture.auth.resolve().await.is_err(),
                "accepted {invalid} expiry"
            );
            assert!(fixture.signal.is_canceled());
        }
    }

    #[tokio::test]
    async fn initial_grant_must_be_job_scoped() {
        let fixture = Fixture::new().await;
        for field in [
            "project",
            "runtime",
            "job",
            "attempt",
            "run",
            "credential",
            "missing",
        ] {
            let mut job = fixture.job.clone();
            let mut registration = fixture.registration.clone();
            match field {
                "project" => job.project_id = Some(Uuid::new_v4()),
                "runtime" => registration.runtime_id = Uuid::new_v4(),
                "job" => job.id = Uuid::new_v4(),
                "attempt" => job.lease_attempts += 1,
                "run" => job.run_id = Some(Uuid::new_v4()),
                "credential" => job.credential_id = Some(Uuid::new_v4()),
                "missing" => {
                    registration.proxy = job.proxy.take();
                }
                _ => unreachable!(),
            }
            assert!(
                JobProxyAuth::new(fixture.auth.client.clone(), &registration, &job, None).is_err()
            );
        }
    }

    fn unleased_job(intent: Option<&str>, engine: Option<&str>) -> LeaseJob {
        serde_json::from_value(json!({
            "id": Uuid::new_v4(),
            "project_id": Uuid::new_v4(),
            "intent": intent,
            "engine": engine,
            "lease_attempts": 1,
        }))
        .unwrap()
    }

    /// Every job that can reach a model needs a grant of its own: one with no intent, or any
    /// intent but a terminal command's, as the controller's dispatch counts them. A local-engine
    /// turn never reaches the proxy, and a terminal command runs without a model.
    #[test]
    fn only_a_local_engine_turn_or_a_terminal_command_runs_without_a_grant() {
        for intent in [None, Some(""), Some("feature"), Some("multi_agent_plan")] {
            assert!(needs_grant(&unleased_job(intent, None)), "{intent:?}");
        }
        for intent in ["terminal_command", " Terminal_Command "] {
            assert!(!needs_grant(&unleased_job(Some(intent), None)), "{intent}");
        }
        assert!(!needs_grant(&unleased_job(
            Some("feature"),
            Some("claude-code")
        )));
    }

    #[test]
    fn a_grant_without_a_token_is_no_grant() {
        let refusal = |grant: Option<&ProxyEnvelopePayload>| {
            require_grant(grant)
                .err()
                .expect("no grant to present")
                .to_string()
        };
        assert_eq!(refusal(None), MISSING_GRANT);
        let mut grant = ProxyEnvelopePayload {
            url: "https://proxy.example.invalid".into(),
            token: " \n".into(),
            expires_at: None,
        };
        assert_eq!(refusal(Some(&grant)), MISSING_GRANT);
        grant.token = "inert-grant".into();
        assert_eq!(require_grant(Some(&grant)).unwrap().token, "inert-grant");
    }

    /// The check behind `RuntimeAgent::handle_job`'s: whatever runs a model job that came
    /// without its grant gets an error, not a turn on whatever key the runtime's environment or
    /// its Codex home holds.
    #[tokio::test]
    async fn a_model_job_without_its_grant_gets_no_proxy_authentication() {
        let (client, registration) =
            proxy_test_client(Url::parse("http://127.0.0.1:9").expect("an inert address"));
        let client = Arc::new(client);
        assert!(registration.proxy.is_none());
        let mut job = unleased_job(None, None);
        let error = for_job(client.clone(), &registration, &job, None)
            .err()
            .expect("a model job needs its grant");
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);

        // A terminal command runs without one, as before.
        job.intent = Some("terminal_command".into());
        let (auth, guard) = for_job(client.clone(), &registration, &job, None).unwrap();
        assert!(auth.is_none() && guard.is_none());

        // A model job with its own grant presents it.
        job.intent = Some("feature".into());
        job.proxy = Some(inert_grant_for_test(&job, registration.runtime_id, false));
        let (auth, guard) = for_job(client, &registration, &job, None).unwrap();
        assert!(auth.is_some() && guard.is_some());
    }

    /// The controller signs a terminal command's token already expired. A runtime whose
    /// registration has an envelope takes that job's as it is, and asks for no other: the command
    /// presents it nowhere.
    #[tokio::test]
    async fn a_terminal_command_runs_with_the_expired_token_it_comes_with() {
        let fixture = Fixture::new().await;
        let mut registration = fixture.registration.clone();
        registration.proxy = fixture.job.proxy.clone();
        let mut job = fixture.job.clone();
        job.intent = Some("terminal_command".into());
        job.credential_id = None;
        job.proxy = Some(envelope(
            &job,
            registration.runtime_id,
            DateTime::UNIX_EPOCH,
        ));
        let (auth, guard) = for_job(fixture.auth.client.clone(), &registration, &job, None)
            .expect("the command's envelope");
        assert!(auth.is_some() && guard.is_some());
        assert!(fixture.mock.requests.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn direct_request_scope_uses_the_renewed_grant_and_does_not_leak_to_other_jobs() {
        let fixture = Fixture::new().await;
        fixture.advance(1900);
        let replacement = fixture.replacement();
        fixture.reply(replacement.clone());
        assert!(current().is_none());
        let token = scope(Some(fixture.auth.clone()), async {
            current().expect("job scope").token().await.unwrap()
        })
        .await;
        assert_eq!(token, replacement.token);
        assert!(current().is_none());
        fixture.signal.cancel();
        assert!(
            scope(Some(fixture.auth.clone()), async {
                current().unwrap().token().await
            })
            .await
            .is_err()
        );
    }

    #[tokio::test]
    async fn isolated_child_gets_a_fresh_grant_even_before_the_refresh_margin() {
        let fixture = Fixture::new().await;
        fixture.advance(1200);
        let replacement = fixture.replacement();
        fixture.reply(replacement.clone());
        assert_eq!(
            fixture.auth.token().await.unwrap(),
            fixture.job.proxy.as_ref().unwrap().token
        );
        assert_eq!(fixture.mock.requests.lock().unwrap().len(), 0);
        assert_eq!(fixture.auth.fresh_token().await.unwrap(), replacement.token);
        assert_eq!(fixture.mock.requests.lock().unwrap().len(), 1);
    }

    #[test]
    fn job_proxy_auth_removes_static_provider_credentials_without_changing_route() {
        let mut provider: codex_model_provider_info::ModelProviderInfo = serde_json::from_value(json!({
            "name": "instafy-proxy", "base_url": "https://proxy.example.invalid/v1",
            "env_key": "INERT_STATIC_PROXY_TOKEN", "experimental_bearer_token": "inert-stale-token",
            "auth": {"command": "must-never-run"},
            "http_headers": {"aUtHoRiZaTiOn": "Bearer inert-stale-token", "x-test": "preserve"},
            "env_http_headers": {"AUTHORIZATION": "INERT_STATIC_PROXY_TOKEN"}
        })).unwrap();
        bind_provider(&mut provider).unwrap();
        provider.validate().unwrap();
        assert!(provider.api_key().unwrap().is_none());
        assert!(provider.experimental_bearer_token.is_none());
        assert!(provider.auth.is_none());
        assert!(provider.requires_openai_auth);
        let api_provider = provider.to_api_provider(None).unwrap();
        assert_eq!(api_provider.base_url, "https://proxy.example.invalid/v1");
        assert!(!api_provider.headers.contains_key("authorization"));
        assert_eq!(api_provider.headers.get("x-test").unwrap(), "preserve");
    }
}
