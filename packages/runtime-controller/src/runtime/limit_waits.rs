//! Background retry for spaces waiting on their organization's hosted
//! runtime limit.
//!
//! A space whose launch is refused with `runtime_limit_reached` can only get a
//! machine through another ensure: the idle-slot reclaim runs inside one, and
//! nothing else frees the organization's slot for it. Clients ask again only
//! on interaction, and the dispatch path asks once, so a message queued behind
//! a machine that goes idle a minute later used to wait forever even though the
//! studio said it would send once a runtime is free.
//!
//! Every limit refusal of a real ensure is recorded here (one row per space).
//! A controller sweep replays the refused ensure for spaces that still have
//! queued agent work and no live runtime, with per-space exponential backoff,
//! a bounded batch per tick, and a give-up that fails the waiting jobs with a
//! plain reason. The replay is the ordinary ensure path, so the organization
//! limit, the credit precheck and the idle-slot reclaim all apply unchanged: it
//! never launches a machine a user's own ensure could not.
//!
//! Replicas coordinate through the table: a sweep claims due rows with
//! `for update skip locked` and a claim lease (`claimed_until`), so a space is
//! retried by at most one controller at a time and an abandoned claim expires.
//! The lease's expiry doubles as the claim's token: every later claim of a row
//! carries a strictly later expiry (it can only be taken once the previous one
//! has passed), so a controller whose claim lapsed mid-attempt cannot release,
//! finish or back off the claim another controller has taken since. Two
//! replicas retrying different spaces of one organization at once cannot both
//! take its last hosted slot either: the ensure's organization-limit check and
//! lease insert run under a per-organization advisory lock (see `ensure.rs`).
//!
//! A launch the provider failed (`provider_launch_failed`: the node could not
//! start the machine, for example out of disk or network address space) is
//! recorded the same way, so queued work never waits silently behind a machine
//! that will not start: the sweep retries it with the same backoff and, after
//! `provider_failure_attempts` failed retries in a row, fails the waiting work
//! with a plain reason and a "Try again" instead of the full window.
//!
//! Bound per controller and tick: at most `batch_size` spaces, each handled
//! once. Spaces holding a job past the give-up window are claimed before plain
//! retries, so a give-up never waits behind slow launches of other spaces, and
//! within a tick an organization's second space comes after every other
//! organization's first. A retry is one ensure, bounded by the provider launch
//! and release deadlines, so a tick ends in at most `batch_size` of those.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use anyhow::{Context, Result as AnyResult};
use axum::http::StatusCode;
use axum::Json;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value as JsonValue};
use tokio::time::MissedTickBehavior;
use tokio_postgres::types::Json as PgJson;
use tracing::{debug, info, warn};
use uuid::Uuid;

use crate::background_loops::TickConnection;
use crate::device_grants::GRANTED_TURN_START_WITHIN_SECONDS;
use crate::typed_sql::typed;
use crate::{ApiError, AppState};

use super::lease::RuntimeLeaseScope;

/// Error code of the organization-limit refusal (`hosted_runtime_limit_refusal`).
pub(crate) const RUNTIME_LIMIT_REACHED_CODE: &str = "runtime_limit_reached";
/// Error code of a launch the runtime provider failed (`ensure.rs`).
pub(crate) const PROVIDER_LAUNCH_FAILED_CODE: &str = "provider_launch_failed";

/// A recorded request larger than this is stored without its metadata. The
/// frontend's is a few hundred bytes; this only bounds a hostile caller.
const MAX_RECORDED_REQUEST_BYTES: usize = 16 * 1024;
const MAX_RECORDED_ERROR_CHARS: usize = 500;

/// The message a job gets when it waited out the whole window on the limit.
/// It ends the wait the chat announced (`RUNTIME_LIMIT_WAIT_MESSAGE` in
/// dispatch.rs, `resolveAgentWaitingActivityCopy` in the Studio) in the same
/// words: the team's hosted machines are in use; stop one in Machines.
pub(super) const LIMIT_WAIT_EXPIRED_MESSAGE: &str = "This message didn't start: all hosted machines for this team stayed in use for 30 minutes. In Machines, stop one you no longer need, then send it again.";
/// The message when the last retry failed for a reason other than the limit.
pub(super) const LIMIT_WAIT_EXPIRED_OTHER_MESSAGE: &str = "This message didn't start: Instafy couldn't start a hosted machine for this space within 30 minutes. Send it again to retry.";
/// The message when work that a machine had taken before, a turn that ran and
/// was put back, is given up after a start that never came up
/// ([`wait_again_after_a_start_that_never_came_up`]): it did start. The Studio
/// words it by its kind, which is the requeued-job expiry's
/// (`sweeps::INTERRUPTED_RUN_EXPIRED_CODE`). The words are not that expiry's,
/// which `GROUPS_OWED_A_FINAL_LEAD` reads as a turn a person's stop expired.
const INTERRUPTED_WAIT_EXPIRED_MESSAGE: &str = "This run was interrupted when its machine stopped, and Instafy couldn't start a hosted machine for this space again within 30 minutes. Send it again if you still need it.";
/// The message when a retry was refused for a reason waiting cannot fix and
/// the refusal's own text is not written for the person who sent the work
/// (see [`refusal_message`]), or when the recorded request could not be
/// replayed at all.
pub(super) const LIMIT_WAIT_REFUSED_FALLBACK_MESSAGE: &str = "This message didn't start: Instafy couldn't start a hosted machine for this space. Send it again to retry.";
/// Refusal codes whose message is written for the person who sent the work:
/// the studio shows exactly these verbatim when its own ensure is refused
/// (`useHostedRuntimeEnsure`). Any other refusal's text is operator detail
/// ("project not found", "provider '...' is not configured on this
/// controller") and stays in the controller log.
const USER_FACING_REFUSAL_CODES: &[&str] = &["insufficient_credits", "platform_at_capacity"];

/// Tuning for the retry sweep. Production uses [`LimitWaitPolicy::default`];
/// tests pass their own to control batch size and timing.
#[derive(Debug, Clone, Copy)]
pub(crate) struct LimitWaitPolicy {
    /// Delay before the first retry after a refusal, doubled per attempt.
    pub(crate) backoff_base: Duration,
    pub(crate) backoff_max: Duration,
    /// Spaces retried (or expired) per sweep tick, per controller.
    pub(crate) batch_size: i64,
    /// A queued job that has waited this long on the limit is failed.
    pub(crate) give_up_after: Duration,
    /// How long a claim protects a space from other replicas. Longer than any
    /// bounded ensure, so it only matters when a controller dies mid-attempt.
    pub(crate) claim_ttl: Duration,
    /// A wait whose launch the provider keeps failing gives up after this
    /// many failed retries in a row, well inside `give_up_after`.
    pub(crate) provider_failure_attempts: i32,
}

impl Default for LimitWaitPolicy {
    fn default() -> Self {
        Self {
            backoff_base: Duration::from_secs(30),
            backoff_max: Duration::from_secs(5 * 60),
            batch_size: 5,
            give_up_after: Duration::from_secs(30 * 60),
            claim_ttl: Duration::from_secs(20 * 60),
            // Retries 30 s, 1, 2 and 4 minutes after the failures before them:
            // about 7.5 minutes after the first failed launch.
            provider_failure_attempts: 4,
        }
    }
}

impl LimitWaitPolicy {
    /// Delay before the next retry once `attempts` retries have been made:
    /// base, 2x, 4x, ... capped at `backoff_max`.
    pub(crate) fn retry_delay(&self, attempts: i32) -> Duration {
        let exponent = attempts.clamp(0, 16) as u32;
        self.backoff_base
            .saturating_mul(2u32.saturating_pow(exponent))
            .min(self.backoff_max)
    }
}

/// Who asked for the refused machine. A user's own request carries their
/// choices (machine size, origin mode); a server-initiated one (dispatch
/// reconnect, requeue recovery, automation) does not, so it never replaces a
/// recorded user request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LimitWaitSource {
    User,
    Server,
}

impl LimitWaitSource {
    fn as_str(self) -> &'static str {
        match self {
            LimitWaitSource::User => "user",
            LimitWaitSource::Server => "server",
        }
    }
}

