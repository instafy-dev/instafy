use std::str::FromStr;

use axum::extract::Path;
use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map as JsonMap, Value as JsonValue};
use tokio_postgres::Transaction;
use tracing::{info, instrument, warn};
use uuid::Uuid;

use crate::agent::{
    ensure_agent_token_matches_runtime_lease_for_stop, extract_agent_token,
    verify_agent_token_with_scopes, TokenContext,
};
use crate::auth::{authenticate_request, RequestContext};
use crate::tunnels::revoke_tunnels_for_scope;
use crate::typed_sql::typed;
use crate::{
    bad_request, ensure_project_write_access, forbidden, internal_error, load_project_record,
    not_found, publish_controller_event, unauthorized, ApiError, AppState,
};

use super::db::{
    fetch_runtime_for_update, fetch_runtime_lease_for_update, mark_runtime_lease_released,
    record_runtime_event, release_origin_instances_for_runtime, RuntimeDetails,
};
use super::pre_stop_flush::{FlushPolicy, FlushResume, FlushSummary};
use super::provider::{
    call_provider_endpoint, lock_and_load_authoritative_provider_config, ProviderReleaseRequest,
    RUNTIME_PROVIDER_RELEASE_TIMEOUT,
};

#[derive(Debug, Deserialize)]
pub(crate) struct RuntimeStopPayload {
    pub(crate) runtime_id: String,
    pub(crate) reason: Option<String>,
    #[serde(default)]
    pub(crate) skip_if_active_jobs: bool,
    /// Require proof of an earlier provider acknowledgement when retrying an
    /// already-terminal runtime. Active provider-managed generations are
    /// always fenced and acknowledged before their lease is released.
    #[serde(default)]
    pub(crate) require_provider_release: bool,
    pub(crate) expected_project_id: Option<String>,
    pub(crate) expected_provider: Option<String>,
    pub(crate) expected_display_name: Option<String>,
    /// The runtime lease generation the caller means to stop. A stop of any
    /// other generation (one a later start created, perhaps on another node)
    /// is skipped as `runtime_lease_mismatch` before anything is flushed or
    /// fenced.
    #[serde(default)]
    pub(crate) expected_lease_id: Option<String>,
}

#[derive(Debug, Eq, PartialEq, Serialize)]
pub(crate) struct RuntimeStopResponse {
    pub(crate) ok: bool,
    pub(crate) status_changed: bool,
    pub(crate) provider_release_attempted: bool,
    pub(crate) provider_release_succeeded: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) skip_reason: Option<String>,
    /// What the stop did to keep the workspace's work (see
    /// [`FlushSummary`]). Every stop path of this controller sets it; a
    /// response without it comes from a controller that predates the flush.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) flush: Option<FlushSummary>,
}

#[derive(Debug, Default, Eq, PartialEq)]
struct ProviderReleaseOutcome {
    attempted: bool,
    succeeded: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct StopOptions {
    pub(crate) source: &'static str,
    pub(crate) reason: Option<String>,
    pub(crate) skip_if_active_jobs: bool,
    pub(crate) require_idle_timeout: bool,
    /// Only set after the exact provider lease generation acknowledged release.
    pub(crate) allow_cleanup_pending_release: bool,
    pub(crate) expected_identity: Option<RuntimeIdentityExpectation>,
}

#[derive(Debug, Clone)]
pub(crate) struct RuntimeIdentityExpectation {
    pub(crate) project_id: Option<Uuid>,
    pub(crate) provider: Option<String>,
    pub(crate) display_name: Option<String>,
    /// The runtime's active lease generation.
    pub(crate) lease_id: Option<Uuid>,
}

/// Where a stop comes from when the pool-retirement drain makes it. Only
/// this stop runs while this controller is fenced for retirement.
pub(crate) const DRAIN_STOP_SOURCE: &str = "pool_retirement_drain";

/// `source` of the clean-up of runtimes that have been off for a while
/// (`sweeps::cleanup_terminal_runtime_records`).
pub(super) const TERMINAL_RUNTIME_CLEANUP_SOURCE: &str = "terminal_runtime_cleanup";

/// The controller's stops of a runtime nobody seemed to use. A pre-stop
/// flush can take up to its timeout; when someone opens the space or takes
/// its workspace lease meanwhile, these stops give way to them
/// (`workspace_reopened`). A drain never does: releases never wait on a
/// space.
const STOPS_THAT_YIELD_TO_A_RETURNING_USER: [&str; 3] = [
    "idle_stop",
    "idle_reaper",
    super::ensure::RUNTIME_LIMIT_RECLAIM_STOP_REASON,
];

#[derive(Debug)]
pub(crate) struct StopOutcome {
    pub(crate) status_changed: bool,
    pub(crate) requeued_jobs: Vec<Uuid>,
    /// Only jobs that may run after this stop can request a replacement machine.
    pub(super) recovery_job_count: usize,
    pub(crate) failed_personal_browser_jobs: Vec<Uuid>,
    #[allow(dead_code)] // Only tests read it; the stop event lists the disposition's copy.
    pub(crate) failed_shared_browser_jobs: Vec<Uuid>,
    pub(crate) job_input_state_updates: Vec<crate::send_intents::JobInputStateUpdate>,
    /// The Personal and Shared Browser turns this stop failed, whose run's
    /// end, and the give-back of a managed-AI reserve such a turn left
    /// nothing for, are written once the stop commits
    /// ([`record_failed_browser_turn`]).
    pub(crate) failed_browser_turns: Vec<FailedBrowserTurn>,
    /// The local-engine turns this stop failed, whose run, Home row and
    /// failure message are written once the stop commits
    /// ([`record_failed_claude_code_turn`]).
    pub(crate) failed_claude_code_turns: Vec<FailedClaudeCodeTurn>,
    pub(crate) skip_reason: Option<String>,
    pub(crate) released_runtime_lease_id: Option<Uuid>,
}

impl StopOutcome {
    fn skipped(reason: impl Into<String>) -> Self {
        Self {
            status_changed: false,
            requeued_jobs: Vec::new(),
            recovery_job_count: 0,
            failed_personal_browser_jobs: Vec::new(),
            failed_shared_browser_jobs: Vec::new(),
            job_input_state_updates: Vec::new(),
            failed_browser_turns: Vec::new(),
            failed_claude_code_turns: Vec::new(),
            skip_reason: Some(reason.into()),
            released_runtime_lease_id: None,
        }
    }
}

/// A local-engine turn (crate::claude_code_lane) a stop of its runtime failed
/// as `claude_code_machine_stopped`. The stop's own transaction fails only its
/// job. Its run's end, its Home row and its failure message all lock its
/// conversation's row (the run's end through the deferred notification
/// trigger on `runs`), and a dispatch into that chat holds that row while it
/// waits for this runtime's: they are written once the stop has committed
/// ([`record_failed_claude_code_turn`]), so the stop never waits on a chat
/// while it holds its runtime. If that write never commits, the idle sweep
/// writes them later, while local-engine turns are on for anyone
/// (`sweeps::repair_stopped_claude_code_turns`). A Personal or Shared Browser
/// turn's run ends the same way, after the stop, through a write of its own
/// ([`FailedBrowserTurn`]).
#[derive(Clone, Debug)]
pub(crate) struct FailedClaudeCodeTurn {
    pub(crate) job_id: Uuid,
    pub(crate) project_id: Uuid,
    pub(crate) run_id: Option<Uuid>,
    pub(crate) conversation_id: Option<Uuid>,
    pub(crate) session_id: Option<Uuid>,
    pub(crate) prompt_id: Option<Uuid>,
    /// The job's payload: whose @octo ran the turn, and for whom.
    pub(crate) payload: JsonValue,
    /// The Claude Code login the turn's lease took, which its failure
    /// message names (docs/Local-Engine-Turns.md 11.19).
    pub(crate) claude_code_login_id: Option<Uuid>,
}

impl FailedClaudeCodeTurn {
    /// The turn of a failed job's row, which carries `id, project_id, run_id,
    /// conversation_id, session_id, prompt_id, payload, claude_code_login_id`.
    pub(super) fn from_job_row(row: &tokio_postgres::Row) -> Self {
        Self {
            job_id: row.get("id"),
            project_id: row.get("project_id"),
            run_id: row.get("run_id"),
            conversation_id: row.get("conversation_id"),
            session_id: row.get("session_id"),
            prompt_id: row.get("prompt_id"),
            payload: row
                .get::<_, tokio_postgres::types::Json<JsonValue>>("payload")
                .0,
            claude_code_login_id: row.get("claude_code_login_id"),
        }
    }
}

/// The browser a Personal or Shared Browser turn runs in. Either ties the
/// turn to its runtime: Personal to a device-local profile, Shared to the
/// exact page and browser process the person sees.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum BrowserTransport {
    Personal,
    Shared,
}

impl BrowserTransport {
    const ALL: [Self; 2] = [Self::Personal, Self::Shared];

    /// Its jobs' `browserTransport`, as [`BROWSER_TRANSPORT_SQL`] reads it.
    fn transport(self) -> &'static str {
        match self {
            Self::Personal => "desktop-personal",
            Self::Shared => "shared",
        }
    }

    /// What the person reads when a stop of its runtime ends such a turn:
    /// its job's error and its run's last message.
    pub(crate) fn sentence(self) -> &'static str {
        match self {
            Self::Personal => PERSONAL_BROWSER_DISCONNECTED_ERROR,
            Self::Shared => SHARED_BROWSER_DISCONNECTED_ERROR,
        }
    }

    /// The kind of the runtime event the stop records for such turns, and
    /// the `failureCode` of each one's `run.completed`.
    pub(crate) fn failure_code(self) -> &'static str {
        match self {
            Self::Personal => "personal_browser_disconnected",
            Self::Shared => "shared_browser_disconnected",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Personal => "Personal Browser",
            Self::Shared => "Shared Browser",
        }
    }

    /// The transport whose [`Self::sentence`] a stop failed a job with.
    fn of_sentence(sentence: &str) -> Option<Self> {
        Self::ALL
            .into_iter()
            .find(|transport| transport.sentence() == sentence)
    }
}

/// A Personal or Shared Browser turn a stop of its runtime failed with
/// [`BrowserTransport::sentence`]: it never moves to another runtime. The
/// stop's own transaction fails only its job. Its run's end locks its
/// conversation's row (through the deferred notification trigger on `runs`,
/// at the commit), and a dispatch into that chat holds that row while it
/// waits for this runtime's, so the run's end is written once the stop has
/// committed ([`record_failed_browser_turn`]), in a transaction that holds no
/// runtime, with the give-back of a managed-AI reserve the turn left nothing
/// for: the stop's own transaction never locks a chat, or its org's credit
/// balance, while it holds its runtime. (A steer into the turn locks its job
/// before its chat, `send_intents`, so a stop can still wait on a chat through
/// a steer it waits for.) It writes no failure message and no Home row. If
/// that write never commits, the idle sweep writes it later
/// (`sweeps::repair_stopped_browser_turns`).
#[derive(Clone, Debug)]
pub(crate) struct FailedBrowserTurn {
    pub(crate) job_id: Uuid,
    pub(crate) project_id: Uuid,
    pub(crate) run_id: Option<Uuid>,
    pub(crate) conversation_id: Option<Uuid>,
    pub(crate) session_id: Option<Uuid>,
    pub(crate) prompt_id: Option<Uuid>,
    /// The job's payload: whose turn it was, and whether it ran on Instafy AI.
    pub(crate) payload: JsonValue,
    pub(crate) transport: BrowserTransport,
}

impl FailedBrowserTurn {
    /// The turn of a job's row, which carries `id, project_id, run_id,
    /// conversation_id, session_id, prompt_id, payload`, that a stop failed as
    /// `transport`.
    fn from_job_row(row: &tokio_postgres::Row, transport: BrowserTransport) -> Self {
        Self {
            job_id: row.get("id"),
            project_id: row.get("project_id"),
            run_id: row.get("run_id"),
            conversation_id: row.get("conversation_id"),
            session_id: row.get("session_id"),
            prompt_id: row.get("prompt_id"),
            payload: row
                .get::<_, tokio_postgres::types::Json<JsonValue>>("payload")
                .0,
            transport,
        }
    }

    /// The turn of a failed job's row that also carries its `error_message`,
    /// the sentence a stop failed it with, which says which browser it ran in
    /// (`sweeps::repair_stopped_browser_turns`).
    pub(super) fn of_stopped_job_row(row: &tokio_postgres::Row) -> Option<Self> {
        let transport =
            BrowserTransport::of_sentence(row.get::<_, Option<&str>>("error_message")?)?;
        Some(Self::from_job_row(row, transport))
    }
}

impl RuntimeStopResponse {
    fn from_outcome(outcome: &StopOutcome) -> Self {
        Self {
            ok: true,
            status_changed: outcome.status_changed,
            provider_release_attempted: false,
            provider_release_succeeded: false,
            skip_reason: outcome.skip_reason.clone(),
            flush: None,
        }
    }

    pub(crate) fn with_flush(mut self, flush: FlushSummary) -> Self {
        self.flush = Some(flush);
        self
    }

    fn with_provider_release(
        mut self,
        provider_release: &ProviderReleaseOutcome,
        required: bool,
    ) -> Self {
        self.provider_release_attempted = provider_release.attempted;
        self.provider_release_succeeded = provider_release.succeeded;
        self.ok = !required || provider_release.succeeded;
        self
    }
}

// What the person reads in chat when a browser turn's machine goes away,
// beside its "Try again": plain words, never the plumbing.
pub(crate) const PERSONAL_BROWSER_DISCONNECTED_ERROR: &str =
    "Personal Browser disconnected. Reconnect the desktop app, then try again.";
pub(crate) const SHARED_BROWSER_DISCONNECTED_ERROR: &str =
    "The Shared Browser closed when its machine stopped. Open it again, then try again.";
const UNAVAILABLE_RUNTIME_INPUT_REJECTION: &str =
    "runtime stopped before active-turn input acknowledgement";

/// A job's browser transport as a runtime stop reads it: its payload's
/// `metadata.browserTransport`, or else `metadata.browser_transport`, trimmed
/// and lowercased with `_` read as `-` (`desktop_personal` is
/// `desktop-personal`), and '' for a job without one. Its `payload` is
/// `agent_jobs.payload`: a query reads it where no other table in scope has a
/// `payload` column. The partial index the idle sweep's repair of stopped
/// browser turns reads repeats it word for word
/// ([`stopped_browser_turn_predicate`]), since the planner uses such an index
/// only for a query that does.
pub(crate) const BROWSER_TRANSPORT_SQL: &str = "lower(replace(btrim(coalesce(
                 payload #>> '{metadata,browserTransport}',
                 payload #>> '{metadata,browser_transport}',
                 ''
               )), '_', '-'))";

/// The predicate of `agent_jobs_stopped_browser_turn_recovery_idx`, word for
/// word: the failed jobs of either browser, whatever failed them. The idle
/// sweep's repair (`sweeps::repair_stopped_browser_turns`) reads its turns
/// with it, and a test holds the migration that creates the index to it.
pub(super) fn stopped_browser_turn_predicate() -> String {
    format!("status = 'failed' and {BROWSER_TRANSPORT_SQL} in ('desktop-personal', 'shared')")
}

#[derive(Debug, Default)]
pub(super) struct UnavailableRuntimeJobDisposition {
    pub(super) requeued_jobs: Vec<Uuid>,
    recovery_job_count: usize,
    pub(super) failed_personal_browser_jobs: Vec<Uuid>,
    pub(super) failed_shared_browser_jobs: Vec<Uuid>,
    pub(super) job_input_state_updates: Vec<crate::send_intents::JobInputStateUpdate>,
    /// The browser turns the stop failed
    /// ([`fail_browser_jobs_for_unavailable_runtime`]), Personal first.
    pub(super) failed_browser_turns: Vec<FailedBrowserTurn>,
    /// The local-engine turns the stop failed
    /// ([`fail_claude_code_jobs_for_unavailable_runtime`]).
    pub(super) failed_claude_code_turns: Vec<FailedClaudeCodeTurn>,
}

enum StopAuth {
    Agent(TokenContext),
    User(RequestContext),
}

/// The request that asked for a stop: `/runtime/stop` or `/runtime/remove`.
#[derive(Clone, Copy)]
enum StopRequestKind {
    Stop,
    Remove,
}

/// The access check `/runtime/stop` and `/runtime/remove` make on the locked
/// runtime row. The pre-stop flush makes it too, so nobody can make the
/// origin of a runtime they may not stop flush its workspace.
async fn authorize_runtime_stop_request(
    state: &AppState,
    transaction: &Transaction<'_>,
    auth: &StopAuth,
    runtime: &RuntimeDetails,
    kind: StopRequestKind,
) -> Result<(), (StatusCode, Json<ApiError>)> {
    match auth {
        StopAuth::Agent(context) => {
            if runtime.project_id != context.project_id {
                return Err(unauthorized(match kind {
                    StopRequestKind::Stop => "agent cannot stop runtime from different project",
                    StopRequestKind::Remove => "agent cannot remove runtime from different project",
                }));
            }
            ensure_agent_token_matches_runtime_lease_for_stop(
                state,
                transaction,
                context,
                &runtime.id,
            )
            .await?;
        }
        StopAuth::User(context) => {
            // `/runtime/stop` is also the narrow provider-cleanup control
            // plane used after DELETE /projects/:id has made the project
            // inaccessible to normal users. A directly authenticated service
            // role may finish releasing that exact runtime without reopening
            // generic access to tombstoned projects. User requests retain the
            // usual project write check, and a removal always checks it.
            if matches!(kind, StopRequestKind::Remove) || !context.is_service_role {
                let project = load_project_record(transaction, &runtime.project_id).await?;
                ensure_project_write_access(transaction, &project, context, None).await?;
            }
            super::access::ensure_self_hosted_runtime_access(
                state,
                &runtime.provider,
                &runtime.capabilities,
                context.user_id,
                context.is_service_role,
            )?;
        }
    }
    Ok(())
}

/// Before a stop fences a hosted runtime, ask its origin to keep the
/// workspace's work (see [`super::pre_stop_flush`]). Planned in a short
/// transaction of its own that checks what the stop itself checks first (the
/// caller's access, a live provider-managed generation, the skip
/// preconditions), so a refused or skipped stop flushes nothing. Holds no
/// connection while the origin works, and never fails the stop.
/// `policy.owner_grant`: the controller stops the runtime on its own, so
/// without a workspace lease holder the space owner's save-only permission
/// is used. Never set for a stop a user or a runtime asked for.
async fn flush_workspace_before_stop(
    state: &AppState,
    runtime_id: &Uuid,
    options: &StopOptions,
    request: Option<(&StopAuth, StopRequestKind)>,
    policy: FlushPolicy,
    observation: Option<&StopObservation>,
) -> StopFlush {
    match plan_workspace_flush_before_stop(state, runtime_id, options, request, policy, observation)
        .await
    {
        Ok((FlushPlan::Flush(target), planned_at)) => {
            let called_origin = target.calls_origin();
            let flushed = super::pre_stop_flush::flush(state, target).await;
            StopFlush {
                summary: flushed.outcome.summary(),
                resume: flushed.resume,
                called_origin_since: called_origin.then_some(planned_at),
            }
        }
        Ok((FlushPlan::Skipped, _)) => StopFlush::from(FlushSummary::skipped()),
        Ok((FlushPlan::NotRunning, _)) => StopFlush::from(FlushSummary::not_running()),
        Err((status, body)) => {
            info!(
                runtime_id = %runtime_id,
                %status,
                error = %body.0.message,
                "no pre-stop workspace flush for this stop"
            );
            StopFlush::from(FlushSummary::failed("flush_planning_failed"))
        }
    }
}

/// What a stop's pre-stop flush did, and what undoes its save fence when the
/// stop does not happen after all.
struct StopFlush {
    summary: FlushSummary,
    resume: Option<FlushResume>,
    /// The flush asked the origin (it may have taken a while); when it was
    /// planned, by the database clock.
    called_origin_since: Option<DateTime<Utc>>,
}

impl From<FlushSummary> for StopFlush {
    fn from(summary: FlushSummary) -> Self {
        Self {
            summary,
            resume: None,
            called_origin_since: None,
        }
    }
}

impl StopFlush {
    /// The stop will not fence the runtime: let the origin take saves again.
    async fn resume_if_flushed(self, state: &AppState) -> FlushSummary {
        if let Some(resume) = self.resume {
            super::pre_stop_flush::resume(state, resume).await;
        }
        self.summary
    }

    /// After a requested stop, whatever it returned: when the runtime still
    /// runs the generation it ran (the stop was refused, skipped or failed
    /// before its quarantine), let the origin take saves again.
    async fn resume_unless_fenced(self, state: &AppState, runtime_id: &Uuid) -> FlushSummary {
        if self.resume.is_none() {
            return self.summary;
        }
        let still_running = async {
            let connection = state.pool.get().await.ok()?;
            let row = connection
                .query_opt(
                    "select r.status, l.status as lease_status
                     from runtimes r
                     join runtime_leases l on l.id = r.active_lease_id
                     where r.id = $1",
                    &[runtime_id],
                )
                .await
                .ok()??;
            Some(
                matches!(
                    row.get::<_, String>("status").as_str(),
                    "ready" | "running" | "draining"
                ) && row.get::<_, String>("lease_status") == "active",
            )
        }
        .await
        .unwrap_or(false);
        if still_running {
            self.resume_if_flushed(state).await
        } else {
            self.summary
        }
    }
}

