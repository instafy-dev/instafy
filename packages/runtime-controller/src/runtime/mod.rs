use axum::routing::{get, post};
use axum::Router;

use crate::AppState;

mod access;
pub(crate) mod agent_capacity;
mod db;
mod deleted_project_stop;
mod drain;
mod ensure;
mod gone_space_runtimes;
mod lease;
mod limit_waits;
mod managed;
mod picked_runtime;
mod pre_stop_flush;
mod provider;
mod register;
mod returning_computer;
mod revocation;
mod run_interruptions;
pub(crate) mod sizes;
mod status;
mod stop;
mod token;
mod utils;

mod sweeps;

#[cfg(test)]
mod visibility_tests;

pub(crate) use access::{
    ensure_self_hosted_runtime_access, provider_is_private_self_hosted_or_quarantined,
    runtime_has_private_self_hosted_identity, runtime_is_private_self_hosted,
    self_hosted_owner_user_id, self_hosted_runtime_is_accessible_to_user,
    set_self_hosted_access_attestation, spread_plan_parent_is_private,
};
pub(crate) use db::{
    db_error_summary, ensure_runtime_record, mark_runtime_ready, record_runtime_event,
    record_runtime_event_with_conversation, touch_runtime_last_seen, RuntimeRecord,
    RUNTIME_LAST_SEEN_TOUCH_INTERVAL_SECONDS,
};
pub(crate) use deleted_project_stop::{
    spawn_stop_runtimes_of_deleted_project, stop_runtimes_of_deleted_project,
};
pub(crate) use drain::RuntimeDrainState;
pub(crate) use ensure::{
    announce_requested_runtime, ensure_error_committed_lease_id, ensure_runtime_for_automation,
    ensure_runtime_for_dispatch_reconnect, ensure_runtime_for_plan_worker,
};
pub(crate) use limit_waits::{spawn_hosted_runtime_limit_wait_sweep, RUNTIME_LIMIT_REACHED_CODE};
pub(crate) use managed::{
    runtime_holds_browser_host_capability, runtime_supports_shared_browser_agent_consent,
};
pub(crate) use picked_runtime::{
    picked_runtime_holds_unpinned_jobs, runs_instead_of, runtime_runs_its_agents,
    runtime_starts_on_request, RunsInstead,
};
pub(crate) use pre_stop_flush::{authorize_pre_stop_save_grant, PRE_STOP_SAVE_SCOPE};
pub(crate) use provider::{provider_can_start_a_runtime, provider_is_self_hosted};
pub(crate) use register::{runtime_token_subject_is_controller_service, RuntimeRegisterResponse};
pub(crate) use returning_computer::waited_for_a_computer_just_back;
pub(crate) use revocation::{
    ensure_self_hosted_owner_may_write, fence_runtimes_of_a_lost_writer, self_hosted_person_owner,
    share_runtime_owner_lock, MembershipChangeScope,
};
pub(crate) use run_interruptions::{announce_requeued_job_run, requeue_failed_job};
pub(crate) use status::{
    load_runtime_status_response, runtime_supports_agent_and_origin,
    runtime_supports_conversation_state, RuntimeStatusResponse,
};
pub(crate) use status::{runtime_logs, RuntimeLogEntry, RuntimeLogsQuery};
pub(crate) use stop::runtime_mark_offline;
pub(crate) use stop::{
    provider_release_was_acknowledged_after_latest_stop, stop_runtime_for_project,
    RuntimeStopResponse,
};
pub(crate) use sweeps::{
    conversation_owes_final_lead, prune_expired_runtime_events,
    refund_managed_ai_reserve_for_expired_job, reset_hosted_runtime_credit_sweep_pool_pressure,
    should_report_hosted_runtime_credit_sweep_error, skip_failed_dependencies_in_chat,
    sweep_hosted_runtime_credit_usage, sweep_idle_activity,
    REQUESTED_RUNTIME_LAUNCH_TIMEOUT_SECONDS,
};
pub(crate) use token::{
    ensure_bound_runtime_generation_matches, ensure_runtime_generation_matches,
    runtime_generation_from_capabilities, set_runtime_generation_capability,
    RUNTIME_TOKEN_DEFAULT_SCOPES, RUNTIME_TOKEN_GIT_MINT_SCOPE, RUNTIME_TOKEN_REQUIRED_SCOPES,
    RUNTIME_TOKEN_WORKSPACE_LEASE_READ_SCOPE,
};