/// The refused ensure, replayed verbatim by the retry.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(super) struct LimitWaitEnsureRequest {
    pub(super) provider: String,
    /// Set only by the controller's planner, outside request metadata.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) worker_group_id: Option<Uuid>,
    #[serde(default)]
    pub(super) runtime_id: Option<Uuid>,
    pub(super) idle_ttl_seconds: u32,
    #[serde(default)]
    pub(super) display_name: Option<String>,
    #[serde(default)]
    pub(super) metadata: Option<JsonValue>,
    #[serde(default)]
    pub(super) scope: Option<String>,
    #[serde(default)]
    pub(super) origin_mode: Option<String>,
    #[serde(default)]
    pub(super) origin_protocols: Vec<String>,
}

impl LimitWaitEnsureRequest {
    pub(super) fn lease_scope(&self) -> RuntimeLeaseScope {
        match self.scope.as_deref() {
            Some("shared") => RuntimeLeaseScope::Shared,
            _ => RuntimeLeaseScope::Exclusive,
        }
    }

    /// The stored form: metadata passes the managed-runtime request sanitizer
    /// first, exactly as the launch would store it, and an oversized request
    /// drops its metadata rather than failing the record.
    fn to_stored_json(&self) -> JsonValue {
        let mut stored = self.clone();
        stored.metadata = super::managed::sanitize_managed_runtime_request_metadata(
            &stored.provider,
            stored.metadata.take(),
        )
        .ok()
        .flatten();
        let value = serde_json::to_value(&stored).unwrap_or_else(|_| json!({}));
        if value.to_string().len() <= MAX_RECORDED_REQUEST_BYTES {
            return value;
        }
        stored.metadata = stored
            .worker_group_id
            .map(|_| json!({"source": super::managed::MULTI_AGENT_WORKER_LEASE_SOURCE}));
        serde_json::to_value(&stored).unwrap_or_else(|_| json!({}))
    }
}

pub(crate) fn is_runtime_limit_refusal(error: &(StatusCode, Json<ApiError>)) -> bool {
    error.0 == StatusCode::PAYMENT_REQUIRED
        && error.1 .0.code.as_deref() == Some(RUNTIME_LIMIT_REACHED_CODE)
}

/// A launch the runtime provider failed: the machine was asked for and the
/// node could not start it.
pub(crate) fn is_provider_launch_failure(error: &(StatusCode, Json<ApiError>)) -> bool {
    error.0.is_server_error() && error.1 .0.code.as_deref() == Some(PROVIDER_LAUNCH_FAILED_CODE)
}

/// Refusals other than the limit that the retry keeps waiting through: a
/// launch that is still settling (409), throttling, and server-side trouble,
/// including platform capacity (503). Anything else (credits, access, a
/// deleted space, a provider this controller no longer offers) is not
/// something waiting fixes, so the waiting work fails at once, with the reason
/// [`refusal_message`] picks, instead of sitting queued behind a wait that has
/// ended.
fn refusal_is_worth_retrying(status: StatusCode) -> bool {
    status == StatusCode::CONFLICT
        || status == StatusCode::TOO_MANY_REQUESTS
        || status.is_server_error()
}

static MISSING_TABLE_REPORTED: AtomicBool = AtomicBool::new(false);

/// The table ships in a migration that may land after this controller. Until
/// it does the feature is off: say so once, never fail the caller.
fn table_is_missing(error: &tokio_postgres::Error) -> bool {
    let missing = error
        .as_db_error()
        .is_some_and(|db| db.code() == &tokio_postgres::error::SqlState::UNDEFINED_TABLE);
    if missing && !MISSING_TABLE_REPORTED.swap(true, Ordering::Relaxed) {
        warn!(
            "hosted_runtime_limit_waits is not migrated yet; \
             queued work behind the runtime limit is not retried in the background"
        );
    }
    missing
}

/// Whether the wait `w` has been quiet (no limit refusal and no retry) for
/// longer than the give-up window, bound to parameter `window`. A retry counts
/// as activity: a wait whose retries keep failing for another reason (409,
/// 5xx) is still the same wait, so it must not restart the give-up clock.
fn wait_is_quiet(window: &str) -> String {
    format!(
        "greatest(w.last_refused_at, coalesce(w.last_attempt_at, w.last_refused_at))
           < now() - {window}::double precision * interval '1 second'"
    )
}

/// Remember that `project_id` was refused a hosted machine, by the
/// organization limit or by a provider that failed to start it; `error_code`
/// says which ([`RUNTIME_LIMIT_REACHED_CODE`], [`PROVIDER_LAUNCH_FAILED_CODE`]).
/// Best effort: a failure is logged and the caller's refusal stands.
///
/// A refusal inside an active wait keeps its backoff and its start (the
/// give-up clock); one after the wait went quiet for the whole give-up window
/// starts a new wait.
pub(super) async fn record_hosted_runtime_limit_refusal(
    state: &AppState,
    project_id: Uuid,
    request: &LimitWaitEnsureRequest,
    source: LimitWaitSource,
    error_code: &str,
) {
    let policy = LimitWaitPolicy::default();
    let connection = match state.pool.get().await {
        Ok(connection) => connection,
        Err(error) => {
            warn!(%project_id, %error, "could not record a hosted runtime limit wait");
            return;
        }
    };
    let result = connection
        .execute(
            &format!(
                "insert into hosted_runtime_limit_waits as w
                    (project_id, ensure_request, request_source, first_refused_at,
                     last_refused_at, attempts, next_attempt_at, last_error_code, updated_at)
                 values ($1, $2::jsonb, $3, now(), now(), 0,
                         now() + $4::double precision * interval '1 second',
                         $6, now())
                 on conflict (project_id) do update set
                   first_refused_at = case
                     when {quiet} then now() else w.first_refused_at end,
                   attempts = case
                     when {quiet} then 0 else w.attempts end,
                   next_attempt_at = case
                     when {quiet} then excluded.next_attempt_at else w.next_attempt_at end,
                   last_attempt_at = case
                     when {quiet} then null else w.last_attempt_at end,
                   ensure_request = case
                     when excluded.request_source = 'user'
                       or w.request_source <> 'user'
                       or {quiet}
                       then excluded.ensure_request else w.ensure_request end,
                   request_source = case
                     when excluded.request_source = 'user' or {quiet}
                       then excluded.request_source else w.request_source end,
                   last_refused_at = now(),
                   last_error_code = excluded.last_error_code,
                   last_error = null,
                   updated_at = now()",
                quiet = wait_is_quiet("$5"),
            ),
            &[
                &project_id,
                &PgJson(request.to_stored_json()),
                &source.as_str(),
                &policy.retry_delay(0).as_secs_f64(),
                &policy.give_up_after.as_secs_f64(),
                &error_code,
            ],
        )
        .await;
    match result {
        Ok(_) => {
            debug!(%project_id, source = source.as_str(), "recorded hosted runtime limit wait")
        }
        Err(error) if table_is_missing(&error) => {}
        Err(error) => warn!(%project_id, %error, "could not record a hosted runtime limit wait"),
    }
}

/// Whether the runtime alias `r` is a hosted provider's, matching the
/// organization limit's own filter.
fn hosted_provider(r: &str) -> String {
    format!(
        "({r}.provider = 'instafy_cloud'
          or {r}.provider like 'instafy\\_cloud\\_%'
          or {r}.provider = 'instafy-cloud'
          or {r}.provider like 'instafy-cloud-%')"
    )
}

/// Whether the runtime `r`, joined to its active lease as `rl`, is up or about
/// to be: a generation holding an unreleased lease, or a registered machine
/// that is heartbeating. A `requested` row with no lease, which dispatch
/// leaves behind for a refused space, is not, and neither is a generation
/// quarantined after a failed provider release (`cleanup_pending`): it holds
/// a slot but runs nothing.
pub(super) fn runtime_is_live(r: &str, rl: &str) -> String {
    format!(
        "{r}.status not in ('stopped', 'offline', 'removed')
         and (
           ({rl}.id is not null
              and {rl}.released_at is null
              and {rl}.status not in ('failed', 'cleanup_pending'))
           or {r}.last_seen_at > now() - interval '90 seconds'
         )"
    )
}