/// Recheck the idle window under the runtime and lease locks. Another
/// project attached to this host loses its tenant lease with the parent,
/// so the owner's activity alone cannot establish idleness. Use the full
/// window for jobs and editor pings, including transactions that began
/// before the sweep and committed while a previous stop was in flight.
/// Aggregate per project so the planner can use the project index even
/// when recent jobs elsewhere would favor a scan of all job history.
pub(super) async fn periodic_idle_activity(
    client: &(impl tokio_postgres::GenericClient + Sync),
    project_id: Uuid,
    runtime_id: Uuid,
    lease_id: Option<Uuid>,
    checked_at: DateTime<Utc>,
    idle_seconds: i64,
) -> Result<bool, tokio_postgres::Error> {
    client
        .query_one(
            "with spaces as (
            select $1::uuid as project_id
            union all
            select project_id from runtime_leases
            where parent_lease_id = $2 and scope = 'tenant' and released_at is null
         )
         select exists (
            select 1 from runtime_leases
            where (id = $2 or (parent_lease_id = $2 and scope = 'tenant' and released_at is null))
              and coalesce(launched_at, requested_at) >= now() - interval '1 second' * $3
         ) or exists (
            select 1 from spaces s join project_user_activity a using (project_id)
            where a.last_active_at > now() - interval '1 second' * $3
         ) or exists (
            select 1 from spaces s join workspace_leases w using (project_id)
            where w.status = 'active' and w.expires_at > now()
              and w.acquired_at > $4 and (w.runtime_id is null or w.runtime_id = $5)
         ) or exists (
            select 1 from spaces s
            where (
                select max(greatest(j.updated_at, j.heartbeat_at, j.leased_at))
                from agent_jobs j where j.project_id = s.project_id
            ) > now() - interval '1 second' * $3
         )",
            &[
                &project_id,
                &lease_id,
                &(idle_seconds as f64),
                &checked_at,
                &runtime_id,
            ],
        )
        .await
        .map(|row| row.get(0))
}

/// Someone came back to the space after `since`: a new workspace lease this
/// runtime serves, or a user's activity ping. A reclaim also yields to
/// a Shared Browser turn or placed message queued on this exact machine.
/// Stopping it would fail that work instead of moving it to another slot.
async fn workspace_reopened_since(
    transaction: &Transaction<'_>,
    runtime: &RuntimeDetails,
    since: DateTime<Utc>,
    reclaim_idle_seconds: Option<i64>,
) -> Result<bool, (StatusCode, Json<ApiError>)> {
    let reopened: bool = transaction
        .query_one(
            &format!(
                "select exists(
                select 1
                from workspace_leases
                where project_id = $1
                  and status = 'active'
                  and expires_at > now()
                  and acquired_at > $2
                  and (runtime_id is null or runtime_id = $3)
             ) or ($4 and exists (
                select 1 from agent_jobs
                where project_id = $1 and target_runtime_id = $3
                  and status = 'queued'
                  and ({BROWSER_TRANSPORT_SQL} = 'shared'
                       or payload ->> 'required_runtime_id' = target_runtime_id::text)
             ))"
            ),
            &[
                &runtime.project_id,
                &since,
                &runtime.id,
                &reclaim_idle_seconds.is_some(),
            ],
        )
        .await
        .map_err(|error| internal_error(format!("failed to check workspace leases: {error}")))?
        .get(0);
    if reopened {
        return Ok(true);
    }
    // A missing activity table (schema lag) counts as no activity.
    let active: bool = transaction
        .query_one(
            "select to_regclass('public.project_user_activity') is not null",
            &[],
        )
        .await
        .map_err(|error| internal_error(format!("failed to check user activity: {error}")))?
        .get(0);
    if !active {
        return Ok(false);
    }
    transaction
        .query_one(
            "select exists(
                select 1
                from project_user_activity
                where project_id = $1
                  and last_active_at > $2::timestamptz - $3 * interval '1 second'
             )",
            // A ping uses its transaction start time. It can commit after
            // selection with an earlier timestamp. Use the same cutoff the
            // selector used, even after a slow flush.
            &[
                &runtime.project_id,
                &since,
                &(reclaim_idle_seconds.unwrap_or(0) as f64),
            ],
        )
        .await
        .map(|row| row.get(0))
        .map_err(|error| internal_error(format!("failed to check user activity: {error}")))
}

/// What the stop's flush planning found.
enum FlushPlan {
    Flush(super::pre_stop_flush::PreStopFlushTarget),
    /// The stop itself is skipped (identity, lease generation or active
    /// jobs), so nothing is flushed.
    Skipped,
    /// No live provider-managed generation with an online hosted origin.
    NotRunning,
}

async fn plan_workspace_flush_before_stop(
    state: &AppState,
    runtime_id: &Uuid,
    options: &StopOptions,
    request: Option<(&StopAuth, StopRequestKind)>,
    policy: FlushPolicy,
    observation: Option<&StopObservation>,
) -> Result<(FlushPlan, DateTime<Utc>), (StatusCode, Json<ApiError>)> {
    let mut connection = state.pool.get().await.map_err(|error| {
        internal_error(format!("failed to get flush planning connection: {error}"))
    })?;
    let transaction = connection.transaction().await.map_err(|error| {
        internal_error(format!(
            "failed to start flush planning transaction: {error}"
        ))
    })?;
    let runtime = fetch_runtime_for_update(&transaction, runtime_id).await?;
    if let Some((auth, kind)) = request {
        authorize_runtime_stop_request(state, &transaction, auth, &runtime, kind).await?;
    }
    let planned_at: DateTime<Utc> = transaction
        .query_one("select clock_timestamp()", &[])
        .await
        .map_err(|error| internal_error(format!("failed to read the clock: {error}")))?
        .get(0);
    let live = matches!(runtime.status.as_str(), "ready" | "running" | "draining");
    let stale_observation = match observation {
        Some(observed) => !observed.still_current(&transaction, &runtime).await?,
        None => false,
    };
    let plan = if stale_observation
        || options.spares_private_runtime(state, &runtime)
        || preflight_runtime_stop(&transaction, &runtime, options)
            .await?
            .is_some()
    {
        FlushPlan::Skipped
    } else {
        match runtime.active_lease_id {
            Some(lease_id) if live && runtime_requires_provider_release(state, &runtime) => {
                let lease = fetch_runtime_lease_for_update(&transaction, &lease_id).await?;
                if lease.status != "active" || lease.released_at.is_some() {
                    FlushPlan::NotRunning
                } else {
                    super::pre_stop_flush::find_target(
                        state,
                        &transaction,
                        &runtime,
                        &lease_id,
                        policy,
                    )
                    .await?
                    .map_or(FlushPlan::NotRunning, FlushPlan::Flush)
                }
            }
            _ => FlushPlan::NotRunning,
        }
    };
    transaction.rollback().await.map_err(|error| {
        internal_error(format!("failed to end flush planning transaction: {error}"))
    })?;
    Ok((plan, planned_at))
}

#[derive(Debug)]
pub(super) struct SafeRuntimeStop {
    pub(super) runtime: RuntimeDetails,
    pub(super) outcome: StopOutcome,
    pub(super) flush: FlushSummary,
}

async fn runtime_has_active_hosted_jobs(
    transaction: &Transaction<'_>,
    runtime_id: &Uuid,
) -> Result<bool, (StatusCode, Json<ApiError>)> {
    transaction
        .query_one(
            &format!(
                "select exists(
                    select 1
                    from agent_jobs
                    where leased_by_runtime_id = $1
                      and status = 'leased'
                      and (lease_expires_at is null or lease_expires_at > now())
                      and {BROWSER_TRANSPORT_SQL} <> 'desktop-personal'
                )"
            ),
            &[runtime_id],
        )
        .await
        .map(|row| row.get(0))
        .map_err(|error| internal_error(format!("failed to check active jobs: {error}")))
}

/// The reason the runtime agent gives when it stops its own runtime on its way
/// out (`stop_runtime(.., "agent_shutdown")`).
const AGENT_SHUTDOWN_STOP_REASON: &str = "agent_shutdown";

/// What a quarantine did: the job input updates to publish, the browser and
/// local-engine turns it failed, whose ends are written once it commits, and
/// the reason of an earlier stop that had already quarantined the lease,
/// which this stop keeps (see [`quarantine_runtime_for_provider_release`]).
struct Quarantine {
    job_input_state_updates: Vec<crate::send_intents::JobInputStateUpdate>,
    failed_browser_turns: Vec<FailedBrowserTurn>,
    failed_claude_code_turns: Vec<FailedClaudeCodeTurn>,
    earlier_stop_reason: Option<String>,
}

/// The reason of the stop whose quarantine holds `lease_id`, the first that
/// quarantined it, as the runtime status reads it, or None when no stop
/// quarantined it (a launch quarantined after a failed provider call records
/// another kind).
async fn quarantined_stop_reason(
    transaction: &Transaction<'_>,
    runtime_id: &Uuid,
    lease_id: &Uuid,
) -> Result<Option<String>, (StatusCode, Json<ApiError>)> {
    let row = transaction
        .query_opt(
            "select data ->> 'reason' as reason
             from runtime_events
             where runtime_id = $1
               and kind = 'provider_release_cleanup_pending'
               and data ->> 'runtimeLeaseId' = $2
             order by created_at asc
             limit 1",
            &[runtime_id, &lease_id.to_string()],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to read the stop that quarantined the runtime: {error}"
            ))
        })?;
    Ok(row.and_then(|row| row.get::<_, Option<String>>("reason")))
}

/// Fence an exact provider allocation before release. New ensures and late
/// registrations fail closed while the provider operation is in flight; a
/// failed, timed-out, or cancelled stop remains retryable in this state.
///
/// A lease an earlier stop already quarantined stays that stop's: a later stop
/// of it, such as the runtime agent's own `agent_shutdown` once the provider
/// signals the machine, a person pressing Stop again or the launch-timeout
/// sweep's retry, records its quarantine under the earlier stop's reason. The
/// runtime status and the sweep read the first quarantine of the lease, so
/// they keep that stop's reason and time, and the requeue keeps its reason.
/// The caller finishes the stop under [`Quarantine::earlier_stop_reason`].
async fn quarantine_runtime_for_provider_release(
    transaction: &Transaction<'_>,
    runtime: &RuntimeDetails,
    lease_id: &Uuid,
    reason: &str,
    source: &str,
) -> Result<Quarantine, (StatusCode, Json<ApiError>)> {
    let lease = fetch_runtime_lease_for_update(transaction, lease_id).await?;
    if lease.project_id != runtime.project_id
        || lease.runtime_id != Some(runtime.id)
        || lease.released_at.is_some()
        || runtime.active_lease_id != Some(*lease_id)
    {
        return Err((
            StatusCode::CONFLICT,
            Json(ApiError::new(
                "runtime lease generation is no longer current",
            )),
        ));
    }

    if lease.status != "cleanup_pending" {
        let rows = transaction
            .execute(
                "update runtime_leases
                 set status = 'cleanup_pending', updated_at = now()
                 where id = $1
                   and runtime_id = $2
                   and released_at is null
                   and status <> 'released'",
                &[lease_id, &runtime.id],
            )
            .await
            .map_err(|error| {
                internal_error(format!(
                    "failed to quarantine runtime before provider release: {error}"
                ))
            })?;
        if rows != 1 {
            return Err((
                StatusCode::CONFLICT,
                Json(ApiError::new(
                    "runtime lease generation is no longer current",
                )),
            ));
        }
    }

    let earlier_stop_reason = if lease.status == "cleanup_pending" {
        quarantined_stop_reason(transaction, &runtime.id, lease_id).await?
    } else {
        None
    };
    let reason = earlier_stop_reason.as_deref().unwrap_or(reason);

    let job_disposition =
        resolve_jobs_for_unavailable_runtime(transaction, runtime, reason).await?;
    let rows = transaction
        .execute(
            "update runtimes
             set status = 'requested',
                 drain_expires_at = null,
                 endpoint_url = null,
                 task_ref = null,
                 last_seen_at = null,
                 updated_at = now()
             where id = $1 and active_lease_id = $2",
            &[&runtime.id, lease_id],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to quarantine runtime record before provider release: {error}"
            ))
        })?;
    if rows != 1 {
        return Err((
            StatusCode::CONFLICT,
            Json(ApiError::new(
                "runtime lease generation is no longer current",
            )),
        ));
    }

    release_origin_instances_for_runtime(transaction, &runtime.id).await?;
    let mut event = json!({
        "reason": reason,
        // The stop that quarantined the lease, such as "idle_stop" or
        // "ensure_stale_generation".
        "source": source,
        "provider": runtime.provider,
        "runtimeLeaseId": lease_id,
        "requeuedJobs": job_disposition.requeued_jobs,
        "failedPersonalBrowserJobs": job_disposition.failed_personal_browser_jobs,
        "failedSharedBrowserJobs": job_disposition.failed_shared_browser_jobs,
    });
    if !job_disposition.failed_claude_code_turns.is_empty() {
        event["failedClaudeCodeJobs"] = json!(job_disposition
            .failed_claude_code_turns
            .iter()
            .map(|turn| turn.job_id)
            .collect::<Vec<_>>());
    }
    record_runtime_event(
        transaction,
        &runtime.id,
        &runtime.project_id,
        "provider_release_cleanup_pending",
        event,
    )
    .await?;

    Ok(Quarantine {
        job_input_state_updates: job_disposition.job_input_state_updates,
        failed_browser_turns: job_disposition.failed_browser_turns,
        failed_claude_code_turns: job_disposition.failed_claude_code_turns,
        earlier_stop_reason,
    })
}

impl StopOptions {
    fn spares_private_runtime(&self, state: &AppState, runtime: &RuntimeDetails) -> bool {
        matches!(self.source, "idle_lease_release" | "idle_stop")
            && super::access::runtime_is_private_self_hosted(
                state,
                &runtime.provider,
                &runtime.capabilities,
            )
    }

    fn identity_skip_reason(&self, runtime: &RuntimeDetails) -> Option<&'static str> {
        let expected = self.expected_identity.as_ref()?;
        // These internal stops observe the actual generation, including
        // the absence of one. An omitted lease in an API request, on the
        // other hand, does not constrain the generation.
        if matches!(self.source, "idle_stop" | "idle_lease_release")
            && expected.lease_id != runtime.active_lease_id
        {
            return Some("runtime_lease_mismatch");
        }
        expected_identity_skip_reason(runtime, expected)
    }
}

async fn preflight_runtime_stop(
    transaction: &Transaction<'_>,
    runtime: &RuntimeDetails,
    options: &StopOptions,
) -> Result<Option<StopOutcome>, (StatusCode, Json<ApiError>)> {
    if let Some(reason) = options.identity_skip_reason(runtime) {
        return Ok(Some(StopOutcome::skipped(reason)));
    }

    // A job expiring in the owner project says nothing about tenants.
    // The periodic sweep can retire this host once all of them are idle.
    if options.source == "idle_lease_release" && runtime.active_lease_id.is_some() {
        let shared: bool = transaction
            .query_one(
                "select exists(select 1 from runtime_leases
                    where parent_lease_id = $1 and scope = 'tenant' and released_at is null)",
                &[&runtime.active_lease_id],
            )
            .await
            .map_err(|error| internal_error(format!("failed to check idle tenants: {error}")))?
            .get(0);
        if shared {
            return Ok(Some(StopOutcome::skipped("attached_tenants")));
        }
    }

    if options.require_idle_timeout {
        let Some(last_seen_at) = runtime.last_seen_at else {
            return Ok(Some(StopOutcome::skipped("missing_last_seen")));
        };
        if runtime.idle_ttl_seconds <= 0 {
            return Ok(Some(StopOutcome::skipped("idle_ttl_not_positive")));
        }
        let cutoff = last_seen_at + ChronoDuration::seconds(runtime.idle_ttl_seconds.into());
        if cutoff > Utc::now() {
            return Ok(Some(StopOutcome::skipped("runtime_recently_seen")));
        }
    }

    if options.skip_if_active_jobs
        && !matches!(runtime.status.as_str(), "stopped" | "offline" | "removed")
        && runtime_has_active_hosted_jobs(transaction, &runtime.id).await?
    {
        return Ok(Some(StopOutcome::skipped("active_jobs")));
    }

    Ok(None)
}

/// The heartbeat the sweep selected. A fresh registration can reuse a
/// runtime id, and even a newer heartbeat can time out while we inspect
/// other machines. Leave that observation to the next tick.
pub(super) struct StaleHeartbeat {
    pub(super) project_id: Uuid,
    pub(super) provider: String,
    pub(super) lease_id: Option<Uuid>,
    pub(super) status: String,
    pub(super) last_seen_at: Option<DateTime<Utc>>,
    pub(super) idle_ttl_seconds: i32,
}

impl StaleHeartbeat {
    /// Called with the runtime locked, both before planning a save and
    /// after the save, before quarantine. An already pending release
    /// belongs to the original caller or the dedicated retry sweep.
    async fn still_current(
        &self,
        transaction: &Transaction<'_>,
        runtime: &RuntimeDetails,
    ) -> Result<bool, (StatusCode, Json<ApiError>)> {
        if self.project_id != runtime.project_id
            || self.provider != runtime.provider
            || self.lease_id != runtime.active_lease_id
            || self.status != runtime.status
            || self.last_seen_at != runtime.last_seen_at
            || self.idle_ttl_seconds != runtime.idle_ttl_seconds
        {
            return Ok(false);
        }
        let Some(lease_id) = self.lease_id else {
            return Ok(true);
        };
        // A lease can still be launching or already in cleanup even
        // when the runtime's fields have not changed. Lock it in the
        // same order as the stop, and leave deleted spaces to cleanup.
        transaction
            .query_typed_opt(
                "select 1 from runtime_leases l join projects p on p.id = l.project_id
                 where l.id = $1 and l.runtime_id = $2 and p.id = $3
                   and p.status <> 'deleted' and l.status = 'active' and l.released_at is null
                 for update of l",
                typed![&lease_id, &runtime.id, &self.project_id],
            )
            .await
            .map(|row| row.is_some())
            .map_err(|error| internal_error(format!("failed to check heartbeat lease: {error}")))
    }
}

/// Keep the reason for selecting a runtime until the last locked check.
/// A lease alone cannot distinguish a launch from the same machine after
/// registration, or a release another stop has already started.
pub(super) enum StopObservation {
    Heartbeat(StaleHeartbeat),
    StalledQueue {
        selected: StaleHeartbeat,
        job_id: Uuid,
    },
    LaunchTimeout {
        cleanup: bool,
        updated_at: DateTime<Utc>,
    },
    LaunchRetry,
    Orphan {
        updated_at: DateTime<Utc>,
    },
}

impl StopObservation {
    fn skip_reason(&self) -> &'static str {
        match self {
            Self::Heartbeat(_) => "heartbeat_changed",
            Self::StalledQueue { .. } => "queue_changed",
            _ => "launch_changed",
        }
    }

    async fn still_current(
        &self,
        transaction: &Transaction<'_>,
        runtime: &RuntimeDetails,
    ) -> Result<bool, (StatusCode, Json<ApiError>)> {
        if let Self::Heartbeat(heartbeat) = self {
            return heartbeat.still_current(transaction, runtime).await;
        }
        if let Self::StalledQueue { selected, job_id } = self {
            if !selected.still_current(transaction, runtime).await? {
                return Ok(false);
            }
            return super::sweeps::queue_still_stalled(transaction, runtime, job_id)
                .await
                .map_err(|error| internal_error(format!("failed to check stalled job: {error}")));
        }
        if runtime.status != "requested" || runtime.last_seen_at.is_some() {
            return Ok(false);
        }
        let timeout = super::sweeps::REQUESTED_RUNTIME_LAUNCH_TIMEOUT_SECONDS;
        if let Self::Orphan { updated_at } = self {
            if runtime.active_lease_id.is_some() {
                return Ok(false);
            }
            return transaction
                .query_typed_opt(
                    "select 1 from runtimes where id = $1 and updated_at = $2
                   and updated_at < now() - ($3 * interval '1 second')",
                    typed![&runtime.id, updated_at, &timeout],
                )
                .await
                .map(|row| row.is_some())
                .map_err(|error| {
                    internal_error(format!("failed to check orphan launch: {error}"))
                });
        }
        let Some(lease_id) = runtime.active_lease_id else {
            return Ok(false);
        };
        let retry = matches!(self, Self::LaunchRetry);
        // Even an already quarantined lease can be stopped between
        // selection and release. That stop updates the runtime and can
        // establish the first stop reason without changing the lease.
        let (cleanup, updated_at) = match self {
            Self::LaunchTimeout {
                cleanup,
                updated_at,
            } => (*cleanup, Some(*updated_at)),
            _ => (false, None),
        };
        let replace_after = super::sweeps::STALLED_LAUNCH_REPLACE_AFTER_SECONDS;
        let grace = super::sweeps::QUARANTINE_RELEASE_GRACE_SECONDS;
        // A genuine failed release stays retryable after the grace period.
        // An explicit retry is only for a pending or launching generation.
        transaction
            .query_typed_opt(
                "select 1 from runtime_leases l join projects p on p.id = l.project_id
               join runtimes r on r.id = l.runtime_id
              where l.id = $1 and l.runtime_id = $2 and p.id = $3
                and p.status <> 'deleted' and l.released_at is null
                and case when $4 then
                       l.status in ('pending','launching')
                       and l.requested_at <= now() - ($5 * interval '1 second')
                    else
                       r.updated_at = $9
                       and l.requested_at < now() - ($6 * interval '1 second')
                       and (l.status = 'cleanup_pending') = $7
                       and (not $7 or l.updated_at < now() - ($8 * interval '1 second'))
                    end
              for update of l",
                typed![
                    &lease_id,
                    &runtime.id,
                    &runtime.project_id,
                    &retry,
                    &replace_after,
                    &timeout,
                    &cleanup,
                    &grace,
                    &updated_at
                ],
            )
            .await
            .map(|row| row.is_some())
            .map_err(|error| internal_error(format!("failed to check stalled launch: {error}")))
    }
}

