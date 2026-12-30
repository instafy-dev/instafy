use anyhow::{Context, Result as AnyResult};
use axum::http::StatusCode;
use axum::Json;
use chrono::{DateTime, Utc};
use serde_json::json;
use std::time::{Duration, Instant};
use tracing::{debug, info, warn};
use uuid::Uuid;

use crate::background_loops::TickConnection;
use crate::bug_reports::{record_system_bug_report, SystemBugReportInput};
use crate::credits::{process_credit_burn, ManagedAiRefundOutcome};
use crate::provider_identifiers::provider_id_key;
use crate::tunnels::revoke_tunnels_for_scope;
use crate::{publish_controller_event, AppState};

use super::db::{fetch_runtime_for_update, release_origin_instances_for_runtime};
use super::deleted_project_stop::{
    cancel_work_of_deleted_project, release_leases_of_deleted_project,
    revoke_tunnels_of_deleted_project, stop_runtime_of_deleted_project,
};
use super::ensure::ensure_runtime_for_requeued_jobs;
use super::provider::{
    call_provider_endpoint_json, ProviderReleaseRequest, RUNTIME_PROVIDER_INSPECT_TIMEOUT,
    RUNTIME_PROVIDER_RELEASE_TIMEOUT,
};
use super::status::{release_leases_for_project, IdleRelease};
use super::stop::{
    notify_a_persons_stop, stop_if_unchanged, stop_runtime_safely, RuntimeIdentityExpectation,
    SafeRuntimeStop, StopObservation, StopOptions, TERMINAL_RUNTIME_CLEANUP_SOURCE,
};

const TERMINAL_RUNTIME_RETENTION_SECONDS: i64 = 10 * 60;
const TERMINAL_RUNTIME_CLEANUP_BATCH_SIZE: i64 = 50;
/// How long a launch may go without its runtime registering before
/// `auto_stop_stuck_requested_runtimes` stops it as timed out.
pub(crate) const REQUESTED_RUNTIME_LAUNCH_TIMEOUT_SECONDS: i64 = 15 * 60;
/// How long `auto_stop_stuck_requested_runtimes` leaves a `cleanup_pending`
/// lease to the stop that quarantined it: that stop's provider release
/// ([`RUNTIME_PROVIDER_RELEASE_TIMEOUT`]) and a minute to finalize. A
/// quarantine older than that is a release that failed or timed out, which
/// the sweep retries, since the quarantined runtime still counts toward the
/// organization's hosted limit.
pub(super) const QUARANTINE_RELEASE_GRACE_SECONDS: i64 =
    RUNTIME_PROVIDER_RELEASE_TIMEOUT.as_secs() as i64 + 60;
/// How long after a space is deleted `stop_runtimes_of_deleted_projects`
/// leaves it to the stop its delete started.
const DELETED_PROJECT_STOP_GRACE_SECONDS: i64 = 30;
/// The runtimes holding a lease generation, the spaces with tunnel grants and
/// the spaces with work left, of deleted spaces, that one tick takes. Each
/// hosted stop may wait out a provider release.
const DELETED_PROJECT_STOP_BATCH_SIZE: i64 = 5;
/// The runtimes without a lease generation, of deleted spaces, one tick
/// looks at. Only the Desktop and self-hosted ones are stopped, in the
/// database alone, so the scan is wider than the batch above: the odd
/// provider-managed one it passes over cannot hold them back.
const DELETED_PROJECT_LOCAL_STOP_SCAN_SIZE: i64 = 50;

/// A condition on `runtime_id` (a column or a parameter): a provider release
/// may still be in flight for it, because a stop quarantined it
/// (`provider_release_cleanup_pending`) or its launch failed
/// (`launch_cleanup_pending`) within the last
/// `QUARANTINE_RELEASE_GRACE_SECONDS`. A deleted space's stops leave such a
/// runtime to that release, so the machine is not released twice.
pub(super) fn provider_release_in_flight(runtime_id: &str) -> String {
    format!(
        "exists (
           select 1 from runtime_events e
           where e.runtime_id = {runtime_id}
             and e.kind in ('provider_release_cleanup_pending', 'launch_cleanup_pending')
             and e.created_at > now() - interval '{QUARANTINE_RELEASE_GRACE_SECONDS} seconds'
         )"
    )
}

/// How long a launch may go without its runtime registering before a
/// person's explicit retry (`replaceStalledLaunch` on `/runtime/ensure`)
/// replaces it instead of reusing it. The Studio offers that retry after the
/// same 5 minutes; the sweep above still ends a launch nobody retries.
pub(super) const STALLED_LAUNCH_REPLACE_AFTER_SECONDS: i64 = 5 * 60;
const REQUESTED_RUNTIME_CLEANUP_BATCH_SIZE: i64 = 50;
const STUCK_QUEUED_JOB_MAX_AGE_SECONDS: i64 = 90;
const STUCK_QUEUED_RUNTIME_HEARTBEAT_MAX_AGE_SECONDS: i64 = 60;
const STUCK_REGISTERED_LOOP_WINDOW_SECONDS: i64 = 90;
const STUCK_REGISTERED_EVENT_THRESHOLD: i64 = 8;
const STUCK_QUEUED_RECOVERY_BATCH_SIZE: i64 = 20;
// Desktop drain leases last 90 seconds and desktop runtimes heartbeat every
// 60 seconds. Requiring a heartbeat in the final 70 seconds distinguishes a
// live runtime whose Electron parent disappeared from one killed immediately
// after its final drain renewal.
pub(crate) const DRAIN_RECOVERY_HEARTBEAT_WINDOW_SECONDS: i64 = 70;
/// A deleted space's runtime that holds a lease generation is left to
/// `stop_runtimes_of_deleted_projects`, as in the launch-timeout and idle
/// sweeps. One without, a Desktop or self-hosted runtime, is still stopped
/// here once its heartbeat stops, as that step may also do.
const AUTO_STOP_STALE_RUNTIMES_QUERY: &str =
    "select r.id, r.project_id, r.provider, r.active_lease_id, r.status,
            r.last_seen_at, r.idle_ttl_seconds,
            (select coalesce(rp.endpoint, '') from runtime_providers rp
             where btrim(lower(regexp_replace(btrim(rp.id), '[-_[:space:]]+', '_', 'g')), '_')
                 = btrim(lower(regexp_replace(btrim(r.provider), '[-_[:space:]]+', '_', 'g')), '_')
            ) as registered_endpoint
     from runtimes r
     where r.status not in ('stopped', 'offline', 'removed')
       and r.idle_ttl_seconds > 0
       and r.last_seen_at is not null
       and (r.last_seen_at + interval '1 second' * r.idle_ttl_seconds) < now()
       and (r.active_lease_id is null or exists (
           select 1 from runtime_leases l join projects p on p.id = l.project_id
           where l.id = r.active_lease_id and l.runtime_id = r.id
             and p.id = r.project_id and p.status <> 'deleted'
             and l.status = 'active' and l.released_at is null
       ))";
/// How long a stop-requeued job may wait for a runtime before it expires
/// instead of silently re-running whenever a runtime next appears.
pub(super) const REQUEUED_JOB_EXPIRY_SECONDS: i64 = 15 * 60;
/// What an expired stop-requeued job tells the person who sent it. The Studio
/// words it by its kind ([`INTERRUPTED_RUN_EXPIRED_CODE`]), but the CLI, the
/// conversation history and the Studio's Details show it as stored. It keeps
/// its wording, "runtime" included, because `GROUPS_OWED_A_FINAL_LEAD` finds a
/// last worker a person's stop expired by this exact stored text, on every
/// controller, an older one in a blue/green overlap included. A controller
/// that expects another wording than the one stored could queue the final lead
/// that stop ruled out, so a new wording needs a release whose readers accept
/// both wordings first.
pub(crate) const REQUEUED_JOB_EXPIRED_MESSAGE: &str = "This run was interrupted when its runtime stopped and was not resumed within 15 minutes. Send it again if you still need it.";
/// The `failureCode` of a run, and the `kind` of the chat message, when the
/// requeued-job expiry gives up an interrupted turn.
pub(super) const INTERRUPTED_RUN_EXPIRED_CODE: &str = "interrupted_run_expired";
/// Why a message queued behind a turn a person stopped was not sent when the
/// requeued-job expiry gave that turn up (see [`expire_stale_requeued_jobs`]).
/// The Studio's send queue shows it with the message, word for word. Every
/// reason in [`REQUEUE_REASONS_OF_A_PERSON`] is a stop of a machine.
const HELD_BEHIND_A_STOPPED_TURN_MESSAGE: &str =
    "Not sent because the machine was stopped. Send it now if you still need it, or remove it.";
/// Requeue reasons of a stop a person asked for: Stop, Remove, and taking
/// over the organization's hosted slot from the machines panel or a browser
/// session. A click sends each of them, with one exception: a browser
/// session that hits the limit on its own space's standard hosted machine
/// recycles that machine on its own with `runtime_limit_takeover`, through a
/// stop with `skip_if_active_jobs` (the frontend's `stopIfIdle`). That check
/// counts only live leases, but the stop's requeue
/// (`stop::resolve_jobs_for_unavailable_runtime`) takes every `leased` job of
/// the machine. So the recycle never cuts off a turn whose lease is live, yet
/// it can requeue a job queued for that machine and a turn whose lease has
/// expired, which it marks interrupted; the expiry of either counts as a
/// person's stop. The expiry of a job one of them requeued runs no plan
/// checkpoint and holds what was queued behind it (see
/// [`expire_stale_requeued_jobs`]). A person's stop, but not that recycle,
/// also publishes `runtime.stopped` (`stop::is_a_persons_stop`).
pub(super) const REQUEUE_REASONS_OF_A_PERSON: [&str; 4] = [
    "user_stop",
    "user_remove",
    "runtime_limit_takeover",
    "browser_session_runtime_limit_takeover",
];
/// How long a queued platform AI job is left alone before
/// `fail_platform_jobs_stranded_on_private_runtimes` may fail it. Dispatch
/// queues a platform job for a runtime that is not dispatch-ready unpinned,
/// but a controller from before it did commits such a job pinned and unpins
/// it just after, so during a rolling deploy a younger job pinned to a
/// stopped desktop may be one a hosted runtime is about to take.
pub(crate) const STRANDED_PLATFORM_JOB_GRACE_SECONDS: i64 = 30;
/// runtime_events is an append-only telemetry/audit log with no natural bound.
/// Most rows are not read after a few days (the widest telemetry lookback is the
/// 7-day OOM window), so retain two weeks and prune them. The low-volume stop and
/// provider-release acknowledgement events are durable lifecycle fencing proof
/// and are excluded below. Without pruning the high-volume kinds, this table
/// grew to millions of rows / ~1.8 GB in production and blew the database quota.
const RUNTIME_EVENT_RETENTION_SECONDS: i64 = 14 * 24 * 60 * 60;
/// Rows deleted per statement. Bounded so each statement is cheap and holds no
/// long lock.
const RUNTIME_EVENT_CLEANUP_BATCH_SIZE: i64 = 5000;
/// Batches per prune invocation. At 5k/batch this drains up to 100k rows per
/// run; on a several-minute ticker a multi-million-row backlog clears within a
/// few hours while steady state deletes only the day's trickle.
const RUNTIME_EVENT_CLEANUP_MAX_BATCHES_PER_RUN: u32 = 20;
const HOSTED_RUNTIME_BILLING_POOL_PRESSURE_REPORT_AFTER: Duration = Duration::from_secs(15 * 60);

pub(crate) fn should_report_hosted_runtime_credit_sweep_error(
    error: &anyhow::Error,
    transient_failure_started_at: &mut Option<Instant>,
    now: Instant,
) -> bool {
    let is_pool_timeout = error.chain().any(|cause| {
        cause
            .to_string()
            .to_ascii_lowercase()
            .contains("timed out in bb8")
    });
    if !is_pool_timeout {
        *transient_failure_started_at = None;
        return true;
    }

    let started_at = transient_failure_started_at.get_or_insert(now);
    now.saturating_duration_since(*started_at) >= HOSTED_RUNTIME_BILLING_POOL_PRESSURE_REPORT_AFTER
}

pub(crate) fn reset_hosted_runtime_credit_sweep_pool_pressure(
    transient_failure_started_at: &mut Option<Instant>,
) {
    *transient_failure_started_at = None;
}

/// One tick of the idle sweep. Its steps run in this order, and the first
/// that fails ends the tick; the next tick runs every step again.
///
/// The lease releases for the projects the in-memory activity tracker found
/// idle run first, each on connections of its own, before the tick checks
/// anything out, so such a project adds only its release's own checkouts.
/// The steps after them run their queries on one pool connection
/// ([`TickConnection`]), so a tick with nothing to do takes one checkout. A
/// step that finds work gives the connection back before any action that
/// takes its own (a stop, a publish that reads the run), and the next step's
/// query checks out again; what a step does on the tick's connection alone
/// (the drain recovery's update, the expiry transactions) needs no release.
/// The tick never holds its connection while an action waits for another, so
/// it never holds more connections than its steps did when each took its
/// own, and a pool of one still works.
pub(crate) async fn sweep_idle_activity(state: &AppState) -> AnyResult<()> {
    for (project_id, entry) in state.runtime_activity.idle_candidates().await {
        let released = release_leases_for_project(
            state,
            &project_id,
            entry.idle_ttl_seconds,
            "background_idle_sweep",
            IdleRelease::Sweep,
        )
        .await?;
        if released > 0 {
            state.runtime_activity.mark_released(&project_id).await;
        } else {
            state
                .runtime_activity
                .mark_active(project_id, Some(entry.idle_ttl_seconds), Some(Utc::now()))
                .await;
        }
    }

    let mut tick = TickConnection::new(&state.pool);
    resume_expired_runtime_drains(&mut tick).await?;
    auto_stop_orphan_requested_runtimes(state, &mut tick).await?;
    auto_stop_stuck_requested_runtimes(state, &mut tick).await?;
    auto_stop_stale_runtimes(state, &mut tick).await?;
    auto_stop_idle_hosted_runtimes(state, &mut tick).await?;
    expire_stale_requeued_jobs(state, &mut tick).await?;
    settle_plan_agents_out_of_team_time(state, &mut tick).await?;
    recover_worker_input_requests(state, &mut tick).await?;
    recover_deferred_plan_checkpoints(state, &mut tick).await?;
    recover_lost_final_plan_checkpoints(state, &mut tick).await?;
    auto_recover_stuck_queued_runtimes(state, &mut tick).await?;
    cleanup_terminal_runtime_records(state, &mut tick).await?;
    fail_platform_jobs_stranded_on_private_runtimes(state, &mut tick).await?;
    fail_claude_code_turns_whose_lease_expired(state, &mut tick).await?;
    repair_stopped_claude_code_turns(state, &mut tick).await?;
    repair_stopped_browser_turns(state, &mut tick).await?;
    fail_jobs_that_can_no_longer_start(state, &mut tick).await?;
    // Also covers a controller restart, a runtime stop and a lease expiry.
    skip_failed_dependencies(state, &mut tick, None).await?;
    // Last: each of its stops may wait out a provider release.
    stop_runtimes_of_deleted_projects(state, &mut tick).await?;
    // Runtimes the providers still run for spaces the database no longer
    // has, at most once per reconcile interval.
    tick.release();
    super::gone_space_runtimes::maybe_release_runtimes_of_gone_spaces(state).await;

    Ok(())
}