/// Whether the runtime `r` is a private machine: a desktop, a personal
/// browser or another self-hosted machine.
pub(super) fn runtime_is_private(r: &str) -> String {
    format!(
        "(lower(replace(replace(btrim({r}.provider), '-', '_'), ' ', '_')) = 'self_hosted'
          or {r}.capabilities ? '_instafySelfHostedAccess'
          or {r}.capabilities ? '_instafy_self_hosted_access'
          or {r}.capabilities ? 'personalBrowser'
          or {r}.capabilities ? 'personal_browser')"
    )
}

/// Whether the job `j` is a platform AI job (an AI job whose target has no
/// credential), which runs only on Instafy-hosted runtimes. A local-engine
/// turn (`engine`, crate::claude_code_lane) has no credential either, but
/// runs on its person's own computer and is not one.
fn job_is_platform_ai(j: &str) -> String {
    format!(
        "({j}.credential_id is null
          and lower(btrim(coalesce({j}.intent, ''))) <> 'terminal_command'
          and {j}.engine is null)"
    )
}

/// Whether the runtime `r` is a private machine that does not lease the job
/// `j` pinned to it: a platform AI job. The same rule `lease_next_agent_job`
/// applies when that machine asks for work.
fn private_runtime_does_not_lease_pinned(r: &str, j: &str) -> String {
    format!(
        "coalesce({private} and {platform}, false)",
        private = runtime_is_private(r),
        platform = job_is_platform_ai(j),
    )
}

/// Whether the runtime `r` is a private machine that does not lease the
/// unpinned job `j`: work of another user, a platform AI job, or any on a
/// machine that only controls its Personal Browser. The same rules
/// `lease_next_agent_job` applies when that machine asks for work, which one
/// that is asleep does not: its open lease says no more than that it was
/// started once.
pub(super) fn private_runtime_does_not_lease(r: &str, j: &str) -> String {
    format!(
        "coalesce(
           {private}
           and (
             coalesce(
               {r}.capabilities #>> '{{_instafySelfHostedAccess,ownerUserId}}',
               {r}.capabilities #>> '{{_instafy_self_hosted_access,owner_user_id}}',
               {r}.capabilities #>> '{{personalBrowser,ownerUserId}}',
               {r}.capabilities #>> '{{personal_browser,owner_user_id}}'
             ) is distinct from {j}.payload #>> '{{user_id}}'
             or {platform}
             or {r}.capabilities ? 'personalBrowser'
             or {r}.capabilities ? 'personal_browser'
             or coalesce({r}.last_seen_at <= now() - interval '90 seconds', true)
           ),
           false
         )",
        private = runtime_is_private(r),
        platform = job_is_platform_ai(j),
    )
}

/// Whether a live runtime could run the waiting job `j` now: a hosted runtime
/// of its space (what the wait asked for), the machine the job is pinned to
/// unless that machine never leases it, or, for unpinned work, a machine in
/// the space that would lease it. Any other heartbeating machine (a desktop
/// that never leases work pinned to the hosted runtime, one that only runs its
/// owner's own-key work and terminal commands, or one a platform AI job is
/// pinned to) leaves the job waiting on the limit.
///
/// The runtime picked for the space also keeps the others from its unpinned
/// work, which the database cannot see, but only while it is live itself
/// (`picked_runtime`), and then it is the job's runner here.
fn job_has_live_runner(j: &str) -> String {
    live_runner_exists(j, "true")
}

/// [`job_has_live_runner`], but for a person's own computer. That one still
/// looks up for 90 seconds after it went to sleep, and while it is busy it can
/// go to sleep before it takes the job.
fn job_has_lasting_runner(j: &str) -> String {
    live_runner_exists(
        j,
        &format!("not coalesce({}, false)", runtime_is_private("lr")),
    )
}

fn live_runner_exists(j: &str, lr_counts: &str) -> String {
    format!(
        "exists (
           select 1
           from runtimes lr
           left join runtime_leases lrl on lrl.id = lr.active_lease_id
           where lr.project_id = {j}.project_id
             and {live}
             and {lr_counts}
             and (
               {hosted}
               or (lr.id = {j}.target_runtime_id and not {private_pinned})
               or ({j}.target_runtime_id is null and not {private})
             )
         )",
        live = runtime_is_live("lr", "lrl"),
        hosted = hosted_provider("lr"),
        private_pinned = private_runtime_does_not_lease_pinned("lr", j),
        private = private_runtime_does_not_lease("lr", j),
    )
}

/// Whether the space `project` (an SQL expression) has a live hosted runtime,
/// which is what its wait asked for.
fn hosted_runtime_is_live_in(project: &str) -> String {
    format!(
        "exists (
           select 1
           from runtimes lr
           left join runtime_leases lrl on lrl.id = lr.active_lease_id
           where lr.project_id = {project}
             and {hosted}
             and {live}
         )",
        hosted = hosted_provider("lr"),
        live = runtime_is_live("lr", "lrl"),
    )
}

/// Queued work in the space `project` that a hosted machine there would pick
/// up: unpinned, or pinned to one of the space's own hosted runtimes. Work
/// pinned to a desktop or another machine is waiting for that machine, not
/// for the limit, and so is a local-engine turn (crate::claude_code_lane),
/// which no hosted machine ever takes: unpinned, it waits for its person's
/// own computer, however long, and no wait may fail it.
fn waiting_job_predicate(alias: &str, project: &str) -> String {
    format!(
        "{alias}.project_id = {project}
         and {alias}.status = 'queued'
         and {alias}.engine is null
         and not ({alias}.payload ? 'required_runtime_id')
         and (
           {alias}.target_runtime_id is null
           or exists (
             select 1 from runtimes t
             where t.id = {alias}.target_runtime_id
               and t.project_id = {alias}.project_id
               and {hosted}
           )
         )",
        hosted = hosted_provider("t"),
    )
}

/// Whether the queued job `alias` is work its space's limit wait covers: the
/// space has a wait and the job is work a hosted machine there would run
/// ([`waiting_job_predicate`]). The requeued-job expiry
/// (`sweeps::expire_stale_requeued_jobs`) leaves exactly these to the wait's
/// own give-up. Work pinned to a desktop or another machine is never retried
/// or given up on here, so it keeps that 15-minute expiry.
pub(super) fn limit_wait_covers_job(alias: &str) -> String {
    format!(
        "(exists (
            select 1 from hosted_runtime_limit_waits w
            where w.project_id = {alias}.project_id
          )
          and {waiting})",
        waiting = waiting_job_predicate(alias, &format!("{alias}.project_id")),
    )
}

/// Waiting work (see [`waiting_job_predicate`]) that no live runtime could
/// run: what the retry, the give-up and the claim are for.
fn unserved_job_predicate(alias: &str, project: &str) -> String {
    format!(
        "{} and not {}",
        waiting_job_predicate(alias, project),
        job_has_live_runner(alias)
    )
}

/// The idle sweep settles these permanent failures independently of the
/// wait loop. Until then they cannot justify a launch or inherit another
/// job's refusal. Use the same statement clock and rules as the lease.
macro_rules! can_still_start {
    ($seconds:literal) => {
        format!(
            "not {} and not {} and not (
               coalesce(aj.agent_role, aj.payload #>> '{{metadata,multiAgentPlan,role}}', '') = 'worker'
               and {}
             )",
            crate::device_grants::run_once_job_cannot_start!($seconds),
            crate::sign_in_room::job_connection_is_gone!("aj"),
            crate::multi_agent_plan::team_clock::out_of_time_sql("aj"),
        )
    };
}
pub(super) use can_still_start;

/// A necessary targeting condition from lease_next_agent_job. Even a turn
/// allowing spread stays on its exact browser. Keep the broader project
/// predicate for expiry and discovery before we know the machine.
pub(super) fn targets_machine(runtime: &str, group: &str) -> String {
    // An unpinned spread worker still needs its parent or its own group's
    // slot. Return false on a missing parent or group so rotation works too.
    format!(
        "(aj.target_runtime_id is not distinct from {runtime}
          or ({} not in ('desktop-personal', 'shared')
              and case when {} then
                    nullif(aj.payload #>> '{{metadata,multiAgentPlan,groupId}}', '') is null
                    or coalesce(aj.payload #>> '{{metadata,multiAgentPlan,parentRuntimeId}}' = {runtime}::text
                        or aj.payload #>> '{{metadata,multiAgentPlan,groupId}}' = {group}, false)
                  else aj.target_runtime_id is null end))",
        super::stop::BROWSER_TRANSPORT_SQL,
        crate::agent::job_allows_spread!(),
    )
}

/// Whether the wait of the space `project` (an SQL expression) is over: the
/// space has a live hosted runtime (the user's own ensure, a freed slot), or
/// each waiting job has a live machine for it that stays up. A person's own
/// computer only holds the wait up: once it is asleep, nothing but the wait
/// asks for a hosted machine again, or gives up on the job.
fn wait_is_over(project: &str) -> String {
    format!(
        "({hosted_live}
          or (
            exists (select 1 from agent_jobs j where {waiting})
            and not exists (select 1 from agent_jobs j where {waiting} and not {lasting})
          ))",
        hosted_live = hosted_runtime_is_live_in(project),
        waiting = waiting_job_predicate("j", project),
        lasting = job_has_lasting_runner("j"),
    )
}