/// The observation guards the decision to stop. After a successful
/// quarantine, finalization instead requires the provider's acknowledged
/// lease id, since the quarantine itself has cleared the heartbeat.
pub(super) async fn stop_after_heartbeat_timeout(
    state: &AppState,
    runtime_id: &Uuid,
    observed: StaleHeartbeat,
    reason: &'static str,
) -> Result<SafeRuntimeStop, (StatusCode, Json<ApiError>)> {
    let options = StopOptions {
        source: "heartbeat_timeout",
        reason: Some(reason.to_string()),
        skip_if_active_jobs: true,
        require_idle_timeout: true,
        allow_cleanup_pending_release: false,
        expected_identity: None,
    };
    stop_if_unchanged(
        state,
        runtime_id,
        options,
        StopObservation::Heartbeat(observed),
    )
    .await
}

pub(super) async fn stop_if_unchanged(
    state: &AppState,
    runtime_id: &Uuid,
    options: StopOptions,
    observed: StopObservation,
) -> Result<SafeRuntimeStop, (StatusCode, Json<ApiError>)> {
    stop_runtime_safely_inner(
        state,
        runtime_id,
        options,
        FlushPolicy::CONTROLLER,
        None,
        Some(&observed),
    )
    .await
}

/// Stop one runtime without ever dropping the database generation fence before
/// its external provider acknowledges release. Background sweeps use this
/// helper so they follow the same two-phase cleanup protocol as explicit stop.
pub(super) async fn stop_runtime_safely(
    state: &AppState,
    runtime_id: &Uuid,
    options: StopOptions,
) -> Result<SafeRuntimeStop, (StatusCode, Json<ApiError>)> {
    stop_runtime_safely_with(state, runtime_id, options, FlushPolicy::CONTROLLER).await
}

/// [`stop_runtime_safely`] with an explicit flush policy: a stop a request
/// set off (`FlushPolicy::REQUESTED`) never uses the owner's permission, and
/// one that interrupts a requeued turn says so.
pub(super) async fn stop_runtime_safely_with(
    state: &AppState,
    runtime_id: &Uuid,
    options: StopOptions,
    policy: FlushPolicy,
) -> Result<SafeRuntimeStop, (StatusCode, Json<ApiError>)> {
    stop_runtime_safely_inner(state, runtime_id, options, policy, None, None).await
}

/// A reclaim checks activity again under the runtime lock, from the database
/// timestamp of the idle check, even if the space had no origin to flush.
pub(super) async fn stop_runtime_safely_since(
    state: &AppState,
    runtime_id: &Uuid,
    options: StopOptions,
    checked_at: DateTime<Utc>,
) -> Result<SafeRuntimeStop, (StatusCode, Json<ApiError>)> {
    stop_runtime_safely_inner(
        state,
        runtime_id,
        options,
        FlushPolicy::CONTROLLER,
        Some(checked_at),
        None,
    )
    .await
}

async fn stop_runtime_safely_inner(
    state: &AppState,
    runtime_id: &Uuid,
    options: StopOptions,
    policy: FlushPolicy,
    checked_at: Option<DateTime<Utc>>,
    observation: Option<&StopObservation>,
) -> Result<SafeRuntimeStop, (StatusCode, Json<ApiError>)> {
    // A controller fenced for pool retirement acts only for the drain: its
    // own sweeps would act through this node's provider on runtimes that may
    // now live on another node.
    if state.runtime_drain.is_fenced() && options.source != DRAIN_STOP_SOURCE {
        let mut connection =
            state.pool.get().await.map_err(|error| {
                internal_error(format!("failed to get stop connection: {error}"))
            })?;
        let transaction = connection.transaction().await.map_err(|error| {
            internal_error(format!("failed to start stop transaction: {error}"))
        })?;
        let runtime = fetch_runtime_for_update(&transaction, runtime_id).await?;
        transaction.rollback().await.ok();
        info!(
            runtime_id = %runtime_id,
            source = options.source,
            "this controller is retiring; leaving the stop to the serving controller"
        );
        let outcome = StopOutcome::skipped("controller_retiring");
        return Ok(SafeRuntimeStop {
            runtime,
            outcome,
            flush: FlushSummary::skipped(),
        });
    }

    // Before the quarantine below fences the runtime: after it, the origin
    // can no longer save anything to canonical. On the controller's own stop
    // path the space owner's save-only permission covers a stop nobody holds
    // a workspace lease for.
    let flushed =
        flush_workspace_before_stop(state, runtime_id, &options, None, policy, observation).await;
    // A reclaim's idle check precedes the flush and its planning.
    let reopened_since = checked_at
        .or(flushed.called_origin_since)
        .filter(|_| STOPS_THAT_YIELD_TO_A_RETURNING_USER.contains(&options.source));
    let mut fenced = false;
    let stopped = stop_after_flush(
        state,
        runtime_id,
        options,
        reopened_since,
        &mut fenced,
        observation,
        flushed.summary.status == "skipped",
    )
    .await;
    // The flush fenced the origin's saves for a stop that did not happen.
    let flush = if fenced {
        flushed.summary
    } else {
        flushed.resume_if_flushed(state).await
    };
    let (runtime, outcome) = stopped?;
    Ok(SafeRuntimeStop {
        runtime,
        outcome,
        flush,
    })
}

/// The stop itself, after its flush. Sets `fenced` once the runtime is
/// quarantined (or stopped), after which the origin keeps its save fence.
async fn stop_after_flush(
    state: &AppState,
    runtime_id: &Uuid,
    mut options: StopOptions,
    reopened_since: Option<DateTime<Utc>>,
    fenced: &mut bool,
    observation: Option<&StopObservation>,
    skipped_before_flush: bool,
) -> Result<(RuntimeDetails, StopOutcome), (StatusCode, Json<ApiError>)> {
    let mut connection = state
        .pool
        .get()
        .await
        .map_err(|error| internal_error(format!("failed to get stop connection: {error}")))?;
    let transaction = connection
        .transaction()
        .await
        .map_err(|error| internal_error(format!("failed to start stop transaction: {error}")))?;
    let runtime = fetch_runtime_for_update(&transaction, runtime_id).await?;
    if let Some(observed) = observation {
        // A locked job may have made us skip the save. If that lock
        // is gone now, leave the decision to a fresh sweep and save.
        if (skipped_before_flush && matches!(observed, StopObservation::StalledQueue { .. }))
            || !observed.still_current(&transaction, &runtime).await?
        {
            transaction.rollback().await.map_err(|error| {
                internal_error(format!(
                    "failed to roll back skipped conditional stop: {error}"
                ))
            })?;
            return Ok((runtime, StopOutcome::skipped(observed.skip_reason())));
        }
    }
    // The clean-up read its list a moment ago. A runtime started since is not
    // the one it found off, and stopping it would end that start.
    if options.source == TERMINAL_RUNTIME_CLEANUP_SOURCE
        && !matches!(runtime.status.as_str(), "stopped" | "offline")
    {
        transaction
            .rollback()
            .await
            .map_err(|error| internal_error(format!("failed to rollback skipped stop: {error}")))?;
        return Ok((runtime, StopOutcome::skipped("started_since")));
    }
    // Check the locked identity even if a private machine acquired
    // a job that the project has since requeued.
    if options.spares_private_runtime(state, &runtime) {
        transaction.rollback().await.map_err(|error| {
            internal_error(format!("failed to roll back skipped idle stop: {error}"))
        })?;
        return Ok((runtime, StopOutcome::skipped("private_runtime")));
    }
    if provider_runtime_missing_release_generation(state, &runtime) {
        return Err((
            StatusCode::CONFLICT,
            Json(ApiError::new(
                "provider-managed runtime is missing its active lease generation",
            )),
        ));
    }
    let runtime_snapshot = runtime.clone();

    let provider_release_lease = if let Some(lease_id) = runtime.active_lease_id {
        let lease = fetch_runtime_lease_for_update(&transaction, &lease_id).await?;
        let provider_managed = runtime_requires_provider_release(state, &runtime);
        provider_managed.then_some((lease_id, lease.status == "cleanup_pending"))
    } else {
        None
    };

    if let Some((lease_id, already_quarantined)) = provider_release_lease {
        let skipped = if already_quarantined {
            // A retry can bypass the idle and job checks after quarantine,
            // but a stale stop must never release a different generation.
            if matches!(
                options.source,
                "idle_stop"
                    | "idle_lease_release"
                    | super::ensure::RUNTIME_LIMIT_RECLAIM_STOP_REASON
            ) {
                // A competing stop owns this release. The dedicated retry
                // sweep handles abandoned quarantines after their grace.
                Some(StopOutcome::skipped("release_pending"))
            } else {
                options
                    .identity_skip_reason(&runtime)
                    .map(StopOutcome::skipped)
            }
        } else {
            let mut skipped = preflight_runtime_stop(&transaction, &runtime, &options).await?;
            if skipped.is_none() {
                if let Some(since) = reopened_since {
                    let reopened =
                        if options.source == "idle_stop" && options.expected_identity.is_some() {
                            periodic_idle_activity(
                                &transaction,
                                runtime.project_id,
                                runtime.id,
                                runtime.active_lease_id,
                                since,
                                state.config.runtime_idle_stop_seconds,
                            )
                            .await
                            .map_err(|error| {
                                internal_error(format!(
                                    "failed to recheck idle runtime activity: {error}"
                                ))
                            })?
                        } else {
                            let reclaim =
                                options.source == super::ensure::RUNTIME_LIMIT_RECLAIM_STOP_REASON;
                            workspace_reopened_since(
                                &transaction,
                                &runtime,
                                since,
                                reclaim.then_some(state.config.runtime_limit_reclaim_idle_seconds),
                            )
                            .await?
                        };
                    if reopened {
                        info!(
                            runtime_id = %runtime.id,
                            project_id = %runtime.project_id,
                            source = options.source,
                            "someone opened the space before its idle stop; keeping the runtime"
                        );
                        skipped = Some(StopOutcome::skipped("workspace_reopened"));
                    }
                }
            }
            skipped
        };
        if let Some(outcome) = skipped {
            transaction.rollback().await.map_err(|error| {
                internal_error(format!("failed to rollback skipped stop: {error}"))
            })?;
            return Ok((runtime_snapshot, outcome));
        }

        let stop_reason = options
            .reason
            .as_deref()
            .unwrap_or(options.source)
            .to_string();
        let quarantine = quarantine_runtime_for_provider_release(
            &transaction,
            &runtime,
            &lease_id,
            &stop_reason,
            options.source,
        )
        .await?;
        transaction.commit().await.map_err(|error| {
            internal_error(format!(
                "failed to commit runtime provider-release quarantine: {error}"
            ))
        })?;
        *fenced = true;
        if let Some(reason) = quarantine.earlier_stop_reason {
            options.reason = Some(reason);
        }
        publish_after_stop(
            state,
            &quarantine.job_input_state_updates,
            &quarantine.failed_browser_turns,
            &quarantine.failed_claude_code_turns,
        );
        drop(connection);

        let provider_release = release_runtime_via_provider(
            state,
            &runtime,
            Some(&lease_id),
            "failed to stop runtime via provider",
        )
        .await;
        if !provider_release.succeeded {
            return Err((
                StatusCode::BAD_GATEWAY,
                Json(ApiError::new(
                    "runtime provider cleanup is still pending; retry the stop",
                )),
            ));
        }

        let mut final_connection = state.pool.get().await.map_err(|error| {
            internal_error(format!(
                "failed to get stop finalization connection: {error}"
            ))
        })?;
        let final_transaction = final_connection.transaction().await.map_err(|error| {
            internal_error(format!(
                "failed to start stop finalization transaction: {error}"
            ))
        })?;
        let current_runtime = fetch_runtime_for_update(&final_transaction, runtime_id).await?;
        if current_runtime.active_lease_id != Some(lease_id) {
            return Err((
                StatusCode::CONFLICT,
                Json(ApiError::new(
                    "runtime lease generation is no longer current",
                )),
            ));
        }
        let mut final_options = options;
        // Idle/job preconditions were checked while the original generation
        // was locked, before quarantine. Quarantine intentionally clears
        // heartbeat state and resolves jobs; re-running those predicates now
        // would turn a successful provider acknowledgement into a skipped
        // finalization and strand `cleanup_pending` forever.
        final_options.require_idle_timeout = false;
        final_options.skip_if_active_jobs = false;
        final_options.allow_cleanup_pending_release = true;
        let outcome =
            perform_runtime_stop(&final_transaction, &current_runtime, final_options).await?;
        record_runtime_event(
            &final_transaction,
            &current_runtime.id,
            &current_runtime.project_id,
            "provider_release_acknowledged",
            json!({
                "provider": current_runtime.provider,
                "runtimeLeaseId": lease_id,
            }),
        )
        .await?;
        final_transaction.commit().await.map_err(|error| {
            internal_error(format!("failed to commit stop finalization: {error}"))
        })?;
        publish_after_stop(
            state,
            &outcome.job_input_state_updates,
            &outcome.failed_browser_turns,
            &outcome.failed_claude_code_turns,
        );
        return Ok((runtime_snapshot, outcome));
    }

    let outcome = perform_runtime_stop(&transaction, &runtime, options).await?;
    if outcome.status_changed {
        transaction
            .commit()
            .await
            .map_err(|error| internal_error(format!("failed to commit runtime stop: {error}")))?;
        *fenced = true;
        publish_after_stop(
            state,
            &outcome.job_input_state_updates,
            &outcome.failed_browser_turns,
            &outcome.failed_claude_code_turns,
        );
    } else {
        transaction.rollback().await.map_err(|error| {
            internal_error(format!("failed to rollback skipped runtime stop: {error}"))
        })?;
    }

    Ok((runtime_snapshot, outcome))
}

/// Whether a stop asked of `/runtime/stop` or `/runtime/remove` is a
/// person's: Stop, Remove or a slot takeover
/// ([`super::sweeps::REQUEUE_REASONS_OF_A_PERSON`]). The browser session's
/// own recycle of its space's idle machine reuses `runtime_limit_takeover`,
/// but nobody clicked it and that tab starts the machine again right away;
/// it is the only stop with that reason that spares active jobs.
fn is_a_persons_stop(options: &StopOptions) -> bool {
    !options.skip_if_active_jobs
        && super::sweeps::REQUEUE_REASONS_OF_A_PERSON
            .contains(&options.reason.as_deref().unwrap_or(options.source))
}

/// Whether a `/runtime/stop` rotates the runtime's token generation
/// ([`super::revocation`]), so its agent cannot simply register it ready
/// again: a person stopped their own private self-hosted runtime with their
/// own sign-in, and it is stopped now or already was. The owner starts it
/// again with a fresh mint. Not the agent's own stop, which a restart on the
/// same token follows, not the service role's cleanup, and not a skipped
/// stop. The reason is not consulted: any caller can send any reason.
fn a_persons_stop_ends_its_tokens(
    state: &AppState,
    auth: &StopAuth,
    runtime: &RuntimeDetails,
    outcome: &StopOutcome,
) -> bool {
    matches!(auth, StopAuth::User(context) if crate::auth::require_user_session(context).is_ok())
        && super::access::runtime_is_private_self_hosted(
            state,
            &runtime.provider,
            &runtime.capabilities,
        )
        && matches!(
            outcome.skip_reason.as_deref(),
            None | Some("already_stopped")
        )
}

/// What `/runtime/stop` and `/runtime/remove` tell open tabs once their stop
/// has committed, before any provider release, which can take a minute. A
/// person's stop ([`is_a_persons_stop`]) that stopped the runtime publishes
/// `runtime.stopped` with its reason, as the platform's stops do, so a tab
/// that did not make it holds the space instead of starting the machine
/// again. Then the turns the stop interrupted are announced
/// ([`super::run_interruptions::announce_interrupted_runs`]). Best effort;
/// the caller has given its connection back to the pool.
///
/// `skip_reason` is the committed stop's own; a quarantine has none, since it
/// always takes the runtime out of service. A skipped stop requeued nothing
/// and tells nothing, and a repeat that found the runtime already stopped
/// only announces the same runs again.
async fn announce_committed_stop(
    state: &AppState,
    runtime: &RuntimeDetails,
    options: &StopOptions,
    skip_reason: Option<&str>,
) {
    match skip_reason {
        None => {}
        Some("already_stopped") => {
            super::run_interruptions::announce_interrupted_runs(state, &runtime.id).await;
            return;
        }
        Some(_) => return,
    }
    // One connection for both reads: a stop already takes several in a row
    // from a small pool.
    let connection = match state.pool.get().await {
        Ok(connection) => Some(connection),
        Err(error) => {
            warn!(
                runtime_id = %runtime.id,
                %error,
                "failed to get a connection to announce a committed stop"
            );
            None
        }
    };
    if is_a_persons_stop(options) {
        let queued_job_count = match connection.as_deref() {
            Some(connection) => {
                count_queued_jobs_left(runtime, || {
                    super::limit_waits::count_waiting_jobs_on(connection, &runtime.project_id)
                })
                .await
            }
            None => 0,
        };
        notify_a_persons_stop_with_count(
            state,
            runtime,
            options.reason.as_deref().unwrap_or(options.source),
            options.source,
            queued_job_count,
        );
    }
    if let Some(connection) = connection.as_deref() {
        super::run_interruptions::announce_interrupted_runs_on(state, connection, &runtime.id)
            .await;
    }
}

/// `runtime.stopped` for a person's stop with `reason`, as the platform's
/// stops publish it, plus `queuedJobCount` as on a reclaim's: the work left
/// queued in the space, which includes the turns the stop requeued. Also what
/// the launch-timeout sweep publishes when it finishes such a stop's release.
pub(super) async fn notify_a_persons_stop(
    state: &AppState,
    runtime: &RuntimeDetails,
    reason: &str,
    source: &str,
) {
    let queued_job_count = count_queued_jobs_left(runtime, || {
        super::limit_waits::count_waiting_jobs(state, &runtime.project_id)
    })
    .await;
    notify_a_persons_stop_with_count(state, runtime, reason, source, queued_job_count);
}

/// The work left queued in the stopped runtime's space, or 0 when it cannot
/// be counted: the stop is announced either way.
async fn count_queued_jobs_left<F, Fut>(runtime: &RuntimeDetails, count: F) -> i64
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = anyhow::Result<i64>>,
{
    match count().await {
        Ok(count) => count,
        Err(error) => {
            warn!(
                runtime_id = %runtime.id,
                project_id = %runtime.project_id,
                ?error,
                "could not count work left queued by a person's stop"
            );
            0
        }
    }
}

fn notify_a_persons_stop_with_count(
    state: &AppState,
    runtime: &RuntimeDetails,
    reason: &str,
    source: &str,
    queued_job_count: i64,
) {
    super::sweeps::notify_runtime_stopped_with_extra(
        state,
        runtime.project_id,
        runtime.id,
        reason,
        source,
        json!({ "queuedJobCount": queued_job_count }),
    );
}

/// The identity a `/runtime/stop` caller expects the runtime to have.
fn expected_runtime_identity(
    expected_project_id: Option<&str>,
    expected_provider: Option<&str>,
    expected_display_name: Option<&str>,
    expected_lease_id: Option<&str>,
) -> Result<Option<RuntimeIdentityExpectation>, (StatusCode, Json<ApiError>)> {
    let expected_project_id = expected_project_id
        .map(|value| {
            Uuid::from_str(value.trim())
                .map_err(|_| bad_request("expected_project_id must be a valid UUID"))
        })
        .transpose()?;
    let expected_lease_id = expected_lease_id
        .map(|value| {
            Uuid::from_str(value.trim())
                .map_err(|_| bad_request("expected_lease_id must be a valid UUID"))
        })
        .transpose()?;
    if expected_project_id.is_none()
        && expected_provider.is_none()
        && expected_display_name.is_none()
        && expected_lease_id.is_none()
    {
        return Ok(None);
    }
    Ok(Some(RuntimeIdentityExpectation {
        project_id: expected_project_id,
        provider: expected_provider.map(str::to_string),
        display_name: expected_display_name.map(str::to_string),
        lease_id: expected_lease_id,
    }))
}