#[cfg(test)]
pub(crate) use db::{fetch_runtime_for_update, release_origin_instances_for_runtime};
#[cfg(test)]
pub(crate) use limit_waits::{sweep_hosted_runtime_limit_waits, LimitWaitPolicy};
#[cfg(test)]
pub(crate) use status::determine_runtime_health;
#[cfg(test)]
pub(crate) use stop::{
    finish_failed_browser_turn, finish_failed_claude_code_turn, perform_runtime_stop,
    record_failed_browser_turn, record_failed_browser_turn_in, record_failed_claude_code_turn,
    BrowserTransport, FailedBrowserTurn, FailedClaudeCodeTurn, RecordedBrowserTurnEnd,
    RecordedClaudeCodeTurnEnd, RuntimeIdentityExpectation, StopOptions,
    PERSONAL_BROWSER_DISCONNECTED_ERROR, SHARED_BROWSER_DISCONNECTED_ERROR,
};
#[cfg(test)]
pub(crate) use sweeps::{
    conversations_owing_a_lost_final_lead, expire_stale_requeued_jobs,
    recover_deferred_plan_checkpoints, recover_lost_final_plan_checkpoints,
    recover_lost_final_plan_checkpoints_within, settle_plan_agents_out_of_team_time,
    AI_CONNECTION_REMOVED_CODE, AI_CONNECTION_REMOVED_MESSAGE, REQUEUED_JOB_EXPIRED_MESSAGE,
    STRANDED_PLATFORM_JOB_GRACE_SECONDS, TEAM_TIME_BUDGET_NOT_STARTED_MESSAGE,
};
#[cfg(test)]
pub(crate) use token::RuntimeTokenResponse;

pub(crate) fn router() -> Router<AppState> {
    Router::new()
        .route("/runtime/register", post(register::runtime_register))
        .route("/runtime/ensure", post(ensure::runtime_ensure))
        .route("/runtime/stop", post(stop::runtime_stop))
        .route(
            "/runtime/offline/:project_id",
            post(stop::runtime_mark_offline),
        )
        .route(
            "/projects/:project_id/runtime/token",
            post(token::mint_runtime_access_token),
        )
        .route("/runtime/remove", post(stop::runtime_remove))
        .route(
            "/projects/:project_id/runtime/activity",
            post(status::runtime_activity),
        )
        .route(
            "/projects/:project_id/agent-capacity",
            get(agent_capacity::read),
        )
        .route(
            "/projects/:project_id/runtime/status",
            get(status::runtime_status),
        )
        .route(
            "/projects/:project_id/runtime/:runtime_id/drain",
            post(status::drain_runtime),
        )
        .route(
            "/projects/:project_id/runtime/:runtime_id/drain-if-idle",
            post(status::drain_runtime_if_idle),
        )
        .route(
            "/projects/:project_id/runtime/:runtime_id/resume",
            post(status::resume_runtime),
        )
        .route(
            "/projects/:project_id/runtime/preference",
            get(status::runtime_preference).post(status::set_runtime_preference),
        )
        .route(
            "/projects/:project_id/runtime/logs",
            get(status::runtime_logs),
        )
        .route(
            "/projects/:project_id/runtime/request",
            post(ensure::request_runtime),
        )
        .route("/operator/runtime-drain/census", get(drain::drain_census))
        .route("/operator/runtime-drain/fence", post(drain::drain_fence))
        .route("/operator/runtime-drain/stop", post(drain::drain_stop))
}