/// Since when a job has been waiting on the limit: since it was queued (or
/// requeued by a stop), but never before its space's wait began, whose start
/// is the SQL expression `wait_started`. A job that sat behind its own busy
/// machine for an hour and is then refused a new one gets the full window.
fn waiting_on_limit_since(alias: &str, wait_started: &str) -> String {
    format!(
        "greatest(
           coalesce(
             case when {alias}.payload ? 'requeuedAt'
               then ({alias}.payload ->> 'requeuedAt')::timestamptz end,
             {alias}.created_at
           ),
           {wait_started}
         )"
    )
}

/// The space's work after the launch-timeout sweep stopped one of its hosted
/// runtimes, whose start had been accepted and never came up. Work that waits
/// for a hosted machine ([`waiting_job_predicate`]) stayed queued without a
/// word: nothing asked for a runtime for it again. It now waits as after a
/// failed start, for `request` (that runtime, as it was launched), which the
/// sweep retries until the window is over.
///
/// A retry that is accepted ends that wait, and a start that never comes up is
/// back here, where the wait begins again. So work that has waited the whole
/// window by then fails here, counted from when it was queued, or from when a
/// stop put it back, other than the launch timeout's own: that one stamps the
/// work it requeues anew at every timeout. A turn that a machine had taken
/// before ran, so it fails as interrupted, not as one that didn't start.
pub(super) async fn wait_again_after_a_start_that_never_came_up(
    state: &AppState,
    project_id: Uuid,
    request: &LimitWaitEnsureRequest,
) {
    let policy = LimitWaitPolicy::default();
    for interrupted in [false, true] {
        match fail_waiting_jobs(
            state,
            &policy,
            project_id,
            Some(PROVIDER_LAUNCH_FAILED_CODE),
            WaitingJobsFailure::NeverStarted { interrupted },
        )
        .await
        {
            Ok(FailureBatch { jobs: 0, .. }) => {}
            Ok(FailureBatch { jobs: failed, .. }) => info!(
                %project_id,
                failed,
                interrupted,
                "failed work that waited the whole window for hosted runtimes that never came up"
            ),
            Err(error) => warn!(
                %project_id,
                ?error,
                "could not fail work that waited the whole window for a hosted runtime"
            ),
        }
    }
    match count_waiting_jobs(state, &project_id).await {
        Ok(0) => {}
        Ok(_) => {
            record_hosted_runtime_limit_refusal(
                state,
                project_id,
                request,
                LimitWaitSource::Server,
                PROVIDER_LAUNCH_FAILED_CODE,
            )
            .await
        }
        Err(error) => warn!(
            %project_id,
            ?error,
            "could not count the work left waiting after a launch timeout"
        ),
    }
}

/// Queued work in `project_id` that a hosted machine there would run.
pub(super) async fn count_waiting_jobs(state: &AppState, project_id: &Uuid) -> AnyResult<i64> {
    let connection = state
        .pool
        .get()
        .await
        .context("failed to acquire connection to count waiting jobs")?;
    count_waiting_jobs_on(&connection, project_id).await
}

/// [`count_waiting_jobs`] on a connection the caller already holds.
pub(super) async fn count_waiting_jobs_on(
    connection: &tokio_postgres::Client,
    project_id: &Uuid,
) -> AnyResult<i64> {
    let row = connection
        .query_one(
            &format!(
                "select count(*) as waiting from agent_jobs j where {}",
                waiting_job_predicate("j", "$1")
            ),
            &[project_id],
        )
        .await
        .context("failed to count waiting jobs")?;
    Ok(row.get("waiting"))
}

#[derive(Debug)]
pub(super) struct ClaimedWait {
    pub(super) project_id: Uuid,
    org_id: Option<Uuid>,
    ensure_request: JsonValue,
    attempts: i32,
    retry_due: bool,
    last_error_code: Option<String>,
    /// The claim lease's expiry, which is also the claim's token: release,
    /// finish and backoff only touch the row while it still carries it.
    claim_token: DateTime<Utc>,
    /// A replay by name may find a different machine on each allocation pass.
    pub(super) resolved_runtime: Option<Uuid>,
    pub(super) resolved_group: Option<String>,
}

// Internal to the wait replay. A stale claim must neither fail work nor
// advance the replacement request's backoff.
const WAIT_CHANGED: &str = "runtime_limit_wait_changed";

impl ClaimedWait {
    /// Admission or a provider release can outlive the demand that triggered
    /// this retry. Check again on each allocation pass before reclaiming a
    /// slot or starting a machine. Lock the project with the wait and one
    /// eligible job so we never wait on project deletion holding a job row.
    /// A busy row can wait for another sweep. No locks span a provider call.
    pub(super) async fn check_before_launch(
        &self,
        transaction: &tokio_postgres::Transaction<'_>,
        original_org_id: Option<Uuid>,
        launch_org_id: Option<Uuid>,
        runtime_id: Uuid,
    ) -> Result<(), (StatusCode, Json<ApiError>)> {
        let row = transaction
            .query_typed_opt(
                &format!(
                    "select 1 from hosted_runtime_limit_waits w
                     join projects p on p.id = w.project_id
                     where w.project_id = $1 and w.claimed_until = $2
                       and w.claimed_until > statement_timestamp()
                       and w.ensure_request = $3
                       and p.org_id is not distinct from $4
                       and lower(p.status) is distinct from 'deleted'
                       and exists (
                         select 1 from agent_jobs aj where {unserved} and {target}
                           and {can_start}
                         for no key update of aj skip locked
                       )
                     for share of p skip locked
                     for no key update of w skip locked",
                    unserved = unserved_job_predicate("aj", "w.project_id"),
                    target = targets_machine("$5", "$7"),
                    can_start = can_still_start!("$6"),
                ),
                crate::typed_sql::typed![
                    &self.project_id,
                    &self.claim_token,
                    &self.ensure_request,
                    &launch_org_id,
                    &runtime_id,
                    &GRANTED_TURN_START_WITHIN_SECONDS,
                    &self.resolved_group
                ],
            )
            .await
            .map_err(|error| {
                crate::internal_error(format!("failed to check a claimed limit wait: {error}"))
            })?;
        // A project with no organization can acquire one in this transaction.
        // Match the claim to the original project and the locked row to the
        // organization actually used for admission.
        if self.org_id != original_org_id || row.is_none() {
            return Err((
                StatusCode::CONFLICT,
                Json(ApiError::with_details(
                    "The hosted runtime wait changed during admission.",
                    WAIT_CHANGED,
                    json!({}),
                )),
            ));
        }
        Ok(())
    }

    /// If only other machines have work, rotate behind earlier waits.
    /// A granted turn has just one minute to start, so keep it due after
    /// rotation. A locked match still counts and keeps its place. With
    /// no rows or a match the subquery returns NULL, which GREATEST ignores.
    async fn release_after_change(
        &self,
        db: &impl tokio_postgres::GenericClient,
        policy: &LimitWaitPolicy,
    ) -> AnyResult<()> {
        db.execute_typed(
            &format!(
                "update hosted_runtime_limit_waits w
                 set claimed_until = null, updated_at = now(),
                     next_attempt_at = case
                       when w.ensure_request = $3 and w.claimed_until > statement_timestamp()
                         and $4 is not null
                         and exists (select 1 from projects p where p.id = w.project_id
                                     and p.org_id is not distinct from $6)
                       then greatest(w.next_attempt_at, (
                         select case when bool_or(aj.grant_ids is not null) then now()
                                     else now() + $5 * interval '1 second' end
                         from agent_jobs aj where {unserved}
                         having not bool_or({target})
                       ))
                       else w.next_attempt_at end
                 where w.project_id = $1 and w.claimed_until = $2",
                target = targets_machine("$4", "$7"),
                unserved = unserved_job_predicate("aj", "w.project_id"),
            ),
            typed![
                &self.project_id,
                &self.claim_token,
                &self.ensure_request,
                &self.resolved_runtime,
                &policy.retry_delay(0).as_secs_f64(),
                &self.org_id,
                &self.resolved_group
            ],
        )
        .await
        .context("failed to release a changed runtime wait")?;
        Ok(())
    }