pub(crate) async fn runtime_stop(
    axum::extract::State(state): axum::extract::State<AppState>,
    headers: HeaderMap,
    axum::Json(payload): axum::Json<RuntimeStopPayload>,
) -> Result<(StatusCode, Json<RuntimeStopResponse>), (StatusCode, Json<ApiError>)> {
    let RuntimeStopPayload {
        runtime_id,
        reason,
        skip_if_active_jobs,
        require_provider_release,
        expected_project_id,
        expected_provider,
        expected_display_name,
        expected_lease_id,
    } = payload;
    let runtime_id =
        Uuid::from_str(&runtime_id).map_err(|_| bad_request("runtime_id must be a valid UUID"))?;

    let token_value = extract_agent_token(&headers)?.to_string();

    let auth_context =
        match verify_agent_token_with_scopes(&state.config, &token_value, &["agent.stop"]) {
            Ok(context) => {
                let Some(runtime_scope) = context.runtime_id else {
                    return Err(unauthorized("agent token missing runtime scope"));
                };
                if runtime_scope != runtime_id {
                    return Err(unauthorized("agent token runtime scope mismatch"));
                }
                StopAuth::Agent(context)
            }
            Err((status, payload)) => {
                if status != StatusCode::UNAUTHORIZED {
                    return Err((status, payload));
                }
                let user_context = authenticate_request(&state.config, &headers).await?;
                StopAuth::User(user_context)
            }
        };

    // Before this stop fences the runtime, let a hosted origin keep its
    // workspace's work. A stop the checks below refuse flushes nothing. A
    // user or a runtime asked for this stop, so it saves only under a
    // workspace lease holder, never under the owner's save-only permission.
    let flushed = match expected_runtime_identity(
        expected_project_id.as_deref(),
        expected_provider.as_deref(),
        expected_display_name.as_deref(),
        expected_lease_id.as_deref(),
    ) {
        Ok(expected_identity) => {
            let flush_options = StopOptions {
                source: "runtime_stop",
                reason: reason.clone(),
                skip_if_active_jobs,
                require_idle_timeout: false,
                allow_cleanup_pending_release: false,
                expected_identity,
            };
            flush_workspace_before_stop(
                &state,
                &runtime_id,
                &flush_options,
                Some((&auth_context, StopRequestKind::Stop)),
                FlushPolicy::REQUESTED,
                None,
            )
            .await
        }
        Err(_) => StopFlush::from(FlushSummary::skipped()),
    };

    let stopped = async {
        let mut connection = state
            .pool
            .get()
            .await
            .map_err(|error| internal_error(format!("failed to get connection: {error}")))?;
        let transaction = connection
            .transaction()
            .await
            .map_err(|error| internal_error(format!("failed to start transaction: {error}")))?;

        let runtime = fetch_runtime_for_update(&transaction, &runtime_id).await?;

        authorize_runtime_stop_request(
            &state,
            &transaction,
            &auth_context,
            &runtime,
            StopRequestKind::Stop,
        )
        .await?;

        let expected_identity = expected_runtime_identity(
            expected_project_id.as_deref(),
            expected_provider.as_deref(),
            expected_display_name.as_deref(),
            expected_lease_id.as_deref(),
        )?;
        let strict_terminal_release_retry = require_provider_release
            && should_skip_stop_for_terminal_runtime(&runtime)
            && expected_identity
                .as_ref()
                .is_some_and(|expected| runtime_matches_expected_identity(&runtime, expected));

        if provider_runtime_missing_release_generation(&state, &runtime)
            && !strict_terminal_release_retry
        {
            return Err((
                StatusCode::CONFLICT,
                Json(ApiError::new(
                    "provider-managed runtime is missing its active lease generation",
                )),
            ));
        }

        let mut stop_options = StopOptions {
            source: "runtime_stop",
            reason,
            skip_if_active_jobs,
            require_idle_timeout: false,
            allow_cleanup_pending_release: false,
            expected_identity,
        };
        let stop_reason_label = stop_options
            .reason
            .clone()
            .unwrap_or_else(|| stop_options.source.to_string());

        // Access control deliberately quarantines unknown/removed provider ids as
        // private. Strict cleanup needs a stronger, positive classification: only
        // a built-in/configured self-hosted provider or protected self-hosted
        // runtime identity proves that no allocator release exists.
        let provider_managed_runtime = runtime_requires_provider_release(&state, &runtime);
        let private_self_hosted_runtime = !provider_managed_runtime;
        let fenced_release_lease_id = if provider_managed_runtime {
            if let Some(lease_id) = runtime.active_lease_id {
                fetch_runtime_lease_for_update(&transaction, &lease_id).await?;
                Some(lease_id)
            } else {
                None
            }
        } else {
            None
        };

        if require_provider_release
            && provider_managed_runtime
            && runtime.active_lease_id.is_none()
            && !should_skip_stop_for_terminal_runtime(&runtime)
        {
            return Err((
                StatusCode::CONFLICT,
                Json(ApiError::new(
                    "strict provider release requires the active runtime lease generation",
                )),
            ));
        }
        if require_provider_release
            && provider_managed_runtime
            && should_skip_stop_for_terminal_runtime(&runtime)
        {
            let provider_release_was_acknowledged =
                provider_release_was_acknowledged_after_latest_stop(
                    &transaction,
                    &runtime.id,
                    &runtime.provider,
                )
                .await?;
            if !provider_release_was_acknowledged {
                return Err((
                    StatusCode::CONFLICT,
                    Json(ApiError::new(
                        "strict provider release cannot be proven for this terminal runtime",
                    )),
                ));
            }
        }

        let preflight_skip = stop_options
            .expected_identity
            .as_ref()
            .is_some_and(|expected| expected_identity_skip_reason(&runtime, expected).is_some())
            || (stop_options.skip_if_active_jobs
                && !matches!(runtime.status.as_str(), "stopped" | "offline" | "removed")
                && runtime_has_active_hosted_jobs(&transaction, &runtime.id).await?);

        let (outcome, provider_release) = if let Some(lease_id) =
            fenced_release_lease_id.filter(|_| !preflight_skip)
        {
            let quarantine = quarantine_runtime_for_provider_release(
                &transaction,
                &runtime,
                &lease_id,
                &stop_reason_label,
                stop_options.source,
            )
            .await?;
            transaction.commit().await.map_err(|error| {
                internal_error(format!(
                    "failed to commit runtime provider-release quarantine: {error}"
                ))
            })?;
            let agents_own_shutdown_of_a_pending_stop = quarantine.earlier_stop_reason.is_some()
                && stop_options.reason.as_deref() == Some(AGENT_SHUTDOWN_STOP_REASON);
            if let Some(reason) = quarantine.earlier_stop_reason {
                stop_options.reason = Some(reason);
            }
            publish_after_stop(
                &state,
                &quarantine.job_input_state_updates,
                &quarantine.failed_browser_turns,
                &quarantine.failed_claude_code_turns,
            );
            drop(connection);
            announce_committed_stop(&state, &runtime, &stop_options, None).await;

            // The runtime agent stops its own runtime on its way out, once the
            // provider signals the machine an earlier stop is releasing. That
            // stop's release and finalize are still running; a second
            // release, which the provider queues behind the first, and a
            // second finalize only cost pool connections. A person's retry
            // still releases, and the launch-timeout sweep retries a release
            // that failed.
            if agents_own_shutdown_of_a_pending_stop {
                return Ok((
                    StatusCode::OK,
                    RuntimeStopResponse {
                        ok: true,
                        status_changed: false,
                        provider_release_attempted: false,
                        provider_release_succeeded: false,
                        skip_reason: Some("release_in_progress".to_string()),
                        flush: None,
                    },
                ));
            }

            let provider_release = release_runtime_via_provider(
                &state,
                &runtime,
                Some(&lease_id),
                "failed to stop runtime via provider",
            )
            .await;
            if !provider_release.succeeded {
                return Ok((
                    StatusCode::BAD_GATEWAY,
                    RuntimeStopResponse {
                        ok: false,
                        status_changed: false,
                        provider_release_attempted: provider_release.attempted,
                        provider_release_succeeded: false,
                        skip_reason: Some("provider_cleanup_pending".to_string()),
                        flush: None,
                    },
                ));
            }

            let mut final_connection = state.pool.get().await.map_err(|error| {
                internal_error(format!("failed to get stop connection: {error}"))
            })?;
            let final_transaction = final_connection.transaction().await.map_err(|error| {
                internal_error(format!(
                    "failed to start stop finalization transaction: {error}"
                ))
            })?;
            let current_runtime = fetch_runtime_for_update(&final_transaction, &runtime.id).await?;
            if current_runtime.active_lease_id != Some(lease_id) {
                return Err((
                    StatusCode::CONFLICT,
                    Json(ApiError::new(
                        "runtime lease generation is no longer current",
                    )),
                ));
            }
            let mut final_options = stop_options.clone();
            final_options.allow_cleanup_pending_release = true;
            let outcome =
                perform_runtime_stop(&final_transaction, &current_runtime, final_options).await?;
            record_runtime_event(
                &final_transaction,
                &runtime.id,
                &runtime.project_id,
                "provider_release_acknowledged",
                json!({
                    "provider": runtime.provider,
                    "runtimeLeaseId": lease_id,
                }),
            )
            .await?;
            final_transaction.commit().await.map_err(|error| {
                internal_error(format!(
                    "failed to commit runtime stop finalization: {error}"
                ))
            })?;
            publish_after_stop(
                &state,
                &outcome.job_input_state_updates,
                &outcome.failed_browser_turns,
                &outcome.failed_claude_code_turns,
            );
            // `revoke_tunnels_for_scope` acquires its own pool connection.
            // Release the stop-finalization connection first so this path also
            // works with DATABASE_POOL_SIZE=1.
            drop(final_connection);
            (outcome, provider_release)
        } else {
            let outcome =
                perform_runtime_stop(&transaction, &runtime, stop_options.clone()).await?;
            if a_persons_stop_ends_its_tokens(&state, &auth_context, &runtime, &outcome) {
                super::revocation::rotate_runtime_token_generation(&transaction, &runtime.id)
                    .await?;
            }
            transaction.commit().await.map_err(|error| {
                internal_error(format!("failed to commit runtime stop: {error}"))
            })?;
            publish_after_stop(
                &state,
                &outcome.job_input_state_updates,
                &outcome.failed_browser_turns,
                &outcome.failed_claude_code_turns,
            );
            drop(connection);
            announce_committed_stop(
                &state,
                &runtime,
                &stop_options,
                outcome.skip_reason.as_deref(),
            )
            .await;

            let provider_release = if require_provider_release
                && private_self_hosted_runtime
                && (outcome.status_changed
                    || outcome.skip_reason.as_deref() == Some("already_stopped"))
            {
                // Private self-hosted runtimes have no provider allocation or
                // provider lease generation to release. A successful logical
                // stop (or a verified terminal retry) is the complete strict
                // cleanup acknowledgement. Other skip reasons remain failures.
                ProviderReleaseOutcome {
                    attempted: false,
                    succeeded: true,
                }
            } else if require_provider_release
                && outcome.skip_reason.as_deref() == Some("already_stopped")
            {
                // A stopped runtime can only be finalized by the fenced path after
                // the provider acknowledgement. Treat retries as acknowledged
                // without issuing a generation-blind release.
                ProviderReleaseOutcome {
                    attempted: true,
                    succeeded: true,
                }
            } else {
                ProviderReleaseOutcome::default()
            };
            (outcome, provider_release)
        };

        if let Some(reason) = outcome.skip_reason.as_deref() {
            info!(runtime_id = %runtime_id, %reason, "runtime stop skipped state change");
        }

        if outcome.status_changed {
            if let Err((status, payload)) = revoke_tunnels_for_scope(
                &state,
                &runtime.project_id,
                Some(&runtime.id),
                outcome.released_runtime_lease_id.as_ref(),
                &stop_reason_label,
            )
            .await
            {
                warn!(
                    runtime_id = %runtime.id,
                    project_id = %runtime.project_id,
                    %status,
                    error = payload.0.message,
                    "failed to auto-revoke tunnels after runtime stop"
                );
            }
        }

        Ok::<_, (StatusCode, Json<ApiError>)>(build_runtime_stop_response(
            &outcome,
            &provider_release,
            require_provider_release,
        ))
    }
    .await;
    // A stop that did not fence the runtime lifts the flush's save fence.
    let flush = flushed.resume_unless_fenced(&state, &runtime_id).await;
    let (status, response) = stopped?;
    Ok((status, Json(response.with_flush(flush))))
}

pub(crate) async fn stop_runtime_for_project(
    state: &AppState,
    project_id: &Uuid,
    runtime_id: &Uuid,
    reason: Option<String>,
    source: &'static str,
) -> Result<RuntimeStopResponse, (StatusCode, Json<ApiError>)> {
    // Before the quarantine below fences the runtime. Only a runtime of this
    // project, which is all this stop accepts, is flushed. Operators, users
    // and dispatch handoffs ask for this stop, so it saves only under a
    // workspace lease holder.
    let flushed = flush_workspace_before_stop(
        state,
        runtime_id,
        &StopOptions {
            source,
            reason: reason.clone(),
            skip_if_active_jobs: false,
            require_idle_timeout: false,
            allow_cleanup_pending_release: false,
            expected_identity: Some(RuntimeIdentityExpectation {
                project_id: Some(*project_id),
                provider: None,
                display_name: None,
                lease_id: None,
            }),
        },
        None,
        FlushPolicy::REQUESTED,
        None,
    )
    .await;

    let stopped = async {
        let mut connection = state
            .pool
            .get()
            .await
            .map_err(|error| internal_error(format!("failed to get connection: {error}")))?;
        let transaction = connection
            .transaction()
            .await
            .map_err(|error| internal_error(format!("failed to start transaction: {error}")))?;

        let runtime = fetch_runtime_for_update(&transaction, runtime_id).await?;
        if runtime.project_id != *project_id {
            return Err(not_found("Runtime not found for project."));
        }
        if provider_runtime_missing_release_generation(state, &runtime) {
            return Err((
                StatusCode::CONFLICT,
                Json(ApiError::new(
                    "provider-managed runtime is missing its active lease generation",
                )),
            ));
        }

        let mut stop_options = StopOptions {
            source,
            reason,
            skip_if_active_jobs: false,
            require_idle_timeout: false,
            allow_cleanup_pending_release: false,
            expected_identity: None,
        };
        let stop_reason_label = stop_options
            .reason
            .clone()
            .unwrap_or_else(|| stop_options.source.to_string());

        let provider_release_lease_id = if let Some(lease_id) = runtime.active_lease_id {
            fetch_runtime_lease_for_update(&transaction, &lease_id).await?;
            runtime_requires_provider_release(state, &runtime).then_some(lease_id)
        } else {
            None
        };

        let (outcome, provider_release) = if let Some(lease_id) = provider_release_lease_id {
            let quarantine = quarantine_runtime_for_provider_release(
                &transaction,
                &runtime,
                &lease_id,
                &stop_reason_label,
                stop_options.source,
            )
            .await?;
            transaction.commit().await.map_err(|error| {
                internal_error(format!(
                    "failed to commit runtime provider-release quarantine: {error}"
                ))
            })?;
            if let Some(reason) = quarantine.earlier_stop_reason {
                stop_options.reason = Some(reason);
            }
            publish_after_stop(
                state,
                &quarantine.job_input_state_updates,
                &quarantine.failed_browser_turns,
                &quarantine.failed_claude_code_turns,
            );
            drop(connection);

            let provider_release = release_runtime_via_provider(
                state,
                &runtime,
                Some(&lease_id),
                "failed to stop runtime via provider",
            )
            .await;
            if !provider_release.succeeded {
                return Err((
                    StatusCode::BAD_GATEWAY,
                    Json(ApiError::new(
                        "runtime provider cleanup is still pending; retry the stop",
                    )),
                ));
            }

            let mut final_connection = state.pool.get().await.map_err(|error| {
                internal_error(format!("failed to get stop connection: {error}"))
            })?;
            let final_transaction = final_connection.transaction().await.map_err(|error| {
                internal_error(format!(
                    "failed to start stop finalization transaction: {error}"
                ))
            })?;
            let current_runtime = fetch_runtime_for_update(&final_transaction, &runtime.id).await?;
            if current_runtime.active_lease_id != Some(lease_id) {
                return Err((
                    StatusCode::CONFLICT,
                    Json(ApiError::new(
                        "runtime lease generation is no longer current",
                    )),
                ));
            }
            let mut final_options = stop_options.clone();
            final_options.allow_cleanup_pending_release = true;
            let outcome =
                perform_runtime_stop(&final_transaction, &current_runtime, final_options).await?;
            record_runtime_event(
                &final_transaction,
                &runtime.id,
                &runtime.project_id,
                "provider_release_acknowledged",
                json!({
                    "provider": runtime.provider,
                    "runtimeLeaseId": lease_id,
                }),
            )
            .await?;
            final_transaction.commit().await.map_err(|error| {
                internal_error(format!(
                    "failed to commit runtime stop finalization: {error}"
                ))
            })?;
            publish_after_stop(
                state,
                &outcome.job_input_state_updates,
                &outcome.failed_browser_turns,
                &outcome.failed_claude_code_turns,
            );
            // Tunnel revocation below acquires a fresh pool connection.
            drop(final_connection);
            (outcome, provider_release)
        } else {
            let outcome = perform_runtime_stop(&transaction, &runtime, stop_options).await?;
            transaction.commit().await.map_err(|error| {
                internal_error(format!("failed to commit runtime stop: {error}"))
            })?;
            publish_after_stop(
                state,
                &outcome.job_input_state_updates,
                &outcome.failed_browser_turns,
                &outcome.failed_claude_code_turns,
            );
            drop(connection);
            (outcome, ProviderReleaseOutcome::default())
        };

        if outcome.status_changed {
            if let Err((status, payload)) = revoke_tunnels_for_scope(
                state,
                &runtime.project_id,
                Some(&runtime.id),
                outcome.released_runtime_lease_id.as_ref(),
                &stop_reason_label,
            )
            .await
            {
                warn!(
                    runtime_id = %runtime.id,
                    project_id = %runtime.project_id,
                    %status,
                    error = payload.0.message,
                    "failed to auto-revoke tunnels after runtime stop"
                );
            }
        }

        if let Some(reason) = outcome.skip_reason.as_deref() {
            info!(runtime_id = %runtime_id, %reason, "runtime stop skipped state change");
        }

        Ok::<_, (StatusCode, Json<ApiError>)>(
            RuntimeStopResponse::from_outcome(&outcome)
                .with_provider_release(&provider_release, false),
        )
    }
    .await;
    // A stop that did not fence the runtime lifts the flush's save fence.
    let flush = flushed.resume_unless_fenced(state, runtime_id).await;
    Ok(stopped?.with_flush(flush))
}

fn build_runtime_stop_response(
    outcome: &StopOutcome,
    provider_release: &ProviderReleaseOutcome,
    require_provider_release: bool,
) -> (StatusCode, RuntimeStopResponse) {
    let response = RuntimeStopResponse::from_outcome(outcome)
        .with_provider_release(provider_release, require_provider_release);
    let status = if response.ok {
        StatusCode::OK
    } else {
        // Do not return the provider's response body: it may contain internal
        // deployment details. The explicit booleans are the stable contract.
        StatusCode::BAD_GATEWAY
    };
    (status, response)
}

async fn release_runtime_via_provider(
    state: &AppState,
    runtime: &RuntimeDetails,
    lease_id: Option<&Uuid>,
    failure_message: &'static str,
) -> ProviderReleaseOutcome {
    let Some(lease_id) = lease_id else {
        warn!(
            runtime_id = %runtime.id,
            project_id = %runtime.project_id,
            provider = %runtime.provider,
            "generation-blind provider release was rejected"
        );
        return ProviderReleaseOutcome::default();
    };

    // A release must never fall back to another provider or trust a stale
    // process-local route. Load the exact provider's authoritative database
    // row under the same advisory lock used by launch/provider upsert. The
    // cleanup-pending lease keeps route rotation fenced after this transaction
    // commits and while the provider call is in flight.
    let registry_fallback = state.provider_registry.provider_config(&runtime.provider);
    let provider_cfg = async {
        let mut connection = state.pool.get().await.map_err(|error| {
            internal_error(format!(
                "failed to get provider release route connection: {error}"
            ))
        })?;
        let transaction = connection.transaction().await.map_err(|error| {
            internal_error(format!(
                "failed to start provider release route transaction: {error}"
            ))
        })?;
        let provider_cfg = lock_and_load_authoritative_provider_config(
            &transaction,
            &runtime.provider,
            registry_fallback.as_ref(),
        )
        .await?;
        transaction.commit().await.map_err(|error| {
            internal_error(format!(
                "failed to commit provider release route transaction: {error}"
            ))
        })?;
        Ok::<_, (StatusCode, Json<ApiError>)>(provider_cfg)
    }
    .await;
    let provider_cfg = match provider_cfg {
        Ok(provider_cfg) => provider_cfg,
        Err((status, Json(error))) => {
            warn!(
                runtime_id = %runtime.id,
                project_id = %runtime.project_id,
                provider = %runtime.provider,
                status = %status,
                error = %error.message,
                "failed to resolve authoritative provider route for release"
            );
            return ProviderReleaseOutcome::default();
        }
    };
    let Some(provider_cfg) = provider_cfg else {
        warn!(
            runtime_id = %runtime.id,
            project_id = %runtime.project_id,
            provider = %runtime.provider,
            "runtime provider is not configured; release was not attempted"
        );
        return ProviderReleaseOutcome::default();
    };

    release_runtime_via_resolved_provider(state, runtime, lease_id, &provider_cfg, failure_message)
        .await
}