/// Recover saved answers after a restart, and expire unanswered requests when
/// their existing team deadline passes. Idle ticks share their usual connection.
async fn recover_worker_input_requests(
    state: &AppState,
    tick: &mut TickConnection<'_>,
) -> AnyResult<()> {
    let rows=tick.client("worker input recovery connection").await?.query(
        "select q.job_id from agent_user_input_requests q join agent_jobs j on j.id=q.job_id
         where j.status='completed' and ((q.status='answered' and (q.resume_after is null or q.resume_after<=now())) or
           (q.status in ('pending','answered') and jsonb_typeof(j.payload #> '{metadata,multiAgentPlan,teamClock,deadlineEpoch}')='number'
             and (j.payload #>> '{metadata,multiAgentPlan,teamClock,deadlineEpoch}')::numeric
                 < extract(epoch from now())+180))
         order by q.updated_at limit 32", &[]).await.context("load recoverable worker questions")?;
    if !rows.is_empty() {
        let ids = rows
            .iter()
            .map(|r| r.get("job_id"))
            .collect::<Vec<uuid::Uuid>>();
        tick.release();
        crate::multi_agent_plan::checkpoint_plan_groups_for_jobs(state, &ids)
            .await
            .map_err(|(_, Json(e))| anyhow::anyhow!("worker input recovery: {}", e.message))?;
    }
    Ok(())
}

/// Completion commits before its settlement queues the next lead. Recover that
/// handoff after a restart for a group with an ended early lead, including
/// early leads failed or canceled elsewhere; `recover_lost_final_plan_checkpoints`
/// recovers the groups without one. The group lock rechecks every candidate;
/// this query grants no dispatch rights.
pub(crate) async fn recover_deferred_plan_checkpoints(
    state: &AppState,
    tick: &mut TickConnection<'_>,
) -> AnyResult<()> {
    let rows = tick
        .client("deferred plan checkpoint recovery connection")
        .await?
        .query(
            "select early.id from agent_jobs early
             join projects p on p.id = early.project_id and p.status <> 'deleted'
             cross join lateral (
                 select coalesce(early.plan_group_id::text,
                     early.payload #>> '{metadata,multiAgentPlan,groupId}') as id
             ) g
             where early.status in ('completed','failed','canceled','cancelled','expired')
               and coalesce(early.agent_role, early.payload #>> '{metadata,multiAgentPlan,role}')
                   in ('lead_continuation','synthesis')
               and early.payload #>> '{metadata,multiAgentPlan,checkpointKind}' = 'early_failure'
               and g.id is not null
               and exists (
                   select 1 from agent_jobs worker
                   where worker.project_id = early.project_id
                     and worker.conversation_id = early.conversation_id
                     and (worker.plan_group_id = early.plan_group_id
                         or ((worker.plan_group_id is null or early.plan_group_id is null)
                             and coalesce(worker.plan_group_id::text,
                                 worker.payload #>> '{metadata,multiAgentPlan,groupId}') = g.id))
                     and coalesce(worker.agent_role, worker.payload #>> '{metadata,multiAgentPlan,role}') = 'worker'
               )
               and not exists (
                   select 1 from agent_jobs sibling
                   where sibling.project_id = early.project_id
                     and sibling.conversation_id = early.conversation_id
                     and (sibling.plan_group_id = early.plan_group_id
                         or ((sibling.plan_group_id is null or early.plan_group_id is null)
                             and coalesce(sibling.plan_group_id::text,
                                 sibling.payload #>> '{metadata,multiAgentPlan,groupId}') = g.id))
                     and (sibling.status in ('queued','leased')
                         or (coalesce(sibling.agent_role, sibling.payload #>> '{metadata,multiAgentPlan,role}')
                                 in ('lead_continuation','synthesis')
                             and coalesce(sibling.payload #>> '{metadata,multiAgentPlan,checkpointKind}', '') <> 'early_failure'))
               )
               and not exists (
                   select 1 from agent_user_input_requests q
                   where q.project_id = early.project_id
                     and (q.group_id = early.plan_group_id
                         or (early.plan_group_id is null and q.group_id::text = g.id))
                     and q.status in ('pending','answered')
               )
               and not exists (
                   select 1 from conversation_messages m
                   where m.project_id = early.project_id and m.conversation_id = early.conversation_id
                     and m.created_by is null and m.metadata->>'source' = 'controller'
                     and ((m.metadata->>'kind' = 'run_cancellation'
                           and m.metadata #> '{details,stopRequested}' = 'true'::jsonb
                           and m.metadata #> '{details,suppressedPlanGroupIds}' @> jsonb_build_array(g.id))
                         or (m.metadata->>'kind' = 'managed_ai_hosted_runtime_required'
                             and m.metadata #>> '{multiAgentPlan,groupId}' = g.id))
               )
             order by early.completed_at, early.id limit 32",
            &[],
        )
        .await
        .context("load deferred plan checkpoints")?;
    if !rows.is_empty() {
        let ids = rows.iter().map(|row| row.get("id")).collect::<Vec<Uuid>>();
        tick.release();
        crate::multi_agent_plan::checkpoint_plan_groups_for_jobs(state, &ids)
            .await
            .map_err(|(_, Json(error))| {
                anyhow::anyhow!("deferred plan checkpoint: {}", error.message)
            })?;
    }
    Ok(())
}

/// How long a plan group's last worker end is left to its own settlement,
/// which queues the final lead after billing, before the recovery below acts.
const LOST_FINAL_CHECKPOINT_GRACE_SECONDS: i64 = 2 * 60;
/// A lead the dispatch refuses (a 4xx) is given up once the group is this old.
const LOST_FINAL_CHECKPOINT_GIVE_UP_SECONDS: i64 = 10 * 60;
/// Any other failure, such as a pool or database error, is retried for longer.
const LOST_FINAL_CHECKPOINT_TRANSIENT_GIVE_UP_SECONDS: i64 = 60 * 60;
/// A group whose workers ended longer ago is never revived or reported.
const LOST_FINAL_CHECKPOINT_MAX_AGE_SECONDS: i64 = 2 * 60 * 60;
/// One tick tries this many of the newest groups owed a lead, so groups that
/// keep failing cannot crowd out new ones...
const LOST_FINAL_CHECKPOINTS_NEWEST_PER_TICK: i64 = 24;
/// ...and this many of the oldest, so none waits untried until it is too old
/// to report: past the longest give-up, a failed attempt gives it up.
const LOST_FINAL_CHECKPOINTS_OLDEST_PER_TICK: i64 = 8;
const _: () = assert!(
    LOST_FINAL_CHECKPOINTS_NEWEST_PER_TICK > 0 && LOST_FINAL_CHECKPOINTS_OLDEST_PER_TICK > 0,
    "a tick tries both ends"
);

/// Whether a failed recovery of a group whose workers ended `ended_seconds`
/// ago is given up: soon for a refusal, later for a failure that may pass. A
/// lead whose agent's lane is busy (409 `dispatch_lane_busy`) waits like a
/// failure that may pass; any other 4xx is a refusal.
fn lost_final_checkpoint_gives_up(
    status: StatusCode,
    code: Option<&str>,
    ended_seconds: i64,
) -> bool {
    let refused = status.is_client_error() && code != Some("dispatch_lane_busy");
    ended_seconds
        >= if refused {
            LOST_FINAL_CHECKPOINT_GIVE_UP_SECONDS
        } else {
            LOST_FINAL_CHECKPOINT_TRANSIENT_GIVE_UP_SECONDS
        }
}

/// The plan groups still owed their final lead, one row per group with its
/// last worker to end (`trigger_job_id`): every worker ended, the last within
/// `$1` seconds, and no lead of any kind was queued.
/// `recover_deferred_plan_checkpoints` owns the groups with an early lead. It
/// leaves out what ends a plan without a lead on purpose: a deleted space, a
/// Stop, a lead managed AI refused or the recovery gave up (`$2` is the
/// given-up notice's kind), a question pending or answered and not yet handed
/// back, a last worker a person's runtime stop expired (`$3` and `$4`; its
/// expiry runs no checkpoint), and a last worker that planned again (its end
/// never checkpoints its own group). Only jobs of the group's own space count
/// as its lead, its open work or its planned-again child: another space's job
/// never speaks for it. `$5` is the one conversation to look in, or null for
/// all. The recovery below acts on these groups and a goal's next turn waits
/// for them (`conversation_owes_final_lead`), so the two read one definition.
const GROUPS_OWED_A_FINAL_LEAD: &str = "
    select g.plan_group_id, g.trigger_job_id, g.conversation_id, g.completed_at
    from (
        select distinct on (w.plan_group_id) w.plan_group_id, w.id as trigger_job_id,
               w.project_id, w.conversation_id, w.completed_at, w.status, w.outcome,
               w.error_message, w.payload
        from agent_jobs w
        where w.agent_role = 'worker' and w.plan_group_id is not null
          and w.status in ('completed','failed','canceled','cancelled','expired')
          and w.completed_at > now() - ($1::bigint * interval '1 second')
          and w.payload #>> '{metadata,multiAgentPlan,groupId}' = w.plan_group_id::text
          and ($5::uuid is null or w.conversation_id = $5)
        order by w.plan_group_id, w.completed_at desc, w.id desc
    ) g
    join projects p on p.id = g.project_id and p.status <> 'deleted'
    join conversations c on c.id = g.conversation_id and c.project_id = g.project_id
    where not exists (
          select 1 from agent_jobs j
          where j.plan_group_id = g.plan_group_id and j.project_id = g.project_id
            and (j.status not in ('completed','failed','canceled','cancelled','expired')
                or j.agent_role in ('lead_continuation','synthesis'))
      )
      and not exists (
          select 1 from agent_user_input_requests q
          where q.project_id = g.project_id and q.group_id = g.plan_group_id
            and q.status in ('pending','answered')
      )
      and not exists (
          select 1 from conversation_messages m
          where m.project_id = g.project_id and m.conversation_id = g.conversation_id
            and m.created_by is null and m.metadata->>'source' = 'controller'
            and ((m.metadata->>'kind' = 'run_cancellation'
                  and m.metadata #> '{details,stopRequested}' = 'true'::jsonb
                  and m.metadata #> '{details,suppressedPlanGroupIds}'
                      @> jsonb_build_array(g.plan_group_id::text))
                or (m.metadata->>'kind' in ('managed_ai_hosted_runtime_required', $2)
                    and m.metadata #>> '{multiAgentPlan,groupId}' = g.plan_group_id::text))
      )
      and not (g.status = 'failed' and g.outcome = 'expired'
          and g.error_message = $3 and g.payload->>'requeuedReason' = any($4))
      and not exists (
          select 1 from agent_jobs child
          where child.parent_job_id = g.trigger_job_id and child.project_id = g.project_id
            and child.plan_group_id is distinct from g.plan_group_id
      )";

/// Whether a plan group of `conversation_id` is still owed its final lead
/// (`GROUPS_OWED_A_FINAL_LEAD`), from the moment its workers end, so within
/// the settlement's grace too. The settlement or the recovery below queues
/// that lead; until then the team's turn is not over, and the conversation's
/// goal does not start its next turn (`conversation_goals::ensure_idle`),
/// which would move the conversation on before the summary.
pub(crate) async fn conversation_owes_final_lead(
    client: &impl tokio_postgres::GenericClient,
    conversation_id: Uuid,
) -> Result<bool, tokio_postgres::Error> {
    let person_reasons: Vec<&str> = REQUEUE_REASONS_OF_A_PERSON.to_vec();
    let query = format!("select exists ({GROUPS_OWED_A_FINAL_LEAD}) as owed");
    let row = client
        .query_one(
            query.as_str(),
            &[
                &LOST_FINAL_CHECKPOINT_MAX_AGE_SECONDS,
                &crate::multi_agent_plan::LEAD_CHECKPOINT_FAILED_CODE,
                &REQUEUED_JOB_EXPIRED_MESSAGE,
                &person_reasons,
                &Some(conversation_id),
            ],
        )
        .await?;
    Ok(row.get("owed"))
}

/// The conversations with a group `recover_lost_final_plan_checkpoints` could
/// try now: owed its lead and past the grace. The sweep reads every
/// conversation, so the window test, which ticks it, first checks that no other
/// test's group is among them.
#[cfg(test)]
pub(crate) async fn conversations_owing_a_lost_final_lead(
    client: &impl tokio_postgres::GenericClient,
) -> Result<Vec<Uuid>, tokio_postgres::Error> {
    let person_reasons: Vec<&str> = REQUEUE_REASONS_OF_A_PERSON.to_vec();
    let query = format!(
        "select distinct g.conversation_id from ({GROUPS_OWED_A_FINAL_LEAD}) g
         where g.completed_at < now() - ($6::bigint * interval '1 second')"
    );
    let rows = client
        .query(
            query.as_str(),
            &[
                &LOST_FINAL_CHECKPOINT_MAX_AGE_SECONDS,
                &crate::multi_agent_plan::LEAD_CHECKPOINT_FAILED_CODE,
                &REQUEUED_JOB_EXPIRED_MESSAGE,
                &person_reasons,
                &None::<Uuid>,
                &LOST_FINAL_CHECKPOINT_GRACE_SECONDS,
            ],
        )
        .await?;
    Ok(rows.iter().map(|row| row.get(0)).collect())
}

/// The final lead is queued after the last worker's end commits, by its
/// settlement (or by the checkpoint a cancellation or a sweep starts), so a
/// restart or a dispatch error, which is only logged, loses it. Retry each
/// group still owed its lead (`GROUPS_OWED_A_FINAL_LEAD`) once its workers
/// all ended a while ago. The trigger is the group's last worker to end, as
/// the lost settlement's was, and the group lock rechecks every candidate:
/// this query grants no dispatch rights. When the conversation moved on after
/// the workers ended (a person wrote in it, or another turn started there), a
/// late lead would answer out of turn, so the person is told instead. What
/// belongs to a turn received before they ended does not count, even when it
/// happens after they end: a person's steer of that turn, a Reply to a
/// worker's question (it carries the workers' prompt), a send queued before
/// they ended, whose job, sent once they ended, keeps the time it was queued
/// (`trigger_received_at`, which only the send queue backdates), and the jobs
/// of a team such a turn planned, however deep the plans nest
/// (`parent_job_id`), with a steer of them or a Reply to their questions. The
/// lead waits while its agent has a job queued or running, for example that
/// turn or another team's lead. A goal's next turn waits for the lead
/// (`conversation_owes_final_lead`), so it never moves the conversation on
/// first. A recovery that keeps failing is given up the same way.
pub(crate) async fn recover_lost_final_plan_checkpoints(
    state: &AppState,
    tick: &mut TickConnection<'_>,
) -> AnyResult<()> {
    recover_lost_final_plan_checkpoints_within(
        state,
        tick,
        LOST_FINAL_CHECKPOINTS_NEWEST_PER_TICK,
        LOST_FINAL_CHECKPOINTS_OLDEST_PER_TICK,
    )
    .await
}

/// SQL that is true when the job `{job}` belongs to a turn received by the
/// time group `g`'s workers ended: the job was received by then, or a job it
/// descends from through team plans was (`parent_job_id`, followed however
/// deep the plans nest). A team belongs to the turn that planned it. It tests
/// the job's own receive time too, so a caller's filter on that time only
/// narrows the jobs it runs for.
fn belongs_to_a_turn_received_by_the_end(job: &str) -> String {
    format!(
        "exists (
             with recursive planner(id) as (
                 select {job}.id
                 union
                 select earlier.parent_job_id
                 from planner join agent_jobs earlier on earlier.id = planner.id
             )
             select 1 from planner join agent_jobs earlier on earlier.id = planner.id
             where coalesce(earlier.trigger_received_at, earlier.created_at) <= g.completed_at
         )"
    )
}

/// `recover_lost_final_plan_checkpoints` over the `newest` and the `oldest`
/// groups owed a lead, oldest first, so of two teams whose leads wait for one
/// agent the team that ended first is tried first.
pub(crate) async fn recover_lost_final_plan_checkpoints_within(
    state: &AppState,
    tick: &mut TickConnection<'_>,
    newest: i64,
    oldest: i64,
) -> AnyResult<()> {
    let person_reasons: Vec<&str> = REQUEUE_REASONS_OF_A_PERSON.to_vec();
    let message_belongs = belongs_to_a_turn_received_by_the_end("sent");
    let job_belongs = belongs_to_a_turn_received_by_the_end("turn");
    let query = format!(
        "with owed as (
             select * from ({GROUPS_OWED_A_FINAL_LEAD}) g
             where g.completed_at < now() - ($6::bigint * interval '1 second')
         ), tried as (
             (select * from owed order by completed_at desc, trigger_job_id desc limit $7)
             union
             (select * from owed order by completed_at, trigger_job_id limit $8)
         )
         select g.trigger_job_id,
                extract(epoch from now() - g.completed_at)::bigint as ended_seconds,
                exists (
                    select 1 from conversation_messages turn
                    where turn.conversation_id = g.conversation_id and turn.role = 'user'
                      and turn.created_by is not null and turn.created_at > g.completed_at
                      and not exists (
                          select 1 from agent_jobs sent
                          where sent.conversation_id = g.conversation_id
                            and sent.prompt_id = turn.prompt_id
                            and {message_belongs}
                      )
                ) or exists (
                    select 1 from agent_jobs turn
                    where turn.conversation_id = g.conversation_id
                      and coalesce(turn.trigger_received_at, turn.created_at) > g.completed_at
                      and turn.plan_group_id is distinct from g.plan_group_id
                      and not {job_belongs}
                ) as moved_on
         from tried g
         order by g.completed_at, g.trigger_job_id"
    );
    let rows = tick
        .client("lost final checkpoint recovery connection")
        .await?
        .query(
            query.as_str(),
            &[
                &LOST_FINAL_CHECKPOINT_MAX_AGE_SECONDS,
                &crate::multi_agent_plan::LEAD_CHECKPOINT_FAILED_CODE,
                &REQUEUED_JOB_EXPIRED_MESSAGE,
                &person_reasons,
                &None::<Uuid>,
                &LOST_FINAL_CHECKPOINT_GRACE_SECONDS,
                &newest,
                &oldest,
            ],
        )
        .await
        .context("load lost final plan checkpoints")?;
    if rows.is_empty() {
        return Ok(());
    }
    tick.release();
    for row in rows {
        let trigger_job_id: Uuid = row.get("trigger_job_id");
        let ended_seconds: i64 = row.get("ended_seconds");
        let give_up = if row.get::<_, bool>("moved_on") {
            true
        } else {
            match crate::multi_agent_plan::recover_lost_final_checkpoint(state, trigger_job_id)
                .await
            {
                Ok(true) => {
                    info!(%trigger_job_id, "recovered a lost final lead checkpoint");
                    false
                }
                Ok(false) => false,
                Err((status, Json(error))) => {
                    let code = error.code.as_deref();
                    if code == Some("dispatch_lane_busy") {
                        debug!(%trigger_job_id, "a lost final lead waits for its agent's lane");
                    } else {
                        warn!(
                            %trigger_job_id,
                            status = status.as_u16(),
                            error = %error.message,
                            "failed to recover a lost final lead checkpoint"
                        );
                    }
                    // Otherwise the group stays a candidate and the next tick retries it.
                    lost_final_checkpoint_gives_up(status, code, ended_seconds)
                }
            }
        };
        if give_up {
            match crate::multi_agent_plan::give_up_lost_final_checkpoint(state, trigger_job_id)
                .await
            {
                Ok(true) => info!(%trigger_job_id, "gave up a lost final lead checkpoint"),
                Ok(false) => {}
                Err((status, Json(error))) => warn!(
                    %trigger_job_id,
                    status = status.as_u16(),
                    error = %error.message,
                    "failed to give up a lost final lead checkpoint"
                ),
            }
        }
    }
    Ok(())
}

pub(super) async fn resume_expired_runtime_drains(tick: &mut TickConnection<'_>) -> AnyResult<()> {
    let resumed = tick
        .client("failed to acquire connection for expired runtime drain recovery")
        .await?
        .execute(
            "update runtimes
             set status = 'ready', drain_expires_at = null, updated_at = now()
             where status = 'draining'
               and drain_expires_at <= now()
               and last_seen_at > drain_expires_at
                   - ($1::bigint * interval '1 second')",
            &[&DRAIN_RECOVERY_HEARTBEAT_WINDOW_SECONDS],
        )
        .await
        .context("failed to recover expired runtime drain leases")?;
    if resumed > 0 {
        info!(resumed, "recovered expired desktop runtime drain leases");
    }
    Ok(())
}

/// Deletes non-fencing runtime_events older than the retention window in bounded
/// batches. `stopped` and `provider_release_acknowledged` together prove that a
/// terminal managed runtime released its exact provider generation; pruning
/// either side can invalidate a valid proof or make an older acknowledgement
/// appear newer than a now-missing stop event.
///
/// Runs on its own slow ticker (not the 10s idle sweep) and deliberately does
/// NOT `order by` — any row past the cutoff is equally deletable, so skipping
/// the sort lets each batch run as a cheap bounded scan without depending on a
/// dedicated `created_at` index. A large backlog drains over successive ticks;
/// a caught-up table deletes nothing. Note this reclaims space for reuse but
/// does not shrink the on-disk file — that needs a one-off VACUUM FULL.
pub(crate) async fn prune_expired_runtime_events(state: &AppState) -> AnyResult<()> {
    let connection = state
        .pool
        .get()
        .await
        .context("failed to acquire connection for runtime_events pruning")?;

    let mut total_deleted: u64 = 0;
    // Drain a bounded amount per invocation so a huge backlog clears over a few
    // ticks rather than one unbounded statement, but a single tick still makes
    // real progress.
    for _ in 0..RUNTIME_EVENT_CLEANUP_MAX_BATCHES_PER_RUN {
        let deleted = connection
            .execute(
                "delete from runtime_events
                 where ctid in (
                   select ctid
                   from runtime_events
                   where created_at < now() - ($1::bigint * interval '1 second')
                     and kind not in ('stopped', 'provider_release_acknowledged')
                   limit $2
                 )",
                &[
                    &RUNTIME_EVENT_RETENTION_SECONDS,
                    &RUNTIME_EVENT_CLEANUP_BATCH_SIZE,
                ],
            )
            .await
            .context("failed to prune expired runtime_events")?;
        total_deleted += deleted;
        if deleted < RUNTIME_EVENT_CLEANUP_BATCH_SIZE as u64 {
            break;
        }
    }

    if total_deleted > 0 {
        info!(deleted = total_deleted, "pruned expired runtime_events");
    }

    Ok(())
}

fn api_error_to_anyhow(context: &str, error: (StatusCode, Json<crate::ApiError>)) -> anyhow::Error {
    let (status, Json(body)) = error;
    anyhow::anyhow!("{context} ({status}): {}", body.message)
}

/// Refund the managed-AI reserve of a job that is ending here without a
/// completion: a requeued job that expired (`refund_reason`
/// "runtime_not_ready") or a queued job of a deleted space ("space_deleted").
/// A runtime stop requeues leased jobs too (`payload.requeuedAt` is stamped on
/// both), and a job a runtime held may already have spent a model turn. Such
/// a turn ends in a failure, and a failed turn costs nothing when it left the
/// person nothing (crate::system_turns::turn_left_nothing): no reply or note
/// and no step that worked. Its tokens never reached the ledger, so its
/// reserve is all it was charged. A turn Instafy started by itself follows
/// its own rule (crate::system_turns).
/// Idempotent through the ledger key; runs in a savepoint so a ledger failure
/// is logged and the caller's transaction still completes. Returns the org id
/// when this call wrote the refund, for a `credits.updated` once the caller
/// commits.
pub(crate) async fn refund_managed_ai_reserve_for_expired_job(
    transaction: &mut tokio_postgres::Transaction<'_>,
    project_id: &Uuid,
    job_id: &Uuid,
    run_id: Option<Uuid>,
    lease_attempts: i32,
    payload: &serde_json::Value,
    refund_reason: &str,
) -> AnyResult<Option<Uuid>> {
    // A turn Instafy started by itself that ends here never ended with a
    // reply, so it follows its own rule, even after a runtime held it: it
    // costs nothing unless it left the person something else, or did
    // something in the browser (crate::system_turns).
    if crate::system_turns::system_turn_of(payload).is_some() {
        return crate::system_turns::give_back_reserve_without_reply(
            transaction,
            project_id,
            job_id,
            run_id,
            None,
            None,
            payload,
        )
        .await
        .map_err(|error| api_error_to_anyhow("refund a turn Instafy started by itself", error));
    }
    let managed_ai_used = payload
        .pointer("/metadata/managedAiUsed")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);
    if !managed_ai_used {
        return Ok(None);
    }
    let Some(prompt_id) = payload
        .get("prompt_id")
        .and_then(serde_json::Value::as_str)
        .and_then(|value| Uuid::parse_str(value).ok())
    else {
        return Ok(None);
    };
    let savepoint = transaction
        .savepoint("managed_ai_refund")
        .await
        .context("failed to open managed AI refund savepoint")?;
    let mut refunded_org_id = None;
    let outcome: AnyResult<ManagedAiRefundOutcome> = async {
        // The lease path increments lease_attempts and a stop-requeue does not
        // reset it, so a non-zero count means a runtime held this job and may
        // have called the model before the stop: what it left decides.
        if !crate::system_turns::turn_left_nothing(
            &savepoint, project_id, job_id, run_id, None, true,
        )
        .await
        .map_err(|error| api_error_to_anyhow("read what an expired turn left", error))?
        {
            debug!(
                project_id = %project_id,
                job_id = %job_id,
                prompt_id = %prompt_id,
                lease_attempts,
                refund_reason,
                "expired job left the person something; keeping its managed AI reserve"
            );
            return Ok(ManagedAiRefundOutcome::NotRefundable);
        }
        let project = crate::projects::load_project_record(&savepoint, project_id)
            .await
            .map_err(|error| api_error_to_anyhow("load project for managed AI refund", error))?;
        let Some(org_id) = project.org_id else {
            return Ok(ManagedAiRefundOutcome::NotRefundable);
        };
        let outcome = crate::credits::refund_unused_managed_ai_prompt(
            &savepoint,
            project_id,
            &org_id,
            None,
            &prompt_id,
            job_id,
            refund_reason,
        )
        .await
        .map_err(|error| api_error_to_anyhow("refund managed AI prompt", error))?;
        let ManagedAiRefundOutcome::Applied(refund) = outcome else {
            return Ok(outcome);
        };
        refunded_org_id = Some(org_id);
        // The daily prompt counter is derived from prompts.metadata.managedAiUsed.
        crate::dispatch::persist_prompt_ai_access_metadata(&savepoint, &prompt_id, true, false)
            .await
            .map_err(|error| api_error_to_anyhow("release managed AI prompt slot", error))?;
        if let Some(run_id) = run_id {
            crate::dispatch::persist_run_ai_access_metadata(&savepoint, &[run_id], true, false)
                .await
                .map_err(|error| api_error_to_anyhow("release managed AI run slot", error))?;
            let mut refund_trace = json!(refund);
            if let Some(map) = refund_trace.as_object_mut() {
                map.insert(
                    "refundReason".to_string(),
                    serde_json::Value::String(refund_reason.to_string()),
                );
            }
            crate::dispatch::persist_run_managed_ai_credit_metadata(
                &savepoint,
                &[run_id],
                &json!({ "promptId": prompt_id, "refund": refund_trace }),
            )
            .await
            .map_err(|error| api_error_to_anyhow("persist managed AI refund trace", error))?;
        }
        Ok(ManagedAiRefundOutcome::Applied(refund))
    }
    .await;

    match outcome {
        Ok(ManagedAiRefundOutcome::Applied(refund)) => {
            savepoint
                .commit()
                .await
                .context("failed to commit managed AI refund savepoint")?;
            info!(
                project_id = %project_id,
                job_id = %job_id,
                prompt_id = %prompt_id,
                run_id = ?run_id,
                ledger_id = %refund.ledger_id,
                delta = refund.delta,
                refund_reason,
                "refunded managed AI prompt reserve for a job that never ran"
            );
            return Ok(refunded_org_id);
        }
        Ok(ManagedAiRefundOutcome::AlreadyRefunded(existing)) => {
            savepoint
                .commit()
                .await
                .context("failed to commit managed AI refund savepoint")?;
            debug!(
                project_id = %project_id,
                job_id = %job_id,
                prompt_id = %prompt_id,
                ledger_id = %existing.ledger_id,
                "managed AI prompt reserve was already refunded; nothing to apply"
            );
        }
        Ok(ManagedAiRefundOutcome::NotRefundable) => {
            savepoint
                .commit()
                .await
                .context("failed to commit managed AI refund savepoint")?;
        }
        Err(error) => {
            warn!(
                project_id = %project_id,
                prompt_id = %prompt_id,
                run_id = ?run_id,
                refund_reason,
                ?error,
                "managed AI refund failed for a job that never ran; leaving the reserve charged"
            );
            savepoint
                .rollback()
                .await
                .context("failed to roll back managed AI refund savepoint")?;
        }
    }
    Ok(None)
}

/// What settling a batch of expired jobs left to publish once its transaction
/// commits.
pub(super) struct SettledExpiredJobs {
    pub(super) job_input_state_updates: Vec<crate::send_intents::JobInputStateUpdate>,
    pub(super) refunded_org_ids: std::collections::BTreeSet<Uuid>,
    /// The jobs whose reserve came back, as (space, job): a failure of their
    /// message written before then says what the message cost once the
    /// transaction commits (crate::message_credits).
    pub(super) refunded_jobs: Vec<(Uuid, Uuid)>,
    pub(super) canceled_provider_requests: Vec<crate::provider_requests::ProviderRequestRecord>,
}

/// Finish jobs a sweep has just moved from `queued` to `failed` without a
/// runtime running them now: reject their unacknowledged inputs, fail their
/// runs (without this a run stays "in_progress" forever and Home lists it as
/// live work), cancel the open provider requests an earlier lease left, and
/// give back the managed-AI reserve of a turn that left the person nothing.
///
/// `rows` must carry `id, project_id, run_id, conversation_id, payload,
/// error_message, lease_attempts, grant_ids` from the failing
/// `update ... returning`, and
/// this must run in that update's transaction. Home lists no failure for the
/// jobs in `out_of_sight`. `kind` only labels errors.
pub(super) async fn settle_expired_queued_jobs(
    transaction: &mut tokio_postgres::Transaction<'_>,
    rows: &[tokio_postgres::Row],
    out_of_sight: &std::collections::BTreeSet<Uuid>,
    kind: &str,
) -> AnyResult<SettledExpiredJobs> {
    let mut job_input_state_updates = Vec::new();
    let mut refunded_org_ids = std::collections::BTreeSet::new();
    let mut refunded_jobs = Vec::new();
    for row in rows {
        let job_id: Uuid = row.get("id");
        let updates = crate::send_intents::reject_unacknowledged_inputs_for_job(
            transaction,
            &job_id,
            &format!("{kind} agent job expired before input acknowledgement"),
        )
        .await
        .map_err(|(status, Json(error))| {
            anyhow::anyhow!(
                "failed to reject inputs for expired {kind} job ({status}): {}",
                error.message
            )
        })?;
        job_input_state_updates.extend(updates);

        let run_id: Option<Uuid> = row.get("run_id");
        let project_id: Uuid = row.get("project_id");
        let payload = row
            .get::<_, tokio_postgres::types::Json<serde_json::Value>>("payload")
            .0;
        if let Some(run_id) = run_id {
            let conversation_id: Option<Uuid> = row.get("conversation_id");
            let error_message: Option<String> = row.get("error_message");
            transaction
                .execute(
                    "update runs
                     set status = 'failed',
                         progress_stage = null,
                         last_message = coalesce($2, last_message),
                         updated_at = now()
                     where id = $1
                       and status not in ('success', 'failed', 'canceled')",
                    &[&run_id, &error_message],
                )
                .await
                .with_context(|| format!("failed to fail run for expired {kind} job"))?;
            if out_of_sight.contains(&job_id) {
                crate::activity::record_run_ended_quietly(
                    &*transaction,
                    &project_id,
                    &run_id,
                    conversation_id,
                    &payload,
                )
                .await;
            } else {
                crate::activity::record_run_completed(
                    &*transaction,
                    &project_id,
                    &run_id,
                    conversation_id,
                    None,
                    &payload,
                    false,
                    None,
                )
                .await;
            }
        }

        // No runtime picked the job up again, so the turn ends in a failure.
        // A managed-AI prompt it carried costs nothing when the turn left the
        // person nothing (it never ran, or ran without anything to show):
        // give the credit and daily slot back.
        let lease_attempts: i32 = row.get("lease_attempts");
        if let Some(org_id) = refund_managed_ai_reserve_for_expired_job(
            transaction,
            &project_id,
            &job_id,
            run_id,
            lease_attempts,
            &payload,
            "runtime_not_ready",
        )
        .await?
        {
            refunded_org_ids.insert(org_id);
            refunded_jobs.push((project_id, job_id));
        }
    }
    let granted_job_ids: Vec<Uuid> = rows
        .iter()
        .filter(|row| row.get::<_, Option<Vec<Uuid>>>("grant_ids").is_some())
        .map(|row| row.get("id"))
        .collect();
    let canceled_provider_requests =
        crate::provider_requests::cancel_open_provider_requests_for_jobs(
            transaction,
            &granted_job_ids,
            false,
        )
        .await
        .map_err(|(status, Json(error))| {
            anyhow::anyhow!(
                "failed to cancel the provider requests of expired {kind} jobs ({status}): {}",
                error.message
            )
        })?;
    Ok(SettledExpiredJobs {
        job_input_state_updates,
        refunded_org_ids,
        refunded_jobs,
        canceled_provider_requests,
    })
}

/// Queued jobs a sweep failed with a message for the person who sent them,
/// settled in the failing transaction and left to publish once it commits.
pub(super) struct FailedQueuedJobs {
    settled: SettledExpiredJobs,
    conversation_messages: Vec<crate::conversations::ConversationMessageRow>,
    /// Project, job, run and conversation of each failed job.
    jobs: Vec<(Uuid, Uuid, Option<Uuid>, Option<Uuid>)>,
    /// The failed jobs whose failure runs no plan checkpoint. Empty unless
    /// the sweep says otherwise.
    skip_plan_checkpoint_for: std::collections::BTreeSet<Uuid>,
    /// The `kind` of the messages, which each run's failure also carries as
    /// its `failureCode`.
    kind: String,
    outcome: String,
    message: String,
}

/// Settle jobs a sweep has just moved from `queued` to `failed` with
/// `message` ([`settle_expired_queued_jobs`]; `settle_kind` labels its errors)
/// and write `message` into each job's conversation as a controller error
/// tagged `kind`, so whoever sent the work sees why it never started. The
/// message also names the reason a stop requeued the job, if one did
/// (`interruptionReason`). `rows` must also carry `session_id` and
/// `prompt_id`, and `engine` and `claude_code_login_id` wherever they may hold
/// a local-engine turn: its message also carries `aiAccessMode:
/// "claude-code"`, the Claude Code login its lease took, and `kind` as its
/// `claudeCodeFailure`, which its author's Studio words
/// (crate::claude_code_lane::stamp_failure). A turn nobody asked for writes
/// none where its chat was told before that its agent can't work
/// (`before_speaking::fails_out_of_sight`). Publish the result with
/// [`publish_failed_queued_jobs`] once the transaction commits.
pub(super) async fn settle_failed_queued_jobs_with_message(
    transaction: &mut tokio_postgres::Transaction<'_>,
    rows: &[tokio_postgres::Row],
    settle_kind: &str,
    kind: &str,
    outcome: &str,
    message: &str,
) -> AnyResult<FailedQueuedJobs> {
    // The turn of an agent nobody asked leaves neither where the chat already
    // knows that this agent can't work.
    let failed = |error| api_error_to_anyhow("failed to keep a failure out of its chat", error);
    let mut out_of_sight = std::collections::BTreeSet::new();
    for row in rows {
        let job_id: Uuid = row.get("id");
        let payload = row
            .get::<_, tokio_postgres::types::Json<serde_json::Value>>("payload")
            .0;
        if crate::agent::before_speaking::fails_out_of_sight(transaction, &job_id, &payload)
            .await
            .map_err(failed)?
        {
            out_of_sight.insert(job_id);
        }
    }
    let settled = settle_expired_queued_jobs(transaction, rows, &out_of_sight, settle_kind).await?;

    let mut conversation_messages = Vec::new();
    let mut jobs = Vec::new();
    for row in rows {
        let project_id: Uuid = row.get("project_id");
        let job_id: Uuid = row.get("id");
        let run_id: Option<Uuid> = row.get("run_id");
        let conversation_id: Option<Uuid> = row.get("conversation_id");
        jobs.push((project_id, job_id, run_id, conversation_id));
        let Some(conversation_id) = conversation_id else {
            continue;
        };
        let payload = row
            .get::<_, tokio_postgres::types::Json<serde_json::Value>>("payload")
            .0;
        if out_of_sight.contains(&job_id) {
            crate::agent::record_agent_stayed_out(
                transaction,
                &project_id,
                &job_id,
                run_id,
                &payload,
                crate::group_participation::AGENT_FAILED_REASON,
            )
            .await
            .map_err(failed)?;
            continue;
        }
        let mut metadata = json!({
            "source": "controller",
            "kind": kind,
            "outcome": "failed",
            "messageType": "error",
            "jobId": job_id,
            "runId": run_id,
            "errorMessage": message,
            "agent": payload.pointer("/metadata/agent").cloned(),
        });
        if kind == HELPER_MISSED_START {
            metadata["evidenceCheck"] = json!("reading");
        }
        if let Some(reason) = payload
            .get("requeuedReason")
            .and_then(serde_json::Value::as_str)
        {
            metadata["interruptionReason"] =
                json!(super::run_interruptions::interruption_reason_token(reason));
        }
        // A row without the column is not a local-engine turn's.
        let local_engine = row
            .try_get::<_, Option<String>>("engine")
            .ok()
            .flatten()
            .is_some();
        if let (true, Some(map)) = (local_engine, metadata.as_object_mut()) {
            let login = row
                .try_get::<_, Option<Uuid>>("claude_code_login_id")
                .ok()
                .flatten();
            if kind == DEPENDENCY_FAILED || kind == HELPER_MISSED_START {
                // This was a controller decision. The CLI never started and
                // there is no Claude Code login failure to diagnose.
                crate::claude_code_lane::stamp(map, login);
            } else {
                crate::claude_code_lane::stamp_failure(map, kind, login);
            }
        }
        let recorded = crate::conversations::record_controller_assistant_message(
            transaction,
            &project_id,
            &conversation_id,
            row.get("session_id"),
            row.get("prompt_id"),
            run_id,
            message,
            &metadata,
        )
        .await
        .map_err(|(status, Json(error))| {
            anyhow::anyhow!(
                "failed to record the {settle_kind} failure message ({status}): {}",
                error.message
            )
        })?;
        conversation_messages.push(recorded);
    }

    Ok(FailedQueuedJobs {
        settled,
        conversation_messages,
        jobs,
        skip_plan_checkpoint_for: std::collections::BTreeSet::new(),
        kind: kind.to_string(),
        outcome: outcome.to_string(),
        message: message.to_string(),
    })
}

const DEPENDENCY_FAILED: &str = "dependency_failed";
const DEPENDENCY_FAILED_MESSAGE: &str = "Skipped this step because an earlier step failed, stopped, or left a file conflict. Resolve the earlier step and send this agent a new message.";

/// Close the skipped steps promptly after an unsuccessful finish. The lease
/// already refuses them. Their prior turn has committed, so a failed cleanup
/// cannot undo that outcome, and the next idle sweep can finish the work.
pub(crate) async fn skip_failed_dependencies_in_chat(state: &AppState, conversation_id: Uuid) {
    let mut tick = TickConnection::new(&state.pool);
    if let Err(error) = skip_failed_dependencies(state, &mut tick, Some(conversation_id)).await {
        warn!(%conversation_id, ?error, "could not close skipped steps, the idle sweep will retry");
    }
}

/// An explicit follow-on waits for *all* earlier groups of its message,
/// so one pass also reaches the tail of a chain. A Stop of the whole chat
/// has canceled those jobs already and gets no extra messages. Concurrent
/// sweeps never write the same failure or refund a turn twice.
async fn skip_failed_dependencies(
    state: &AppState,
    tick: &mut TickConnection<'_>,
    conversation_id: Option<Uuid>,
) -> AnyResult<()> {
    let mut transaction = tick
        .client("failed to get a connection for skipped steps")
        .await?
        .transaction()
        .await?;
    let rows = transaction
        .query(
            concat!(
                "with blocked as (
                     select pending.id
                       from agent_jobs pending
                      where pending.status = 'queued'
                        and pending.after_job_ids is not null
                        and ($2::uuid is null or pending.conversation_id = $2)
                        and exists (
                            select 1 from agent_jobs earlier_turn
                             where earlier_turn.id = any(pending.after_job_ids)
                               and ", crate::message_turns::failed_prerequisite!("pending"), "
                        )
                      order by pending.id
                      limit 64 for update of pending skip locked
                 )
                 update agent_jobs jobs
                    set status = 'failed', outcome = 'failed', error_message = $1,
                        completed_at = now(), updated_at = now()
                   from blocked
                  where jobs.id = blocked.id
              returning jobs.id, jobs.project_id, jobs.run_id, jobs.conversation_id,
                        jobs.session_id, jobs.prompt_id, jobs.payload, jobs.error_message,
                        jobs.lease_attempts, jobs.grant_ids, jobs.engine, jobs.claude_code_login_id"
            ),
            &[&DEPENDENCY_FAILED_MESSAGE, &conversation_id],
        )
        .await
        .context("failed to skip steps missing an earlier result")?;
    if rows.is_empty() {
        transaction.rollback().await?;
        return Ok(());
    }
    let failed = settle_failed_queued_jobs_with_message(
        &mut transaction,
        &rows,
        "dependent step",
        DEPENDENCY_FAILED,
        "failed",
        DEPENDENCY_FAILED_MESSAGE,
    )
    .await?;
    transaction.commit().await?;
    tick.release();
    publish_failed_queued_jobs(state, failed).await;
    Ok(())
}

/// Publish what [`settle_failed_queued_jobs_with_message`] left once its
/// transaction has committed: input state, refunded credits, the conversation
/// messages, each run's failure, the lead checkpoint of a plan whose last
/// live worker failed, and a send-queue drain per conversation, since
/// whatever was queued behind a failed turn may go now. The checkpoint skips
/// the jobs in `skip_plan_checkpoint_for`.
pub(super) async fn publish_failed_queued_jobs(state: &AppState, failed: FailedQueuedJobs) {
    crate::send_intents::publish_job_input_state_updates(
        state,
        &failed.settled.job_input_state_updates,
    );
    publish_credits_updated_for_orgs(state, failed.settled.refunded_org_ids).await;
    crate::provider_requests::publish_canceled_provider_requests(
        state,
        &failed.settled.canceled_provider_requests,
    );
    for message_row in &failed.conversation_messages {
        crate::conversations::publish_conversation_message_event(&state.events, message_row);
    }
    // The failures above say what their message cost already; one written
    // before its reserve came back, as the turn of an agent named before this
    // one, says it now.
    for (project_id, job_id) in &failed.settled.refunded_jobs {
        crate::message_credits::refresh_and_publish(state, *project_id, *job_id).await;
    }

    let mut conversations = std::collections::BTreeSet::new();
    let mut job_ids = Vec::with_capacity(failed.jobs.len());
    for (project_id, job_id, run_id, conversation_id) in failed.jobs {
        if !failed.skip_plan_checkpoint_for.contains(&job_id) {
            job_ids.push(job_id);
        }
        if let Some(run_id) = run_id {
            publish_failed_run(
                state,
                project_id,
                run_id,
                job_id,
                conversation_id,
                &failed.outcome,
                &failed.message,
                &failed.kind,
            )
            .await;
        }
        if let Some(conversation_id) = conversation_id {
            conversations.insert(conversation_id);
        }
    }
    // A skipped step belongs to a person's message, never a plan.
    // Its predecessor owns the queue drain. In particular Studio's
    // exact Stop must leave separately queued messages alone.
    if failed.kind == DEPENDENCY_FAILED {
        return;
    }
    // A plan's worker failed here never reports a completion, so its plan
    // would wait forever for the lead's checkpoint. Run the one a canceled
    // worker gets: once the group has no live worker left, its lead is
    // dispatched, at most once per group however many sweeps fail its
    // workers. It runs before the drain, as a completed worker's does.
    if let Err((status, Json(error))) =
        crate::multi_agent_plan::checkpoint_plan_groups_for_jobs(state, &job_ids).await
    {
        warn!(
            status = status.as_u16(),
            error = %error.message,
            "failed to checkpoint plan groups after failing queued jobs"
        );
    }
    for conversation_id in conversations {
        crate::send_queue::spawn_send_queue_drain(state.clone(), conversation_id);
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn publish_failed_run(
    state: &AppState,
    project_id: Uuid,
    run_id: Uuid,
    job_id: Uuid,
    conversation_id: Option<Uuid>,
    outcome: &str,
    message: &str,
    failure_code: &str,
) {
    let snapshot = match state.pool.get().await {
        Ok(mut connection) => crate::runs::load_run_snapshot(&mut *connection, &run_id)
            .await
            .ok()
            .flatten(),
        Err(_) => None,
    };
    let (session_id, conversation_id, run_payload) = match snapshot.as_ref() {
        Some(snapshot) => (
            snapshot.session_id,
            snapshot.conversation_id.or(conversation_id),
            crate::runs::run_snapshot_to_json(snapshot),
        ),
        None => (None, conversation_id, serde_json::Value::Null),
    };
    crate::publish_controller_event_with_conversation(
        &state.events,
        "run.completed",
        Some(project_id),
        session_id,
        conversation_id,
        Some(run_id),
        Some(job_id),
        json!({
            "outcome": outcome,
            "finalStatus": "failed",
            "runStatus": "failed",
            "errorMessage": message,
            "failureCode": failure_code,
            "run": run_payload,
        }),
    );
}

/// Whether no runtime but a private one could lease the queued platform AI
/// job `row` (a candidate of [`load_platform_jobs_stranded_on_private_runtimes`]),
/// by the rules of `lease_next_agent_job`:
/// - a job that does not spread runs only on the runtime it is pinned to;
/// - a spread worker of a plan (it has a group) runs on the runtime it is
///   pinned to, its plan's parent runtime, or a live runtime leased for the
///   group. It has only private runners when a runtime it is pinned to is
///   private, its parent is private and so would its extra runtimes be
///   ([`super::spread_plan_parent_is_private`]), and every live group
///   runtime is private;
/// - any other spread job may go to any runtime.
///
/// A private runtime never leases a platform AI job.
fn platform_job_has_only_private_runners(state: &AppState, row: &tokio_postgres::Row) -> bool {
    let is_private = |provider: &str, capabilities: &serde_json::Value| {
        super::runtime_is_private_self_hosted(state, provider, capabilities)
    };
    let target_private = row
        .get::<_, Option<String>>("target_provider")
        .map(|provider| {
            is_private(
                &provider,
                &row.get::<_, Option<serde_json::Value>>("target_capabilities")
                    .unwrap_or(serde_json::Value::Null),
            )
        });
    if !row.get::<_, bool>("spreads") {
        return target_private == Some(true);
    }
    if !row.get::<_, bool>("in_plan_group") || target_private == Some(false) {
        return false;
    }
    let Some(parent_provider) = row.get::<_, Option<String>>("parent_provider") else {
        return false;
    };
    let parent_capabilities = row
        .get::<_, Option<serde_json::Value>>("parent_capabilities")
        .unwrap_or(serde_json::Value::Null);
    if !super::spread_plan_parent_is_private(state, &parent_provider, &parent_capabilities) {
        return false;
    }
    row.get::<_, serde_json::Value>("group_runtimes")
        .as_array()
        .into_iter()
        .flatten()
        .all(|runtime| {
            is_private(
                runtime
                    .get("provider")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or_default(),
                runtime
                    .get("capabilities")
                    .unwrap_or(&serde_json::Value::Null),
            )
        })
}

/// Fail platform AI jobs (an AI job whose target has no credential) that only
/// a private self-hosted runtime (a desktop or a self-hosted machine) could
/// lease: one pinned to such a runtime, or a spread worker of a plan whose
/// runtimes are all private ([`platform_job_has_only_private_runners`]). Such
/// a job can never start, since a private runtime never leases it
/// (`lease_next_agent_job`). Dispatch refuses to queue one, but jobs queued
/// before it did, or by any path that slips past it, would otherwise wait
/// forever. They fail with the dispatch refusal's reason, and a managed-AI
/// reserve they never used is given back.
///
/// A job queued less than [`STRANDED_PLATFORM_JOB_GRACE_SECONDS`] ago is left
/// to a later sweep, in case its dispatch is about to unpin it.
async fn fail_platform_jobs_stranded_on_private_runtimes(
    state: &AppState,
    tick: &mut TickConnection<'_>,
) -> AnyResult<usize> {
    let connection = tick
        .client("failed to acquire connection for stranded platform job expiry")
        .await?;
    let stranded = load_platform_jobs_stranded_on_private_runtimes(state, connection).await?;
    let Some(failed) = fail_stranded_platform_jobs(connection, &stranded).await? else {
        return Ok(0);
    };
    // Publishing reads runs and credits on connections of its own.
    tick.release();

    for (project_id, job_id, _, _) in &failed.jobs {
        info!(
            %job_id,
            %project_id,
            "failed a platform AI job that only private self-hosted runtimes could lease"
        );
    }
    let failed_count = failed.jobs.len();
    publish_failed_queued_jobs(state, failed).await;
    Ok(failed_count)
}

/// The queued platform AI jobs, older than
/// [`STRANDED_PLATFORM_JOB_GRACE_SECONDS`], that only a private self-hosted
/// runtime could lease, each with the runtime it is pinned to, if any.
///
/// Privacy is decided like the lease decides it
/// ([`super::runtime_is_private_self_hosted`], which also knows the provider
/// registry), so the candidates are classified here rather than in SQL. The
/// spread and browser rules are the lease's own SQL.
async fn load_platform_jobs_stranded_on_private_runtimes(
    state: &AppState,
    client: &tokio_postgres::Client,
) -> AnyResult<Vec<(Uuid, Option<Uuid>)>> {
    let candidates = client
        .query(
            concat!("with platform_jobs as (
                 select aj.id,
                        aj.project_id,
                        aj.target_runtime_id,
                        nullif(aj.payload #>> '{metadata,multiAgentPlan,groupId}', '')
                            as group_id,
                        nullif(aj.payload #>> '{metadata,multiAgentPlan,parentRuntimeId}', '')
                            as parent_runtime_id,
                        (
                            lower(replace(btrim(coalesce(
                                aj.payload #>> '{metadata,browserTransport}',
                                aj.payload #>> '{metadata,browser_transport}',
                                ''
                            )), '_', '-')) not in ('desktop-personal', 'shared')
                            and (
                                lower(replace(coalesce(
                                    aj.payload #>> '{metadata,runtimeRouting,strategy}',
                                    aj.payload #>> '{metadata,runtime_routing,strategy}',
                                    aj.payload #>> '{metadata,runtimeRouting,mode}',
                                    aj.payload #>> '{metadata,runtime_routing,mode}',
                                    ''
                                ), '-', '_')) in ('spread', 'parallel', 'scale_out')
                                or lower(coalesce(
                                    aj.payload #>> '{metadata,runtimeRouting,allowUntargetedAcrossPreferredRuntimes}',
                                    aj.payload #>> '{metadata,runtimeRouting,allowRuntimeSpread}',
                                    aj.payload #>> '{metadata,runtime_routing,allow_runtime_spread}',
                                    'false'
                                )) in ('true', '1', 'yes', 'on')
                            )
                        ) as spreads
                 from agent_jobs aj
                 where aj.status = 'queued'
                   and aj.credential_id is null
                   and lower(btrim(coalesce(aj.intent, ''))) <> 'terminal_command'
                   -- A local-engine turn has no credential but is not
                   -- Instafy AI: its own computer leases it.
                   and aj.engine is null
                   -- Nor is one whose own AI connection is gone
                   -- (`fail_jobs_that_can_no_longer_start`).
                   and not ", crate::sign_in_room::job_connection_is_gone!("aj"), "
                   and aj.created_at < now() - ($1::bigint * interval '1 second')
             )
             select pj.id,
                    pj.target_runtime_id,
                    pj.spreads,
                    pj.group_id is not null as in_plan_group,
                    target.provider as target_provider,
                    target.capabilities as target_capabilities,
                    parent.provider as parent_provider,
                    parent.capabilities as parent_capabilities,
                    coalesce((
                        select jsonb_agg(jsonb_build_object(
                            'provider', group_runtime.provider,
                            'capabilities', group_runtime.capabilities
                        ))
                        from runtimes group_runtime
                        join runtime_leases group_runtime_lease
                          on group_runtime_lease.id = group_runtime.active_lease_id
                        where pj.spreads
                          and group_runtime.project_id = pj.project_id
                          and group_runtime.status not in ('stopped', 'offline', 'removed')
                          and group_runtime_lease.released_at is null
                          and group_runtime_lease.metadata #>> '{groupId}' = pj.group_id
                    ), '[]'::jsonb) as group_runtimes
             from platform_jobs pj
             left join runtimes target
               on target.id = pj.target_runtime_id
              and target.project_id = pj.project_id
             left join runtimes parent
               on pj.spreads
              and pj.group_id is not null
              and parent.id::text = pj.parent_runtime_id
              and parent.project_id = pj.project_id
             where target.id is not null
                or (pj.spreads and parent.id is not null)"),
            &[&STRANDED_PLATFORM_JOB_GRACE_SECONDS],
        )
        .await
        .context("failed to load queued platform jobs that may have no runtime")?;
    Ok(candidates
        .iter()
        .filter(|row| platform_job_has_only_private_runners(state, row))
        .map(|row| (row.get("id"), row.get("target_runtime_id")))
        .collect())
}

/// Fail the `stranded` jobs ([`load_platform_jobs_stranded_on_private_runtimes`])
/// that are still queued for no credential and still pinned where they were
/// when classified. A job unpinned since, by dispatch or by its runtime's
/// stop, may now go to a hosted runtime and is left alone. Returns `None` when
/// no job failed, and otherwise what to publish once `client` is released.
async fn fail_stranded_platform_jobs(
    client: &mut tokio_postgres::Client,
    stranded: &[(Uuid, Option<Uuid>)],
) -> AnyResult<Option<FailedQueuedJobs>> {
    if stranded.is_empty() {
        return Ok(None);
    }
    let (job_ids, target_runtime_ids): (Vec<Uuid>, Vec<Option<Uuid>>) =
        stranded.iter().copied().unzip();

    let message = crate::dispatch::MANAGED_AI_SELF_HOSTED_RUNTIME_MESSAGE;
    let mut transaction = client
        .transaction()
        .await
        .context("failed to start failing stranded platform jobs")?;
    let rows = transaction
        .query(
            "update agent_jobs aj
             set status = 'failed',
                 outcome = 'failed',
                 error_message = $3,
                 completed_at = now(),
                 active_input_ready_runtime_id = null,
                 active_input_ready_expires_at = null,
                 active_input_ready_turn_id = null,
                 updated_at = now()
             from unnest($1::uuid[], $2::uuid[]) as stranded(id, target_runtime_id)
             where aj.id = stranded.id
               and aj.target_runtime_id is not distinct from stranded.target_runtime_id
               and aj.status = 'queued'
               and aj.credential_id is null
               and lower(btrim(coalesce(aj.intent, ''))) <> 'terminal_command'
               and aj.engine is null
             returning aj.id, aj.project_id, aj.run_id, aj.conversation_id, aj.session_id,
                       aj.prompt_id, aj.payload, aj.error_message, aj.lease_attempts,
                       aj.grant_ids",
            &[&job_ids, &target_runtime_ids, &message],
        )
        .await
        .context("failed to fail platform jobs stranded on private runtimes")?;
    if rows.is_empty() {
        transaction
            .rollback()
            .await
            .context("failed to close an empty stranded platform job failure")?;
        return Ok(None);
    }

    let failed = settle_failed_queued_jobs_with_message(
        &mut transaction,
        &rows,
        "private runtime platform",
        crate::dispatch::MANAGED_AI_HOSTED_RUNTIME_REQUIRED_CODE,
        "failed",
        message,
    )
    .await?;
    transaction
        .commit()
        .await
        .context("failed to commit failing stranded platform jobs")?;
    Ok(Some(failed))
}

const START_BY_PASSED_CODE: &str = "start_by_passed";
/// What a turn that runs only once says when no machine started it within its
/// minute. The CLI and the conversation history show it as stored, and so does
/// the Studio for a turn that holds device grants, while it reads plainly
/// (`inlineGenericFailureText`). The Studio words a local-engine turn's failure
/// by its code instead (`claudeCodeTurnPresentation.ts`).
const START_BY_PASSED_MESSAGE: &str = "This turn didn't run: it had to start by a set time, and no machine started it in time. Send it again if you still want it.";
const RUN_ONCE_INTERRUPTED_CODE: &str = "run_once_interrupted";
/// What a turn that runs only once says when a lease of it ended: its machine
/// stopped, or stopped renewing it. Shown as [`START_BY_PASSED_MESSAGE`] is.
const RUN_ONCE_INTERRUPTED_MESSAGE: &str = "This turn stopped and won't run again: it may run only once, and its machine stopped while it ran. Send it again if you still want it.";

/// The `kind` of the message, and the `failureCode` of the run, of a job whose
/// person's own AI connection was removed before a machine took it.
pub(crate) const AI_CONNECTION_REMOVED_CODE: &str = "ai_connection_removed";
/// What such a job says. Shown as [`START_BY_PASSED_MESSAGE`] is.
pub(crate) const AI_CONNECTION_REMOVED_MESSAGE: &str = "The AI connection this turn was sent with was removed, so the turn stopped. Connect an AI again, or choose another one for the agent, then send your message again.";

const PLACEMENT_LOST_MESSAGE: &str =
    "The requested runtime disconnected. Check available runtimes and retry this task.";
const HELPER_MISSED_START: &str = "evidence_helper_unavailable";
const HELPER_MISSED_START_MESSAGE: &str =
    "The helper couldn't start in time. The primary agent can still answer.";

macro_rules! missed_helper_start {
    () => {
        concat!(
            "exists (select 1 from runs work where work.id = agent_jobs.run_id and ",
            crate::message_turns::late_evidence_helper!("agent_jobs", "work"),
            ")"
        )
    };
}

/// Fails the queued jobs that the lease will never hand out:
/// - a platform job whose space has since disabled managed AI, including a
///   lapsed lease its runtime can no longer renew. Settle the run and refund
///   any unused reserve as for the other undeliverable jobs;
/// - those sent on their person's own AI connection that is gone since
///   (`sign_in_room::job_connection_is_gone!`), as `ai_connection_removed`;
/// - those that run only once, holding device grants or running on their
///   person's own engine (`device_grants::run_once_job_cannot_start`): one a
///   lease of which ended, as `run_once_interrupted`, and a granted one past
///   its minute to start, as `start_by_passed`. Ordinary local-engine turns
///   wait for their person's computer (crate::claude_code_lane).
/// - an optional evidence helper still waiting for its first lease after
///   a minute. The lead can answer from its own findings.
///
/// Their open provider requests are canceled with them. A tick with nothing to
/// fail runs one update, on the tick's connection.
async fn fail_jobs_that_can_no_longer_start(
    state: &AppState,
    tick: &mut TickConnection<'_>,
) -> AnyResult<()> {
    let mut transaction = tick
        .client("failed to acquire connection for jobs that can no longer start")
        .await?
        .transaction()
        .await
        .context("failed to start failing jobs that can no longer start")?;
    let rows = transaction
        .query(
            concat!(
                "update agent_jobs
             set status = 'failed',
                 outcome = 'failed',
                 error_message = case when ",
                missed_helper_start!(),
                " then $6 when ",
                crate::sign_in_room::job_connection_is_gone!("agent_jobs"),
                " then $4 when ",
                crate::agent::policy_blocks_job!("agent_jobs"),
                " then $7
                                      when payload ? 'required_runtime_id' then $5
                                      when lease_attempts > 0 then $1 else $2 end,
                 completed_at = now(),
                 lease_expires_at = null,
                 active_input_ready_runtime_id = null,
                 active_input_ready_expires_at = null,
                 active_input_ready_turn_id = null,
                 updated_at = now()
             where ((status = 'queued' or (status = 'leased' and
                       (lease_expires_at is null or lease_expires_at <= statement_timestamp())))
                     and ",
                crate::agent::policy_blocks_job!("agent_jobs"),
                ") or (status = 'queued' and (",
                crate::device_grants::run_once_job_cannot_start!("$3"),
                " or ",
                missed_helper_start!(),
                " or ",
                crate::sign_in_room::job_connection_is_gone!("agent_jobs"),
                " or (payload ? 'required_runtime_id' and (
                    target_runtime_id::text is distinct from payload ->> 'required_runtime_id'
                    or not exists (
                        select 1 from runtimes r
                         where r.id = agent_jobs.target_runtime_id
                           and r.project_id = agent_jobs.project_id
                           and r.status in ('ready', 'running')
                           and r.last_seen_at >= now() - interval '90 seconds'
                    )
                ))))
             returning id, project_id, run_id, conversation_id, session_id, prompt_id,
                       payload, error_message, lease_attempts, grant_ids, engine,
                       claude_code_login_id"
            ),
            &[
                &RUN_ONCE_INTERRUPTED_MESSAGE,
                &START_BY_PASSED_MESSAGE,
                &crate::device_grants::GRANTED_TURN_START_WITHIN_SECONDS,
                &AI_CONNECTION_REMOVED_MESSAGE,
                &PLACEMENT_LOST_MESSAGE,
                &HELPER_MISSED_START_MESSAGE,
                &crate::project_ai_policy::DISABLED_MESSAGE,
            ],
        )
        .await
        .context("failed to fail jobs that can no longer start")?;
    if rows.is_empty() {
        transaction
            .rollback()
            .await
            .context("failed to close an empty failing of jobs that can no longer start")?;
        return Ok(());
    }
    let (connection_removed, rows): (Vec<_>, Vec<_>) = rows.into_iter().partition(|row| {
        row.get::<_, Option<&str>>("error_message") == Some(AI_CONNECTION_REMOVED_MESSAGE)
    });
    let (managed_disabled, rows): (Vec<_>, Vec<_>) = rows.into_iter().partition(|row| {
        row.get::<_, Option<&str>>("error_message")
            == Some(crate::project_ai_policy::DISABLED_MESSAGE)
    });
    let (placement_lost, rows): (Vec<_>, Vec<_>) = rows.into_iter().partition(|row| {
        row.get::<_, Option<&str>>("error_message") == Some(PLACEMENT_LOST_MESSAGE)
    });
    let (missed, rows): (Vec<_>, Vec<_>) = rows.into_iter().partition(|row| {
        row.get::<_, Option<&str>>("error_message") == Some(HELPER_MISSED_START_MESSAGE)
    });
    let (interrupted, late): (Vec<_>, Vec<_>) = rows
        .into_iter()
        .partition(|row| row.get::<_, i32>("lease_attempts") > 0);
    let mut failed = Vec::new();
    for (rows, code, message) in [
        (missed, HELPER_MISSED_START, HELPER_MISSED_START_MESSAGE),
        (
            managed_disabled,
            crate::project_ai_policy::DISABLED_CODE,
            crate::project_ai_policy::DISABLED_MESSAGE,
        ),
        (
            connection_removed,
            AI_CONNECTION_REMOVED_CODE,
            AI_CONNECTION_REMOVED_MESSAGE,
        ),
        (
            placement_lost,
            "agent_placement_lost",
            PLACEMENT_LOST_MESSAGE,
        ),
        (
            interrupted,
            RUN_ONCE_INTERRUPTED_CODE,
            RUN_ONCE_INTERRUPTED_MESSAGE,
        ),
        (late, START_BY_PASSED_CODE, START_BY_PASSED_MESSAGE),
    ] {
        if !rows.is_empty() {
            failed.push(
                settle_failed_queued_jobs_with_message(
                    &mut transaction,
                    &rows,
                    "undeliverable",
                    code,
                    "failed",
                    message,
                )
                .await?,
            );
        }
    }
    transaction
        .commit()
        .await
        .context("failed to commit failing jobs that can no longer start")?;
    // Publishing reads runs and credits on connections of its own.
    tick.release();
    for failed in failed {
        publish_failed_queued_jobs(state, failed).await;
    }
    Ok(())
}

/// Fails every leased local-engine turn (crate::claude_code_lane) whose lease
/// has expired, whatever its space's activity, as `run_once_interrupted`: its
/// computer stopped renewing it (it slept, or its Instafy stopped), the
/// heartbeat refuses to renew it now, and nothing runs it again. The idle
/// release requeues an expired lease only in a space this process holds as
/// idle, and the run-once sweep fails such a requeued turn the same way. Its
/// failure message carries what its author's Studio words it by. A tick with
/// nothing to fail runs one statement, on the tick's connection.
async fn fail_claude_code_turns_whose_lease_expired(
    state: &AppState,
    tick: &mut TickConnection<'_>,
) -> AnyResult<()> {
    let mut transaction = tick
        .client("failed to acquire connection for expired local-engine turns")
        .await?
        .transaction()
        .await
        .context("failed to start failing expired local-engine turns")?;
    // Locks the jobs in id order, as the idle release and a space delete lock
    // theirs, so it cannot deadlock with either.
    let rows = transaction
        .query(
            "with expired as (
                 select id from agent_jobs
                  where status = 'leased'
                    and engine is not null
                    and (lease_expires_at is null or lease_expires_at <= statement_timestamp())
                  order by id
                  for update
             )
             update agent_jobs jobs
             set status = 'failed',
                 outcome = 'failed',
                 error_message = $1,
                 completed_at = now(),
                 lease_expires_at = null,
                 active_input_ready_runtime_id = null,
                 active_input_ready_expires_at = null,
                 active_input_ready_turn_id = null,
                 updated_at = now()
             from expired
             where jobs.id = expired.id
             returning jobs.id, jobs.project_id, jobs.run_id, jobs.conversation_id,
                       jobs.session_id, jobs.prompt_id, jobs.payload, jobs.error_message,
                       jobs.lease_attempts, jobs.grant_ids, jobs.engine,
                       jobs.claude_code_login_id",
            &[&RUN_ONCE_INTERRUPTED_MESSAGE],
        )
        .await
        .context("failed to fail expired local-engine turns")?;
    if rows.is_empty() {
        transaction
            .rollback()
            .await
            .context("failed to close an empty failing of expired local-engine turns")?;
        return Ok(());
    }
    let failed = settle_failed_queued_jobs_with_message(
        &mut transaction,
        &rows,
        "interrupted local-engine",
        RUN_ONCE_INTERRUPTED_CODE,
        "failed",
        RUN_ONCE_INTERRUPTED_MESSAGE,
    )
    .await?;
    transaction
        .commit()
        .await
        .context("failed to commit failing expired local-engine turns")?;
    // Publishing reads runs and credits on connections of its own.
    tick.release();
    for (project_id, job_id, _, _) in &failed.jobs {
        info!(
            %job_id,
            %project_id,
            "failed a local-engine turn whose lease expired; it runs only once"
        );
    }
    publish_failed_queued_jobs(state, failed).await;
    Ok(())
}

/// How long [`repair_stopped_claude_code_turns`] leaves a turn to the write
/// its stop started (`stop::finish_failed_claude_code_turn`): longer than
/// that write's tries can take, three waits of up to 10 s for a pool
/// connection and the backoff between them.
const STOPPED_CLAUDE_CODE_TURN_REPAIR_GRACE_SECONDS: i64 = 60;
/// A turn a stop failed longer ago than this is no longer repaired.
const STOPPED_CLAUDE_CODE_TURN_REPAIR_MAX_AGE_SECONDS: i64 = 24 * 60 * 60;
/// The most turns one tick repairs, the oldest first.
const STOPPED_CLAUDE_CODE_TURN_REPAIRS_PER_TICK: i64 = 32;

/// Writes the end of each local-engine turn (crate::claude_code_lane) a
/// runtime stop failed whose own write never committed. A stop fails only the
/// turn's job, and once it commits a task of its own writes the run's
/// failure, its Home row and its failure message
/// (`stop::record_failed_claude_code_turn`). If the controller exits before
/// that write commits, or the database refuses every try, nothing else would
/// end the run: Home would list it as live work for good, its turn row would
/// keep running, and Stop refuses its job, which is no longer queued or
/// leased. A turn past the grace whose run is still unfinished is written
/// here, one try per tick, and published once its write commits; a write
/// that finds the turn's message already there records nothing twice.
///
/// Off while local-engine turns are on for nobody: then no such turn starts,
/// and a deployment that never had one runs no query for it. The query reads
/// `agent_jobs_stopped_claude_code_turn_recovery_idx`, which holds only failed
/// engine jobs. A tick with nothing to repair runs one query, on the tick's
/// connection.
async fn repair_stopped_claude_code_turns(
    state: &AppState,
    tick: &mut TickConnection<'_>,
) -> AnyResult<()> {
    if !state.config.claude_code_lane.0.on() {
        return Ok(());
    }
    let rows = tick
        .client("failed to acquire connection for stopped local-engine turns")
        .await?
        .query(
            "select j.id, j.project_id, j.run_id, j.conversation_id, j.session_id,
                    j.prompt_id, j.payload, j.claude_code_login_id
               from agent_jobs j
               join runs r on r.id = j.run_id
              where j.engine is not null
                and j.status = 'failed'
                and j.error_message = $1
                and j.completed_at < now() - ($2::bigint * interval '1 second')
                and j.completed_at > now() - ($3::bigint * interval '1 second')
                and r.status in ('queued', 'in_progress', 'awaiting_approval')
              order by j.completed_at, j.id
              limit $4",
            &[
                &crate::claude_code_lane::MACHINE_STOPPED_MESSAGE,
                &STOPPED_CLAUDE_CODE_TURN_REPAIR_GRACE_SECONDS,
                &STOPPED_CLAUDE_CODE_TURN_REPAIR_MAX_AGE_SECONDS,
                &STOPPED_CLAUDE_CODE_TURN_REPAIRS_PER_TICK,
            ],
        )
        .await
        .context("failed to load stopped local-engine turns")?;
    if rows.is_empty() {
        return Ok(());
    }
    // Each write, and the publish after it, takes connections of its own.
    tick.release();
    for row in &rows {
        let turn = super::stop::FailedClaudeCodeTurn::from_job_row(row);
        match super::stop::write_and_publish_failed_claude_code_turn(state, &turn).await {
            Ok(true) => info!(
                job_id = %turn.job_id,
                project_id = %turn.project_id,
                "wrote the end of a local-engine turn a runtime stop failed, which its stop never wrote"
            ),
            Ok(false) => {}
            // The turn stays a candidate, and the next tick tries it again.
            Err((status, Json(error))) => warn!(
                job_id = %turn.job_id,
                status = status.as_u16(),
                error = %error.message,
                "failed to write the end of a local-engine turn a runtime stop failed"
            ),
        }
    }
    Ok(())
}

/// How long [`repair_stopped_browser_turns`] leaves a turn to the write its
/// stop started (`stop::finish_failed_browser_turn`): longer than that
/// write's tries can take, as for a local-engine turn.
const STOPPED_BROWSER_TURN_REPAIR_GRACE_SECONDS: i64 = 60;
/// A turn a stop failed longer ago than this is no longer repaired.
const STOPPED_BROWSER_TURN_REPAIR_MAX_AGE_SECONDS: i64 = 24 * 60 * 60;
/// The most turns one tick repairs, the oldest first.
const STOPPED_BROWSER_TURN_REPAIRS_PER_TICK: i64 = 32;

/// The Personal and Shared Browser turns a runtime stop failed whose run is
/// still unfinished: failed with one of `$1`, the stops' sentences, between
/// `$3` and `$2` seconds ago, the oldest first, `$4` at most. The query
/// repeats the predicate of `agent_jobs_stopped_browser_turn_recovery_idx`
/// word for word (`stop::stopped_browser_turn_predicate`), so it reads only
/// that index's failed browser jobs, and `agent_jobs` is its only table with
/// a `payload` column.
fn stopped_browser_turns_to_repair_sql() -> String {
    format!(
        "select id, project_id, run_id, conversation_id, session_id, prompt_id, payload,
                error_message
           from agent_jobs
          where {}
            and error_message = any($1)
            and completed_at < now() - ($2::bigint * interval '1 second')
            and completed_at > now() - ($3::bigint * interval '1 second')
            and exists (
                select 1 from runs
                 where runs.id = agent_jobs.run_id
                   and runs.status in ('queued', 'in_progress', 'awaiting_approval')
            )
          order by completed_at, id
          limit $4",
        super::stop::stopped_browser_turn_predicate()
    )
}

/// Writes the end of each Personal or Shared Browser turn a runtime stop
/// failed whose own write never committed. A stop fails only the turn's job,
/// and once it commits a task of its own ends the run and gives back a
/// reserve the turn left nothing for (`stop::record_failed_browser_turn`). If
/// the controller exits before that write commits, or the database refuses
/// every try, nothing else would end the run: Home would list it as live work
/// for good, the run would hold its space as watched, and no one would hear
/// it failed. A turn past the grace whose run is still unfinished is written
/// here, one try per tick, and published once its write commits; a write
/// that finds the run already ended writes nothing twice. Always on: browser
/// turns have no switch. A tick with nothing to repair runs one query, on the
/// tick's connection, through `agent_jobs_stopped_browser_turn_recovery_idx`.
async fn repair_stopped_browser_turns(
    state: &AppState,
    tick: &mut TickConnection<'_>,
) -> AnyResult<()> {
    let sentences = vec![
        super::stop::PERSONAL_BROWSER_DISCONNECTED_ERROR,
        super::stop::SHARED_BROWSER_DISCONNECTED_ERROR,
    ];
    let rows = tick
        .client("failed to acquire connection for stopped browser turns")
        .await?
        .query(
            stopped_browser_turns_to_repair_sql().as_str(),
            &[
                &sentences,
                &STOPPED_BROWSER_TURN_REPAIR_GRACE_SECONDS,
                &STOPPED_BROWSER_TURN_REPAIR_MAX_AGE_SECONDS,
                &STOPPED_BROWSER_TURN_REPAIRS_PER_TICK,
            ],
        )
        .await
        .context("failed to load stopped browser turns")?;
    if rows.is_empty() {
        return Ok(());
    }
    // Each write, and the publish after it, takes connections of its own.
    tick.release();
    for turn in rows
        .iter()
        .filter_map(super::stop::FailedBrowserTurn::of_stopped_job_row)
    {
        match super::stop::write_and_publish_failed_browser_turn(state, &turn).await {
            Ok(true) => info!(
                job_id = %turn.job_id,
                project_id = %turn.project_id,
                session_id = ?turn.session_id,
                "ended the run of a browser turn a runtime stop failed, which its stop never ended"
            ),
            Ok(false) => {}
            // The turn stays a candidate, and the next tick tries it again.
            Err((status, Json(error))) => warn!(
                job_id = %turn.job_id,
                status = status.as_u16(),
                error = %error.message,
                "failed to end the run of a browser turn a runtime stop failed"
            ),
        }
    }
    Ok(())
}

/// Jobs requeued by a runtime stop expire if nothing resumes them promptly.
/// Without this, a job killed by credit exhaustion re-runs from scratch
/// whenever a runtime next appears — even days later — duplicating side
/// effects and burning fresh credits unprompted.
///
/// An expired job fails like the work a limit wait gives up on
/// ([`settle_failed_queued_jobs_with_message`]): its run fails with
/// `run.completed` (`failureCode` [`INTERRUPTED_RUN_EXPIRED_CODE`]) and its
/// conversation gets the reason as a controller error.
///
/// When a person's Stop, Remove or slot takeover requeued it
/// ([`REQUEUE_REASONS_OF_A_PERSON`]), its failure sends nothing that could
/// start the machine they stopped: it runs no plan checkpoint, and the
/// messages queued in its conversation by the time of the Stop fail in the
/// same transaction ([`HELD_BEHIND_A_STOPPED_TURN_MESSAGE`]). Neither the
/// drain nor the send-queue recovery sweep
/// (`send_queue::spawn_send_queue_recovery_sweep`) sends a failed entry; its
/// owner can send it now or remove it. A message queued after the Stop asks
/// again and goes out as usual.
///
/// A later turn that never started and still waited for an expired one
/// (`agent_jobs.after_job_ids`, [`crate::message_turns`]), of the same
/// message or a later message's turn of the same busy agent (D61), and was
/// queued before that one was interrupted, is given up with it, in the same
/// transaction and with the same words. A stop
/// leaves such a turn without a stamp of its own, so nothing else would end
/// it: it would start by itself whenever a runtime next appeared, after its
/// sender was told to send the message again. It takes the stamp of the turn
/// it waited for, so it ends for the same reason, and what holds after a
/// person's stop holds for it too. A Claude Code turn is left queued: it waits
/// for its person's computer by the lane's own rules.
pub(crate) async fn expire_stale_requeued_jobs(
    state: &AppState,
    tick: &mut TickConnection<'_>,
) -> AnyResult<()> {
    let mut transaction = tick
        .client("failed to acquire connection for requeued job expiry")
        .await?
        .transaction()
        .await
        .context("failed to start requeued job expiry transaction")?;

    // Work a space's limit wait covers (unpinned, or pinned to a hosted
    // runtime of the space) is the limit-wait sweep's to settle
    // (runtime/limit_waits.rs): it retries the launch and gives up after its
    // own, longer window with the reason that applies. That includes work an
    // idle-slot reclaim requeued, which would otherwise fail here after 15
    // minutes as "interrupted". Work in the same space pinned to a desktop or
    // another machine is never retried or given up on by the wait, so it
    // still expires here. The table ships in a migration that may land after
    // this controller.
    let limit_waits_migrated: bool = transaction
        .query_one(
            "select to_regclass('public.hosted_runtime_limit_waits') is not null as migrated",
            &[],
        )
        .await
        .context("failed to look up the runtime limit wait table")?
        .get("migrated");
    let skip_work_waiting_on_the_limit = if limit_waits_migrated {
        format!(
            "and not {}",
            super::limit_waits::limit_wait_covers_job("agent_jobs")
        )
    } else {
        String::new()
    };

    // Only expire jobs with no live runtime to run them: a stamped job merely
    // waiting behind a busy, healthy runtime will be leased normally.
    let mut rows = transaction
        .query(
            &format!(
                "update agent_jobs
                 set status = 'failed',
                     outcome = 'expired',
                     error_message = $2,
                     completed_at = now(),
                     active_input_ready_runtime_id = null,
                     active_input_ready_expires_at = null,
                     active_input_ready_turn_id = null,
                     updated_at = now()
                 where status = 'queued'
                   and payload ? 'requeuedAt'
                   and (payload ->> 'requeuedAt')::timestamptz
                       < now() - interval '1 second' * $1
                   and not exists (
                     select 1 from runtimes r
                     where r.project_id = agent_jobs.project_id
                       and r.status not in ('stopped', 'offline', 'removed')
                   )
                   {skip_work_waiting_on_the_limit}
                 returning id, project_id, run_id, conversation_id, session_id, prompt_id,
                           payload, error_message, lease_attempts, grant_ids,
                           (payload ->> 'requeuedAt')::timestamptz as requeued_at"
            ),
            &[
                &(REQUEUED_JOB_EXPIRY_SECONDS as f64),
                &REQUEUED_JOB_EXPIRED_MESSAGE,
            ],
        )
        .await
        .context("failed to expire stale requeued jobs")?;
    if rows.is_empty() {
        transaction
            .rollback()
            .await
            .context("failed to close an empty requeued job expiry")?;
        return Ok(());
    }

    // The later turns that never started and still waited for one given up
    // above, and then for one given up with it, until none is left: a later
    // turn of the same message waits for every earlier turn of its message,
    // and a busy agent's turn of a later message for every turn its agent
    // had (D61), but a later turn of that later message waits only for that
    // message's own earlier turns (crate::message_turns). Only a turn queued
    // before the one it waited for was interrupted goes: one sent after the
    // stop asked again, as a message queued after a stop does, and starts
    // once its wait is over. Each takes the stamp of the turn it waited for,
    // the latest if several were given up, so everything below treats it as
    // that turn. A Claude Code turn is the lane's to end, not this sweep's,
    // so nothing waits through it here.
    let mut given_up: Vec<Uuid> = rows.iter().map(|row| row.get("id")).collect();
    while !given_up.is_empty() {
        let waited = transaction
            .query(
                "update agent_jobs
                 set status = 'failed',
                     outcome = 'expired',
                     error_message = $2,
                     completed_at = now(),
                     active_input_ready_runtime_id = null,
                     active_input_ready_expires_at = null,
                     active_input_ready_turn_id = null,
                     payload = payload || coalesce(
                         (
                             select jsonb_strip_nulls(jsonb_build_object(
                                        'requeuedAt', earlier.payload -> 'requeuedAt',
                                        'requeuedReason', earlier.payload -> 'requeuedReason'
                                    ))
                             from agent_jobs earlier
                             where earlier.id = any(agent_jobs.after_job_ids)
                               and earlier.id = any($1::uuid[])
                               and agent_jobs.created_at
                                   <= (earlier.payload ->> 'requeuedAt')::timestamptz
                             order by (earlier.payload ->> 'requeuedAt')::timestamptz desc,
                                      earlier.id
                             limit 1
                         ),
                         '{}'::jsonb
                     ),
                     updated_at = now()
                 where status = 'queued'
                   and lease_attempts = 0
                   and engine is null
                   and exists (
                       select 1 from agent_jobs earlier
                        where earlier.id = any(agent_jobs.after_job_ids)
                          and earlier.id = any($1::uuid[])
                          and agent_jobs.created_at
                              <= (earlier.payload ->> 'requeuedAt')::timestamptz
                   )
                 returning id, project_id, run_id, conversation_id, session_id, prompt_id,
                           payload, error_message, lease_attempts, grant_ids,
                           (payload ->> 'requeuedAt')::timestamptz as requeued_at",
                &[&given_up, &REQUEUED_JOB_EXPIRED_MESSAGE],
            )
            .await
            .context("failed to expire the turns that waited for a stale requeued job")?;
        given_up = waited.iter().map(|row| row.get("id")).collect();
        rows.extend(waited);
    }

    let mut failed = settle_failed_queued_jobs_with_message(
        &mut transaction,
        &rows,
        "requeued",
        INTERRUPTED_RUN_EXPIRED_CODE,
        "expired",
        REQUEUED_JOB_EXPIRED_MESSAGE,
    )
    .await?;

    // Hold what a person's Stop left queued behind the turn. Left queued, it
    // would go out within seconds of this failure with the send-queue
    // recovery sweep and start the machine they stopped.
    let mut stopped_at_by_conversation = std::collections::BTreeMap::new();
    for row in &rows {
        let payload = row
            .get::<_, tokio_postgres::types::Json<serde_json::Value>>("payload")
            .0;
        if !payload
            .get("requeuedReason")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|reason| REQUEUE_REASONS_OF_A_PERSON.contains(&reason))
        {
            continue;
        }
        failed.skip_plan_checkpoint_for.insert(row.get("id"));
        if let Some(conversation_id) = row.get::<_, Option<Uuid>>("conversation_id") {
            let stopped_at: DateTime<Utc> = row.get("requeued_at");
            stopped_at_by_conversation
                .entry(conversation_id)
                .and_modify(|latest: &mut DateTime<Utc>| *latest = (*latest).max(stopped_at))
                .or_insert(stopped_at);
        }
    }
    let mut held_entries = Vec::new();
    for (conversation_id, stopped_at) in stopped_at_by_conversation {
        held_entries.extend(
            crate::send_queue::fail_queued_entries_queued_by(
                &transaction,
                conversation_id,
                stopped_at,
                HELD_BEHIND_A_STOPPED_TURN_MESSAGE,
            )
            .await
            .context("failed to hold the messages queued behind a stopped turn")?,
        );
    }

    transaction
        .commit()
        .await
        .context("failed to commit requeued job expiry")?;
    // Publishing reads runs and credits on connections of its own.
    tick.release();

    for row in &rows {
        let job_id: Uuid = row.get("id");
        let project_id: Uuid = row.get("project_id");
        info!(
            job_id = %job_id,
            project_id = %project_id,
            "expired stale requeued job"
        );
    }
    for entries in held_entries {
        crate::send_queue::publish_failed_queued_entries(state, entries);
    }
    publish_failed_queued_jobs(state, failed).await;

    Ok(())
}

/// What a team's plan agent that never started says, as its lead reads it.
pub(crate) const TEAM_TIME_BUDGET_NOT_STARTED_MESSAGE: &str =
    "Not started: the team's time budget ran out before this agent could start.";
const TEAM_TIME_BUDGET_CODE: &str = "team_time_budget";

/// Plan agents still queued once their team has less than a short turn left never start: the lease
/// passes them over (`multi_agent_plan::team_clock`), however they were queued (a lane that waited
/// for its upstream or a runtime, a retry, a continuation, the follow-on agent). Settle them as not
/// started, like work that expired before a runtime took it, so their group's lead checkpoint comes
/// with that outcome instead of waiting for them. Nothing is written into the conversation: the
/// lead's report says what was not started.
pub(crate) async fn settle_plan_agents_out_of_team_time(
    state: &AppState,
    tick: &mut TickConnection<'_>,
) -> AnyResult<()> {
    let mut transaction = tick
        .client("failed to acquire connection for the team time budget sweep")
        .await?
        .transaction()
        .await
        .context("failed to start the team time budget sweep transaction")?;
    let rows = transaction
        .query(
            &format!(
                "update agent_jobs aj
                 set status = 'failed',
                     outcome = 'expired',
                     error_message = $1,
                     completed_at = now(),
                     active_input_ready_runtime_id = null,
                     active_input_ready_expires_at = null,
                     active_input_ready_turn_id = null,
                     updated_at = now()
                 where aj.status = 'queued'
                   and coalesce(aj.agent_role, aj.payload #>> '{{metadata,multiAgentPlan,role}}', '') = 'worker'
                   and {out_of_time}
                 returning aj.id, aj.project_id, aj.run_id, aj.conversation_id, aj.session_id,
                           aj.prompt_id, aj.payload, aj.error_message, aj.lease_attempts,
                           aj.grant_ids",
                out_of_time = crate::multi_agent_plan::team_clock::out_of_time_sql("aj"),
            ),
            &[&TEAM_TIME_BUDGET_NOT_STARTED_MESSAGE],
        )
        .await
        .context("failed to settle plan agents out of their team's time")?;
    if rows.is_empty() {
        transaction
            .rollback()
            .await
            .context("failed to close an empty team time budget sweep")?;
        return Ok(());
    }
    let settled = settle_expired_queued_jobs(
        &mut transaction,
        &rows,
        &Default::default(),
        "team time budget",
    )
    .await?;
    let failed = FailedQueuedJobs {
        settled,
        conversation_messages: Vec::new(),
        jobs: rows
            .iter()
            .map(|row| {
                (
                    row.get("project_id"),
                    row.get("id"),
                    row.get("run_id"),
                    row.get("conversation_id"),
                )
            })
            .collect(),
        skip_plan_checkpoint_for: std::collections::BTreeSet::new(),
        kind: TEAM_TIME_BUDGET_CODE.to_string(),
        outcome: "expired".to_string(),
        message: TEAM_TIME_BUDGET_NOT_STARTED_MESSAGE.to_string(),
    };
    transaction
        .commit()
        .await
        .context("failed to commit the team time budget sweep")?;
    tick.release();
    for row in &rows {
        let job_id: Uuid = row.get("id");
        let project_id: Uuid = row.get("project_id");
        info!(%job_id, %project_id, "a plan agent was not started: its team's time budget ran out");
    }
    publish_failed_queued_jobs(state, failed).await;
    Ok(())
}

/// Tells the frontend a runtime stopped and why, so a deliberate pause
/// (idle, credits) renders as an explained state instead of an "unexpected
/// stop" that gets silently auto-restarted.
pub(super) fn notify_runtime_stopped(
    state: &AppState,
    project_id: Uuid,
    runtime_id: Uuid,
    reason: &str,
    source: &str,
) {
    notify_runtime_stopped_with_extra(state, project_id, runtime_id, reason, source, json!({}));
}

pub(super) fn notify_runtime_stopped_with_extra(
    state: &AppState,
    project_id: Uuid,
    runtime_id: Uuid,
    reason: &str,
    source: &str,
    extra: serde_json::Value,
) {
    let mut payload = json!({
        "runtimeId": runtime_id,
        "status": "stopped",
        "reason": reason,
        "source": source,
    });
    if let (Some(target), Some(extra_map)) = (payload.as_object_mut(), extra.as_object()) {
        for (key, value) in extra_map {
            target.insert(key.clone(), value.clone());
        }
    }
    publish_controller_event(
        &state.events,
        "runtime.stopped",
        Some(project_id),
        None,
        Some(runtime_id),
        None,
        payload,
    );
}

/// Best-effort post-mortem on the provider selected by the sweep. No
/// database checkout spans this call. Unknown after the inspection timeout.
async fn inspect_runtime_oom_via_provider(
    state: &AppState,
    provider: &str,
    registered_endpoint: Option<&str>,
    project_id: &Uuid,
    runtime_id: &Uuid,
    lease_id: Option<&Uuid>,
) -> Option<bool> {
    if !crate::provider_identifiers::is_instafy_cloud_provider_id(provider) {
        return None;
    }
    // Never send a lease to the default route or a stale registry
    // endpoint. Environment-only routes have no database row.
    let provider_cfg = state.provider_registry.provider_config(provider)?;
    if let Some(endpoint) = registered_endpoint {
        if endpoint.is_empty() || provider_cfg.endpoint.as_deref() != Some(endpoint) {
            return None;
        }
    }
    let body = call_provider_endpoint_json(
        state,
        &provider_cfg,
        "/runtime/inspect",
        &ProviderReleaseRequest {
            project_id,
            runtime_id,
            lease_id,
        },
        RUNTIME_PROVIDER_INSPECT_TIMEOUT,
    )
    .await
    .ok()??;
    inspected_oom(&body, lease_id)
}

fn inspected_oom(body: &serde_json::Value, lease_id: Option<&Uuid>) -> Option<bool> {
    // Older providers look up only the runtime id. Only a provider
    // attesting to this exact lease can suppress recovery for it.
    if let Some(expected) = lease_id {
        let inspected = Uuid::parse_str(body.get("lease_id")?.as_str()?).ok()?;
        if inspected != *expected {
            return None;
        }
        return body.get("oom_killed")?.as_bool();
    }
    // The provider returns a top-level boolean or null. Only fall back
    // to the old JSON-in-message form if that field is absent.
    if let Some(value) = body.get("oom_killed") {
        return value.as_bool();
    }
    let legacy: serde_json::Value = serde_json::from_str(body.get("message")?.as_str()?).ok()?;
    legacy.get("oom_killed")?.as_bool()
}

/// A held stop can finish in the launch sweep after a failed provider
/// release. Report the same cause and OOM history on both paths.
async fn notify_timeout_or_hold(
    state: &AppState,
    project_id: Uuid,
    runtime_id: Uuid,
    reason: &str,
    source: &str,
) {
    if reason == "oom_killed" {
        let count = count_recent_oom_events(state, &project_id)
            .await
            .unwrap_or(1);
        notify_runtime_stopped_with_extra(
            state,
            project_id,
            runtime_id,
            reason,
            source,
            json!({ "oomCount": count }),
        );
    } else {
        notify_runtime_stopped(state, project_id, runtime_id, reason, source);
    }
}

/// How many times this project's runtimes were OOM-killed in the last week —
/// the "consistently hitting the memory wall" signal behind the Boost prompt.
async fn count_recent_oom_events(state: &AppState, project_id: &Uuid) -> Option<i64> {
    let connection = state.pool.get().await.ok()?;
    let row = connection
        .query_one(
            "select count(*)::bigint as oom_count from runtime_events
             where project_id = $1
               and kind = 'stopped'
               and data ->> 'reason' = 'oom_killed'
               and created_at > now() - interval '7 days'",
            &[project_id],
        )
        .await
        .ok()?;
    Some(row.get::<_, i64>("oom_count"))
}

// Reject the two canonical self-hosted spellings early. Keep the full
// provider check in Rust for aliases, case, separators and custom providers.
// Materialize only potential candidates so a recent editor or a leased job
// can rule out a runtime before probing its project's completed job history.
const IDLE_STOP_CANDIDATES: &str = r#"
    with candidates as materialized (
        select r.id, r.project_id, r.provider, r.active_lease_id, rl.scope from runtimes r
        left join runtime_leases rl on rl.id = r.active_lease_id
        where r.status not in ('stopped', 'offline', 'removed')
          and rl.status is distinct from 'cleanup_pending'
          and r.provider collate "C" not in ('self-hosted', 'self_hosted')
          and coalesce(rl.launched_at, rl.requested_at, r.created_at)
              < now() - interval '1 second' * $1
          and not exists (
            select 1 from projects p
            where p.id = r.project_id and p.status = 'deleted'
          )
          and not exists (
            select 1 from agent_jobs j
            where j.leased_by_runtime_id = r.id and j.status = 'leased'
          )
          and not exists (
            select 1 from project_user_activity a
            where a.project_id = r.project_id
              and a.last_active_at > now() - interval '1 second' * $1
          )
    )
    select r.*, now() as checked_at from candidates r
    where not exists (
        select 1 from agent_jobs j
        where j.project_id = r.project_id
          and greatest(
            coalesce(j.updated_at, to_timestamp(0)),
            coalesce(j.heartbeat_at, to_timestamp(0)),
            coalesce(j.leased_at, to_timestamp(0))
          ) > now() - interval '1 second' * $1
    )"#;

/// Stops healthy hosted runtimes that nobody is using: no leased job and no
/// job/user activity for `runtime_idle_stop_seconds`. Without this sweep an
/// abandoned runtime bills 13 credits per 8 minutes until the org runs dry —
/// and the daily refill lets it keep draining every day's allowance.
/// The workspace mount survives; the runtime wakes via the existing
/// auto-ensure on the next interaction.
async fn auto_stop_idle_hosted_runtimes(
    state: &AppState,
    tick: &mut TickConnection<'_>,
) -> AnyResult<()> {
    let idle_stop_seconds = state.config.runtime_idle_stop_seconds;
    if idle_stop_seconds <= 0 {
        return Ok(());
    }

    let connection = tick
        .client("failed to acquire connection for idle runtime sweep")
        .await?;

    // Every condition here is durable (DB) on purpose: the in-memory activity
    // tracker is refreshed by sweep bookkeeping and dies on restart, so it can
    // neither prove activity nor idleness. Genuine user pings land in
    // project_user_activity; agent work lands in agent_jobs; the boot grace
    // comes from the active lease, not runtimes.created_at (rows are reused
    // across wake cycles).
    let rows = connection
        .query(IDLE_STOP_CANDIDATES, &[&(idle_stop_seconds as f64)])
        .await;
    let rows = match rows {
        Ok(rows) => rows,
        Err(error) => {
            // Schema lag (project_user_activity not migrated yet): fail SAFE —
            // skip idle stops entirely rather than stop without the activity
            // signal and risk killing an active user's runtime.
            let code = error.as_db_error().map(|db_error| db_error.code().clone());
            if code == Some(tokio_postgres::error::SqlState::UNDEFINED_TABLE) {
                warn!("project_user_activity table missing; skipping idle runtime sweep");
                return Ok(());
            }
            return Err(error).context("failed to select idle runtimes");
        }
    };

    stop_idle_candidates(state, tick, rows).await
}

async fn stop_idle_candidates(
    state: &AppState,
    tick: &mut TickConnection<'_>,
    rows: Vec<tokio_postgres::Row>,
) -> AnyResult<()> {
    let idle_stop_seconds = state.config.runtime_idle_stop_seconds;
    for row in rows {
        let runtime_id: Uuid = row.get("id");
        let provider: String = row.get("provider");

        // Only hosted runtimes: a bring-your-own machine belongs to the user
        // and costs the platform nothing while idle.
        if !crate::provider_identifiers::is_instafy_cloud_provider_id(&provider) {
            continue;
        }
        let project_id = row.get("project_id");
        let lease_id = row.get("active_lease_id");
        let checked_at = row.get("checked_at");
        // Even a refused stop can briefly fence the origin's saves. Keep
        // an active tenant out of flush planning on every idle tick. The
        // stop still checks for new activity under the row locks.
        if row.get::<_, Option<&str>>("scope") == Some("shared") {
            let client = tick
                .client("failed to check shared runtime activity")
                .await?;
            if super::stop::periodic_idle_activity(
                &*client,
                project_id,
                runtime_id,
                lease_id,
                checked_at,
                idle_stop_seconds,
            )
            .await
            .context("failed to check shared runtime activity")?
            {
                continue;
            }
        }
        // Safe stop acquires its own connection; give the tick's back first
        // so DATABASE_POOL_SIZE=1 remains viable.
        tick.release();

        let stop_options = StopOptions {
            source: "idle_stop",
            reason: Some("idle".to_string()),
            skip_if_active_jobs: true,
            require_idle_timeout: false,
            allow_cleanup_pending_release: false,
            // The previous stop may have waited on a provider. The same
            // runtime id can already belong to a different launch.
            expected_identity: Some(RuntimeIdentityExpectation {
                project_id: Some(project_id),
                provider: Some(provider),
                display_name: None,
                lease_id,
            }),
        };
        let stop_reason_label = stop_options
            .reason
            .clone()
            .unwrap_or_else(|| stop_options.source.to_string());

        match super::stop::stop_runtime_safely_since(state, &runtime_id, stop_options, checked_at)
            .await
        {
            Ok(SafeRuntimeStop {
                runtime, outcome, ..
            }) => {
                if outcome.status_changed {
                    info!(
                        runtime_id = %runtime.id,
                        project_id = %runtime.project_id,
                        idle_stop_seconds,
                        "stopped idle hosted runtime"
                    );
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
                            "failed to auto-revoke tunnels during idle stop"
                        );
                    }
                    notify_runtime_stopped(
                        state,
                        runtime.project_id,
                        runtime.id,
                        "idle",
                        "idle_stop",
                    );
                    // A queued job slipped in between the idle SELECT and the
                    // stop: the runtime wasn't actually idle — resume the work
                    // immediately instead of leaving it to the expiry sweep.
                    if should_request_runtime_recovery(outcome.recovery_job_count) {
                        if let Err((status, Json(api_error))) =
                            ensure_runtime_for_requeued_jobs(state, &runtime, "idle_stop_recovery")
                                .await
                        {
                            warn!(
                                runtime_id = %runtime.id,
                                project_id = %runtime.project_id,
                                requeued_job_count = outcome.requeued_jobs.len(),
                                status = status.as_u16(),
                                error = %api_error.message,
                                "failed to resume requeued jobs after idle stop"
                            );
                        }
                    }
                }
            }
            Err((status, body)) => {
                warn!(
                    runtime_id = %runtime_id,
                    %status,
                    error = body.0.message,
                    "failed to stop idle runtime"
                );
            }
        }
    }

    Ok(())
}

fn hosted_runtime_usage_bucket(
    now: DateTime<Utc>,
    started_at: DateTime<Utc>,
    interval_seconds: i64,
) -> i64 {
    let interval = interval_seconds.max(1);
    let elapsed_seconds = now.signed_duration_since(started_at).num_seconds().max(0);
    elapsed_seconds / interval
}

fn hosted_runtime_billing_idempotency_key(runtime_id: Uuid, lease_id: Uuid, bucket: i64) -> String {
    format!("hosted_runtime:{runtime_id}:{lease_id}:{bucket}")
}

fn should_request_runtime_recovery(requeued_jobs: usize) -> bool {
    requeued_jobs > 0
}

fn should_recover_stuck_queued_runtime(
    recent_registered_events: i64,
    runtime_heartbeat_stale: bool,
) -> bool {
    runtime_heartbeat_stale || recent_registered_events >= STUCK_REGISTERED_EVENT_THRESHOLD
}

fn runtime_status_allows_stale_heartbeat_recovery(status: &str) -> bool {
    matches!(
        status.trim().to_ascii_lowercase().as_str(),
        "ready" | "running" | "online" | "degraded"
    )
}

fn runtime_heartbeat_stale_for_queued_recovery(
    provider: &str,
    status: &str,
    last_seen_at: Option<DateTime<Utc>>,
    now: DateTime<Utc>,
) -> bool {
    if !crate::provider_identifiers::is_instafy_cloud_provider_id(provider) {
        return false;
    }
    if !runtime_status_allows_stale_heartbeat_recovery(status) {
        return false;
    }
    let Some(last_seen_at) = last_seen_at else {
        return true;
    };
    now.signed_duration_since(last_seen_at).num_seconds()
        > STUCK_QUEUED_RUNTIME_HEARTBEAT_MAX_AGE_SECONDS
}

pub(crate) async fn sweep_hosted_runtime_credit_usage(state: &AppState) -> AnyResult<()> {
    let mut provider_rates = std::collections::HashMap::<String, (String, i32, i64)>::new();
    for provider in state.provider_registry.provider_configs() {
        if !crate::provider_identifiers::is_instafy_cloud_provider_id(&provider.id) {
            continue;
        }
        let (burn_amount, interval_seconds) =
            crate::credits::resolve_hosted_runtime_credit_burn_config_for_provider(
                state, &provider,
            );
        if burn_amount <= 0 {
            continue;
        }
        provider_rates.insert(
            provider_id_key(&provider.id),
            (provider.id, burn_amount, interval_seconds),
        );
    }
    if provider_rates.is_empty() {
        return Ok(());
    }

    let now = Utc::now();

    let connection = state
        .pool
        .get()
        .await
        .context("failed to acquire connection for hosted runtime billing")?;

    let rows = connection
        .query(
            "select r.id as runtime_id,
                    r.project_id as project_id,
                    p.org_id as org_id,
                    r.provider as provider,
                    r.active_lease_id as lease_id,
                    coalesce(rl.launched_at, rl.requested_at, now()) as started_at,
                    rl.metadata ->> 'sizeId' as size_id
             from runtimes r
             join projects p on p.id = r.project_id
             left join runtime_leases rl on rl.id = r.active_lease_id
             where p.org_id is not null
               -- A deleted space's machine runs on only until its stop
               -- releases it, and is not billed for that.
               and p.status <> 'deleted'
               and r.active_lease_id is not null
               and (
                 replace(lower(r.provider), '-', '_') = 'instafy_cloud'
                 or replace(lower(r.provider), '-', '_') like 'instafy\\_cloud\\_%'
               )
               and r.status not in ('stopped','offline','removed')",
            &[],
        )
        .await
        .context("failed to select active hosted runtimes for billing")?;
    // Per-runtime burns and safe stops acquire their own pool slot.
    drop(connection);

    // Orgs whose balance this pass moved: one credits.updated each, after
    // the pass, however many of their runtimes burned.
    let mut burned_org_ids = std::collections::BTreeSet::new();
    for row in rows {
        let runtime_id: Uuid = row.get("runtime_id");
        let project_id: Uuid = row.get("project_id");
        let org_id: Uuid = row.get("org_id");
        let provider_id: String = row.get("provider");
        let lease_id: Uuid = row.get("lease_id");
        let started_at: DateTime<Utc> = row.get("started_at");
        let size_id: Option<String> = row.get("size_id");
        let runtime_size = crate::runtime::sizes::resolve_runtime_size(size_id.as_deref());

        let provider_key = provider_id_key(&provider_id);
        let Some((billing_provider_id, base_burn_amount, interval_seconds)) =
            provider_rates.get(&provider_key).cloned()
        else {
            continue;
        };
        // Boosted machines burn proportionally more — the size travels on the
        // lease metadata, validated at ensure time.
        let burn_amount = crate::runtime::sizes::scaled_burn_amount(base_burn_amount, runtime_size);
        let bucket = hosted_runtime_usage_bucket(now, started_at, interval_seconds);
        let idempotency_key = hosted_runtime_billing_idempotency_key(runtime_id, lease_id, bucket);

        let mut metadata = json!({
            "feature": "runtime.hosted",
            "source": "background_sweep",
            "provider": billing_provider_id,
            "intervalSeconds": interval_seconds,
            "bucket": bucket,
            "runtimeId": runtime_id.to_string(),
            "runtimeLeaseId": lease_id.to_string(),
            "runtimeSize": runtime_size.id,
        });

        let mut burn_connection = match state.pool.get().await {
            Ok(connection) => connection,
            Err(error) => {
                warn!(
                    runtime_id = %runtime_id,
                    %error,
                    "failed to acquire hosted runtime billing connection"
                );
                continue;
            }
        };
        // With the default ten-minute bucket, nine passes in ten land in a
        // bucket an earlier pass already billed. The burn would find that
        // ledger row and write nothing, after a transaction and three balance
        // reads whose result this sweep does not use; one read of the same
        // row skips all of it. A failed read leaves the decision to the burn.
        match hosted_runtime_bucket_billed(&burn_connection, &org_id, &project_id, &idempotency_key)
            .await
        {
            Ok(true) => continue,
            Ok(false) => {}
            Err(error) => {
                warn!(
                    runtime_id = %runtime_id,
                    %error,
                    "failed to check hosted runtime billing bucket"
                );
            }
        }
        let transaction = match burn_connection.transaction().await {
            Ok(tx) => tx,
            Err(error) => {
                warn!(%error, "failed to start hosted runtime billing transaction");
                continue;
            }
        };

        let burn_result = process_credit_burn(
            &transaction,
            &project_id,
            &org_id,
            Some(runtime_id),
            burn_amount,
            "hosted_runtime",
            Some(idempotency_key.as_str()),
            &mut metadata,
        )
        .await;

        match burn_result {
            Ok(_) => {
                if let Err(error) = transaction.commit().await {
                    warn!(
                        runtime_id = %runtime_id,
                        %error,
                        "failed to commit hosted runtime credit burn"
                    );
                } else if crate::credits::credit_ledger_row_written(&metadata) {
                    burned_org_ids.insert(org_id);
                }
            }
            Err((status, Json(err))) if status == StatusCode::BAD_REQUEST => {
                transaction.rollback().await.ok();
                drop(burn_connection);
                warn!(
                    runtime_id = %runtime_id,
                    project_id = %project_id,
                    org_id = %org_id,
                    error = %err.message,
                    "hosted runtime billing rejected; stopping runtime"
                );
                if let Err(error) = stop_runtime_for_credit_exhaustion(
                    state,
                    runtime_id,
                    project_id,
                    &provider_id,
                    lease_id,
                )
                .await
                {
                    warn!(
                        runtime_id = %runtime_id,
                        project_id = %project_id,
                        org_id = %org_id,
                        %error,
                        "failed to stop hosted runtime after credit exhaustion"
                    );
                }
            }
            Err((status, Json(err))) => {
                transaction.rollback().await.ok();
                warn!(
                    runtime_id = %runtime_id,
                    project_id = %project_id,
                    org_id = %org_id,
                    %status,
                    error = %err.message,
                    "hosted runtime billing failed"
                );
            }
        }
    }
    publish_credits_updated_for_orgs(state, burned_org_ids).await;

    Ok(())
}

/// Whether the ledger already holds the burn for `idempotency_key`: the row
/// [`process_credit_burn`] looks for before it burns, and writes when it does.
async fn hosted_runtime_bucket_billed(
    client: &tokio_postgres::Client,
    org_id: &Uuid,
    project_id: &Uuid,
    idempotency_key: &str,
) -> AnyResult<bool> {
    Ok(client
        .query_opt(
            "select 1 from org_credit_ledger where org_id = $1 and project_id = $2 and idempotency_key = $3 limit 1",
            &[org_id, project_id, &idempotency_key],
        )
        .await
        .context("failed to check hosted runtime billing bucket")?
        .is_some())
}

/// One `credits.updated` per org after a sweep's writes have committed.
pub(super) async fn publish_credits_updated_for_orgs(
    state: &AppState,
    org_ids: std::collections::BTreeSet<Uuid>,
) {
    if org_ids.is_empty() {
        return;
    }
    let connection = match state.pool.get().await {
        Ok(connection) => connection,
        Err(error) => {
            warn!(%error, "failed to get a connection for sweep credits.updated");
            return;
        }
    };
    for org_id in org_ids {
        crate::credits::publish_credits_updated(
            state,
            &*connection,
            org_id,
            crate::credits::CREDITS_UPDATED_LEDGER,
        )
        .await;
    }
}

// A sweep can wait on another runtime or the balance lock while this
// runtime is stopped and started again. Only stop the generation billed.
async fn stop_runtime_for_credit_exhaustion(
    state: &AppState,
    runtime_id: Uuid,
    project_id: Uuid,
    provider: &str,
    lease_id: Uuid,
) -> AnyResult<()> {
    let stop_options = StopOptions {
        source: "credit_billing",
        reason: Some("credits_exhausted".to_string()),
        skip_if_active_jobs: false,
        require_idle_timeout: false,
        allow_cleanup_pending_release: false,
        expected_identity: Some(RuntimeIdentityExpectation {
            project_id: Some(project_id),
            provider: Some(provider.to_owned()),
            display_name: None,
            lease_id: Some(lease_id),
        }),
    };
    let SafeRuntimeStop {
        runtime, outcome, ..
    } = match stop_runtime_safely(state, &runtime_id, stop_options).await {
        Ok(result) => result,
        Err((status, body)) => {
            warn!(
                runtime_id = %runtime_id,
                %status,
                error = body.0.message,
                "failed to stop runtime after credit exhaustion"
            );
            return Ok(());
        }
    };

    if outcome.status_changed {
        // A pending release already fenced the machine and cleared its
        // heartbeat. Keep retrying the provider even when the first caller
        // may still be waiting: a failed release must not strand the lease.
        let reclaim = runtime.status == "requested"
            && runtime.last_seen_at.is_none()
            && outcome.released_runtime_lease_id == Some(lease_id)
            && super::ensure::confirmed_hosted_reclaim(state, project_id, runtime_id, lease_id)
                .await;
        let stop_reason_label = if reclaim {
            super::ensure::RUNTIME_LIMIT_RECLAIM_STOP_REASON
        } else {
            "credits_exhausted"
        };
        if let Err((status, payload)) = revoke_tunnels_for_scope(
            state,
            &runtime.project_id,
            Some(&runtime.id),
            outcome.released_runtime_lease_id.as_ref(),
            stop_reason_label,
        )
        .await
        {
            warn!(
                runtime_id = %runtime.id,
                project_id = %runtime.project_id,
                %status,
                error = payload.0.message,
                "failed to auto-revoke tunnels during credit exhaustion stop"
            );
        }

        if reclaim {
            super::ensure::finish_hosted_reclaim(state, &runtime).await;
        } else {
            notify_runtime_stopped(
                state,
                runtime.project_id,
                runtime.id,
                stop_reason_label,
                "credit_billing",
            );
        }
    }

    Ok(())
}

async fn auto_stop_stale_runtimes(
    state: &AppState,
    tick: &mut TickConnection<'_>,
) -> AnyResult<()> {
    let rows = tick
        .client("failed to acquire connection for stale runtime sweep")
        .await?
        .query(AUTO_STOP_STALE_RUNTIMES_QUERY, &[])
        .await
        .context("failed to select stale runtimes")?;
    if !rows.is_empty() {
        // No pool slot across provider inspection. Safe stop uses its own.
        tick.release();
    }

    stop_stale_candidates(state, rows).await
}

async fn stop_stale_candidates(state: &AppState, rows: Vec<tokio_postgres::Row>) -> AnyResult<()> {
    for row in rows {
        let runtime_id: Uuid = row.get("id");

        // Post-mortem BEFORE the stop transaction (read-only provider call —
        // never hold a DB transaction across HTTP): a heartbeat timeout whose
        // container was OOM-killed is a memory-wall death, not a network blip,
        // and the user deserves to know which.
        let project_id = row.get("project_id");
        let provider: String = row.get("provider");
        let lease_id: Option<Uuid> = row.get("active_lease_id");
        let oom_attribution = inspect_runtime_oom_via_provider(
            state,
            &provider,
            row.get("registered_endpoint"),
            &project_id,
            &runtime_id,
            lease_id.as_ref(),
        )
        .await;

        let stop_reason = if oom_attribution == Some(true) {
            "oom_killed"
        } else {
            "heartbeat_timeout"
        };
        let observed = super::stop::StaleHeartbeat {
            project_id,
            provider,
            lease_id,
            status: row.get("status"),
            last_seen_at: row.get("last_seen_at"),
            idle_ttl_seconds: row.get("idle_ttl_seconds"),
        };
        match super::stop::stop_after_heartbeat_timeout(state, &runtime_id, observed, stop_reason)
            .await
        {
            Ok(SafeRuntimeStop {
                runtime, outcome, ..
            }) => {
                if outcome.status_changed {
                    if let Err((status, payload)) = revoke_tunnels_for_scope(
                        state,
                        &runtime.project_id,
                        Some(&runtime.id),
                        outcome.released_runtime_lease_id.as_ref(),
                        stop_reason,
                    )
                    .await
                    {
                        warn!(
                            runtime_id = %runtime.id,
                            project_id = %runtime.project_id,
                            %status,
                            error = payload.0.message,
                            "failed to auto-revoke tunnels during heartbeat timeout stop"
                        );
                    }
                    notify_timeout_or_hold(
                        state,
                        runtime.project_id,
                        runtime.id,
                        stop_reason,
                        "heartbeat_timeout",
                    )
                    .await;
                    // An OOM-killed runtime must not be auto-recovered into the
                    // same wall; the frontend offers Boost / your-own-machine.
                    if stop_reason != "oom_killed"
                        && should_request_runtime_recovery(outcome.recovery_job_count)
                    {
                        match ensure_runtime_for_requeued_jobs(
                            state,
                            &runtime,
                            "heartbeat_timeout_recovery",
                        )
                        .await
                        {
                            Ok(response) => {
                                tracing::info!(
                                    project_id = %runtime.project_id,
                                    runtime_id = %response.runtime_id,
                                    lease_id = %response.lease_id,
                                    "requested runtime recovery after heartbeat timeout requeue"
                                );
                            }
                            Err((status, Json(api_error))) => {
                                warn!(
                                    runtime_id = %runtime.id,
                                    project_id = %runtime.project_id,
                                    requeued_job_count = outcome.requeued_jobs.len(),
                                    status = status.as_u16(),
                                    error = %api_error.message,
                                    "failed to request runtime recovery after heartbeat timeout"
                                );
                            }
                        }
                    }
                }
            }
            Err((status, body)) => {
                warn!(
                    runtime_id = %runtime_id,
                    %status,
                    error = body.0.message,
                    "failed to auto-stop stale runtime"
                );
            }
        }
    }

    Ok(())
}

// Keep the same bounded slice of runtimes. Only look up registration
// history for machines with old targeted work. One job suffices and
// gives the locked checks a specific request to verify.
const STALLED_QUEUE_QUERY: &str =
    "select r.id as runtime_id, r.project_id, r.provider, r.active_lease_id,
            r.status as runtime_status, r.last_seen_at, r.idle_ttl_seconds, job.job_id,
            (select count(*) from runtime_events e
              where e.runtime_id = r.id and e.kind = 'registered'
                and e.created_at > now() - ($2::bigint * interval '1 second')
            ) as recent_registered_events
       from (
           select id, project_id, provider, active_lease_id, status, last_seen_at,
                  idle_ttl_seconds, updated_at
             from runtimes where status not in ('stopped','offline','removed')
            order by updated_at desc limit $3
       ) r
       cross join lateral (
           select j.id as job_id from agent_jobs j
            where j.project_id = r.project_id and j.target_runtime_id = r.id
              and j.status = 'queued' and j.lease_attempts = 0
              and not (j.payload ? 'required_runtime_id')
              and j.created_at < now() - ($1::bigint * interval '1 second')
            limit 1
       ) job
       order by r.updated_at desc";

/// The runtime and any active lease are locked. Check the original job
/// and the current registration window again after waiting or saving.
pub(super) async fn queue_still_stalled(
    transaction: &tokio_postgres::Transaction<'_>,
    runtime: &super::db::RuntimeDetails,
    job_id: &Uuid,
) -> AnyResult<bool> {
    let stale = runtime_heartbeat_stale_for_queued_recovery(
        &runtime.provider,
        &runtime.status,
        runtime.last_seen_at,
        Utc::now(),
    );
    let row = transaction
        .query_typed_opt(
            "select 1 from agent_jobs j join projects p on p.id = j.project_id
          where j.id = $1 and j.project_id = $2 and j.target_runtime_id = $3
            and p.status <> 'deleted' and j.status = 'queued' and j.lease_attempts = 0
            and not (j.payload ? 'required_runtime_id')
            and j.created_at < now() - ($4 * interval '1 second')
            and ($5 or (select count(*) from runtime_events e where e.runtime_id = $3
                          and e.kind = 'registered'
                          and e.created_at > statement_timestamp() - ($6 * interval '1 second')) >= $7)
            and not exists (select 1 from runtime_leases
                             where parent_lease_id = $8 and scope = 'tenant'
                               and released_at is null)
          for update of j skip locked",
            crate::typed_sql::typed![
                job_id,
                &runtime.project_id,
                &runtime.id,
                &STUCK_QUEUED_JOB_MAX_AGE_SECONDS,
                &stale,
                &STUCK_REGISTERED_LOOP_WINDOW_SECONDS,
                &STUCK_REGISTERED_EVENT_THRESHOLD,
                &runtime.active_lease_id
            ],
        )
        .await?;
    Ok(row.is_some())
}

async fn auto_recover_stuck_queued_runtimes(
    state: &AppState,
    tick: &mut TickConnection<'_>,
) -> AnyResult<()> {
    let rows = tick
        .client("failed to acquire connection for stuck queued runtime recovery")
        .await?
        .query(
            STALLED_QUEUE_QUERY,
            &[
                &STUCK_QUEUED_JOB_MAX_AGE_SECONDS,
                &STUCK_REGISTERED_LOOP_WINDOW_SECONDS,
                &STUCK_QUEUED_RECOVERY_BATCH_SIZE,
            ],
        )
        .await
        .context("failed to select stuck queued runtime recovery candidates")?;

    for row in rows {
        let runtime_id: Uuid = row.get("runtime_id");
        let provider: String = row.get("provider");
        let runtime_status: String = row.get("runtime_status");
        let last_seen_at: Option<DateTime<Utc>> = row.get("last_seen_at");
        let job_id: Uuid = row.get("job_id");
        let recent_registered_events: i64 = row.get("recent_registered_events");
        let runtime_heartbeat_stale = runtime_heartbeat_stale_for_queued_recovery(
            provider.as_str(),
            runtime_status.as_str(),
            last_seen_at,
            Utc::now(),
        );
        if !should_recover_stuck_queued_runtime(recent_registered_events, runtime_heartbeat_stale) {
            continue;
        }
        // Safe stop acquires its own connection; do not pin the query slot.
        tick.release();

        let stop_options = StopOptions {
            source: "queued_stall_recovery",
            reason: Some("queued_stall_recovery".to_string()),
            skip_if_active_jobs: true,
            require_idle_timeout: false,
            allow_cleanup_pending_release: false,
            expected_identity: None,
        };
        let stop_reason_label = stop_options
            .reason
            .clone()
            .unwrap_or_else(|| stop_options.source.to_string());

        let observed = StopObservation::StalledQueue {
            selected: super::stop::StaleHeartbeat {
                project_id: row.get("project_id"),
                provider,
                lease_id: row.get("active_lease_id"),
                status: runtime_status,
                last_seen_at,
                idle_ttl_seconds: row.get("idle_ttl_seconds"),
            },
            job_id,
        };
        match stop_if_unchanged(state, &runtime_id, stop_options, observed).await {
            Ok(SafeRuntimeStop {
                runtime, outcome, ..
            }) => {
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
                            "failed to auto-revoke tunnels during queued stall recovery"
                        );
                    }
                    if should_request_runtime_recovery(outcome.recovery_job_count) {
                        match ensure_runtime_for_requeued_jobs(
                            state,
                            &runtime,
                            "queued_stall_recovery",
                        )
                        .await
                        {
                            Ok(response) => {
                                info!(
                                    project_id = %runtime.project_id,
                                    runtime_id = %response.runtime_id,
                                    lease_id = %response.lease_id,
                                    %job_id,
                                    recent_registered_events,
                                    runtime_heartbeat_stale,
                                    "requested runtime recovery after queued stall detection"
                                );
                            }
                            Err((status, Json(api_error))) => {
                                warn!(
                                    runtime_id = %runtime.id,
                                    project_id = %runtime.project_id,
                                    %job_id,
                                    recent_registered_events,
                                    runtime_heartbeat_stale,
                                    status = status.as_u16(),
                                    error = %api_error.message,
                                    "failed to request runtime recovery after queued stall detection"
                                );
                            }
                        }
                    }
                }
            }
            Err((status, body)) => {
                warn!(
                    runtime_id = %runtime_id,
                    %job_id,
                    recent_registered_events,
                    runtime_heartbeat_stale,
                    %status,
                    error = body.0.message,
                    "failed to auto-recover stuck queued runtime"
                );
            }
        }
    }

    Ok(())
}

async fn auto_stop_stuck_requested_runtimes(
    state: &AppState,
    tick: &mut TickConnection<'_>,
) -> AnyResult<()> {
    let connection = tick
        .client("failed to acquire connection for requested runtime sweep")
        .await?;

    // A stop's quarantine also leaves a runtime `requested` and unseen, with
    // the lease it launched on hours ago `cleanup_pending`. That release is
    // the stop's to finish; the sweep retries it only once the quarantine
    // itself (the lease's last change) is older than the release could run
    // (`QUARANTINE_RELEASE_GRACE_SECONDS`). Without that it stopped a runtime
    // a person had just stopped, again, as a `launch_timeout`. A deleted
    // space's runtimes are `stop_runtimes_of_deleted_projects`' alone: a
    // re-quarantine leaves the lease's last change as it was, so this sweep
    // would otherwise retry that step's failed release as a launch timeout.
    let rows = connection
        .query(
            "select r.id, r.project_id, r.provider, r.active_lease_id,
                    r.updated_at, rl.status = 'cleanup_pending' as cleanup,
                    quarantine.reason as quarantine_reason,
                    quarantine.source as quarantine_source,
                    rl.scope = 'exclusive' as exclusive_lease
             from runtimes r
             join runtime_leases rl on rl.id = r.active_lease_id
             -- The reason of the stop that first quarantined the lease, as
             -- the runtime status reads it. A launch quarantined after a
             -- failed provider call records another kind.
             left join lateral (
                select e.data ->> 'reason' as reason, e.data ->> 'source' as source
                from runtime_events e
                where rl.status = 'cleanup_pending'
                  and e.runtime_id = r.id
                  and e.kind = 'provider_release_cleanup_pending'
                  and e.data ->> 'runtimeLeaseId' = rl.id::text
                order by e.created_at asc
                limit 1
             ) quarantine on true
             where r.status = 'requested'
               and r.active_lease_id is not null
               and r.last_seen_at is null
               and rl.released_at is null
               and rl.requested_at < now() - ($1::bigint * interval '1 second')
               and (rl.status <> 'cleanup_pending'
                    or rl.updated_at < now() - ($3::bigint * interval '1 second'))
               and not exists (
                 select 1 from projects p
                 where p.id = r.project_id and p.status = 'deleted'
               )
             order by rl.requested_at asc
             limit $2",
            &[
                &REQUESTED_RUNTIME_LAUNCH_TIMEOUT_SECONDS,
                &REQUESTED_RUNTIME_CLEANUP_BATCH_SIZE,
                &QUARANTINE_RELEASE_GRACE_SECONDS,
            ],
        )
        .await
        .context("failed to select stuck requested runtimes")?;
    if !rows.is_empty() {
        // Safe stop acquires its own connection; do not pin the query slot.
        tick.release();
    }

    for row in rows {
        let runtime_id: Uuid = row.get("id");
        let lease_id: Uuid = row.get("active_lease_id");
        // A caller can supply a reason on its own stop. Only an actual
        // demand reclaim may put the space back on the organization limit.
        let reason = row.get::<_, Option<String>>("quarantine_reason");
        let reclaim = reason.as_deref() == Some(super::ensure::RUNTIME_LIMIT_RECLAIM_STOP_REASON)
            && row.get::<_, Option<&str>>("quarantine_source") == reason.as_deref()
            && row.get::<_, bool>("exclusive_lease")
            && crate::provider_identifiers::is_instafy_cloud_provider_id(row.get("provider"));
        let held_stop = reason.filter(|reason| {
            reclaim
                || REQUEUE_REASONS_OF_A_PERSON.contains(&reason.as_str())
                || matches!(reason.as_str(), "idle" | "oom_killed" | "credits_exhausted")
        });
        let stop_options = StopOptions {
            source: "launch_timeout",
            reason: Some(
                held_stop
                    .clone()
                    .unwrap_or_else(|| "launch_timeout".to_string()),
            ),
            skip_if_active_jobs: true,
            require_idle_timeout: false,
            allow_cleanup_pending_release: false,
            // Only the generation found above. A launch that replaced it
            // meanwhile has neither timed out nor been stopped.
            expected_identity: Some(RuntimeIdentityExpectation {
                project_id: Some(row.get("project_id")),
                provider: Some(row.get("provider")),
                display_name: None,
                lease_id: Some(lease_id),
            }),
        };
        let stop_reason_label = stop_options
            .reason
            .clone()
            .unwrap_or_else(|| stop_options.source.to_string());

        let observed = StopObservation::LaunchTimeout {
            cleanup: row.get("cleanup"),
            updated_at: row.get("updated_at"),
        };
        match stop_if_unchanged(state, &runtime_id, stop_options, observed).await {
            Ok(SafeRuntimeStop {
                runtime, outcome, ..
            }) => {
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
                            "failed to auto-revoke tunnels during launch timeout stop"
                        );
                    }
                    if let Some(reason) = held_stop.as_deref() {
                        if reclaim {
                            super::ensure::finish_hosted_reclaim(state, &runtime).await;
                        } else if REQUEUE_REASONS_OF_A_PERSON.contains(&reason) {
                            notify_a_persons_stop(state, &runtime, reason, "launch_timeout").await;
                        } else {
                            notify_timeout_or_hold(
                                state,
                                runtime.project_id,
                                runtime.id,
                                reason,
                                "launch_timeout",
                            )
                            .await;
                        }
                        // No launch timed out. Its failure path could
                        // expire work or start a machine despite the hold.
                        continue;
                    }
                    notify_runtime_stopped(
                        state,
                        runtime.project_id,
                        runtime.id,
                        "launch_timeout",
                        "launch_timeout",
                    );
                    // Its person starts their own computer, never a wait.
                    if !super::access::runtime_is_private_self_hosted(
                        state,
                        &runtime.provider,
                        &runtime.capabilities,
                    ) {
                        let request = super::ensure::start_again_after_a_stop(
                            state,
                            &runtime,
                            "launch_timeout",
                        )
                        .await;
                        super::limit_waits::wait_again_after_a_start_that_never_came_up(
                            state,
                            runtime.project_id,
                            &request,
                        )
                        .await;
                    }
                    if let Err(error) = record_system_bug_report(
                        state,
                        SystemBugReportInput {
                            message: format!(
                                "Hosted runtime launch timed out for provider {}",
                                runtime.provider
                            ),
                            details: Some(
                                "A runtime request stayed in requested/offline state until the launch timeout sweep stopped it."
                                    .to_string(),
                            ),
                            project_id: Some(runtime.project_id),
                            runtime_id: Some(runtime.id),
                            run_id: None,
                            conversation_id: None,
                            priority: "high".to_string(),
                            labels: vec![
                                "runtime".to_string(),
                                "launch-timeout".to_string(),
                                "monitoring".to_string(),
                            ],
                            metadata: json!({
                                "source": "runtime.launch_timeout",
                                "provider": runtime.provider,
                                "runtimeId": runtime.id.to_string(),
                                "projectId": runtime.project_id.to_string(),
                                "leaseId": outcome
                                    .released_runtime_lease_id
                                    .map(|lease_id| lease_id.to_string()),
                            }),
                            logs: json!([
                                {
                                    "kind": "runtime.launch_timeout",
                                    "runtimeId": runtime.id.to_string(),
                                    "projectId": runtime.project_id.to_string(),
                                    "provider": runtime.provider,
                                    "leaseId": outcome
                                        .released_runtime_lease_id
                                        .map(|lease_id| lease_id.to_string()),
                                }
                            ]),
                            fingerprint: Some(format!(
                                "runtime.launch_timeout.{}",
                                runtime.provider
                            )),
                            dedupe_window_seconds: Some(15 * 60),
                        },
                    )
                    .await
                    {
                        warn!(
                            runtime_id = %runtime.id,
                            project_id = %runtime.project_id,
                            %error,
                            "failed to record runtime launch timeout bug report"
                        );
                    }
                }
            }
            Err((status, body)) => {
                warn!(
                    runtime_id = %runtime_id,
                    %status,
                    error = body.0.message,
                    "failed to auto-stop requested runtime"
                );
            }
        }
    }

    Ok(())
}

async fn auto_stop_orphan_requested_runtimes(
    state: &AppState,
    tick: &mut TickConnection<'_>,
) -> AnyResult<()> {
    let rows = tick
        .client("failed to acquire connection for orphan requested runtime sweep")
        .await?
        .query(
            "select id, project_id, provider, updated_at
             from runtimes
             where status = 'requested'
               and active_lease_id is null
               and last_seen_at is null
               and updated_at < now() - ($1::bigint * interval '1 second')
             order by updated_at asc
             limit $2",
            &[
                &REQUESTED_RUNTIME_LAUNCH_TIMEOUT_SECONDS,
                &REQUESTED_RUNTIME_CLEANUP_BATCH_SIZE,
            ],
        )
        .await
        .context("failed to select orphan requested runtimes")?;
    if !rows.is_empty() {
        // Safe stop acquires its own connection; do not pin the query slot.
        tick.release();
    }

    for row in rows {
        let runtime_id: Uuid = row.get("id");
        let stop_options = StopOptions {
            source: "launch_timeout_orphan",
            reason: Some("launch_timeout".to_string()),
            skip_if_active_jobs: true,
            require_idle_timeout: false,
            allow_cleanup_pending_release: false,
            expected_identity: Some(RuntimeIdentityExpectation {
                project_id: Some(row.get("project_id")),
                provider: Some(row.get("provider")),
                display_name: None,
                lease_id: None,
            }),
        };
        let stop_reason_label = stop_options
            .reason
            .clone()
            .unwrap_or_else(|| stop_options.source.to_string());

        let observed = StopObservation::Orphan {
            updated_at: row.get("updated_at"),
        };
        match stop_if_unchanged(state, &runtime_id, stop_options, observed).await {
            Ok(SafeRuntimeStop {
                runtime, outcome, ..
            }) => {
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
                            "failed to auto-revoke tunnels during orphan requested stop"
                        );
                    }
                }
            }
            Err((status, body)) => {
                warn!(
                    runtime_id = %runtime_id,
                    %status,
                    error = body.0.message,
                    "failed to auto-stop orphan requested runtime"
                );
            }
        }
    }

    Ok(())
}

/// Take the machines that have been off for a while off their spaces' lists,
/// and let go of the jobs that are still pinned to them.
///
/// One that a person picked for the space stays on its list, as the next
/// message starts it. It is taken only for the jobs pinned to it, and not at
/// once: a job's own message may be about to start the machine.
async fn cleanup_terminal_runtime_records(
    state: &AppState,
    tick: &mut TickConnection<'_>,
) -> AnyResult<()> {
    let picked = state.runtime_preferences.picked_for_spaces().await;
    let rows = tick
        .client("failed to acquire connection for terminal runtime cleanup")
        .await?
        .query(
            "select r.id, r.id = any($3::uuid[]) as picked
             from runtimes r
             where r.status in ('stopped', 'offline')
               and r.updated_at < now() - ($1::bigint * interval '1 second')
               and (
                 r.id <> all($3::uuid[])
                 or exists (
                   select 1
                   from agent_jobs j
                   where j.target_runtime_id = r.id
                     and j.status = 'queued'
                     and j.engine is null
                     and j.created_at < now() - interval '30 seconds'
                 )
               )
             order by r.updated_at asc
             limit $2",
            &[
                &TERMINAL_RUNTIME_RETENTION_SECONDS,
                &TERMINAL_RUNTIME_CLEANUP_BATCH_SIZE,
                &picked,
            ],
        )
        .await
        .context("failed to select terminal runtime cleanup candidates")?;
    if !rows.is_empty() {
        // Safe stop and the removal transaction each take their own.
        tick.release();
    }

    let mut removed_count = 0usize;

    for row in rows {
        let runtime_id: Uuid = row.get("id");
        let stopped = match stop_runtime_safely(
            state,
            &runtime_id,
            StopOptions {
                source: TERMINAL_RUNTIME_CLEANUP_SOURCE,
                reason: Some(TERMINAL_RUNTIME_CLEANUP_SOURCE.to_string()),
                skip_if_active_jobs: false,
                require_idle_timeout: false,
                allow_cleanup_pending_release: false,
                expected_identity: None,
            },
        )
        .await
        {
            Ok(stopped) => stopped,
            Err((status, body)) => {
                warn!(
                    runtime_id = %runtime_id,
                    %status,
                    error = body.0.message,
                    "terminal runtime remains fenced because provider cleanup was not acknowledged"
                );
                continue;
            }
        };

        if !stopped.outcome.requeued_jobs.is_empty() {
            warn!(
                runtime_id = %stopped.runtime.id,
                project_id = %stopped.runtime.project_id,
                requeued_job_count = stopped.outcome.requeued_jobs.len(),
                requeued_job_ids = ?stopped.outcome.requeued_jobs,
                "cleared stale job bindings of a terminal runtime"
            );
        }
        if !stopped.outcome.failed_personal_browser_jobs.is_empty() {
            warn!(
                runtime_id = %stopped.runtime.id,
                project_id = %stopped.runtime.project_id,
                failed_job_count = stopped.outcome.failed_personal_browser_jobs.len(),
                failed_job_ids = ?stopped.outcome.failed_personal_browser_jobs,
                "failed Personal Browser jobs of a disconnected desktop runtime"
            );
        }
        if row.get("picked") {
            continue;
        }

        let mut connection = state
            .pool
            .get()
            .await
            .context("failed to acquire terminal runtime removal connection")?;
        let transaction = connection
            .transaction()
            .await
            .context("failed to start terminal runtime removal transaction")?;
        let runtime = match fetch_runtime_for_update(&transaction, &runtime_id).await {
            Ok(runtime) => runtime,
            Err((status, body)) => {
                transaction
                    .rollback()
                    .await
                    .context("failed to rollback terminal runtime removal transaction")?;
                warn!(
                    runtime_id = %runtime_id,
                    %status,
                    error = body.0.message,
                    "failed to reload runtime for terminal removal"
                );
                continue;
            }
        };
        if runtime.active_lease_id.is_some()
            || (runtime.status != "stopped" && runtime.status != "offline")
        {
            transaction
                .rollback()
                .await
                .context("failed to rollback terminal cleanup generation-race transaction")?;
            continue;
        }

        release_origin_instances_for_runtime(&transaction, &runtime.id)
            .await
            .map_err(|(_, body)| {
                anyhow::anyhow!(
                    "failed to release origin instances during cleanup: {}",
                    body.0.message
                )
            })?;

        let updated = transaction
            .execute(
                "update runtimes
                 set status = 'removed',
                     endpoint_url = null,
                     task_ref = null,
                     last_seen_at = coalesce(last_seen_at, now()),
                     updated_at = now()
                 where id = $1
                   and status in ('stopped', 'offline')
                   and active_lease_id is null",
                &[&runtime.id],
            )
            .await
            .context("failed to mark terminal runtime removed during cleanup")?;

        if updated == 0 {
            transaction
                .rollback()
                .await
                .context("failed to rollback terminal runtime cleanup no-op")?;
            continue;
        }

        transaction
            .commit()
            .await
            .context("failed to commit terminal runtime cleanup")?;
        removed_count += 1;
    }

    if removed_count > 0 {
        tracing::info!(
            removed_count,
            retention_seconds = TERMINAL_RUNTIME_RETENTION_SECONDS,
            "removed stale terminal runtime records"
        );
    }

    Ok(())
}

/// What deleted spaces still run, hold or have queued when the stop their
/// delete started did not finish it (see [`super::deleted_project_stop`]):
/// the controller restarted first, a load or a provider release failed, the
/// tunnel broker refused a revoke, or a dispatch committed work after the
/// delete's last cancel. Once the delete is `DELETED_PROJECT_STOP_GRACE_SECONDS`
/// old, it takes:
///
/// - runtimes that still hold a lease generation;
/// - Desktop and self-hosted runtimes that still run without one, stopped in
///   the database alone. A provider-managed runtime without one is not
///   retried: there is nothing to release, and its stop would be refused
///   (409) on every tick;
/// - spaces with a live tunnel grant;
/// - spaces with work left: queued or leased jobs, open runs, queued
///   send-queue entries or active automations, canceled as the delete would.
///
/// A runtime is left alone while a provider release may still be in flight
/// for any runtime of its space (see [`provider_release_in_flight`]): the
/// delete's own stop, which goes through them one at a time, or a person's
/// Stop. A release that keeps failing is therefore retried every four
/// minutes, not every tick. The launch-timeout and idle sweeps leave deleted
/// spaces' runtimes to this step, and so does the heartbeat-timeout sweep
/// for those that hold a lease generation.
pub(super) async fn stop_runtimes_of_deleted_projects(
    state: &AppState,
    tick: &mut TickConnection<'_>,
) -> AnyResult<()> {
    let client = tick
        .client("failed to acquire connection for deleted space sweep")
        .await?;
    let release_in_flight_in_space = format!(
        "exists (select 1 from runtimes s where s.project_id = r.project_id and {})",
        provider_release_in_flight("s.id")
    );
    let leased = client
        .query(
            &format!(
                "select r.id, r.project_id
                 from runtimes r
                 join projects p on p.id = r.project_id
                 where p.status = 'deleted'
                   and p.updated_at < now() - ($1::bigint * interval '1 second')
                   and r.active_lease_id is not null
                   and not {release_in_flight_in_space}
                 order by r.updated_at asc
                 limit $2"
            ),
            &[
                &DELETED_PROJECT_STOP_GRACE_SECONDS,
                &DELETED_PROJECT_STOP_BATCH_SIZE,
            ],
        )
        .await
        .context("failed to select runtimes of deleted spaces")?;
    let unleased = client
        .query(
            &format!(
                "select r.id, r.project_id, r.provider, r.capabilities
                 from runtimes r
                 join projects p on p.id = r.project_id
                 where p.status = 'deleted'
                   and p.updated_at < now() - ($1::bigint * interval '1 second')
                   and r.active_lease_id is null
                   and r.status not in ('stopped', 'offline', 'removed')
                   and not {release_in_flight_in_space}
                 order by r.updated_at asc
                 limit $2"
            ),
            &[
                &DELETED_PROJECT_STOP_GRACE_SECONDS,
                &DELETED_PROJECT_LOCAL_STOP_SCAN_SIZE,
            ],
        )
        .await
        .context("failed to select unleased runtimes of deleted spaces")?;
    // A grant the broker keeps refusing is retried until it expires.
    let granted = client
        .query(
            "select distinct g.project_id
             from runtime_tunnel_grants g
             join projects p on p.id = g.project_id
             where p.status = 'deleted'
               and p.updated_at < now() - ($1::bigint * interval '1 second')
               and lower(btrim(g.status)) not in ('revoked', 'expired', 'failed')
               and g.expires_at > now()
             limit $2",
            &[
                &DELETED_PROJECT_STOP_GRACE_SECONDS,
                &DELETED_PROJECT_STOP_BATCH_SIZE,
            ],
        )
        .await
        .context("failed to select deleted spaces with tunnel grants")?;
    let with_work = client
        .query(
            "select p.id
             from projects p
             where p.status = 'deleted'
               and p.updated_at < now() - ($1::bigint * interval '1 second')
               and (
                 exists (
                   select 1 from agent_jobs j
                   where j.project_id = p.id and j.status in ('queued', 'leased')
                 )
                 or exists (
                   select 1 from runs r
                   where r.project_id = p.id
                     and r.status in ('queued', 'in_progress', 'awaiting_approval')
                 )
                 or exists (
                   select 1 from conversation_send_queue q
                   where q.project_id = p.id and q.status = 'queued'
                 )
                 or exists (
                   select 1 from automations a
                   where a.project_id = p.id and a.status = 'active'
                 )
               )
             limit $2",
            &[
                &DELETED_PROJECT_STOP_GRACE_SECONDS,
                &DELETED_PROJECT_STOP_BATCH_SIZE,
            ],
        )
        .await
        .context("failed to select deleted spaces with work left")?;
    // Only those whose stop is a database change: the provider-managed rest
    // has nothing to release.
    let local: Vec<(Uuid, Uuid)> = unleased
        .iter()
        .filter(|row| {
            !super::stop::provider_release_required(
                state,
                row.get::<_, String>("provider").as_str(),
                &row.get::<_, serde_json::Value>("capabilities"),
            )
        })
        .map(|row| (row.get("id"), row.get("project_id")))
        .collect();
    let mut to_stop: Vec<(Uuid, Uuid)> = leased
        .iter()
        .map(|row| (row.get("id"), row.get("project_id")))
        .collect();
    to_stop.extend(local);
    if to_stop.is_empty() && granted.is_empty() && with_work.is_empty() {
        return Ok(());
    }
    // Each stop, cancel, release and revoke takes its own connection.
    tick.release();

    let mut project_ids: Vec<Uuid> = Vec::new();
    for (runtime_id, project_id) in to_stop {
        match stop_runtime_of_deleted_project(state, &project_id, &runtime_id).await {
            Ok(SafeRuntimeStop { outcome, .. }) => {
                if outcome.status_changed {
                    info!(
                        runtime_id = %runtime_id,
                        project_id = %project_id,
                        "stopped a runtime of a deleted space"
                    );
                } else if let Some(reason) = outcome.skip_reason.as_deref() {
                    info!(
                        runtime_id = %runtime_id,
                        project_id = %project_id,
                        %reason,
                        "left a runtime of a deleted space as it was"
                    );
                }
            }
            Err((status, body)) => {
                warn!(
                    runtime_id = %runtime_id,
                    project_id = %project_id,
                    %status,
                    error = body.0.message,
                    "failed to stop a runtime of a deleted space"
                );
            }
        }
        if !project_ids.contains(&project_id) {
            project_ids.push(project_id);
        }
    }
    // Each stop above already canceled its space's work.
    for row in with_work {
        let project_id: Uuid = row.get("id");
        if !project_ids.contains(&project_id) {
            cancel_work_of_deleted_project(state, &project_id).await;
        }
    }
    for row in granted {
        let project_id: Uuid = row.get("project_id");
        if !project_ids.contains(&project_id) {
            project_ids.push(project_id);
        }
    }
    for project_id in project_ids {
        release_leases_of_deleted_project(state, &project_id).await;
        revoke_tunnels_of_deleted_project(state, &project_id).await;
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        lost_final_checkpoint_gives_up, runtime_heartbeat_stale_for_queued_recovery,
        should_recover_stuck_queued_runtime, should_request_runtime_recovery,
        stopped_browser_turns_to_repair_sql, AUTO_STOP_STALE_RUNTIMES_QUERY,
    };
    use axum::http::StatusCode;
    use chrono::Duration as ChronoDuration;
    use chrono::Utc;
    use uuid::Uuid;

    /// The idle sweep may skip common private machines before checking
    /// history, but must preserve hosted aliases and both activity guards.
    #[tokio::test]
    async fn idle_stop_candidates_keep_hosted_aliases_and_protect_active_work() -> anyhow::Result<()>
    {
        let pool = crate::tests::require_origin_test_pool("idle stop candidates").await?;
        let mut connection = pool.get().await?;
        let tx = connection.transaction().await?;
        let project = Uuid::new_v4();
        tx.execute(
            "insert into projects(id, project_type, status) values ($1, 'customer', 'active')",
            &[&project],
        )
        .await?;
        let alias = " Instafy__Cloud Dev ";
        let providers = vec![
            "instafy_cloud",
            "instafy-cloud-large",
            alias,
            "self_hosted",
            "self-hosted",
            "instafy-clouded",
        ];
        tx.execute(
            "insert into runtimes(project_id, provider, status, created_at)
             select $1, provider, 'ready', now() - interval '2 hours'
             from unnest($2::text[]) as t(provider)",
            &[&project, &providers],
        )
        .await?;
        let query = format!(
            "select provider from ({}) c where project_id = $2",
            super::IDLE_STOP_CANDIDATES
        );
        let candidates = || async {
            let rows = tx.query(&query, &[&1800.0_f64, &project]).await?;
            let mut hosted = Vec::new();
            for row in rows {
                let provider: String = row.get(0);
                assert!(!matches!(provider.as_str(), "self_hosted" | "self-hosted"));
                if crate::provider_identifiers::is_instafy_cloud_provider_id(&provider) {
                    hosted.push(provider);
                }
            }
            hosted.sort();
            Ok::<_, anyhow::Error>(hosted)
        };
        assert_eq!(
            candidates().await?,
            [alias, "instafy-cloud-large", "instafy_cloud"]
        );

        // An older leased job protects its own runtime. Project activity at
        // exactly the cutoff must not mask this test of the strict boundary.
        tx.execute(
            "insert into agent_jobs(project_id, status, leased_by_runtime_id, updated_at)
             select project_id, 'leased', id, now() - interval '2 hours'
             from runtimes where project_id = $1 and provider = 'instafy_cloud'",
            &[&project],
        )
        .await?;
        tx.execute(
            "insert into project_user_activity(project_id, last_active_at)
             values ($1, now() - interval '30 minutes')",
            &[&project],
        )
        .await?;
        assert_eq!(candidates().await?, [alias, "instafy-cloud-large"]);
        tx.execute(
            "update project_user_activity set last_active_at = now() where project_id = $1",
            &[&project],
        )
        .await?;
        assert!(candidates().await?.is_empty());
        tx.execute(
            "delete from project_user_activity where project_id = $1",
            &[&project],
        )
        .await?;
        tx.execute(
            "insert into agent_jobs(project_id, status, updated_at, heartbeat_at)
             values ($1, 'completed', now() - interval '2 hours', now())",
            &[&project],
        )
        .await?;
        assert!(candidates().await?.is_empty());
        tx.rollback().await?;
        Ok(())
    }

    /// The repair of stopped browser turns repeats its index's predicate
    /// (`stop::stopped_browser_turn_predicate`, which a test holds the
    /// migration to) and reads `agent_jobs` alone outside the run check, so
    /// the predicate's `payload` and `status` are the job's.
    #[test]
    fn the_stopped_browser_turn_repair_reads_its_index() {
        let query = stopped_browser_turns_to_repair_sql();
        let predicate = super::super::stop::stopped_browser_turn_predicate();
        assert!(query.contains(&format!("where {predicate}\n")), "{query}");
        assert!(query.contains("from agent_jobs\n"), "{query}");
        assert!(
            query.contains("where runs.id = agent_jobs.run_id"),
            "{query}"
        );
    }

    /// The database plans the repair of stopped browser turns, as the sweep
    /// sends it and with its parameters, on
    /// `agent_jobs_stopped_browser_turn_recovery_idx`, so an idle tick never
    /// scans every failed job. A database without that index's migration
    /// (`20261114112320_agent_jobs_stopped_browser_turn_recovery_idx.sql`)
    /// fails here. Sequential scans are off for this plan alone: the test
    /// database's tables are too small for any index to look cheaper. Sorts
    /// are off too. `agent_jobs_status_idx` also finds failed jobs, and with
    /// the statistics other tests leave behind, reading it and then sorting
    /// sometimes looked cheaper, so the test failed now and then. Only the
    /// partial index yields `completed_at, id` order without a sort, so with
    /// sorts off the plan comes from it whatever the statistics, and a
    /// database without it still plans a sort and fails here.
    #[tokio::test]
    async fn the_stopped_browser_turn_repair_is_planned_on_its_index() -> anyhow::Result<()> {
        let pool =
            crate::tests::require_origin_test_pool("stopped browser turn repair plan test").await?;
        let mut connection = pool.get().await?;
        let transaction = connection.transaction().await?;
        transaction
            .batch_execute("set local enable_seqscan = off; set local enable_sort = off")
            .await?;
        let sentences = vec![
            super::super::stop::PERSONAL_BROWSER_DISCONNECTED_ERROR,
            super::super::stop::SHARED_BROWSER_DISCONNECTED_ERROR,
        ];
        let plan = transaction
            .query(
                format!("explain {}", stopped_browser_turns_to_repair_sql()).as_str(),
                &[
                    &sentences,
                    &super::STOPPED_BROWSER_TURN_REPAIR_GRACE_SECONDS,
                    &super::STOPPED_BROWSER_TURN_REPAIR_MAX_AGE_SECONDS,
                    &super::STOPPED_BROWSER_TURN_REPAIRS_PER_TICK,
                ],
            )
            .await?
            .iter()
            .map(|row| row.get::<_, String>(0))
            .collect::<Vec<_>>()
            .join("\n");
        transaction.rollback().await?;
        assert!(
            plan.contains("agent_jobs_stopped_browser_turn_recovery_idx"),
            "{plan}"
        );
        Ok(())
    }

    #[test]
    fn a_lost_final_lead_is_given_up_soon_when_refused_and_late_when_it_may_pass() {
        let minutes = |m: i64| m * 60;
        assert!(!lost_final_checkpoint_gives_up(
            StatusCode::FORBIDDEN,
            None,
            minutes(9)
        ));
        assert!(lost_final_checkpoint_gives_up(
            StatusCode::FORBIDDEN,
            None,
            minutes(10)
        ));
        assert!(!lost_final_checkpoint_gives_up(
            StatusCode::CONFLICT,
            None,
            minutes(9)
        ));
        assert!(lost_final_checkpoint_gives_up(
            StatusCode::CONFLICT,
            None,
            minutes(10)
        ));
        // A pool timeout or database error after an outage is retried, not reported.
        assert!(!lost_final_checkpoint_gives_up(
            StatusCode::INTERNAL_SERVER_ERROR,
            None,
            minutes(10)
        ));
        assert!(!lost_final_checkpoint_gives_up(
            StatusCode::SERVICE_UNAVAILABLE,
            None,
            minutes(59)
        ));
        assert!(lost_final_checkpoint_gives_up(
            StatusCode::INTERNAL_SERVER_ERROR,
            None,
            minutes(60)
        ));
        // A lead whose agent is still answering a queued send waits for it as long.
        assert!(!lost_final_checkpoint_gives_up(
            StatusCode::CONFLICT,
            Some("dispatch_lane_busy"),
            minutes(59)
        ));
        assert!(lost_final_checkpoint_gives_up(
            StatusCode::CONFLICT,
            Some("dispatch_lane_busy"),
            minutes(60)
        ));
        // Any other coded refusal is a refusal.
        assert!(lost_final_checkpoint_gives_up(
            StatusCode::CONFLICT,
            Some("managed_ai_hosted_runtime_required"),
            minutes(10)
        ));
    }

    /// A local-engine turn these sweeps fail carries the sweep's code as its
    /// `claudeCodeFailure` (crate::claude_code_lane::stamp_failure), which
    /// Studio words from runtime-contracts' list of stop and sweep codes.
    #[test]
    fn the_run_once_codes_are_the_lanes_shared_ones() {
        use runtime_contracts::claude_code_lane::{
            RUN_ONCE_INTERRUPTED, STOP_AND_SWEEP_FAILURE_CODES,
        };
        assert_eq!(super::RUN_ONCE_INTERRUPTED_CODE, RUN_ONCE_INTERRUPTED);
        // A lane turn that never started waits for its person's computer
        // (docs/Local-Engine-Turns.md 11.7): only a device-grant job is ever
        // late, so `start_by_passed` is no lane code.
        assert!(!STOP_AND_SWEEP_FAILURE_CODES.contains(&super::START_BY_PASSED_CODE));
    }

    #[test]
    fn oom_inspection_prefers_the_providers_structured_result() {
        use super::inspected_oom;
        let message = serde_json::json!({"oom_killed": true}).to_string();
        for (body, expected) in [
            (serde_json::json!({"oom_killed": true}), Some(true)),
            (
                serde_json::json!({"oom_killed": false, "message": message}),
                Some(false),
            ),
            (
                serde_json::json!({"oom_killed": null, "message": message}),
                None,
            ),
            (serde_json::json!({"oom_killed": "true"}), None),
            (serde_json::json!({"message": message}), Some(true)),
            (serde_json::json!({"message": "unknown"}), None),
            (serde_json::Value::Null, None),
        ] {
            assert_eq!(inspected_oom(&body, None), expected, "{body}");
            assert_eq!(inspected_oom(&body, Some(&uuid::Uuid::new_v4())), None);
        }
        let lease = uuid::Uuid::new_v4();
        let other = uuid::Uuid::new_v4();
        let result = serde_json::json!({"oom_killed": true, "lease_id": lease});
        assert_eq!(inspected_oom(&result, Some(&lease)), Some(true));
        assert_eq!(inspected_oom(&result, Some(&other)), None);
    }

    #[tokio::test]
    async fn stale_runtime_selector_excludes_removed_rows() -> anyhow::Result<()> {
        let Some(pool) = crate::tests::setup_origin_test_pool().await? else {
            eprintln!("skipping stale runtime selector test: TEST_DATABASE_URL not set");
            return Ok(());
        };
        let project_id = Uuid::new_v4();
        let runtime_id = Uuid::new_v4();
        let mut connection = pool.get().await?;
        let transaction = connection.transaction().await?;
        transaction
            .execute(
                "insert into projects (id, project_type, status)
                 values ($1, 'customer', 'active')",
                &[&project_id],
            )
            .await?;
        transaction
            .execute(
                "insert into runtimes (
                     id, project_id, provider, status, idle_ttl_seconds, last_seen_at
                 ) values ($1, $2, 'instafy-cloud', 'removed', 1, now() - interval '1 hour')",
                &[&runtime_id, &project_id],
            )
            .await?;

        let selected = transaction
            .query(AUTO_STOP_STALE_RUNTIMES_QUERY, &[])
            .await?
            .into_iter()
            .any(|row| row.get::<_, Uuid>("id") == runtime_id);
        assert!(
            !selected,
            "removed runtimes must never be re-stopped by the stale sweep"
        );

        transaction.rollback().await?;
        Ok(())
    }

    #[test]
    fn runtime_recovery_requested_when_jobs_were_requeued() {
        assert!(should_request_runtime_recovery(1));
        assert!(should_request_runtime_recovery(3));
    }

    #[test]
    fn runtime_recovery_not_requested_without_requeued_jobs() {
        assert!(!should_request_runtime_recovery(0));
    }

    #[tokio::test]
    async fn placed_turn_never_requests_runtime_recovery_for_itself() -> anyhow::Result<()> {
        use crate::runtime::{fetch_runtime_for_update, perform_runtime_stop, StopOptions};

        let Some(pool) = crate::tests::setup_origin_test_pool().await? else {
            eprintln!("skipping placement recovery test: TEST_DATABASE_URL not set");
            return Ok(());
        };
        let mut connection = pool.get().await?;
        for with_ordinary_turn in [false, true] {
            let tx = connection.transaction().await?;
            let project = Uuid::new_v4();
            let runtime = Uuid::new_v4();
            tx.execute(
                "insert into projects (id, project_type, status) values ($1, 'customer', 'active')",
                &[&project],
            )
            .await?;
            tx.execute(
                "insert into runtimes (id, project_id, provider, status, last_seen_at)
                 values ($1, $2, 'instafy-cloud', 'ready', now())",
                &[&runtime, &project],
            )
            .await?;
            tx.execute(
                "insert into agent_jobs (project_id, target_runtime_id, payload)
                 values ($1, $2, jsonb_build_object('required_runtime_id', $2::uuid))",
                &[&project, &runtime],
            )
            .await?;
            if with_ordinary_turn {
                // Caller metadata cannot turn a normal job into a placed job.
                tx.execute(
                    "insert into agent_jobs (project_id, target_runtime_id, payload)
                     values ($1, $2, jsonb_build_object('metadata',
                        jsonb_build_object('required_runtime_id', $2::uuid)))",
                    &[&project, &runtime],
                )
                .await?;
            }
            let details = fetch_runtime_for_update(&tx, &runtime)
                .await
                .map_err(|(_, e)| anyhow::anyhow!("{}", e.message))?;
            let outcome = perform_runtime_stop(
                &tx,
                &details,
                StopOptions {
                    source: "heartbeat_timeout",
                    reason: None,
                    skip_if_active_jobs: false,
                    require_idle_timeout: false,
                    allow_cleanup_pending_release: false,
                    expected_identity: None,
                },
            )
            .await
            .map_err(|(_, e)| anyhow::anyhow!("{}", e.message))?;
            assert_eq!(
                outcome.requeued_jobs.len(),
                if with_ordinary_turn { 2 } else { 1 }
            );
            assert_eq!(
                should_request_runtime_recovery(outcome.recovery_job_count),
                with_ordinary_turn
            );
            tx.rollback().await?;
        }
        Ok(())
    }

    /// The send queue shows this reason word for word, so it says machine, as
    /// the Studio does (docs/Runtime-Machines.md, "The model"), and keeps both
    /// things its sender can do.
    #[test]
    fn a_message_a_stop_held_says_the_machine_was_stopped() {
        let reason = super::HELD_BEHIND_A_STOPPED_TURN_MESSAGE;
        assert!(reason.contains("the machine was stopped"), "{reason}");
        assert!(!reason.to_lowercase().contains("runtime"), "{reason}");
        assert!(reason.contains("Send it now"), "{reason}");
        assert!(reason.contains("remove it"), "{reason}");
    }

    /// The CLI and the conversation history show these as stored, and the
    /// Studio does too for a turn that holds device grants, but only while it
    /// reads plainly: no plumbing word such as "workspace", "request" or
    /// "provider", and at most 240 characters (`inlineGenericFailureText` in
    /// runFailurePresentation.ts). They say machine, as the Studio does
    /// (docs/Runtime-Machines.md, "The model"), keep what their sender can
    /// do, and keep the words the device-grant and local-engine tests find
    /// them by.
    #[test]
    fn run_once_failures_say_machine_and_read_plainly() {
        for message in [
            super::START_BY_PASSED_MESSAGE,
            super::RUN_ONCE_INTERRUPTED_MESSAGE,
        ] {
            let lower = message.to_lowercase();
            assert!(lower.contains("machine"), "{message}");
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
            assert!(
                message.ends_with("Send it again if you still want it."),
                "{message}"
            );
        }
        assert!(super::START_BY_PASSED_MESSAGE.contains("start by a set time"));
        assert!(super::RUN_ONCE_INTERRUPTED_MESSAGE.contains("may run only once"));
    }

    /// `GROUPS_OWED_A_FINAL_LEAD` finds a last worker a person's stop expired
    /// by this exact stored text, on every controller, an older one in a
    /// blue/green overlap included, so it changes only after a release whose
    /// readers accept both wordings (see [`super::REQUEUED_JOB_EXPIRED_MESSAGE`]).
    #[test]
    fn the_expired_requeued_job_message_keeps_the_text_its_readers_match() {
        assert_eq!(
            super::REQUEUED_JOB_EXPIRED_MESSAGE,
            "This run was interrupted when its runtime stopped and was not resumed within 15 minutes. Send it again if you still need it."
        );
    }

    #[test]
    fn stuck_queued_recovery_requires_registered_loop_threshold() {
        assert!(should_recover_stuck_queued_runtime(8, false));
        assert!(should_recover_stuck_queued_runtime(20, false));
        assert!(!should_recover_stuck_queued_runtime(7, false));
    }

    #[test]
    fn stuck_queued_recovery_allows_stale_hosted_heartbeat() {
        assert!(should_recover_stuck_queued_runtime(0, true));
    }

    #[test]
    fn hosted_ready_runtime_heartbeat_can_go_stale_for_queued_recovery() {
        let now = Utc::now();
        assert!(runtime_heartbeat_stale_for_queued_recovery(
            "instafy-cloud",
            "ready",
            Some(now - ChronoDuration::seconds(90)),
            now,
        ));
        assert!(!runtime_heartbeat_stale_for_queued_recovery(
            "instafy-cloud",
            "requested",
            Some(now - ChronoDuration::seconds(90)),
            now,
        ));
        assert!(!runtime_heartbeat_stale_for_queued_recovery(
            "self_hosted",
            "ready",
            Some(now - ChronoDuration::seconds(90)),
            now,
        ));
    }

    #[tokio::test]
    async fn expired_requeued_job_refunds_managed_ai_prompt() -> anyhow::Result<()> {
        use crate::tests_managed_ai_refund::{
            credit_balance, daily_prompts_used, ledger_rows, prompt_metadata, run_row,
            seed_reserved_managed_ai_prompt,
        };
        use serde_json::json;

        let Some(fixture) = seed_reserved_managed_ai_prompt("expired-requeue").await? else {
            eprintln!("skipping requeued job expiry refund test: TEST_DATABASE_URL not set");
            return Ok(());
        };

        // A runtime stop requeued the job; nothing came back for it. Dispatch
        // left a `requested` runtime row for the project, and the sweep only
        // expires jobs with no live runtime, so that row is stopped too.
        {
            let connection = fixture.pool.get().await?;
            connection
                .execute(
                    "update runtimes set status = 'stopped' where project_id = $1",
                    &[&fixture.project_id],
                )
                .await?;
            connection
                .execute(
                    "update agent_jobs
                     set status = 'queued',
                         payload = payload || jsonb_build_object(
                             'requeuedAt', (now() - interval '1 second' * $2)::text
                         )
                     where id = $1",
                    &[
                        &fixture.job_id,
                        &((super::REQUEUED_JOB_EXPIRY_SECONDS + 60) as f64),
                    ],
                )
                .await?;
        }

        let _watch = fixture.state.events.watch_project(fixture.project_id);
        let mut credit_events = fixture.state.events.subscribe();
        super::expire_stale_requeued_jobs(
            &fixture.state,
            &mut super::TickConnection::new(&fixture.state.pool),
        )
        .await?;
        assert_eq!(
            crate::tests::queued_credit_signals(&mut credit_events, fixture.project_id),
            1,
            "the refund is signalled once the sweep commits"
        );

        let connection = fixture.pool.get().await?;
        let job = connection
            .query_one(
                "select status, outcome from agent_jobs where id = $1",
                &[&fixture.job_id],
            )
            .await?;
        assert_eq!(job.get::<_, String>("status"), "failed");
        assert_eq!(
            job.get::<_, Option<String>>("outcome").as_deref(),
            Some("expired")
        );
        drop(connection);

        let refund_key = format!("managed-ai-refund:{}", fixture.prompt_id);
        let rows = ledger_rows(&fixture.pool, &fixture.project_id).await?;
        assert_eq!(
            rows.iter()
                .filter(|(reason, delta, key)| reason == "managed_ai_refund"
                    && *delta == fixture.burn_amount
                    && key.as_deref() == Some(refund_key.as_str()))
                .count(),
            1,
            "the reserve is given back once, got {rows:?}"
        );
        let restored_balance = fixture.reserved_balance + fixture.burn_amount;
        assert_eq!(
            credit_balance(&fixture.pool, &fixture.org_id).await?,
            restored_balance
        );
        let prompt = prompt_metadata(&fixture.pool, &fixture.prompt_id).await?;
        assert_eq!(prompt["managedAiUsed"], json!(false));
        assert_eq!(
            daily_prompts_used(&fixture.pool, &fixture.owner_user_id).await?,
            0
        );
        let (run_status, run_metadata) = run_row(&fixture.pool, &fixture.run_id).await?;
        assert_eq!(run_status, "failed");
        assert_eq!(run_metadata["managedAiUsed"], json!(false));
        assert_eq!(
            run_metadata["managedAiCredit"]["refund"]["refundReason"],
            json!("runtime_not_ready")
        );

        // Sweeping again finds nothing to expire and nothing to refund.
        super::expire_stale_requeued_jobs(
            &fixture.state,
            &mut super::TickConnection::new(&fixture.state.pool),
        )
        .await?;
        assert_eq!(
            credit_balance(&fixture.pool, &fixture.org_id).await?,
            restored_balance
        );
        assert_eq!(
            crate::tests::queued_credit_signals(&mut credit_events, fixture.project_id),
            0
        );
        fixture.cleanup().await
    }

    /// Backdate every job of `project_id` past the idle sweep's grace for
    /// platform jobs, as jobs queued before the last sweep ran are.
    async fn age_project_jobs_past_the_stranded_job_grace(
        pool: &crate::config::PgPool,
        project_id: Uuid,
    ) -> anyhow::Result<()> {
        pool.get()
            .await?
            .execute(
                "update agent_jobs
                 set created_at = now() - ($2::bigint + 1) * interval '1 second'
                 where project_id = $1",
                &[&project_id, &super::STRANDED_PLATFORM_JOB_GRACE_SECONDS],
            )
            .await?;
        Ok(())
    }

    /// A stranded platform job that is unpinned after the sweep classified it
    /// (a desktop's stop, or dispatch's unpin from a runtime that is not
    /// ready) may now go to a hosted runtime. The sweep's failing step leaves
    /// it queued, with its reserve, rather than failing it on the stale
    /// classification.
    #[tokio::test]
    async fn stranded_platform_job_unpinned_after_classification_stays_queued() -> anyhow::Result<()>
    {
        use crate::tests_managed_ai_refund::{credit_balance, seed_reserved_managed_ai_prompt};
        use serde_json::json;
        use tokio_postgres::types::Json as PgJson;

        let Some(fixture) =
            seed_reserved_managed_ai_prompt("unpinned-after-classification").await?
        else {
            eprintln!("skipping stranded job reclassification test: TEST_DATABASE_URL not set");
            return Ok(());
        };
        let test_result: anyhow::Result<()> = async {
            let desktop_runtime_id = Uuid::new_v4();
            let mut connection = fixture.pool.get().await?;
            let mut desktop_capabilities = json!({ "agent": true });
            crate::runtime::set_self_hosted_access_attestation(
                desktop_capabilities
                    .as_object_mut()
                    .expect("capabilities object"),
                fixture.owner_user_id,
            );
            connection
                .execute(
                    "insert into runtimes (
                         id, project_id, provider, status, idle_ttl_seconds, last_seen_at,
                         capabilities
                     ) values ($1, $2, 'self-hosted', 'ready', 600, now(), $3)",
                    &[
                        &desktop_runtime_id,
                        &fixture.project_id,
                        &PgJson(desktop_capabilities),
                    ],
                )
                .await?;
            connection
                .execute(
                    "update agent_jobs set target_runtime_id = $2 where id = $1",
                    &[&fixture.job_id, &desktop_runtime_id],
                )
                .await?;
            age_project_jobs_past_the_stranded_job_grace(&fixture.pool, fixture.project_id).await?;

            let stranded: Vec<(Uuid, Option<Uuid>)> =
                super::load_platform_jobs_stranded_on_private_runtimes(&fixture.state, &connection)
                    .await?
                    .into_iter()
                    .filter(|(job_id, _)| *job_id == fixture.job_id)
                    .collect();
            assert_eq!(stranded, vec![(fixture.job_id, Some(desktop_runtime_id))]);

            connection
                .execute(
                    "update agent_jobs set target_runtime_id = null where id = $1",
                    &[&fixture.job_id],
                )
                .await?;
            assert!(
                super::fail_stranded_platform_jobs(&mut connection, &stranded)
                    .await?
                    .is_none(),
                "nothing is failed on a stale classification"
            );
            let status: String = connection
                .query_one(
                    "select status from agent_jobs where id = $1",
                    &[&fixture.job_id],
                )
                .await?
                .get(0);
            assert_eq!(status, "queued");
            assert_eq!(
                credit_balance(&fixture.pool, &fixture.org_id).await?,
                fixture.reserved_balance,
                "the reserve is kept for the hosted runtime's turn"
            );
            Ok(())
        }
        .await;
        let cleanup = fixture.cleanup().await;
        test_result?;
        cleanup
    }

    /// A local-engine turn (crate::claude_code_lane) has no credential, but it
    /// is not Instafy AI: neither stranded-platform query takes it, so it is
    /// never failed with the managed-AI refusal while it waits for its
    /// person's own computer, however long it has been queued.
    #[tokio::test]
    async fn a_lane_turn_is_never_a_stranded_platform_job() -> anyhow::Result<()> {
        use crate::tests_managed_ai_refund::seed_reserved_managed_ai_prompt;
        use serde_json::json;
        use tokio_postgres::types::Json as PgJson;

        let Some(fixture) = seed_reserved_managed_ai_prompt("lane-turn-not-stranded").await? else {
            eprintln!("skipping stranded lane turn test: TEST_DATABASE_URL not set");
            return Ok(());
        };
        let test_result: anyhow::Result<()> = async {
            let desktop = Uuid::new_v4();
            let mut connection = fixture.pool.get().await?;
            let mut capabilities = json!({
                "agent": true,
                "claudeCode": {
                    "version": 2,
                    "ready": true,
                    "logins": { Uuid::new_v4().to_string(): { "ready": true } },
                },
            });
            crate::runtime::set_self_hosted_access_attestation(
                capabilities.as_object_mut().expect("capabilities object"),
                fixture.owner_user_id,
            );
            connection
                .execute(
                    "insert into runtimes (
                         id, project_id, provider, status, idle_ttl_seconds, last_seen_at,
                         capabilities
                     ) values ($1, $2, 'self-hosted', 'ready', 600, now(), $3)",
                    &[&desktop, &fixture.project_id, &PgJson(capabilities)],
                )
                .await?;
            let lane_turn = Uuid::new_v4();
            connection
                .execute(
                    "insert into agent_jobs (
                         id, project_id, intent, status, payload, target_runtime_id, engine,
                         trigger_received_at
                     ) values ($1, $2, 'feature', 'queued', $3, $4, 'claude-code', now())",
                    &[
                        &lane_turn,
                        &fixture.project_id,
                        &PgJson(json!({ "user_id": fixture.owner_user_id.to_string() })),
                        &desktop,
                    ],
                )
                .await?;
            age_project_jobs_past_the_stranded_job_grace(&fixture.pool, fixture.project_id).await?;

            let stranded =
                super::load_platform_jobs_stranded_on_private_runtimes(&fixture.state, &connection)
                    .await?;
            assert!(
                stranded.iter().all(|(job_id, _)| *job_id != lane_turn),
                "{stranded:?}"
            );
            assert!(
                super::fail_stranded_platform_jobs(&mut connection, &[(lane_turn, Some(desktop))])
                    .await?
                    .is_none(),
                "the failing step leaves it too"
            );
            let status: String = connection
                .query_one("select status from agent_jobs where id = $1", &[&lane_turn])
                .await?
                .get(0);
            assert_eq!(status, "queued");
            Ok(())
        }
        .await;
        let cleanup = fixture.cleanup().await;
        test_result?;
        cleanup
    }

    /// A platform AI job queued against a desktop (before dispatch refused
    /// that, or by any path around it) can never start. The periodic idle
    /// sweep fails it with the dispatch refusal's reason, tells its
    /// conversation, and gives back the reserve no model used. Own-key and
    /// terminal jobs on the desktop and platform jobs a hosted runtime can
    /// take stay queued.
    #[tokio::test]
    async fn platform_job_pinned_to_a_private_runtime_fails_and_is_refunded() -> anyhow::Result<()>
    {
        use crate::tests_managed_ai_refund::{
            credit_balance, daily_prompts_used, ledger_rows, prompt_metadata, run_row,
            seed_reserved_managed_ai_prompt,
        };
        use serde_json::json;
        use tokio_postgres::types::Json as PgJson;

        let Some(fixture) = seed_reserved_managed_ai_prompt("pinned-private-platform").await?
        else {
            eprintln!("skipping pinned private platform job test: TEST_DATABASE_URL not set");
            return Ok(());
        };
        let test_result: anyhow::Result<()> = async {
            let desktop_runtime_id = Uuid::new_v4();
            let hosted_runtime_id = Uuid::new_v4();
            let credential_id = Uuid::new_v4();
            let byo_job = Uuid::new_v4();
            let terminal_job = Uuid::new_v4();
            let hosted_job = Uuid::new_v4();
            let unpinned_job = Uuid::new_v4();
            {
                let connection = fixture.pool.get().await?;
                let mut desktop_capabilities = json!({ "agent": true });
                crate::runtime::set_self_hosted_access_attestation(
                    desktop_capabilities
                        .as_object_mut()
                        .expect("capabilities object"),
                    fixture.owner_user_id,
                );
                for (runtime_id, provider, capabilities) in [
                    (desktop_runtime_id, "self-hosted", desktop_capabilities),
                    (hosted_runtime_id, "instafy-cloud", json!({ "agent": true })),
                ] {
                    connection
                        .execute(
                            "insert into runtimes (
                                 id, project_id, provider, status, idle_ttl_seconds,
                                 last_seen_at, capabilities
                             ) values ($1, $2, $3, 'ready', 600, now(), $4)",
                            &[
                                &runtime_id,
                                &fixture.project_id,
                                &provider,
                                &PgJson(capabilities),
                            ],
                        )
                        .await?;
                }
                // The reserved managed prompt's job was queued against the
                // desktop.
                connection
                    .execute(
                        "update agent_jobs set target_runtime_id = $2 where id = $1",
                        &[&fixture.job_id, &desktop_runtime_id],
                    )
                    .await?;
                connection
                    .execute(
                        "insert into user_credentials (
                             id, user_id, kind, label, nonce_b64, ciphertext_b64, metadata
                         ) values ($1, $2, 'openai_api_key', 'Pinned sweep test',
                             'test-nonce', 'test-ciphertext', '{}'::jsonb)",
                        &[&credential_id, &fixture.owner_user_id],
                    )
                    .await?;
                for (job_id, intent, credential, target) in [
                    (
                        byo_job,
                        "feature",
                        Some(credential_id),
                        Some(desktop_runtime_id),
                    ),
                    (
                        terminal_job,
                        "terminal_command",
                        None,
                        Some(desktop_runtime_id),
                    ),
                    (hosted_job, "feature", None, Some(hosted_runtime_id)),
                    (unpinned_job, "feature", None, None),
                ] {
                    connection
                        .execute(
                            "insert into agent_jobs (
                                 id, project_id, status, intent, credential_id,
                                 target_runtime_id, payload
                             ) values ($1, $2, 'queued', $3, $4, $5, $6)",
                            &[
                                &job_id,
                                &fixture.project_id,
                                &intent,
                                &credential,
                                &target,
                                &PgJson(json!({ "user_id": fixture.owner_user_id })),
                            ],
                        )
                        .await?;
                }
            }
            age_project_jobs_past_the_stranded_job_grace(&fixture.pool, fixture.project_id).await?;

            let _watch = fixture.state.events.watch_project(fixture.project_id);
            let mut events = fixture.state.events.subscribe();
            // The controller's 10-second idle sweep, not the step alone.
            crate::runtime::sweep_idle_activity(&fixture.state).await?;

            let connection = fixture.pool.get().await?;
            let job = connection
                .query_one(
                    "select status, outcome, error_message, conversation_id from agent_jobs
                     where id = $1",
                    &[&fixture.job_id],
                )
                .await?;
            assert_eq!(job.get::<_, String>("status"), "failed");
            assert_eq!(
                job.get::<_, Option<String>>("outcome").as_deref(),
                Some("failed")
            );
            assert_eq!(
                job.get::<_, Option<String>>("error_message").as_deref(),
                Some(crate::dispatch::MANAGED_AI_SELF_HOSTED_RUNTIME_MESSAGE)
            );
            let conversation_id: Uuid = job
                .get::<_, Option<Uuid>>("conversation_id")
                .expect("a dispatched job has a conversation");
            for job_id in [byo_job, terminal_job, hosted_job, unpinned_job] {
                let status: String = connection
                    .query_one("select status from agent_jobs where id = $1", &[&job_id])
                    .await?
                    .get(0);
                assert_eq!(status, "queued", "job {job_id} is left for its runtime");
            }
            let notice = connection
                .query_one(
                    "select content, run_id, metadata from conversation_messages
                     where conversation_id = $1 and role = 'assistant'",
                    &[&conversation_id],
                )
                .await?;
            assert_eq!(
                notice.get::<_, String>("content"),
                crate::dispatch::MANAGED_AI_SELF_HOSTED_RUNTIME_MESSAGE
            );
            assert_eq!(
                notice.get::<_, Option<Uuid>>("run_id"),
                Some(fixture.run_id)
            );
            let metadata = notice.get::<_, PgJson<serde_json::Value>>("metadata").0;
            assert_eq!(
                metadata["kind"],
                crate::dispatch::MANAGED_AI_HOSTED_RUNTIME_REQUIRED_CODE
            );
            assert_eq!(metadata["messageType"], "error");
            drop(connection);

            let mut run_failures = 0;
            let mut credit_signals = 0;
            while let Ok(event) = events.try_recv() {
                if event.project_id != Some(fixture.project_id) {
                    continue;
                }
                if event.kind == crate::credits::CREDITS_UPDATED_EVENT {
                    credit_signals += 1;
                }
                if event.kind == "run.completed" && event.run_id == Some(fixture.run_id) {
                    assert_eq!(event.data["finalStatus"], "failed");
                    assert_eq!(
                        event.data["errorMessage"],
                        crate::dispatch::MANAGED_AI_SELF_HOSTED_RUNTIME_MESSAGE
                    );
                    assert_eq!(
                        event.data["failureCode"],
                        crate::dispatch::MANAGED_AI_HOSTED_RUNTIME_REQUIRED_CODE
                    );
                    run_failures += 1;
                }
            }
            assert_eq!(run_failures, 1);
            assert_eq!(credit_signals, 1, "the refund is signalled");

            let refund_key = format!("managed-ai-refund:{}", fixture.prompt_id);
            let rows = ledger_rows(&fixture.pool, &fixture.project_id).await?;
            assert_eq!(
                rows.iter()
                    .filter(|(reason, delta, key)| reason == "managed_ai_refund"
                        && *delta == fixture.burn_amount
                        && key.as_deref() == Some(refund_key.as_str()))
                    .count(),
                1,
                "the reserve is given back once, got {rows:?}"
            );
            let restored_balance = fixture.reserved_balance + fixture.burn_amount;
            assert_eq!(
                credit_balance(&fixture.pool, &fixture.org_id).await?,
                restored_balance
            );
            assert_eq!(
                prompt_metadata(&fixture.pool, &fixture.prompt_id).await?["managedAiUsed"],
                json!(false)
            );
            assert_eq!(
                daily_prompts_used(&fixture.pool, &fixture.owner_user_id).await?,
                0
            );
            let (run_status, _) = run_row(&fixture.pool, &fixture.run_id).await?;
            assert_eq!(run_status, "failed");

            // A second sweep finds nothing more here and refunds nothing twice.
            crate::runtime::sweep_idle_activity(&fixture.state).await?;
            assert_eq!(
                credit_balance(&fixture.pool, &fixture.org_id).await?,
                restored_balance
            );
            Ok(())
        }
        .await;
        let cleanup = fixture.cleanup().await;
        test_result?;
        cleanup
    }

    /// A runtime stop requeues leased jobs as well as queued ones. A job that
    /// was leased may already have done something for the person before the
    /// stop: one with a step that worked keeps its reserve when it expires.
    /// (One that left nothing gets it back: system_turns_tests,
    /// `an_expired_turn_that_left_nothing_gives_its_reserve_back`.)
    #[tokio::test]
    async fn expired_requeued_job_keeps_managed_ai_charge_after_a_lease() -> anyhow::Result<()> {
        use crate::tests_managed_ai_refund::{
            credit_balance, daily_prompts_used, ledger_metadata_by_key, ledger_rows,
            prompt_metadata, run_row, seed_reserved_managed_ai_prompt,
        };
        use serde_json::json;

        let Some(fixture) = seed_reserved_managed_ai_prompt("expired-after-lease").await? else {
            eprintln!("skipping requeued job expiry keep-charge test: TEST_DATABASE_URL not set");
            return Ok(());
        };

        // A runtime leased the job (the lease path bumps lease_attempts), ran
        // a command that worked, then its stop requeued the job; nothing else
        // came back and no live runtime remains for the project.
        {
            let connection = fixture.pool.get().await?;
            connection
                .execute(
                    "insert into conversation_messages
                         (id, conversation_id, project_id, run_id, role, content, metadata)
                     select $2, job.conversation_id, job.project_id, job.run_id, 'assistant',
                            'git status --short', $3
                       from agent_jobs job
                      where job.id = $1",
                    &[
                        &fixture.job_id,
                        &uuid::Uuid::new_v4(),
                        &tokio_postgres::types::Json(json!({
                            "jobId": fixture.job_id.to_string(),
                            "messageType": "command_execution",
                            "details": {
                                "kind": "codex_command_execution",
                                "itemId": "item-1",
                                "status": "completed",
                                "exitCode": 0,
                            },
                        })),
                    ],
                )
                .await?;
            connection
                .execute(
                    "update runtimes set status = 'stopped' where project_id = $1",
                    &[&fixture.project_id],
                )
                .await?;
            connection
                .execute(
                    "update agent_jobs
                     set status = 'queued',
                         lease_attempts = 1,
                         payload = payload || jsonb_build_object(
                             'requeuedAt', (now() - interval '1 second' * $2)::text
                         )
                     where id = $1",
                    &[
                        &fixture.job_id,
                        &((super::REQUEUED_JOB_EXPIRY_SECONDS + 60) as f64),
                    ],
                )
                .await?;
        }

        let _watch = fixture.state.events.watch_project(fixture.project_id);
        let mut credit_events = fixture.state.events.subscribe();
        super::expire_stale_requeued_jobs(
            &fixture.state,
            &mut super::TickConnection::new(&fixture.state.pool),
        )
        .await?;
        assert_eq!(
            crate::tests::queued_credit_signals(&mut credit_events, fixture.project_id),
            0,
            "no refund, no signal"
        );

        let connection = fixture.pool.get().await?;
        let job = connection
            .query_one(
                "select status, outcome from agent_jobs where id = $1",
                &[&fixture.job_id],
            )
            .await?;
        assert_eq!(job.get::<_, String>("status"), "failed");
        assert_eq!(
            job.get::<_, Option<String>>("outcome").as_deref(),
            Some("expired")
        );
        drop(connection);

        let rows = ledger_rows(&fixture.pool, &fixture.project_id).await?;
        assert!(
            rows.iter()
                .all(|(reason, _, _)| reason != "managed_ai_refund"),
            "a job that did something is not refunded on expiry, got {rows:?}"
        );
        assert_eq!(
            credit_balance(&fixture.pool, &fixture.org_id).await?,
            fixture.reserved_balance
        );
        let reserve_metadata = ledger_metadata_by_key(
            &fixture.pool,
            &fixture.project_id,
            &format!("managed-ai-prompt:{}", fixture.prompt_id),
        )
        .await?;
        assert_eq!(reserve_metadata["refunded"], serde_json::Value::Null);
        let prompt = prompt_metadata(&fixture.pool, &fixture.prompt_id).await?;
        assert_eq!(
            prompt["managedAiUsed"],
            json!(true),
            "the daily prompt slot stays consumed"
        );
        assert_eq!(
            daily_prompts_used(&fixture.pool, &fixture.owner_user_id).await?,
            1
        );
        let (run_status, run_metadata) = run_row(&fixture.pool, &fixture.run_id).await?;
        assert_eq!(run_status, "failed");
        assert_eq!(run_metadata["managedAiUsed"], json!(true));
        assert_eq!(
            run_metadata["managedAiCredit"]["refund"],
            serde_json::Value::Null
        );
        fixture.cleanup().await
    }

    /// The heartbeat-timeout sweep asks the provider for an OOM post-mortem
    /// on every stale runtime. With the only pool slot checked out across that
    /// call, every other request stalled until the provider answered.
    #[tokio::test]
    async fn oom_inspection_returns_its_connection_before_waiting_on_the_provider(
    ) -> anyhow::Result<()> {
        use std::sync::Arc;
        use std::time::Duration;

        use axum::Json;
        use serde_json::json;
        use tokio::sync::Notify;

        let pool = crate::tests::require_origin_test_pool_with_max_size(
            "OOM inspection connection hygiene test",
            1,
        )
        .await?;
        let project_id = Uuid::new_v4();
        // The runtime below is deliberately stale, so it matches
        // AUTO_STOP_STALE_RUNTIMES_QUERY; it must not outlive a failed run.
        let fixture = crate::tests::SharedDbFixture {
            projects: vec![project_id],
            ..Default::default()
        };

        crate::tests::with_shared_db_fixture(fixture, async {
            let inspect_reached = Arc::new(Notify::new());
            let inspect_respond = Arc::new(Notify::new());
            let provider_app = axum::Router::new().route(
                "/runtime/inspect",
                axum::routing::post({
                    let inspect_reached = inspect_reached.clone();
                    let inspect_respond = inspect_respond.clone();
                    move || {
                        let inspect_reached = inspect_reached.clone();
                        let inspect_respond = inspect_respond.clone();
                        async move {
                            inspect_reached.notify_one();
                            inspect_respond.notified().await;
                            Json(json!({ "oom_killed": true }))
                        }
                    }
                }),
            );
            let provider_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
            let provider_address = provider_listener.local_addr()?;
            let _provider_server = crate::tests::spawn_aborting(async move {
                axum::serve(provider_listener, provider_app)
                    .await
                    .expect("serve slow OOM inspection provider");
            });

            // Inspection only runs for hosted runtimes; a suffixed id keeps
            // this route separate from the trusted production provider id.
            let provider_id = "instafy_cloud_connection_hygiene_test";
            let runtime_id = Uuid::new_v4();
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
                        "insert into runtimes (
                             id, project_id, provider, status, idle_ttl_seconds, last_seen_at
                         ) values ($1, $2, $3, 'ready', 1, now() - interval '1 hour')",
                        &[&runtime_id, &project_id, &provider_id],
                    )
                    .await?;
            }

            let mut config = crate::tests::build_app_config(
                crate::tests::test_origin_private_key(),
                crate::tests::test_origin_public_key(),
                "oom-inspection-connection-hygiene",
            );
            config.runtime_providers = vec![crate::config::RuntimeProviderConfig {
                id: provider_id.to_string(),
                display_name: "Slow OOM inspection provider".to_string(),
                kind: "test".to_string(),
                owner_org_id: None,
                allowed_org_ids: vec![],
                endpoint: Some(format!("http://{provider_address}")),
                auth_token: None,
                metadata: None,
            }];
            let state = crate::tests::build_test_state(pool.clone(), config);

            // The slow provider is the only route and the default. Neither
            // a missing route nor an outdated endpoint may contact it.
            let lease_id = Uuid::new_v4();
            for (route, registered) in [
                ("instafy_cloud_missing", None),
                (provider_id, Some("http://127.0.0.1:1")),
                (provider_id, Some("")),
            ] {
                tokio::select! {
                    result = super::inspect_runtime_oom_via_provider(
                        &state, route, registered, &project_id, &runtime_id, Some(&lease_id)
                    ) => assert_eq!(result, None),
                    _ = inspect_reached.notified() => panic!("sent inspection to the wrong route"),
                }
            }

            let rows = pool.get().await?.query(
                &format!("select * from ({AUTO_STOP_STALE_RUNTIMES_QUERY}) c where id = $1"),
                &[&runtime_id],
            ).await?;
            assert_eq!(rows.len(), 1);
            let inspection = crate::tests::spawn_aborting({
                let state = state.clone();
                async move { super::stop_stale_candidates(&state, rows).await }
            });
            tokio::time::timeout(Duration::from_secs(5), inspect_reached.notified())
                .await
                .expect("OOM inspection never reached the provider");

            // The provider is paused mid-request. The single pool slot must
            // be free for the rest of the controller while it waits.
            let probe = tokio::time::timeout(Duration::from_secs(2), pool.get())
                .await
                .expect(
                    "OOM inspection kept the only pool connection checked out across the provider call",
                )?;
            probe.query_one("select 1", &[]).await?;
            drop(probe);

            // Only completion is asserted: the post-mortem is best-effort and
            // its parsed value is outside what this test covers.
            inspect_respond.notify_one();
            tokio::time::timeout(Duration::from_secs(5), inspection)
                .await
                .expect("OOM inspection did not finish after the provider answered")??;
            Ok(())
        })
        .await
    }

    /// The post-mortem runs inside the heartbeat-timeout sweep, one stale
    /// runtime after another. A provider that accepts `/runtime/inspect` and
    /// never answers must cost at most `RUNTIME_PROVIDER_INSPECT_TIMEOUT`
    /// ("unknown"), not stall the stop behind it. The paused clock runs the
    /// 15 s bound instantly; no database is used.
    #[tokio::test(start_paused = true)]
    async fn oom_inspection_gives_up_on_a_silent_provider_after_15_seconds() -> anyhow::Result<()> {
        use std::time::Duration;

        use super::RUNTIME_PROVIDER_INSPECT_TIMEOUT;

        let provider = crate::tests::SilentProvider::start("/runtime/inspect").await?;
        // Inspection never touches the database; an unconnected pool suffices.
        let manager = bb8_postgres::PostgresConnectionManager::new_from_stringlike(
            "postgres://postgres:postgres@127.0.0.1:1/postgres",
            crate::config::database_tls(),
        )?;
        let pool = bb8::Pool::builder().max_size(1).build_unchecked(manager);
        let provider_id = "instafy_cloud_inspect_deadline_test";
        let mut config = crate::tests::build_app_config(
            crate::tests::test_origin_private_key(),
            crate::tests::test_origin_public_key(),
            "oom-inspection-deadline",
        );
        config.runtime_providers = vec![crate::config::RuntimeProviderConfig {
            id: provider_id.to_string(),
            display_name: "Silent OOM inspection provider".to_string(),
            kind: "test".to_string(),
            owner_org_id: None,
            allowed_org_ids: vec![],
            endpoint: Some(provider.endpoint.clone()),
            auth_token: None,
            metadata: None,
        }];
        let state = crate::tests::build_test_state(pool, config);

        let started = tokio::time::Instant::now();
        let attribution = super::inspect_runtime_oom_via_provider(
            &state,
            provider_id,
            None,
            &Uuid::new_v4(),
            &Uuid::new_v4(),
            None,
        )
        .await;
        let waited = started.elapsed();

        assert!(
            provider.request_arrived().await,
            "the inspection never reached the provider"
        );
        assert_eq!(attribution, None, "an unanswered post-mortem is unknown");
        assert!(
            waited >= RUNTIME_PROVIDER_INSPECT_TIMEOUT
                && waited < RUNTIME_PROVIDER_INSPECT_TIMEOUT + Duration::from_secs(1),
            "the inspection gave up after {waited:?}"
        );
        Ok(())
    }

    /// A requeue as a stop with `reason` left the turn of `job_id` and
    /// `run_id` `age_seconds` ago: the job queued with its stamp, the run
    /// queued at `requeued` with its interruption.
    async fn requeue_as_a_stop_did(
        connection: &tokio_postgres::Client,
        job_id: Uuid,
        run_id: Uuid,
        reason: &str,
        age_seconds: i64,
    ) -> anyhow::Result<()> {
        connection
            .execute(
                "update agent_jobs
                 set status = 'queued',
                     leased_by_runtime_id = null,
                     payload = payload || jsonb_build_object(
                         'requeuedAt', (now() - interval '1 second' * $2)::text,
                         'requeuedReason', $3::text
                     )
                 where id = $1",
                &[&job_id, &(age_seconds as f64), &reason],
            )
            .await?;
        connection
            .execute(
                "update runs
                 set status = 'queued',
                     progress_stage = 'requeued',
                     metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object(
                         'interruption', jsonb_build_object('reason', $2::text, 'jobId', $3::uuid)
                     )
                 where id = $1",
                &[&run_id, &reason, &job_id],
            )
            .await?;
        Ok(())
    }

    /// Nothing resumed a turn a person's Stop interrupted within 15 minutes:
    /// it fails the way a limit wait gives up. The run fails with
    /// `run.completed`, and the conversation is told why.
    #[tokio::test]
    async fn expired_user_stop_requeue_fails_the_run_with_a_message_and_run_completed(
    ) -> anyhow::Result<()> {
        use crate::tests_managed_ai_refund::seed_reserved_managed_ai_prompt;
        use serde_json::json;
        use tokio_postgres::types::Json as PgJson;

        let Some(fixture) = seed_reserved_managed_ai_prompt("expired-user-stop").await? else {
            eprintln!("skipping interrupted turn expiry test: TEST_DATABASE_URL not set");
            return Ok(());
        };
        let test_result: anyhow::Result<()> = async {
            let connection = fixture.pool.get().await?;
            connection
                .execute(
                    "update runtimes set status = 'stopped' where project_id = $1",
                    &[&fixture.project_id],
                )
                .await?;
            requeue_as_a_stop_did(
                &connection,
                fixture.job_id,
                fixture.run_id,
                "user_stop",
                super::REQUEUED_JOB_EXPIRY_SECONDS + 60,
            )
            .await?;
            let conversation_id: Uuid = connection
                .query_one(
                    "select conversation_id from agent_jobs where id = $1",
                    &[&fixture.job_id],
                )
                .await?
                .get(0);
            drop(connection);

            let _watch = fixture.state.events.watch_project(fixture.project_id);
            let mut events = fixture.state.events.subscribe();
            super::expire_stale_requeued_jobs(
                &fixture.state,
                &mut super::TickConnection::new(&fixture.state.pool),
            )
            .await?;

            let connection = fixture.pool.get().await?;
            let job = connection
                .query_one(
                    "select status, outcome, error_message from agent_jobs where id = $1",
                    &[&fixture.job_id],
                )
                .await?;
            assert_eq!(job.get::<_, String>("status"), "failed");
            assert_eq!(
                job.get::<_, Option<String>>("outcome").as_deref(),
                Some("expired")
            );
            assert_eq!(
                job.get::<_, Option<String>>("error_message").as_deref(),
                Some(super::REQUEUED_JOB_EXPIRED_MESSAGE)
            );
            let run = connection
                .query_one(
                    "select status, last_message, metadata from runs where id = $1",
                    &[&fixture.run_id],
                )
                .await?;
            assert_eq!(run.get::<_, String>("status"), "failed");
            assert_eq!(
                run.get::<_, Option<String>>("last_message").as_deref(),
                Some(super::REQUEUED_JOB_EXPIRED_MESSAGE)
            );
            let run_metadata = run.get::<_, PgJson<serde_json::Value>>("metadata").0;
            assert_eq!(run_metadata["interruption"]["reason"], json!("user_stop"));

            let messages = connection
                .query(
                    "select content, run_id, metadata from conversation_messages
                     where conversation_id = $1 and role = 'assistant'",
                    &[&conversation_id],
                )
                .await?;
            assert_eq!(messages.len(), 1);
            assert_eq!(
                messages[0].get::<_, String>("content"),
                super::REQUEUED_JOB_EXPIRED_MESSAGE
            );
            assert_eq!(
                messages[0].get::<_, Option<Uuid>>("run_id"),
                Some(fixture.run_id)
            );
            let metadata = messages[0]
                .get::<_, PgJson<serde_json::Value>>("metadata")
                .0;
            assert_eq!(metadata["source"], json!("controller"));
            assert_eq!(metadata["kind"], json!(super::INTERRUPTED_RUN_EXPIRED_CODE));
            assert_eq!(metadata["messageType"], json!("error"));
            assert_eq!(metadata["outcome"], json!("failed"));
            assert_eq!(metadata["interruptionReason"], json!("user_stop"));
            assert_eq!(metadata["jobId"], json!(fixture.job_id));
            assert_eq!(metadata["runId"], json!(fixture.run_id));
            drop(connection);

            let mut messages_created = 0;
            let mut run_failures = 0;
            let mut credit_signals = 0;
            while let Ok(event) = events.try_recv() {
                if event.project_id != Some(fixture.project_id) {
                    continue;
                }
                match event.kind.as_str() {
                    "conversation.message_created" => messages_created += 1,
                    crate::credits::CREDITS_UPDATED_EVENT => credit_signals += 1,
                    "run.completed" if event.run_id == Some(fixture.run_id) => {
                        assert_eq!(event.data["finalStatus"], json!("failed"));
                        assert_eq!(event.data["runStatus"], json!("failed"));
                        assert_eq!(event.data["outcome"], json!("expired"));
                        assert_eq!(
                            event.data["failureCode"],
                            json!(super::INTERRUPTED_RUN_EXPIRED_CODE)
                        );
                        assert_eq!(
                            event.data["errorMessage"],
                            json!(super::REQUEUED_JOB_EXPIRED_MESSAGE)
                        );
                        assert_eq!(event.data["run"]["status"], json!("failed"));
                        assert_eq!(
                            event.data["run"]["metadata"]["interruption"]["reason"],
                            json!("user_stop")
                        );
                        run_failures += 1;
                    }
                    _ => {}
                }
            }
            assert_eq!(messages_created, 1);
            assert_eq!(run_failures, 1);
            assert_eq!(credit_signals, 1, "the unused reserve is given back");

            // A second sweep finds nothing to expire, writes nothing and
            // says nothing.
            super::expire_stale_requeued_jobs(
                &fixture.state,
                &mut super::TickConnection::new(&fixture.state.pool),
            )
            .await?;
            let mut repeated = Vec::new();
            while let Ok(event) = events.try_recv() {
                if event.project_id == Some(fixture.project_id) {
                    repeated.push(event.kind);
                }
            }
            assert!(repeated.is_empty(), "{repeated:?}");
            let message_count: i64 = fixture
                .pool
                .get()
                .await?
                .query_one(
                    "select count(*) from conversation_messages
                     where conversation_id = $1 and role = 'assistant'",
                    &[&conversation_id],
                )
                .await?
                .get(0);
            assert_eq!(message_count, 1);
            Ok(())
        }
        .await;
        let cleanup = fixture.cleanup().await;
        test_result?;
        cleanup
    }

    /// A turn queued with its run in `conversation_id` that waits for the
    /// turns of `earlier` (`crate::message_turns`): its job and its run. With
    /// `prompt_id` it is a later turn of that message on Instafy AI, which
    /// shares the message's one reserve. It was queued an hour ago, before
    /// any stop a test backdates.
    async fn queue_a_turn_that_waits_for(
        connection: &tokio_postgres::Client,
        project_id: Uuid,
        conversation_id: Uuid,
        prompt_id: Option<Uuid>,
        earlier: &[Uuid],
    ) -> anyhow::Result<(Uuid, Uuid)> {
        let (job_id, run_id) = (Uuid::new_v4(), Uuid::new_v4());
        connection
            .execute(
                "insert into runs (id, project_id, conversation_id, run_type, status)
                 values ($1, $2, $3, 'prompt', 'queued')",
                &[&run_id, &project_id, &conversation_id],
            )
            .await?;
        connection
            .execute(
                "insert into agent_jobs
                     (id, project_id, run_id, conversation_id, prompt_id, status, payload,
                      after_job_ids, created_at)
                 values ($1, $2, $3, $4, $5, 'queued',
                         case when $5::uuid is null then '{}'::jsonb
                              else jsonb_build_object(
                                       'prompt_id', $5::uuid,
                                       'metadata', jsonb_build_object('managedAiUsed', true))
                         end,
                         nullif($6::uuid[], '{}'),
                         now() - interval '1 hour')",
                &[
                    &job_id,
                    &project_id,
                    &run_id,
                    &conversation_id,
                    &prompt_id,
                    &earlier,
                ],
            )
            .await?;
        Ok((job_id, run_id))
    }

    /// A later turn of a message waits, queued and without a stamp of its
    /// own, for the turns before it. When nothing resumes an interrupted turn
    /// and the expiry gives it up, the turns that waited for it are given up
    /// with it, for the same reason. Left queued, they would start by
    /// themselves whenever a runtime next appeared, after their sender was
    /// told to send the message again. So are the turns that waited for one
    /// of those, as a later message's turn waits for its busy agent's (D61),
    /// but not a turn queued after the stop, which asked again. Each takes
    /// the stamp of the turn it waited for, not that of another
    /// turn the same sweep gives up. A Claude
    /// Code turn that waited for it stays queued for its person's computer,
    /// and queued work that waited for none of them is not the expiry's. Nor
    /// is a turn that waited for it and has ended already, or had started
    /// once.
    #[tokio::test]
    async fn an_expired_turn_takes_the_turns_that_waited_for_it() -> anyhow::Result<()> {
        use crate::tests_managed_ai_refund::{
            credit_balance, ledger_rows, seed_reserved_managed_ai_prompt,
        };
        use serde_json::json;
        use tokio_postgres::types::Json as PgJson;

        let Some(fixture) = seed_reserved_managed_ai_prompt("expired-earlier-turn").await? else {
            eprintln!("skipping waiting turn expiry test: TEST_DATABASE_URL not set");
            return Ok(());
        };
        let test_result: anyhow::Result<()> = async {
            let connection = fixture.pool.get().await?;
            connection
                .execute(
                    "update runtimes set status = 'stopped' where project_id = $1",
                    &[&fixture.project_id],
                )
                .await?;
            let conversation_id: Uuid = connection
                .query_one(
                    "select conversation_id from agent_jobs where id = $1",
                    &[&fixture.job_id],
                )
                .await?
                .get(0);
            // "@a do x, @b do y, @c do z, @claude do w": @b's turn waits for
            // @a's, @c's for both, and the Claude Code agent's for @a's too.
            let (second_job, second_run) = queue_a_turn_that_waits_for(
                &connection,
                fixture.project_id,
                conversation_id,
                Some(fixture.prompt_id),
                &[fixture.job_id],
            )
            .await?;
            let (third_job, third_run) = queue_a_turn_that_waits_for(
                &connection,
                fixture.project_id,
                conversation_id,
                Some(fixture.prompt_id),
                &[fixture.job_id, second_job],
            )
            .await?;
            let (lane_job, lane_run) = queue_a_turn_that_waits_for(
                &connection,
                fixture.project_id,
                conversation_id,
                None,
                &[fixture.job_id],
            )
            .await?;
            connection
                .execute(
                    "update agent_jobs
                     set engine = 'claude-code', trigger_received_at = now()
                     where id = $1",
                    &[&lane_job],
                )
                .await?;
            // A busy agent's turn of a later message, which waits for the
            // turn its agent already had, the interrupted one, and that
            // message's later turn, which waits only for it (D61): given up
            // through it.
            let (busy_part_job, busy_part_run) = queue_a_turn_that_waits_for(
                &connection,
                fixture.project_id,
                conversation_id,
                None,
                &[fixture.job_id],
            )
            .await?;
            let (busy_later_job, busy_later_run) = queue_a_turn_that_waits_for(
                &connection,
                fixture.project_id,
                conversation_id,
                None,
                &[busy_part_job],
            )
            .await?;
            // A busy agent's turn of a message sent after the stop, which
            // waits for the interrupted turn too: that message asked again,
            // so it is not given up, and starts once its wait is over.
            let (sent_after_job, sent_after_run) = queue_a_turn_that_waits_for(
                &connection,
                fixture.project_id,
                conversation_id,
                None,
                &[fixture.job_id],
            )
            .await?;
            connection
                .execute(
                    "update agent_jobs set created_at = now() where id = $1",
                    &[&sent_after_job],
                )
                .await?;
            // Another message's turn, which waits for none of them, and that
            // message's later turn, which waits for it: a wait list of its
            // own, without the interrupted turn in it.
            let (other_job, other_run) = queue_a_turn_that_waits_for(
                &connection,
                fixture.project_id,
                conversation_id,
                None,
                &[],
            )
            .await?;
            let (other_later_job, other_later_run) = queue_a_turn_that_waits_for(
                &connection,
                fixture.project_id,
                conversation_id,
                None,
                &[other_job],
            )
            .await?;
            // A later turn of the message that its person stopped while it
            // waited. It has ended, and is not the expiry's to end again.
            let (stopped_job, stopped_run) = queue_a_turn_that_waits_for(
                &connection,
                fixture.project_id,
                conversation_id,
                None,
                &[fixture.job_id],
            )
            .await?;
            connection
                .execute(
                    "update agent_jobs
                     set status = 'canceled', outcome = 'canceled', completed_at = now()
                     where id = $1",
                    &[&stopped_job],
                )
                .await?;
            connection
                .execute(
                    "update runs set status = 'canceled' where id = $1",
                    &[&stopped_run],
                )
                .await?;
            // A later turn that had started once and is queued again: not a
            // turn that never started. Whatever queued it again decides when
            // it ends.
            let (started_job, started_run) = queue_a_turn_that_waits_for(
                &connection,
                fixture.project_id,
                conversation_id,
                None,
                &[fixture.job_id],
            )
            .await?;
            connection
                .execute(
                    "update agent_jobs set lease_attempts = 1 where id = $1",
                    &[&started_job],
                )
                .await?;
            // A later turn that another sweep failed while it waited, as the
            // stranded-job sweep fails one that can never start. It has ended
            // too.
            let failed_before = "This turn can never start here.";
            let (failed_job, failed_run) = queue_a_turn_that_waits_for(
                &connection,
                fixture.project_id,
                conversation_id,
                None,
                &[fixture.job_id],
            )
            .await?;
            connection
                .execute(
                    "update agent_jobs
                     set status = 'failed', outcome = 'failed', error_message = $2,
                         completed_at = now()
                     where id = $1",
                    &[&failed_job, &failed_before],
                )
                .await?;
            connection
                .execute(
                    "update runs set status = 'failed' where id = $1",
                    &[&failed_run],
                )
                .await?;
            // Another turn the same sweep gives up: an idle stop interrupted it
            // later, and no turn waits for it. A turn that waited takes the
            // stamp of the turn it waited for, not the latest of all the sweep
            // gave up.
            let (idle_job, idle_run) = queue_a_turn_that_waits_for(
                &connection,
                fixture.project_id,
                conversation_id,
                None,
                &[],
            )
            .await?;
            requeue_as_a_stop_did(
                &connection,
                idle_job,
                idle_run,
                "idle",
                super::REQUEUED_JOB_EXPIRY_SECONDS + 30,
            )
            .await?;
            requeue_as_a_stop_did(
                &connection,
                fixture.job_id,
                fixture.run_id,
                "user_stop",
                super::REQUEUED_JOB_EXPIRY_SECONDS + 60,
            )
            .await?;
            drop(connection);

            let _watch = fixture.state.events.watch_project(fixture.project_id);
            let mut events = fixture.state.events.subscribe();
            super::expire_stale_requeued_jobs(
                &fixture.state,
                &mut super::TickConnection::new(&fixture.state.pool),
            )
            .await?;

            let connection = fixture.pool.get().await?;
            for (what, job_id, run_id, reason) in [
                (
                    "the interrupted turn",
                    fixture.job_id,
                    fixture.run_id,
                    "user_stop",
                ),
                (
                    "the turn that waited for it",
                    second_job,
                    second_run,
                    "user_stop",
                ),
                (
                    "the turn that waited for both",
                    third_job,
                    third_run,
                    "user_stop",
                ),
                (
                    "the turn the idle stop interrupted",
                    idle_job,
                    idle_run,
                    "idle",
                ),
                (
                    "a busy agent's turn of a later message",
                    busy_part_job,
                    busy_part_run,
                    "user_stop",
                ),
                (
                    "that message's later turn, which waited only for it",
                    busy_later_job,
                    busy_later_run,
                    "user_stop",
                ),
            ] {
                let job = connection
                    .query_one(
                        "select status, outcome, error_message,
                                completed_at is not null as completed,
                                payload ->> 'requeuedReason' as requeued_reason
                         from agent_jobs where id = $1",
                        &[&job_id],
                    )
                    .await?;
                assert_eq!(job.get::<_, String>("status"), "failed", "{what}");
                assert!(job.get::<_, bool>("completed"), "{what}");
                assert_eq!(
                    job.get::<_, Option<String>>("outcome").as_deref(),
                    Some("expired"),
                    "{what}"
                );
                assert_eq!(
                    job.get::<_, Option<String>>("error_message").as_deref(),
                    Some(super::REQUEUED_JOB_EXPIRED_MESSAGE),
                    "{what}"
                );
                assert_eq!(
                    job.get::<_, Option<String>>("requeued_reason").as_deref(),
                    Some(reason),
                    "{what}"
                );
                let run = connection
                    .query_one(
                        "select status, last_message from runs where id = $1",
                        &[&run_id],
                    )
                    .await?;
                assert_eq!(run.get::<_, String>("status"), "failed", "{what}");
                assert_eq!(
                    run.get::<_, Option<String>>("last_message").as_deref(),
                    Some(super::REQUEUED_JOB_EXPIRED_MESSAGE),
                    "{what}"
                );
                // The conversation is told once, for this turn's own run.
                let messages = connection
                    .query(
                        "select content, metadata from conversation_messages
                         where conversation_id = $1 and role = 'assistant' and run_id = $2",
                        &[&conversation_id, &run_id],
                    )
                    .await?;
                assert_eq!(messages.len(), 1, "{what}");
                assert_eq!(
                    messages[0].get::<_, String>("content"),
                    super::REQUEUED_JOB_EXPIRED_MESSAGE,
                    "{what}"
                );
                let metadata = messages[0]
                    .get::<_, PgJson<serde_json::Value>>("metadata")
                    .0;
                assert_eq!(
                    metadata["kind"],
                    json!(super::INTERRUPTED_RUN_EXPIRED_CODE),
                    "{what}"
                );
                assert_eq!(metadata["interruptionReason"], json!(reason), "{what}");
                assert_eq!(metadata["jobId"], json!(job_id), "{what}");
            }
            for (what, job_id, run_id) in [
                ("the Claude Code turn", lane_job, lane_run),
                (
                    "a busy agent's turn sent after the stop",
                    sent_after_job,
                    sent_after_run,
                ),
                ("another message's turn", other_job, other_run),
                (
                    "another message's later turn",
                    other_later_job,
                    other_later_run,
                ),
                ("the turn that had started once", started_job, started_run),
            ] {
                let left = connection
                    .query_one(
                        "select j.status as job_status, r.status as run_status
                         from agent_jobs j join runs r on r.id = j.run_id
                         where j.id = $1 and r.id = $2",
                        &[&job_id, &run_id],
                    )
                    .await?;
                assert_eq!(left.get::<_, String>("job_status"), "queued", "{what}");
                assert_eq!(left.get::<_, String>("run_status"), "queued", "{what}");
            }
            // The turns that had ended while they waited are as they were
            // left: no second ending, no stamp, and nothing said in the
            // conversation for them.
            for (what, job_id, run_id, status, outcome, error_message) in [
                (
                    "the turn its person stopped",
                    stopped_job,
                    stopped_run,
                    "canceled",
                    "canceled",
                    None,
                ),
                (
                    "the turn another sweep failed",
                    failed_job,
                    failed_run,
                    "failed",
                    "failed",
                    Some(failed_before),
                ),
            ] {
                let ended = connection
                    .query_one(
                        "select j.status as job_status, j.outcome, j.error_message,
                                j.payload ? 'requeuedAt' as stamped,
                                r.status as run_status,
                                (select count(*) from conversation_messages m
                                 where m.conversation_id = j.conversation_id
                                   and m.role = 'assistant'
                                   and m.run_id = r.id) as messages
                         from agent_jobs j join runs r on r.id = j.run_id
                         where j.id = $1 and r.id = $2",
                        &[&job_id, &run_id],
                    )
                    .await?;
                assert_eq!(ended.get::<_, String>("job_status"), status, "{what}");
                assert_eq!(
                    ended.get::<_, Option<String>>("outcome").as_deref(),
                    Some(outcome),
                    "{what}"
                );
                assert_eq!(
                    ended.get::<_, Option<String>>("error_message").as_deref(),
                    error_message,
                    "{what}"
                );
                assert!(!ended.get::<_, bool>("stamped"), "{what}");
                assert_eq!(ended.get::<_, String>("run_status"), status, "{what}");
                assert_eq!(ended.get::<_, i64>("messages"), 0, "{what}");
            }
            drop(connection);

            // The message's one Instafy AI reserve comes back, once: none of
            // its turns answered and none can use it any more.
            let refund_key = format!("managed-ai-refund:{}", fixture.prompt_id);
            let refunds: Vec<i32> = ledger_rows(&fixture.pool, &fixture.project_id)
                .await?
                .into_iter()
                .filter(|(_, _, key)| key.as_deref() == Some(refund_key.as_str()))
                .map(|(_, delta, _)| delta)
                .collect();
            assert_eq!(refunds, vec![fixture.burn_amount]);
            assert_eq!(
                credit_balance(&fixture.pool, &fixture.org_id).await?,
                fixture.reserved_balance + fixture.burn_amount
            );

            let mut failed_runs = Vec::new();
            while let Ok(event) = events.try_recv() {
                if event.project_id == Some(fixture.project_id) && event.kind == "run.completed" {
                    assert_eq!(
                        event.data["failureCode"],
                        json!(super::INTERRUPTED_RUN_EXPIRED_CODE)
                    );
                    failed_runs.push(event.run_id);
                }
            }
            failed_runs.sort();
            let mut expected = vec![
                Some(fixture.run_id),
                Some(second_run),
                Some(third_run),
                Some(idle_run),
                Some(busy_part_run),
                Some(busy_later_run),
            ];
            expected.sort();
            assert_eq!(failed_runs, expected);
            Ok(())
        }
        .await;
        let cleanup = fixture.cleanup().await;
        test_result?;
        cleanup
    }

    /// Queue a follow-up from the owner of `fixture` in `conversation_id`,
    /// queued `age_seconds` ago, the way the send queue stores one.
    async fn queue_a_follow_up(
        fixture: &crate::tests_managed_ai_refund::ReservedManagedAiPrompt,
        conversation_id: Uuid,
        age_seconds: i64,
    ) -> anyhow::Result<Uuid> {
        let entry_id = Uuid::new_v4();
        fixture
            .pool
            .get()
            .await?
            .execute(
                "insert into conversation_send_queue (
                     id, project_id, conversation_id, user_id, status, request, created_at
                 ) values ($1, $2, $3, $4, 'queued', $5, now() - interval '1 second' * $6)",
                &[
                    &entry_id,
                    &fixture.project_id,
                    &conversation_id,
                    &fixture.owner_user_id,
                    &tokio_postgres::types::Json(serde_json::json!({
                        "sessionId": null,
                        "promptText": "And the changelog too",
                        "intent": "feature",
                        "metadata": {
                            "agentSelection": { "active": ["octo"], "mentions": [] }
                        }
                    })),
                    &(age_seconds as f64),
                ],
            )
            .await?;
        Ok(entry_id)
    }

    /// Wait until the send queue has sent `entry_id`: dispatched with a run,
    /// or failed by its dispatch. Return its status.
    async fn wait_until_sent(
        fixture: &crate::tests_managed_ai_refund::ReservedManagedAiPrompt,
        entry_id: Uuid,
    ) -> anyhow::Result<String> {
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(20);
        loop {
            let row = fixture
                .pool
                .get()
                .await?
                .query_one(
                    "select status, dispatched_run_id from conversation_send_queue
                     where id = $1",
                    &[&entry_id],
                )
                .await?;
            let status: String = row.get("status");
            if status == "failed" || row.get::<_, Option<Uuid>>("dispatched_run_id").is_some() {
                return Ok(status);
            }
            anyhow::ensure!(
                tokio::time::Instant::now() < deadline,
                "the send queue never sent {entry_id} ({status})"
            );
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    }

    /// The expiry of a turn a person stopped sends nothing they had queued
    /// behind it, so it cannot start the machine they stopped. A person stops
    /// a machine with Stop or with a takeover of the organization's hosted
    /// slot from the machines panel or a browser session. In the expiry's
    /// transaction those messages fail with a reason their owner sees, so
    /// neither the expiry's drain nor the send-queue recovery sweep (run here
    /// as production runs it every few seconds) sends them. A message queued
    /// after the Stop asks again and goes out. A turn another stop
    /// interrupted holds nothing back, as a limit wait's give-up does.
    #[tokio::test]
    async fn an_expired_user_stop_holds_what_was_queued_behind_it() -> anyhow::Result<()> {
        use crate::tests_managed_ai_refund::{
            seed_reserved_managed_ai_prompt, ReservedManagedAiPrompt,
        };
        use serde_json::json;

        // A space per stop: its label, the stop's reason, and whether what
        // was queued behind the turn it interrupted is held.
        let stops = [
            ("expired-user-stop-queue", "user_stop", true),
            ("expired-takeover-queue", "runtime_limit_takeover", true),
            (
                "expired-browser-takeover-queue",
                "browser_session_runtime_limit_takeover",
                true,
            ),
            ("expired-idle-queue", "idle", false),
        ];
        let mut spaces: Vec<(ReservedManagedAiPrompt, &str, bool)> = Vec::new();
        for (label, reason, held) in stops {
            match seed_reserved_managed_ai_prompt(label).await {
                Ok(Some(space)) => spaces.push((space, reason, held)),
                Ok(None) if spaces.is_empty() => {
                    eprintln!(
                        "skipping interrupted turn queue hold test: TEST_DATABASE_URL not set"
                    );
                    return Ok(());
                }
                other => {
                    for (space, ..) in &spaces {
                        space.cleanup().await?;
                    }
                    other?;
                    anyhow::bail!("the space stopped for {reason} was not seeded");
                }
            }
        }
        let test_result: anyhow::Result<()> = async {
            let stopped_ago = super::REQUEUED_JOB_EXPIRY_SECONDS + 60;
            // Each space with its conversation and the follow-up its owner
            // queued before the stop.
            let mut queued_before_the_stop = Vec::new();
            for (space, reason, held) in &spaces {
                let connection = space.pool.get().await?;
                connection
                    .execute(
                        "update runtimes set status = 'stopped' where project_id = $1",
                        &[&space.project_id],
                    )
                    .await?;
                requeue_as_a_stop_did(&connection, space.job_id, space.run_id, reason, stopped_ago)
                    .await?;
                let conversation_id: Uuid = connection
                    .query_one(
                        "select conversation_id from agent_jobs where id = $1",
                        &[&space.job_id],
                    )
                    .await?
                    .get(0);
                drop(connection);
                let entry = queue_a_follow_up(space, conversation_id, stopped_ago + 60).await?;
                queued_before_the_stop.push((space, *reason, *held, conversation_id, entry));
            }
            let (stopped, _, _, stopped_conversation, _) = queued_before_the_stop[0];
            let asked_again = queue_a_follow_up(stopped, stopped_conversation, 60).await?;

            let mut events = stopped.state.events.subscribe();
            super::expire_stale_requeued_jobs(
                &stopped.state,
                &mut super::TickConnection::new(&stopped.state.pool),
            )
            .await?;
            for (space, reason, ..) in &queued_before_the_stop {
                let status: String = space
                    .pool
                    .get()
                    .await?
                    .query_one(
                        "select status from agent_jobs where id = $1",
                        &[&space.job_id],
                    )
                    .await?
                    .get(0);
                assert_eq!(status, "failed", "{reason}");
            }
            let mut announcements = Vec::new();
            while let Ok(event) = events.try_recv() {
                if event.kind == "conversation.sendQueue" {
                    announcements.push(event);
                }
            }

            let mut cursor = None;
            loop {
                cursor = crate::send_queue::recover_send_queue_batch(&stopped.state, cursor)
                    .await
                    .map_err(|(status, body)| {
                        anyhow::anyhow!("send-queue recovery: {status} {}", body.0.message)
                    })?;
                if cursor.is_none() {
                    break;
                }
            }
            for (space, reason, held, conversation_id, entry) in &queued_before_the_stop {
                if !held {
                    assert_eq!(
                        wait_until_sent(space, *entry).await?,
                        "dispatched",
                        "{reason}"
                    );
                    continue;
                }
                let row = space
                    .pool
                    .get()
                    .await?
                    .query_one(
                        "select status, error_message, dispatched_at, dispatched_run_id
                         from conversation_send_queue where id = $1",
                        &[entry],
                    )
                    .await?;
                assert_eq!(row.get::<_, String>("status"), "failed", "{reason}");
                assert_eq!(
                    row.get::<_, Option<String>>("error_message").as_deref(),
                    Some(super::HELD_BEHIND_A_STOPPED_TURN_MESSAGE),
                    "{reason}"
                );
                assert_eq!(
                    row.get::<_, Option<chrono::DateTime<Utc>>>("dispatched_at"),
                    None,
                    "nothing ever claimed what was queued before {reason}"
                );
                assert_eq!(
                    row.get::<_, Option<Uuid>>("dispatched_run_id"),
                    None,
                    "{reason}"
                );
                // Its owner hears that it was not sent, and why.
                let announced = announcements
                    .iter()
                    .filter(|event| event.data["entry"]["id"] == json!(entry))
                    .collect::<Vec<_>>();
                assert_eq!(announced.len(), 1, "{reason}: {announced:?}");
                let announcement = announced[0];
                assert_eq!(announcement.data["action"], json!("failed"));
                assert_eq!(announcement.data["entry"]["status"], json!("failed"));
                assert_eq!(
                    announcement.data["entry"]["errorMessage"],
                    json!(super::HELD_BEHIND_A_STOPPED_TURN_MESSAGE)
                );
                assert_eq!(announcement.target_user_id, Some(space.owner_user_id));
                assert_eq!(announcement.conversation_id, Some(*conversation_id));
            }
            assert_eq!(wait_until_sent(stopped, asked_again).await?, "dispatched");
            Ok(())
        }
        .await;
        let mut cleanups = Vec::new();
        for (space, ..) in &spaces {
            cleanups.push(space.cleanup().await);
        }
        test_result?;
        cleanups.into_iter().collect()
    }

    /// The idle sweep's stop (`auto_stop_idle_hosted_runtimes`). Its
    /// candidate query passes over a runtime with a leased job, and the stop
    /// spares one whose lease is live, so it requeues a running turn only
    /// once that turn's lease has lapsed. The test makes the stop the sweep
    /// makes, with the sweep's options, on such a runtime.
    #[tokio::test]
    async fn an_idle_stop_marks_the_turn_it_requeues() -> anyhow::Result<()> {
        use crate::runtime::run_interruptions::db_tests::{RunningTurn, RuntimeShape};

        let pool = crate::tests::require_origin_test_pool("idle stop interruption test").await?;
        let project_id = Uuid::new_v4();
        let fixture = crate::tests::SharedDbFixture {
            projects: vec![project_id],
            ..Default::default()
        };
        crate::tests::with_shared_db_fixture(fixture, async {
            let turn = RunningTurn::start(
                pool.clone(),
                project_id,
                RuntimeShape::Hosted,
                axum::http::StatusCode::NO_CONTENT,
            )
            .await?;
            turn.let_the_runtime_go_quiet().await?;

            let stopped = super::stop_runtime_safely(
                &turn.state,
                &turn.runtime_id,
                super::StopOptions {
                    source: "idle_stop",
                    reason: Some("idle".to_string()),
                    skip_if_active_jobs: true,
                    require_idle_timeout: false,
                    allow_cleanup_pending_release: false,
                    expected_identity: None,
                },
            )
            .await
            .map_err(|(status, body)| anyhow::anyhow!("idle stop: {status} {}", body.0.message))?;
            assert!(stopped.outcome.status_changed);

            turn.assert_interrupted("idle").await?;
            turn.assert_resumed_by_a_lease().await
        })
        .await
    }

    /// The heartbeat-timeout sweep stops a runtime that stopped answering in
    /// the middle of a turn.
    #[tokio::test]
    async fn a_heartbeat_timeout_marks_the_turn_it_requeues() -> anyhow::Result<()> {
        use crate::runtime::run_interruptions::db_tests::{RunningTurn, RuntimeShape};

        let pool =
            crate::tests::require_origin_test_pool("heartbeat timeout interruption test").await?;
        let project_id = Uuid::new_v4();
        let fixture = crate::tests::SharedDbFixture {
            projects: vec![project_id],
            ..Default::default()
        };
        crate::tests::with_shared_db_fixture(fixture, async {
            let turn = RunningTurn::start(
                pool.clone(),
                project_id,
                RuntimeShape::Hosted,
                axum::http::StatusCode::NO_CONTENT,
            )
            .await?;
            turn.let_the_runtime_go_quiet().await?;

            super::auto_stop_stale_runtimes(
                &turn.state,
                &mut super::TickConnection::new(&turn.state.pool),
            )
            .await?;

            assert_eq!(turn.releases(), 1);
            turn.assert_interrupted("heartbeat_timeout").await?;
            turn.assert_resumed_by_a_lease().await
        })
        .await
    }

    /// The hosted-runtime billing sweep stops a runtime whose organization
    /// ran out of credits mid-turn (`stop_runtime_for_credit_exhaustion`,
    /// what the sweep calls once a burn is refused). Like every platform
    /// stop it publishes one `runtime.stopped` once the stop is done, and no
    /// announcement of the turn.
    #[tokio::test]
    async fn a_credit_exhaustion_stop_marks_the_turn_it_requeues() -> anyhow::Result<()> {
        use crate::runtime::run_interruptions::db_tests::{drain, RunningTurn, RuntimeShape};
        use serde_json::json;

        let pool = crate::tests::require_origin_test_pool("credit stop interruption test").await?;
        let project_id = Uuid::new_v4();
        let fixture = crate::tests::SharedDbFixture {
            projects: vec![project_id],
            ..Default::default()
        };
        crate::tests::with_shared_db_fixture(fixture, async {
            let turn = RunningTurn::start(
                pool.clone(),
                project_id,
                RuntimeShape::Hosted,
                axum::http::StatusCode::NO_CONTENT,
            )
            .await?;

            let mut events = turn.state.events.subscribe();
            super::stop_runtime_for_credit_exhaustion(
                &turn.state,
                turn.runtime_id,
                turn.project_id,
                crate::runtime::run_interruptions::db_tests::PROVIDER_ID,
                turn.runtime_lease_id,
            )
            .await?;

            assert_eq!(turn.releases(), 1);
            turn.assert_interrupted("credits_exhausted").await?;
            let published = drain(&mut events);
            let stopped: Vec<_> = published
                .iter()
                .filter(|event| event.kind == "runtime.stopped")
                .collect();
            assert_eq!(stopped.len(), 1, "{published:?}");
            assert_eq!(
                stopped[0].data,
                json!({
                    "runtimeId": turn.runtime_id,
                    "status": "stopped",
                    "reason": "credits_exhausted",
                    "source": "credit_billing",
                })
            );
            assert!(
                !published.iter().any(|event| event.kind == "run.progress"),
                "{published:?}"
            );
            turn.assert_resumed_by_a_lease().await
        })
        .await
    }

    /// A person's Stop of a machine that has run for hours leaves it
    /// `requested`, unseen, on a `cleanup_pending` lease launched hours ago,
    /// while the stop's provider release runs (here a release that failed,
    /// which leaves the same quarantine). The launch-timeout sweep leaves
    /// that release to the stop: on Oct 10 it stopped such a runtime again
    /// 8 seconds after a Stop, as a `launch_timeout` it would also have
    /// published and filed a bug report for. It still retries a quarantine
    /// older than the release could run (the tests below).
    #[tokio::test]
    async fn the_launch_timeout_sweep_leaves_a_fresh_stop_quarantine_alone() -> anyhow::Result<()> {
        use crate::runtime::run_interruptions::db_tests::{drain, RunningTurn, RuntimeShape};

        let pool =
            crate::tests::require_origin_test_pool("launch timeout after a stop test").await?;
        let project_id = Uuid::new_v4();
        let fixture = crate::tests::SharedDbFixture {
            projects: vec![project_id],
            ..Default::default()
        };
        crate::tests::with_shared_db_fixture(fixture, async {
            let turn = RunningTurn::start(
                pool.clone(),
                project_id,
                RuntimeShape::Hosted,
                axum::http::StatusCode::INTERNAL_SERVER_ERROR,
            )
            .await?;
            turn.pool
                .get()
                .await?
                .execute(
                    "update runtime_leases
                     set requested_at = now() - interval '2 hours',
                         launched_at = now() - interval '2 hours'
                     where id = $1",
                    &[&turn.runtime_lease_id],
                )
                .await?;
            let (status, body) = turn.stop("user_stop").await?;
            assert_eq!(status, axum::http::StatusCode::BAD_GATEWAY, "{body}");
            assert_eq!(turn.releases(), 1);
            let mut events = turn.state.events.subscribe();

            super::auto_stop_stuck_requested_runtimes(
                &turn.state,
                &mut super::TickConnection::new(&turn.state.pool),
            )
            .await?;

            assert_eq!(turn.releases(), 1, "the sweep released the machine again");
            let published = drain(&mut events);
            assert!(
                !published
                    .iter()
                    .any(|event| event.kind == "runtime.stopped"),
                "{published:?}"
            );
            let connection = turn.pool.get().await?;
            let runtime = connection
                .query_one(
                    "select r.status, r.active_lease_id, rl.status as lease_status
                     from runtimes r join runtime_leases rl on rl.id = r.active_lease_id
                     where r.id = $1",
                    &[&turn.runtime_id],
                )
                .await?;
            assert_eq!(runtime.get::<_, String>("status"), "requested");
            assert_eq!(
                runtime.get::<_, Option<Uuid>>("active_lease_id"),
                Some(turn.runtime_lease_id)
            );
            assert_eq!(runtime.get::<_, String>("lease_status"), "cleanup_pending");
            let launch_timeouts: i64 = connection
                .query_one(
                    "select count(*) from runtime_events
                     where runtime_id = $1
                       and kind = 'provider_release_cleanup_pending'
                       and data ->> 'source' = 'launch_timeout'",
                    &[&turn.runtime_id],
                )
                .await?
                .get(0);
            assert_eq!(launch_timeouts, 0);
            Ok(())
        })
        .await
    }

    /// A person's Stop of a turn on a machine that has run for two hours,
    /// while the provider fails every release: the stop answers 502 and
    /// leaves its quarantine, which is then `quarantined_seconds` old when
    /// the provider starts releasing again.
    async fn quarantine_a_persons_stop(
        turn: &crate::runtime::run_interruptions::db_tests::RunningTurn,
        quarantined_seconds: i64,
    ) -> anyhow::Result<()> {
        use axum::http::StatusCode;

        turn.pool
            .get()
            .await?
            .execute(
                "update runtime_leases
                 set requested_at = now() - interval '2 hours',
                     launched_at = now() - interval '2 hours'
                 where id = $1",
                &[&turn.runtime_lease_id],
            )
            .await?;
        turn.answer_releases_with(StatusCode::INTERNAL_SERVER_ERROR);
        let (status, body) = turn.stop("user_stop").await?;
        assert_eq!(status, StatusCode::BAD_GATEWAY, "{body}");
        assert_eq!(turn.releases(), 1);
        age_quarantine(turn, quarantined_seconds).await?;
        turn.answer_releases_with(StatusCode::NO_CONTENT);
        Ok(())
    }

    async fn age_quarantine(
        turn: &crate::runtime::run_interruptions::db_tests::RunningTurn,
        quarantined_seconds: i64,
    ) -> anyhow::Result<()> {
        // The lease's last change dates the quarantine. Its trigger stamps
        // every update with the current time, so this one runs without it,
        // in a transaction no other session sees the trigger off in.
        let mut connection = turn.pool.get().await?;
        let transaction = connection.transaction().await?;
        transaction
            .batch_execute(
                "alter table runtime_leases disable trigger set_runtime_leases_updated_at",
            )
            .await?;
        transaction
            .execute(
                "update runtime_leases
                 set requested_at = now() - interval '2 hours',
                     launched_at = now() - interval '2 hours',
                     updated_at = now() - ($2::bigint * interval '1 second')
                 where id = $1 and status = 'cleanup_pending'",
                &[&turn.runtime_lease_id, &quarantined_seconds],
            )
            .await?;
        transaction
            .batch_execute(
                "alter table runtime_leases enable trigger set_runtime_leases_updated_at",
            )
            .await?;
        transaction.commit().await?;
        Ok(())
    }

    /// The clean-up reads its list of runtimes that are off, then stops each.
    /// One that was started in between is not off any more, and its stop now
    /// leaves it alone, where it ended that start.
    #[tokio::test]
    async fn the_clean_up_leaves_a_runtime_started_since_it_read_its_list() -> anyhow::Result<()> {
        use crate::runtime::run_interruptions::db_tests::{RunningTurn, RuntimeShape};

        let pool = crate::tests::require_origin_test_pool("clean-up after a start test").await?;
        let project_id = Uuid::new_v4();
        let fixture = crate::tests::SharedDbFixture {
            projects: vec![project_id],
            ..Default::default()
        };
        crate::tests::with_shared_db_fixture(fixture, async {
            let turn = RunningTurn::start(
                pool.clone(),
                project_id,
                RuntimeShape::Hosted,
                StatusCode::NO_CONTENT,
            )
            .await?;
            let before = runtime_and_lease_status(&turn).await?;

            let stopped = super::stop_runtime_safely(
                &turn.state,
                &turn.runtime_id,
                super::StopOptions {
                    source: super::TERMINAL_RUNTIME_CLEANUP_SOURCE,
                    reason: Some(super::TERMINAL_RUNTIME_CLEANUP_SOURCE.to_string()),
                    skip_if_active_jobs: false,
                    require_idle_timeout: false,
                    allow_cleanup_pending_release: false,
                    expected_identity: None,
                },
            )
            .await
            .map_err(|(status, body)| anyhow::anyhow!("{status}: {}", body.0.message))?;

            assert_eq!(
                stopped.outcome.skip_reason.as_deref(),
                Some("started_since")
            );
            assert_eq!(turn.releases(), 0);
            assert_eq!(runtime_and_lease_status(&turn).await?, before);
            Ok(())
        })
        .await
    }

    /// The runtime's status and its lease's.
    async fn runtime_and_lease_status(
        turn: &crate::runtime::run_interruptions::db_tests::RunningTurn,
    ) -> anyhow::Result<(String, String)> {
        let row = turn
            .pool
            .get()
            .await?
            .query_one(
                "select r.status, rl.status as lease_status
                 from runtimes r, runtime_leases rl
                 where r.id = $1 and rl.id = $2",
                &[&turn.runtime_id, &turn.runtime_lease_id],
            )
            .await?;
        Ok((row.get("status"), row.get("lease_status")))
    }

    /// A retry of a failed release finishes the original platform stop. A
    /// launch-timeout announcement wakes Studio, and a launch wait restarts
    /// the machine even with every tab closed.
    #[tokio::test]
    async fn a_platform_stop_holds_after_the_launch_timeout_sweep_retries_its_release(
    ) -> anyhow::Result<()> {
        use crate::runtime::run_interruptions::db_tests::{drain, RunningTurn, RuntimeShape};

        let pool = crate::tests::require_origin_test_pool("platform stop retry").await?;
        for (reason, source) in [
            ("oom_killed", "heartbeat_timeout"),
            ("credits_exhausted", "credit_billing"),
            ("idle", "idle_stop"),
        ] {
            let project_id = Uuid::new_v4();
            let fixture = crate::tests::SharedDbFixture {
                projects: vec![project_id],
                ..Default::default()
            };
            crate::tests::with_shared_db_fixture(fixture, async {
                let turn = RunningTurn::start(
                    pool.clone(),
                    project_id,
                    RuntimeShape::Hosted,
                    StatusCode::INTERNAL_SERVER_ERROR,
                )
                .await?;
                turn.let_the_runtime_go_quiet().await?;
                let failure = super::stop_runtime_safely(
                    &turn.state,
                    &turn.runtime_id,
                    super::StopOptions {
                        source,
                        reason: Some(reason.to_string()),
                        skip_if_active_jobs: source != "credit_billing",
                        require_idle_timeout: source == "heartbeat_timeout",
                        allow_cleanup_pending_release: false,
                        expected_identity: None,
                    },
                )
                .await
                .expect_err("the provider refused the first release");
                assert_eq!(failure.0, StatusCode::BAD_GATEWAY);
                assert_eq!(turn.releases_of(turn.runtime_id), 1);
                let interrupted = turn.assert_interrupted(reason).await?;

                age_quarantine(&turn, 5 * 60).await?;
                // Two sweeps see the same old quarantine. A retry updates
                // the runtime even when the provider fails again.
                let observed = super::StopObservation::LaunchTimeout {
                    cleanup: true,
                    updated_at: pool
                        .get()
                        .await?
                        .query_one(
                            "select updated_at from runtimes where id = $1",
                            &[&turn.runtime_id],
                        )
                        .await?
                        .get(0),
                };
                super::auto_stop_stuck_requested_runtimes(
                    &turn.state,
                    &mut super::TickConnection::new(&turn.state.pool),
                )
                .await?;
                assert_eq!(turn.releases_of(turn.runtime_id), 2);
                let stale = super::stop_if_unchanged(
                    &turn.state,
                    &turn.runtime_id,
                    super::StopOptions {
                        source: "launch_timeout",
                        reason: Some(reason.to_string()),
                        skip_if_active_jobs: true,
                        require_idle_timeout: false,
                        allow_cleanup_pending_release: false,
                        expected_identity: Some(super::RuntimeIdentityExpectation {
                            project_id: Some(project_id),
                            provider: None,
                            display_name: None,
                            lease_id: Some(turn.runtime_lease_id),
                        }),
                    },
                    observed,
                )
                .await
                .map_err(|(status, _)| anyhow::anyhow!("stale retry: {status}"))?;
                assert_eq!(stale.outcome.skip_reason.as_deref(), Some("launch_changed"));
                assert_eq!(turn.releases_of(turn.runtime_id), 2);
                // A fresh sweep can still free the slot promptly.
                turn.answer_releases_with(StatusCode::NO_CONTENT);
                let mut events = turn.state.events.subscribe();
                super::auto_stop_stuck_requested_runtimes(
                    &turn.state,
                    &mut super::TickConnection::new(&turn.state.pool),
                )
                .await?;

                assert_eq!(turn.releases_of(turn.runtime_id), 3);
                assert_eq!(
                    runtime_and_lease_status(&turn).await?,
                    ("stopped".to_string(), "released".to_string())
                );
                assert_eq!(turn.assert_interrupted(reason).await?, interrupted);
                let waiting: bool = pool
                    .get()
                    .await?
                    .query_one(
                        "select exists(select 1 from hosted_runtime_limit_waits where project_id = $1)",
                        &[&project_id],
                    )
                    .await?
                    .get(0);
                let published: Vec<_> = drain(&mut events)
                    .into_iter()
                    .filter(|event| event.project_id == Some(project_id))
                    .collect();
                let stopped: Vec<_> = published
                    .iter()
                    .filter(|event| event.kind == "runtime.stopped")
                    .collect();
                assert_eq!(stopped.len(), 1, "{published:?}");
                assert_eq!(
                    (stopped[0].data["reason"].as_str(), waiting),
                    (Some(reason), false),
                    "{published:?}"
                );
                assert!(!published
                    .iter()
                    .any(|event| event.kind.starts_with("telemetry.system_issue")));
                Ok(())
            })
            .await?;
        }
        Ok(())
    }

    /// A stop's quarantine is the stop's for as long as its provider release
    /// can run, not for a whole launch timeout: the quarantined runtime holds
    /// one of the organization's hosted slots, which another space may be
    /// waiting for. Five minutes after a release that failed, the sweep
    /// releases the machine again.
    #[tokio::test]
    async fn the_launch_timeout_sweep_retries_a_stop_quarantine_once_its_release_is_over(
    ) -> anyhow::Result<()> {
        use crate::runtime::run_interruptions::db_tests::{RunningTurn, RuntimeShape};

        let quarantined_seconds = 5 * 60;
        assert!(quarantined_seconds > super::QUARANTINE_RELEASE_GRACE_SECONDS);
        assert!(quarantined_seconds < super::REQUESTED_RUNTIME_LAUNCH_TIMEOUT_SECONDS);
        let pool = crate::tests::require_origin_test_pool("stop quarantine retry test").await?;
        let project_id = Uuid::new_v4();
        let fixture = crate::tests::SharedDbFixture {
            projects: vec![project_id],
            ..Default::default()
        };
        crate::tests::with_shared_db_fixture(fixture, async {
            let turn = RunningTurn::start(
                pool.clone(),
                project_id,
                RuntimeShape::Hosted,
                axum::http::StatusCode::NO_CONTENT,
            )
            .await?;
            quarantine_a_persons_stop(&turn, quarantined_seconds).await?;

            super::auto_stop_stuck_requested_runtimes(
                &turn.state,
                &mut super::TickConnection::new(&turn.state.pool),
            )
            .await?;

            assert_eq!(turn.releases(), 2, "the sweep left the failed release");
            assert_eq!(
                runtime_and_lease_status(&turn).await?,
                ("stopped".to_string(), "released".to_string())
            );
            Ok(())
        })
        .await
    }

    /// The sweep's retry of a person's stop finishes that stop, not a launch
    /// that timed out: the runtime stops under the person's reason, and
    /// `runtime.stopped` carries it as the stop's own did when it committed.
    /// As a `launch_timeout` it was an unexpected loss to a tab that still
    /// had the machine as its last ready one, which started the machine the
    /// person had stopped again, and it filed a launch-timeout bug report.
    #[tokio::test]
    async fn the_launch_timeout_sweep_finishes_a_persons_stop_as_that_stop() -> anyhow::Result<()> {
        use crate::runtime::run_interruptions::db_tests::{
            assert_runtime_stopped, drain, RunningTurn, RuntimeShape,
        };

        let pool = crate::tests::require_origin_test_pool("stop quarantine finish test").await?;
        let project_id = Uuid::new_v4();
        let fixture = crate::tests::SharedDbFixture {
            projects: vec![project_id],
            ..Default::default()
        };
        crate::tests::with_shared_db_fixture(fixture, async {
            let turn = RunningTurn::start(
                pool.clone(),
                project_id,
                RuntimeShape::Hosted,
                axum::http::StatusCode::NO_CONTENT,
            )
            .await?;
            quarantine_a_persons_stop(&turn, 20 * 60).await?;
            let mut events = turn.state.events.subscribe();

            super::auto_stop_stuck_requested_runtimes(
                &turn.state,
                &mut super::TickConnection::new(&turn.state.pool),
            )
            .await?;

            assert_eq!(turn.releases(), 2);
            assert_eq!(
                runtime_and_lease_status(&turn).await?,
                ("stopped".to_string(), "released".to_string())
            );
            let published: Vec<_> = drain(&mut events)
                .into_iter()
                .filter(|event| event.project_id == Some(turn.project_id))
                .collect();
            let stopped: Vec<_> = published
                .iter()
                .filter(|event| event.kind == "runtime.stopped")
                .collect();
            assert_eq!(stopped.len(), 1, "{published:?}");
            assert_runtime_stopped(stopped[0], &turn, "user_stop", "launch_timeout");
            assert!(
                !published
                    .iter()
                    .any(|event| event.kind.starts_with("telemetry.system_issue")),
                "{published:?}"
            );
            let reasons: Vec<Option<String>> = turn
                .pool
                .get()
                .await?
                .query(
                    "select data ->> 'reason' from runtime_events
                     where runtime_id = $1
                       and kind in ('provider_release_cleanup_pending', 'stopped')
                     order by created_at",
                    &[&turn.runtime_id],
                )
                .await?
                .iter()
                .map(|row| row.get(0))
                .collect();
            // The stop's quarantine, the sweep's, and the stop.
            assert_eq!(
                reasons,
                vec![Some("user_stop".to_string()); 3],
                "{reasons:?}"
            );
            Ok(())
        })
        .await
    }

    /// The machine's own `agent_shutdown`, sent while a person's stop waits
    /// on its release, does not take that stop over: the sweep still finishes
    /// it as the person's, and the turn stays interrupted by it.
    #[tokio::test]
    async fn the_launch_timeout_sweep_finishes_a_persons_stop_after_the_agents_own_shutdown(
    ) -> anyhow::Result<()> {
        use crate::runtime::run_interruptions::db_tests::{
            assert_runtime_stopped, drain, RunningTurn, RuntimeShape,
        };
        use axum::http::StatusCode;

        let pool =
            crate::tests::require_origin_test_pool("stop kept through shutdown sweep test").await?;
        let project_id = Uuid::new_v4();
        let fixture = crate::tests::SharedDbFixture {
            projects: vec![project_id],
            ..Default::default()
        };
        crate::tests::with_shared_db_fixture(fixture, async {
            let turn = RunningTurn::start(
                pool.clone(),
                project_id,
                RuntimeShape::Hosted,
                StatusCode::NO_CONTENT,
            )
            .await?;
            quarantine_a_persons_stop(&turn, 20 * 60).await?;
            // The agent's stop leaves the release to the stop already
            // running one.
            let (status, body) = turn.stop("agent_shutdown").await?;
            assert_eq!(status, StatusCode::OK, "{body}");
            assert_eq!(body["skip_reason"], "release_in_progress", "{body}");
            assert_eq!(turn.releases(), 1);
            let mut events = turn.state.events.subscribe();

            super::auto_stop_stuck_requested_runtimes(
                &turn.state,
                &mut super::TickConnection::new(&turn.state.pool),
            )
            .await?;

            assert_eq!(
                runtime_and_lease_status(&turn).await?,
                ("stopped".to_string(), "released".to_string())
            );
            let stopped: Vec<_> = drain(&mut events)
                .into_iter()
                .filter(|event| {
                    event.project_id == Some(turn.project_id) && event.kind == "runtime.stopped"
                })
                .collect();
            assert_eq!(stopped.len(), 1, "{stopped:?}");
            assert_runtime_stopped(&stopped[0], &turn, "user_stop", "launch_timeout");
            turn.assert_interrupted("user_stop").await?;
            Ok(())
        })
        .await
    }

    /// A runtime whose heartbeat stopped long ago is the heartbeat-timeout
    /// sweep's to stop in a deleted space too when it holds no lease
    /// generation, as a Desktop or self-hosted runtime does: the delete's own
    /// stop may have missed it. One that holds a lease generation is left to
    /// the deleted-space step.
    #[tokio::test]
    async fn stale_runtime_selector_leaves_deleted_spaces_leased_runtimes_alone(
    ) -> anyhow::Result<()> {
        let pool =
            crate::tests::require_origin_test_pool("stale runtime selector deleted test").await?;
        let mut connection = pool.get().await?;
        let transaction = connection.transaction().await?;
        let mut runtimes = Vec::new();
        for (status, leased) in [("active", false), ("deleted", false), ("deleted", true)] {
            let project_id = Uuid::new_v4();
            let runtime_id = Uuid::new_v4();
            transaction
                .execute(
                    "insert into projects (id, project_type, status)
                     values ($1, 'customer', $2)",
                    &[&project_id, &status],
                )
                .await?;
            transaction
                .execute(
                    "insert into runtimes (
                         id, project_id, provider, status, idle_ttl_seconds, last_seen_at
                     ) values ($1, $2, 'self-hosted', 'ready', 1, now() - interval '1 hour')",
                    &[&runtime_id, &project_id],
                )
                .await?;
            if leased {
                let lease_id = Uuid::new_v4();
                transaction
                    .execute(
                        "insert into runtime_leases
                            (id, project_id, runtime_id, status, requested_at, launched_at)
                         values ($1, $2, $3, 'active', now(), now())",
                        &[&lease_id, &project_id, &runtime_id],
                    )
                    .await?;
                transaction
                    .execute(
                        "update runtimes set active_lease_id = $2 where id = $1",
                        &[&runtime_id, &lease_id],
                    )
                    .await?;
            }
            runtimes.push(runtime_id);
        }

        let mut selected: Vec<Uuid> = transaction
            .query(AUTO_STOP_STALE_RUNTIMES_QUERY, &[])
            .await?
            .into_iter()
            .map(|row| row.get::<_, Uuid>("id"))
            .filter(|runtime_id| runtimes.contains(runtime_id))
            .collect();
        selected.sort();
        let mut expected = vec![runtimes[0], runtimes[1]];
        expected.sort();
        assert_eq!(selected, expected);

        transaction.rollback().await?;
        Ok(())
    }

    /// A deleted space's machine whose release failed is the deleted-space
    /// step's alone. That step leaves the quarantine to the release that may
    /// still run, then retries it once that release is over. The
    /// launch-timeout sweep never takes it, even once the quarantine is old
    /// enough for its own retry: it would release the machine a second time,
    /// end the stop as a `launch_timeout` and file a bug report.
    #[tokio::test]
    async fn a_deleted_spaces_failed_release_is_retried_by_its_own_step() -> anyhow::Result<()> {
        use crate::runtime::deleted_project_stop::db_tests::tombstone;
        use crate::runtime::run_interruptions::db_tests::{drain, RunningTurn, RuntimeShape};
        use axum::http::StatusCode;

        let pool =
            crate::tests::require_origin_test_pool("deleted space release retry test").await?;
        let project_id = Uuid::new_v4();
        let fixture = crate::tests::SharedDbFixture {
            projects: vec![project_id],
            ..Default::default()
        };
        crate::tests::with_shared_db_fixture(fixture, async {
            let turn = RunningTurn::start(
                pool.clone(),
                project_id,
                RuntimeShape::Hosted,
                StatusCode::INTERNAL_SERVER_ERROR,
            )
            .await?;
            turn.pool
                .get()
                .await?
                .execute(
                    "update runtime_leases
                     set requested_at = now() - interval '2 hours',
                         launched_at = now() - interval '2 hours'
                     where id = $1",
                    &[&turn.runtime_lease_id],
                )
                .await?;
            tombstone(&turn.pool, project_id, 10 * 60).await?;
            let mut events = turn.state.events.subscribe();

            assert_eq!(
                crate::runtime::deleted_project_stop::stop_runtimes_of_deleted_project(
                    &turn.state,
                    project_id,
                )
                .await,
                0
            );
            assert_eq!(turn.releases_of(turn.runtime_id), 1);
            assert_eq!(
                runtime_and_lease_status(&turn).await?,
                ("requested".to_string(), "cleanup_pending".to_string())
            );
            let (job_status, _) = turn.job(turn.job_id).await?;
            assert_eq!(job_status, "canceled", "the requeued turn was canceled");

            super::stop_runtimes_of_deleted_projects(
                &turn.state,
                &mut super::TickConnection::new(&turn.state.pool),
            )
            .await?;
            assert_eq!(
                turn.releases_of(turn.runtime_id),
                1,
                "the release may still be running"
            );

            // Both the quarantine and the lease's last change are now older
            // than a release could run.
            let mut connection = turn.pool.get().await?;
            let transaction = connection.transaction().await?;
            transaction
                .execute(
                    "update runtime_events
                     set created_at = now() - interval '5 minutes'
                     where runtime_id = $1 and kind = 'provider_release_cleanup_pending'",
                    &[&turn.runtime_id],
                )
                .await?;
            transaction
                .batch_execute(
                    "alter table runtime_leases disable trigger set_runtime_leases_updated_at",
                )
                .await?;
            transaction
                .execute(
                    "update runtime_leases
                     set updated_at = now() - interval '5 minutes'
                     where id = $1",
                    &[&turn.runtime_lease_id],
                )
                .await?;
            transaction
                .batch_execute(
                    "alter table runtime_leases enable trigger set_runtime_leases_updated_at",
                )
                .await?;
            transaction.commit().await?;
            drop(connection);
            turn.answer_releases_with(StatusCode::NO_CONTENT);

            super::auto_stop_stuck_requested_runtimes(
                &turn.state,
                &mut super::TickConnection::new(&turn.state.pool),
            )
            .await?;
            assert_eq!(
                turn.releases_of(turn.runtime_id),
                1,
                "the launch-timeout sweep took it"
            );

            super::stop_runtimes_of_deleted_projects(
                &turn.state,
                &mut super::TickConnection::new(&turn.state.pool),
            )
            .await?;
            assert_eq!(turn.releases_of(turn.runtime_id), 2);
            assert_eq!(
                runtime_and_lease_status(&turn).await?,
                ("stopped".to_string(), "released".to_string())
            );

            let published = drain(&mut events);
            assert!(
                !published.iter().any(|event| {
                    event.kind == "runtime.stopped" || event.kind.starts_with("telemetry.")
                }),
                "{published:?}"
            );
            let reasons: Vec<(Option<String>, Option<String>)> = turn
                .pool
                .get()
                .await?
                .query(
                    "select data ->> 'reason', data ->> 'source' from runtime_events
                     where runtime_id = $1 and kind = 'provider_release_cleanup_pending'
                     order by id",
                    &[&turn.runtime_id],
                )
                .await?
                .iter()
                .map(|row| (row.get(0), row.get(1)))
                .collect();
            let deleted = (
                Some("space_deleted".to_string()),
                Some("space_deleted".to_string()),
            );
            assert_eq!(reasons, vec![deleted.clone(), deleted], "{reasons:?}");
            Ok(())
        })
        .await
    }
}

#[cfg(test)]
#[path = "sweeps_tick_tests.rs"]
mod tick_tests;