    /// If this returns false, commit the claim release without failing jobs.
    async fn lock_for_refusal(
        &self,
        transaction: &tokio_postgres::Transaction<'_>,
        policy: &LimitWaitPolicy,
    ) -> AnyResult<bool> {
        // Provider cleanup and publishing a plan checkpoint both run outside
        // this transaction. Recheck on each pass and keep the wait locked
        // through settlement, never through publishing or a provider call.
        let current = transaction
            .query_typed_opt(
                "select 1 from hosted_runtime_limit_waits w
                 join projects p on p.id = w.project_id
                 where w.project_id = $1 and w.claimed_until = $2
                   and w.claimed_until > statement_timestamp() and w.ensure_request = $3
                   and p.org_id is not distinct from $4
                 for share of p skip locked
                 for update of w skip locked",
                typed![
                    &self.project_id,
                    &self.claim_token,
                    &self.ensure_request,
                    &self.org_id
                ],
            )
            .await
            .context("failed to check ownership of a refused runtime wait")?;
        if current.is_none() {
            // Release our own claim only. A replacement keeps the space's
            // existing backoff and at least its normal first retry delay.
            transaction
                .execute_typed(
                    "update hosted_runtime_limit_waits
                     set claimed_until = null, updated_at = now(),
                         next_attempt_at = case when ensure_request = $3 then next_attempt_at
                           else greatest(next_attempt_at,
                             last_refused_at + $4::double precision * interval '1 second') end
                     where project_id = $1 and claimed_until = $2",
                    typed![
                        &self.project_id,
                        &self.claim_token,
                        &self.ensure_request,
                        &policy.retry_delay(0).as_secs_f64()
                    ],
                )
                .await
                .context("failed to release a superseded runtime refusal")?;
        }
        Ok(current.is_some())
    }

    /// The caller holds this wait through the last job update and settlement.
    async fn finish_refusal(
        &self,
        transaction: &tokio_postgres::Transaction<'_>,
        policy: &LimitWaitPolicy,
    ) -> AnyResult<bool> {
        // An owner's desktop can sleep before it takes its work. Keep
        // that wait, and any newly queued work, for the ordinary sweep.
        let finished = transaction
            .execute_typed(
                &format!(
                    "delete from hosted_runtime_limit_waits where project_id = $1
                     and not exists (select 1 from agent_jobs j where {} and not {})",
                    waiting_job_predicate("j", "$1"),
                    job_has_lasting_runner("j"),
                ),
                typed![&self.project_id],
            )
            .await
            .context("failed to finish a refused runtime wait")?
            == 1;
        if !finished {
            self.release_after_change(transaction, policy).await?;
        }

        Ok(finished)
    }
}

/// What one sweep tick did, for logs and tests.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(crate) struct LimitWaitSweepReport {
    pub(crate) claimed: usize,
    pub(crate) attempted: usize,
    pub(crate) launched: usize,
    /// Jobs failed because they waited out the give-up window.
    pub(crate) expired_jobs: usize,
    /// Jobs failed because a retry was refused for a reason waiting cannot fix.
    pub(crate) refused_jobs: usize,
    pub(crate) finished_waits: usize,
}

pub(crate) fn spawn_hosted_runtime_limit_wait_sweep(state: AppState) {
    tokio::spawn(async move {
        let policy = LimitWaitPolicy::default();
        let mut ticker = crate::background_loops::staggered_interval(
            crate::background_loops::RUNTIME_LIMIT_WAIT_SWEEP,
        );
        ticker.set_missed_tick_behavior(MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;
            match sweep_hosted_runtime_limit_waits(&state, &policy).await {
                Ok(report) if report != LimitWaitSweepReport::default() => {
                    info!(?report, "hosted runtime limit wait sweep")
                }
                Ok(_) => {}
                Err(error) => warn!(?error, "hosted runtime limit wait sweep failed"),
            }
        }
    });
}

/// One sweep tick: drop waits that are over, then handle up to one batch of
/// spaces with waiting work that are due for a retry or hold a job past the
/// give-up age. Spaces are claimed one at a time, right before they are
/// handled, so a claim's lease covers one ensure however slow the rest of the
/// batch is, and a space is handled at most once per tick. Give-ups are
/// claimed first, and organizations take turns (see the module comment).
///
/// The prune and the claims run on one pool connection ([`TickConnection`]),
/// so a tick with nothing to claim takes one checkout. Handling a claim
/// takes connections of its own (and may wait on a provider launch), so the
/// tick gives its connection back before it handles one, and the next claim
/// checks out again.
pub(crate) async fn sweep_hosted_runtime_limit_waits(
    state: &AppState,
    policy: &LimitWaitPolicy,
) -> AnyResult<LimitWaitSweepReport> {
    let mut report = LimitWaitSweepReport::default();
    let mut tick = TickConnection::new(&state.pool);
    let pruned = match prune_finished_waits(&mut tick, policy).await {
        Ok(pruned) => pruned,
        Err(error) => {
            if error
                .downcast_ref::<tokio_postgres::Error>()
                .is_some_and(table_is_missing)
            {
                return Ok(report);
            }
            return Err(error);
        }
    };
    report.finished_waits += pruned;

    let mut handled: Vec<Uuid> = Vec::new();
    let mut handled_orgs: Vec<Uuid> = Vec::new();
    while (handled.len() as i64) < policy.batch_size {
        let Some(claim) = claim_due_waits(&mut tick, policy, 1, &handled, &handled_orgs)
            .await?
            .into_iter()
            .next()
        else {
            break;
        };
        tick.release();
        let project_id = claim.project_id;
        let claim_token = claim.claim_token;
        handled.push(project_id);
        if let Some(org_id) = claim.org_id {
            if !handled_orgs.contains(&org_id) {
                handled_orgs.push(org_id);
            }
        }
        report.claimed += 1;
        if let Err(error) = process_claimed_wait(state, policy, claim, &mut report).await {
            warn!(%project_id, ?error, "failed to process a hosted runtime limit wait");
            // Leave the space for a later tick rather than for the claim TTL.
            let _ = release_claim(state, project_id, claim_token).await;
        }
    }
    Ok(report)
}

/// Drop the waits that are over ([`wait_is_over`]), and those that have had no
/// waiting work and no refusal for the whole give-up window. A refusal can
/// land a moment before dispatch queues the job it was for, so an empty wait
/// is not dropped straight away.
///
/// A wait whose work a person's own computer would run starts over, about once
/// a minute, for as long as that computer is up: once it is asleep, a hosted
/// machine is asked for at once, and the work has the whole window ahead of
/// it, however long it was queued. Other work in the space that no machine
/// there would run keeps the wait as it is, and the window with it.
async fn prune_finished_waits(
    tick: &mut TickConnection<'_>,
    policy: &LimitWaitPolicy,
) -> AnyResult<usize> {
    let client = tick
        .client("failed to acquire connection for hosted runtime limit waits")
        .await?;
    let waiting = waiting_job_predicate("j", "w.project_id");
    let deleted = client
        .execute_typed(
            &format!(
                "delete from hosted_runtime_limit_waits w
                 where (w.claimed_until is null or w.claimed_until < now())
                   and (
                     {over}
                     or (
                       {quiet}
                       and not exists (select 1 from agent_jobs j where {waiting})
                     )
                   )",
                over = wait_is_over("w.project_id"),
                quiet = wait_is_quiet("$1"),
            ),
            typed![&policy.give_up_after.as_secs_f64()],
        )
        .await?;
    client
        .execute_typed(
            &format!(
                "update hosted_runtime_limit_waits w
                 set first_refused_at = now(),
                     attempts = 0,
                     next_attempt_at = now(),
                     updated_at = now()
                 where (w.claimed_until is null or w.claimed_until < now())
                   and (
                     w.attempts > 0
                     or w.first_refused_at < now() - interval '1 minute'
                   )
                   and exists (select 1 from agent_jobs j where {waiting})
                   and not exists (select 1 from agent_jobs j where {unserved})",
                unserved = unserved_job_predicate("j", "w.project_id"),
            ),
            typed![],
        )
        .await?;
    Ok(deleted as usize)
}