async fn release_runtime_via_resolved_provider(
    state: &AppState,
    runtime: &RuntimeDetails,
    lease_id: &Uuid,
    provider_cfg: &crate::config::RuntimeProviderConfig,
    failure_message: &'static str,
) -> ProviderReleaseOutcome {
    if provider_cfg
        .endpoint
        .as_deref()
        .map(str::trim)
        .is_none_or(str::is_empty)
    {
        warn!(
            runtime_id = %runtime.id,
            project_id = %runtime.project_id,
            provider = %provider_cfg.id,
            "runtime provider endpoint is not configured; release was not attempted"
        );
        return ProviderReleaseOutcome::default();
    }

    // Every caller has already committed the `cleanup_pending` quarantine and
    // returned its pooled connection. A timeout leaves that fence in place, so
    // the stop stays retryable instead of hanging the caller (or the whole
    // sequential sweep) on an unresponsive provider.
    match call_provider_endpoint(
        state,
        provider_cfg,
        "/runtime/release",
        &ProviderReleaseRequest {
            project_id: &runtime.project_id,
            runtime_id: &runtime.id,
            lease_id: Some(lease_id),
        },
        RUNTIME_PROVIDER_RELEASE_TIMEOUT,
    )
    .await
    {
        Ok(_) => ProviderReleaseOutcome {
            attempted: true,
            succeeded: true,
        },
        Err(error) => {
            warn!(
                runtime_id = %runtime.id,
                project_id = %runtime.project_id,
                provider = %provider_cfg.id,
                %error,
                "{failure_message}"
            );
            ProviderReleaseOutcome {
                attempted: true,
                succeeded: false,
            }
        }
    }
}

#[derive(Debug, Deserialize)]
pub(crate) struct RuntimeRemovePayload {
    #[serde(rename = "runtimeId", alias = "runtime_id")]
    pub(crate) runtime_id: String,
    pub(crate) reason: Option<String>,
}

#[derive(Debug, Serialize)]
pub(crate) struct RuntimeRemoveResponse {
    pub(crate) ok: bool,
    /// What the removal did to keep the workspace's work, as on a stop.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) flush: Option<FlushSummary>,
}

pub(crate) async fn runtime_remove(
    axum::extract::State(state): axum::extract::State<AppState>,
    headers: HeaderMap,
    axum::Json(payload): axum::Json<RuntimeRemovePayload>,
) -> Result<Json<RuntimeRemoveResponse>, (StatusCode, Json<ApiError>)> {
    let RuntimeRemovePayload { runtime_id, reason } = payload;
    let runtime_id =
        Uuid::from_str(&runtime_id).map_err(|_| bad_request("runtimeId must be a valid UUID"))?;

    let token_value = extract_agent_token(&headers)?.to_string();

    let auth_context =
        match verify_agent_token_with_scopes(&state.config, &token_value, &["agent.stop"]) {
            Ok(context) => {
                let Some(runtime_scope) = context.runtime_id else {
                    return Err(unauthorized("agent token missing runtime scope"));
                };
                if runtime_scope != runtime_id {
                    return Err(unauthorized("agent token runtime scope mismatch"));
                }
                StopAuth::Agent(context)
            }
            Err((status, payload)) => {
                if status != StatusCode::UNAUTHORIZED {
                    return Err((status, payload));
                }
                let user_context = authenticate_request(&state.config, &headers).await?;
                StopAuth::User(user_context)
            }
        };

    // Before this removal fences the runtime, let a hosted origin keep its
    // workspace's work. A removal the checks below refuse flushes nothing.
    let flushed = flush_workspace_before_stop(
        &state,
        &runtime_id,
        &StopOptions {
            source: "runtime_remove",
            reason: reason.clone(),
            skip_if_active_jobs: false,
            require_idle_timeout: false,
            allow_cleanup_pending_release: false,
            expected_identity: None,
        },
        Some((&auth_context, StopRequestKind::Remove)),
        FlushPolicy::REQUESTED,
        None,
    )
    .await;

    let removed = async {
        let mut connection = state
            .pool
            .get()
            .await
            .map_err(|error| internal_error(format!("failed to get connection: {error}")))?;
        let transaction = connection
            .transaction()
            .await
            .map_err(|error| internal_error(format!("failed to start transaction: {error}")))?;

        let runtime = fetch_runtime_for_update(&transaction, &runtime_id).await?;

        authorize_runtime_stop_request(
            &state,
            &transaction,
            &auth_context,
            &runtime,
            StopRequestKind::Remove,
        )
        .await?;

        if provider_runtime_missing_release_generation(&state, &runtime) {
            return Err((
                StatusCode::CONFLICT,
                Json(ApiError::new(
                    "provider-managed runtime is missing its active lease generation",
                )),
            ));
        }

        let mut stop_options = StopOptions {
            source: "runtime_remove",
            reason: reason.clone(),
            skip_if_active_jobs: false,
            require_idle_timeout: false,
            allow_cleanup_pending_release: false,
            expected_identity: None,
        };
        let stop_label = stop_options
            .reason
            .clone()
            .unwrap_or_else(|| stop_options.source.to_string());

        if let Some(lease_id) = runtime.active_lease_id {
            fetch_runtime_lease_for_update(&transaction, &lease_id).await?;
            if runtime_requires_provider_release(&state, &runtime) {
                let quarantine = quarantine_runtime_for_provider_release(
                    &transaction,
                    &runtime,
                    &lease_id,
                    &stop_label,
                    stop_options.source,
                )
                .await?;
                transaction.commit().await.map_err(|error| {
                    internal_error(format!(
                        "failed to commit runtime removal quarantine: {error}"
                    ))
                })?;
                if let Some(reason) = quarantine.earlier_stop_reason {
                    stop_options.reason = Some(reason);
                }
                publish_after_stop(
                    &state,
                    &quarantine.job_input_state_updates,
                    &quarantine.failed_browser_turns,
                    &quarantine.failed_claude_code_turns,
                );
                drop(connection);
                announce_committed_stop(&state, &runtime, &stop_options, None).await;

                let provider_release = release_runtime_via_provider(
                    &state,
                    &runtime,
                    Some(&lease_id),
                    "failed to stop runtime via provider during remove",
                )
                .await;
                if !provider_release.succeeded {
                    return Err((
                        StatusCode::BAD_GATEWAY,
                        Json(ApiError::new(
                            "runtime provider cleanup is still pending; retry removal",
                        )),
                    ));
                }

                let mut final_connection = state.pool.get().await.map_err(|error| {
                    internal_error(format!("failed to get removal connection: {error}"))
                })?;
                let final_transaction = final_connection.transaction().await.map_err(|error| {
                    internal_error(format!(
                        "failed to start removal finalization transaction: {error}"
                    ))
                })?;
                let current_runtime =
                    fetch_runtime_for_update(&final_transaction, &runtime.id).await?;
                if current_runtime.active_lease_id != Some(lease_id) {
                    return Err((
                        StatusCode::CONFLICT,
                        Json(ApiError::new(
                            "runtime lease generation is no longer current",
                        )),
                    ));
                }
                let mut final_options = stop_options.clone();
                final_options.allow_cleanup_pending_release = true;
                let outcome =
                    perform_runtime_stop(&final_transaction, &current_runtime, final_options)
                        .await?;
                record_runtime_event(
                    &final_transaction,
                    &runtime.id,
                    &runtime.project_id,
                    "provider_release_acknowledged",
                    json!({
                        "provider": runtime.provider,
                        "runtimeLeaseId": lease_id,
                    }),
                )
                .await?;
                final_transaction
                    .execute(
                        "update runtimes
                     set status = 'removed', endpoint_url = null, task_ref = null,
                         drain_expires_at = null,
                         last_seen_at = now(), updated_at = now()
                     where id = $1",
                        &[&runtime.id],
                    )
                    .await
                    .map_err(|error| {
                        internal_error(format!("failed to mark runtime removed: {error}"))
                    })?;
                final_transaction.commit().await.map_err(|error| {
                    internal_error(format!("failed to commit runtime removal: {error}"))
                })?;
                publish_after_stop(
                    &state,
                    &outcome.job_input_state_updates,
                    &outcome.failed_browser_turns,
                    &outcome.failed_claude_code_turns,
                );
                // Runtime preferences and tunnel revocation may perform nested
                // work; never retain the sole database connection across them.
                drop(final_connection);

                state
                    .runtime_preferences
                    .clear_runtime(&runtime.project_id, &runtime.id)
                    .await;
                if let Err((status, payload)) = revoke_tunnels_for_scope(
                    &state,
                    &runtime.project_id,
                    Some(&runtime.id),
                    outcome.released_runtime_lease_id.as_ref(),
                    &stop_label,
                )
                .await
                {
                    warn!(
                        runtime_id = %runtime.id,
                        project_id = %runtime.project_id,
                        %status,
                        error = payload.0.message,
                        "failed to revoke tunnels after runtime removal"
                    );
                }
                return Ok(());
            }
        }

        let outcome = perform_runtime_stop(&transaction, &runtime, stop_options.clone()).await?;

        // Mark runtime as removed and clear endpoint/task
        transaction
            .execute(
                "update runtimes
             set status = 'removed',
                 drain_expires_at = null,
                 endpoint_url = null,
                 task_ref = null,
                 last_seen_at = now(),
                 updated_at = now()
             where id = $1",
                &[&runtime.id],
            )
            .await
            .map_err(|error| internal_error(format!("failed to mark runtime removed: {error}")))?;
        // A removed private runtime keeps no working token, whoever removed
        // it: its agent cannot register it again, only a fresh mint can.
        if super::access::runtime_is_private_self_hosted(
            &state,
            &runtime.provider,
            &runtime.capabilities,
        ) {
            super::revocation::rotate_runtime_token_generation(&transaction, &runtime.id).await?;
        }

        // Clear preference if it points to this runtime.
        state
            .runtime_preferences
            .clear_runtime(&runtime.project_id, &runtime.id)
            .await;

        transaction.commit().await.map_err(|error| {
            internal_error(format!("failed to commit runtime removal: {error}"))
        })?;
        publish_after_stop(
            &state,
            &outcome.job_input_state_updates,
            &outcome.failed_browser_turns,
            &outcome.failed_claude_code_turns,
        );
        drop(connection);
        announce_committed_stop(
            &state,
            &runtime,
            &stop_options,
            outcome.skip_reason.as_deref(),
        )
        .await;

        // Revoke tunnels for this runtime scope.
        if let Err((status, payload)) = revoke_tunnels_for_scope(
            &state,
            &runtime.project_id,
            Some(&runtime.id),
            outcome.released_runtime_lease_id.as_ref(),
            &stop_label,
        )
        .await
        {
            warn!(
                runtime_id = %runtime.id,
                project_id = %runtime.project_id,
                %status,
                error = payload.0.message,
                "failed to revoke tunnels after runtime removal"
            );
        }

        Ok::<_, (StatusCode, Json<ApiError>)>(())
    }
    .await;
    // A removal that did not fence the runtime lifts the flush's save fence.
    let flush = flushed.resume_unless_fenced(&state, &runtime_id).await;
    removed?;
    Ok(Json(RuntimeRemoveResponse {
        ok: true,
        flush: Some(flush),
    }))
}

/// What a stop publishes once its transaction commits: the inputs it
/// rejected; each browser turn it failed, whose run's end and reserve
/// give-back are written first, on connections of their own, then published
/// with a `credits.updated` for an org that got a reserve back
/// ([`finish_failed_browser_turn`]); and each local-engine turn it failed: its
/// run's end, Home row and failure message are written first, on connections
/// of their own, then published ([`finish_failed_claude_code_turn`]).
fn publish_after_stop(
    state: &AppState,
    job_input_state_updates: &[crate::send_intents::JobInputStateUpdate],
    failed_browser_turns: &[FailedBrowserTurn],
    failed_claude_code_turns: &[FailedClaudeCodeTurn],
) {
    crate::send_intents::publish_job_input_state_updates(state, job_input_state_updates);
    if !failed_browser_turns.is_empty() {
        // Some callers hold their stop's connection until this returns: the
        // writes wait for a pool slot of their own.
        let state = state.clone();
        let turns = failed_browser_turns.to_vec();
        tokio::spawn(async move {
            for turn in &turns {
                finish_failed_browser_turn(&state, turn).await;
            }
        });
    }
    if !failed_claude_code_turns.is_empty() {
        // Some callers hold their stop's connection until this returns: the
        // writes wait for a pool slot of their own.
        let state = state.clone();
        let turns = failed_claude_code_turns.to_vec();
        tokio::spawn(async move {
            for turn in &turns {
                finish_failed_claude_code_turn(&state, turn).await;
            }
        });
    }
}

/// How many times [`finish_failed_claude_code_turn`] tries to write what a
/// stop leaves of a local-engine turn, and how long it waits after a failed
/// try, times the tries so far.
const FAILED_CLAUDE_CODE_TURN_WRITE_ATTEMPTS: u32 = 3;
const FAILED_CLAUDE_CODE_TURN_WRITE_BACKOFF: std::time::Duration =
    std::time::Duration::from_millis(250);

/// Writes and publishes what a stop leaves of a local-engine turn it failed
/// ([`write_and_publish_failed_claude_code_turn`]), trying again on an error.
/// After its last failed try it publishes nothing, so no Studio shows an end
/// that a reload would not: while local-engine turns are on for anyone, the
/// idle sweep writes the turn's end later and publishes it then
/// (`sweeps::repair_stopped_claude_code_turns`).
pub(crate) async fn finish_failed_claude_code_turn(state: &AppState, turn: &FailedClaudeCodeTurn) {
    let mut attempt = 1;
    loop {
        match write_and_publish_failed_claude_code_turn(state, turn).await {
            Ok(_) => return,
            Err((status, Json(error))) => {
                warn!(
                    job_id = %turn.job_id,
                    attempt,
                    status = status.as_u16(),
                    error = %error.message,
                    "failed to record the end of a Claude Code turn a runtime stop failed"
                );
                if attempt >= FAILED_CLAUDE_CODE_TURN_WRITE_ATTEMPTS {
                    warn!(
                        job_id = %turn.job_id,
                        "left the end of a Claude Code turn a runtime stop failed to the idle sweep"
                    );
                    return;
                }
                tokio::time::sleep(FAILED_CLAUDE_CODE_TURN_WRITE_BACKOFF * attempt).await;
                attempt += 1;
            }
        }
    }
}

/// One try at what a stop leaves of a local-engine turn it failed: writes it
/// ([`record_failed_claude_code_turn`]), then publishes what that write
/// recorded, the failure message and the run's end. Nothing is published
/// unless the write committed, and a write that finds the turn's end already
/// written publishes nothing again. Returns whether it wrote anything.
pub(super) async fn write_and_publish_failed_claude_code_turn(
    state: &AppState,
    turn: &FailedClaudeCodeTurn,
) -> Result<bool, (StatusCode, Json<ApiError>)> {
    let RecordedClaudeCodeTurnEnd { message, ended_run } =
        record_failed_claude_code_turn(state, turn).await?;
    let wrote = message.is_some() || ended_run;
    if let Some(message) = message {
        crate::conversations::publish_conversation_message_event(&state.events, &message);
    }
    if let (true, Some(run_id)) = (ended_run, turn.run_id) {
        super::sweeps::publish_failed_run(
            state,
            turn.project_id,
            run_id,
            turn.job_id,
            turn.conversation_id,
            "failed",
            crate::claude_code_lane::MACHINE_STOPPED_MESSAGE,
            crate::claude_code_lane::MACHINE_STOPPED,
        )
        .await;
    }
    Ok(wrote)
}

/// What [`record_failed_claude_code_turn`] wrote, which is what is published.
#[derive(Debug, Default)]
pub(crate) struct RecordedClaudeCodeTurnEnd {
    /// The failure message it recorded in the turn's conversation.
    pub(crate) message: Option<crate::conversations::ConversationMessageRow>,
    /// Whether it ended the turn's run, and wrote the run's Home row.
    pub(crate) ended_run: bool,
}

/// Writes what a stop leaves of a local-engine turn it failed
/// ([`FailedClaudeCodeTurn`]), once the stop has committed, in a short
/// transaction of its own that holds no runtime: while its run is still
/// unfinished, the run's failure and its Home row, then the failure message
/// in its conversation, which carries what its author's Studio words it by
/// (`claude_code_lane::stamp_failure`), unlike a failed browser turn's, which
/// records none. The message is the write's receipt: a turn whose message is
/// already there is left as it is, so a write tried again, or a second writer
/// (the idle sweep's repair, on this controller or another), records nothing
/// twice. Only the controller's own message counts: one nobody wrote, of the
/// turn's run, with the controller's `claudeCode` stamp, which no recorded
/// message keeps (`claude_code_lane::strip_client_marks`). A message a member
/// or the service role records with the turn's `jobId` and kind never stands
/// in for it, so it cannot keep the turn's run unfinished. Returns what it
/// wrote, to publish.
pub(crate) async fn record_failed_claude_code_turn(
    state: &AppState,
    turn: &FailedClaudeCodeTurn,
) -> Result<RecordedClaudeCodeTurnEnd, (StatusCode, Json<ApiError>)> {
    let message = crate::claude_code_lane::MACHINE_STOPPED_MESSAGE;
    let mut connection = state.pool.get().await.map_err(|error| {
        internal_error(format!(
            "failed to get a connection for a stopped Claude Code turn: {error}"
        ))
    })?;
    let transaction = connection.transaction().await.map_err(|error| {
        internal_error(format!(
            "failed to start the end of a stopped Claude Code turn: {error}"
        ))
    })?;
    // The conversation's row first, held to the commit: everything below
    // locks it too (the message and the conversation's own update, the Home
    // row, and the run's notification at the commit), and this write takes
    // it before it takes the run's. A second writer waits here until the
    // first has committed, then finds its receipt. A conversation deleted
    // since the stop gets no message.
    let conversation_id = match turn.conversation_id {
        Some(conversation_id) => transaction
            .query_opt(
                "select id from conversations where id = $1 for no key update",
                &[&conversation_id],
            )
            .await
            .map_err(|error| {
                internal_error(format!(
                    "failed to lock a stopped Claude Code turn's conversation: {error}"
                ))
            })?
            .map(|_| conversation_id),
        None => None,
    };
    if let Some(conversation_id) = conversation_id {
        let recorded: bool = transaction
            .query_one(
                "select exists (
                     select 1 from conversation_messages
                      where conversation_id = $1
                        and role = 'assistant'
                        and created_by is null
                        and run_id is not distinct from $4
                        and metadata ->> 'jobId' = $2
                        and metadata ->> 'kind' = $3
                        and metadata -> 'claudeCode' is not null
                 )",
                &[
                    &conversation_id,
                    &turn.job_id.to_string(),
                    &crate::claude_code_lane::MACHINE_STOPPED,
                    &turn.run_id,
                ],
            )
            .await
            .map_err(|error| {
                internal_error(format!(
                    "failed to look for a stopped Claude Code turn's message: {error}"
                ))
            })?
            .get(0);
        if recorded {
            return Ok(RecordedClaudeCodeTurnEnd::default());
        }
    }
    // The run's end before its message: a failed run's `run.failed` already
    // notifies everyone in its conversation, at the commit, and the reply
    // notification stays silent for a message whose run has failed. A message
    // written first would notify everyone a second time.
    let mut ended_run = false;
    if let Some(run_id) = turn.run_id {
        let ended = transaction
            .execute(
                "update runs
                 set status = 'failed',
                     progress = greatest(progress, 100),
                     progress_stage = null,
                     last_message = $2,
                     updated_at = now()
                 where id = $1
                   and status in ('queued', 'in_progress', 'awaiting_approval')",
                &[&run_id, &message],
            )
            .await
            .map_err(|error| {
                internal_error(format!(
                    "failed to fail the run of a Claude Code turn: {error}"
                ))
            })?;
        if ended > 0 {
            ended_run = true;
            crate::activity::record_run_completed(
                &transaction,
                &turn.project_id,
                &run_id,
                turn.conversation_id,
                None,
                &turn.payload,
                false,
                None,
            )
            .await;
        }
    }
    let recorded = match conversation_id {
        Some(conversation_id) => {
            let mut metadata = json!({
                "source": "controller",
                "kind": crate::claude_code_lane::MACHINE_STOPPED,
                "outcome": "failed",
                "messageType": "error",
                "jobId": turn.job_id,
                "runId": turn.run_id,
                "errorMessage": message,
                "agent": turn.payload.pointer("/metadata/agent").cloned(),
            });
            if let Some(map) = metadata.as_object_mut() {
                crate::claude_code_lane::stamp_failure(
                    map,
                    crate::claude_code_lane::MACHINE_STOPPED,
                    turn.claude_code_login_id,
                );
            }
            Some(
                crate::conversations::record_controller_assistant_message(
                    &transaction,
                    &turn.project_id,
                    &conversation_id,
                    turn.session_id,
                    turn.prompt_id,
                    turn.run_id,
                    message,
                    &metadata,
                )
                .await?,
            )
        }
        None => None,
    };
    transaction.commit().await.map_err(|error| {
        internal_error(format!(
            "failed to commit the end of a stopped Claude Code turn: {error}"
        ))
    })?;
    Ok(RecordedClaudeCodeTurnEnd {
        message: recorded,
        ended_run,
    })
}