/// Claim up to `limit` waits for this controller, skipping the spaces in
/// `exclude` (those this tick already handled). Only spaces with work no live
/// runtime would run are candidates, so waits recorded for spaces nobody sent
/// anything in never crowd out the ones that matter. Spaces holding a job past
/// the give-up window come first, then spaces of organizations not in
/// `handled_orgs`, then the longest-due.
///
/// The claim is the cross-replica single flight: `skip locked` keeps two
/// controllers from claiming the same row at once, and `claimed_until` keeps
/// the row away from every other controller until this one releases it or the
/// lease expires.
async fn claim_due_waits(
    tick: &mut TickConnection<'_>,
    policy: &LimitWaitPolicy,
    limit: i64,
    exclude: &[Uuid],
    handled_orgs: &[Uuid],
) -> AnyResult<Vec<ClaimedWait>> {
    // No job can have waited longer than its space. Most waits are
    // young, so skip the per-job deadline scan until it could matter.
    let unserved = unserved_job_predicate("aj", "w.project_id");
    let overdue = format!(
        "(w.first_refused_at < now() - $2::double precision * interval '1 second'
          and exists (
            select 1 from agent_jobs aj where {unserved}
              and {since} < now() - $2::double precision * interval '1 second'
          ))",
        since = waiting_on_limit_since("aj", "w.first_refused_at"),
    );
    let rows = tick
        .client("failed to acquire connection for hosted runtime limit waits")
        .await?
        .query_typed(
            &format!(
                "with candidates as (
                   select w.project_id,
                          p.org_id,
                          {overdue} as give_up_due
                   from hosted_runtime_limit_waits w
                   left join projects p on p.id = w.project_id
                   where (w.claimed_until is null or w.claimed_until < now())
                     and w.project_id <> all($4::uuid[])
                     and (
                       (w.next_attempt_at <= now() and exists (
                         select 1 from agent_jobs aj where {unserved} and {can_start}
                       ))
                       or {overdue}
                     )
                   order by give_up_due desc,
                            coalesce(p.org_id = any($5::uuid[]), false) asc,
                            w.next_attempt_at asc,
                            w.first_refused_at asc
                   limit $1
                   for update of w skip locked
                 )
                 update hosted_runtime_limit_waits w
                 set claimed_until = now() + $3::double precision * interval '1 second',
                     updated_at = now()
                 from candidates c
                 where w.project_id = c.project_id
                 returning w.project_id, c.org_id, w.ensure_request, w.attempts,
                           w.next_attempt_at <= now() as retry_due, w.last_error_code,
                           w.claimed_until",
                can_start = can_still_start!("$6"),
            ),
            typed![
                &limit.max(0),
                &policy.give_up_after.as_secs_f64(),
                &policy.claim_ttl.as_secs_f64(),
                &exclude,
                &handled_orgs,
                &GRANTED_TURN_START_WITHIN_SECONDS,
            ],
        )
        .await
        .context("failed to claim hosted runtime limit waits")?;
    Ok(rows
        .into_iter()
        .map(|row| ClaimedWait {
            project_id: row.get("project_id"),
            org_id: row.get("org_id"),
            ensure_request: row.get::<_, PgJson<JsonValue>>("ensure_request").0,
            attempts: row.get("attempts"),
            retry_due: row.get("retry_due"),
            last_error_code: row.get("last_error_code"),
            claim_token: row.get("claimed_until"),
            resolved_runtime: None,
            resolved_group: None,
        })
        .collect())
}

async fn process_claimed_wait(
    state: &AppState,
    policy: &LimitWaitPolicy,
    mut claim: ClaimedWait,
    report: &mut LimitWaitSweepReport,
) -> AnyResult<()> {
    let project_id = claim.project_id;
    report.expired_jobs += fail_waiting_jobs(
        state,
        policy,
        project_id,
        claim.last_error_code.as_deref(),
        WaitingJobsFailure::GaveUp,
    )
    .await?
    .jobs;

    let (over, unserved_jobs) = {
        let connection = state
            .pool
            .get()
            .await
            .context("failed to acquire connection for a hosted runtime limit wait")?;
        let row = connection
            .query_one(
                &format!(
                    "select {} as is_over,
                            (select count(*) from agent_jobs j where {}) as unserved_jobs",
                    wait_is_over("$1"),
                    unserved_job_predicate("j", "$1"),
                ),
                &[&project_id],
            )
            .await
            .context("failed to inspect a hosted runtime limit wait")?;
        (
            row.get::<_, bool>("is_over"),
            row.get::<_, i64>("unserved_jobs"),
        )
    };

    if over {
        finish_wait(state, project_id, claim.claim_token).await?;
        report.finished_waits += 1;
        return Ok(());
    }
    // Nothing left to start (the give-up just failed it, or a machine took
    // it), or not due yet: leave the wait to the prune and later ticks.
    if unserved_jobs == 0 || !claim.retry_due {
        release_claim(state, project_id, claim.claim_token).await?;
        return Ok(());
    }

    let request: LimitWaitEnsureRequest = match serde_json::from_value(claim.ensure_request.clone())
    {
        Ok(request) => request,
        Err(error) => {
            // Nothing can replay it, so nothing will start this work: say so
            // in the conversation rather than leave it queued forever.
            warn!(%project_id, %error, "unreadable hosted runtime limit wait");
            refuse_waiting_jobs(
                state,
                policy,
                &claim,
                LIMIT_WAIT_REFUSED_FALLBACK_MESSAGE,
                report,
            )
            .await?;
            return Ok(());
        }
    };

    report.attempted += 1;
    match super::ensure::ensure_runtime_for_limit_wait(state, &mut claim, &request).await {
        Ok(response) => {
            info!(
                %project_id,
                runtime_id = %response.runtime_id,
                lease_id = %response.lease_id,
                attempts = claim.attempts + 1,
                unserved_jobs,
                "started a hosted runtime for work queued behind the runtime limit"
            );
            finish_wait(state, project_id, claim.claim_token).await?;
            report.launched += 1;
            report.finished_waits += 1;
            super::ensure::announce_requested_runtime(
                state,
                project_id,
                &response,
                "runtime_limit_wait",
            );
        }
        Err((StatusCode::CONFLICT, Json(error))) if error.code.as_deref() == Some(WAIT_CHANGED) => {
            let db = state.pool.get().await?;
            claim.release_after_change(&*db, policy).await?;
        }
        Err(error) => {
            let (status, Json(api_error)) = &error;
            let limit = is_runtime_limit_refusal(&error);
            if is_provider_launch_failure(&error)
                && claim.last_error_code.as_deref() == Some(PROVIDER_LAUNCH_FAILED_CODE)
                && claim.attempts + 1 >= policy.provider_failure_attempts
            {
                // The node failed to start this space's machine on every
                // retry: say so now rather than keep the work queued for the
                // rest of the window. The provider's own text is in the log.
                info!(
                    %project_id,
                    attempts = claim.attempts + 1,
                    error = %api_error.message,
                    "the provider kept failing to start the requested runtime"
                );
                refuse_waiting_jobs(
                    state,
                    policy,
                    &claim,
                    LIMIT_WAIT_REFUSED_FALLBACK_MESSAGE,
                    report,
                )
                .await?;
                return Ok(());
            }
            if !limit && !refusal_is_worth_retrying(*status) {
                // Waiting cannot fix this (credits, access, a deleted space,
                // a provider this controller no longer offers). The studio
                // promised the message would send or fail within the window,
                // so fail it now, exactly as the give-up does, instead of
                // dropping the wait and leaving the work queued with its
                // reserve held. The raw refusal is in the log line above.
                info!(
                    %project_id,
                    status = status.as_u16(),
                    code = ?api_error.code,
                    error = %api_error.message,
                    "hosted runtime retry was refused for another reason"
                );
                let message = refusal_message(api_error);
                refuse_waiting_jobs(state, policy, &claim, &message, report).await?;
                return Ok(());
            }
            let delay = policy.retry_delay(claim.attempts + 1);
            debug!(
                %project_id,
                status = status.as_u16(),
                code = ?api_error.code,
                attempts = claim.attempts + 1,
                retry_in_seconds = delay.as_secs(),
                "hosted runtime still unavailable for queued work; backing off"
            );
            let connection =
                state.pool.get().await.context(
                    "failed to acquire connection to back off a hosted runtime limit wait",
                )?;
            let error_code = api_error
                .code
                .clone()
                .unwrap_or_else(|| format!("http_{}", status.as_u16()));
            let error_message: String = api_error
                .message
                .chars()
                .take(MAX_RECORDED_ERROR_CHARS)
                .collect();
            connection
                .execute(
                    "update hosted_runtime_limit_waits
                     set attempts = attempts + 1,
                         next_attempt_at = now() + $2::double precision * interval '1 second',
                         last_attempt_at = now(),
                         last_refused_at = case when $3 then now() else last_refused_at end,
                         last_error_code = $4,
                         last_error = $5,
                         claimed_until = null,
                         updated_at = now()
                     where project_id = $1 and claimed_until = $6",
                    &[
                        &project_id,
                        &delay.as_secs_f64(),
                        &limit,
                        &error_code,
                        &error_message,
                        &claim.claim_token,
                    ],
                )
                .await
                .context("failed to back off a hosted runtime limit wait")?;
        }
    }
    Ok(())
}

/// The conversation reason for a refusal waiting cannot fix: the refusal's own
/// message, bounded, when its code marks it as written for the person who sent
/// the work (out of credits); otherwise a plain fallback. Everyone in the
/// conversation reads this, so internal text never reaches it.
fn refusal_message(error: &ApiError) -> String {
    let user_facing = error
        .code
        .as_deref()
        .is_some_and(|code| USER_FACING_REFUSAL_CODES.contains(&code));
    let message: String = error
        .message
        .trim()
        .chars()
        .take(MAX_RECORDED_ERROR_CHARS)
        .collect();
    if user_facing && !message.is_empty() {
        message
    } else {
        LIMIT_WAIT_REFUSED_FALLBACK_MESSAGE.to_string()
    }
}

/// Clear this controller's claim, if it still holds it.
async fn release_claim(
    state: &AppState,
    project_id: Uuid,
    claim_token: DateTime<Utc>,
) -> AnyResult<()> {
    state
        .pool
        .get()
        .await
        .context("failed to acquire connection to release a hosted runtime limit wait")?
        .execute(
            "update hosted_runtime_limit_waits
             set claimed_until = null, updated_at = now()
             where project_id = $1 and claimed_until = $2",
            &[&project_id, &claim_token],
        )
        .await
        .context("failed to release a hosted runtime limit wait")?;
    Ok(())
}

/// End the wait this controller has claimed. A claim that lapsed and was
/// taken by another controller is left to that controller.
async fn finish_wait(
    state: &AppState,
    project_id: Uuid,
    claim_token: DateTime<Utc>,
) -> AnyResult<()> {
    state
        .pool
        .get()
        .await
        .context("failed to acquire connection to finish a hosted runtime limit wait")?
        .execute(
            "delete from hosted_runtime_limit_waits
             where project_id = $1 and claimed_until = $2",
            &[&project_id, &claim_token],
        )
        .await
        .context("failed to finish a hosted runtime limit wait")?;
    Ok(())
}

/// Fail unserved work only while the refused request is current. Failing a
/// plan's last worker can queue a lead when the first pass publishes. Check
/// the claim again before failing that lead. End the wait with the last
/// decision unless other queued work still needs it.
async fn refuse_waiting_jobs(
    state: &AppState,
    policy: &LimitWaitPolicy,
    claim: &ClaimedWait,
    message: &str,
    report: &mut LimitWaitSweepReport,
) -> AnyResult<()> {
    for final_pass in [false, true] {
        let refusal = WaitingJobsFailure::Refused {
            message,
            claim,
            final_pass,
        };
        let batch = fail_waiting_jobs(
            state,
            policy,
            claim.project_id,
            claim.last_error_code.as_deref(),
            refusal,
        )
        .await?;
        report.refused_jobs += batch.jobs;
        report.finished_waits += usize::from(batch.finished_wait);
        if batch.jobs == 0 {
            break;
        }
    }
    Ok(())
}

/// Why the sweep fails a space's waiting jobs.
#[derive(Clone, Copy)]
enum WaitingJobsFailure<'a> {
    /// The jobs that waited the whole give-up window on the limit.
    GaveUp,
    /// Every job still waiting, because the replayed launch was refused for a
    /// reason waiting cannot fix (or could not be replayed); `message` is the
    /// reason [`refusal_message`] picked.
    Refused {
        message: &'a str,
        claim: &'a ClaimedWait,
        final_pass: bool,
    },
    /// The jobs that waited the whole give-up window when a start that was
    /// accepted never came up ([`wait_again_after_a_start_that_never_came_up`]).
    /// `interrupted` takes those a machine had taken before, which fail as
    /// interrupted; the others never started.
    NeverStarted { interrupted: bool },
}

#[derive(Default)]
struct FailureBatch {
    jobs: usize,
    finished_wait: bool,
}