/// Fails the local-engine turns (crate::claude_code_lane) `runtime` leased, as
/// many as it ran at once (11.23), as `claude_code_machine_stopped`: such a
/// turn runs once, on its person's own
/// computer, so a stop never requeues or moves it. Waiting ones have no pin
/// and keep waiting for a computer of their person's (11.7); one still pinned
/// to the stopped runtime, which version 2 never queues, is failed too. Only
/// the job is failed here, in the stop's transaction, which holds the
/// runtime's row; the rest is written once the stop has committed
/// ([`FailedClaudeCodeTurn`]).
async fn fail_claude_code_jobs_for_unavailable_runtime(
    transaction: &Transaction<'_>,
    runtime: &RuntimeDetails,
) -> Result<Vec<FailedClaudeCodeTurn>, (StatusCode, Json<ApiError>)> {
    let message = crate::claude_code_lane::MACHINE_STOPPED_MESSAGE;
    let failed_rows = transaction
        .query(
            "update agent_jobs
             set status = 'failed',
                 outcome = 'failed',
                 summary = $3,
                 error_message = $3,
                 leased_by_runtime_id = null,
                 lease_expires_at = null,
                 active_input_ready_runtime_id = null,
                 active_input_ready_expires_at = null,
                 active_input_ready_turn_id = null,
                 heartbeat_at = null,
                 completed_at = now(),
                 updated_at = now()
             where project_id = $2
               and (
                 (leased_by_runtime_id = $1 and status = 'leased')
                 or (target_runtime_id = $1 and status = 'queued')
               )
               and engine is not null
             returning id, project_id, run_id, conversation_id, session_id, prompt_id,
                       payload, claude_code_login_id",
            &[&runtime.id, &runtime.project_id, &message],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to fail Claude Code turns for unavailable runtime: {error}"
            ))
        })?;

    Ok(failed_rows
        .iter()
        .map(FailedClaudeCodeTurn::from_job_row)
        .collect())
}

/// Writes and publishes what a stop leaves of a browser turn it failed
/// ([`write_and_publish_failed_browser_turn`]), trying again on an error as
/// often, and after as long, as for a local-engine turn
/// ([`FAILED_CLAUDE_CODE_TURN_WRITE_ATTEMPTS`]). After its last failed try it
/// publishes nothing, so no Studio shows an end that a reload would not: the
/// idle sweep writes the turn's end later and publishes it then
/// (`sweeps::repair_stopped_browser_turns`).
pub(crate) async fn finish_failed_browser_turn(state: &AppState, turn: &FailedBrowserTurn) {
    let mut attempt = 1;
    loop {
        match write_and_publish_failed_browser_turn(state, turn).await {
            Ok(_) => return,
            Err((status, Json(error))) => {
                warn!(
                    job_id = %turn.job_id,
                    run_id = ?turn.run_id,
                    session_id = ?turn.session_id,
                    attempt,
                    status = status.as_u16(),
                    error = %error.message,
                    "failed to record the end of a browser turn a runtime stop failed"
                );
                if attempt >= FAILED_CLAUDE_CODE_TURN_WRITE_ATTEMPTS {
                    warn!(
                        job_id = %turn.job_id,
                        "left the end of a browser turn a runtime stop failed to the idle sweep"
                    );
                    return;
                }
                tokio::time::sleep(FAILED_CLAUDE_CODE_TURN_WRITE_BACKOFF * attempt).await;
                attempt += 1;
            }
        }
    }
}

/// One try at what a stop leaves of a browser turn it failed: writes it
/// ([`record_failed_browser_turn`]), then publishes what that write did: the
/// run's end, as `run.completed` with the turn's sentence and its
/// transport's `failureCode`, and a `credits.updated` for the org it gave the
/// turn's reserve back to, with any failure of the turn's message whose sum
/// that changed (crate::message_credits). Nothing is published unless the
/// write committed, and a write that finds the turn's run already ended
/// publishes nothing again. Returns whether it ended the run.
pub(super) async fn write_and_publish_failed_browser_turn(
    state: &AppState,
    turn: &FailedBrowserTurn,
) -> Result<bool, (StatusCode, Json<ApiError>)> {
    let RecordedBrowserTurnEnd {
        ended_run,
        refunded_org_id,
    } = record_failed_browser_turn(state, turn).await?;
    if let (true, Some(run_id)) = (ended_run, turn.run_id) {
        super::sweeps::publish_failed_run(
            state,
            turn.project_id,
            run_id,
            turn.job_id,
            turn.conversation_id,
            "failed",
            turn.transport.sentence(),
            turn.transport.failure_code(),
        )
        .await;
    }
    if let Some(org_id) = refunded_org_id {
        crate::credits::spawn_credits_updated(
            state,
            org_id,
            crate::credits::CREDITS_UPDATED_LEDGER,
        );
        // The turn writes no failure of its own; one of its message written
        // before its reserve came back says what the message cost now.
        crate::message_credits::refresh_and_publish(state, turn.project_id, turn.job_id).await;
    }
    Ok(ended_run)
}

/// What [`record_failed_browser_turn`] wrote, which is what is published.
#[derive(Debug, Default, Eq, PartialEq)]
pub(crate) struct RecordedBrowserTurnEnd {
    /// Whether it ended the turn's run.
    pub(crate) ended_run: bool,
    /// The org it gave the turn's managed-AI reserve back to.
    pub(crate) refunded_org_id: Option<Uuid>,
}

/// Writes what a stop leaves of a browser turn it failed
/// ([`FailedBrowserTurn`]), once the stop has committed, in a short
/// transaction of its own that holds no runtime
/// ([`record_failed_browser_turn_in`]). Returns what it wrote, to publish.
pub(crate) async fn record_failed_browser_turn(
    state: &AppState,
    turn: &FailedBrowserTurn,
) -> Result<RecordedBrowserTurnEnd, (StatusCode, Json<ApiError>)> {
    if turn.run_id.is_none() {
        return Ok(RecordedBrowserTurnEnd::default());
    }
    let label = turn.transport.label();
    let mut connection = state.pool.get().await.map_err(|error| {
        internal_error(format!(
            "failed to get a connection for a stopped {label} turn: {error}"
        ))
    })?;
    let transaction = connection.transaction().await.map_err(|error| {
        internal_error(format!(
            "failed to start the end of a stopped {label} turn: {error}"
        ))
    })?;
    let recorded = record_failed_browser_turn_in(&transaction, turn).await?;
    transaction.commit().await.map_err(|error| {
        internal_error(format!(
            "failed to commit the end of a stopped {label} turn: {error}"
        ))
    })?;
    Ok(recorded)
}

/// [`record_failed_browser_turn`] in `transaction`, which holds no runtime,
/// nor anything else a dispatch takes before a chat: while the turn's run is
/// still unfinished, it fails the run with the turn's sentence, then gives
/// back the turn's managed-AI reserve when it left the person nothing, as for
/// any failed turn (crate::system_turns::give_back_reserve_of_lost_browser_turn).
/// It records no message and no Home row.
///
/// The run's end is the write's receipt. Only the service role writes runs,
/// and once its job has failed nothing else ends a browser turn's run but a
/// space's delete, which cancels it: a run that is no longer unfinished says
/// its end is written, so a write tried again, or a second writer (the idle
/// sweep's repair, on this controller or another), writes and gives back
/// nothing twice. The run ends only while the turn's own job is the browser
/// job a stop failed in that run, so no other turn ends it. The ledger also
/// keeps the give-back once (`managed-ai-refund:{prompt}`).
pub(crate) async fn record_failed_browser_turn_in(
    transaction: &Transaction<'_>,
    turn: &FailedBrowserTurn,
) -> Result<RecordedBrowserTurnEnd, (StatusCode, Json<ApiError>)> {
    let Some(run_id) = turn.run_id else {
        return Ok(RecordedBrowserTurnEnd::default());
    };
    let label = turn.transport.label();
    // The conversation's row first, held to the commit: the run's end locks
    // it too, through its notification at the commit, and this write takes it
    // before the run's row and the org's credit balance, as a dispatch into
    // the chat takes it before the balance. Only `for key share`, the lock
    // that notification takes, since this write never changes the
    // conversation: it still waits for a dispatch's `for update`, but a
    // sweep that settles a turn's credits and then writes into the chat never
    // waits on it, so the two never deadlock over the balance. A second writer
    // takes the same lock, then waits for the run's row until the first has
    // committed, and finds the run ended. A conversation deleted since the
    // stop is not there to lock, and took the turn's run and job with it, so
    // nothing below matches: the write ends nothing, and fails nothing.
    if let Some(conversation_id) = turn.conversation_id {
        transaction
            .query_opt(
                "select id from conversations where id = $1 for key share",
                &[&conversation_id],
            )
            .await
            .map_err(|error| {
                internal_error(format!(
                    "failed to lock a stopped {label} turn's conversation: {error}"
                ))
            })?;
    }
    let sentence = turn.transport.sentence();
    let ended = transaction
        .execute(
            "update runs
             set status = 'failed',
                 progress = greatest(progress, 100),
                 progress_stage = null,
                 last_message = $2,
                 updated_at = now()
             where id = $1
               and status in ('queued', 'in_progress', 'awaiting_approval')
               and exists (
                   select 1 from agent_jobs
                    where agent_jobs.id = $3
                      and agent_jobs.project_id = $4
                      and agent_jobs.run_id = $1
                      and agent_jobs.status = 'failed'
                      and agent_jobs.error_message = $2
               )",
            &[&run_id, &sentence, &turn.job_id, &turn.project_id],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to fail the run of a stopped {label} turn: {error}"
            ))
        })?;
    if ended == 0 {
        return Ok(RecordedBrowserTurnEnd::default());
    }
    // A failed browser turn is judged as any failed turn: it costs nothing
    // when it left the person nothing, and a card's browser turn follows its
    // own rule (crate::system_turns). A failed give-back is logged and the run
    // ends anyway, unless a retry may pass (a deadlock): then this write fails.
    let refunded_org_id = crate::system_turns::give_back_reserve_of_lost_browser_turn(
        transaction,
        &turn.project_id,
        &turn.job_id,
        Some(run_id),
        turn.prompt_id,
        &turn.payload,
    )
    .await?;
    Ok(RecordedBrowserTurnEnd {
        ended_run: true,
        refunded_org_id,
    })
}

/// Fails the turns of `transport` leased by or queued for `runtime` with its
/// sentence ([`BrowserTransport::sentence`]). Such a turn never moves to
/// another runtime, so its job keeps its exact target, for diagnostics. Only
/// the job fails here, in the stop's transaction, which holds the runtime's
/// row; the run's end and the reserve are written once the stop has committed
/// ([`FailedBrowserTurn`]).
async fn fail_browser_jobs_for_unavailable_runtime(
    transaction: &Transaction<'_>,
    runtime: &RuntimeDetails,
    transport: BrowserTransport,
) -> Result<Vec<FailedBrowserTurn>, (StatusCode, Json<ApiError>)> {
    let failed_rows = transaction
        .query(
            &format!(
                "update agent_jobs
                 set status = 'failed',
                     outcome = 'failed',
                     summary = $3,
                     error_message = $3,
                     leased_by_runtime_id = null,
                     lease_expires_at = null,
                     active_input_ready_runtime_id = null,
                     active_input_ready_expires_at = null,
                     active_input_ready_turn_id = null,
                     heartbeat_at = null,
                     completed_at = now(),
                     updated_at = now()
                 where project_id = $2
                   and (
                     (leased_by_runtime_id = $1 and status = 'leased')
                     or (target_runtime_id = $1 and status = 'queued')
                   )
                   and {BROWSER_TRANSPORT_SQL} = $4
                 returning id, project_id, run_id, conversation_id, session_id, prompt_id,
                           payload"
            ),
            &[
                &runtime.id,
                &runtime.project_id,
                &transport.sentence(),
                &transport.transport(),
            ],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to fail {} jobs for unavailable runtime: {error}",
                transport.label()
            ))
        })?;

    Ok(failed_rows
        .iter()
        .map(|row| FailedBrowserTurn::from_job_row(row, transport))
        .collect())
}

pub(super) async fn resolve_jobs_for_unavailable_runtime(
    transaction: &Transaction<'_>,
    runtime: &RuntimeDetails,
    requeue_reason: &str,
) -> Result<UnavailableRuntimeJobDisposition, (StatusCode, Json<ApiError>)> {
    // Browser-bound turns cannot safely move to another runtime: Personal is
    // tied to a device-local profile, while Shared is tied to the exact page
    // and browser process visible to the user. Fail both transports closed and
    // leave their exact target recorded for diagnostics.
    let mut failed_browser_turns = Vec::new();
    for transport in BrowserTransport::ALL {
        failed_browser_turns.extend(
            fail_browser_jobs_for_unavailable_runtime(transaction, runtime, transport).await?,
        );
    }
    let failed_browser_jobs = |transport: BrowserTransport| {
        failed_browser_turns
            .iter()
            .filter(|turn| turn.transport == transport)
            .map(|turn| turn.job_id)
            .collect::<Vec<_>>()
    };
    let failed_personal_browser_jobs = failed_browser_jobs(BrowserTransport::Personal);
    let failed_shared_browser_jobs = failed_browser_jobs(BrowserTransport::Shared);
    // A local-engine turn runs once, on its person's own computer: it fails
    // here, and the requeue below never touches it.
    let failed_claude_code_turns =
        fail_claude_code_jobs_for_unavailable_runtime(transaction, runtime).await?;

    let requeued_rows = transaction
        .query(
            &format!(
                "update agent_jobs
                 set status = 'queued',
                     leased_by_runtime_id = null,
                     lease_expires_at = null,
                     leased_at = null,
                     active_input_ready_runtime_id = null,
                     active_input_ready_expires_at = null,
                     active_input_ready_turn_id = null,
                     heartbeat_at = null,
                     target_runtime_id = null,
                     -- A turn that never started and still waits for an
                     -- earlier turn was not interrupted (`message_turns`): it
                     -- keeps waiting, unpinned and without a stamp of its
                     -- own. The requeue expiry fails it only with a turn it
                     -- waits for.
                     payload = case
                         when status = 'queued'
                              and lease_attempts = 0
                              and {waits_for_an_earlier_turn}
                         then payload
                         else payload || jsonb_build_object(
                             'requeuedAt', to_jsonb(now()),
                             'requeuedReason', $3::text
                         )
                     end,
                     updated_at = now()
                 where project_id = $2
                   and (
                     (leased_by_runtime_id = $1 and status = 'leased')
                     or (target_runtime_id = $1 and status = 'queued')
                   )
                   and {BROWSER_TRANSPORT_SQL} not in ('desktop-personal', 'shared')
                   and engine is null
                 returning id, not (payload ? 'required_runtime_id') as can_recover",
                waits_for_an_earlier_turn =
                    crate::message_turns::waits_for_an_earlier_turn!("agent_jobs"),
            ),
            &[&runtime.id, &runtime.project_id, &requeue_reason],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to requeue jobs for unavailable runtime: {error}"
            ))
        })?;
    // Keep every job in the stop event, input rejection and interruption
    // bookkeeping. A lost placement waits only for failure settlement, so it
    // must never cause a machine to start.
    let recovery_job_count = requeued_rows
        .iter()
        .filter(|row| row.get::<_, bool>("can_recover"))
        .count();
    let requeued_jobs = requeued_rows
        .into_iter()
        .map(|row| row.get::<_, Uuid>("id"))
        .collect::<Vec<_>>();
    super::run_interruptions::mark_interrupted_runs(
        transaction,
        &runtime.project_id,
        &requeued_jobs,
        requeue_reason,
    )
    .await?;

    let mut job_input_state_updates = Vec::new();
    for job_id in failed_personal_browser_jobs
        .iter()
        .chain(failed_shared_browser_jobs.iter())
        .chain(failed_claude_code_turns.iter().map(|turn| &turn.job_id))
        .chain(requeued_jobs.iter())
    {
        job_input_state_updates.extend(
            crate::send_intents::reject_unacknowledged_inputs_for_job(
                transaction,
                job_id,
                UNAVAILABLE_RUNTIME_INPUT_REJECTION,
            )
            .await?,
        );
    }

    for (transport, job_ids) in [
        (BrowserTransport::Personal, &failed_personal_browser_jobs),
        (BrowserTransport::Shared, &failed_shared_browser_jobs),
    ] {
        if job_ids.is_empty() {
            continue;
        }
        let mut run_ids = failed_browser_turns
            .iter()
            .filter(|turn| turn.transport == transport)
            .filter_map(|turn| turn.run_id)
            .collect::<Vec<_>>();
        run_ids.sort_unstable();
        run_ids.dedup();
        record_runtime_event(
            transaction,
            &runtime.id,
            &runtime.project_id,
            transport.failure_code(),
            json!({
                "transport": transport.transport(),
                "error": transport.sentence(),
                "job_ids": job_ids,
                "run_ids": run_ids,
            }),
        )
        .await?;
    }

    Ok(UnavailableRuntimeJobDisposition {
        requeued_jobs,
        recovery_job_count,
        failed_personal_browser_jobs,
        failed_shared_browser_jobs,
        job_input_state_updates,
        failed_browser_turns,
        failed_claude_code_turns,
    })
}

pub(crate) async fn perform_runtime_stop(
    transaction: &Transaction<'_>,
    runtime: &RuntimeDetails,
    options: StopOptions,
) -> Result<StopOutcome, (StatusCode, Json<ApiError>)> {
    let now = Utc::now();

    if let Some(reason) = options.identity_skip_reason(runtime) {
        return Ok(StopOutcome::skipped(reason));
    }

    if options.require_idle_timeout {
        let Some(last_seen_at) = runtime.last_seen_at else {
            return Ok(StopOutcome::skipped("missing_last_seen"));
        };
        if runtime.idle_ttl_seconds <= 0 {
            return Ok(StopOutcome::skipped("idle_ttl_not_positive"));
        }
        let cutoff = last_seen_at + ChronoDuration::seconds(runtime.idle_ttl_seconds.into());
        if cutoff > now {
            return Ok(StopOutcome::skipped("runtime_recently_seen"));
        }
    }

    if options.skip_if_active_jobs {
        let has_active_jobs = runtime_has_active_hosted_jobs(transaction, &runtime.id).await?;

        if has_active_jobs && !matches!(runtime.status.as_str(), "stopped" | "offline" | "removed")
        {
            return Ok(StopOutcome::skipped("active_jobs"));
        }
    }

    let requeue_reason = options.reason.as_deref().unwrap_or(options.source);
    let job_disposition =
        resolve_jobs_for_unavailable_runtime(transaction, runtime, requeue_reason).await?;
    let requeued_jobs = job_disposition.requeued_jobs;
    let recovery_job_count = job_disposition.recovery_job_count;
    let failed_personal_browser_jobs = job_disposition.failed_personal_browser_jobs;
    let failed_shared_browser_jobs = job_disposition.failed_shared_browser_jobs;
    let job_input_state_updates = job_disposition.job_input_state_updates;
    let failed_browser_turns = job_disposition.failed_browser_turns;
    let failed_claude_code_turns = job_disposition.failed_claude_code_turns;

    if should_skip_stop_for_terminal_runtime(runtime) {
        // Job reconciliation may still have changed rows that must commit, but
        // a terminal runtime must retain its status and its last `stopped`
        // event. Rewriting `removed` to `stopped` (or appending another event)
        // would invalidate the ordered provider acknowledgement used by strict
        // idempotent cleanup.
        let status_changed = !requeued_jobs.is_empty()
            || !failed_personal_browser_jobs.is_empty()
            || !failed_shared_browser_jobs.is_empty()
            || !failed_claude_code_turns.is_empty();
        return Ok(StopOutcome {
            status_changed,
            requeued_jobs,
            recovery_job_count,
            failed_personal_browser_jobs,
            failed_shared_browser_jobs,
            job_input_state_updates,
            failed_browser_turns,
            failed_claude_code_turns,
            skip_reason: Some("already_stopped".to_string()),
            released_runtime_lease_id: None,
        });
    }

    transaction
        .execute(
            "update runtimes
             set status = 'stopped',
                 drain_expires_at = null,
                 endpoint_url = null,
                 task_ref = null,
                 last_seen_at = now(),
                 updated_at = now()
             where id = $1",
            &[&runtime.id],
        )
        .await
        .map_err(|error| internal_error(format!("failed to update runtime status: {error}")))?;

    let mut released_runtime_lease_id = None;
    if let Some(lease_id) = runtime.active_lease_id {
        mark_runtime_lease_released(
            transaction,
            &runtime.id,
            &lease_id,
            options.allow_cleanup_pending_release,
        )
        .await?;
        released_runtime_lease_id = Some(lease_id);
    }

    release_origin_instances_for_runtime(transaction, &runtime.id).await?;

    let event_payload = {
        let mut event_data = JsonMap::new();
        event_data.insert(
            "status".to_string(),
            JsonValue::String(runtime.status.clone()),
        );
        event_data.insert(
            "provider".to_string(),
            JsonValue::String(runtime.provider.clone()),
        );
        if let Some(reason) = options.reason.as_ref() {
            event_data.insert("reason".to_string(), JsonValue::String(reason.clone()));
        }
        if let Some(last_seen_at) = runtime.last_seen_at {
            event_data.insert(
                "last_seen_at".to_string(),
                JsonValue::String(last_seen_at.to_rfc3339()),
            );
            let idle_seconds = (now - last_seen_at).num_seconds();
            if idle_seconds > 0 {
                event_data.insert(
                    "idle_duration_seconds".to_string(),
                    JsonValue::from(idle_seconds),
                );
            }
        }
        event_data.insert(
            "idle_ttl_seconds".to_string(),
            JsonValue::from(runtime.idle_ttl_seconds),
        );
        if !requeued_jobs.is_empty() {
            let jobs: Vec<JsonValue> = requeued_jobs
                .iter()
                .map(|job_id| JsonValue::String(job_id.to_string()))
                .collect();
            event_data.insert("requeued_jobs".to_string(), JsonValue::Array(jobs));
        }
        if !failed_personal_browser_jobs.is_empty() {
            let jobs: Vec<JsonValue> = failed_personal_browser_jobs
                .iter()
                .map(|job_id| JsonValue::String(job_id.to_string()))
                .collect();
            event_data.insert(
                "failed_personal_browser_jobs".to_string(),
                JsonValue::Array(jobs),
            );
            event_data.insert(
                "personal_browser_error".to_string(),
                JsonValue::String(PERSONAL_BROWSER_DISCONNECTED_ERROR.to_string()),
            );
        }
        if !failed_shared_browser_jobs.is_empty() {
            let jobs: Vec<JsonValue> = failed_shared_browser_jobs
                .iter()
                .map(|job_id| JsonValue::String(job_id.to_string()))
                .collect();
            event_data.insert(
                "failed_shared_browser_jobs".to_string(),
                JsonValue::Array(jobs),
            );
            event_data.insert(
                "shared_browser_error".to_string(),
                JsonValue::String(SHARED_BROWSER_DISCONNECTED_ERROR.to_string()),
            );
        }
        if !failed_claude_code_turns.is_empty() {
            let jobs: Vec<JsonValue> = failed_claude_code_turns
                .iter()
                .map(|turn| JsonValue::String(turn.job_id.to_string()))
                .collect();
            event_data.insert(
                "failed_claude_code_jobs".to_string(),
                JsonValue::Array(jobs),
            );
        }
        JsonValue::Object(event_data)
    };

    record_runtime_event(
        transaction,
        &runtime.id,
        &runtime.project_id,
        "stopped",
        event_payload,
    )
    .await?;

    info!(
        runtime_id = %runtime.id,
        project_id = %runtime.project_id,
        requeued_job_count = requeued_jobs.len(),
        failed_personal_browser_job_count = failed_personal_browser_jobs.len(),
        failed_shared_browser_job_count = failed_shared_browser_jobs.len(),
        failed_claude_code_job_count = failed_claude_code_turns.len(),
        source = options.source,
        "runtime stopped"
    );

    Ok(StopOutcome {
        status_changed: true,
        requeued_jobs,
        recovery_job_count,
        failed_personal_browser_jobs,
        failed_shared_browser_jobs,
        job_input_state_updates,
        failed_browser_turns,
        failed_claude_code_turns,
        skip_reason: None,
        released_runtime_lease_id,
    })
}

/// Why a stop that expects `expected` must skip `runtime`, if it must.
fn expected_identity_skip_reason(
    runtime: &RuntimeDetails,
    expected: &RuntimeIdentityExpectation,
) -> Option<&'static str> {
    if !runtime_matches_expected_identity(runtime, expected) {
        return Some("runtime_identity_mismatch");
    }
    if expected
        .lease_id
        .is_some_and(|lease_id| runtime.active_lease_id != Some(lease_id))
    {
        return Some("runtime_lease_mismatch");
    }
    None
}

fn runtime_matches_expected_identity(
    runtime: &RuntimeDetails,
    expected: &RuntimeIdentityExpectation,
) -> bool {
    if expected
        .project_id
        .is_some_and(|project_id| runtime.project_id != project_id)
    {
        return false;
    }

    if let Some(expected_provider) = expected.provider.as_deref() {
        let normalize_provider =
            |provider: &str| provider.trim().to_ascii_lowercase().replace('_', "-");
        if normalize_provider(&runtime.provider) != normalize_provider(expected_provider) {
            return false;
        }
    }

    if let Some(expected_display_name) = expected.display_name.as_deref() {
        if runtime.display_name.as_deref().map(str::trim) != Some(expected_display_name.trim()) {
            return false;
        }
    }

    true
}

fn should_skip_stop_for_terminal_runtime(runtime: &RuntimeDetails) -> bool {
    matches!(runtime.status.as_str(), "stopped" | "removed") && runtime.active_lease_id.is_none()
}

/// Prove that a provider acknowledged release of one of this runtime's real
/// lease generations after its latest stop event. Callers may use this to
/// distinguish a successfully released terminal runtime from a local status
/// label that has no provider-side cleanup proof.
pub(crate) async fn provider_release_was_acknowledged_after_latest_stop(
    transaction: &Transaction<'_>,
    runtime_id: &Uuid,
    provider: &str,
) -> Result<bool, (StatusCode, Json<ApiError>)> {
    transaction
        .query_one(
            "select coalesce(
                (select max(event.id)
                 from runtime_events event
                 where event.runtime_id = $1
                   and event.kind = 'provider_release_acknowledged'
                   and lower(replace(btrim(event.data ->> 'provider'), '_', '-')) =
                       lower(replace(btrim($2::text), '_', '-'))
                   and exists (
                       select 1
                       from runtime_leases lease
                       where lease.runtime_id = $1
                         and lease.id::text = btrim(event.data ->> 'runtimeLeaseId')
                         and lease.status = 'released'
                         and lease.released_at is not null
                   )),
                0
             ) > coalesce(
                (select max(id) from runtime_events
                 where runtime_id = $1
                   and kind = 'stopped'),
                0
             ) and exists (
                select 1 from runtime_events
                where runtime_id = $1
                  and kind = 'stopped'
             )",
            &[runtime_id, &provider],
        )
        .await
        .map(|row| row.get(0))
        .map_err(|error| {
            internal_error(format!(
                "failed to verify prior provider release acknowledgement: {error}"
            ))
        })
}

fn provider_runtime_missing_release_generation(state: &AppState, runtime: &RuntimeDetails) -> bool {
    runtime_requires_provider_release(state, runtime)
        && runtime.active_lease_id.is_none()
        // The generic lifecycle paths may trust only the normal stopped state.
        // A strict explicit stop separately admits `removed` solely so it can
        // verify the ordered provider acknowledgement before succeeding.
        && runtime.status != "stopped"
        // A `requested` row without an active lease has nothing to release:
        // ensure creates and commits the lease generation before it ever calls
        // the provider, and provider release is keyed by that lease id. Once
        // the lease is detached the row no longer counts toward the org cap,
        // so refusing to stop it would leave a runtime that can neither be
        // released nor cleaned up. `perform_runtime_stop` records the local
        // transition to `stopped` for it.
        && runtime.status != "requested"
}

fn runtime_requires_provider_release(state: &AppState, runtime: &RuntimeDetails) -> bool {
    provider_release_required(state, &runtime.provider, &runtime.capabilities)
}

/// [`runtime_requires_provider_release`] for a runtime of `provider` with
/// `capabilities` that was not loaded in full.
pub(super) fn provider_release_required(
    state: &AppState,
    provider: &str,
    capabilities: &JsonValue,
) -> bool {
    // Unknown provider ids are private for human access, but that quarantine
    // must not be interpreted as proof that no external allocation exists.
    // Only a positive provider classification or protected runtime identity
    // can bypass provider-release fencing.
    !(super::provider::provider_is_self_hosted(state, provider)
        || super::access::runtime_has_private_self_hosted_identity(provider, capabilities))
}

#[cfg(test)]
mod tests {
    use super::{
        build_runtime_stop_response, expected_identity_skip_reason,
        provider_runtime_missing_release_generation, release_runtime_via_provider,
        release_runtime_via_resolved_provider, runtime_matches_expected_identity,
        should_skip_stop_for_terminal_runtime, ProviderReleaseOutcome, RuntimeIdentityExpectation,
        RuntimeStopPayload, RuntimeStopResponse, StopOutcome,
    };
    use crate::config::RuntimeProviderConfig;
    use crate::runtime::db::RuntimeDetails;
    use crate::tests::{
        build_app_config, build_test_state, test_origin_private_key, test_origin_public_key,
    };
    use axum::http::StatusCode;
    use bb8::Pool;
    use bb8_postgres::PostgresConnectionManager;
    use httpmock::{Method::POST, MockServer};
    use serde_json::json;
    use tokio::time::{timeout, Duration};
    use uuid::Uuid;

    /// A browser turn's failure is the sentence the person reads in chat, next
    /// to "Try again": plain words, never the plumbing. Chat hides a failure
    /// sentence that says "request" behind Details, so it must not say it.
    #[test]
    fn browser_disconnect_failures_read_in_plain_words() {
        for sentence in [
            super::PERSONAL_BROWSER_DISCONNECTED_ERROR,
            super::SHARED_BROWSER_DISCONNECTED_ERROR,
        ] {
            let lower = sentence.to_lowercase();
            for word in ["request", "runtime", "retry"] {
                assert!(!lower.contains(word), "{sentence:?} says {word:?}");
            }
            assert!(lower.ends_with("then try again."), "{sentence:?}");
        }
    }

    /// The idle sweep's repair of stopped browser turns can read
    /// `agent_jobs_stopped_browser_turn_recovery_idx` only while its query
    /// repeats the index's predicate word for word; otherwise it scans every
    /// failed job, every 10 s. The migration that creates the index reads a
    /// job's transport exactly as every stop query does
    /// ([`super::BROWSER_TRANSPORT_SQL`]).
    #[test]
    fn the_stopped_browser_turn_index_reads_the_transport_word_for_word() {
        let words = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(
            "../../supabase/migrations/\
             20261114112320_agent_jobs_stopped_browser_turn_recovery_idx.sql",
        );
        let migration = std::fs::read_to_string(&path).expect("the browser turn index migration");
        let statements = migration
            .lines()
            .filter(|line| !line.trim_start().starts_with("--"))
            .collect::<Vec<_>>()
            .join("\n");
        assert_eq!(
            words(&statements),
            words(&format!(
                "set local lock_timeout = '5s';
                 create index agent_jobs_stopped_browser_turn_recovery_idx
                   on public.agent_jobs (completed_at, id)
                   where {};",
                super::stopped_browser_turn_predicate()
            )),
            "{}",
            path.display()
        );
        assert_eq!(
            words(&super::stopped_browser_turn_predicate()),
            words(&format!(
                "status = 'failed' and {} in ('desktop-personal', 'shared')",
                super::BROWSER_TRANSPORT_SQL
            ))
        );
        for transport in super::BrowserTransport::ALL {
            assert_eq!(
                super::BrowserTransport::of_sentence(transport.sentence()),
                Some(transport)
            );
        }
        assert_eq!(
            super::BrowserTransport::of_sentence("Something else."),
            None
        );
    }

    fn runtime_details(status: &str, active_lease_id: Option<Uuid>) -> RuntimeDetails {
        RuntimeDetails {
            id: Uuid::new_v4(),
            project_id: Uuid::new_v4(),
            provider: "instafy_cloud".to_string(),
            capabilities: json!({}),
            status: status.to_string(),
            idle_ttl_seconds: 300,
            last_seen_at: None,
            endpoint_url: None,
            task_ref: None,
            display_name: Some("Hosted Runtime".to_string()),
            active_lease_id,
        }
    }

    #[test]
    fn already_stopped_without_active_lease_can_short_circuit() {
        let runtime = runtime_details("stopped", None);
        assert!(should_skip_stop_for_terminal_runtime(&runtime));
    }

    #[test]
    fn stopped_runtime_with_active_lease_requires_cleanup_path() {
        let runtime = runtime_details("stopped", Some(Uuid::new_v4()));
        assert!(!should_skip_stop_for_terminal_runtime(&runtime));
    }

    #[test]
    fn removed_without_active_lease_can_short_circuit_after_strict_acknowledgement() {
        let runtime = runtime_details("removed", None);
        assert!(should_skip_stop_for_terminal_runtime(&runtime));
    }

    #[test]
    fn removed_runtime_with_active_lease_requires_exact_generation_cleanup() {
        let runtime = runtime_details("removed", Some(Uuid::new_v4()));
        assert!(!should_skip_stop_for_terminal_runtime(&runtime));
    }

    #[test]
    fn ambiguous_nonterminal_runtime_without_active_lease_cannot_short_circuit() {
        for status in ["requested", "offline", "ready"] {
            let runtime = runtime_details(status, None);
            assert!(!should_skip_stop_for_terminal_runtime(&runtime));
        }
    }

    #[tokio::test]
    async fn generic_lifecycle_paths_still_fence_removed_managed_runtime_without_generation() {
        let state = test_state_with_provider(None);
        let removed = runtime_details("removed", None);
        let stopped = runtime_details("stopped", None);

        assert!(provider_runtime_missing_release_generation(
            &state, &removed
        ));
        assert!(!provider_runtime_missing_release_generation(
            &state, &stopped
        ));
    }

    #[tokio::test]
    async fn managed_runtime_without_generation_stays_fenced_outside_requested_and_stopped() {
        let state = test_state_with_provider(None);
        for status in ["offline", "ready", "removed"] {
            let runtime = runtime_details(status, None);
            assert!(
                provider_runtime_missing_release_generation(&state, &runtime),
                "{status} without an active lease must stay fenced"
            );
        }
    }

    #[tokio::test]
    async fn requested_managed_runtime_without_generation_is_not_fenced() {
        let state = test_state_with_provider(None);

        // A pristine row that never reached the provider.
        let pristine = runtime_details("requested", None);
        assert!(!provider_runtime_missing_release_generation(
            &state, &pristine
        ));

        // A row whose lease was detached after registration data was written.
        // Ensure commits the lease before any provider call, so there is no
        // allocation left to release once the lease is gone.
        let mut detached = runtime_details("requested", None);
        detached.last_seen_at = Some(chrono::Utc::now());
        detached.endpoint_url = Some("http://runtime".to_string());
        detached.task_ref = Some("provider-task".to_string());
        assert!(!provider_runtime_missing_release_generation(
            &state, &detached
        ));

        // A `requested` row that still holds its lease is not affected by the
        // fence at all; the lease is released through the provider as usual.
        let leased = runtime_details("requested", Some(Uuid::new_v4()));
        assert!(!provider_runtime_missing_release_generation(
            &state, &leased
        ));
    }

    #[test]
    fn runtime_stop_payload_defaults_safe_stop_flag_to_false() {
        let runtime_id = Uuid::new_v4();
        let default_payload: RuntimeStopPayload = serde_json::from_value(json!({
            "runtime_id": runtime_id,
            "reason": "manual"
        }))
        .expect("runtime stop payload without safe-stop flag");
        assert!(!default_payload.skip_if_active_jobs);
        assert!(!default_payload.require_provider_release);
        assert!(default_payload.expected_project_id.is_none());
        assert!(default_payload.expected_provider.is_none());
        assert!(default_payload.expected_display_name.is_none());

        let safe_payload: RuntimeStopPayload = serde_json::from_value(json!({
            "runtime_id": runtime_id,
            "skip_if_active_jobs": true,
            "require_provider_release": true,
            "expected_project_id": runtime_id,
            "expected_provider": "instafy-cloud",
            "expected_display_name": "Hosted Runtime"
        }))
        .expect("runtime stop payload with safe-stop flag");
        assert!(safe_payload.skip_if_active_jobs);
        assert!(safe_payload.require_provider_release);
        let runtime_id_string = runtime_id.to_string();
        assert_eq!(
            safe_payload.expected_project_id.as_deref(),
            Some(runtime_id_string.as_str())
        );
        assert_eq!(
            safe_payload.expected_provider.as_deref(),
            Some("instafy-cloud")
        );
        assert_eq!(
            safe_payload.expected_display_name.as_deref(),
            Some("Hosted Runtime")
        );
    }

    #[test]
    fn a_stop_for_another_lease_generation_is_skipped_as_a_lease_mismatch() {
        let lease = Uuid::new_v4();
        let runtime = runtime_details("ready", Some(lease));
        let expect = |lease_id| RuntimeIdentityExpectation {
            project_id: Some(runtime.project_id),
            provider: None,
            display_name: None,
            lease_id,
        };
        assert_eq!(
            expected_identity_skip_reason(&runtime, &expect(Some(lease))),
            None
        );
        assert_eq!(expected_identity_skip_reason(&runtime, &expect(None)), None);
        assert_eq!(
            expected_identity_skip_reason(&runtime, &expect(Some(Uuid::new_v4()))),
            Some("runtime_lease_mismatch")
        );
        assert_eq!(
            expected_identity_skip_reason(&runtime_details("stopped", None), &expect(Some(lease))),
            Some("runtime_identity_mismatch"),
            "another project's runtime is an identity mismatch first"
        );
        let stopped = RuntimeDetails {
            project_id: runtime.project_id,
            ..runtime_details("stopped", None)
        };
        assert_eq!(
            expected_identity_skip_reason(&stopped, &expect(Some(lease))),
            Some("runtime_lease_mismatch"),
            "a runtime without that generation is skipped"
        );
    }

    #[test]
    fn expected_runtime_identity_matches_all_supplied_fields() {
        let runtime = runtime_details("ready", None);
        let matching = RuntimeIdentityExpectation {
            project_id: Some(runtime.project_id),
            provider: Some("instafy-cloud".to_string()),
            display_name: Some("Hosted Runtime".to_string()),
            lease_id: None,
        };
        assert!(runtime_matches_expected_identity(&runtime, &matching));

        for mismatched in [
            RuntimeIdentityExpectation {
                project_id: Some(Uuid::new_v4()),
                provider: None,
                display_name: None,
                lease_id: None,
            },
            RuntimeIdentityExpectation {
                project_id: None,
                provider: Some("docker".to_string()),
                display_name: None,
                lease_id: None,
            },
            RuntimeIdentityExpectation {
                project_id: None,
                provider: None,
                display_name: Some("Browser session".to_string()),
                lease_id: None,
            },
        ] {
            assert!(!runtime_matches_expected_identity(&runtime, &mismatched));
        }
    }

    #[test]
    fn runtime_stop_response_reports_changed_and_skipped_outcomes() {
        let skipped = StopOutcome {
            status_changed: false,
            requeued_jobs: Vec::new(),
            recovery_job_count: 0,
            failed_personal_browser_jobs: Vec::new(),
            failed_shared_browser_jobs: Vec::new(),
            job_input_state_updates: Vec::new(),
            failed_browser_turns: Vec::new(),
            failed_claude_code_turns: Vec::new(),
            skip_reason: Some("active_jobs".to_string()),
            released_runtime_lease_id: None,
        };
        let skipped_response = RuntimeStopResponse::from_outcome(&skipped);
        assert_eq!(
            skipped_response,
            RuntimeStopResponse {
                ok: true,
                status_changed: false,
                provider_release_attempted: false,
                provider_release_succeeded: false,
                skip_reason: Some("active_jobs".to_string()),
                flush: None,
            }
        );
        assert_eq!(
            serde_json::to_value(&skipped_response).expect("serialize skipped response"),
            json!({
                "ok": true,
                "status_changed": false,
                "provider_release_attempted": false,
                "provider_release_succeeded": false,
                "skip_reason": "active_jobs"
            })
        );

        let changed = StopOutcome {
            status_changed: true,
            skip_reason: None,
            ..skipped
        };
        assert_eq!(
            serde_json::to_value(RuntimeStopResponse::from_outcome(&changed))
                .expect("serialize changed response"),
            json!({
                "ok": true,
                "status_changed": true,
                "provider_release_attempted": false,
                "provider_release_succeeded": false
            })
        );
    }

    fn test_state_with_provider(endpoint: Option<String>) -> crate::AppState {
        let manager = PostgresConnectionManager::new_from_stringlike(
            "postgres://postgres:postgres@127.0.0.1:1/postgres",
            crate::config::database_tls(),
        )
        .expect("test postgres manager");
        let pool = Pool::builder().max_size(1).build_unchecked(manager);
        let mut config = build_app_config(
            test_origin_private_key(),
            test_origin_public_key(),
            "runtime-stop-provider-release",
        );
        config.runtime_providers = vec![RuntimeProviderConfig {
            id: "instafy_cloud".to_string(),
            display_name: "Instafy Cloud".to_string(),
            kind: "docker".to_string(),
            owner_org_id: None,
            allowed_org_ids: vec![],
            endpoint,
            auth_token: None,
            metadata: None,
        }];
        build_test_state(pool, config)
    }

    fn changed_outcome() -> StopOutcome {
        StopOutcome {
            status_changed: true,
            requeued_jobs: Vec::new(),
            recovery_job_count: 0,
            failed_personal_browser_jobs: Vec::new(),
            failed_shared_browser_jobs: Vec::new(),
            job_input_state_updates: Vec::new(),
            failed_browser_turns: Vec::new(),
            failed_claude_code_turns: Vec::new(),
            skip_reason: None,
            released_runtime_lease_id: None,
        }
    }