/// Fail waiting jobs no live runtime could run, with a reason the person can
/// act on, instead of letting them wait forever: those past the give-up
/// window, or all of them when the launch was refused for good. Their runs
/// fail, an unused managed-AI reserve is refunded, the conversation gets a
/// failure message with a "Try again", and open studios hear about it. A job
/// a live machine would run (one that appeared while this space was claimed)
/// is left alone. Only a current refusal may end the wait.
async fn fail_waiting_jobs(
    state: &AppState,
    policy: &LimitWaitPolicy,
    project_id: Uuid,
    last_error_code: Option<&str>,
    failure: WaitingJobsFailure<'_>,
) -> AnyResult<FailureBatch> {
    let (message, kind, outcome, overdue_after): (&str, &str, &str, Option<f64>) = match failure {
        WaitingJobsFailure::GaveUp => (
            match last_error_code {
                None | Some(RUNTIME_LIMIT_REACHED_CODE) => LIMIT_WAIT_EXPIRED_MESSAGE,
                Some(_) => LIMIT_WAIT_EXPIRED_OTHER_MESSAGE,
            },
            "runtime_limit_wait_expired",
            "expired",
            Some(policy.give_up_after.as_secs_f64()),
        ),
        WaitingJobsFailure::Refused { message, .. } => {
            (message, "runtime_limit_wait_refused", "failed", None)
        }
        WaitingJobsFailure::NeverStarted { interrupted: false } => (
            LIMIT_WAIT_EXPIRED_OTHER_MESSAGE,
            "runtime_limit_wait_expired",
            "expired",
            Some(policy.give_up_after.as_secs_f64()),
        ),
        WaitingJobsFailure::NeverStarted { interrupted: true } => (
            INTERRUPTED_WAIT_EXPIRED_MESSAGE,
            super::sweeps::INTERRUPTED_RUN_EXPIRED_CODE,
            "expired",
            Some(policy.give_up_after.as_secs_f64()),
        ),
    };
    let (waiting_since, which_jobs) = match failure {
        // Since it was queued, or put back by a stop other than the launch
        // timeout's own, which stamps the work it puts back at every timeout
        // and so would begin the window again each time.
        WaitingJobsFailure::NeverStarted { interrupted } => (
            "greatest(
               aj.created_at,
               case when aj.payload ->> 'requeuedReason' <> 'launch_timeout'
                 then (aj.payload ->> 'requeuedAt')::timestamptz end
             )"
            .to_string(),
            if interrupted {
                "and aj.lease_attempts > 0"
            } else {
                "and aj.lease_attempts = 0"
            },
        ),
        // This controller holds the wait's claim, so the row is there; were
        // it gone, nothing would count as overdue.
        _ => (
            waiting_on_limit_since(
                "aj",
                "coalesce((select w.first_refused_at from hosted_runtime_limit_waits w
                           where w.project_id = $1), now())",
            ),
            "",
        ),
    };

    // A refusal of one machine leaves jobs pinned only to a peer queued.
    // The usual give-up deadline still applies to every waiting job.
    let (refused_machine, refused_group) = match failure {
        WaitingJobsFailure::Refused { claim, .. } => {
            (claim.resolved_runtime, claim.resolved_group.as_deref())
        }
        _ => (None, None),
    };
    let mut connection = state
        .pool
        .get()
        .await
        .context("failed to acquire connection to fail jobs behind the runtime limit")?;
    let mut transaction = connection
        .transaction()
        .await
        .context("failed to start failing jobs behind the runtime limit")?;
    if let WaitingJobsFailure::Refused { claim, .. } = failure {
        if !claim.lock_for_refusal(&transaction, policy).await? {
            transaction.commit().await?;
            return Ok(FailureBatch::default());
        }
    }
    let rows = transaction
        .query_typed(
            &format!(
                "update agent_jobs aj
                 set status = 'failed',
                     outcome = $4,
                     error_message = $3,
                     completed_at = now(),
                     active_input_ready_runtime_id = null,
                     active_input_ready_expires_at = null,
                     active_input_ready_turn_id = null,
                     updated_at = now()
                 where {}
                   {}
                   and ($5 is null or {})
                   and case when $2::double precision is null then {can_start}
                            else {} < now() - $2::double precision * interval '1 second' end
                 returning aj.id, aj.project_id, aj.run_id, aj.conversation_id, aj.session_id,
                           aj.prompt_id, aj.payload, aj.error_message, aj.lease_attempts,
                           aj.grant_ids",
                unserved_job_predicate("aj", "$1"),
                which_jobs,
                targets_machine("$5", "$7"),
                waiting_since,
                can_start = can_still_start!("$6"),
            ),
            typed![
                &project_id,
                &overdue_after,
                &message,
                &outcome,
                &refused_machine,
                &GRANTED_TURN_START_WITHIN_SECONDS,
                &refused_group
            ],
        )
        .await
        .context("failed to fail jobs waiting on the runtime limit")?;
    let mut batch = FailureBatch {
        jobs: rows.len(),
        finished_wait: false,
    };
    if let WaitingJobsFailure::Refused {
        claim, final_pass, ..
    } = failure
    {
        if final_pass || rows.is_empty() {
            batch.finished_wait = claim.finish_refusal(&transaction, policy).await?;
        }
    }
    if rows.is_empty() {
        transaction
            .commit()
            .await
            .context("failed to close an empty runtime limit wait failure")?;
        return Ok(batch);
    }

    let failed = super::sweeps::settle_failed_queued_jobs_with_message(
        &mut transaction,
        &rows,
        "runtime limit",
        kind,
        outcome,
        message,
    )
    .await?;

    transaction
        .commit()
        .await
        .context("failed to commit failing jobs behind the runtime limit")?;
    drop(connection);

    for row in &rows {
        let job_id: Uuid = row.get("id");
        info!(
            %job_id,
            %project_id,
            kind,
            "failed a job waiting on the hosted runtime limit"
        );
    }
    super::sweeps::publish_failed_queued_jobs(state, failed).await;
    Ok(batch)
}

#[cfg(test)]
#[path = "limit_waits_tests.rs"]
mod db_tests;

#[cfg(test)]
mod policy_tests {
    use super::*;

    #[test]
    fn retry_delay_doubles_from_the_base_and_stops_at_the_cap() {
        let policy = LimitWaitPolicy::default();
        let delays: Vec<u64> = (0..7).map(|n| policy.retry_delay(n).as_secs()).collect();
        assert_eq!(delays, vec![30, 60, 120, 240, 300, 300, 300]);
        assert_eq!(policy.retry_delay(-3).as_secs(), 30);
        assert_eq!(policy.retry_delay(i32::MAX).as_secs(), 300);
    }

    #[test]
    fn only_the_organization_limit_counts_as_a_limit_refusal() {
        let limit = (
            StatusCode::PAYMENT_REQUIRED,
            Json(ApiError::with_details(
                "limit",
                RUNTIME_LIMIT_REACHED_CODE,
                json!({}),
            )),
        );
        let credits = (
            StatusCode::PAYMENT_REQUIRED,
            Json(ApiError::with_details(
                "credits",
                "insufficient_credits",
                json!({}),
            )),
        );
        assert!(is_runtime_limit_refusal(&limit));
        assert!(!is_runtime_limit_refusal(&credits));
    }

    #[test]
    fn only_a_user_facing_refusal_reaches_the_conversation_verbatim() {
        let credits_text =
            "This team is out of credits for today, so a hosted machine can't start.";
        let credits = ApiError::with_details(credits_text, "insufficient_credits", json!({}));
        assert_eq!(refusal_message(&credits), credits_text);
        let capacity =
            ApiError::with_details("Instafy is at capacity.", "platform_at_capacity", json!({}));
        assert_eq!(refusal_message(&capacity), "Instafy is at capacity.");

        // Internal text, with or without a code, stays in the log.
        for internal in [
            ApiError::new("project not found"),
            ApiError::new("provider 'instafy_cloud_gone' is not configured on this controller"),
            ApiError::with_details("forbidden", "automation_access_denied", json!({})),
            ApiError::with_details("   ", "insufficient_credits", json!({})),
        ] {
            assert_eq!(
                refusal_message(&internal),
                LIMIT_WAIT_REFUSED_FALLBACK_MESSAGE,
                "{internal:?}"
            );
        }

        let long = ApiError::with_details(
            "x".repeat(MAX_RECORDED_ERROR_CHARS * 2),
            "insufficient_credits",
            json!({}),
        );
        assert_eq!(
            refusal_message(&long).chars().count(),
            MAX_RECORDED_ERROR_CHARS
        );
    }

    /// The Studio shows a give-up reason word for word only while it reads
    /// plainly: no plumbing word such as "workspace", "request" or "provider",
    /// and at most 240 characters (`inlineGenericFailureText` in
    /// runFailurePresentation.ts). It says machine, as the Studio does
    /// (docs/Runtime-Machines.md, "The model"), and a give-up keeps the
    /// 30 minutes the Studio's waiting line promises.
    #[test]
    fn give_up_reasons_say_hosted_machine_and_read_plainly() {
        for message in [
            LIMIT_WAIT_EXPIRED_MESSAGE,
            LIMIT_WAIT_EXPIRED_OTHER_MESSAGE,
            INTERRUPTED_WAIT_EXPIRED_MESSAGE,
            LIMIT_WAIT_REFUSED_FALLBACK_MESSAGE,
        ] {
            let lower = message.to_lowercase();
            assert!(lower.contains("hosted machine"), "{message}");
            for word in [
                "runtime",
                "cloud",
                "project",
                "workspace",
                "request",
                "provider",
            ] {
                assert!(!lower.contains(word), "{message}");
            }
            assert!(message.chars().count() <= 240, "{message}");
        }
        for message in [
            LIMIT_WAIT_EXPIRED_MESSAGE,
            LIMIT_WAIT_EXPIRED_OTHER_MESSAGE,
            INTERRUPTED_WAIT_EXPIRED_MESSAGE,
        ] {
            assert!(message.contains("30 minutes"), "{message}");
        }
        assert!(
            LIMIT_WAIT_EXPIRED_MESSAGE.contains("stop one"),
            "{LIMIT_WAIT_EXPIRED_MESSAGE}"
        );
    }

    #[test]
    fn stored_request_drops_oversized_metadata() {
        let request = LimitWaitEnsureRequest {
            worker_group_id: None,
            provider: "instafy_cloud_limit_wait_test".to_string(),
            runtime_id: None,
            idle_ttl_seconds: 600,
            display_name: Some("Hosted Runtime".to_string()),
            metadata: Some(json!({ "blob": "x".repeat(MAX_RECORDED_REQUEST_BYTES * 2) })),
            scope: Some("exclusive".to_string()),
            origin_mode: Some("hosted".to_string()),
            origin_protocols: vec!["http".to_string()],
        };
        let stored = request.to_stored_json();
        assert!(stored.to_string().len() <= MAX_RECORDED_REQUEST_BYTES);
        assert_eq!(stored["metadata"], JsonValue::Null);
        assert_eq!(stored["displayName"], json!("Hosted Runtime"));
    }
}