    #[tokio::test]
    async fn project_stop_releases_pool_connection_before_tunnel_revoke() -> anyhow::Result<()> {
        let Some(setup_pool) = crate::tests::setup_origin_test_pool().await? else {
            eprintln!("skipping pool-size-one runtime stop test: TEST_DATABASE_URL not set");
            return Ok(());
        };
        drop(setup_pool);

        let database_url = std::env::var("TEST_DATABASE_URL")?;
        let manager = PostgresConnectionManager::new_from_stringlike(
            &database_url,
            crate::config::database_tls(),
        )?;
        let pool = Pool::builder().max_size(1).build(manager).await?;
        let project_id = Uuid::new_v4();
        let runtime_id = Uuid::new_v4();
        let lease_id = Uuid::new_v4();

        {
            let connection = pool.get().await?;
            connection
                .execute(
                    "insert into projects (id, project_type, status)
                     values ($1, 'customer', 'active')",
                    &[&project_id],
                )
                .await?;
            connection
                .execute(
                    "insert into runtimes
                        (id, project_id, provider, status, endpoint_url,
                         idle_ttl_seconds, last_seen_at)
                     values ($1, $2, 'self-hosted', 'ready',
                             'http://127.0.0.1:3000', 600, now())",
                    &[&runtime_id, &project_id],
                )
                .await?;
            connection
                .execute(
                    "insert into runtime_leases
                        (id, project_id, runtime_id, status, requested_at, launched_at)
                     values ($1, $2, $3, 'active', now(), now())",
                    &[&lease_id, &project_id, &runtime_id],
                )
                .await?;
            connection
                .execute(
                    "update runtimes set active_lease_id = $2 where id = $1",
                    &[&runtime_id, &lease_id],
                )
                .await?;
        }

        let state = build_test_state(
            pool.clone(),
            build_app_config(
                test_origin_private_key(),
                test_origin_public_key(),
                "pool-size-one-runtime-stop",
            ),
        );
        let response = timeout(
            Duration::from_secs(5),
            super::stop_runtime_for_project(
                &state,
                &project_id,
                &runtime_id,
                Some("pool_size_one_test".to_string()),
                "pool_size_one_test",
            ),
        )
        .await
        .expect("runtime stop deadlocked while tunnel revocation waited for the sole connection")
        .map_err(|(status, body)| anyhow::anyhow!("{status}: {}", body.0.message))?;
        assert!(response.status_changed);

        {
            let connection = pool.get().await?;
            let row = connection
                .query_one(
                    "select status, active_lease_id from runtimes where id = $1",
                    &[&runtime_id],
                )
                .await?;
            assert_eq!(row.get::<_, String>("status"), "stopped");
            assert!(row.get::<_, Option<Uuid>>("active_lease_id").is_none());
            connection
                .execute("delete from projects where id = $1", &[&project_id])
                .await?;
        }

        Ok(())
    }

    /// Guard on existing behaviour rather than a regression test for a fix:
    /// `stop_runtime_safely` already returned its connection before the
    /// provider release. Every sweep, reclaim and explicit stop funnels through
    /// it, so this pins the ordering any refactor must keep. While the release
    /// is in flight the quarantine must already be committed (so the fence
    /// holds) and no pool slot may be checked out (so a slow provider cannot
    /// starve the pool). Keeping `connection` alive across the release fails
    /// this test early: on a one-slot pool the stop then cannot even take the
    /// connection it needs to resolve the provider route, so the release is
    /// never reached.
    #[tokio::test]
    async fn safe_stop_holds_no_connection_while_the_provider_releases() -> anyhow::Result<()> {
        use std::sync::Arc;
        use tokio::sync::Notify;

        let pool = crate::tests::require_origin_test_pool_with_max_size(
            "safe stop connection hygiene test",
            1,
        )
        .await?;
        let project_id = Uuid::new_v4();
        let fixture = crate::tests::SharedDbFixture {
            projects: vec![project_id],
            ..Default::default()
        };

        crate::tests::with_shared_db_fixture(fixture, async {
            let release_reached = Arc::new(Notify::new());
            let release_respond = Arc::new(Notify::new());
            let provider_app = axum::Router::new().route(
                "/runtime/release",
                axum::routing::post({
                    let release_reached = release_reached.clone();
                    let release_respond = release_respond.clone();
                    move || {
                        let release_reached = release_reached.clone();
                        let release_respond = release_respond.clone();
                        async move {
                            release_reached.notify_one();
                            release_respond.notified().await;
                            StatusCode::NO_CONTENT
                        }
                    }
                }),
            );
            let provider_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
            let provider_address = provider_listener.local_addr()?;
            let _provider_server = crate::tests::spawn_aborting(async move {
                axum::serve(provider_listener, provider_app)
                    .await
                    .expect("serve slow release provider");
            });

            let provider_id = "runtime_stop_connection_hygiene_test";
            let runtime_id = Uuid::new_v4();
            let lease_id = Uuid::new_v4();
            {
                let connection = pool.get().await?;
                connection
                    .execute(
                        "insert into projects (id, project_type, status)
                         values ($1, 'customer', 'active')",
                        &[&project_id],
                    )
                    .await?;
                connection
                    .execute(
                        "insert into runtimes
                            (id, project_id, provider, status, endpoint_url,
                             idle_ttl_seconds, last_seen_at)
                         values ($1, $2, $3, 'ready', 'http://runtime.test', 600, now())",
                        &[&runtime_id, &project_id, &provider_id],
                    )
                    .await?;
                connection
                    .execute(
                        "insert into runtime_leases
                            (id, project_id, runtime_id, status, requested_at, launched_at)
                         values ($1, $2, $3, 'active', now(), now())",
                        &[&lease_id, &project_id, &runtime_id],
                    )
                    .await?;
                connection
                    .execute(
                        "update runtimes set active_lease_id = $2 where id = $1",
                        &[&runtime_id, &lease_id],
                    )
                    .await?;
            }

            let mut config = build_app_config(
                test_origin_private_key(),
                test_origin_public_key(),
                "safe-stop-connection-hygiene",
            );
            config.runtime_providers = vec![RuntimeProviderConfig {
                id: provider_id.to_string(),
                display_name: "Slow release provider".to_string(),
                kind: "test".to_string(),
                owner_org_id: None,
                allowed_org_ids: vec![],
                endpoint: Some(format!("http://{provider_address}")),
                auth_token: None,
                metadata: None,
            }];
            let state = build_test_state(pool.clone(), config);

            let stop = crate::tests::spawn_aborting({
                let state = state.clone();
                async move {
                    super::stop_runtime_safely(
                        &state,
                        &runtime_id,
                        super::StopOptions {
                            source: "connection_hygiene_test",
                            reason: Some("connection_hygiene_test".to_string()),
                            skip_if_active_jobs: false,
                            require_idle_timeout: false,
                            allow_cleanup_pending_release: false,
                            expected_identity: None,
                        },
                    )
                    .await
                }
            });
            timeout(Duration::from_secs(5), release_reached.notified())
                .await
                .expect(
                    "safe stop never reached the provider release \
                     (did it keep its pool slot past the quarantine commit?)",
                );

            {
                let probe = timeout(Duration::from_secs(2), pool.get()).await.expect(
                    "safe stop kept the only pool connection checked out across the provider release",
                )?;
                let fence = probe
                    .query_one(
                        "select r.status as runtime_status, r.active_lease_id,
                                l.status as lease_status, l.released_at
                         from runtimes r
                         join runtime_leases l on l.id = $2
                         where r.id = $1",
                        &[&runtime_id, &lease_id],
                    )
                    .await?;
                assert_eq!(fence.get::<_, String>("runtime_status"), "requested");
                assert_eq!(
                    fence.get::<_, Option<Uuid>>("active_lease_id"),
                    Some(lease_id)
                );
                assert_eq!(fence.get::<_, String>("lease_status"), "cleanup_pending");
                assert!(fence
                    .get::<_, Option<chrono::DateTime<chrono::Utc>>>("released_at")
                    .is_none());
            }

            release_respond.notify_one();
            let stopped = timeout(Duration::from_secs(5), stop)
                .await??
                .map_err(|(status, body)| anyhow::anyhow!("{status}: {}", body.0.message))?;
            assert!(stopped.outcome.status_changed);
            assert_eq!(stopped.outcome.released_runtime_lease_id, Some(lease_id));

            let row = pool
                .get()
                .await?
                .query_one(
                    "select r.status as runtime_status, r.active_lease_id,
                            l.status as lease_status
                     from runtimes r
                     join runtime_leases l on l.id = $2
                     where r.id = $1",
                    &[&runtime_id, &lease_id],
                )
                .await?;
            assert_eq!(row.get::<_, String>("runtime_status"), "stopped");
            assert!(row.get::<_, Option<Uuid>>("active_lease_id").is_none());
            assert_eq!(row.get::<_, String>("lease_status"), "released");
            Ok(())
        })
        .await
    }

    /// Distinguish release failures that return the same response but log different warnings.
    #[derive(Clone, Default)]
    struct CapturedLogs(std::sync::Arc<std::sync::Mutex<Vec<u8>>>);

    impl CapturedLogs {
        fn contents(&self) -> String {
            String::from_utf8_lossy(&self.0.lock().expect("log buffer poisoned")).into_owned()
        }
    }

    impl std::io::Write for CapturedLogs {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0
                .lock()
                .expect("log buffer poisoned")
                .extend_from_slice(buf);
            Ok(buf.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for CapturedLogs {
        type Writer = CapturedLogs;

        fn make_writer(&'a self) -> Self::Writer {
            self.clone()
        }
    }

    /// Stop, remove, the sweeps and the idle reclaim all release through
    /// here once their `cleanup_pending` quarantine is committed. A provider
    /// that accepts the release and never answers must fail it at
    /// `RUNTIME_PROVIDER_RELEASE_TIMEOUT`, leaving that fence to be retried,
    /// instead of hanging the caller (or the whole sequential sweep) forever.
    /// The paused clock runs the 180 s bound instantly; no database is used.
    #[tokio::test(start_paused = true)]
    async fn fenced_release_gives_up_on_a_silent_provider_after_180_seconds() -> anyhow::Result<()>
    {
        use super::RUNTIME_PROVIDER_RELEASE_TIMEOUT;

        let provider = crate::tests::SilentProvider::start("/runtime/release").await?;
        let state = test_state_with_provider(Some(provider.endpoint.clone()));
        let lease_id = Uuid::new_v4();
        let runtime = runtime_details("requested", Some(lease_id));
        let provider_cfg = state
            .provider_registry
            .provider_config(&runtime.provider)
            .expect("test provider");

        let logs = CapturedLogs::default();
        let _subscriber = tracing::subscriber::set_default(
            tracing_subscriber::fmt()
                .with_writer(logs.clone())
                .with_ansi(false)
                .finish(),
        );

        let started = tokio::time::Instant::now();
        let release = release_runtime_via_resolved_provider(
            &state,
            &runtime,
            &lease_id,
            &provider_cfg,
            "failed to stop runtime via provider",
        )
        .await;
        let waited = started.elapsed();

        assert!(
            provider.request_arrived().await,
            "the release never reached the provider"
        );
        assert!(release.attempted);
        assert!(!release.succeeded);
        assert!(
            waited >= RUNTIME_PROVIDER_RELEASE_TIMEOUT
                && waited < RUNTIME_PROVIDER_RELEASE_TIMEOUT + Duration::from_secs(1),
            "the release gave up after {waited:?}"
        );
        let output = logs.contents();
        assert!(
            output.contains("runtime provider call to /runtime/release timed out after 180s"),
            "missing the release timeout warning: {output}"
        );
        Ok(())
    }

    #[tokio::test]
    async fn strict_provider_release_reports_provider_acceptance() {
        let server = MockServer::start_async().await;
        let release_mock = server
            .mock_async(|when, then| {
                when.method(POST).path("/runtime/release");
                then.status(204);
            })
            .await;
        let state = test_state_with_provider(Some(server.base_url()));
        let runtime = runtime_details("ready", None);
        let lease_id = Uuid::new_v4();
        let provider = state
            .provider_registry
            .provider_config(&runtime.provider)
            .expect("test provider");

        let release = release_runtime_via_resolved_provider(
            &state,
            &runtime,
            &lease_id,
            &provider,
            "test failure",
        )
        .await;
        let (status, response) = build_runtime_stop_response(&changed_outcome(), &release, true);

        assert_eq!(status, StatusCode::OK);
        assert!(response.ok);
        assert!(response.provider_release_attempted);
        assert!(response.provider_release_succeeded);
        release_mock.assert_async().await;
    }

    #[tokio::test]
    async fn strict_provider_release_failure_is_a_sanitized_bad_gateway() {
        let server = MockServer::start_async().await;
        let release_mock = server
            .mock_async(|when, then| {
                when.method(POST).path("/runtime/release");
                then.status(500)
                    .body("sensitive provider deployment detail");
            })
            .await;
        let state = test_state_with_provider(Some(server.base_url()));
        let runtime = runtime_details("ready", None);
        let lease_id = Uuid::new_v4();
        let provider = state
            .provider_registry
            .provider_config(&runtime.provider)
            .expect("test provider");

        let release = release_runtime_via_resolved_provider(
            &state,
            &runtime,
            &lease_id,
            &provider,
            "test failure",
        )
        .await;
        let (status, response) = build_runtime_stop_response(&changed_outcome(), &release, true);
        let serialized = serde_json::to_string(&response).expect("serialize response");

        assert_eq!(status, StatusCode::BAD_GATEWAY);
        assert!(!response.ok);
        assert!(response.provider_release_attempted);
        assert!(!response.provider_release_succeeded);
        assert!(!serialized.contains("sensitive provider deployment detail"));
        release_mock.assert_async().await;
    }

    #[tokio::test(start_paused = true)]
    async fn strict_provider_release_rejects_an_unavailable_route_database() {
        // The unchecked pool cannot connect. Advance its acquisition timeout on Tokio's clock.
        let state = test_state_with_provider(Some("http://127.0.0.1:1".to_string()));
        let timeouts = state.pool.state().statistics.get_timed_out;
        let runtime = runtime_details("ready", None);
        assert_unattempted_release(
            &state,
            &runtime,
            "failed to resolve authoritative provider route for release",
        )
        .await;
        assert_eq!(state.pool.state().statistics.get_timed_out, timeouts + 1);
    }

    #[tokio::test]
    async fn strict_provider_release_reports_missing_provider_without_attempting(
    ) -> anyhow::Result<()> {
        let pool = crate::tests::require_origin_test_pool("missing provider release test").await?;
        let server = MockServer::start_async().await;
        let fallback = server
            .mock_async(|when, then| {
                when.method(POST).path("/runtime/release");
                then.status(204);
            })
            .await;
        let mut config = build_app_config(
            test_origin_private_key(),
            test_origin_public_key(),
            "runtime-stop-missing-provider",
        );
        let default = config
            .runtime_providers
            .first_mut()
            .expect("default provider");
        default.kind = "docker".to_string();
        default.endpoint = Some(server.base_url());
        let state = build_test_state(pool, config);
        let mut runtime = runtime_details("ready", None);
        runtime.provider = format!("missing_{}", Uuid::new_v4().simple());
        assert_unattempted_release(
            &state,
            &runtime,
            "runtime provider is not configured; release was not attempted",
        )
        .await;
        fallback.assert_hits_async(0).await;
        Ok(())
    }

    async fn assert_unattempted_release(
        state: &crate::AppState,
        runtime: &RuntimeDetails,
        expected_warning: &str,
    ) {
        let logs = CapturedLogs::default();
        let _subscriber = tracing::subscriber::set_default(
            tracing_subscriber::fmt()
                .with_writer(logs.clone())
                .with_ansi(false)
                .finish(),
        );
        let lease_id = Uuid::new_v4();

        let release =
            release_runtime_via_provider(state, runtime, Some(&lease_id), "test failure").await;
        let (status, response) = build_runtime_stop_response(&changed_outcome(), &release, true);

        let output = logs.contents();
        assert!(output.contains(expected_warning), "{output}");
        assert_eq!(status, StatusCode::BAD_GATEWAY);
        assert!(!response.ok);
        assert!(!response.provider_release_attempted);
        assert!(!response.provider_release_succeeded);
    }

    #[tokio::test]
    async fn strict_provider_release_reports_missing_endpoint_without_attempting() {
        let state = test_state_with_provider(None);
        let runtime = runtime_details("ready", None);
        let lease_id = Uuid::new_v4();
        let provider = state
            .provider_registry
            .provider_config(&runtime.provider)
            .expect("test provider");

        let release = release_runtime_via_resolved_provider(
            &state,
            &runtime,
            &lease_id,
            &provider,
            "test failure",
        )
        .await;
        let (status, response) = build_runtime_stop_response(&changed_outcome(), &release, true);

        assert_eq!(status, StatusCode::BAD_GATEWAY);
        assert!(!response.ok);
        assert!(!response.provider_release_attempted);
        assert!(!response.provider_release_succeeded);
    }

    #[test]
    fn legacy_provider_release_failure_remains_best_effort() {
        let release = ProviderReleaseOutcome {
            attempted: true,
            succeeded: false,
        };
        let (status, response) = build_runtime_stop_response(&changed_outcome(), &release, false);

        assert_eq!(status, StatusCode::OK);
        assert!(response.ok);
        assert!(response.provider_release_attempted);
        assert!(!response.provider_release_succeeded);
    }
}

#[cfg(test)]
#[path = "stop_browser_turn_tests.rs"]
mod browser_turn_tests;

#[derive(Deserialize)]
pub(crate) struct RuntimeOfflineBody {
    pub runtime_id: String,
}

#[instrument(skip(state, headers, body))]
pub(crate) async fn runtime_mark_offline(
    axum::extract::State(state): axum::extract::State<AppState>,
    Path(project_id_raw): Path<String>,
    headers: HeaderMap,
    Json(body): Json<RuntimeOfflineBody>,
) -> Result<StatusCode, (StatusCode, Json<ApiError>)> {
    if !state.config.dev_mode {
        return Err(forbidden(
            "Offline simulation endpoint is disabled outside dev mode.",
        ));
    }

    let project_id = Uuid::from_str(project_id_raw.trim())
        .map_err(|_| bad_request("project_id must be a valid UUID"))?;
    let runtime_id = Uuid::from_str(body.runtime_id.trim())
        .map_err(|_| bad_request("runtime_id must be a valid UUID"))?;

    let auth_context = authenticate_request(&state.config, &headers).await?;

    let mut connection = state
        .pool
        .get()
        .await
        .map_err(|error| internal_error(format!("failed to get connection: {error}")))?;
    let transaction = connection
        .transaction()
        .await
        .map_err(|error| internal_error(format!("failed to start transaction: {error}")))?;

    let project = load_project_record(&transaction, &project_id).await?;
    ensure_project_write_access(&transaction, &project, &auth_context, None).await?;

    let runtime = fetch_runtime_for_update(&transaction, &runtime_id).await?;
    if runtime.project_id != project_id {
        return Err(not_found("Runtime not found for project."));
    }
    super::access::ensure_self_hosted_runtime_access(
        &state,
        &runtime.provider,
        &runtime.capabilities,
        auth_context.user_id,
        auth_context.is_service_role,
    )?;
    let runtime_provider = runtime.provider.clone();

    // Offline is terminal for a device-local Personal Browser target. Resolve
    // bindings in the same transaction instead of leaving them for delayed
    // terminal-record cleanup.
    let job_disposition =
        resolve_jobs_for_unavailable_runtime(&transaction, &runtime, "dev_runtime_offline").await?;

    let rows_updated = transaction
        .execute(
            "update runtimes set status = 'offline', drain_expires_at = null, last_seen_at = now(), idle_ttl_seconds = 1 \
             where id = $1 and project_id = $2",
            &[&runtime_id, &project_id],
        )
        .await
        .map_err(|error| internal_error(format!("failed to update runtime status: {error}")))?;

    if rows_updated == 0 {
        return Err(not_found("Runtime not found for project."));
    }

    transaction.commit().await.map_err(|error| {
        internal_error(format!(
            "failed to finalize runtime offline update: {error}"
        ))
    })?;
    // The provider release below is network I/O; never keep a pool slot
    // checked out while it runs.
    drop(connection);
    publish_after_stop(
        &state,
        &job_disposition.job_input_state_updates,
        &job_disposition.failed_browser_turns,
        &job_disposition.failed_claude_code_turns,
    );

    publish_controller_event(
        &state.events,
        "runtime.stopped",
        Some(project_id),
        None,
        Some(runtime_id),
        None,
        json!({
            "runtimeId": runtime_id,
            "status": "offline",
            "source": "dev.offline"
        }),
    );

    if let Some(provider_cfg) = state.provider_registry.provider_config(&runtime_provider) {
        if let Err(error) = call_provider_endpoint(
            &state,
            &provider_cfg,
            "/runtime/release",
            &ProviderReleaseRequest {
                project_id: &project_id,
                runtime_id: &runtime_id,
                lease_id: runtime.active_lease_id.as_ref(),
            },
            RUNTIME_PROVIDER_RELEASE_TIMEOUT,
        )
        .await
        {
            warn!(
                runtime_id = %runtime_id,
                project_id = %project_id,
                %error,
                "failed to stop runtime via provider from dev offline endpoint"
            );
        }
    }

    Ok(StatusCode::NO_CONTENT)
}
