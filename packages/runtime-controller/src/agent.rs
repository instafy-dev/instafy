use std::collections::HashSet;
use std::str::FromStr;

use axum::extract::Path as AxumPath;
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map as JsonMap, Value as JsonValue};
use tokio_postgres::types::Json as PgJson;
use tracing::{debug, info, instrument, warn};
use uuid::Uuid;

use super::{
    bad_request, coerce_idle_ttl, ensure_project_access, ensure_project_write_access, forbidden,
    internal_error, load_project_record, not_found, publish_controller_event,
    publish_controller_event_with_conversation, runtime, ApiError, AppConfig, AppState,
    ProjectRecord,
};
use crate::active_job_auth::{
    authorize_active_job_if_scoped, ActiveJobAuthorization, ActiveJobProjectAccess,
};
use crate::auth::{
    authenticate_request, issue_agent_token_for_runtime, issue_proxy_envelope, ProxyJobBinding,
    RequestContext,
};
use crate::conversations::{
    ensure_conversation_access, load_conversation_record, map_conversation_message_row,
    publish_conversation_message_event, ConversationMessageRow,
};
use crate::credits::{
    extract_provider_conversation_state, extract_provider_from_metadata,
    reconcile_managed_ai_usage_charge, ManagedAiRefundOutcome, ManagedAiTokenUsage,
};
use crate::dispatch::DispatchPromptNormalized;
use crate::projects::{ensure_project_not_deleted, space_deleted};
use crate::redaction::RedactedHeaders;
use crate::runs::{load_run_snapshot, run_snapshot_to_json};
use crate::state::RuntimeResourceUsagePayload;
use crate::tokens::{
    decode_scoped_token, mint_scoped_token_with_runtime_generation, MintedAccessToken,
    ScopedTokenRequest,
};
use crate::typed_sql::typed;

#[path = "agent/before_speaking.rs"]
pub(crate) mod before_speaking;
#[path = "agent/planning_receipts.rs"]
mod planning_receipts;
#[path = "agent/proxy_token.rs"]
mod proxy_token;
#[path = "agent/reply_draft.rs"]
mod reply_draft;
#[path = "agent/review.rs"]
mod review;
#[path = "agent/stopped_turn.rs"]
mod stopped_turn;

const AGENT_CONVERSATION_HISTORY_LIMIT: i64 = 80;
/// How many of a conversation's latest skill setup openers a job carries. A
/// person rarely sends more than one or two, so a few is enough to keep a
/// setup that began before a mistyped retry.
const AGENT_SKILL_SETUP_OPENER_LIMIT: i64 = 5;

#[derive(Debug, Clone, Copy)]
pub(crate) struct TokenContext {
    pub(crate) project_id: Uuid,
    pub(crate) runtime_id: Option<Uuid>,
    pub(crate) lease_id: Option<Uuid>,
    pub(crate) runtime_generation: Option<Uuid>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct AgentLeasePayload {
    #[serde(default = "default_max_jobs")]
    max: u32,
    #[serde(default = "default_lease_seconds")]
    lease_seconds: u32,
    runtime_id: Option<String>,
    #[serde(default)]
    resources: Option<RuntimeResourceUsagePayload>,
    #[serde(default)]
    supports_workspace_token: bool,
    /// How long the runtime will wait here for work instead of sleeping
    /// between polls. Absent from older agents, which keep polling.
    #[serde(default)]
    wait_ms: Option<u64>,
    /// The runtime's own poll interval, so a held poll re-checks at least as
    /// often as the runtime used to poll.
    #[serde(default)]
    poll_interval_ms: Option<u64>,
}

#[derive(Debug, Serialize)]
pub(crate) struct AgentLeaseResponse {
    jobs: Vec<AgentJob>,
    /// Set when the runtime asked to wait and this poll was held: there may be
    /// work now, or the wait ran out, and either way the runtime polls again
    /// at once. Older agents never ask and never see it.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    waited: bool,
    /// The Claude Code logins this runtime holds at their plan's limit that
    /// their person asked to have tried again before it resets
    /// (`claude_code_lane::logins_to_try_again`), with no jobs. The runtime
    /// ends those holds. One that doesn't read this keeps them until their
    /// resets, and polls at its own interval meanwhile.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    claude_code_try_again: Vec<Uuid>,
}

/// The longest a lease poll is held, well under the runtime agent's request
/// timeout.
const LEASE_WAIT_MAX: std::time::Duration = std::time::Duration::from_secs(10);
/// A held poll still re-checks this often, the default poll interval, so work
/// queued without a run event is found no later than before. A runtime that
/// polls faster has its poll re-checked at its own interval, down to
/// [`LEASE_WAIT_RECHECK_MIN`].
const LEASE_WAIT_RECHECK: std::time::Duration = std::time::Duration::from_secs(2);
const LEASE_WAIT_RECHECK_MIN: std::time::Duration = std::time::Duration::from_millis(250);

/// One lease poll that may be held: when it ends, how often it re-checks, and
/// what wakes it.
struct LeaseHold {
    deadline: tokio::time::Instant,
    recheck: std::time::Duration,
    waker: std::sync::Arc<tokio::sync::Notify>,
}

/// Holds a lease poll, with no pool connection, until a re-check finds that
/// there may be work or the wait ends. It re-checks on each run event of the
/// project and every [`LeaseHold::recheck`]. A held poll never leases: the
/// runtime polls again at once and leases in a fresh request. A job leased at
/// the end of a long request could go to a runtime that already gave up on it,
/// and would stay leased to nobody until the lease expired.
async fn hold_lease_poll<'a>(
    state: &AppState,
    hold: &'a LeaseHold,
    mut retry_in: Option<std::time::Duration>,
    mut notified: std::pin::Pin<&mut tokio::sync::futures::Notified<'a>>,
    project_id: &Uuid,
    runtime_id: &Uuid,
    token_lease_id: Option<Uuid>,
    token_runtime_generation: Option<Uuid>,
) -> Result<AgentLeaseResponse, (StatusCode, Json<ApiError>)> {
    // Two early empty answers make the agent back off a full interval.
    // A provider timer alone must never trigger that second early answer.
    // Real events still wake the poll immediately.
    let first_recheck = tokio::time::Instant::now() + hold.recheck;
    let mut try_again = Vec::new();
    loop {
        let now = tokio::time::Instant::now();
        if now >= hold.deadline {
            break;
        }
        let mut recheck = now + hold.recheck;
        if let Some(delay) = retry_in {
            let remaining = hold.deadline - now;
            if now >= first_recheck && delay > remaining && delay - remaining < hold.recheck {
                // Starting the next request at the deadline would put the
                // retry inside its first interval. Renew this poll now.
                break;
            }
            // An unrelated event just before expiry must not push the
            // retry out by another full interval. Recheck the DB clock.
            recheck = (now + delay.min(hold.recheck)).max(first_recheck);
        }
        let recheck = recheck.min(hold.deadline);
        let woken = tokio::time::timeout_at(recheck, notified.as_mut())
            .await
            .is_ok();
        if woken {
            // Registered again before the re-check, so an event between the
            // two still counts.
            notified.set(hold.waker.notified());
            notified.as_mut().enable();
        }
        let connection = state
            .pool
            .get()
            .await
            .map_err(|error| internal_error(format!("failed to get connection: {error}")))?;
        if !woken && recheck == hold.deadline {
            // The answer is empty either way. The fresh poll will check the
            // queue, but a delete during this wait must still end the agent.
            check_held_poll_deletion(
                state,
                &connection,
                project_id,
                runtime_id,
                token_lease_id,
                token_runtime_generation,
            )
            .await?;
            break;
        }
        match lease_poll_preflight(
            state,
            &connection,
            project_id,
            runtime_id,
            token_lease_id,
            token_runtime_generation,
        )
        .await?
        {
            LeasePoll::Validate(_) => break,
            LeasePoll::Idle(delay) => retry_in = delay,
            LeasePoll::TryAgain(logins) => {
                try_again = logins;
                break;
            }
        }
    }
    info!(project_id = %project_id, "agent lease held and returned no jobs");
    Ok(AgentLeaseResponse {
        jobs: Vec::new(),
        waited: true,
        claude_code_try_again: try_again,
    })
}

/// At the end of a hold the only preflight result that can change the
/// response is a deleted project with a matching runtime generation.
async fn check_held_poll_deletion(
    state: &AppState,
    client: &tokio_postgres::Client,
    project_id: &Uuid,
    runtime_id: &Uuid,
    token_lease_id: Option<Uuid>,
    token_runtime_generation: Option<Uuid>,
) -> Result<(), (StatusCode, Json<ApiError>)> {
    let row = match client
        .query_typed_opt(
            "select r.provider, r.capabilities, r.active_lease_id
         from runtimes r
         join projects p on p.id = r.project_id
         where r.id = $1 and r.project_id = $2 and p.status = 'deleted'",
            typed![runtime_id, project_id],
        )
        .await
    {
        Ok(Some(row)) => row,
        Ok(None) => return Ok(()),
        Err(error) => {
            // As for a failed held preflight, return no work and repoll.
            warn!(?error, %runtime_id, "held lease deletion check failed");
            return Ok(());
        }
    };
    let provider: String = row.get("provider");
    let capabilities: JsonValue = row.get("capabilities");
    if ensure_agent_token_runtime_binding_matches(
        &capabilities,
        token_lease_id,
        row.get("active_lease_id"),
        token_runtime_generation,
        runtime::runtime_is_private_self_hosted(state, &provider, &capabilities),
    )
    .is_ok()
    {
        return Err(space_deleted(StatusCode::GONE));
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentLeaseMetrics {
    queued_at: DateTime<Utc>,
    leased_at: Option<DateTime<Utc>>,
    completed_at: Option<DateTime<Utc>>,
    queue_wait_ms: Option<i64>,
    wall_time_ms: Option<i64>,
    lease_attempts: i32,
    leased_by_runtime_id: Option<Uuid>,
    agent_handle: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tool_update_count: Option<i64>,
}

#[derive(Debug, Serialize)]
pub(crate) struct AgentJob {
    pub(crate) id: Uuid,
    pub(crate) project_id: Uuid,
    pub(crate) run_id: Option<Uuid>,
    pub(crate) prompt_id: Option<Uuid>,
    pub(crate) session_id: Option<Uuid>,
    pub(crate) conversation_id: Option<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) credential_id: Option<Uuid>,
    pub(crate) intent: Option<String>,
    pub(crate) status: String,
    pub(crate) outcome: Option<String>,
    pub(crate) payload: JsonValue,
    pub(crate) priority: i32,
    pub(crate) lease_attempts: i32,
    pub(crate) leased_at: Option<DateTime<Utc>>,
    pub(crate) lease_expires_at: Option<DateTime<Utc>>,
    pub(crate) leased_by_runtime_id: Option<Uuid>,
    /// Internal dispatch binding used when minting exact-runtime credentials.
    /// The runtime already knows its own lease identity, so do not duplicate
    /// this controller-only routing field in the lease response.
    #[serde(skip)]
    pub(crate) target_runtime_id: Option<Uuid>,
    pub(crate) heartbeat_at: Option<DateTime<Utc>>,
    pub(crate) created_at: DateTime<Utc>,
    pub(crate) updated_at: DateTime<Utc>,
    #[serde(rename = "leaseMetrics")]
    pub(crate) lease_metrics: AgentLeaseMetrics,
    #[serde(skip_serializing_if = "Option::is_none")]
    proxy: Option<runtime_contracts::ProxyEnvelopePayload>,
    #[serde(skip)]
    persistent: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    controller_token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    controller_token_expires_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    controller_token_scopes: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    workspace_token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    workspace_token_expires_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    workspace_token_scopes: Option<Vec<String>>,
    /// The device grants the job holds (`device_grants.rs`). Empty for every
    /// other job.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    grants: Vec<crate::device_grants::LeasedGrant>,
    /// The broker-only token its device calls are made with, when it holds
    /// a grant it may use.
    #[serde(skip_serializing_if = "Option::is_none")]
    grant_token: Option<String>,
    /// What runs the job's turn when it is not the runtime's embedded engine
    /// (`agent_jobs.engine`): `"claude-code"` for a turn its person's own
    /// Claude Code runs (crate::claude_code_lane). Absent for every other job,
    /// so their lease is unchanged; a runtime that does not know the field
    /// never leases such a job, since it never advertises the capability.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) engine: Option<String>,
    /// The Claude Code login a local-engine turn's lease took
    /// (`agent_jobs.claude_code_login_id`, docs/Local-Engine-Turns.md 11.19):
    /// its runtime runs the turn with that login's folder, and refuses a turn
    /// on a login its grant does not hold. Absent for every other job.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) claude_code_login_id: Option<Uuid>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AgentLeaseBatchMode {
    None,
    ReadOnly,
    ExactWriteScoped,
}

#[derive(Debug, Deserialize)]
pub(crate) struct AgentHeartbeatPayload {
    #[serde(rename = "job_id")]
    job_id: String,
    #[serde(rename = "extend_seconds")]
    extend_seconds: Option<u32>,
    #[serde(default)]
    resources: Option<RuntimeResourceUsagePayload>,
}

#[derive(Debug, Serialize)]
pub(crate) struct AgentHeartbeatResponseBody {
    ok: bool,
    #[serde(rename = "lease_expires_at")]
    lease_expires_at: Option<String>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct AgentCompletePayload {
    #[serde(rename = "job_id")]
    job_id: String,
    outcome: String,
    summary: Option<String>,
    #[serde(rename = "error_message", alias = "errorMessage")]
    error_message: Option<String>,
    artifacts: Option<JsonValue>,
    #[serde(rename = "proxy_metadata", alias = "proxyMetadata")]
    proxy_metadata: Option<JsonValue>,
}

#[derive(Debug, Serialize)]
pub(crate) struct AgentCompleteResponseBody {
    ok: bool,
}

#[derive(Debug, Deserialize)]
pub(crate) struct AgentMessagePayload {
    #[serde(rename = "job_id")]
    job_id: String,
    content: String,
    #[serde(rename = "message_type", alias = "messageType")]
    message_type: Option<String>,
    metadata: Option<JsonValue>,
}

#[derive(Debug, Serialize)]
pub(crate) struct AgentMessageResponseBody {
    ok: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentLoginRequest {
    project_id: String,
    runtime_type: Option<String>,
    idle_ttl_seconds: Option<u32>,
    #[serde(default, rename = "displayName", alias = "display_name")]
    display_name: Option<String>,
}

pub(crate) fn router() -> Router<AppState> {
    Router::new()
        .route("/agent/login", post(agent_login))
        .route("/agent/lease", post(agent_lease))
        .route("/agent/heartbeat", post(agent_heartbeat))
        .route("/agent/jobs/:job_id/proxy-token", post(proxy_token::renew))
        .route("/agent/message", post(agent_message))
        .route("/agent/reply-draft", post(reply_draft::agent_reply_draft))
        .route("/agent/complete", post(agent_complete))
        .route("/agent/stopped", post(stopped_turn::agent_stopped))
        .route(
            "/agent/stopped/put-back",
            post(stopped_turn::agent_put_back),
        )
        .route(
            "/agent/plan-groups/:group_id/status",
            get(agent_plan_group_status),
        )
}

fn extract_agent_handle_from_job_payload(payload: &JsonValue) -> Option<String> {
    payload
        .get("metadata")
        .and_then(JsonValue::as_object)
        .and_then(|metadata| metadata.get("agent"))
        .and_then(JsonValue::as_object)
        .and_then(|agent| agent.get("handle"))
        .and_then(JsonValue::as_str)
        .map(|value| value.trim().trim_start_matches('@').to_ascii_lowercase())
        .filter(|value| !value.is_empty())
}

fn extract_write_scope_from_job_payload(payload: &JsonValue) -> Option<JsonValue> {
    payload
        .get("metadata")
        .and_then(JsonValue::as_object)
        .and_then(|metadata| {
            metadata
                .get("writeScope")
                .or_else(|| metadata.get("write_scope"))
        })
        .cloned()
        .or_else(|| {
            payload
                .get("metadata")
                .and_then(JsonValue::as_object)
                .and_then(|metadata| metadata.get("agent"))
                .and_then(JsonValue::as_object)
                .and_then(|agent| agent.get("writeScope").or_else(|| agent.get("write_scope")))
                .cloned()
        })
}

fn extract_multi_agent_plan_from_job_payload(payload: &JsonValue) -> Option<JsonValue> {
    payload
        .get("metadata")
        .and_then(JsonValue::as_object)
        .and_then(|metadata| {
            metadata
                .get("multiAgentPlan")
                .or_else(|| metadata.get("multi_agent_plan"))
        })
        .cloned()
}

fn extract_write_scope_mode_from_job_payload(payload: &JsonValue) -> Option<String> {
    extract_write_scope_from_job_payload(payload)
        .and_then(|scope| {
            scope
                .get("mode")
                .and_then(JsonValue::as_str)
                .map(str::to_string)
        })
        .map(|value| value.trim().to_ascii_lowercase().replace('-', "_"))
        .filter(|value| !value.is_empty())
}

fn job_has_read_only_write_scope(job: &AgentJob) -> bool {
    extract_write_scope_mode_from_job_payload(&job.payload).as_deref() == Some("read_only")
}

fn job_payload_value<'a>(payload: &'a JsonValue, keys: &[&str]) -> Option<&'a JsonValue> {
    keys.iter().find_map(|key| payload.get(*key)).or_else(|| {
        payload
            .get("metadata")
            .and_then(JsonValue::as_object)
            .and_then(|metadata| keys.iter().find_map(|key| metadata.get(*key)))
    })
}

fn parse_job_runtime_bool(value: &JsonValue) -> Option<bool> {
    match value {
        JsonValue::Bool(value) => Some(*value),
        JsonValue::Number(value) => value.as_i64().map(|number| number != 0),
        JsonValue::String(value) => match value.trim().to_ascii_lowercase().as_str() {
            "1" | "true" | "yes" | "on" | "required" | "require" => Some(true),
            "0" | "false" | "no" | "off" | "none" | "optional" | "disabled" => Some(false),
            _ => None,
        },
        _ => None,
    }
}

fn normalized_job_payload_string(payload: &JsonValue, keys: &[&str]) -> Option<String> {
    job_payload_value(payload, keys)
        .and_then(JsonValue::as_str)
        .map(|value| value.trim().to_ascii_lowercase().replace('-', "_"))
        .filter(|value| !value.is_empty())
}

fn job_declares_read_only_execution(job: &AgentJob) -> bool {
    payload_declares_read_only_execution(&job.payload)
}

/// Placed peer messages are ordinary, potentially writable jobs. The
/// authenticated parent must have at least that much workspace access.
pub(crate) fn can_delegate_placed_message(payload: &JsonValue) -> bool {
    !payload_declares_read_only_execution(payload)
        && matches!(
            extract_write_scope_mode_from_job_payload(payload).as_deref(),
            None | Some("unscoped")
        )
        && normalized_job_payload_string(
            payload,
            &["workspaceMode", "workspace_mode", "executionMode"],
        )
        .as_deref()
            != Some("isolated_write")
}

fn payload_declares_read_only_execution(payload: &JsonValue) -> bool {
    if extract_write_scope_mode_from_job_payload(payload).as_deref() == Some("read_only") {
        return true;
    }

    let write_intent = job_payload_value(payload, &["writeIntent", "write_intent"])
        .and_then(parse_job_runtime_bool);
    if write_intent == Some(false) {
        return true;
    }

    let workspace_mode = normalized_job_payload_string(
        payload,
        &["workspaceMode", "workspace_mode", "executionMode"],
    );
    if matches!(workspace_mode.as_deref(), Some("shared_read" | "read_only")) {
        return true;
    }

    let execution_mode =
        normalized_job_payload_string(payload, &["execution_mode", "executionMode"]);
    execution_mode.as_deref() == Some("plan_only")
}

fn job_has_exact_owned_write_scope(job: &AgentJob) -> bool {
    let mode = extract_write_scope_mode_from_job_payload(&job.payload);
    if !matches!(mode.as_deref(), Some("owned" | "write" | "write_scoped")) {
        return false;
    }
    extract_exact_owned_write_scope_paths_from_payload(&job.payload)
        .is_some_and(|paths| !paths.is_empty())
}

fn extract_exact_owned_write_scope_paths_from_payload(payload: &JsonValue) -> Option<Vec<String>> {
    let scope = extract_write_scope_from_job_payload(payload)?;
    let scope = scope.as_object()?;
    let values = scope
        .get("ownedPaths")
        .or_else(|| scope.get("owned_paths"))
        .and_then(JsonValue::as_array)?;
    let mut paths = Vec::new();
    let mut seen = HashSet::new();
    for item in values {
        let Some(path) = item.as_str().map(str::trim).filter(|value| {
            !value.is_empty()
                && !value.contains('*')
                && !value.contains('?')
                && !value.contains('[')
                && !value.contains(']')
                && !value.ends_with('/')
                && !value.ends_with('\\')
        }) else {
            return None;
        };
        if seen.insert(path.to_string()) {
            paths.push(path.to_string());
        }
    }
    Some(paths)
}

fn extract_multi_agent_group_id_from_job_payload(payload: &JsonValue) -> Option<String> {
    extract_multi_agent_plan_from_job_payload(payload).and_then(|plan| {
        plan.get("groupId")
            .or_else(|| plan.get("group_id"))
            .and_then(JsonValue::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(ToOwned::to_owned)
    })
}

fn job_requests_runtime_spread(job: &AgentJob) -> bool {
    payload_requests_runtime_spread(&job.payload)
}

fn payload_requests_runtime_spread(payload: &JsonValue) -> bool {
    let Some(routing) = payload
        .get("metadata")
        .and_then(JsonValue::as_object)
        .and_then(|metadata| {
            metadata
                .get("runtimeRouting")
                .or_else(|| metadata.get("runtime_routing"))
        })
        .and_then(JsonValue::as_object)
    else {
        return false;
    };

    if routing
        .get("allowUntargetedAcrossPreferredRuntimes")
        .or_else(|| routing.get("allowRuntimeSpread"))
        .or_else(|| routing.get("allow_runtime_spread"))
        .and_then(JsonValue::as_bool)
        == Some(true)
    {
        return true;
    }

    routing
        .get("strategy")
        .or_else(|| routing.get("mode"))
        .and_then(JsonValue::as_str)
        .map(|value| value.trim().to_ascii_lowercase().replace('-', "_"))
        .is_some_and(|value| matches!(value.as_str(), "spread" | "parallel" | "scale_out"))
}

fn build_agent_lease_metrics(
    payload: &JsonValue,
    queued_at: DateTime<Utc>,
    leased_at: Option<DateTime<Utc>>,
    completed_at: Option<DateTime<Utc>>,
    lease_attempts: i32,
    leased_by_runtime_id: Option<Uuid>,
    tool_update_count: Option<i64>,
) -> AgentLeaseMetrics {
    let queue_wait_ms = leased_at.map(|timestamp| {
        timestamp
            .signed_duration_since(queued_at)
            .num_milliseconds()
            .max(0)
    });
    let wall_time_ms = leased_at
        .zip(completed_at)
        .map(|(start, end)| end.signed_duration_since(start).num_milliseconds().max(0));
    AgentLeaseMetrics {
        queued_at,
        leased_at,
        completed_at,
        queue_wait_ms,
        wall_time_ms,
        lease_attempts,
        leased_by_runtime_id,
        agent_handle: extract_agent_handle_from_job_payload(payload),
        tool_update_count,
    }
}

/// Upper bound on the serialized `artifacts` JSON persisted per agent job. A
/// runaway or misbehaving agent can otherwise emit an arbitrarily large artifact
/// payload, which lands as a multi-megabyte row in agent_jobs (bloating the DB
/// and slowing every scan of the table). When over the cap we replace the
/// payload with a small marker rather than store or truncate the blob.
const MAX_ARTIFACTS_PAYLOAD_BYTES: usize = 1024 * 1024;

/// A pending workspace backup needs a decision, even if a rate limit
/// arrived before the first tool call. Keep only the three identifiers
/// when other artifacts exceed the storage limit.
pub(crate) fn workspace_backup(artifacts: &JsonValue) -> Option<JsonValue> {
    artifacts.as_array()?.iter().rev().find_map(|item| {
        if item.get("kind")?.as_str()? != "workspace/unsaved" {
            return None;
        }
        let project = Uuid::parse_str(item.get("projectId")?.as_str()?).ok()?;
        let origin = Uuid::parse_str(item.get("originId")?.as_str()?).ok()?;
        let rev = item.get("rev")?.as_str()?;
        if !matches!(rev.len(), 40 | 64)
            || !rev
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        {
            return None;
        }
        Some(json!({
            "kind": "workspace/unsaved", "projectId": project, "originId": origin, "rev": rev,
        }))
    })
}

fn cap_artifacts_payload(artifacts: &JsonValue) -> std::borrow::Cow<'_, JsonValue> {
    let serialized_len = serde_json::to_string(artifacts)
        .map(|value| value.len())
        .unwrap_or(0);
    if serialized_len <= MAX_ARTIFACTS_PAYLOAD_BYTES {
        return std::borrow::Cow::Borrowed(artifacts);
    }
    let count = artifacts.as_array().map(|items| items.len());
    tracing::warn!(
        serialized_len,
        cap = MAX_ARTIFACTS_PAYLOAD_BYTES,
        ?count,
        "agent artifacts payload exceeded cap; storing marker instead"
    );
    // Keep the marker ARRAY-shaped so the columns that read stored artifacts
    // back (run-result rebuild, worker-checkpoint extraction) still see an
    // array and degrade to empty rather than mis-typing a bare object.
    let mut kept = vec![json!({
        "kind": "instafy/artifacts-truncated",
        "truncated": true,
        "reason": "artifacts_payload_exceeded_cap",
        "originalBytes": serialized_len,
        "originalCount": count,
    })];
    if let Some(backup) = workspace_backup(artifacts) {
        kept.push(backup);
    }
    std::borrow::Cow::Owned(JsonValue::Array(kept))
}

pub(crate) async fn count_job_tool_update_messages(
    transaction: &tokio_postgres::Transaction<'_>,
    project_id: &Uuid,
    job_id: &Uuid,
) -> Result<i64, (StatusCode, Json<ApiError>)> {
    count_job_tool_updates(transaction, project_id, job_id, true).await
}

/// The job's tool updates that show its model was called, for the managed-AI
/// refund gates. The routing pre-observation is left out: the runtime runs
/// that command itself and streams it before Codex's first model call, so a
/// turn whose first call the proxy rejected can still carry one.
pub(crate) async fn count_job_model_tool_update_messages(
    transaction: &tokio_postgres::Transaction<'_>,
    project_id: &Uuid,
    job_id: &Uuid,
) -> Result<i64, (StatusCode, Json<ApiError>)> {
    count_job_tool_updates(transaction, project_id, job_id, false).await
}

/// The runtime's marker on its routing pre-observation message, which the
/// controller stores under the message's `details`.
const ROUTING_PRE_OBSERVATION_SOURCE: &str = "routing_pre_observation";

async fn count_job_tool_updates(
    transaction: &tokio_postgres::Transaction<'_>,
    project_id: &Uuid,
    job_id: &Uuid,
    include_routing_pre_observation: bool,
) -> Result<i64, (StatusCode, Json<ApiError>)> {
    let job_id_text = job_id.to_string();
    // Scope by project_id (indexed) before the JSONB metadata filter. Every
    // message for a job lives in that job's project, so this cannot change the
    // count — but without it the query is a full-table seqscan of
    // conversation_messages across all tenants on every agent completion, which
    // drains the connection pool as the table grows.
    let row = transaction
        .query_one(
            "select count(*)::bigint
             from conversation_messages
             where project_id = $1
               and coalesce(metadata #>> '{jobId}', metadata #>> '{job_id}') = $2
               and lower(coalesce(metadata #>> '{messageType}', metadata #>> '{message_type}', '')) in (
                   'command_execution',
                   'mcp_tool_call',
                   'web_search',
                   'file_change'
               )
               and (
                   $3::boolean
                   or metadata #>> '{details,source}' is distinct from $4
               )",
            &[
                project_id,
                &job_id_text,
                &include_routing_pre_observation,
                &ROUTING_PRE_OBSERVATION_SOURCE,
            ],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to count agent job tool updates for metrics: {error}"
            ))
        })?;
    Ok(row.get::<_, i64>(0).max(0))
}

/// The job's steps for its reply, as [`crate::chat_activity::turn_steps_record`] stores them:
/// read from the step messages its runtime posted, oldest first. None when it has none.
async fn load_turn_steps_record(
    transaction: &tokio_postgres::Transaction<'_>,
    project_id: &Uuid,
    job_id: &Uuid,
) -> Result<Option<JsonValue>, (StatusCode, Json<ApiError>)> {
    let job_id_text = job_id.to_string();
    // One more than the record reads, so a read cut short is known as one.
    let row_limit =
        i64::try_from(crate::chat_activity::MAX_TURN_STEP_MESSAGES + 1).unwrap_or(i64::MAX);
    // Scoped by project_id (indexed) before the JSONB filter, as the count above. Only the
    // messages a runtime or the controller wrote (a person's recorded message has its author),
    // and of each only the fields the record keeps: a command's output and its event stay put.
    let rows = transaction
        .query(
            "select jsonb_build_object(
                 'messageType', coalesce(metadata -> 'messageType', metadata -> 'message_type'),
                 'activity', metadata -> 'activity',
                 'details', jsonb_build_object(
                     'itemId', metadata #> '{details,itemId}',
                     'status', metadata #> '{details,status}',
                     'exitCode', coalesce(metadata #> '{details,exitCode}', metadata #> '{details,exit_code}'),
                     'paths', metadata #> '{details,paths}'
                 )
             ) as metadata
             from conversation_messages
             where project_id = $1
               and role = 'assistant'
               and created_by is null
               and coalesce(metadata #>> '{jobId}', metadata #>> '{job_id}') = $2
               and lower(coalesce(metadata #>> '{messageType}', metadata #>> '{message_type}', '')) in (
                   'command_execution',
                   'mcp_tool_call',
                   'web_search',
                   'file_change'
               )
             order by created_at asc, id asc
             limit $3",
            &[project_id, &job_id_text, &row_limit],
        )
        .await
        .map_err(|error| internal_error(format!("failed to read the agent job's steps: {error}")))?;
    let metadata: Vec<JsonValue> = rows
        .iter()
        .filter_map(|row| row.try_get::<_, JsonValue>("metadata").ok())
        .collect();
    Ok(crate::chat_activity::turn_steps_record(&metadata))
}

fn attach_lease_metrics_to_metadata(
    metadata: JsonValue,
    lease_metrics: Option<&AgentLeaseMetrics>,
) -> JsonValue {
    let Some(lease_metrics) = lease_metrics else {
        return metadata;
    };

    let Ok(metrics_value) = serde_json::to_value(lease_metrics) else {
        return metadata;
    };

    match metadata {
        JsonValue::Object(mut map) => {
            map.insert("leaseMetrics".to_string(), metrics_value);
            JsonValue::Object(map)
        }
        other => other,
    }
}

fn sanitize_postgres_text(value: &str) -> String {
    if value.contains('\0') {
        value.replace('\0', "\u{FFFD}")
    } else {
        value.to_string()
    }
}

fn sanitize_json_for_postgres(value: JsonValue) -> JsonValue {
    match value {
        JsonValue::String(value) => JsonValue::String(sanitize_postgres_text(&value)),
        JsonValue::Array(values) => {
            JsonValue::Array(values.into_iter().map(sanitize_json_for_postgres).collect())
        }
        JsonValue::Object(values) => JsonValue::Object(
            values
                .into_iter()
                .map(|(key, value)| (key, sanitize_json_for_postgres(value)))
                .collect(),
        ),
        other => other,
    }
}

#[instrument(skip(state, payload))]
pub(crate) async fn agent_login(
    axum::extract::State(state): axum::extract::State<AppState>,
    headers: RedactedHeaders,
    axum::Json(payload): axum::Json<AgentLoginRequest>,
) -> Result<Json<runtime::RuntimeRegisterResponse>, (StatusCode, Json<ApiError>)> {
    let auth_context = authenticate_request(&state.config, &headers).await?;
    if auth_context.scoped_claims.is_some() {
        // `/agent/login` is the user/service bootstrap for self-hosted
        // runtimes. Letting an already-issued runtime/agent token bootstrap a
        // fresh runtime turns any stale hosted generation into a token-renewal
        // oracle after its lease has rotated or stopped.
        return Err(unauthorized(
            "agent login requires user or service-role authorization",
        ));
    }

    let project_id = Uuid::from_str(payload.project_id.trim())
        .map_err(|_| bad_request("projectId must be a valid UUID"))?;
    let runtime_provider = payload
        .runtime_type
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "self-hosted".to_string());
    if !runtime::provider_is_self_hosted(&state, &runtime_provider) {
        return Err(forbidden(
            "agent login may bootstrap only a private self-hosted runtime",
        ));
    }
    let runtime_owner = auth_context
        .user_id
        .or_else(|| {
            auth_context
                .is_service_role
                .then_some(state.config.service_runtime_user_id)
                .flatten()
        })
        .ok_or_else(|| unauthorized("agent login requires an authenticated runtime owner"))?;
    let idle_ttl_seconds = coerce_idle_ttl(payload.idle_ttl_seconds);
    let display_name = payload
        .display_name
        .as_ref()
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
        .map(|value| value.to_string());

    let mut connection = state
        .pool
        .get()
        .await
        .map_err(|error| internal_error(format!("failed to get connection: {error}")))?;
    let transaction = connection
        .transaction()
        .await
        .map_err(|error| internal_error(format!("failed to start transaction: {error}")))?;

    // A person's login admits a machine for them: serialize it with a
    // membership change's fence for that person (see `runtime::revocation`).
    if let Some(owner) = runtime::self_hosted_person_owner(&state, Some(runtime_owner)) {
        runtime::share_runtime_owner_lock(&transaction, owner).await?;
    }

    let project = load_project_record(&transaction, &project_id).await?;

    ensure_project_write_access(&transaction, &project, &auth_context, None).await?;

    let runtime = runtime::ensure_runtime_record(
        &transaction,
        &project_id,
        Some(Uuid::new_v4()),
        &runtime_provider,
        idle_ttl_seconds,
        display_name.as_deref(),
        Some(json!({ "source": "agent_login" })),
        true,
    )
    .await?;
    // The access check above read the space without a lock. Read it again
    // under a share lock now that the new runtime row is held, as
    // registration does: a delete that raced the login is refused here, or
    // waits for it and then stops the runtime it made ready.
    ensure_project_not_deleted(&transaction, &project_id, true, StatusCode::GONE).await?;

    let runtime = runtime::mark_runtime_ready(&transaction, &runtime.id, idle_ttl_seconds).await?;

    let runtime_generation = Uuid::new_v4();
    let mut runtime_capabilities = runtime.capabilities.clone();
    runtime::set_runtime_generation_capability(&mut runtime_capabilities, runtime_generation);
    if !runtime_capabilities.is_object() {
        runtime_capabilities = json!({});
    }
    runtime::set_self_hosted_access_attestation(
        runtime_capabilities
            .as_object_mut()
            .expect("self-hosted capabilities normalized to an object"),
        runtime_owner,
    );
    transaction
        .execute(
            "update runtimes set capabilities = $2, updated_at = now() where id = $1",
            &[&runtime.id, &runtime_capabilities],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to persist agent login runtime generation: {error}"
            ))
        })?;

    runtime::record_runtime_event(
        &transaction,
        &runtime.id,
        &project.id,
        "login",
        json!({
            "provider": runtime_provider,
            "idle_ttl_seconds": idle_ttl_seconds,
            "strict_mode": state.config.strict_mode,
            "dev_isolation_mode": state.config.dev_isolation_mode,
            "display_name": display_name,
        }),
    )
    .await?;

    transaction
        .commit()
        .await
        .map_err(|error| internal_error(format!("failed to commit agent login: {error}")))?;

    let agent_token = issue_agent_token_for_runtime(
        &state.config,
        &project_id,
        &runtime.id,
        None,
        Some(runtime_generation),
        &runtime.provider,
        &runtime_capabilities,
    )?;
    let agent_token_issued_at =
        DateTime::<Utc>::from_timestamp(agent_token.issued_at, 0).map(|dt| dt.to_rfc3339());
    let agent_token_expires_at =
        DateTime::<Utc>::from_timestamp(agent_token.expires_at, 0).map(|dt| dt.to_rfc3339());
    let proxy = issue_proxy_envelope(
        &state.config,
        &project_id,
        &runtime.id,
        None,
        None,
        None,
        None,
        None,
        None,
    );

    info!(
        runtime_id = %runtime.id,
        project_id = %project_id,
        expires_in = agent_token.expires_in,
        "agent login issued new token"
    );
    publish_controller_event(
        &state.events,
        "runtime.login",
        Some(project.id),
        None,
        None,
        None,
        json!({
            "runtimeId": runtime.id,
            "strictMode": state.config.strict_mode,
            "devIsolationMode": state.config.dev_isolation_mode,
            "agentTokenIssuedAt": agent_token_issued_at,
            "agentTokenExpiresAt": agent_token_expires_at,
            "agentTokenTtl": agent_token.expires_in,
            "agentTokenScopes": agent_token.scopes,
        }),
    );

    Ok(Json(runtime::RuntimeRegisterResponse {
        runtime_id: runtime.id,
        agent_token: agent_token.token,
        agent_token_issued_at,
        agent_token_expires_at,
        agent_token_scopes: Some(agent_token.scopes.clone()),
        agent_token_ttl: Some(agent_token.expires_in),
        lease_url: state.config.lease_path.clone(),
        heartbeat_url: state.config.heartbeat_path.clone(),
        stop_url: Some(state.config.stop_path.clone()),
        lease_id: None,
        proxy,
        runtime_token: None,
    }))
}

#[instrument(skip(state, payload))]
pub(crate) async fn agent_lease(
    axum::extract::State(state): axum::extract::State<AppState>,
    headers: RedactedHeaders,
    axum::Json(payload): axum::Json<AgentLeasePayload>,
) -> Result<Json<AgentLeaseResponse>, (StatusCode, Json<ApiError>)> {
    let AgentLeasePayload {
        max,
        lease_seconds: payload_lease_seconds,
        runtime_id: runtime_id_raw,
        resources,
        supports_workspace_token,
        wait_ms,
        poll_interval_ms,
    } = payload;

    let token = extract_agent_token(&headers)?;
    let claims = verify_agent_token_with_scopes(&state.config, token, &["agent.lease"])?;
    let TokenContext {
        project_id,
        runtime_id: token_runtime_id,
        lease_id: token_lease_id,
        runtime_generation: token_runtime_generation,
    } = claims;
    // Leasing exposes job payloads and conversation history. Always require a
    // signed machine identity so runtime ownership and generation checks run,
    // including when a caller minted only the public agent.lease scope.
    let runtime_id =
        token_runtime_id.ok_or_else(|| unauthorized("agent token missing runtime scope"))?;
    info!(project_id = %project_id, "agent lease request");
    let runtime_override = runtime_id_raw
        .as_deref()
        .and_then(|value| Uuid::from_str(value).ok());

    // A request body is not an identity credential. Even outside strict mode,
    // a runtime-scoped agent token may only lease as its signed runtime ID;
    // otherwise exact Personal Browser targets can be spoofed by a teammate's
    // runtime in the same project.
    if !runtime_override_matches_token_scope(token_runtime_id, runtime_override) {
        return Err(forbidden(
            "runtime override does not match agent token runtime scope",
        ));
    }

    // One checkout serves the whole poll: the preference check below, the
    // idle check and, when there may be work, the leasing transaction.
    let mut connection = state
        .pool
        .get()
        .await
        .map_err(|error| internal_error(format!("failed to get connection: {error}")))?;
    let mut allow_untargeted_jobs = true;
    if let Some(preference) = state.runtime_preferences.get(&project_id).await {
        if let Some(preferred_runtime_id) = preference.runtime_id {
            if runtime_id != preferred_runtime_id
                && runtime::picked_runtime_holds_unpinned_jobs(
                    &state,
                    &*connection,
                    &project_id,
                    &preferred_runtime_id,
                )
                .await?
            {
                publish_controller_event(
                    &state.events,
                    "runtime.dev_isolation",
                    Some(project_id),
                    None,
                    None,
                    None,
                    json!({
                        "action": "lease_restricted_to_targeted_jobs",
                        "preferredRuntimeId": preferred_runtime_id,
                        "requestedRuntimeId": runtime_id,
                        "source": preference.source,
                    }),
                );
                info!(
                    project_id = %project_id,
                    preferred_runtime = %preferred_runtime_id,
                    requested_runtime = %runtime_id,
                    "restricting lease to targeted jobs (preferred runtime pinned)"
                );
                allow_untargeted_jobs = false;
            }
        }
    }
    let requested_lease_seconds = payload_lease_seconds as i32;
    let mut lease_seconds = std::cmp::max(requested_lease_seconds, 30);
    if state.config.dev_isolation_mode {
        lease_seconds = lease_seconds.min(120);
        if lease_seconds != std::cmp::max(requested_lease_seconds, 30) {
            publish_controller_event(
                &state.events,
                "runtime.dev_isolation",
                Some(project_id),
                None,
                None,
                None,
                json!({
                    "action": "lease_seconds_clamped",
                    "requested": requested_lease_seconds,
                    "effective": lease_seconds,
                    "runtimeId": runtime_id
                }),
            );
        }
    }
    let mut max_jobs = max.clamp(1, 5);
    if state.config.strict_mode && max_jobs > 1 {
        warn!(
            project_id = %project_id,
            "strict mode clamps leased job count to 1"
        );
        max_jobs = 1;
    }

    // A runtime that asks to wait is held instead of answered empty, so a job
    // queued just after its last poll is found at once rather than up to a
    // whole poll interval later. Registering for the wake before the first
    // idle check means a job committed in between still wakes it.
    let lease_hold = wait_ms
        .map(|ms| std::time::Duration::from_millis(ms).min(LEASE_WAIT_MAX))
        .filter(|wait| !wait.is_zero())
        .map(|wait| LeaseHold {
            deadline: tokio::time::Instant::now() + wait,
            recheck: poll_interval_ms
                .map(std::time::Duration::from_millis)
                .unwrap_or(LEASE_WAIT_RECHECK)
                .clamp(LEASE_WAIT_RECHECK_MIN, LEASE_WAIT_RECHECK),
            waker: state.events.lease_waker(project_id),
        });
    let mut notified = std::pin::pin!(lease_hold.as_ref().map(|hold| hold.waker.notified()));
    if let Some(armed) = notified.as_mut().as_pin_mut() {
        armed.enable();
    }
    // Both paths validate the runtime's current binding. Only then may a
    // poll replace the limits used for placement, even when it finds no work.
    let record_resources = async {
        if let Some(resources) = resources {
            state
                .runtime_resource_usage
                .set(runtime_id, resources)
                .await;
        }
    };
    let lock = match lease_poll_preflight(
        &state,
        &connection,
        &project_id,
        &runtime_id,
        token_lease_id,
        token_runtime_generation,
    )
    .await?
    {
        LeasePoll::Validate(lock) => lock,
        LeasePoll::Idle(retry_in) => {
            record_resources.await;
            if let (Some(hold), Some(armed)) = (lease_hold.as_ref(), notified.as_mut().as_pin_mut())
            {
                drop(connection);
                let answer = hold_lease_poll(
                    &state,
                    hold,
                    retry_in,
                    armed,
                    &project_id,
                    &runtime_id,
                    token_lease_id,
                    token_runtime_generation,
                )
                .await?;
                return Ok(Json(answer));
            }
            info!(project_id = %project_id, "agent lease returned no jobs");
            return Ok(Json(AgentLeaseResponse {
                jobs: Vec::new(),
                waited: false,
                claude_code_try_again: Vec::new(),
            }));
        }
        LeasePoll::TryAgain(claude_code_try_again) => {
            record_resources.await;
            info!(project_id = %project_id, "agent lease returned no jobs");
            return Ok(Json(AgentLeaseResponse {
                jobs: Vec::new(),
                waited: false,
                claude_code_try_again,
            }));
        }
    };
    let mut transaction = connection
        .transaction()
        .await
        .map_err(|error| internal_error(format!("failed to start transaction: {error}")))?;
    let mut leasing = ensure_runtime_can_lease(
        &state,
        &transaction,
        &project_id,
        &runtime_id,
        token_lease_id,
        token_runtime_generation,
        lock,
    )
    .await?;
    if leasing.touch_due && matches!(lock, ReportingLock::Check) {
        // Release the read lock before competing for the writer lock.
        // Recheck the entire binding, including attachment support.
        end_report_check(transaction).await?;
        transaction = connection
            .transaction()
            .await
            .map_err(|error| internal_error(format!("failed to start transaction: {error}")))?;
        leasing = ensure_runtime_can_lease(
            &state,
            &transaction,
            &project_id,
            &runtime_id,
            token_lease_id,
            token_runtime_generation,
            ReportingLock::Touch,
        )
        .await?;
    }
    record_resources.await;
    if leasing.touch_due {
        runtime::touch_runtime_last_seen(&transaction, &runtime_id).await?;
    }
    let LeasingRuntime {
        is_private_self_hosted: runtime_is_private_self_hosted,
        accepts_attachment_downloads,
        ..
    } = leasing;

    let mut jobs = Vec::new();
    let mut batch_mode = AgentLeaseBatchMode::None;
    let mut batch_conversation_id: Option<Uuid> = None;
    let mut batch_group_id: Option<String> = None;
    for _ in 0..max_jobs {
        match lease_next_agent_job(
            &transaction,
            &project_id,
            Some(&runtime_id),
            lease_seconds,
            allow_untargeted_jobs,
            batch_mode == AgentLeaseBatchMode::ReadOnly,
            batch_mode == AgentLeaseBatchMode::ExactWriteScoped,
            batch_mode != AgentLeaseBatchMode::None,
            batch_conversation_id.as_ref(),
            batch_group_id.as_deref(),
            // Platform AI jobs run only on Instafy-hosted runtimes, so a
            // desktop or self-hosted machine never leases them. This holds
            // with MANAGED_AI_ENABLED=false too. The controller then refuses
            // the managed credential lease, so only a proxy's own static key
            // can serve a credential-less token, and a private runtime calls
            // the proxy this controller names (the job's envelope) unless its
            // owner overrides PROXY_BASE_URL. That key belongs to the
            // deployment, not to the machine's owner, and the controller
            // cannot tell which proxy the machine will call, so the rule does
            // not depend on the flag.
            runtime_is_private_self_hosted,
        )
        .await?
        {
            Some(mut job) => {
                crate::chat_attachments::strip_attachment_downloads(&mut job.payload);
                // Advertise rendering only on the lease. Older controllers leave
                // the runtime's plain-text time guidance in place.
                if let Some(payload) = job.payload.as_object_mut() {
                    payload.insert("timeReferences".into(), JsonValue::Bool(true));
                    payload.insert("timeWindowReferences".into(), JsonValue::Bool(true));
                    payload.insert("connectedChatReferences".into(), JsonValue::Bool(true));
                }
                let is_read_only_job = job_has_read_only_write_scope(&job);
                let is_exact_write_scoped_job = job_has_exact_owned_write_scope(&job);
                let is_runtime_spread_job = job_requests_runtime_spread(&job);
                let job_batch_group_id =
                    extract_multi_agent_group_id_from_job_payload(&job.payload);
                let (agent_handle, agent_display_name, agent_description) =
                    extract_agent_prompt_identity_from_job_payload(&job.payload);
                // A local-engine turn's traffic goes from its person's own
                // Claude Code under their own sign-in, never through the
                // Instafy proxy: it gets no envelope (crate::claude_code_lane).
                let local_engine = job.engine.is_some();
                let calls_models = crate::dispatch::dispatch_requires_ai_access(
                    job.intent.as_deref().unwrap_or_default(),
                );
                let support_subscription_only = crate::automations::subscription::check_job(
                    &transaction,
                    job.id,
                    job.credential_id,
                    &job.payload,
                )
                .await?;
                // Every job token names this lease attempt. A platform job's
                // record keeps its hash, so metering accepts only the token
                // minted here for this attempt.
                job.proxy = if local_engine {
                    None
                } else {
                    issue_proxy_envelope(
                        &state.config,
                        &project_id,
                        &runtime_id,
                        job.run_id.as_ref(),
                        job.credential_id.as_ref(),
                        Some(ProxyJobBinding {
                            job_id: job.id,
                            lease_attempt: job.lease_attempts,
                            persistent: job.persistent,
                            support_subscription_only,
                            native_web_search: !support_subscription_only
                                && crate::credentials::job_allows_native_web_search(
                                    &transaction,
                                    &state.config,
                                    crate::credentials::NativeSearchJob {
                                        credential_id: job.credential_id.as_ref(),
                                        run_id: job.run_id.as_ref(),
                                        intent: job.intent.as_deref(),
                                    },
                                )
                                .await?,
                            calls_models,
                        }),
                        agent_handle.as_deref(),
                        agent_display_name.as_deref(),
                        agent_description.as_deref(),
                    )
                };
                // Bind only a platform job, by the predicate dispatch writes
                // its record by (no credential, an intent that needs AI). BYO
                // and terminal leases skip the write and never touch the
                // metering table, and so does a local-engine turn, which has
                // no credential and no record.
                let platform_job = job.credential_id.is_none() && calls_models && !local_engine;
                if let Some(proxy) = job.proxy.as_ref().filter(|_| platform_job) {
                    crate::ai_metering::job_record::bind_job_token(
                        &transaction,
                        &job.id,
                        job.lease_attempts,
                        &proxy.token,
                    )
                    .await?;
                }
                jobs.push(job);
                // A local-engine turn is never batched: it has no plan group,
                // so no continuation could match it, and this holds whatever
                // those rules become.
                if local_engine {
                    break;
                }
                if jobs.len() == 1 {
                    if is_runtime_spread_job {
                        break;
                    } else if is_read_only_job && job_batch_group_id.is_some() {
                        batch_mode = AgentLeaseBatchMode::ReadOnly;
                        batch_conversation_id =
                            jobs.first().and_then(|leased| leased.conversation_id);
                        batch_group_id = job_batch_group_id;
                    } else if is_exact_write_scoped_job && job_batch_group_id.is_some() {
                        batch_mode = AgentLeaseBatchMode::ExactWriteScoped;
                        batch_conversation_id =
                            jobs.first().and_then(|leased| leased.conversation_id);
                        batch_group_id = job_batch_group_id;
                    } else {
                        break;
                    }
                }
            }
            None => break,
        }
    }

    transaction
        .commit()
        .await
        .map_err(|error| internal_error(format!("failed to commit agent lease: {error}")))?;

    // Nothing this runtime may take yet, though the idle check counted queued
    // work (a plan worker waiting for a slot, untargeted work while another
    // runtime is pinned) or its last_seen was due. A runtime that asked to wait
    // is held as an idle one would be, rather than sent back to polling blind.
    if jobs.is_empty() {
        if let (Some(hold), Some(armed)) = (lease_hold.as_ref(), notified.as_mut().as_pin_mut()) {
            drop(connection);
            let answer = hold_lease_poll(
                &state,
                hold,
                None,
                armed,
                &project_id,
                &runtime_id,
                token_lease_id,
                token_runtime_generation,
            )
            .await?;
            return Ok(Json(answer));
        }
    }

    if !jobs.is_empty() {
        attach_controller_tokens(
            &state.config,
            Some(&runtime_id),
            token_lease_id.as_ref(),
            token_runtime_generation,
            supports_workspace_token,
            &mut jobs,
        );

        // UI relies on controller events for run status updates. When a runtime leases a queued job we
        // mark the run as in_progress (see `lease_next_agent_job`) and emit a `run.progress` event so
        // Studio can switch from "Starting…" to "Thinking…" without waiting for the first agent update.
        for job in jobs.iter() {
            let Some(run_uuid) = job.run_id else {
                continue;
            };
            let (event_session, event_conversation, run_payload) =
                match load_run_snapshot(&mut *connection, &run_uuid).await {
                    Ok(Some(snapshot)) => {
                        // Stop may have committed after the lease transaction.
                        // Do not announce its canceled job as newly running.
                        if snapshot.status == "canceled" {
                            continue;
                        }
                        let session = snapshot.session_id;
                        let conversation = snapshot.conversation_id.or(job.conversation_id);
                        let run_json = run_snapshot_to_json(&snapshot);
                        (session, conversation, run_json)
                    }
                    Ok(None) => {
                        warn!(run_id = %run_uuid, "run snapshot missing after job lease");
                        (None, job.conversation_id, JsonValue::Null)
                    }
                    Err((status, Json(api_error))) => {
                        warn!(
                            run_id = %run_uuid,
                            status = status.as_u16(),
                            error = %api_error.message,
                            "failed to load run snapshot after job lease"
                        );
                        (None, job.conversation_id, JsonValue::Null)
                    }
                };

            publish_controller_event_with_conversation(
                &state.events,
                "run.progress",
                Some(project_id),
                event_session,
                event_conversation,
                Some(run_uuid),
                Some(job.id),
                json!({
                    "status": "in_progress",
                    "stage": "agent:leased",
                    "percent": 1,
                    "jobId": job.id,
                    "leaseMetrics": &job.lease_metrics,
                    "writeScope": extract_write_scope_from_job_payload(&job.payload),
                    "multiAgentPlan": extract_multi_agent_plan_from_job_payload(&job.payload),
                    "run": run_payload,
                }),
            );
        }

        // Which chat made each of the space's pages, as of this lease: the
        // runtime holds another chat's page for the turn from it. A
        // local-engine turn gets no pages, as it gets no attachment URLs
        // below.
        let mut leased: Vec<crate::previews::LeasedPages<'_>> = jobs
            .iter_mut()
            .filter(|job| job.engine.is_none())
            .map(|job| crate::previews::LeasedPages {
                project_id: job.project_id,
                payload: &mut job.payload,
            })
            .collect();
        crate::previews::add_space_pages(&connection, &mut leased).await;
        drop(leased);

        // Signed last, after the commit and with the pool slot returned, so
        // neither a row lock nor a database connection waits on Storage. The
        // events above never carry the URLs. A runtime that does not download
        // attachments gets no URLs; its prompt then names no attachment path
        // it could not open.
        drop(connection);
        if accepts_attachment_downloads {
            let storage = crate::chat_attachments::StorageAccess::from_config(
                &state.http_client,
                &state.config,
            );
            let mut leased: Vec<crate::chat_attachments::LeasedPayload<'_>> = jobs
                .iter_mut()
                .filter(|job| job.engine.is_none())
                .map(|job| crate::chat_attachments::LeasedPayload {
                    job_id: job.id,
                    project_id: job.project_id,
                    conversation_id: job.conversation_id,
                    payload: &mut job.payload,
                })
                .collect();
            crate::chat_attachments::add_attachment_downloads(storage.as_ref(), &mut leased).await;
        }
    }

    if jobs.is_empty() {
        info!(project_id = %project_id, "agent lease returned no jobs");
    } else {
        info!(
            project_id = %project_id,
            lease_count = jobs.len(),
            "agent lease returned work items"
        );
    }

    Ok(Json(AgentLeaseResponse {
        jobs,
        waited: false,
        claude_code_try_again: Vec::new(),
    }))
}

fn runtime_override_matches_token_scope(
    token_runtime_id: Option<Uuid>,
    runtime_override: Option<Uuid>,
) -> bool {
    match runtime_override {
        Some(runtime_override) => token_runtime_id == Some(runtime_override),
        None => true,
    }
}

fn runtime_record_can_lease(
    provider: &str,
    status: &str,
    capabilities: &JsonValue,
    is_private_self_hosted: bool,
) -> bool {
    if !matches!(status, "ready" | "running") {
        return false;
    }
    if is_private_self_hosted && runtime::self_hosted_owner_user_id(capabilities).is_none() {
        return false;
    }
    let personal_browser = capabilities
        .get("personalBrowser")
        .or_else(|| capabilities.get("personal_browser"));
    let Some(personal_browser) = personal_browser else {
        return true;
    };
    let provider_is_self_hosted =
        provider.trim().to_ascii_lowercase().replace('_', "-") == "self-hosted";
    let has_valid_owner = personal_browser.get("enabled").and_then(JsonValue::as_bool)
        == Some(true)
        && personal_browser
            .get("ownerUserId")
            .or_else(|| personal_browser.get("owner_user_id"))
            .and_then(JsonValue::as_str)
            .and_then(|value| Uuid::parse_str(value.trim()).ok())
            .is_some();
    provider_is_self_hosted && has_valid_owner
}

/// What the lease route needs to know about a runtime that may lease.
struct LeasingRuntime {
    touch_due: bool,
    is_private_self_hosted: bool,
    /// The runtime downloads `attachment_downloads` before a turn.
    accepts_attachment_downloads: bool,
}

// A local-engine job never carries routing metadata. Recheck the checkout
// recorded on the run instead, so another machine with that login cannot
// silently move the work to an unrelated folder. The same test applies to
// the two proxy turns. Skip the lookup on ordinary proxy jobs.
macro_rules! checkout_allows_lease {
    ($runtime:literal) => {
        concat!(
            "((aj.engine is null and aj.payload #> '{metadata,parallelDecision,split}' is distinct from 'true'::jsonb
                and aj.payload #> '{metadata,parallelDecision,discovery}' is distinct from 'true'::jsonb)
              or not exists (
                  select 1 from runs work where work.id = aj.run_id
                    and (work.metadata #> '{parallelDecision,split}' = 'true'::jsonb
                         or work.metadata #> '{parallelDecision,discovery}' = 'true'::jsonb)
                    and not exists (
                        select from origin_instances i join workspace_origins o on o.id = i.origin_id
                         where i.project_id = aj.project_id and o.project_id = aj.project_id
                           and i.runtime_id = ", $runtime, "
                           and not coalesce(", crate::message_turns::late_evidence_helper!("aj", "work"), ", false)
                           and (work.metadata #> '{parallelDecision,evidence}' is distinct from 'true'::jsonb
                                or exists (select from runtimes reader where reader.id = i.runtime_id
                                     and reader.capabilities -> 'evidenceChecks' = 'true'::jsonb
                                     and (aj.payload #> '{metadata,parallelDecision,discovery}' is distinct from 'true'::jsonb
                                          or reader.capabilities -> 'evidenceDiscovery' = 'true'::jsonb)))
                           and i.status = 'online' and o.metadata -> 'savesToSpaceGit' = 'true'::jsonb
                           and i.origin_id::text = work.metadata #>> '{parallelDecision,originId}'
                    )
              ))"
        )
    };
}

// A target alone is a preference. Stop/requeue or deleting a runtime can
// clear that FK, and spread can bypass it. Check the controller's original
// requirement both when choosing a job and when locking it for the lease.
macro_rules! placement_allows_lease {
    ($runtime:literal) => {
        concat!(
            "(not (aj.payload ? 'required_runtime_id') or (aj.target_runtime_id = ",
            $runtime,
            " and aj.payload ->> 'required_runtime_id' = aj.target_runtime_id::text)) and ",
            checkout_allows_lease!($runtime)
        )
    };
}

// These queries name the job aj. A different target can run here only
// when this condition holds. The lease still checks team membership,
// device and owner restrictions, capacity and whether a peer goes first.
macro_rules! job_allows_spread {
    () => {
        "(lower(replace(coalesce(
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
          )) in ('true', '1', 'yes', 'on'))"
    };
}

pub(crate) use job_allows_spread;

// Use the stored job lane, never requester-supplied billing metadata. Both
// terminal commands and a person's own local engine have no credential.
macro_rules! platform_ai_job {
    ($job:literal) => {
        concat!(
            "(",
            $job,
            ".credential_id is null and ",
            $job,
            ".engine is null
             and lower(btrim(coalesce(",
            $job,
            ".intent, ''))) <> 'terminal_command')"
        )
    };
}
pub(crate) use platform_ai_job;

// Drop blocked candidates before ordering so one can't starve a runnable
// personal job. Admission rechecks under the policy lock before commit.
macro_rules! policy_blocks_job {
    ($job:literal) => {
        concat!(
            "(",
            crate::agent::platform_ai_job!($job),
            " and exists (select from project_ai_policies policy
                where policy.project_id = ",
            $job,
            ".project_id
                  and not policy.allow_managed_ai))"
        )
    };
}
pub(crate) use policy_blocks_job;

// Both the idle check and the locked selector compare provider holds to
// the database statement clock. A missing or non-numeric hold is absent.
macro_rules! turn_retry_deadline_ms {
    () => {
        "case when jsonb_typeof(aj.payload #> '{rateLimitRetry,heldUntilMs}') = 'number'
              then (aj.payload #>> '{rateLimitRetry,heldUntilMs}')::double precision end"
    };
}

macro_rules! worker_retry_deadline {
    () => {
        "case when jsonb_typeof(aj.payload #> '{metadata,multiAgentPlan,rateLimitRetry,holdMs}') = 'number'
              then aj.created_at
                   + (aj.payload #>> '{metadata,multiAgentPlan,rateLimitRetry,holdMs}')::double precision
                     * interval '1 millisecond' end"
    };
}

enum LeasePoll {
    /// An earlier recheck may be useful when the first retry hold ends.
    Idle(Option<std::time::Duration>),
    /// Idle too, but the runtime is answered at once: its person asked for
    /// these Claude Code logins, which it holds at their plan's limit, to be
    /// tried again.
    TryAgain(Vec<Uuid>),
    Validate(ReportingLock),
}

/// One unlocked read can prove a poll idle or suggest the first lock to
/// take. An overdue timestamp can save a transaction restart, but only
/// the locked validation can authorize leasing or touching the timestamp.
///
/// An idle poll avoids locking the runtime row and running the lease
/// query. This read answers such a poll on its own when all of these hold:
///
/// - the runtime is registered for the project, its token matches its current
///   generation and it may lease: [`ensure_runtime_can_lease`]'s checks, on the
///   same columns;
/// - its `last_seen_at` is younger than
///   [`runtime::RUNTIME_LAST_SEEN_TOUCH_INTERVAL_SECONDS`], so
///   [`runtime::touch_runtime_last_seen`] would not write it;
/// - no queued job of the project can be this runtime's. The lease query takes
///   only the project's queued jobs, but no job that runs once (one holding
///   device grants, or a local-engine turn) and can no longer start
///   (`device_grants::run_once_job_cannot_start`), and of those only one that
///   targets this runtime, targets none, or permits runtime spread
///   (a spread job may run on a runtime it does not target). A local-engine
///   turn counts only when this runtime could lease it now, by the lease
///   clause's own lane conditions (`claude_code_lane::lane_turn_runs_on`):
///   its person's runtime with Claude Code ready on the turn's login, while
///   this runtime runs fewer lane turns than it attests it runs at once. And
///   no other job counts while this runtime runs a lane turn
///   (`claude_code_lane::holds_a_lane_turn`). Such a turn
///   waits unpinned for its person's computer, possibly for days, held at a
///   plan's limit or for a login set up on another computer, and must not
///   keep this runtime, or any other of the space, from this read meanwhile.
///   Nor does work count that waits for a computer just back
///   (`runtime::waited_for_a_computer_just_back`).
///   A provider retry waits for both of its possible holds. Only a
///   previously leased job or a newly dispatched plan worker can carry
///   such a hold. Any older row without those markers still takes the
///   full check, which enforces both holds unconditionally.
///   This read counts every other such job, whatever the lease query's other
///   filters would say about it.
///
/// Anything else, a failed check or a failed read included, takes the leasing
/// transaction. Every lease and every refusal therefore still happens under
/// the row lock that orders it with a stop, and `last_seen_at` is written
/// exactly when it was before.
///
/// The one exception is a runtime whose space was deleted, refused here with
/// [`space_deleted`] once its token matches the runtime, work or none: nothing
/// brings a deleted space back, so that refusal needs no lock, and a machine
/// of a deleted space that keeps polling costs one read a poll, not a
/// transaction.
///
/// An idle poll of a runtime that holds a Claude Code login at its plan's
/// limit costs one more read, for whether that login's person asked to have it
/// tried again (`claude_code_lane::logins_to_try_again`).
async fn lease_poll_preflight(
    state: &AppState,
    client: &tokio_postgres::Client,
    project_id: &Uuid,
    runtime_id: &Uuid,
    token_lease_id: Option<Uuid>,
    token_runtime_generation: Option<Uuid>,
) -> Result<LeasePoll, (StatusCode, Json<ApiError>)> {
    let row = match client
        .query_typed_opt(
            concat!(
                "select r.provider, r.status, r.capabilities, r.active_lease_id,
                    p.status as project_status,
                    r.last_seen_at is not null
                      and r.last_seen_at >= now() - ($3::bigint * interval '1 second')
                      as seen_recently,
                    (
                      with candidates as materialized (
                        select case when aj.lease_attempts > 0 or aj.agent_role = 'worker'
                               then greatest(0::double precision,
                                    ",
                turn_retry_deadline_ms!(),
                " - extract(epoch from statement_timestamp()) * 1000,
                                    extract(epoch from (",
                worker_retry_deadline!(),
                " - statement_timestamp())) * 1000)
                               else 0 end as delay_ms
                        from agent_jobs aj
                        ",
                crate::claude_code_lane::lane_job_login!(),
                "
                        where aj.project_id = r.project_id
                          and aj.status = 'queued'
                          and ",
                placement_allows_lease!("r.id"),
                "
                          and not ",
                crate::message_turns::waits_for_an_earlier_turn!("aj"),
                "
                          and not ",
                crate::device_grants::run_once_job_cannot_start!("$4"),
                "
                          and not ",
                crate::sign_in_room::job_connection_is_gone!("aj"),
                "
                          and not ",
                policy_blocks_job!("aj"),
                "
                          and not ",
                runtime::waited_for_a_computer_just_back!("aj", "r"),
                "
                          and (
                              aj.target_runtime_id is null
                              or aj.target_runtime_id = r.id
                              or (
                                  (aj.payload #> '{metadata,runtimeRouting}' is not null
                                   or aj.payload #> '{metadata,runtime_routing}' is not null)
                                  and ",
                job_allows_spread!(),
                "
                              )
                          )
                          and (
                              aj.engine is null
                              or ",
                crate::claude_code_lane::lane_turn_runs_on!("r"),
                "
                          )
                          and (aj.engine is not null or not ",
                crate::claude_code_lane::holds_a_lane_turn!("r.id"),
                ")
                      )
                      -- Stop at the first job that could run now. Only
                      -- search all the delays if every candidate waits.
                      select coalesce(
                          (select delay_ms from candidates where delay_ms = 0 limit 1),
                          (select min(delay_ms) from candidates)
                      )
                    ) as next_job_ms
             from runtimes r
             join projects p on p.id = r.project_id
             where r.id = $1 and r.project_id = $2"
            ),
            typed![
                runtime_id,
                project_id,
                &runtime::RUNTIME_LAST_SEEN_TOUCH_INTERVAL_SECONDS,
                &crate::device_grants::GRANTED_TURN_START_WITHIN_SECONDS,
            ],
        )
        .await
    {
        Ok(Some(row)) => row,
        Ok(None) => return Ok(LeasePoll::Validate(ReportingLock::Check)),
        Err(error) => {
            warn!(
                ?error,
                runtime_id = %runtime_id,
                "idle lease check failed; leasing in a transaction"
            );
            return Ok(LeasePoll::Validate(ReportingLock::Check));
        }
    };
    let provider: String = row.get("provider");
    let status: String = row.get("status");
    let capabilities: JsonValue = row.get("capabilities");
    let active_lease_id: Option<Uuid> = row.get("active_lease_id");
    let project_status: String = row.get("project_status");
    let is_private_self_hosted =
        runtime::runtime_is_private_self_hosted(state, &provider, &capabilities);
    let token_matches = ensure_agent_token_runtime_binding_matches(
        &capabilities,
        token_lease_id,
        active_lease_id,
        token_runtime_generation,
        is_private_self_hosted,
    )
    .is_ok();
    if token_matches && project_status == "deleted" {
        return Err(space_deleted(StatusCode::GONE));
    }
    let seen_recently = row.get::<_, Option<bool>>("seen_recently");
    let next_job_ms = row.get::<_, Option<f64>>("next_job_ms");
    let may_lease = || {
        token_matches
            && runtime_record_can_lease(&provider, &status, &capabilities, is_private_self_hosted)
    };
    let retry_in = match (seen_recently, next_job_ms) {
        (Some(true), None) if may_lease() => None,
        (Some(true), Some(ms)) if ms > 0.0 && may_lease() => {
            Some(std::time::Duration::from_millis(ms.ceil() as u64))
        }
        (Some(false), _) if may_lease() => {
            return Ok(LeasePoll::Validate(ReportingLock::Touch));
        }
        _ => return Ok(LeasePoll::Validate(ReportingLock::Check)),
    };
    let try_again =
        crate::claude_code_lane::logins_to_try_again(client, runtime_id, &capabilities).await;
    Ok(if try_again.is_empty() {
        LeasePoll::Idle(retry_in)
    } else {
        LeasePoll::TryAgain(try_again)
    })
}

/// Keep ordinary lease and heartbeat checks compatible with other readers.
/// Two SHARE holders trying to update the same overdue runtime can deadlock.
/// A shared check finding a touch due reopens once before any other locks.
/// Its new transaction must validate all runtime state again, including
/// the age against the same transaction clock as touch_runtime_last_seen.
#[derive(Clone, Copy)]
enum ReportingLock {
    Check,
    Touch,
}

impl ReportingLock {
    fn query(self) -> &'static str {
        macro_rules! query {
            ($lock:literal) => {
                concat!("select r.provider, r.status, r.capabilities, r.active_lease_id,
                    p.status as project_status,
                    (r.last_seen_at is null
                     or r.last_seen_at < now() - ($3::bigint * interval '1 second')) as touch_due
             from runtimes r
             join projects p on p.id = r.project_id
             where r.id = $1 and r.project_id = $2
             ", $lock, " of r")
            };
        }
        match self {
            Self::Check => query!("for share"),
            Self::Touch => query!("for no key update"),
        }
    }
}

async fn end_report_check(
    transaction: tokio_postgres::Transaction<'_>,
) -> Result<(), (StatusCode, Json<ApiError>)> {
    transaction
        .rollback()
        .await
        .map_err(|error| internal_error(format!("failed to end runtime activity check: {error}")))
}

/// Validate that the runtime may lease jobs, and return whether it is a
/// private self-hosted runtime and whether it downloads chat attachments.
async fn ensure_runtime_can_lease(
    state: &AppState,
    transaction: &tokio_postgres::Transaction<'_>,
    project_id: &Uuid,
    runtime_id: &Uuid,
    token_lease_id: Option<Uuid>,
    token_runtime_generation: Option<Uuid>,
    lock: ReportingLock,
) -> Result<LeasingRuntime, (StatusCode, Json<ApiError>)> {
    // `of r`: a lock on the project row too would make every poll hold up a
    // delete of the space.
    let row = transaction
        .query_typed_opt(
            lock.query(),
            typed![
                runtime_id,
                project_id,
                &runtime::RUNTIME_LAST_SEEN_TOUCH_INTERVAL_SECONDS
            ],
        )
        .await
        .map_err(|error| internal_error(format!("failed to validate leasing runtime: {error}")))?;
    let Some(row) = row else {
        return Err(unauthorized(
            "agent token runtime is not registered for project",
        ));
    };
    let provider: String = row.get("provider");
    let status: String = row.get("status");
    let capabilities: JsonValue = row.get("capabilities");
    let active_lease_id: Option<Uuid> = row.get("active_lease_id");
    let project_status: String = row.get("project_status");
    let is_private_self_hosted =
        runtime::runtime_is_private_self_hosted(state, &provider, &capabilities);
    ensure_agent_token_runtime_binding_matches(
        &capabilities,
        token_lease_id,
        active_lease_id,
        token_runtime_generation,
        is_private_self_hosted,
    )?;
    if project_status == "deleted" {
        return Err(space_deleted(StatusCode::GONE));
    }
    if !runtime_record_can_lease(&provider, &status, &capabilities, is_private_self_hosted) {
        return Err(forbidden("runtime is not eligible to lease jobs"));
    }
    Ok(LeasingRuntime {
        touch_due: row.get("touch_due"),
        is_private_self_hosted,
        accepts_attachment_downloads: crate::chat_attachments::runtime_accepts_attachment_downloads(
            &capabilities,
        ),
    })
}

fn runtime_status_can_heartbeat(status: &str) -> bool {
    matches!(status, "ready" | "running" | "draining")
}

fn ensure_agent_token_runtime_is_active(status: &str) -> Result<(), (StatusCode, Json<ApiError>)> {
    if !runtime_status_can_heartbeat(status) {
        return Err(unauthorized("agent token runtime is no longer active"));
    }
    Ok(())
}

/// Return whether last_seen_at needs a touch. Only the job heartbeat
/// itself records it. Preview and proxy checks only validate the runtime.
pub(crate) async fn ensure_runtime_can_heartbeat(
    state: &AppState,
    transaction: &tokio_postgres::Transaction<'_>,
    project_id: &Uuid,
    runtime_id: &Uuid,
    token_lease_id: Option<Uuid>,
    token_runtime_generation: Option<Uuid>,
) -> Result<bool, (StatusCode, Json<ApiError>)> {
    check_heartbeat_runtime(
        state,
        transaction,
        project_id,
        runtime_id,
        token_lease_id,
        token_runtime_generation,
        ReportingLock::Check,
    )
    .await
}

async fn check_heartbeat_runtime(
    state: &AppState,
    transaction: &tokio_postgres::Transaction<'_>,
    project_id: &Uuid,
    runtime_id: &Uuid,
    token_lease_id: Option<Uuid>,
    token_runtime_generation: Option<Uuid>,
    lock: ReportingLock,
) -> Result<bool, (StatusCode, Json<ApiError>)> {
    // Serialize renewal with runtime stop. Safe stop holds this row FOR UPDATE
    // while it checks active jobs and changes their disposition. Whichever
    // transaction gets the runtime lock first therefore wins cleanly: a live
    // heartbeat renews before stop checks the lease, or a completed stop makes
    // the waiting heartbeat observe the terminal status and reject renewal.
    // Only the runtime row (`of r`): a delete of the space never waits on a
    // heartbeat.
    let row = transaction
        .query_typed_opt(
            lock.query(),
            typed![
                runtime_id,
                project_id,
                &runtime::RUNTIME_LAST_SEEN_TOUCH_INTERVAL_SECONDS
            ],
        )
        .await
        .map_err(|error| {
            internal_error(format!("failed to validate heartbeat runtime: {error}"))
        })?;

    let Some(row) = row else {
        return Err(unauthorized(
            "agent token runtime is not registered for project",
        ));
    };
    let status: String = row.get("status");
    let provider: String = row.get("provider");
    let capabilities: JsonValue = row.get("capabilities");
    let active_lease_id: Option<Uuid> = row.get("active_lease_id");
    let project_status: String = row.get("project_status");
    ensure_agent_token_runtime_binding_matches(
        &capabilities,
        token_lease_id,
        active_lease_id,
        token_runtime_generation,
        runtime::runtime_is_private_self_hosted(state, &provider, &capabilities),
    )?;
    // A conflict, as for a runtime that is no longer active: the agent ends
    // the turn on it, where it would renew its token on any other refusal and
    // keep the turn running.
    if project_status == "deleted" {
        return Err(space_deleted(StatusCode::CONFLICT));
    }
    if !runtime_status_can_heartbeat(&status) {
        return Err((
            StatusCode::CONFLICT,
            Json(ApiError::new("runtime is no longer active")),
        ));
    }

    Ok(row.get("touch_due"))
}

fn ensure_agent_token_generation_matches(
    token_lease_id: Option<Uuid>,
    active_lease_id: Option<Uuid>,
) -> Result<(), (StatusCode, Json<ApiError>)> {
    if token_lease_id != active_lease_id {
        return Err(unauthorized(
            "agent token runtime lease scope is no longer active",
        ));
    }
    Ok(())
}

fn ensure_agent_token_runtime_binding_matches(
    capabilities: &JsonValue,
    token_lease_id: Option<Uuid>,
    active_lease_id: Option<Uuid>,
    token_runtime_generation: Option<Uuid>,
    is_private_self_hosted: bool,
) -> Result<(), (StatusCode, Json<ApiError>)> {
    ensure_agent_token_generation_matches(token_lease_id, active_lease_id)?;
    if is_private_self_hosted {
        if runtime::self_hosted_owner_user_id(capabilities).is_none() {
            return Err(unauthorized(
                "private self-hosted runtime is missing its controller owner attestation",
            ));
        }
        runtime::ensure_bound_runtime_generation_matches(capabilities, token_runtime_generation)?;
    }
    Ok(())
}

/// What a runtime-scoped agent token is checked for.
#[derive(Clone, Copy, PartialEq, Eq)]
enum AgentTokenUse {
    /// Any general agent capability. Refused for a deleted space.
    General,
    /// A call about one of the runtime's jobs: its messages, its active-turn
    /// inputs and its secrets. Refused for a deleted space with a conflict,
    /// as a heartbeat is: the agent ends the turn on a conflict, where on a
    /// 410 it keeps the turn running until the next heartbeat.
    Job,
    /// Completing a job. As [`AgentTokenUse::General`], except that
    /// `agent_complete` refuses a deleted space itself, after the receipt of
    /// a planning job the controller already ended, so that its usage is
    /// still billed.
    Completion,
    /// The agent's own stop, and the release retries of a stop quarantined
    /// in `cleanup_pending`. Open for a deleted space, whose stop they finish.
    Stop,
}

/// Validate that a runtime-scoped agent token belongs to the runtime's current
/// launch generation. Hosted runtime IDs can be reused across launches, so the
/// runtime ID alone is not sufficient authorization after a lease rotates.
async fn ensure_agent_token_matches_runtime_lease_for_use(
    state: &AppState,
    transaction: &tokio_postgres::Transaction<'_>,
    context: &TokenContext,
    runtime_id: &Uuid,
    token_use: AgentTokenUse,
) -> Result<(), (StatusCode, Json<ApiError>)> {
    if context.runtime_id != Some(*runtime_id) {
        return Err(unauthorized("agent token runtime scope mismatch"));
    }

    // `of r`: no agent call holds up a delete of the space.
    let row = transaction
        .query_typed_opt(
            "select r.provider, r.status, r.capabilities, r.active_lease_id,
                    p.status as project_status
             from runtimes r
             join projects p on p.id = r.project_id
             where r.id = $1 and r.project_id = $2
             for share of r",
            typed![runtime_id, &context.project_id],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to validate agent token runtime lease scope: {error}"
            ))
        })?;
    let Some(row) = row else {
        return Err(unauthorized(
            "agent token runtime is not registered for project",
        ));
    };
    let provider: String = row.get("provider");
    let status: String = row.get("status");
    let capabilities: JsonValue = row.get("capabilities");
    let active_lease_id: Option<Uuid> = row.get("active_lease_id");
    let project_status: String = row.get("project_status");
    ensure_agent_token_runtime_binding_matches(
        &capabilities,
        context.lease_id,
        active_lease_id,
        context.runtime_generation,
        runtime::runtime_is_private_self_hosted(state, &provider, &capabilities),
    )?;
    if project_status == "deleted" {
        match token_use {
            AgentTokenUse::General => return Err(space_deleted(StatusCode::GONE)),
            AgentTokenUse::Job => return Err(space_deleted(StatusCode::CONFLICT)),
            AgentTokenUse::Completion | AgentTokenUse::Stop => {}
        }
    }

    if token_use == AgentTokenUse::Stop && status == "requested" {
        if let Some(active_lease_id) = active_lease_id {
            let cleanup_pending = transaction
                .query_opt(
                    "select 1
                     from runtime_leases
                     where id = $1
                       and project_id = $2
                       and runtime_id = $3
                       and status = 'cleanup_pending'
                       and released_at is null
                     for share",
                    &[&active_lease_id, &context.project_id, runtime_id],
                )
                .await
                .map_err(|error| {
                    internal_error(format!(
                        "failed to validate cleanup-pending agent token lease scope: {error}"
                    ))
                })?;
            if cleanup_pending.is_some() {
                return Ok(());
            }
        }
    }

    ensure_agent_token_runtime_is_active(&status)
}

/// Validate that an agent token still belongs to the current active runtime
/// generation. Non-active runtimes cannot retain general agent capabilities.
pub(crate) async fn ensure_agent_token_matches_runtime_lease(
    state: &AppState,
    transaction: &tokio_postgres::Transaction<'_>,
    context: &TokenContext,
    runtime_id: &Uuid,
) -> Result<(), (StatusCode, Json<ApiError>)> {
    ensure_agent_token_matches_runtime_lease_for_use(
        state,
        transaction,
        context,
        runtime_id,
        AgentTokenUse::General,
    )
    .await
}

/// [`ensure_agent_token_matches_runtime_lease`] for a call about one of the
/// runtime's jobs (see [`AgentTokenUse::Job`]).
pub(crate) async fn ensure_agent_token_matches_runtime_lease_for_job(
    state: &AppState,
    transaction: &tokio_postgres::Transaction<'_>,
    context: &TokenContext,
    runtime_id: &Uuid,
) -> Result<(), (StatusCode, Json<ApiError>)> {
    ensure_agent_token_matches_runtime_lease_for_use(
        state,
        transaction,
        context,
        runtime_id,
        AgentTokenUse::Job,
    )
    .await
}

/// Stop/remove retries are the only operation retained by an exact runtime
/// generation after provider cleanup is quarantined. The runtime is no longer
/// generally active, but its unreleased `cleanup_pending` lease must remain
/// callable so the provider acknowledgement can finish the fenced stop. A
/// deleted space's runtime keeps them too.
pub(crate) async fn ensure_agent_token_matches_runtime_lease_for_stop(
    state: &AppState,
    transaction: &tokio_postgres::Transaction<'_>,
    context: &TokenContext,
    runtime_id: &Uuid,
) -> Result<(), (StatusCode, Json<ApiError>)> {
    ensure_agent_token_matches_runtime_lease_for_use(
        state,
        transaction,
        context,
        runtime_id,
        AgentTokenUse::Stop,
    )
    .await
}

fn attach_controller_tokens(
    config: &AppConfig,
    runtime_id: Option<&Uuid>,
    runtime_lease_id: Option<&Uuid>,
    runtime_generation: Option<Uuid>,
    supports_workspace_token: bool,
    jobs: &mut [AgentJob],
) {
    for job in jobs.iter_mut() {
        // `job.token.workspace-separated` is a protocol promise, not merely a
        // runtime feature flag: a current runtime fails closed when the marker
        // is present without the separate credential. Only advertise it for a
        // job that actually requires (and therefore attempts to mint) that
        // credential. If minting then fails, retaining the marker deliberately
        // prevents the runtime from falling back to the model-facing token.
        let separate_workspace_token =
            supports_workspace_token && job_requires_internal_workspace_token(job, runtime_id);
        // A local-engine turn gets no model-facing controller token, so no
        // `prompt.execute`, `fs.write` or Git token: nothing it runs can start
        // turns or automations in its person's name (crate::claude_code_lane).
        // It keeps the internal workspace token below, which its end-of-turn
        // save needs and the runtime never exports.
        let model_facing_token = if job.engine.is_some() {
            None
        } else {
            mint_job_controller_token(
                config,
                runtime_id,
                runtime_lease_id,
                runtime_generation,
                job,
                separate_workspace_token,
            )
        };
        if let Some(token) = model_facing_token {
            let MintedAccessToken {
                token,
                expires_at,
                scopes,
                ..
            } = token;

            job.controller_token = Some(token);
            job.controller_token_expires_at = Some(expires_at.to_rfc3339());
            job.controller_token_scopes = Some(scopes);
        }

        if separate_workspace_token {
            let Some(token) = mint_job_workspace_token(
                config,
                runtime_id,
                runtime_lease_id,
                runtime_generation,
                job,
            ) else {
                continue;
            };
            let MintedAccessToken {
                token,
                expires_at,
                scopes,
                ..
            } = token;

            job.workspace_token = Some(token);
            job.workspace_token_expires_at = Some(expires_at.to_rfc3339());
            job.workspace_token_scopes = Some(scopes);
        }
    }
    for job in jobs.iter_mut().filter(|job| !job.grants.is_empty()) {
        let subject = extract_controller_subject_user_id(job);
        job.grant_token = crate::device_grants::mint_grant_token(
            config,
            runtime_id,
            runtime_lease_id,
            runtime_generation,
            job.project_id,
            job.run_id,
            subject,
            &mut job.grants,
        );
    }
}

fn job_controller_token_scopes(job: &AgentJob) -> Vec<String> {
    let mut scopes = vec!["prompt.execute".to_string()];
    // Fail closed on model-controlled provider execution: this token goes to
    // the model's shell, so it carries no provider authority. A granted job's
    // device calls use the separate grant token the lease mints for its
    // broker alone (`device_grants.rs`).
    // Writable runtime jobs use this short-lived, project/runtime/run-bound
    // token to acquire a workspace lease and delegate an origin fs.write token
    // after Codex produces file changes. Every normalized read-only signal is
    // authoritative, including single-agent jobs that intentionally omit a
    // writeScope assignment, so those jobs cannot acquire write leases.
    if !job_declares_read_only_execution(job) {
        scopes.push("fs.write".to_string());
    }
    scopes
}

fn mint_job_controller_token(
    config: &AppConfig,
    runtime_id: Option<&Uuid>,
    runtime_lease_id: Option<&Uuid>,
    runtime_generation: Option<Uuid>,
    job: &AgentJob,
    workspace_token_separated: bool,
) -> Option<MintedAccessToken> {
    let subject_user = extract_controller_subject_user_id(job).or(config.service_runtime_user_id);
    let Some(subject_user) = subject_user else {
        return None;
    };

    let runtime_scope = runtime_id
        .or(job.leased_by_runtime_id.as_ref())
        .map(|id| id.to_string());

    let audience = runtime_scope
        .clone()
        .unwrap_or_else(|| job.project_id.to_string());

    // Start from the read-only-aware base scopes: `prompt.execute` plus a
    // conditional `fs.write` that the import-hardening pass withholds from jobs
    // that declare read-only execution.
    let support_event = job
        .payload
        .get(crate::automations::subscription::JOB_MARKER)
        .map(|_| crate::tokens::SupportEventLease {
            job_id: job.id,
            attempt: job.lease_attempts,
        });
    let mut scopes = if support_event.is_some() {
        // A private intake job can claim and read its own event. It cannot
        // start another turn, change automations or mint a Git token.
        vec![crate::automations::subscription::SCOPE.to_string()]
    } else {
        let mut scopes = job_controller_token_scopes(job);
        if (crate::space_connections::is_review(&job.payload)
            || crate::automations::deferral::adaptive(&job.payload))
            && job.lease_attempts > 1
        {
            scopes.push(crate::active_job_auth::review_lease_scope(
                job.id,
                job.lease_attempts,
            ));
        }
        scopes.push(crate::origins::JOB_GIT_TOKEN_MINT_SCOPE.to_string());
        scopes
    };
    if workspace_token_separated {
        scopes.push(crate::origins::JOB_TOKEN_SEPARATED_SCOPE.to_string());
    }

    let request = ScopedTokenRequest {
        audience,
        subject: subject_user.to_string(),
        project_id: job.project_id.to_string(),
        origin_id: None,
        runtime_id: runtime_scope,
        protocol: None,
        scopes,
        lease_id: runtime_lease_id.map(Uuid::to_string),
        run_id: job.run_id.map(|id| id.to_string()),
        prefer_runtime: None,
        // The event CLI uses the same grant to recheck the case after
        // a long turn. Both endpoints verify this precise lease on use.
        ttl_seconds: support_event.map(|_| 3600),
    };

    match crate::tokens::mint_job_token(config, request, runtime_generation, support_event) {
        Ok(token) => Some(token),
        Err((status, Json(error))) => {
            warn!(
                job_id = %job.id,
                project_id = %job.project_id,
                %status,
                error = %error.message,
                "failed to mint controller access token for job"
            );
            None
        }
    }
}

fn mint_job_workspace_token(
    config: &AppConfig,
    runtime_id: Option<&Uuid>,
    runtime_lease_id: Option<&Uuid>,
    runtime_generation: Option<Uuid>,
    job: &AgentJob,
) -> Option<MintedAccessToken> {
    if !job_requires_internal_workspace_token(job, runtime_id) {
        return None;
    }
    let subject_user = extract_controller_subject_user_id(job).or(config.service_runtime_user_id)?;
    let runtime_id = runtime_id.or(job.leased_by_runtime_id.as_ref())?;
    let run_id = job.run_id?;

    let request = ScopedTokenRequest {
        audience: runtime_id.to_string(),
        subject: subject_user.to_string(),
        project_id: job.project_id.to_string(),
        origin_id: None,
        runtime_id: Some(runtime_id.to_string()),
        protocol: None,
        scopes: vec![
            crate::origins::JOB_WORKSPACE_LEASE_WRITE_SCOPE.to_string(),
            crate::origins::JOB_ORIGIN_TOKEN_MINT_SCOPE.to_string(),
        ],
        lease_id: runtime_lease_id.map(Uuid::to_string),
        run_id: Some(run_id.to_string()),
        prefer_runtime: None,
        // This credential is kept internal to the runtime-agent and every
        // mutation revalidates the still-leased job plus current project
        // role. It must outlive long Codex turns so commit does not fail after
        // the shorter, model-facing controller token expires.
        ttl_seconds: Some(config.agent_token_ttl_seconds.max(3600)),
    };

    match mint_scoped_token_with_runtime_generation(config, request, runtime_generation) {
        Ok(token) => Some(token),
        Err((status, Json(error))) => {
            warn!(
                job_id = %job.id,
                project_id = %job.project_id,
                %status,
                error = %error.message,
                "failed to mint internal workspace token for job"
            );
            None
        }
    }
}

fn job_requires_internal_workspace_token(job: &AgentJob, runtime_id: Option<&Uuid>) -> bool {
    if crate::origins::job_allows_workspace_mutation(&job.payload) {
        return true;
    }

    // Claude Code verifies the internal token even in plan mode, and never
    // receives a model-facing token. Its computer and login are chosen at
    // lease, not dispatch. Only that computer may receive this credential.
    // Origin mutations still require job_allows_workspace_mutation.
    if job.engine.as_deref() == Some(crate::claude_code_lane::ENGINE) {
        return job.status == "leased"
            && job.claude_code_login_id.is_some()
            && runtime_id.is_some()
            && runtime_id == job.leased_by_runtime_id.as_ref()
            && job
                .payload
                .pointer("/metadata/execution_mode")
                .and_then(JsonValue::as_str)
                == Some("plan_only");
    }

    // A current runtime treats `job.token.workspace-separated` as a strict
    // protocol promise: the controller token can never double as the internal
    // workspace token. Shared Browser turns may carry a read-only workspace
    // scope, but the runtime verifies the separated credential before
    // entering that bounded lane. Issue it only when the database proves this
    // is the exact runtime selected at dispatch and leased now. Read-only
    // terminal commands stay on the unseparated controller token instead: the
    // runtime accepts it for non-workspace jobs, so the terminal lane never
    // receives a workspace credential it does not need. Although the protocol
    // requires the two workspace scopes, origin routes independently
    // revalidate writeIntent/writeScope against the active job, so a
    // read-only job cannot exercise either capability.
    let metadata = job.payload.get("metadata").and_then(JsonValue::as_object);
    let shared_browser = metadata
        .and_then(|metadata| {
            metadata
                .get("browserTransport")
                .or_else(|| metadata.get("browser_transport"))
        })
        .and_then(JsonValue::as_str)
        .map(|value| value.trim().to_ascii_lowercase().replace('_', "-"))
        .as_deref()
        == Some("shared");
    if !shared_browser {
        return false;
    }

    let Some(target_runtime_id) = job.target_runtime_id else {
        return false;
    };
    let leasing_runtime_id = runtime_id.copied().or(job.leased_by_runtime_id);
    leasing_runtime_id == Some(target_runtime_id)
        && job.leased_by_runtime_id == Some(target_runtime_id)
}

fn extract_controller_subject_user_id(job: &AgentJob) -> Option<Uuid> {
    job.payload
        .get("user_id")
        .and_then(JsonValue::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .and_then(|value| Uuid::from_str(value).ok())
}

#[instrument(skip(state, headers, payload))]
pub(crate) async fn agent_heartbeat(
    axum::extract::State(state): axum::extract::State<AppState>,
    headers: HeaderMap,
    axum::Json(payload): axum::Json<AgentHeartbeatPayload>,
) -> Result<Json<AgentHeartbeatResponseBody>, (StatusCode, Json<ApiError>)> {
    let token = extract_agent_token(&headers)?;
    let claims = verify_agent_token_with_scopes(&state.config, token, &["agent.heartbeat"])?;
    let TokenContext {
        project_id,
        runtime_id,
        lease_id,
        runtime_generation,
    } = claims;

    let AgentHeartbeatPayload {
        job_id,
        extend_seconds,
        resources,
    } = payload;

    let job_uuid =
        Uuid::from_str(&job_id).map_err(|_| bad_request("job_id must be a valid UUID"))?;

    let mut connection = state
        .pool
        .get()
        .await
        .map_err(|error| internal_error(format!("failed to get connection: {error}")))?;
    let mut transaction = connection
        .transaction()
        .await
        .map_err(|error| internal_error(format!("failed to start transaction: {error}")))?;

    let runtime_uuid = runtime_id.ok_or_else(|| {
        unauthorized("agent token missing runtime scope while strict mode is enabled")
    })?;

    let touch_due = ensure_runtime_can_heartbeat(
        &state,
        &transaction,
        &project_id,
        &runtime_uuid,
        lease_id,
        runtime_generation,
    )
    .await?;
    if touch_due {
        end_report_check(transaction).await?;
        transaction = connection
            .transaction()
            .await
            .map_err(|error| internal_error(format!("failed to start transaction: {error}")))?;
        if check_heartbeat_runtime(
            &state,
            &transaction,
            &project_id,
            &runtime_uuid,
            lease_id,
            runtime_generation,
            ReportingLock::Touch,
        )
        .await?
        {
            runtime::touch_runtime_last_seen(&transaction, &runtime_uuid).await?;
        }
    }

    // Runtime -> capacity -> job is the same lock order used by lease admission.
    // Late heartbeats must not restore an expired worker after another poll has
    // already consumed its slot. Existing active work can finish after a limit is lowered.
    let worker_capacity_available = crate::multi_agent_settings::worker_slot_available(
        &transaction,
        &project_id,
        Some(&job_uuid),
    )
    .await?;
    let extend_interval = extend_seconds
        .map(|value| value as f64)
        .unwrap_or(60.0)
        .max(30.0);

    let row = transaction
        .query_typed_opt(
            concat!("update agent_jobs
             set heartbeat_at = statement_timestamp(),
                 lease_expires_at = greatest(
                     statement_timestamp() + interval '1 second' * $4,
                     coalesce(lease_expires_at, statement_timestamp())
                 )
             where id = $1
               and project_id = $2
               and status = 'leased'
               and coalesce(leased_by_runtime_id, $3::uuid) = $3
               and ($5::bool
                    or coalesce(agent_role, payload #>> '{metadata,multiAgentPlan,role}', '') <> 'worker'
                    or lease_expires_at > statement_timestamp())
               -- A local-engine turn runs once: a lease of it that lapsed
               -- (a computer that slept) is never renewed, and the sweep
               -- fails it (crate::claude_code_lane).
               and (engine is null or lease_expires_at > statement_timestamp())
             returning lease_expires_at, ", platform_ai_job!("agent_jobs")),
            typed![
                &job_uuid,
                &project_id,
                &runtime_uuid,
                &extend_interval,
                &worker_capacity_available,
            ],
        )
        .await
        .map_err(|error| internal_error(format!("failed to update heartbeat: {error}")))?;

    // A late heartbeat could otherwise revive a lease that expired before
    // the owner disabled managed AI. Roll back its update in that case.
    if row.as_ref().is_some_and(|record| record.get::<_, bool>(1))
        && !crate::project_ai_policy::allows_managed_ai(&transaction, &project_id).await?
    {
        return Err((
            StatusCode::CONFLICT,
            Json(ApiError::new("agent job lease is no longer active")),
        ));
    }
    let lease_expires_at: Option<DateTime<Utc>> = row.and_then(|record| record.get(0));

    if let Some(resources) = resources {
        state
            .runtime_resource_usage
            .set(runtime_uuid, resources)
            .await;
    }

    transaction
        .commit()
        .await
        .map_err(|error| internal_error(format!("failed to commit heartbeat: {error}")))?;

    if lease_expires_at.is_none() {
        return Err((
            StatusCode::CONFLICT,
            Json(ApiError::new("agent job lease is no longer active")),
        ));
    }

    let response = AgentHeartbeatResponseBody {
        ok: true,
        lease_expires_at: lease_expires_at.map(|dt| dt.to_rfc3339()),
    };

    Ok(Json(response))
}

/// Hold the exact leased job row through the assistant-message insert and
/// transaction commit. A concurrent human-answer cancellation then has one
/// deterministic winner: cancellation first makes this SELECT return no row;
/// message delivery first commits before cancellation can update the job.
///
/// Only the runtime that leased a job posts to it, while the job is leased
/// ($3, the token's runtime): never another runtime of the space, and never
/// a runtime whose lease of the job ended (docs/Self-Hosted-Runtime-Security.md).
/// A token that names no runtime is refused before this runs.
const AGENT_MESSAGE_JOB_SELECT_SQL: &str = "select run_id,
        prompt_id,
        session_id,
        conversation_id,
        payload,
        created_at,
        leased_at,
        lease_attempts,
        leased_by_runtime_id,
        engine
 from agent_jobs
 where id = $1
   and project_id = $2
   and status = 'leased'
   and leased_by_runtime_id = $3
 for update";

#[instrument(skip(state, headers, payload))]
pub(crate) async fn agent_message(
    axum::extract::State(state): axum::extract::State<AppState>,
    headers: HeaderMap,
    axum::Json(payload): axum::Json<AgentMessagePayload>,
) -> Result<Json<AgentMessageResponseBody>, (StatusCode, Json<ApiError>)> {
    let token = extract_agent_token(&headers)?;
    let claims = verify_agent_token_with_scopes(&state.config, token, &["agent.message"])?;
    // Only the runtime that leased a job posts to it, whatever STRICT_MODE
    // says, so a token that names no runtime posts nowhere. Refused here, not
    // in verify_agent_token_with_scopes: /runtime/stop takes that function's
    // 401 as its cue to try a person's session instead.
    let runtime_uuid = claims
        .runtime_id
        .ok_or_else(|| unauthorized("agent token missing runtime scope"))?;
    let project_id = claims.project_id;

    let AgentMessagePayload {
        job_id,
        content,
        message_type,
        metadata,
    } = payload;

    let content_trimmed = content.trim();
    if content_trimmed.is_empty() {
        return Err(bad_request("content must not be empty"));
    }

    let job_uuid =
        Uuid::from_str(&job_id).map_err(|_| bad_request("job_id must be a valid UUID"))?;

    let mut connection = state
        .pool
        .get()
        .await
        .map_err(|error| internal_error(format!("failed to get connection: {error}")))?;
    let mut transaction = connection
        .transaction()
        .await
        .map_err(|error| internal_error(format!("failed to start transaction: {error}")))?;

    ensure_agent_token_matches_runtime_lease_for_job(&state, &transaction, &claims, &runtime_uuid)
        .await?;

    let row = transaction
        .query_opt(
            AGENT_MESSAGE_JOB_SELECT_SQL,
            &[&job_uuid, &project_id, &runtime_uuid],
        )
        .await
        .map_err(|error| internal_error(format!("failed to load agent job: {error}")))?;

    let row = match row {
        Some(row) => row,
        None => {
            if state.config.strict_mode {
                return Err(forbidden(
                    "job must be leased by the same runtime that posts messages while strict mode is enabled",
                ));
            }
            return Err(not_found("agent job not found or not leased"));
        }
    };

    let mut conversation_id: Option<Uuid> = row.get("conversation_id");
    let mut session_id: Option<Uuid> = row.get("session_id");
    let mut prompt_id: Option<Uuid> = row.get("prompt_id");
    let run_id: Option<Uuid> = row.get("run_id");
    let mut job_payload: JsonValue = row.get::<_, PgJson<JsonValue>>("payload").0;
    let lease_metrics = build_agent_lease_metrics(
        &job_payload,
        row.get("created_at"),
        row.get("leased_at"),
        None,
        row.get("lease_attempts"),
        row.get("leased_by_runtime_id"),
        None,
    );

    if conversation_id.is_none() {
        conversation_id = job_payload
            .get("conversation_id")
            .and_then(JsonValue::as_str)
            .and_then(|value| Uuid::from_str(value).ok());
    }
    if session_id.is_none() {
        session_id = job_payload
            .get("session_id")
            .and_then(JsonValue::as_str)
            .and_then(|value| Uuid::from_str(value).ok());
    }
    if prompt_id.is_none() {
        prompt_id = job_payload
            .get("prompt_id")
            .and_then(JsonValue::as_str)
            .and_then(|value| Uuid::from_str(value).ok());
    }

    let Some(conversation_uuid) = conversation_id else {
        return Err(bad_request(
            "agent job is not associated with a conversation",
        ));
    };

    // Judge the same presentation metadata that clients and the activity feed
    // receive: runtime presentation hints are wrapped under details.
    let metadata_value = attach_lease_metrics_to_metadata(
        merge_runtime_preference_from_job_payload(
            build_agent_update_metadata(&job_uuid, message_type.as_deref(), metadata),
            &job_payload,
        ),
        Some(&lease_metrics),
    );
    let mut metadata_value = sanitize_json_for_postgres(metadata_value);
    // A local-engine turn starts nothing after it: no team's plan, no
    // question that waits for an answer and no browser card or hand-back,
    // each of which would start a turn whose words Instafy wrote
    // (crate::claude_code_lane). Refused before anything is written.
    if row.get::<_, Option<String>>("engine").is_some() {
        crate::claude_code_lane::refuse_message_that_starts_a_turn(&metadata_value)?;
    }

    // A discovery request is a control event from the exact leased reader.
    // It never becomes a chat bubble or a new message from the owner.
    if job_payload.pointer("/metadata/parallelDecision/discovery") == Some(&json!(true))
        && row.get::<_, Option<String>>("engine").is_none()
        && message_type.as_deref() == Some("status")
        && content_trimmed.starts_with("INSTAFY_CHECK")
    {
        let queued = Box::pin(crate::dispatch::automatic_partner::on_message(
            &state,
            &transaction,
            &row,
            project_id,
            conversation_uuid,
            job_uuid,
            &job_payload,
            content_trimmed,
            &metadata_value,
        ))
        .await;
        match queued {
            Ok(Some(batch)) => {
                transaction
                    .commit()
                    .await
                    .map_err(|e| internal_error(format!("commit independent check: {e}")))?;
                batch.publish(&state, &mut *connection).await;
            }
            Ok(None) => (),
            Err((status, _)) => warn!(%job_uuid, %status, "skipped optional independent check"),
        }
        return Ok(Json(AgentMessageResponseBody { ok: true }));
    }

    let mut deferred_credit_org_id: Option<Uuid> = None;
    // CONTROLLER EVALUATION: marked runs arbitrate their own participation.
    // A decline is the bare NO_RESPONSE sentinel as the run's answer; the
    // controller swallows it (never persisted or broadcast), records the
    // decline on the job/run, and the job completes as a normal success. What
    // the agent said along the way is no answer. A NO_RESPONSE on a
    // non-evaluation run, or after the run already answered, is persisted
    // verbatim — a direct answer is never silently eaten.
    let evaluating = crate::group_participation::job_payload_marks_agent_evaluation(&job_payload)
        || crate::group_participation::job_payload_marks_agent_declined(&job_payload);
    let speaks = agent_message_can_drive_evaluation(message_type.as_deref(), Some(&metadata_value));
    let answers = speaks && !agent_message_is_said_along_the_way(&metadata_value);
    if evaluating && speaks {
        if crate::automations::deferral::pending_resolution(&job_payload, content_trimmed) {
            return Ok(Json(AgentMessageResponseBody { ok: true }));
        }
        if crate::group_participation::is_group_participation_decline_sentinel(content_trimmed) {
            if !run_has_answered(&transaction, &project_id, run_id).await? {
                record_agent_stayed_out(
                    &transaction,
                    &project_id,
                    &job_uuid,
                    run_id,
                    &job_payload,
                    crate::group_participation::AGENT_DECLINED_REASON,
                )
                .await?;
                transaction.commit().await.map_err(|error| {
                    internal_error(format!("failed to commit swallowed agent decline: {error}"))
                })?;
                return Ok(Json(AgentMessageResponseBody { ok: true }));
            }
        } else {
            restore_agent_evaluation_after_decline(
                &transaction,
                &project_id,
                &job_uuid,
                run_id,
                &mut job_payload,
            )
            .await?;
            // The agent chose to speak. Ambient evaluations land deferred
            // managed-AI billing here; normally billed automation evaluations
            // make this helper a no-op.
            let leased_by_runtime_id: Option<Uuid> = row.get("leased_by_runtime_id");
            deferred_credit_org_id = apply_deferred_managed_ai_billing_on_first_visible_message(
                &state,
                &mut transaction,
                &project_id,
                &job_uuid,
                &job_payload,
                run_id,
                prompt_id,
                conversation_id,
                leased_by_runtime_id,
            )
            .await?;
        }
    }

    // An agent nobody asked is out of sight until it says something: its steps
    // are held back until then, and its first words bring them out
    // (`before_speaking`) and show it at work in Home's feed.
    let mut brought_out = Vec::new();
    let mut held_back = false;
    if before_speaking::nobody_asked(&job_payload) {
        let sent_at: DateTime<Utc> = row.get("created_at");
        let has_spoken =
            before_speaking::has_spoken(&transaction, &conversation_uuid, run_id, sent_at).await?;
        if speaks || has_spoken {
            brought_out =
                before_speaking::bring_out(&transaction, &conversation_uuid, &job_uuid, sent_at)
                    .await?;
            if let Some(run_id) = run_id.filter(|_| !has_spoken) {
                crate::activity::record_run_started(
                    &transaction,
                    &project_id,
                    &run_id,
                    Some(conversation_uuid),
                    prompt_id,
                    &job_payload,
                )
                .await;
            }
        } else {
            before_speaking::hold_back(&mut metadata_value);
            held_back = true;
        }
    }

    let mut message_content = sanitize_postgres_text(content_trimmed);
    if speaks {
        message_content = crate::reply_references::reply(
            &transaction,
            job_uuid,
            project_id,
            runtime_uuid,
            message_content,
        )
        .await?;
    }
    let message_row = if evaluating && !answers {
        // Such a turn may still end with nothing to say. Until it answers, its
        // steps and its words along the way are no reply in Home, and the
        // chat keeps the place and the preview it had before the turn.
        let internal_conversation =
            crate::conversations::is_internal_conversation(&transaction, &conversation_uuid)
                .await?;
        insert_agent_conversation_message(
            &transaction,
            &project_id,
            &conversation_uuid,
            session_id,
            prompt_id,
            run_id,
            message_content,
            metadata_value,
            internal_conversation,
            false,
        )
        .await?
    } else {
        record_agent_conversation_message(
            &transaction,
            &project_id,
            &conversation_uuid,
            session_id,
            prompt_id,
            run_id,
            message_content,
            metadata_value,
        )
        .await?
    };
    // The job matched only as leased by the token's own runtime, so a plan
    // it posts always settles its parent behind that runtime's lease attempt.
    let multi_agent_plan_receipt_fence = Some(crate::multi_agent_plan::PlanningReceiptFence {
        claims,
        lease_attempt: row.get("lease_attempts"),
    });
    let multi_agent_plan_message_id = message_row.id;
    let multi_agent_plan_metadata = message_row.metadata.clone();
    let multi_agent_plan_content = message_row.content.clone();
    let multi_agent_plan_job_payload = job_payload.clone();
    let goal_update = if message_type
        .as_deref()
        .is_some_and(|kind| kind.trim().eq_ignore_ascii_case("goal_update"))
    {
        crate::conversation_goals::state::apply_runtime_update(
            &transaction,
            job_uuid,
            &job_payload,
            conversation_uuid,
            &message_row.metadata,
            &message_row.content,
        )
        .await?
    } else {
        None
    };

    transaction
        .commit()
        .await
        .map_err(|error| internal_error(format!("failed to commit agent message: {error}")))?;

    for step in &brought_out {
        publish_conversation_message_event(&state.events, step);
    }
    if !held_back {
        publish_conversation_message_event(&state.events, &message_row);
    }
    if let Some(conversation) = goal_update.as_ref() {
        crate::conversation_goals::state::publish_update(&state, conversation);
    }
    // After the message broadcast: the org project lookup must not delay it.
    if let Some(org_id) = deferred_credit_org_id {
        crate::credits::publish_credits_updated(
            &state,
            &*connection,
            org_id,
            crate::credits::CREDITS_UPDATED_LEDGER,
        )
        .await;
    }
    // A spread plan may launch extra runtimes, which waits on the provider
    // and takes its own pool connections. Holding this one across that would
    // pin a slot for every provider round trip and can starve the launch of
    // the connections it needs on a small pool.
    drop(connection);
    if let Err((status, Json(api_error))) =
        crate::multi_agent_plan::maybe_execute_multi_agent_plan_message(
            &state,
            &multi_agent_plan_job_payload,
            job_uuid,
            run_id,
            &multi_agent_plan_metadata,
            multi_agent_plan_content.as_str(),
            Some(multi_agent_plan_message_id),
            multi_agent_plan_receipt_fence,
        )
        .await
    {
        warn!(
            project_id = %project_id,
            job_id = %job_uuid,
            status = status.as_u16(),
            error = %api_error.message,
            "failed to execute skill-authored multi-agent plan"
        );
    }

    Ok(Json(AgentMessageResponseBody { ok: true }))
}

/// Message types that stream tool/status telemetry rather than the agent
/// conversationally speaking; they never count as the run's visible answer.
const NON_CONVERSATIONAL_AGENT_MESSAGE_TYPES: [&str; 11] = [
    "command_execution",
    "mcp_tool_call",
    "web_search",
    "file_change",
    "status",
    "token_usage",
    "reasoning",
    "learn_router",
    "todo_list",
    "browser_decision",
    "error",
];

fn agent_message_type_is_conversational(message_type: Option<&str>) -> bool {
    match message_type
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        Some(kind) => !NON_CONVERSATIONAL_AGENT_MESSAGE_TYPES
            .iter()
            .any(|excluded| kind.eq_ignore_ascii_case(excluded)),
        None => true,
    }
}

fn agent_message_can_drive_evaluation(
    message_type: Option<&str>,
    metadata: Option<&JsonValue>,
) -> bool {
    if metadata.is_some_and(|value| {
        ["/presentation/hidden", "/details/presentation/hidden"]
            .iter()
            .any(|path| value.pointer(path).and_then(JsonValue::as_bool) == Some(true))
    }) {
        return false;
    }
    if agent_message_type_is_conversational(message_type) {
        return true;
    }

    // The runtime agent represents a plain-text final assistant item as a
    // status update with `kind=agent_message`. Treat that adapter shape as the
    // conversational result so an authenticated NO_RESPONSE is swallowed
    // before it can be persisted or notified.
    message_type.is_some_and(|kind| kind.trim().eq_ignore_ascii_case("status"))
        && metadata
            .and_then(|value| value.pointer("/details/kind").or_else(|| value.get("kind")))
            .and_then(JsonValue::as_str)
            .is_some_and(|kind| kind.eq_ignore_ascii_case("agent_message"))
}

/// Whether an agent's message is only what it says while it works ("I'll check
/// the versions first."), which both engines give the phase `commentary`
/// (runtime-agent `agent_message_phase_label`, `claude_code/events.rs`).
/// Studio lists it in the turn's Details; the turn's answer is still to come.
fn agent_message_is_said_along_the_way(metadata: &JsonValue) -> bool {
    metadata
        .pointer("/details/event/item/phase")
        .and_then(JsonValue::as_str)
        .is_some_and(|phase| phase.trim().eq_ignore_ascii_case("commentary"))
}

fn completion_is_successful_explicit_decline(
    outcome: &str,
    summary: Option<&str>,
    error_message: Option<&str>,
    job_marks_agent_evaluation: bool,
    job_marks_agent_declined: bool,
) -> bool {
    if outcome != "succeeded" || error_message.is_some() {
        return false;
    }

    let summary_is_decline =
        summary.is_some_and(crate::group_participation::is_group_participation_decline_sentinel);
    if job_marks_agent_evaluation {
        return summary_is_decline;
    }

    job_marks_agent_declined
        && summary.is_none_or(|value| value.trim().is_empty() || summary_is_decline)
}

fn select_completion_message_content<'a>(
    outcome: &str,
    summary: Option<&'a str>,
    error_message: Option<&'a str>,
    authenticated_evaluation: bool,
) -> Option<&'a str> {
    if !authenticated_evaluation {
        // Preserve the established completion contract for ordinary jobs,
        // including summary precedence and verbatim blank summaries.
        return summary.or(error_message);
    }

    let meaningful_summary = summary.filter(|value| !value.trim().is_empty());
    let meaningful_error = error_message.filter(|value| !value.trim().is_empty());
    if error_message.is_some() {
        return meaningful_error.or_else(|| {
            meaningful_summary.filter(|value| {
                !crate::group_participation::is_group_participation_decline_sentinel(value)
            })
        });
    }
    if outcome == "succeeded" {
        meaningful_summary.or(meaningful_error)
    } else {
        // An authenticated evaluation must never let a decline sentinel hide
        // the actual failure text.
        meaningful_error.or(meaningful_summary)
    }
}

/// Which rows of `conversation_messages` are an agent saying something, on the
/// way to its answer or as one. Tool/status telemetry and controller notices
/// (runtime alerts, cancellations) are not the agent conversationally speaking.
const AGENT_SPEAKS_SQL: &str = "role = 'assistant'
    and created_by is null
    and nullif(btrim(content), '') is not null
    and metadata #> '{presentation,hidden}' is distinct from 'true'::jsonb
    and metadata #> '{details,presentation,hidden}' is distinct from 'true'::jsonb
    and (
        lower(coalesce(metadata #>> '{messageType}', metadata #>> '{message_type}', ''))
            not in ('command_execution', 'mcp_tool_call', 'web_search', 'file_change',
                    'status', 'runtime_alert', 'run_cancellation', 'runtime_switch',
                    'agent_job_thread', 'token_usage', 'reasoning',
                    'learn_router', 'todo_list', 'browser_decision', 'error')
        or (
            lower(coalesce(metadata #>> '{messageType}', metadata #>> '{message_type}', '')) = 'status'
            and lower(coalesce(metadata #>> '{details,kind}', '')) = 'agent_message'
        )
    )
    and lower(coalesce(metadata #>> '{kind}', ''))
        not in ('runtime_alert', 'run_cancellation', 'runtime_switch', 'agent_job_thread')";

/// Whether the run's agent has said anything, on the way to its answer or as
/// one.
pub(crate) async fn run_has_visible_assistant_message(
    transaction: &tokio_postgres::Transaction<'_>,
    project_id: &Uuid,
    run_id: Option<Uuid>,
) -> Result<bool, (StatusCode, Json<ApiError>)> {
    run_has_assistant_message(transaction, project_id, run_id, true).await
}

/// Whether the run's agent has answered: what it said along the way
/// ([`agent_message_is_said_along_the_way`]) is no answer, so an evaluation
/// that says so much and then declines still declined.
async fn run_has_answered(
    transaction: &tokio_postgres::Transaction<'_>,
    project_id: &Uuid,
    run_id: Option<Uuid>,
) -> Result<bool, (StatusCode, Json<ApiError>)> {
    run_has_assistant_message(transaction, project_id, run_id, false).await
}

async fn run_has_assistant_message(
    transaction: &tokio_postgres::Transaction<'_>,
    project_id: &Uuid,
    run_id: Option<Uuid>,
    counts_words_along_the_way: bool,
) -> Result<bool, (StatusCode, Json<ApiError>)> {
    let Some(run_uuid) = run_id else {
        return Ok(false);
    };
    transaction
        .query_one(
            &format!(
                "select exists (
                     select 1
                     from conversation_messages
                     where project_id = $1
                       and run_id = $2
                       and {AGENT_SPEAKS_SQL}
                       and ($3::boolean
                            or lower(btrim(coalesce(metadata #>> '{{details,event,item,phase}}', '')))
                               <> 'commentary')
                 )"
            ),
            &[project_id, &run_uuid, &counts_words_along_the_way],
        )
        .await
        .map(|row| row.get::<_, bool>(0))
        .inspect_err(crate::errors::note_sql_state)
        .map_err(|error| {
            internal_error(format!(
                "failed to check run assistant message visibility: {error}"
            ))
        })
}

/// Record on the job payload (and run metadata) that an evaluation's agent
/// stayed out, and why (`group_participation::agent_stayed_out_marker`): the
/// transcript shows that arbitration happened even though no assistant message
/// was persisted.
pub(crate) async fn record_agent_stayed_out(
    transaction: &tokio_postgres::Transaction<'_>,
    project_id: &Uuid,
    job_id: &Uuid,
    run_id: Option<Uuid>,
    job_payload: &JsonValue,
    reason: &str,
) -> Result<(), (StatusCode, Json<ApiError>)> {
    let marker = crate::group_participation::agent_stayed_out_marker(
        reason,
        crate::group_participation::job_payload_evaluation_reason(job_payload),
    );
    let marker_param = PgJson(&marker);
    transaction
        .execute(
            "update agent_jobs
             set payload = jsonb_set(
                     jsonb_set(
                         coalesce(payload, '{}'::jsonb),
                         '{metadata}',
                         coalesce(payload -> 'metadata', '{}'::jsonb),
                         true
                     ),
                     '{metadata,groupParticipation}',
                     $3::jsonb,
                     true
                 )
             where id = $1 and project_id = $2",
            &[job_id, project_id, &marker_param],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to record on the job that its agent stayed out: {error}"
            ))
        })?;
    if let Some(run_uuid) = run_id {
        transaction
            .execute(
                "update runs
                 set metadata = jsonb_set(
                         coalesce(metadata, '{}'::jsonb),
                         '{groupParticipation}',
                         $2::jsonb,
                         true
                     ),
                     updated_at = now()
                 where id = $1",
                &[&run_uuid, &marker_param],
            )
            .await
            .map_err(|error| {
                internal_error(format!(
                    "failed to record on the run that its agent stayed out: {error}"
                ))
            })?;
    }
    Ok(())
}

/// A later real answer supersedes a recorded decline. Recover the original
/// controller marker from the persisted prompt, not caller-supplied job flags:
/// an automation must retain its own reason and never become ambient billing.
async fn restore_agent_evaluation_after_decline(
    transaction: &tokio_postgres::Transaction<'_>,
    project_id: &Uuid,
    job_id: &Uuid,
    run_id: Option<Uuid>,
    job_payload: &mut JsonValue,
) -> Result<(), (StatusCode, Json<ApiError>)> {
    if !crate::group_participation::job_payload_marks_agent_declined(job_payload) {
        return Ok(());
    }
    let original = transaction
        .query_opt(
            "select p.metadata from prompts p
             join agent_jobs j on j.prompt_id = p.id and j.project_id = p.project_id
             where j.id = $1 and j.project_id = $2",
            &[job_id, project_id],
        )
        .await
        .map_err(|error| internal_error(format!("failed to load original participation: {error}")))?
        .and_then(|row| row.get::<_, Option<PgJson<JsonValue>>>("metadata"))
        .map(|value| value.0);
    let Some(original) =
        original.filter(crate::group_participation::metadata_marks_agent_evaluation)
    else {
        // A legacy job without authenticated dispatch provenance must not gain
        // deferred billing merely because it carries a decline-like marker.
        return Ok(());
    };
    let evaluation = &original["groupParticipation"];
    let declined = &job_payload["metadata"]["groupParticipation"];
    transaction
        .execute(
            "update agent_jobs
             set payload = jsonb_set(payload, '{metadata,groupParticipation}', $3::jsonb)
             where id = $1 and project_id = $2
               and payload #> '{metadata,groupParticipation}' = $4::jsonb",
            &[job_id, project_id, &PgJson(evaluation), &PgJson(declined)],
        )
        .await
        .map_err(|error| internal_error(format!("failed to restore job participation: {error}")))?;
    if let Some(run_uuid) = run_id {
        transaction
            .execute(
                "update runs
                 set metadata = jsonb_set(metadata, '{groupParticipation}', $3::jsonb),
                     updated_at = now()
                 where id = $1 and project_id = $2
                   and metadata -> 'groupParticipation' = $4::jsonb",
                &[
                    &run_uuid,
                    project_id,
                    &PgJson(evaluation),
                    &PgJson(declined),
                ],
            )
            .await
            .map_err(|error| {
                internal_error(format!("failed to restore run participation: {error}"))
            })?;
    }
    job_payload["metadata"]["groupParticipation"] = evaluation.clone();
    Ok(())
}

/// SKILL-MODE deferred billing: an ambient evaluation dispatched without a
/// burn pays for its managed-AI prompt the moment the agent visibly speaks.
/// The burn is idempotent on the same reserve key dispatch would have used,
/// so completion-time usage reconciliation keeps working unchanged.
/// Returns the org id when this call wrote the burn's ledger row, so the
/// caller can publish `credits.updated` once its transaction commits.
/// `conversation_id` is the one the caller writes the message into, locked
/// before the burn ([`crate::conversations::lock_conversations_for_writes`]).
#[allow(clippy::too_many_arguments)]
async fn apply_deferred_managed_ai_billing_on_first_visible_message(
    state: &AppState,
    transaction: &mut tokio_postgres::Transaction<'_>,
    project_id: &Uuid,
    job_id: &Uuid,
    job_payload: &JsonValue,
    run_id: Option<Uuid>,
    prompt_id: Option<Uuid>,
    conversation_id: Option<Uuid>,
    leased_runtime_id: Option<Uuid>,
) -> Result<Option<Uuid>, (StatusCode, Json<ApiError>)> {
    // Only ambient skill-mode evaluations are eligible for deferred managed
    // billing. Scheduled automations reuse the authenticated evaluation
    // protocol for NO_RESPONSE, but remain normally billed/BYOC runs even if
    // untrusted automation metadata contains a forged deferral flag.
    if !crate::group_participation::job_payload_marks_skill_mode_ambient_evaluation(job_payload) {
        return Ok(None);
    }
    let job_metadata = job_payload.get("metadata").and_then(JsonValue::as_object);
    let billing_deferred = job_metadata
        .and_then(|map| map.get("managedAiBillingDeferred"))
        .and_then(JsonValue::as_bool)
        .unwrap_or(false);
    let already_marked_used = job_metadata
        .and_then(|map| map.get("managedAiUsed"))
        .and_then(JsonValue::as_bool)
        .unwrap_or(false);
    if !billing_deferred || already_marked_used {
        return Ok(None);
    }
    let Some(prompt_uuid) = prompt_id else {
        return Ok(None);
    };
    // A reply may arrive after its lease expired and the owner switched
    // managed AI off. Keep the message without creating a new reserve.
    if !crate::project_ai_policy::allows_managed_ai(transaction, project_id).await? {
        return Ok(None);
    }

    let project = load_project_record(transaction, project_id).await?;
    let Some(org_id) = project.org_id else {
        return Ok(None);
    };
    crate::conversations::lock_conversations_for_writes(transaction, conversation_id.as_slice())
        .await?;

    let mut burn_metadata = json!({
        "source": "managed_ai",
        "billingKind": "skill_mode_deferred",
        "promptId": prompt_uuid,
        "jobId": job_id,
    });
    // The burn runs inside a savepoint: a ledger-trigger rejection (e.g.
    // insufficient credits) must not poison the transaction that persists the
    // agent's message. The agent already spoke — never drop its message over
    // billing; completion-time usage reconciliation still charges real usage.
    let savepoint_result = {
        let savepoint = transaction
            .savepoint("deferred_managed_ai_burn")
            .await
            .map_err(|error| {
                internal_error(format!(
                    "failed to open deferred managed AI burn savepoint: {error}"
                ))
            })?;
        match crate::credits::process_credit_burn(
            &savepoint,
            project_id,
            &org_id,
            leased_runtime_id,
            state.config.managed_ai_credit_burn_amount,
            "managed_ai_prompt",
            Some(&format!("managed-ai-prompt:{prompt_uuid}")),
            &mut burn_metadata,
        )
        .await
        {
            Ok(_) => savepoint.commit().await.map(|_| true),
            Err((status, Json(api_error))) => {
                warn!(
                    project_id = %project_id,
                    job_id = %job_id,
                    prompt_id = %prompt_uuid,
                    status = status.as_u16(),
                    error = %api_error.message,
                    "deferred managed AI burn failed; persisting agent message unbilled"
                );
                savepoint.rollback().await.map(|_| false)
            }
        }
    };
    let burned = savepoint_result.map_err(|error| {
        internal_error(format!(
            "failed to finalize deferred managed AI burn savepoint: {error}"
        ))
    })?;

    // Flip the usage mark so the daily prompt count and completion-time usage
    // reconciliation treat this run as a billed managed prompt.
    crate::dispatch::persist_prompt_ai_access_metadata(transaction, &prompt_uuid, true, true)
        .await?;
    if let Some(run_uuid) = run_id {
        crate::dispatch::persist_run_ai_access_metadata(transaction, &[run_uuid], true, true)
            .await?;
    }
    transaction
        .execute(
            "update agent_jobs
             set payload = jsonb_set(
                     jsonb_set(
                         coalesce(payload, '{}'::jsonb),
                         '{metadata}',
                         coalesce(payload -> 'metadata', '{}'::jsonb),
                         true
                     ),
                     '{metadata,managedAiUsed}',
                     'true'::jsonb,
                     true
                 )
             where id = $1 and project_id = $2",
            &[job_id, project_id],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to mark deferred managed AI usage on job: {error}"
            ))
        })?;
    Ok((burned && crate::credits::credit_ledger_row_written(&burn_metadata)).then_some(org_id))
}

const PROXY_AUTH_REJECTED_REFUND_REASON: &str = "proxy_auth_rejected";
const PROVIDER_LIMIT_REJECTED_REFUND_REASON: &str = "provider_limit_rejected";
const REQUEST_REJECTED_REFUND_REASON: &str = "request_rejected";

/// Why a failed managed-AI completion never reached a model, as the refund's
/// reason, or None when it may have. A throttling 429, a 5xx or a timeout may
/// already have consumed tokens upstream; those settle through usage
/// reconciliation instead.
///
/// - The proxy refused the request outright (auth, configuration), or the
///   provider refused the sign-in or access before any generation.
/// - The provider refused it for a spent plan window or quota. Such a 429 is
///   decided before any generation, unlike a throttle or a 5xx, which may
///   have cut a paid answer short.
/// - The proxy or the provider refused the request as sent: any other client
///   error (`request_rejected`, see `names_only_refused_request_statuses`).
///
/// The caller still refuses the refund when anything shows a model call
/// succeeded.
///
/// The proxy's own refusals are its safe envelopes
/// (openai-proxy-server/src/upstream_error.rs). A JSON body carries the code;
/// Codex quotes only the envelope's message ("unexpected status 424 Failed
/// Dependency: Upstream credentials could not be refreshed., url: …"), so
/// each code's fixed sentence stands in for it.
fn managed_ai_failure_refund_reason(error_message: Option<&str>) -> Option<&'static str> {
    const PROXY_REJECTED: &[&str] = &[
        "proxy token missing credential_id",
        "unexpected status 401",
        "401 unauthorized",
        "proxy controller integration is not configured",
        // A sign-in the proxy could not renew (424).
        "upstream_credential_refresh_failed",
        "upstream credentials could not be refreshed",
        // A request the proxy could not build or send (424).
        "upstream_configuration_error",
        "the upstream request configuration is invalid",
        // The provider refused access before answering (403).
        "upstream_access_denied",
        "the upstream provider denied access",
    ];
    // Codex's own text for a spent ChatGPT plan window (with a straight or a
    // curly apostrophe), the provider and proxy codes for a spent limit, and
    // the proxy's sentences for them.
    const LIMIT_REJECTED: &[&str] = &[
        "hit your usage limit",
        "usage_limit_reached",
        "usage_not_included",
        "insufficient_quota",
        "the upstream plan usage limit was reached",
        "the upstream plan does not include this usage",
        "the upstream provider has no available quota",
    ];
    let normalized = error_message?.trim().to_lowercase();
    if normalized.is_empty() {
        return None;
    }
    if PROXY_REJECTED
        .iter()
        .any(|marker| normalized.contains(marker))
    {
        return Some(PROXY_AUTH_REJECTED_REFUND_REASON);
    }
    if LIMIT_REJECTED
        .iter()
        .any(|marker| normalized.contains(marker))
    {
        return Some(PROVIDER_LIMIT_REJECTED_REFUND_REASON);
    }
    if names_only_refused_request_statuses(&normalized) {
        return Some(REQUEST_REJECTED_REFUND_REASON);
    }
    None
}

/// Whether the diagnostic names at least one HTTP status the proxy answered
/// ("unexpected status 400 Bad Request: …", as Codex quotes it), and every one
/// it names is a client error other than a timeout (408) or a throttle (429).
/// The proxy answers with a status only before it streams anything, so such a
/// refusal (its own 400, or the provider's 400, 404 or 413 passed on) was
/// decided before any model answered. A 408, a 429 or a 5xx may follow a
/// cut-short answer, so any of them anywhere keeps the reserve.
fn names_only_refused_request_statuses(normalized: &str) -> bool {
    const MARKER: &str = "unexpected status ";
    let mut named = false;
    for (index, _) in normalized.match_indices(MARKER) {
        let rest = &normalized[index + MARKER.len()..];
        let status = rest
            .get(..3)
            .filter(|digits| digits.bytes().all(|byte| byte.is_ascii_digit()))
            .filter(|_| !rest[3..].starts_with(|next: char| next.is_ascii_digit()))
            .and_then(|digits| digits.parse::<u16>().ok());
        match status {
            Some(status) if (400..500).contains(&status) && status != 408 && status != 429 => {
                named = true;
            }
            _ => return false,
        }
    }
    named
}

/// Whether the job's usage receipt (`ai/task-usage`) shows a model answered:
/// a call that did not end in an error, which may have been answered and
/// paid, or a call that recorded usage. A call records usage only from a model
/// response that completed, so one that failed later (a plan step answered,
/// then a sign-in the proxy could not renew) still reached a model.
fn usage_receipt_shows_a_model_answered(artifacts: &JsonValue) -> bool {
    artifacts
        .as_array()
        .into_iter()
        .flatten()
        .filter(|artifact| {
            artifact.get("kind").and_then(JsonValue::as_str) == Some("ai/task-usage")
        })
        .filter_map(|artifact| artifact.get("calls").and_then(JsonValue::as_array))
        .flatten()
        .any(|call| {
            call.get("outcome").and_then(JsonValue::as_str) != Some("error")
                || call.get("usage").is_some_and(|usage| !usage.is_null())
        })
}

/// A managed-AI run that failed before reaching a model still holds the
/// prompt reserve burned at dispatch and the daily prompt slot that goes with
/// it. Give both back, once, when nothing shows the model was ever called:
/// no completed Codex turn in the artifacts, no call in the job's usage
/// receipt that did not fail or that recorded usage, no visible assistant
/// message, no tool updates other than the routing pre-observation the
/// runtime ran before the model, and an error that the request was refused before any model answered
/// (`managed_ai_failure_refund_reason`). Returns the org id when this call
/// wrote the refund, for a post-commit `credits.updated`. `conversation_id`
/// is the one the completion writes into, locked before the refund
/// ([`crate::conversations::lock_conversations_for_writes`]).
#[allow(clippy::too_many_arguments)]
async fn refund_managed_ai_reserve_on_failed_completion(
    transaction: &mut tokio_postgres::Transaction<'_>,
    project_id: &Uuid,
    job_id: &Uuid,
    job_payload: &JsonValue,
    run_id: Option<Uuid>,
    prompt_id: Option<Uuid>,
    conversation_id: Option<Uuid>,
    leased_runtime_id: Option<Uuid>,
    error_message: Option<&str>,
    artifacts_value: &JsonValue,
) -> Result<Option<Uuid>, (StatusCode, Json<ApiError>)> {
    let managed_ai_used = job_payload
        .get("metadata")
        .and_then(JsonValue::as_object)
        .and_then(|metadata| metadata.get("managedAiUsed"))
        .and_then(JsonValue::as_bool)
        .unwrap_or(false);
    if !managed_ai_used {
        return Ok(None);
    }
    let Some(refund_reason) = managed_ai_failure_refund_reason(error_message) else {
        return Ok(None);
    };
    // A call that did not fail, or that recorded a completed response, may
    // have been answered and paid, whatever refusal ended the turn after it.
    if usage_receipt_shows_a_model_answered(artifacts_value) {
        return Ok(None);
    }
    let Some(prompt_uuid) = prompt_id else {
        return Ok(None);
    };
    // Any completed Codex turn proves the model answered, even one that
    // reported no usage and so carries no `usage` to reconcile.
    if artifacts_show_a_completed_codex_turn(artifacts_value)
        || run_has_visible_assistant_message(transaction, project_id, run_id).await?
        || count_job_model_tool_update_messages(transaction, project_id, job_id).await? > 0
    {
        return Ok(None);
    }
    let project = load_project_record(transaction, project_id).await?;
    let Some(org_id) = project.org_id else {
        return Ok(None);
    };
    crate::conversations::lock_conversations_for_writes(transaction, conversation_id.as_slice())
        .await?;

    // The refund runs inside a savepoint: a ledger failure must never block
    // the completion that persists the run's terminal state.
    let outcome = {
        let savepoint = transaction
            .savepoint("managed_ai_refund")
            .await
            .map_err(|error| {
                internal_error(format!(
                    "failed to open managed AI refund savepoint: {error}"
                ))
            })?;
        match crate::credits::refund_unused_managed_ai_prompt(
            &savepoint,
            project_id,
            &org_id,
            leased_runtime_id,
            &prompt_uuid,
            job_id,
            refund_reason,
        )
        .await
        {
            Ok(outcome) => savepoint.commit().await.map(|_| outcome),
            Err((status, Json(api_error))) => {
                warn!(
                    project_id = %project_id,
                    job_id = %job_id,
                    prompt_id = %prompt_uuid,
                    status = status.as_u16(),
                    error = %api_error.message,
                    "managed AI refund failed; completing run with the reserve charged"
                );
                savepoint
                    .rollback()
                    .await
                    .map(|_| ManagedAiRefundOutcome::NotRefundable)
            }
        }
        .map_err(|error| {
            internal_error(format!(
                "failed to finalize managed AI refund savepoint: {error}"
            ))
        })?
    };
    let refund = match outcome {
        ManagedAiRefundOutcome::NotRefundable => return Ok(None),
        ManagedAiRefundOutcome::AlreadyRefunded(existing) => {
            // The sink that wrote the refund also released the prompt slot
            // and left the trace on the run; a dedupe changes nothing.
            debug!(
                project_id = %project_id,
                job_id = %job_id,
                prompt_id = %prompt_uuid,
                ledger_id = %existing.ledger_id,
                "managed AI prompt reserve was already refunded; nothing to apply"
            );
            return Ok(None);
        }
        ManagedAiRefundOutcome::Applied(refund) => refund,
    };
    info!(
        project_id = %project_id,
        job_id = %job_id,
        prompt_id = %prompt_uuid,
        ledger_id = %refund.ledger_id,
        delta = refund.delta,
        "refunded managed AI prompt reserve for a run that never reached a model"
    );

    // The daily prompt counter is derived from prompts.metadata.managedAiUsed,
    // so flipping it is what gives the slot back.
    crate::dispatch::persist_prompt_ai_access_metadata(transaction, &prompt_uuid, true, false)
        .await?;
    if let Some(run_uuid) = run_id {
        crate::dispatch::persist_run_ai_access_metadata(transaction, &[run_uuid], true, false)
            .await?;
        let mut refund_trace = json!(refund);
        if let Some(map) = refund_trace.as_object_mut() {
            map.insert(
                "refundReason".to_string(),
                JsonValue::String(refund_reason.to_string()),
            );
        }
        if let Err((status, Json(api_error))) =
            crate::dispatch::persist_run_managed_ai_credit_metadata(
                transaction,
                &[run_uuid],
                &json!({ "promptId": prompt_uuid, "refund": refund_trace }),
            )
            .await
        {
            warn!(
                project_id = %project_id,
                prompt_id = %prompt_uuid,
                status = status.as_u16(),
                error = %api_error.message,
                "failed to persist managed AI refund trace onto run"
            );
        }
    }
    Ok(Some(org_id))
}

/// Ends a job with its runtime's outcome. Only the runtime that leased the
/// job ends it, while the job is leased ($8, the token's runtime): never
/// another runtime of the space, and never a job back in the queue, which
/// ends through its next lease, a stop, a cancel or the sweeps
/// (docs/Self-Hosted-Runtime-Security.md). There is no lease-expiry check:
/// a runtime still ends its job after the lease lapsed, as long as nothing
/// requeued the job, as a plan worker refused a renewal for want of a worker
/// slot does.
const AGENT_COMPLETE_JOB_UPDATE_SQL: &str = "update agent_jobs
 set status = $3,
     outcome = $4,
     summary = $5,
     error_message = $6,
     artifacts = coalesce($7::jsonb, '[]'::jsonb),
     completed_at = now(),
     lease_expires_at = null,
     active_input_ready_runtime_id = null,
     active_input_ready_expires_at = null,
     active_input_ready_turn_id = null,
     heartbeat_at = now()
 where id = $1
   and project_id = $2
   and status = 'leased'
   and leased_by_runtime_id = $8
 returning id,
           project_id,
           run_id,
           conversation_id,
           leased_by_runtime_id,
           payload,
           created_at,
           leased_at,
           completed_at,
           lease_attempts,
           grant_ids,
           engine,
           claude_code_login_id,
           credential_id,
           intent";

/// Logs a completion that matched no job its runtime holds, with the job's
/// status now. One back in the queue after a lease (`queued`, with
/// `lease_attempts` above zero, leased by nobody) is most often a turn that
/// finished after the idle release requeued its job under its still-running
/// runtime: that result is lost, and the job runs again.
async fn warn_completion_matched_no_lease(
    transaction: &tokio_postgres::Transaction<'_>,
    project_id: &Uuid,
    job_id: &Uuid,
    runtime_id: &Uuid,
) {
    let job = transaction
        .query_opt(
            "select status, lease_attempts, leased_by_runtime_id
             from agent_jobs
             where id = $1 and project_id = $2",
            &[job_id, project_id],
        )
        .await;
    match job {
        Ok(Some(job)) => {
            let job_status: String = job.get("status");
            let lease_attempts: i32 = job.get("lease_attempts");
            let leased_by: Option<Uuid> = job.get("leased_by_runtime_id");
            warn!(
                project_id = %project_id,
                job_id = %job_id,
                runtime_id = %runtime_id,
                job_status = %job_status,
                lease_attempts,
                leased_by_this_runtime = leased_by == Some(*runtime_id),
                leased_by_a_runtime = leased_by.is_some(),
                "agent completion matched no job its runtime holds"
            );
        }
        Ok(None) => warn!(
            project_id = %project_id,
            job_id = %job_id,
            runtime_id = %runtime_id,
            job_status = "missing",
            "agent completion matched no job its runtime holds"
        ),
        Err(error) => warn!(
            project_id = %project_id,
            job_id = %job_id,
            runtime_id = %runtime_id,
            %error,
            "agent completion matched no job its runtime holds, and the job could not be read"
        ),
    }
}

#[instrument(skip(state, headers, payload))]
pub(crate) async fn agent_complete(
    axum::extract::State(state): axum::extract::State<AppState>,
    headers: HeaderMap,
    axum::Json(payload): axum::Json<AgentCompletePayload>,
) -> Result<Json<AgentCompleteResponseBody>, (StatusCode, Json<ApiError>)> {
    let token = extract_agent_token(&headers)?;
    let claims = verify_agent_token_with_scopes(&state.config, token, &["agent.complete"])?;
    // Only the runtime that leased a job ends it, whatever STRICT_MODE says,
    // so a token that names no runtime ends nothing. Refused here, not in
    // verify_agent_token_with_scopes: /runtime/stop takes that function's 401
    // as its cue to try a person's session instead.
    let runtime_uuid = claims
        .runtime_id
        .ok_or_else(|| unauthorized("agent token missing runtime scope"))?;
    let project_id = claims.project_id;

    let AgentCompletePayload {
        job_id,
        outcome,
        summary,
        error_message,
        artifacts,
        proxy_metadata,
    } = payload;
    let summary = summary.map(|value| sanitize_postgres_text(&value));
    let error_message = error_message.map(|value| sanitize_postgres_text(&value));
    let proxy_metadata = proxy_metadata.map(sanitize_json_for_postgres);

    let job_uuid =
        Uuid::from_str(&job_id).map_err(|_| bad_request("job_id must be a valid UUID"))?;
    let outcome_lower = outcome.to_lowercase();
    let job_status = match outcome_lower.as_str() {
        "succeeded" => "completed",
        "canceled" => "canceled",
        "expired" => "expired",
        "failed" => "failed",
        other => return Err(bad_request(format!("invalid outcome: {other}"))),
    };
    let mut connection = state
        .pool
        .get()
        .await
        .map_err(|error| internal_error(format!("failed to get connection: {error}")))?;
    let mut transaction = connection
        .transaction()
        .await
        .map_err(|error| internal_error(format!("failed to start transaction: {error}")))?;

    ensure_agent_token_matches_runtime_lease_for_use(
        &state,
        &transaction,
        &claims,
        &runtime_uuid,
        AgentTokenUse::Completion,
    )
    .await?;

    let artifacts_value =
        sanitize_json_for_postgres(artifacts.unwrap_or_else(|| JsonValue::Array(Vec::new())));
    // Keep the small validated receipt even when large diagnostic logs exceed
    // the generic artifact cap. This is measurement, never billing input.
    let task_usage_receipt = match crate::task_usage::extract(&artifacts_value) {
        Ok(receipt) => receipt,
        Err(reason) => {
            warn!(job_id = %job_uuid, reason, "ignoring invalid task usage receipt");
            None
        }
    };
    // Cap only what gets STORED. artifacts_value stays intact below for usage/
    // billing and prompt-context extraction; only the persisted copy is replaced
    // with a marker when it exceeds the size cap.
    let stored_artifacts = cap_artifacts_payload(&artifacts_value);
    let artifacts_json = PgJson(stored_artifacts.as_ref());
    let artifacts_count = artifacts_value.as_array().map(|arr| arr.len());

    // Only a team's planning job has a receipt, and a local-engine turn never
    // plans: its provider and conversation state are kept as any other
    // job's, so one that names Claude Code is dropped
    // (crate::claude_code_lane::completion_provider).
    if let Some(receipt) = planning_receipts::store(
        &state,
        &transaction,
        &claims,
        job_uuid,
        &artifacts_value,
        stored_artifacts.as_ref(),
        task_usage_receipt.as_ref(),
        &crate::claude_code_lane::without_lane_claims(&proxy_metadata),
    )
    .await?
    {
        transaction.commit().await.map_err(|error| {
            internal_error(format!("failed to commit planning receipt: {error}"))
        })?;
        if let Some(org_id) = receipt.credit_org_id {
            crate::credits::publish_credits_updated(
                &state,
                &*connection,
                org_id,
                crate::credits::CREDITS_UPDATED_LEDGER,
            )
            .await;
        }
        return Ok(Json(AgentCompleteResponseBody { ok: true }));
    }

    // Past the planning receipt, which a deleted space still takes so that
    // its usage is billed. Its delete canceled every other job, so this only
    // answers what the job update below would refuse anyway.
    ensure_project_not_deleted(&transaction, &project_id, false, StatusCode::GONE).await?;

    let mut summary = summary;
    let resolved_wait = crate::automations::deferral::take_resolution(
        &transaction,
        job_uuid,
        project_id,
        runtime_uuid,
        &mut summary,
    )
    .await?;

    // Resolve before marking the lease complete. The run snapshot, reply,
    // preview and notification must all use the same verified text.
    let summary = match summary {
        Some(text) if job_status == "completed" => Some(
            crate::reply_references::reply(&transaction, job_uuid, project_id, runtime_uuid, text)
                .await?,
        ),
        value => value,
    };

    let row = transaction
        .query_opt(
            AGENT_COMPLETE_JOB_UPDATE_SQL,
            &[
                &job_uuid,
                &project_id,
                &job_status,
                &outcome_lower,
                &summary.as_deref(),
                &error_message.as_deref(),
                &artifacts_json,
                &runtime_uuid,
            ],
        )
        .await
        .map_err(|error| internal_error(format!("failed to complete job: {error}")))?;

    let Some(row) = row else {
        warn_completion_matched_no_lease(&transaction, &project_id, &job_uuid, &runtime_uuid).await;
        if state.config.strict_mode {
            return Err(forbidden(
                "job must be leased by the same runtime that completes it while strict mode is enabled",
            ));
        }
        return Err(not_found("agent job not found or already completed"));
    };
    // A local-engine turn (crate::claude_code_lane): its completion keeps only
    // what the lane writes, and bills nothing. Its Claude Code login is the
    // one its lease took (docs/Local-Engine-Turns.md 11.19), never one its
    // runtime reports.
    let lane = row.get::<_, Option<String>>("engine").is_some();
    let lane_login: Option<Uuid> = row
        .get::<_, Option<Uuid>>("claude_code_login_id")
        .filter(|_| lane);
    let mut artifacts_value = artifacts_value;
    let mut artifacts_count = artifacts_count;
    // A Codex run log is the only artifact billing reads, and no lane turn
    // writes one: one on a lane job is forged, and is not kept.
    if lane && crate::claude_code_lane::drop_codex_run_logs(&mut artifacts_value) {
        warn!(job_id = %job_uuid, "dropped a Codex run log from a Claude Code turn's completion");
        let kept = cap_artifacts_payload(&artifacts_value);
        transaction
            .execute(
                "update agent_jobs set artifacts = $2::jsonb where id = $1",
                &[&job_uuid, &PgJson(kept.as_ref())],
            )
            .await
            .map_err(|error| {
                internal_error(format!("failed to store the turn's artifacts: {error}"))
            })?;
        artifacts_count = artifacts_value.as_array().map(|arr| arr.len());
    }

    // Completion and human steering serialize on the agent_jobs row. Any
    // unacknowledged command is rejected in the same transaction. A command
    // already claimed by this runtime/lease may still deliver a late `applied`
    // acknowledgement when Codex accepted it immediately before completion.
    let job_input_state_updates =
        crate::send_intents::reject_unclaimed_inputs_for_completed_job(&transaction, &job_uuid)
            .await?;
    // Whatever the outcome, the turn that waited for the job's device
    // requests is over, and a device still holding one should stop.
    let granted_job: Vec<Uuid> = row
        .get::<_, Option<Vec<Uuid>>>("grant_ids")
        .map(|_| job_uuid)
        .into_iter()
        .collect();
    let canceled_provider_requests =
        crate::provider_requests::cancel_open_provider_requests_for_jobs(
            &transaction,
            &granted_job,
            false,
        )
        .await?;

    let project_id: Uuid = row.get("project_id");
    let run_id: Option<Uuid> = row.get("run_id");
    let job_row_conversation_id: Option<Uuid> = row.get("conversation_id");
    let leased_runtime_id: Option<Uuid> = row.get("leased_by_runtime_id");
    let mut job_payload: JsonValue = row.get::<_, PgJson<JsonValue>>("payload").0;
    let lease_metrics = build_agent_lease_metrics(
        &job_payload,
        row.get("created_at"),
        row.get("leased_at"),
        row.get("completed_at"),
        row.get("lease_attempts"),
        leased_runtime_id,
        None,
    );

    let coverage = if job_status == "completed" && crate::space_connections::is_review(&job_payload)
    {
        review::check(&transaction, &row, &job_payload, &artifacts_value).await?
    } else {
        review::Coverage::Covered
    };
    let (job_status, outcome_lower, summary, error_message) = match coverage {
        review::Coverage::Covered => (job_status, outcome_lower, summary, error_message),
        review::Coverage::Incomplete => (
            "failed",
            "failed".to_owned(),
            Some(review::ERROR.to_owned()),
            Some(review::ERROR.to_owned()),
        ),
        review::Coverage::Requeued => {
            transaction.commit().await.map_err(|error| {
                internal_error(format!("failed to commit the review retry: {error}"))
            })?;
            drop(connection);
            crate::send_intents::publish_job_input_state_updates(&state, &job_input_state_updates);
            crate::runtime::announce_requeued_job_run(&state, &job_uuid).await;
            return Ok(Json(AgentCompleteResponseBody { ok: true }));
        }
    };
    let summary_ref = summary.as_deref();
    let error_ref = error_message.as_deref();
    let run_status = match outcome_lower.as_str() {
        "succeeded" => "success",
        "canceled" => "canceled",
        "expired" => "canceled",
        "failed" => "failed",
        _ => unreachable!(),
    };
    let final_status_string = run_status.to_string();

    // A turn that stopped on a short provider rate limit before it acted goes back to the queue
    // once instead of failing (`turn_rate_limit_retry`): nothing of a failure is written.
    // Never requeue a job whose workspace backup is waiting for review.
    if job_status == "failed" && workspace_backup(&artifacts_value).is_none() {
        if let Some(requeued) = crate::turn_rate_limit_retry::maybe_requeue_or_fail(
            &mut transaction,
            project_id,
            job_uuid,
            run_id,
            &job_payload,
            error_message.as_deref(),
        )
        .await
        {
            transaction.commit().await.map_err(|error| {
                internal_error(format!("failed to commit the turn's requeue: {error}"))
            })?;
            drop(connection);
            crate::send_intents::publish_job_input_state_updates(&state, &job_input_state_updates);
            crate::provider_requests::publish_canceled_provider_requests(
                &state,
                &canceled_provider_requests,
            );
            requeued.publish(&state).await;
            return Ok(Json(AgentCompleteResponseBody { ok: true }));
        }
    }

    // The sign-in of its person's the job ran on: its credential, or the
    // Claude Code login its lease took, never one its runtime names
    // (crate::sign_in_room, docs/Local-Engine-Turns.md 11.20). A failed turn
    // that reported reaching that sign-in's plan's limit records it, and a
    // completed one leased after the limit was recorded clears it, for the
    // job's own person only, before the reply and the failure message are
    // written, which name the sign-in and, after a limit, the agent's next AI
    // with room. Only a turn that runs an AI says anything of a plan: a
    // terminal command records, clears and names none.
    let runs_an_ai = crate::dispatch::dispatch_requires_ai_access(
        row.get::<_, Option<String>>("intent")
            .as_deref()
            .unwrap_or_default(),
    );
    let ran_on = if !runs_an_ai {
        None
    } else if lane {
        lane_login.map(crate::sign_in_room::SignIn::Login)
    } else {
        crate::credentials::usable_user_credential_id(row.get("credential_id"))
            .map(crate::sign_in_room::SignIn::Credential)
    };
    let job_person = job_payload
        .get("user_id")
        .and_then(JsonValue::as_str)
        .and_then(|value| Uuid::from_str(value).ok());
    let job_agent = job_payload
        .pointer("/metadata/agent/id")
        .and_then(JsonValue::as_str)
        .and_then(|value| Uuid::from_str(value).ok());
    let sign_in_end = match (ran_on, job_person) {
        (Some(ran_on), Some(person)) => Some(
            crate::sign_in_room::settle_completion(
                &transaction,
                ran_on,
                &person,
                job_agent.as_ref(),
                job_status,
                lane,
                row.get("leased_at"),
                &artifacts_value,
            )
            .await?,
        ),
        _ => None,
    };

    let job_session_id = job_payload
        .get("session_id")
        .and_then(JsonValue::as_str)
        .and_then(|value| Uuid::from_str(value).ok());
    let job_conversation_id = job_payload
        .get("conversation_id")
        .and_then(JsonValue::as_str)
        .and_then(|value| Uuid::from_str(value).ok());
    let job_prompt_id = job_payload
        .get("prompt_id")
        .and_then(JsonValue::as_str)
        .and_then(|value| Uuid::from_str(value).ok());

    let mut run_session_id: Option<Uuid> = job_session_id;
    let mut run_conversation_id: Option<Uuid> = job_row_conversation_id.or(job_conversation_id);
    let mut run_prompt_id: Option<Uuid> = job_prompt_id;
    let mut evidence_role: Option<String> = None;
    // Keep a useful successful reply, but do not release an explicit follow-on
    // to work on the wrong file. Read before the stored artifact size cap.
    let file_conflict =
        job_status == "completed" && crate::message_turns::file_conflict(&artifacts_value);

    // A run that ended with "nothing to report" (the explicit decline an
    // automation or evaluation uses) is silence, not activity: no ledger row.
    let silent_completion = completion_is_successful_explicit_decline(
        &outcome_lower,
        summary.as_deref(),
        error_message.as_deref(),
        crate::group_participation::job_payload_marks_agent_evaluation(&job_payload),
        crate::group_participation::job_payload_marks_agent_declined(&job_payload),
    );
    // It posts nothing either, unless its agent had already answered.
    let swallowed =
        silent_completion && !run_has_answered(&transaction, &project_id, run_id).await?;
    let nobody_asked = before_speaking::nobody_asked(&job_payload);
    // Nor does the failure of an agent nobody asked, once the chat knows that
    // this agent can't work, unless the turn left changed files behind.
    let fails_out_of_sight = job_status == "failed"
        && !crate::system_turns::artifacts_wrote_files(&artifacts_value)
        && before_speaking::fails_out_of_sight(&transaction, &job_uuid, &job_payload).await?;
    // What a decline still leaves in the conversation: the line that ends a
    // turn people can see. An automation's quiet run has a thread of its own,
    // and an agent nobody asked may have said that it would look into
    // something, or changed files, before it stayed out after all, or try a
    // turn again whose failure the chat shows. Any other decline leaves no
    // trace.
    let quiet_end = if !swallowed {
        None
    } else if crate::group_participation::job_payload_marks_quiet_automation(&job_payload) {
        crate::automations::deferral::apply(
            &transaction,
            job_uuid,
            row.get("lease_attempts"),
            &job_payload,
        )
        .await?;
        Some(crate::group_participation::NOTHING_TO_REPORT)
    } else if nobody_asked
        && (crate::system_turns::is_retry(&job_payload)
            || crate::system_turns::artifacts_wrote_files(&artifacts_value)
            || match job_row_conversation_id {
                Some(conversation_id) => {
                    before_speaking::has_spoken(
                        &transaction,
                        &conversation_id,
                        run_id,
                        row.get("created_at"),
                    )
                    .await?
                }
                None => false,
            })
    {
        Some(crate::group_participation::NOTHING_TO_ADD)
    } else {
        None
    };
    // The run keeps what it ended on in words a person can read, for the
    // Automations page: the decline word is for the controller alone.
    let run_last_message = quiet_end.or_else(|| summary_ref.filter(|_| !swallowed));

    if let Some(run_uuid) = run_id {
        // Mark the run as completed. We intentionally clear `progress_stage` so the frontend
        // doesn't interpret a stale "agent:leased" stage as an active/blocked run after completion.
        // The same statement returns the run's context.
        if let Some(run_row) = transaction
            .query_opt(
                "update runs
                 set status = $2,
                     progress = greatest(progress, 100),
                     progress_stage = null,
                     last_message = coalesce($3, last_message),
                     metadata = case when $4 then coalesce(metadata, '{}'::jsonb)
                                                 || jsonb_build_object('fileConflict', true)
                                     else metadata end,
                     updated_at = now()
                 where id = $1
                 returning session_id, conversation_id, prompt_id,
                    metadata #>> '{parallelDecision,role}' as evidence_role",
                &[&run_uuid, &run_status, &run_last_message, &file_conflict],
            )
            .await
            .map_err(|error| internal_error(format!("failed to update run: {error}")))?
        {
            let session: Option<Uuid> = run_row.get("session_id");
            let conversation: Option<Uuid> = run_row.get("conversation_id");
            let prompt: Option<Uuid> = run_row.get("prompt_id");
            evidence_role = run_row.get("evidence_role");
            if run_session_id.is_none() {
                run_session_id = session;
            }
            if run_conversation_id.is_none() {
                run_conversation_id = conversation;
            }
            if run_prompt_id.is_none() {
                run_prompt_id = prompt;
            }
        }
    }

    // Set when this completion wrote a ledger row (refund or usage
    // reconciliation), for a credits.updated after the commit below.
    let mut completion_credit_org_id: Option<Uuid> = None;
    // Whether this completion gave the turn's reserve back.
    let mut gave_back_reserve = false;
    if outcome_lower == "failed" {
        completion_credit_org_id = refund_managed_ai_reserve_on_failed_completion(
            &mut transaction,
            &project_id,
            &job_uuid,
            &job_payload,
            run_id,
            run_prompt_id,
            run_conversation_id,
            leased_runtime_id,
            error_message.as_deref(),
            &artifacts_value,
        )
        .await?;
        gave_back_reserve = completion_credit_org_id.is_some();
    }

    // Embedded agents may deliver their first real answer only at completion.
    // Establish deferred billing before usage reconciliation, and clear a prior
    // decline for managed and BYOC jobs alike. Generated status/error text and
    // the decline sentinel do not establish that the agent spoke.
    if run_conversation_id.is_some()
        && outcome_lower == "succeeded"
        && error_message.is_none()
        && (crate::group_participation::job_payload_marks_agent_evaluation(&job_payload)
            || crate::group_participation::job_payload_marks_agent_declined(&job_payload))
        && summary.as_deref().is_some_and(|content| {
            !content.trim().is_empty()
                && !crate::group_participation::is_group_participation_decline_sentinel(content)
        })
    {
        restore_agent_evaluation_after_decline(
            &transaction,
            &project_id,
            &job_uuid,
            run_id,
            &mut job_payload,
        )
        .await?;
        completion_credit_org_id = apply_deferred_managed_ai_billing_on_first_visible_message(
            &state,
            &mut transaction,
            &project_id,
            &job_uuid,
            &job_payload,
            run_id,
            run_prompt_id.or(job_prompt_id),
            run_conversation_id,
            leased_runtime_id,
        )
        .await?;
        job_payload = transaction
            .query_one(
                "select payload from agent_jobs where id = $1 and project_id = $2",
                &[&job_uuid, &project_id],
            )
            .await
            .map_err(|error| {
                internal_error(format!("failed to reload completion billing: {error}"))
            })?
            .get::<_, PgJson<JsonValue>>("payload")
            .0;
    }

    // Some turns cost nothing (crate::system_turns): a turn Instafy started by
    // itself (a hand-back, an automatic retry) that does not end with Octo's
    // reply and left nothing else, a card's browser turn that did nothing in
    // the browser beyond looking, and a failed turn that left the person
    // nothing. Such a turn
    // gets its reserve back, and its tokens are not billed. A decline is no
    // reply only where it posts nothing (`swallowed`).
    let costs_nothing = crate::system_turns::completion_refund_reason(
        &transaction,
        &project_id,
        &job_uuid,
        run_id,
        &job_payload,
        &outcome_lower,
        summary.as_deref(),
        swallowed,
        &artifacts_value,
    )
    .await?;
    if let Some(reason) = costs_nothing {
        crate::conversations::lock_conversations_for_writes(
            &transaction,
            run_conversation_id.as_slice(),
        )
        .await?;
        if let Some(org_id) = crate::system_turns::give_back_reserve(
            &transaction,
            &project_id,
            &job_uuid,
            run_id,
            run_prompt_id.or(job_prompt_id),
            leased_runtime_id,
            &job_payload,
            reason,
        )
        .await?
        {
            completion_credit_org_id = Some(org_id);
            gave_back_reserve = true;
        }
    }
    // A failure of this message written before its reserve came back, as the
    // turn of an agent named before this one, now says what the message cost
    // in all (crate::message_credits). The refund locked the conversation.
    let refreshed_failures = if gave_back_reserve {
        crate::message_credits::refresh(&transaction, &project_id, &job_uuid).await?
    } else {
        Vec::new()
    };

    // A local-engine turn's provider is `claude-code` whatever its runtime
    // reports, and no other job's is (crate::claude_code_lane).
    let provider_value = crate::claude_code_lane::completion_provider(
        &job_uuid,
        lane,
        extract_provider_from_metadata(&proxy_metadata),
    );
    let suggested_replies = if quiet_end.is_some() {
        Vec::new()
    } else {
        extract_ui_suggested_replies(&proxy_metadata)
    };
    // What Instafy AI's web searches in the turn cost (`ai/web-search-usage`). They ran, and
    // OpenAI billed them, whether or not the turn then finished: they are charged unless the turn
    // costs nothing (above), apart from its tokens, which a turn that ended in an error has no
    // `turn.completed` for. A local-engine turn runs on the person's own Claude Code.
    let web_search_to_charge = (!lane && costs_nothing.is_none())
        .then(|| extract_web_search_usage_from_artifacts(&artifacts_value))
        .flatten();

    if let Some(run_uuid) = run_id {
        // A granted turn's provider thread is never resumed (dispatch.rs), so
        // none is kept for it. A local-engine turn keeps only a lane-shaped
        // state, on the runtime that ran it, and no other job keeps one that
        // names the lane: each engine resumes only its own.
        let granted = row
            .get::<_, Option<Vec<Uuid>>>("grant_ids")
            .is_some_and(|grant_ids| !grant_ids.is_empty());
        let conversation_state = crate::claude_code_lane::completion_conversation_state(
            &job_uuid,
            lane,
            extract_provider_conversation_state(&proxy_metadata),
            leased_runtime_id,
            lane_login,
        )
        .filter(|_| !granted);
        if let Err(error) = persist_run_completion_metadata(
            &transaction,
            &run_uuid,
            &job_uuid,
            provider_value.as_deref(),
            conversation_state.as_ref(),
            summary_ref,
            error_ref,
            artifacts_count,
            task_usage_receipt
                .as_ref()
                .map(|receipt| (&job_uuid, receipt)),
        )
        .await
        {
            warn!(
                run_id = %run_uuid,
                ?error,
                "failed to persist run completion metadata"
            );
        }
    }

    let tool_update_count =
        count_job_tool_update_messages(&transaction, &project_id, &job_uuid).await?;
    let lease_metrics = AgentLeaseMetrics {
        tool_update_count: (tool_update_count > 0).then_some(tool_update_count),
        ..lease_metrics
    };

    let mut usage_to_reconcile: Option<TurnUsage> = None;
    let mut token_usage_message: Option<ConversationMessageRow> = None;
    let mut assistant_message: Option<ConversationMessageRow> = None;
    let mut quiet_run_line: Option<ConversationMessageRow> = None;
    let mut brought_out = Vec::new();
    if let Some(conversation_uuid) = run_conversation_id {
        // A turn that ends quietly where people can see it ends like any
        // other, with a line that is no message of its own
        // ([`end_quiet_run_with`]).
        let posts_nothing = (swallowed && quiet_end.is_none()) || fails_out_of_sight;
        // A message the runtime sent straight to Instafy's browser ends with
        // its card alone: the card is the turn's answer, and Studio opens it
        // by itself. Such a turn posts no reply of its own, not even a blank
        // one (runtime-agent `routed_browser_execution`).
        let card_is_the_reply = outcome_lower == "succeeded"
            && error_message.is_none()
            && summary
                .as_deref()
                .is_none_or(|summary| summary.trim().is_empty())
            && crate::browser_hand_back::job_posted_routed_browser_card(
                &transaction,
                &conversation_uuid,
                &job_uuid,
            )
            .await?;
        // Both messages below land in this conversation: whether it is an
        // internal review anchor is read once for the two.
        let internal_conversation = if posts_nothing {
            false
        } else {
            crate::conversations::is_internal_conversation(&transaction, &conversation_uuid).await?
        };
        // Its answer, its failure or that line is what the chat first sees of
        // an agent nobody asked that said nothing before: the steps held back
        // until now come out with it (`before_speaking`).
        if nobody_asked && !posts_nothing {
            brought_out = before_speaking::bring_out(
                &transaction,
                &conversation_uuid,
                &job_uuid,
                row.get("created_at"),
            )
            .await?;
        }

        // A local-engine turn costs no Instafy credits: no usage is
        // reconciled whatever its artifacts hold. What Claude Code reported
        // it used is shown in Details, never billed and with no cost.
        if lane {
            if let Some(reported) =
                crate::claude_code_lane::reported_usage(&artifacts_value).filter(|_| !posts_nothing)
            {
                let usage_metadata = attach_lease_metrics_to_metadata(
                    merge_runtime_preference_from_job_payload(
                        build_agent_update_metadata(
                            &job_uuid,
                            Some("token_usage"),
                            Some(reported.details()),
                        ),
                        &job_payload,
                    ),
                    Some(&lease_metrics),
                );
                let usage_metadata = sanitize_json_for_postgres(usage_metadata);
                // As the Codex usage row: written with the reply, which bumps
                // the conversation, and never a Home reply.
                let message_row = insert_agent_conversation_message(
                    &transaction,
                    &project_id,
                    &conversation_uuid,
                    run_session_id,
                    run_prompt_id,
                    run_id,
                    reported.content(),
                    usage_metadata,
                    internal_conversation,
                    false,
                )
                .await?;
                token_usage_message = Some(message_row);
            }
        } else if let Some(usage) = review::total_usage(
            &job_payload,
            extract_turn_usage_from_artifacts(&artifacts_value),
        ) {
            // Billed once the reply is visible (CompletionSettlement), unless
            // the turn costs nothing (above).
            if costs_nothing.is_none() {
                usage_to_reconcile = Some(usage);
            }

            if !posts_nothing {
                let usage_content = format!(
                    "Token usage — input: {}, cached: {}, output: {}",
                    usage.input_tokens, usage.cached_input_tokens, usage.output_tokens
                );
                let mut details = json!({
                    "kind": "codex_turn_usage",
                    "usage": {
                        "input_tokens": usage.input_tokens,
                        "cached_input_tokens": usage.cached_input_tokens,
                        "output_tokens": usage.output_tokens,
                    }
                });
                if let Some(prompt_context) =
                    extract_prompt_context_from_artifacts(&artifacts_value)
                {
                    if let Some(details_map) = details.as_object_mut() {
                        details_map.insert("context".to_string(), prompt_context);
                    }
                }
                let usage_metadata = attach_lease_metrics_to_metadata(
                    merge_runtime_preference_from_job_payload(
                        build_agent_update_metadata(&job_uuid, Some("token_usage"), Some(details)),
                        &job_payload,
                    ),
                    Some(&lease_metrics),
                );
                let usage_metadata = sanitize_json_for_postgres(usage_metadata);
                // The reply below is written in this transaction too and is
                // the conversation's last message, so only it bumps the
                // conversation. Usage rows are never Home replies.
                let message_row = insert_agent_conversation_message(
                    &transaction,
                    &project_id,
                    &conversation_uuid,
                    run_session_id,
                    run_prompt_id,
                    run_id,
                    usage_content,
                    usage_metadata,
                    internal_conversation,
                    false,
                )
                .await?;
                token_usage_message = Some(message_row);
            }
        }

        // The codex-embedded provider delivers its final text via this
        // completion summary rather than a streamed /agent/message, so the
        // authenticated evaluation decline swallow must cover this path too:
        // a marked run completing with the bare sentinel (and no visible
        // answer streamed earlier) records the decline and posts no reply.
        if swallowed || fails_out_of_sight {
            record_agent_stayed_out(
                &transaction,
                &project_id,
                &job_uuid,
                run_id,
                &job_payload,
                if swallowed {
                    crate::group_participation::AGENT_DECLINED_REASON
                } else {
                    crate::group_participation::AGENT_FAILED_REASON
                },
            )
            .await?;
        }
        if posts_nothing {
            // Nothing of the turn is in the conversation.
        } else if card_is_the_reply {
            // Its card is already in the conversation.
        } else {
            let authenticated_evaluation =
                crate::group_participation::job_payload_marks_agent_evaluation(&job_payload)
                    || crate::group_participation::job_payload_marks_agent_declined(&job_payload);
            let message_content = quiet_end
                .or_else(|| {
                    select_completion_message_content(
                        &outcome_lower,
                        summary.as_deref(),
                        error_message.as_deref(),
                        authenticated_evaluation,
                    )
                })
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| {
                    format!("Agent job {} finished with status {}", job_uuid, run_status)
                });
            // Apply the runtime preference to the final assistant message as well.
            let message_metadata = attach_lease_metrics_to_metadata(
                stamp_ai_access_mode_from_job_payload(
                    merge_runtime_preference_from_job_payload(
                        build_agent_message_metadata(
                            &outcome_lower,
                            provider_value.as_deref(),
                            artifacts_count,
                            &artifacts_value,
                            error_message.as_deref(),
                            &job_uuid,
                            &suggested_replies,
                        ),
                        &job_payload,
                    ),
                    &job_payload,
                    lane_login,
                ),
                Some(&lease_metrics),
            );
            let mut message_metadata = sanitize_json_for_postgres(message_metadata);
            // Both readers' results stay accessible beside the answer, including
            // a failed optional check. The local reader never carries this flag.
            match evidence_role.as_deref() {
                Some("helper") => message_metadata["evidenceCheck"] = json!("reading"),
                Some("lead") if outcome_lower == "succeeded" => {
                    message_metadata["evidenceCheck"] = json!("reading")
                }
                // A failed lead is the visible end of this research turn. Studio
                // can restore the question as a draft, never auto-replay it.
                Some("lead" | "discovery") if outcome_lower == "failed" => {
                    message_metadata["evidenceCheck"] = json!("answer")
                }
                Some("answer") => message_metadata["evidenceCheck"] = json!("answer"),
                _ => {}
            }
            // A local-engine turn's failure carries the runtime's failure code
            // beside its `aiAccessMode`, when the code is one Studio words
            // (crate::claude_code_lane::RUNTIME_FAILURE_CODES).
            if lane && outcome_lower == "failed" {
                if let (Some(code), Some(map)) = (
                    crate::claude_code_lane::reported_failure_code(&artifacts_value),
                    message_metadata.as_object_mut(),
                ) {
                    crate::claude_code_lane::stamp_failure(map, code, lane_login);
                }
            }
            // The reply, or the failure, names the sign-in the turn ran on,
            // and a failure at its plan's limit the agent's next AI with room
            // (crate::sign_in_room): ids only, which Studio names for their
            // owner alone.
            if let (Some(end), Some(map)) = (sign_in_end.as_ref(), message_metadata.as_object_mut())
            {
                crate::sign_in_room::stamp(map, end.ran_on, end.backup);
                if let Some(next) = end.next.filter(|_| outcome_lower == "failed") {
                    crate::sign_in_room::stamp_next(map, next);
                }
            }
            // The turn's steps go with its reply, so its done line reads the
            // same after a reload whose page of history starts mid-turn.
            if let Some(turn_steps) =
                load_turn_steps_record(&transaction, &project_id, &job_uuid).await?
            {
                if let Some(map) = message_metadata.as_object_mut() {
                    map.insert(crate::chat_activity::TURN_STEPS_KEY.to_string(), turn_steps);
                }
            }
            // A question the reply ends with keeps what its buttons are drawn from.
            if outcome_lower == "succeeded"
                && state.config.chat_choice_buttons
                && message_metadata["evidenceCheck"] != "reading"
            {
                if let Some(map) = message_metadata.as_object_mut() {
                    crate::choice_question::stamp(map, &artifacts_value, &message_content);
                }
            }
            // A failure on Instafy AI says what its message cost in all, once
            // nothing of the turn is left to settle: its tokens or searches
            // are charged after this commit (crate::message_credits).
            if usage_to_reconcile.is_none() && web_search_to_charge.is_none() {
                crate::message_credits::stamp(&transaction, &project_id, &mut message_metadata)
                    .await?;
            }
            if quiet_end.is_some() {
                end_quiet_run_with(&mut message_metadata);
            }
            // Its Home row is written with the settlement.
            let message_row = insert_agent_conversation_message(
                &transaction,
                &project_id,
                &conversation_uuid,
                run_session_id,
                run_prompt_id,
                run_id,
                message_content,
                message_metadata,
                internal_conversation,
                quiet_end.is_none(),
            )
            .await?;
            if quiet_end.is_some() {
                quiet_run_line = Some(message_row);
            } else {
                assistant_message = Some(message_row);
            }
        }
    }

    // A card requesting input or a missing answer leaves the check running.
    if resolved_wait
        && crate::automations::deferral::adaptive(&job_payload)
        && job_status == "completed"
        && !file_conflict
        && error_message
            .as_deref()
            .is_none_or(|error| error.trim().is_empty())
        && assistant_message.is_some()
        && !silent_completion
        && !matches!(
            evidence_role.as_deref(),
            Some("lead" | "helper" | "discovery")
        )
        && !artifacts_value.as_array().is_some_and(|items| {
            items
                .iter()
                .any(|a| a["kind"] == runtime_contracts::choice_question::ARTIFACT_KIND)
        })
        && summary_ref.is_some_and(|text| !text.trim().is_empty())
    {
        crate::automations::deferral::pause_resolved(&transaction, job_uuid).await?;
    }

    let goal_update = if let Some(conversation_id) = run_conversation_id {
        crate::conversation_goals::state::settle_job(
            &transaction,
            job_uuid,
            &job_payload,
            conversation_id,
            &outcome_lower,
            sign_in_end
                .as_ref()
                .is_some_and(crate::sign_in_room::SignInEnd::goes_on_another_ai),
        )
        .await?
    } else {
        None
    };
    transaction
        .commit()
        .await
        .map_err(|error| internal_error(format!("failed to commit completion: {error}")))?;

    // The turn is closed and its reply stored: publish both now. Billing and
    // bookkeeping follow in CompletionSettlement and change nothing shown.
    if let Some(conversation) = goal_update.as_ref() {
        crate::conversation_goals::state::publish_update(&state, conversation);
    }
    crate::send_intents::publish_job_input_state_updates(&state, &job_input_state_updates);
    crate::provider_requests::publish_canceled_provider_requests(
        &state,
        &canceled_provider_requests,
    );
    for step in &brought_out {
        publish_conversation_message_event(&state.events, step);
    }
    if let Some(message) = token_usage_message.as_ref() {
        publish_conversation_message_event(&state.events, message);
    }

    if let Some(message) = assistant_message.as_ref().or(quiet_run_line.as_ref()) {
        publish_conversation_message_event(&state.events, message);
    }
    for message in &refreshed_failures {
        publish_conversation_message_event(&state.events, message);
    }

    if let Some(run_uuid) = run_id {
        let (event_session, event_conversation, run_payload) =
            match load_run_snapshot(&mut *connection, &run_uuid).await {
                Ok(Some(snapshot)) => {
                    let session = snapshot.session_id;
                    let conversation = snapshot.conversation_id.or(run_conversation_id);
                    let run_json = run_snapshot_to_json(&snapshot);
                    (session, conversation, run_json)
                }
                Ok(None) => {
                    warn!(run_id = %run_uuid, "run snapshot missing after agent completion");
                    (None, run_conversation_id, JsonValue::Null)
                }
                Err((status, Json(api_error))) => {
                    warn!(
                        run_id = %run_uuid,
                        status = status.as_u16(),
                        error = %api_error.message,
                        "failed to load run snapshot after agent completion"
                    );
                    (None, run_conversation_id, JsonValue::Null)
                }
            };

        publish_controller_event_with_conversation(
            &state.events,
            "run.completed",
            Some(project_id),
            event_session,
            event_conversation,
            Some(run_uuid),
            Some(job_uuid),
            json!({
                "outcome": outcome_lower,
                "finalStatus": run_status,
                "runStatus": final_status_string,
                "summary": summary.clone(),
                "errorMessage": error_message,
                "artifactsCount": artifacts_count,
                "provider": provider_value,
                "leaseMetrics": &lease_metrics,
                "multiAgentPlan": extract_multi_agent_plan_from_job_payload(&job_payload),
                "run": run_payload,
            }),
        );
    }
    // The settlement takes its own connections.
    drop(connection);
    if let Some(conversation_id) =
        run_conversation_id.filter(|_| job_status != "completed" || file_conflict)
    {
        crate::runtime::skip_failed_dependencies_in_chat(&state, conversation_id).await;
    }

    // A message the routing step sent straight to the browser, whose browser
    // turn asked Octo to make it, goes to the building turn now, in its
    // person's name and ahead of any send they queued meanwhile
    // (crate::browser_hand_back::hand_back_build_request).
    if let (Some(conversation_id), "success") = (run_conversation_id, run_status) {
        crate::browser_hand_back::hand_back_build_request(
            &state,
            &project_id,
            &conversation_id,
            &job_uuid,
            &job_payload,
        )
        .await;
    }

    // The conversation's next queued send goes now, behind the reply: its
    // dispatch reserves its own credits, so it does not wait for this turn's
    // billing, and a send typed meanwhile cannot overtake it. A plan
    // worker or early lead may wake the final lead, whose continuation takes
    // the lane first, so that drain stays behind it in the settlement.
    let drain_after_lead_continuation =
        crate::multi_agent_plan::job_payload_can_wake_plan_checkpoint(&job_payload);
    if let (Some(conversation_id), false) = (run_conversation_id, drain_after_lead_continuation) {
        crate::send_queue::spawn_send_queue_drain(state.clone(), conversation_id);
    }

    let settlement = CompletionSettlement {
        project_id,
        job_id: job_uuid,
        run_id,
        conversation_id: run_conversation_id,
        prompt_id: run_prompt_id,
        billing_prompt_id: run_prompt_id.or(job_prompt_id),
        leased_runtime_id,
        job_payload,
        silent: silent_completion || fails_out_of_sight,
        outcome: outcome_lower,
        run_succeeded: run_status == "success",
        summary,
        artifacts_count,
        provider: provider_value,
        usage: usage_to_reconcile,
        web_search: web_search_to_charge,
        reply: assistant_message,
        credit_org_id: completion_credit_org_id,
        drain_after_lead_continuation,
    };
    // Detached, so a runtime that stops waiting for this response cannot cut
    // the billing short; the response still waits for it.
    if let Err(error) = tokio::spawn(settlement.settle(state.clone())).await {
        warn!(job_id = %job_uuid, ?error, "agent completion settlement did not finish");
    }

    // The next step of the chat's goal follows its own turn, or waited for this
    // one to end.
    if run_conversation_id.is_some() {
        crate::conversation_goals::wake_after_completion(state.clone(), job_uuid);
    }

    Ok(Json(AgentCompleteResponseBody { ok: true }))
}

/// What an agent completion leaves for after its reply and the run's end are
/// committed and published: managed-AI usage billing, Home's feed rows and
/// the runtime's `agent.complete` event. None of it changes what the
/// conversation shows, and holding the reply's transaction open for it
/// (some 60 round trips to the database) is what kept a finished turn's
/// reply off the screen for seconds.
struct CompletionSettlement {
    project_id: Uuid,
    job_id: Uuid,
    run_id: Option<Uuid>,
    conversation_id: Option<Uuid>,
    prompt_id: Option<Uuid>,
    billing_prompt_id: Option<Uuid>,
    leased_runtime_id: Option<Uuid>,
    job_payload: JsonValue,
    /// An explicit decline is silence, not activity: Home lists no row. Nor
    /// does it for a failure kept out of the chat.
    silent: bool,
    outcome: String,
    run_succeeded: bool,
    summary: Option<String>,
    artifacts_count: Option<usize>,
    provider: Option<String>,
    /// The turn's usage, when the run has a conversation.
    usage: Option<TurnUsage>,
    /// What the turn's web searches cost, when it ran any and is charged.
    web_search: Option<crate::credits::ManagedAiWebSearchUsage>,
    reply: Option<ConversationMessageRow>,
    /// The org whose credits the completion's own transaction changed (a
    /// failed run's refund, or billing deferred until the agent spoke).
    credit_org_id: Option<Uuid>,
    /// A plan worker or early lead drains the conversation's send queue only
    /// once its lead's continuation is queued; any other completion drained
    /// it as soon as its reply was committed.
    drain_after_lead_continuation: bool,
}

impl CompletionSettlement {
    async fn settle(self, state: AppState) {
        // Home's rows first: they do not depend on the billing, and the next
        // queued send, already on its way, should not get ahead of them.
        if let Err((status, Json(api_error))) = self.record_activity(&state).await {
            warn!(
                job_id = %self.job_id,
                status = status.as_u16(),
                error = %api_error.message,
                "failed to record agent completion activity"
            );
        }
        let mut credit_org_id = self.credit_org_id;
        if self.usage.is_some() || self.web_search.is_some() {
            if let Some(org_id) = self.bill_usage(&state).await {
                credit_org_id = Some(org_id);
                // A failure of this message written before this charge, as
                // another agent's turn refused while this one ended, says
                // what the message cost now (crate::message_credits).
                crate::message_credits::refresh_and_publish(&state, self.project_id, self.job_id)
                    .await;
            }
        }

        // Before the group's checkpoint, so a retry or the next lane queued by it is paced by
        // what this run's end says about its AI upstream.
        crate::upstream_pacing::record_job_end(&state.pool, self.job_id).await;
        // After the billing, so a lead continuation starts from the settled
        // balance.
        if let Err((status, Json(api_error))) =
            crate::multi_agent_plan::maybe_enqueue_lead_continuation_after_completion(
                &state,
                self.job_id,
                &self.job_payload,
            )
            .await
        {
            warn!(
                project_id = %self.project_id,
                job_id = %self.job_id,
                status = status.as_u16(),
                error = %api_error.message,
                "failed to queue skill-authored multi-agent lead continuation"
            );
        }
        if let (Some(conversation_id), true) =
            (self.conversation_id, self.drain_after_lead_continuation)
        {
            crate::send_queue::spawn_send_queue_drain(state.clone(), conversation_id);
        }

        if let Some(org_id) = credit_org_id {
            match state.pool.get().await {
                Ok(connection) => {
                    crate::credits::publish_credits_updated(
                        &state,
                        &*connection,
                        org_id,
                        crate::credits::CREDITS_UPDATED_LEDGER,
                    )
                    .await;
                }
                Err(error) => warn!(
                    job_id = %self.job_id,
                    %error,
                    "failed to get a connection to announce updated credits"
                ),
            }
        }
    }

    /// Reconcile the turn's managed-AI usage, and charge its web searches, in
    /// a transaction of its own. The adjustment is idempotent per prompt and
    /// the searches' row per job, so an attempt that failed (and rolled back
    /// whole) is tried once more. Returns the org whose credits changed.
    async fn bill_usage(&self, state: &AppState) -> Option<Uuid> {
        for attempt in 1..=2 {
            let result = async {
                let mut connection = state.pool.get().await.map_err(|error| {
                    internal_error(format!("failed to get connection: {error}"))
                })?;
                let transaction = connection.transaction().await.map_err(|error| {
                    internal_error(format!("failed to start transaction: {error}"))
                })?;
                let org_id = reconcile_completion_usage(
                    state,
                    &transaction,
                    &self.project_id,
                    &self.job_id,
                    &self.job_payload,
                    self.run_id,
                    self.billing_prompt_id,
                    self.leased_runtime_id,
                    self.provider.as_deref(),
                    self.usage,
                    self.web_search,
                )
                .await?;
                // A statement that failed in there and was only logged (a
                // ledger reference, the run's credit trace) leaves the
                // transaction aborted, and COMMIT on an aborted transaction
                // rolls it back without an error. Ask first, so that is a
                // failed attempt, retried, and not a charge silently lost.
                transaction
                    .batch_execute("select 1")
                    .await
                    .map_err(|error| {
                        internal_error(format!(
                            "usage reconciliation transaction was aborted: {error}"
                        ))
                    })?;
                transaction.commit().await.map_err(|error| {
                    internal_error(format!("failed to commit usage reconciliation: {error}"))
                })?;
                Ok::<_, (StatusCode, Json<ApiError>)>(org_id)
            }
            .await;
            match result {
                Ok(org_id) => return org_id,
                Err((status, Json(api_error))) if attempt == 1 => tracing::error!(
                    project_id = %self.project_id,
                    job_id = %self.job_id,
                    prompt_id = ?self.billing_prompt_id,
                    status = status.as_u16(),
                    error = %api_error.message,
                    "failed to reconcile managed AI usage after agent completion; retrying"
                ),
                Err((status, Json(api_error))) => tracing::error!(
                    project_id = %self.project_id,
                    job_id = %self.job_id,
                    prompt_id = ?self.billing_prompt_id,
                    status = status.as_u16(),
                    error = %api_error.message,
                    "failed to reconcile managed AI usage after agent completion; \
                     the reserve stands as the charge"
                ),
            }
        }
        None
    }

    /// Home's feed rows (the run's end, then the reply) and the runtime's
    /// `agent.complete` event, in the order the completion always wrote them.
    async fn record_activity(&self, state: &AppState) -> Result<(), (StatusCode, Json<ApiError>)> {
        let mut connection = state
            .pool
            .get()
            .await
            .map_err(|error| internal_error(format!("failed to get connection: {error}")))?;
        let transaction = connection
            .transaction()
            .await
            .map_err(|error| internal_error(format!("failed to start transaction: {error}")))?;
        match self.run_id {
            Some(run_id) if self.silent => {
                crate::activity::record_run_ended_quietly(
                    &transaction,
                    &self.project_id,
                    &run_id,
                    self.conversation_id,
                    &self.job_payload,
                )
                .await;
            }
            Some(run_id) => {
                crate::activity::record_run_completed(
                    &transaction,
                    &self.project_id,
                    &run_id,
                    self.conversation_id,
                    self.prompt_id,
                    &self.job_payload,
                    self.run_succeeded,
                    self.summary.as_deref(),
                )
                .await;
            }
            None => {}
        }
        if let Some(runtime_id) = self.leased_runtime_id {
            let event_payload = json!({
                "job_id": self.job_id,
                "run_id": self.run_id,
                "outcome": self.outcome,
                "artifacts_count": self.artifacts_count,
                "provider": self.provider,
            });
            runtime::record_runtime_event_with_conversation(
                &transaction,
                &runtime_id,
                &self.project_id,
                self.conversation_id.as_ref(),
                "agent.complete",
                event_payload,
            )
            .await?;
        }
        if let Some(reply) = self.reply.as_ref() {
            crate::activity::record_reply_if_visible(
                &transaction,
                &reply.project_id,
                &reply.conversation_id,
                reply.run_id,
                reply.prompt_id,
                &reply.content,
                &reply.metadata,
            )
            .await;
        }
        transaction.commit().await.map_err(|error| {
            internal_error(format!("failed to commit completion activity: {error}"))
        })
    }
}

#[allow(clippy::too_many_arguments)]
async fn reconcile_completion_usage(
    state: &AppState,
    transaction: &tokio_postgres::Transaction<'_>,
    project_id: &Uuid,
    job_id: &Uuid,
    job_payload: &JsonValue,
    run_id: Option<Uuid>,
    prompt_id: Option<Uuid>,
    leased_runtime_id: Option<Uuid>,
    provider: Option<&str>,
    usage: Option<TurnUsage>,
    web_search: Option<crate::credits::ManagedAiWebSearchUsage>,
) -> Result<Option<Uuid>, (StatusCode, Json<ApiError>)> {
    let mut completion_credit_org_id = None;
    let managed_ai_metadata = job_payload.get("metadata").and_then(JsonValue::as_object);
    let flag = |key: &str| {
        managed_ai_metadata
            .and_then(|metadata| metadata.get(key))
            .and_then(JsonValue::as_bool)
            .unwrap_or(false)
    };
    // The job ran on Instafy AI and is charged as such: an ambient evaluation,
    // whose charge waits for it to speak, only once it spoke. A check that did
    // nothing is charged neither its tokens nor its web searches, which the
    // proxy refuses it until it answers (`managed_web_search`).
    let managed_ai_used = flag("managedAiUsed");
    let usage = usage.filter(|_| managed_ai_used);
    let web_search = web_search.filter(|_| managed_ai_used);
    if usage.is_some() || web_search.is_some() {
        let prompt_id_for_billing = prompt_id;
        if let Some(prompt_uuid) = prompt_id_for_billing {
            let project = load_project_record(transaction, project_id).await?;
            let org_id = project
                .org_id
                .ok_or_else(|| internal_error("managed AI project missing organization"))?;
            let managed_ai_label = managed_ai_metadata
                .and_then(|metadata| metadata.get("managedAiLabel"))
                .and_then(JsonValue::as_str)
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty());
            let token_charge = match usage {
                Some(usage) => Some(
                    reconcile_managed_ai_usage_charge(
                        transaction,
                        &state.config,
                        project_id,
                        &org_id,
                        leased_runtime_id,
                        &prompt_uuid,
                        job_id,
                        provider,
                        managed_ai_label.as_deref(),
                        ManagedAiTokenUsage {
                            input_tokens: usage.input_tokens,
                            cached_input_tokens: usage.cached_input_tokens,
                            output_tokens: usage.output_tokens,
                        },
                    )
                    .await,
                ),
                None => None,
            };
            match token_charge {
                None => {}
                Some(Ok(settlement)) => {
                    let charge = settlement.charge;
                    // A zero adjustment only merges metadata into the
                    // reserve row, and a replayed one writes nothing.
                    // An unpaid remainder changes what the person is told
                    // about their credits even when no row was written.
                    if charge.ledger_row_written || charge.unpaid_units > 0 {
                        completion_credit_org_id = Some(org_id);
                    }
                    if let Some(run_uuid) = run_id {
                        let reserve_key = format!("managed-ai-prompt:{prompt_uuid}");
                        let adjustment_key = settlement.adjustment_key;
                        let reserve =
                            crate::credits::load_credit_ledger_reference_by_idempotency_key(
                                transaction,
                                &org_id,
                                project_id,
                                &reserve_key,
                            )
                            .await;
                        let adjustment =
                            crate::credits::load_credit_ledger_reference_by_idempotency_key(
                                transaction,
                                &org_id,
                                project_id,
                                &adjustment_key,
                            )
                            .await;
                        let reserve = match reserve {
                            Ok(value) => value.map(|entry| json!(entry)).unwrap_or_else(|| {
                                json!({
                                    "ledgerId": JsonValue::Null,
                                    "idempotencyKey": reserve_key,
                                    "reason": "managed_ai_prompt",
                                    "delta": -(charge.reserve_units.abs()),
                                })
                            }),
                            Err((status, Json(api_error))) => {
                                warn!(
                                    project_id = %project_id,
                                    prompt_id = %prompt_uuid,
                                    status = status.as_u16(),
                                    error = %api_error.message,
                                    "failed to resolve managed AI reserve ledger reference"
                                );
                                json!({
                                    "ledgerId": JsonValue::Null,
                                    "idempotencyKey": reserve_key,
                                    "reason": "managed_ai_prompt",
                                    "delta": -(charge.reserve_units.abs()),
                                })
                            }
                        };
                        let adjustment = match adjustment {
                            Ok(value) => value.map(|entry| json!(entry)).unwrap_or_else(|| {
                                json!({
                                    "ledgerId": JsonValue::Null,
                                    "idempotencyKey": adjustment_key,
                                    "reason": "managed_ai_adjustment",
                                    "delta": charge.adjustment_units,
                                })
                            }),
                            Err((status, Json(api_error))) => {
                                warn!(
                                    project_id = %project_id,
                                    prompt_id = %prompt_uuid,
                                    status = status.as_u16(),
                                    error = %api_error.message,
                                    "failed to resolve managed AI adjustment ledger reference"
                                );
                                json!({
                                    "ledgerId": JsonValue::Null,
                                    "idempotencyKey": adjustment_key,
                                    "reason": "managed_ai_adjustment",
                                    "delta": charge.adjustment_units,
                                })
                            }
                        };
                        let managed_ai_credit = json!({
                            "promptId": prompt_uuid,
                            "reserve": reserve,
                            "adjustment": adjustment,
                            "charge": {
                                "reservedUnits": charge.reserve_units,
                                "chargedUnits": charge.charged_units,
                                "adjustmentUnits": charge.adjustment_units,
                                "unpaidUnits": charge.unpaid_units,
                                "inputUsdMicros": charge.input_cost_usd_micros,
                                "cachedInputUsdMicros": charge.cached_input_cost_usd_micros,
                                "outputUsdMicros": charge.output_cost_usd_micros,
                                "estimatedUsdMicros": charge.total_cost_usd_micros,
                            }
                        });
                        if let Err((status, Json(api_error))) =
                            crate::dispatch::persist_run_managed_ai_credit_metadata(
                                transaction,
                                &[run_uuid],
                                &managed_ai_credit,
                            )
                            .await
                        {
                            warn!(
                                project_id = %project_id,
                                prompt_id = %prompt_uuid,
                                status = status.as_u16(),
                                error = %api_error.message,
                                "failed to persist managed AI credit trace onto run"
                            );
                        }
                    }
                }
                // The charge was not applied, and a failed statement leaves
                // the transaction aborted: the caller rolls back and retries.
                Some(Err(error)) => return Err(error),
            }
            // The turn's web searches, each of which cost the person credits,
            // in a row of their own on the same message ("Web search").
            if let Some(web_search) = web_search {
                let charge = crate::credits::charge_managed_ai_web_searches(
                    transaction,
                    &state.config,
                    project_id,
                    &org_id,
                    leased_runtime_id,
                    &prompt_uuid,
                    job_id,
                    web_search,
                )
                .await?;
                if charge.ledger_row_written || charge.unpaid_units > 0 {
                    completion_credit_org_id = Some(org_id);
                }
                if charge.unpaid_units > 0 {
                    warn!(
                        project_id = %project_id,
                        prompt_id = %prompt_uuid,
                        job_id = %job_id,
                        searches = web_search.searches,
                        charged_units = charge.charged_units,
                        unpaid_units = charge.unpaid_units,
                        "the team's balance did not cover a turn's web searches"
                    );
                }
            }
        }
    }
    Ok(completion_credit_org_id)
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
struct TurnUsage {
    input_tokens: u64,
    cached_input_tokens: u64,
    output_tokens: u64,
}

/// What an Instafy AI job's web searches cost, from its completion's
/// `ai/web-search-usage` report (runtime-agent `managed_web_search`), which
/// the runtime sends whether the job succeeded or failed, its recovery
/// retries' searches included. Several reports add up. None when nothing was
/// searched.
fn extract_web_search_usage_from_artifacts(
    artifacts: &JsonValue,
) -> Option<crate::credits::ManagedAiWebSearchUsage> {
    let usage = artifacts
        .as_array()
        .into_iter()
        .flatten()
        .filter(|artifact| {
            artifact.get("kind").and_then(JsonValue::as_str)
                == Some(crate::credits::MANAGED_AI_WEB_SEARCH_USAGE_ARTIFACT)
        })
        .fold(
            crate::credits::ManagedAiWebSearchUsage::default(),
            |total, report| {
                let count =
                    |field: &str| report.get(field).and_then(JsonValue::as_u64).unwrap_or(0);
                crate::credits::ManagedAiWebSearchUsage {
                    searches: total.searches.saturating_add(count("searches")),
                    input_tokens: total.input_tokens.saturating_add(count("input_tokens")),
                    cached_input_tokens: total
                        .cached_input_tokens
                        .saturating_add(count("cached_input_tokens")),
                    output_tokens: total.output_tokens.saturating_add(count("output_tokens")),
                }
            },
        );
    (usage != crate::credits::ManagedAiWebSearchUsage::default()).then_some(usage)
}

/// Whether any Codex run log in the artifacts holds a `turn.completed`,
/// with or without usage.
fn artifacts_show_a_completed_codex_turn(artifacts: &JsonValue) -> bool {
    artifacts
        .as_array()
        .into_iter()
        .flatten()
        .filter(|artifact| {
            artifact.get("kind").and_then(JsonValue::as_str) == Some("codex/run-log")
        })
        .filter_map(|artifact| artifact.get("events").and_then(JsonValue::as_array))
        .flatten()
        .any(|event| event.get("type").and_then(JsonValue::as_str) == Some("turn.completed"))
}

/// The usage a turn is charged for: the last `turn.completed` of the first
/// Codex run log that has one. An artifact of another kind, or a run log
/// without events, is passed over rather than ending the search. When that
/// event has no `usage` (the runtime leaves it out for a turn with no count
/// of its own), there is none, and the reserve stands as the charge.
fn extract_turn_usage_from_artifacts(artifacts: &JsonValue) -> Option<TurnUsage> {
    let artifacts = artifacts.as_array()?;
    for artifact in artifacts {
        let Some(map) = artifact.as_object() else {
            continue;
        };
        if map.get("kind").and_then(JsonValue::as_str) != Some("codex/run-log") {
            continue;
        }

        let Some(events) = map.get("events").and_then(JsonValue::as_array) else {
            continue;
        };
        for event in events.iter().rev() {
            let Some(event_map) = event.as_object() else {
                continue;
            };
            if event_map.get("type").and_then(JsonValue::as_str) != Some("turn.completed") {
                continue;
            }
            let usage = event_map.get("usage").and_then(JsonValue::as_object)?;
            return Some(TurnUsage {
                input_tokens: usage
                    .get("input_tokens")
                    .and_then(JsonValue::as_u64)
                    .unwrap_or(0),
                cached_input_tokens: usage
                    .get("cached_input_tokens")
                    .and_then(JsonValue::as_u64)
                    .unwrap_or(0),
                output_tokens: usage
                    .get("output_tokens")
                    .and_then(JsonValue::as_u64)
                    .unwrap_or(0),
            });
        }
    }
    None
}

fn extract_prompt_context_from_artifacts(artifacts: &JsonValue) -> Option<JsonValue> {
    let artifacts = artifacts.as_array()?;
    for artifact in artifacts.iter().rev() {
        let Some(map) = artifact.as_object() else {
            continue;
        };
        if map.get("kind").and_then(JsonValue::as_str) != Some("codex/prompt-context") {
            continue;
        }
        let metadata = map.get("metadata")?;
        if metadata.is_object() {
            return Some(metadata.clone());
        }
    }
    None
}

fn extract_agent_prompt_identity_from_job_payload(
    payload: &JsonValue,
) -> (Option<String>, Option<String>, Option<String>) {
    let agent = payload
        .get("metadata")
        .and_then(JsonValue::as_object)
        .and_then(|metadata| metadata.get("agent"))
        .and_then(JsonValue::as_object);

    let handle = agent
        .and_then(|agent| agent.get("handle"))
        .and_then(JsonValue::as_str)
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let display_name = agent
        .and_then(|agent| agent.get("displayName"))
        .and_then(JsonValue::as_str)
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let description = agent
        .and_then(|agent| agent.get("description"))
        .and_then(JsonValue::as_str)
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());

    (handle, display_name, description)
}

/// Live status of a multi-agent plan group, readable by the agents themselves.
///
/// Accepts the scoped controller token of a still-leased job in this exact
/// group, the service role, or a project member's user token. This is what
/// lets a lead agent poll sibling progress mid-run instead of staying blind
/// until the all-terminal checkpoint.
pub(crate) async fn agent_plan_group_status(
    axum::extract::State(state): axum::extract::State<AppState>,
    headers: HeaderMap,
    AxumPath(group_id_raw): AxumPath<String>,
) -> Result<Json<JsonValue>, (StatusCode, Json<ApiError>)> {
    let context = authenticate_request(&state.config, &headers).await?;

    let group_id_raw = group_id_raw.trim().to_string();
    let group_uuid = Uuid::parse_str(group_id_raw.as_str())
        .map_err(|_| bad_request("groupId must be a valid UUID"))?;

    let mut connection = state
        .pool
        .get()
        .await
        .map_err(|error| internal_error(format!("failed to get connection: {error}")))?;

    let mut transaction = connection
        .transaction()
        .await
        .map_err(|error| internal_error(format!("failed to start transaction: {error}")))?;

    // A model-facing controller token is a capability of its still-leased
    // job, not a reusable project login. Resolve the complete active-job
    // binding before exposing sibling status.
    let active_job = authorize_active_job_if_scoped(
        &transaction,
        &state,
        &context,
        ActiveJobProjectAccess::Read,
    )
    .await?;
    if active_job
        .as_ref()
        .is_some_and(|job| job.ensure_plan_group(&group_uuid).is_err())
    {
        return Err(not_found("plan group not found"));
    }

    let (project_id, conversation_id) = if let Some(active_job) = active_job.as_ref() {
        (active_job.project_id, Some(active_job.conversation_id))
    } else {
        // Prefer the indexed column; payload fallbacks cover rows created
        // before first-class hierarchy columns were introduced.
        let mut anchor = transaction
            .query_opt(
                "select id, project_id, conversation_id
                 from agent_jobs
                 where plan_group_id = $1
                 order by created_at asc
                 limit 1",
                &[&group_uuid],
            )
            .await
            .map_err(|error| internal_error(format!("failed to load plan group: {error}")))?;
        if anchor.is_none() {
            anchor = transaction
                .query_opt(
                    "select id, project_id, conversation_id
                     from agent_jobs
                     where plan_group_id is null
                       and (
                         payload #>> '{metadata,multiAgentPlan,groupId}' = $1
                         or payload #>> '{metadata,multiAgentPlan,group_id}' = $1
                         or payload #>> '{metadata,multi_agent_plan,groupId}' = $1
                         or payload #>> '{metadata,multi_agent_plan,group_id}' = $1
                       )
                     order by created_at asc
                     limit 1",
                    &[&group_id_raw],
                )
                .await
                .map_err(|error| {
                    internal_error(format!("failed to load legacy plan group: {error}"))
                })?;
        }
        let Some(anchor) = anchor else {
            return Err(not_found("plan group not found"));
        };
        (
            anchor.get::<_, Uuid>("project_id"),
            anchor.get::<_, Option<Uuid>>("conversation_id"),
        )
    };

    let access_context = active_job
        .as_ref()
        .map(ActiveJobAuthorization::subject_context)
        .unwrap_or_else(|| context.clone());

    let access = async {
        let project = load_project_record(&transaction, &project_id).await?;
        ensure_project_access(&transaction, &project, &access_context, None).await?;
        if let Some(conversation_id) = conversation_id {
            let conversation = load_conversation_record(&transaction, &conversation_id).await?;
            if conversation.project_id != project_id {
                return Err(forbidden("plan group conversation project mismatch"));
            }
            if let Some(active_job) = active_job.as_ref() {
                active_job
                    .ensure_conversation_read(&transaction, &conversation)
                    .await?;
            } else {
                ensure_conversation_access(&transaction, &conversation, &access_context).await?;
            }
        }
        Ok::<(), (StatusCode, Json<ApiError>)>(())
    }
    .await;
    if access.is_err() {
        // Match the missing-group response so callers cannot probe private
        // conversation or project membership through this endpoint.
        return Err(not_found("plan group not found"));
    }

    let snapshot = crate::multi_agent_plan::load_plan_group_snapshot(
        &mut transaction,
        project_id,
        conversation_id,
        group_id_raw.as_str(),
    )
    .await?;

    transaction
        .commit()
        .await
        .map_err(|error| internal_error(format!("failed to finish access check: {error}")))?;

    Ok(Json(crate::multi_agent_plan::plan_group_snapshot_to_json(
        group_id_raw.as_str(),
        &snapshot,
    )))
}

fn extract_job_hierarchy_from_payload(
    payload: &JsonValue,
) -> (Option<Uuid>, Option<Uuid>, Option<String>) {
    let plan_meta = payload
        .get("metadata")
        .and_then(JsonValue::as_object)
        .and_then(|metadata| {
            metadata
                .get("multiAgentPlan")
                .or_else(|| metadata.get("multi_agent_plan"))
        })
        .and_then(JsonValue::as_object);
    let Some(plan_meta) = plan_meta else {
        return (None, None, None);
    };
    let parent_job_id = plan_meta
        .get("parentJobId")
        .or_else(|| plan_meta.get("parent_job_id"))
        .and_then(JsonValue::as_str)
        .and_then(|value| Uuid::parse_str(value.trim()).ok());
    let plan_group_id = plan_meta
        .get("groupId")
        .or_else(|| plan_meta.get("group_id"))
        .and_then(JsonValue::as_str)
        .and_then(|value| Uuid::parse_str(value.trim()).ok());
    let agent_role = plan_meta
        .get("role")
        .and_then(JsonValue::as_str)
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    (parent_job_id, plan_group_id, agent_role)
}

pub(crate) async fn enqueue_agent_job_record(
    transaction: &tokio_postgres::Transaction<'_>,
    project: &ProjectRecord,
    context: &RequestContext,
    request: &DispatchPromptNormalized,
    run_id: &Uuid,
    prompt_id: &Uuid,
    target_runtime_id: Option<Uuid>,
    require_target: bool,
    credential_id: Option<Uuid>,
    claude_code_login_ids: &[Uuid],
    provider_conversation_state: Option<&JsonValue>,
    research_parent_job_id: Option<Uuid>,
) -> Result<Option<Uuid>, (StatusCode, Json<ApiError>)> {
    // A job pins a user credential or none (the managed lane); the reserved
    // managed id is never a user credential.
    if credential_id
        .as_ref()
        .is_some_and(crate::credentials::is_managed_ai_credential_id)
    {
        return Err(not_found("credential not found"));
    }
    let mut payload_json = build_agent_job_payload(
        project,
        context,
        request,
        run_id,
        prompt_id,
        provider_conversation_state,
    )?;
    // A user-approved parallel pair needs separate workspaces even if a
    // runtime disconnects. The lease must never relax a pin to a preference.
    if require_target {
        let runtime = target_runtime_id
            .filter(|_| request.claude_code_lane.is_none())
            .ok_or_else(|| internal_error("parallel turn missing its runtime"))?;
        payload_json["required_runtime_id"] = json!(runtime);
    }
    let (parent_job_id, plan_group_id, agent_role) =
        extract_job_hierarchy_from_payload(&payload_json);
    let payload_param = PgJson(&payload_json);
    let status = "queued";
    let trigger = request.trigger.as_ref();
    // What runs the job's turn when it is not the runtime's embedded engine:
    // only a Claude Code agent's, from dispatch's own target
    // (crate::claude_code_lane), never from a request body.
    let engine = request
        .claude_code_lane
        .map(|_| crate::claude_code_lane::ENGINE);
    // The Claude Code logins such a turn may run on, in order, as dispatch
    // resolved them for its agent (docs/Local-Engine-Turns.md 11.19); none
    // for any other job.
    let claude_code_login_ids = engine.map(|_| claude_code_login_ids);

    let row = transaction
        .query_typed_opt(
            "insert into agent_jobs (
                 project_id,
                 run_id,
                 prompt_id,
                 session_id,
                 conversation_id,
                 credential_id,
                 intent,
                 status,
                 priority,
                 payload,
                 target_runtime_id,
                 parent_job_id,
                 plan_group_id,
                 agent_role,
                 trigger_received_at,
                 grant_ids,
                 engine,
                 claude_code_login_ids
             ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11,
                 (select parent.id from agent_jobs parent
                  where parent.id = $12 and parent.project_id = $1),
                 $13, $14, coalesce($15, now()), nullif($16::uuid[], '{}'), $17, $18)
             returning id",
            typed![
                &project.id,
                run_id,
                prompt_id,
                &request.session_id,
                &request.conversation_id,
                &credential_id,
                &request.intent,
                &status,
                &request.priority,
                &payload_param,
                &target_runtime_id,
                &parent_job_id,
                &plan_group_id,
                &agent_role,
                &trigger.and_then(|trigger| trigger.received_at),
                &request.grant_ids,
                &engine,
                &claude_code_login_ids,
            ],
        )
        .await
        .map_err(|error| internal_error(format!("failed to enqueue agent job: {error}")))?;

    let job_id = row.map(|record| record.get::<_, Uuid>("id"));
    if let Some(job_id) = job_id {
        crate::research_budget::bind_job(transaction, project.id, job_id, research_parent_job_id)
            .await?;
    }
    Ok(job_id)
}

pub(crate) async fn lease_next_agent_job(
    transaction: &tokio_postgres::Transaction<'_>,
    project_id: &Uuid,
    runtime_id: Option<&Uuid>,
    lease_seconds: i32,
    allow_untargeted_jobs: bool,
    require_read_only: bool,
    require_exact_owned_write_scope: bool,
    exclude_runtime_spread: bool,
    batch_conversation_id: Option<&Uuid>,
    batch_multi_agent_group_id: Option<&str>,
    exclude_platform_ai_jobs: bool,
) -> Result<Option<AgentJob>, (StatusCode, Json<ApiError>)> {
    // Admission must be serialized across runtime polls and controller processes.
    // Root/lead jobs are exempt so a full worker pool cannot block coordination.
    let worker_capacity_available =
        crate::multi_agent_settings::worker_slot_available(transaction, project_id, None).await?;
    // Plan agents whose AI upstream is rate limited, or has as many running or starting as it
    // can take, wait queued (`upstream_pacing`).
    let closed_upstreams = if worker_capacity_available {
        crate::upstream_pacing::closed_upstreams(transaction, project_id).await?
    } else {
        Vec::new()
    };
    let runtime_uuid: Option<Uuid> = runtime_id.cloned();
    let batch_conversation_uuid: Option<Uuid> = batch_conversation_id.cloned();
    let batch_multi_agent_group: Option<String> = batch_multi_agent_group_id.map(str::to_string);
    // Personal Browser jobs may carry inherited spread metadata, but their
    // explicit desktop runtime remains an exact device boundary. Conversely,
    // a browser-only runtime must leave ordinary queued jobs for general workers.
    //
    // `exclude_platform_ai_jobs` ($10) skips the platform lane: an AI job whose
    // target has no credential. BYO jobs and terminal commands stay leasable.
    let row = transaction
        .query_typed_opt(
            concat!("with eligible_jobs as (
                select aj.id,
                       aj.target_runtime_id,
                       aj.conversation_id,
                       aj.priority,
                       aj.created_at,
                       aj.engine,
                       aj.payload #>> '{user_id}' as job_user_id,
                       case when $10 and aj.target_runtime_id is null
                                  and aj.agent_role = 'worker' and aj.credential_id is not null
                                  and aj.engine is null and aj.grant_ids is null
                                  and aj.payload #>> '{metadata,multiAgentPlan,role}' = 'worker'
                            then aj.payload #> '{metadata,multiAgentPlan,privatePeers}'
                       end as private_peers,
                       ", job_allows_spread!(), " as allows_spread,
                       lower(replace(btrim(coalesce(
                           aj.payload #>> '{metadata,browserTransport}',
                           aj.payload #>> '{metadata,browser_transport}',
                           ''
                       )), '_', '-')) as browser_transport,
                       lower(replace(coalesce(
                           aj.payload #>> '{metadata,writeScope,mode}',
                           aj.payload #>> '{metadata,write_scope,mode}',
                           aj.payload #>> '{metadata,agent,writeScope,mode}',
                           aj.payload #>> '{metadata,agent,write_scope,mode}',
                           ''
                       ), '-', '_')) as write_scope_mode,
                       coalesce(
                           aj.payload #> '{metadata,writeScope,ownedPaths}',
                           aj.payload #> '{metadata,write_scope,ownedPaths}',
                           aj.payload #> '{metadata,write_scope,owned_paths}',
                           aj.payload #> '{metadata,agent,writeScope,ownedPaths}',
                           aj.payload #> '{metadata,agent,write_scope,ownedPaths}',
                           aj.payload #> '{metadata,agent,write_scope,owned_paths}',
                           'null'::jsonb
                       ) as owned_paths_json,
                       nullif(aj.payload #>> '{metadata,multiAgentPlan,groupId}', '') as multi_agent_group_id,
                       nullif(aj.payload #>> '{metadata,multiAgentPlan,parentRuntimeId}', '') as multi_agent_parent_runtime_id,
                       job_login.lane_login_id
                from agent_jobs aj
                -- The Claude Code login a local-engine turn takes, as
                -- job_login.lane_login_id (`claude_code_lane::lane_job_login`).
                ", crate::claude_code_lane::lane_job_login!(), "
                where aj.project_id = $1
                  and status = 'queued'
                  and ", placement_allows_lease!("$2"), "
                  -- A turn that waits for earlier ones goes once they have
                  -- all ended: those of the agents its message names before
                  -- it, and its own agent's when the message found it busy
                  -- (`message_turns`, docs/Local-Engine-Turns.md 11.22).
                  and not ", crate::message_turns::waits_for_an_earlier_turn!("aj"), "
                  -- A job whose person's own AI connection is gone never
                  -- runs, on Instafy AI or anywhere; the idle sweep fails it
                  -- (`sign_in_room::job_connection_is_gone!`).
                  and not ", crate::sign_in_room::job_connection_is_gone!("aj"), "
                  -- A job holding device grants is leased once, only within
                  -- its minute to start, and only by a runtime that says it
                  -- runs such a job as a granted turn (`device_grants.rs`).
                  -- A local-engine turn is leased once too, whenever its
                  -- person's computer takes it (`claude_code_lane.rs`).
                  and not ", crate::device_grants::run_once_job_cannot_start!("$14"), "
                  and (
                        aj.grant_ids is null
                        or exists (
                            select 1 from runtimes granted_runtime
                             where granted_runtime.id = $2
                               and granted_runtime.capabilities -> 'grantedTurns' = 'true'::jsonb
                        )
                  )
                  -- A local-engine turn runs only on a runtime of its person's
                  -- own in its space: a private runtime the controller
                  -- attested as theirs, with the `claudeCode` capability of
                  -- version 2 registration attested as ready on the turn's
                  -- Claude Code login. It waits, queued, until one is, and
                  -- while this runtime runs as many as it attests it runs at
                  -- once, on any of its logins
                  -- (`claude_code_lane::lane_turn_runs_on`,
                  -- docs/Local-Engine-Turns.md 11.7, 11.19, 11.23). A hosted
                  -- runtime has no owner filter below, so this is what keeps
                  -- it out.
                  and (
                        aj.engine is null
                        or exists (
                            select 1 from runtimes lane_runtime
                             where lane_runtime.id = $2
                               and lane_runtime.project_id = $1
                               and ", crate::claude_code_lane::lane_turn_runs_on!("lane_runtime"), "
                        )
                  )
                  -- A runtime running Claude Code turns takes no other work
                  -- meanwhile (`claude_code_lane::holds_a_lane_turn`, D54).
                  and (aj.engine is not null or not ", crate::claude_code_lane::holds_a_lane_turn!("$2"), ")
                  -- A computer just back waits to take the work that waited
                  -- for it (`runtime::waited_for_a_computer_just_back`).
                  and not exists (
                        select 1 from runtimes back_runtime
                         where back_runtime.id = $2
                           and ", runtime::waited_for_a_computer_just_back!("aj", "back_runtime"), "
                  )
                  and ($11::bool or coalesce(aj.agent_role, aj.payload #>> '{metadata,multiAgentPlan,role}', '') <> 'worker')
                  -- A plan agent waits while its AI upstream is paced
                  -- (`upstream_pacing`).
                  and not (
                        coalesce(aj.agent_role, aj.payload #>> '{metadata,multiAgentPlan,role}', '') = 'worker'
                        and coalesce('credential:' || aj.credential_id::text, 'platform') = any($12::text[])
                  )
                  -- No plan agent starts once its team has less than a short turn
                  -- left; the idle sweep settles it as not started
                  -- (`multi_agent_plan::team_clock`).
                  and not coalesce(
                        coalesce(aj.agent_role, aj.payload #>> '{metadata,multiAgentPlan,role}', '') = 'worker'
                        and jsonb_typeof(aj.payload #> '{metadata,multiAgentPlan,teamClock,deadlineEpoch}') = 'number'
                        and (aj.payload #>> '{metadata,multiAgentPlan,teamClock,deadlineEpoch}')::numeric
                            < extract(epoch from statement_timestamp()) + $13::int,
                        false
                  )
                  and not ($10::bool and ", platform_ai_job!("aj"), ")
                  and not ", policy_blocks_job!("aj"), "
                  -- Both provider retry holds have to end before leasing.
                  and not coalesce(", turn_retry_deadline_ms!(), "
                        > extract(epoch from statement_timestamp()) * 1000, false)
                  and not coalesce(", worker_retry_deadline!(), "
                        > statement_timestamp(), false)
             ),
             -- Share just the routing and ordering fields. In particular,
             -- teams queued for another runtime must not trigger history
             -- searches when none of their jobs can run here.
             routable_jobs as materialized (
                select id, lane_login_id, target_runtime_id, priority, created_at,
                       case when multi_agent_group_id is not null and allows_spread then multi_agent_group_id end as spread_group_id
                from eligible_jobs
                where true
                  and (
                        target_runtime_id = $2
                        -- A waiting local-engine turn has no pin, and the
                        -- clause above already holds it to its person's own
                        -- runtime, whatever this runtime takes otherwise.
                        or (engine is not null and target_runtime_id is null)
                        or (
                            browser_transport not in ('desktop-personal', 'shared')
                            and (target_runtime_id is null or allows_spread)
                            and ($4 or allows_spread)
                            and (
                                not allows_spread
                                or multi_agent_group_id is null
                                or multi_agent_parent_runtime_id = $2::text
                                -- A self-hosted peer has no allocator lease.
                                -- Only this group's selected registration can
                                -- help. The parent stays eligible throughout.
                                or (private_peers is not null and exists (
                                    select 1 from runtimes peer
                                    where peer.id = $2 and peer.project_id = $1
                                      and peer.provider = 'self-hosted'
                                      and peer.status in ('ready','running')
                                      and peer.active_lease_id is null
                                      and peer.capabilities #>> '{_instafySelfHostedAccess,mode}' = 'private'
                                      and peer.capabilities #>> '{_instafySelfHostedAccess,ownerUserId}' = job_user_id
                                      and private_peers ? ", crate::multi_agent_plan::private_peer_key!("multi_agent_group_id"), "
                                ))
                                or exists (
                                    select 1
                                    from runtimes r
                                    left join runtime_leases rl on rl.id = r.active_lease_id
                                    where r.id = $2
                                      and r.project_id = $1
                                      and r.status not in ('stopped', 'offline', 'removed')
                                      and rl.released_at is null
                                      and rl.metadata #>> '{groupId}' = multi_agent_group_id
                                )
                            )
                        )
                      )
                  and (
                        browser_transport = 'desktop-personal'
                        or not exists (
                            select 1
                            from runtimes browser_runtime
                            where browser_runtime.id = $2
                              and browser_runtime.project_id = $1
                              and (
                                  browser_runtime.capabilities ? 'personalBrowser'
                                  or browser_runtime.capabilities ? 'personal_browser'
                              )
                        )
                      )
                  and not exists (
                        select 1
                        from runtimes private_runtime
                        where private_runtime.id = $2
                          and private_runtime.project_id = $1
                          and (
                              lower(replace(replace(btrim(private_runtime.provider), '-', '_'), ' ', '_')) = 'self_hosted'
                              or private_runtime.capabilities ? '_instafySelfHostedAccess'
                              or private_runtime.capabilities ? '_instafy_self_hosted_access'
                              or private_runtime.capabilities ? 'personalBrowser'
                              or private_runtime.capabilities ? 'personal_browser'
                          )
                          and coalesce(
                              private_runtime.capabilities #>> '{_instafySelfHostedAccess,ownerUserId}',
                              private_runtime.capabilities #>> '{_instafy_self_hosted_access,owner_user_id}',
                              private_runtime.capabilities #>> '{personalBrowser,ownerUserId}',
                              private_runtime.capabilities #>> '{personal_browser,owner_user_id}'
                          ) is distinct from job_user_id
                      )
                  and (
                        not $5
                        or write_scope_mode = 'read_only'
                      )
                  and (
                        not $6
                        or (
                            write_scope_mode in ('owned', 'write', 'write_scoped')
                            and jsonb_typeof(owned_paths_json) = 'array'
                            and jsonb_array_length(owned_paths_json) > 0
                            and not exists (
                                select 1
                                from jsonb_array_elements_text(owned_paths_json) as owned_path(value)
                                where btrim(value) = ''
                                  or value like '%*%'
                                  or value like '%?%'
                                  or value like '%[%'
                                  or value like '%]%'
                                  or value like '%/'
                                  or right(value, 1) = E'\\\\'
                            )
                        )
                      )
                  and (not $7 or not allows_spread)
                  and (
                        $8::uuid is null
                        or conversation_id = $8::uuid
                      )
                  and (
                        $9::text is null
                        or multi_agent_group_id = $9::text
                      )
                  and not (
                        $2 is not null
                        and allows_spread
                        and exists (
                            select 1
                            from agent_jobs busy
                            where busy.project_id = $1
                              and busy.status = 'leased'
                              and busy.leased_by_runtime_id = $2
                              and busy.lease_expires_at > statement_timestamp()
                        )
                      )
             ),
             candidate as (
                select id, lane_login_id
                from routable_jobs
                where not (
                        $2 is not null
                        and spread_group_id is not null
                        -- Compute the yield decision once per team in this
                        -- statement. A burst can queue many siblings but
                        -- none of them changes the history of this snapshot.
                        and spread_group_id in (
                            with spread_peers as materialized (
                                select peer.id, lease.metadata #>> '{groupId}' as team_id
                                from runtimes peer
                                join runtime_leases lease on lease.id = peer.active_lease_id
                                where peer.id <> $2
                                  and peer.project_id = $1
                                  and peer.status in ('ready', 'running')
                                  and peer.last_seen_at >= statement_timestamp() - interval '90 seconds'
                                  and lease.released_at is null
                            )
                            select team.team_id
                            from (
                                select distinct team_id
                                from spread_peers
                                where team_id <> ''
                                  and team_id in (select spread_group_id from routable_jobs)
                            ) team
                            -- Leave peer history alone on our first turn.
                            where case when exists (
                                select 1
                                from agent_jobs handled_by_this_runtime
                                where handled_by_this_runtime.project_id = $1
                                  and handled_by_this_runtime.leased_by_runtime_id = $2
                                  and handled_by_this_runtime.status <> 'queued'
                                  and handled_by_this_runtime.payload #>> '{metadata,multiAgentPlan,groupId}'
                                      = team.team_id
                            ) then exists (
                                select 1
                                from spread_peers peer
                                where peer.team_id = team.team_id
                                  and not exists (
                                      select 1
                                      from agent_jobs handled_by_group_runtime
                                      where handled_by_group_runtime.project_id = $1
                                        and handled_by_group_runtime.leased_by_runtime_id = peer.id
                                        and handled_by_group_runtime.status <> 'queued'
                                        and handled_by_group_runtime.payload #>> '{metadata,multiAgentPlan,groupId}'
                                            = team.team_id
                                  )
                            ) else false end
                        )
                      )
                order by
                  case when target_runtime_id = $2 then 0 else 1 end,
                  priority asc,
                  created_at asc
                limit 1
                for update skip locked
             )
             update agent_jobs aj
             set status = 'leased',
                 leased_at = statement_timestamp(),
                 lease_expires_at = statement_timestamp() + interval '1 second' * greatest($3::int, 30),
                 lease_attempts = lease_attempts + 1,
                 leased_by_runtime_id = $2,
                 active_input_ready_runtime_id = null,
                 active_input_ready_expires_at = null,
                 active_input_ready_turn_id = null,
                 heartbeat_at = statement_timestamp(),
                 payload = aj.payload - 'requeuedAt' - 'requeuedReason',
                 -- The login a local-engine turn runs on; none for any other
                 -- job.
                 claude_code_login_id = candidate.lane_login_id
             from candidate
             where aj.id = candidate.id
               -- The candidate came from this statement's snapshot, and its
               -- lock clause takes no row lock (it reads a WITH query). A
               -- Stop or another lease that changed the job since then has
               -- committed by the time this update gets the row, and the
               -- update reads the row again: only a job still queued is
               -- leased, never one a Stop cancelled meanwhile, nor one whose
               -- AI connection was removed meanwhile.
               and aj.status = 'queued'
               and ", placement_allows_lease!("$2"), "
               and not ", crate::sign_in_room::job_connection_is_gone!("aj"), "
             returning aj.*, exists (
                 select from home_chats h where h.conversation_id = aj.conversation_id
                   and h.user_id::text = aj.payload->>'user_id'
             ) as selected_home"),
            typed![
                project_id,
                &runtime_uuid,
                &lease_seconds,
                &allow_untargeted_jobs,
                &require_read_only,
                &require_exact_owned_write_scope,
                &exclude_runtime_spread,
                &batch_conversation_uuid,
                &batch_multi_agent_group,
                &exclude_platform_ai_jobs,
                &worker_capacity_available,
                &closed_upstreams,
                &(crate::multi_agent_plan::team_clock::MIN_TEAM_TURN.as_secs() as i32),
                &crate::device_grants::GRANTED_TURN_START_WITHIN_SECONDS,
            ],
        )
        .await
        .map_err(|error| internal_error(format!("failed to lease job: {error:?}")))?;

    let Some(row) = row else {
        return Ok(None);
    };

    let conversation_id: Option<Uuid> = row.get("conversation_id");
    let run_id: Option<Uuid> = row.get("run_id");
    // A job without a credential runs on Instafy AI, so one whose credential
    // cannot be read fails the lease, which leaves the job queued, rather than
    // reading as none.
    let credential_id: Option<Uuid> = row.try_get("credential_id").map_err(|error| {
        internal_error(format!(
            "failed to read the leased job's credential: {error}"
        ))
    })?;
    // A local-engine turn (crate::claude_code_lane): its person's own Claude
    // Code runs their recorded message alone, so its lease adds nothing to
    // the payload dispatch built, but the session to resume when the turn
    // waited for others (next).
    let engine: Option<String> = row.get("engine");
    if credential_id.is_none()
        && engine.is_none()
        && crate::dispatch::dispatch_requires_ai_access(
            row.get::<_, Option<&str>>("intent").unwrap_or_default(),
        )
    {
        crate::project_ai_policy::require_managed_ai(transaction, project_id).await?;
    }
    let mut payload: JsonValue = row.get("payload");
    // A turn that waited for others, on any engine, resumes the session or
    // thread those left, which dispatch read before they ended. The stored
    // payload, and the payload of a turn that waited for none, stay as
    // dispatch built them.
    crate::message_turns::resume_after_waiting(transaction, project_id, &row, &mut payload).await?;
    // Compute hints for this lease only. None can grant access.
    if let Some(fields) = payload.as_object_mut() {
        fields.remove("homeChat");
        fields.remove("spaceAccessRequests");
        fields.remove("spaceConnectionsEmpty");
        let home = row.get::<_, bool>("selected_home");
        let may_ask = fields.get("metadata").is_some_and(|metadata| {
            metadata[crate::dispatch::CONVERSATION_VISIBILITY_KEY] == "private"
                && metadata["_controllerGoal"]["userTurn"] == true
                && metadata.get("spaceAccessReply").is_none()
        });
        if let Some(runtime) = runtime_id.filter(|_| home || may_ask) {
            if let Some(empty) = crate::space_connections::interactive_owner_connections_empty(
                transaction,
                row.get("id"),
                *project_id,
                *runtime,
            )
            .await?
            {
                if home {
                    fields.insert("homeChat".into(), JsonValue::Bool(true));
                }
                if may_ask {
                    fields.insert("spaceAccessRequests".into(), JsonValue::Bool(true));
                    if empty {
                        fields.insert("spaceConnectionsEmpty".into(), JsonValue::Bool(true));
                    }
                }
            }
        }
    }
    // A granted turn's grants, and when its person asked (job_trigger.rs).
    let grant_ids: Vec<Uuid> = row
        .try_get::<_, Option<Vec<Uuid>>>("grant_ids")
        .unwrap_or(None)
        .unwrap_or_default();
    let grants = if grant_ids.is_empty() {
        Vec::new()
    } else {
        crate::device_grants::leased_grants(
            transaction,
            &grant_ids,
            row.try_get("trigger_received_at").unwrap_or(None),
        )
        .await?
    };
    // Whose words a granted turn's history keeps: its person's, the job's
    // subject, whose own grants dispatch gave it. One without a person keeps
    // nobody's.
    let granted_person = (!grant_ids.is_empty()).then(|| {
        payload
            .get("user_id")
            .and_then(JsonValue::as_str)
            .and_then(|value| Uuid::from_str(value.trim()).ok())
            .unwrap_or_else(Uuid::nil)
    });
    // A team's job: the time its team has left, by the controller's clock.
    if let Some(leased_at) = row.get::<_, Option<chrono::DateTime<chrono::Utc>>>("leased_at") {
        crate::multi_agent_plan::team_clock::stamp_left_at_lease(&mut payload, leased_at);
    }

    if let Some(run_uuid) = run_id {
        transaction
            .execute(
                "update runs
                 set status = 'in_progress',
                     progress = greatest(progress, 1),
                     progress_stage = 'agent:leased',
                     updated_at = now()
                 where id = $1
                   and status = 'queued'",
                &[&run_uuid],
            )
            .await
            .map_err(|error| {
                internal_error(format!("failed to update run status on lease: {error}"))
            })?;
        // Home's feed: the run is now in flight. That of an agent nobody
        // asked is there from its first words on (`agent_message`).
        if !before_speaking::nobody_asked(&payload) {
            crate::activity::record_run_started(
                transaction,
                project_id,
                &run_uuid,
                conversation_id,
                row.try_get("prompt_id").unwrap_or(None),
                &payload,
            )
            .await;
        }
    }

    // No conversation history, hand-back keys or skill openers for a
    // local-engine turn: Claude Code's own session is its only continuity.
    // Independent readers start with the question alone, even if a faster
    // reader has already reported. Only compare_reports combines their text.
    if let Some(conversation_uuid) = conversation_id
        .filter(|_| engine.is_none() && !crate::message_turns::evidence_check(&payload))
    {
        let agent_scope_id = payload
            .get("metadata")
            .and_then(JsonValue::as_object)
            .and_then(|metadata| metadata.get("agent"))
            .and_then(JsonValue::as_object)
            .and_then(|agent| agent.get("id"))
            .and_then(JsonValue::as_str)
            .and_then(|value| Uuid::parse_str(value.trim()).ok());
        let agent_scope_handle = payload
            .get("metadata")
            .and_then(JsonValue::as_object)
            .and_then(|metadata| metadata.get("agent"))
            .and_then(JsonValue::as_object)
            .and_then(|agent| agent.get("handle"))
            .and_then(JsonValue::as_str)
            .map(|value| value.trim().trim_start_matches('@').to_ascii_lowercase())
            .filter(|value| !value.is_empty());
        let history = load_conversation_history_for_agent(
            transaction,
            &conversation_uuid,
            agent_scope_id.as_ref(),
            agent_scope_handle.as_deref(),
            granted_person.as_ref(),
            AGENT_CONVERSATION_HISTORY_LIMIT,
        )
        .await?;
        if let JsonValue::Object(ref mut map) = payload {
            map.insert(
                "conversation_history".to_string(),
                JsonValue::Array(history),
            );
        } else {
            let mut map = JsonMap::new();
            map.insert(
                "conversation_history".to_string(),
                JsonValue::Array(history),
            );
            payload = JsonValue::Object(map);
        }

        // What the conversation's browser turns found since the building
        // thread's last turn: a building turn on a restored thread reads them
        // as quoted page data (runtime-agent `browser_hand_back.rs`). Every
        // lease sets the hand-back's keys, so no copy a client sent can
        // survive (`browser_hand_back::stamp_lease`).
        let job_id: Uuid = row.get("id");
        // A terminal command runs no model, and a granted turn reads no
        // thread of the chat's.
        let runs_a_model_turn = row
            .get::<_, Option<String>>("intent")
            .is_none_or(|intent| !intent.trim().eq_ignore_ascii_case("terminal_command"));
        let turns_since = if grant_ids.is_empty() && runs_a_model_turn {
            crate::browser_hand_back::browser_turns_since(
                transaction,
                &conversation_uuid,
                &job_id,
                &payload,
                credential_id.as_ref(),
                agent_scope_id.as_ref(),
                agent_scope_handle.as_deref(),
            )
            .await?
        } else {
            crate::browser_hand_back::BrowserTurnsSince::default()
        };
        if let JsonValue::Object(ref mut map) = payload {
            crate::browser_hand_back::stamp_lease(map, turns_since);
        }

        // Anyone's `/skills` message opens a setup, so a granted turn reads
        // none.
        let skill_setup_openers = if granted_person.is_some() {
            Vec::new()
        } else {
            load_skill_setup_openers_for_agent(
                transaction,
                &conversation_uuid,
                AGENT_SKILL_SETUP_OPENER_LIMIT,
            )
            .await?
        };
        if !skill_setup_openers.is_empty() {
            if let JsonValue::Object(ref mut map) = payload {
                map.insert(
                    "skill_setup_openers".to_string(),
                    JsonValue::Array(skill_setup_openers),
                );
            }
        }
    }

    // NOTE: Response-shape guidance is enforced by the runtime agent prompt scaffold.

    let created_at = row.get("created_at");
    let leased_at = row.get("leased_at");
    let lease_attempts = row.get("lease_attempts");
    let leased_by_runtime_id = row.get("leased_by_runtime_id");
    let lease_metrics = build_agent_lease_metrics(
        &payload,
        created_at,
        leased_at,
        None,
        lease_attempts,
        leased_by_runtime_id,
        None,
    );

    let job = AgentJob {
        id: row.get("id"),
        project_id: row.get("project_id"),
        run_id,
        prompt_id: row.get("prompt_id"),
        session_id: row.get("session_id"),
        conversation_id,
        credential_id,
        intent: row.get("intent"),
        status: row.get("status"),
        outcome: row.get("outcome"),
        payload,
        priority: row.get("priority"),
        lease_attempts,
        leased_at,
        lease_expires_at: row.get("lease_expires_at"),
        leased_by_runtime_id,
        target_runtime_id: row.get("target_runtime_id"),
        heartbeat_at: row.get("heartbeat_at"),
        created_at,
        updated_at: row.get("updated_at"),
        lease_metrics,
        persistent: row
            .get::<_, Option<i32>>("persistent_model_requests")
            .is_some(),
        proxy: None,
        controller_token: None,
        controller_token_expires_at: None,
        controller_token_scopes: None,
        workspace_token: None,
        workspace_token_expires_at: None,
        workspace_token_scopes: None,
        grants,
        grant_token: None,
        engine,
        claude_code_login_id: row.get("claude_code_login_id"),
    };

    Ok(Some(job))
}

/// The conversation's latest `limit` messages as an agent's job reads them. A
/// granted turn's, for its person (`granted_person`), keeps only what they
/// typed or their devices relayed, as the controller stamped those messages
/// (`device_grants::GRANTED_HISTORY_KINDS`), and the replies and notices of
/// that person's granted turns: nobody else's words reach a turn that acts
/// with their device, nor a resend, an automation's or an agent's message
/// recorded in their name.
pub(crate) async fn load_conversation_history_for_agent(
    transaction: &tokio_postgres::Transaction<'_>,
    conversation_id: &Uuid,
    agent_id: Option<&Uuid>,
    agent_handle: Option<&str>,
    granted_person: Option<&Uuid>,
    limit: i64,
) -> Result<Vec<JsonValue>, (StatusCode, Json<ApiError>)> {
    let clamped_limit = limit.clamp(1, 200);
    // A turn stores every reasoning step, tool call and usage report as an
    // assistant row of its own, and one build turn can write a hundred of
    // them. Taking the newest rows first and dropping progress afterwards let
    // a single turn push the earlier requests and replies out of the window:
    // a follow-up ("dig deeper for every city") reached the agent without the
    // itinerary it referred to. The same progress rows that
    // `should_include_message_in_agent_history` drops are therefore left out
    // before the limit; that filter still runs on what remains. A browser
    // turn's findings note wears a progress row's stamp and is none: a later
    // building turn reads that browser turn by it alone, and with the note
    // left out read three question turns as `{"findings":[]}` and read their
    // sites again itself (a local test, Nov 7).
    // A granted turn's rows: its person's own words, and their granted turns'
    // replies and notices.
    let mut params: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> =
        vec![conversation_id, &clamped_limit];
    let granted_clause = match granted_person {
        Some(person) => {
            params.extend([
                person as &(dyn tokio_postgres::types::ToSql + Sync),
                &crate::job_trigger::MESSAGE_TRIGGER_KEY,
                &crate::device_grants::GRANTED_HISTORY_KINDS,
            ]);
            "and case when lower(role) = 'user' then
                   created_by = $3 and metadata ->> $4 = any($5)
                 else exists (
                   select 1 from agent_jobs granted_job
                    where granted_job.run_id = conversation_messages.run_id
                      and granted_job.conversation_id = $1
                      and granted_job.grant_ids is not null
                      and granted_job.payload ->> 'user_id' = $3::uuid::text)
                 end"
        }
        None => "",
    };
    let rows = transaction
        .query(
            &format!(
                "select id, role, content, metadata, created_at, run_id,
                    -- A browser turn's request and replies: its run is a
                    -- Shared or Personal Browser job's, or, for a request
                    -- without a run, its own prompt metadata says so.
                    (run_id is not null and exists (
                        select 1 from agent_jobs browser_job
                         where browser_job.run_id = conversation_messages.run_id
                           and browser_job.conversation_id = $1
                           and lower(replace(coalesce(
                                   browser_job.payload #>> '{{metadata,browserTransport}}',
                                   browser_job.payload #>> '{{metadata,browser_transport}}', ''),
                                 '_', '-')) in ('shared', 'desktop-personal')))
                    or (lower(role) = 'user'
                        and lower(replace(coalesce(
                                metadata #>> '{{prompt_metadata,browserTransport}}',
                                metadata ->> 'browserTransport', ''),
                              '_', '-')) in ('shared', 'desktop-personal'))
                      as browser_lane
             from conversation_messages
             where conversation_id = $1
               and not (
                 lower(role) = 'assistant'
                 and lower(btrim(coalesce(metadata->>'messageType', metadata->>'message_type', '')))
                     <> 'secret_request'
                 and (
                   lower(btrim(coalesce(metadata->>'messageType', metadata->>'message_type', '')))
                     in ('reasoning', 'token_usage')
                   or (
                     lower(btrim(coalesce(metadata->>'source', ''))) = 'agent'
                     and lower(btrim(coalesce(metadata->>'kind', ''))) = 'update'
                     and lower(btrim(coalesce(metadata->>'outcome', ''))) = 'in_progress'
                     and coalesce(metadata #> '{{details,browserFindings}}',
                                  metadata #> '{{details,details,browserFindings}}') is null
                   )
                   or coalesce(metadata #>> '{{details,kind}}', '') = 'nothing_to_report'
                 )
               )
               {granted_clause}
             order by created_at desc
             limit $2"
            ),
            &params,
        )
        .await
        .map_err(|error| internal_error(format!("failed to load conversation history: {error}")))?;

    let mut entries: Vec<JsonValue> = rows
        .into_iter()
        .filter_map(|row| {
            let message_id: Uuid = row.get("id");
            let role: String = row.get("role");
            let mut content: String = row.get("content");
            let mut metadata: JsonValue = row.get("metadata");
            let created_at: DateTime<Utc> = row.get("created_at");
            let run_id: Option<Uuid> = row.get("run_id");
            let browser_lane: bool = row.get("browser_lane");

            let message_type = metadata
                .as_object()
                .and_then(|map| map.get("messageType").or_else(|| map.get("message_type")))
                .and_then(JsonValue::as_str)
                .map(|value| value.trim().to_ascii_lowercase());
            if !should_include_message_in_agent_history(&role, &metadata, message_type.as_deref()) {
                return None;
            }
            if role.eq_ignore_ascii_case("assistant")
                && !assistant_message_belongs_to_agent_scope(&metadata, agent_id, agent_handle)
            {
                return None;
            }
            // Only the agent's copy changes; the stored row keeps the raw error.
            relabel_failed_run_for_agent_history(
                &role,
                message_type.as_deref(),
                &mut content,
                &mut metadata,
            );

            let mut map = JsonMap::new();
            if role.eq_ignore_ascii_case("user") {
                for attachment_context in [
                    format_image_attachment_context_for_agent(&metadata),
                    crate::chat_attachments::format_history_context(&metadata),
                ]
                .into_iter()
                .flatten()
                {
                    if !content.trim().is_empty() {
                        content.push_str("\n\n");
                    }
                    content.push_str(&attachment_context);
                }
            }
            // The message id lets the runtime resolve structured message
            // references (e.g. the undo affordance's `undoTargetMessageId`
            // metadata) against this history instead of text heuristics.
            map.insert("id".to_string(), JsonValue::String(message_id.to_string()));
            map.insert("role".to_string(), JsonValue::String(role));
            map.insert("content".to_string(), JsonValue::String(content));
            map.insert(
                "createdAt".to_string(),
                JsonValue::String(created_at.to_rfc3339()),
            );
            // Which turn the row belongs to, and whether that turn ran in a
            // browser: a building turn's replay quotes a browser turn only as
            // page data, and a browser thread's replay reads only those turns
            // (runtime-agent `conversation_context.rs`).
            if let Some(run_id) = run_id {
                map.insert("runId".to_string(), JsonValue::String(run_id.to_string()));
            }
            if browser_lane {
                map.insert("lane".to_string(), JsonValue::String("browser".to_string()));
            }
            if !metadata.is_null() {
                map.insert("metadata".to_string(), metadata);
            }
            Some(JsonValue::Object(map))
        })
        .collect();

    entries.reverse();
    Ok(entries)
}

/// The conversation's latest dispatched `/skills start` and `/skills import`
/// messages, newest first, each with the provider of the first reply its run
/// completed with.
///
/// The history above is the newest rows of the conversation, and every tool
/// call, reasoning step and usage report of a turn is a row of its own. The
/// message that opened a skill setup therefore leaves that window within a
/// turn or two, while the setup it opened still has questions to ask. The
/// runtime reads these to keep the setup going. It parses the text itself and
/// uses the reply provider to skip an opener its skills lane answered without
/// the model, so this query only narrows the rows down. The `like` repeats
/// part of the pattern so a long conversation can be narrowed through the
/// trigram content index before the regex runs.
pub(crate) async fn load_skill_setup_openers_for_agent(
    transaction: &tokio_postgres::Transaction<'_>,
    conversation_id: &Uuid,
    limit: i64,
) -> Result<Vec<JsonValue>, (StatusCode, Json<ApiError>)> {
    let rows = transaction
        .query(
            r"select opener.content,
                    (select reply.metadata->>'provider'
                       from conversation_messages reply
                      where reply.conversation_id = opener.conversation_id
                        and reply.prompt_id = opener.prompt_id
                        and reply.role = 'assistant'
                        and reply.metadata->>'provider' is not null
                      order by reply.created_at asc
                      limit 1) as reply_provider
               from conversation_messages opener
              where opener.conversation_id = $1
                and opener.role = 'user'
                and opener.prompt_id is not null
                and lower(opener.content) like '%/skill%'
                and opener.content ~* '^\s*/skills?\s*(start|import)'
              order by opener.created_at desc
              limit $2",
            &[conversation_id, &limit.clamp(1, 20)],
        )
        .await
        .map_err(|error| internal_error(format!("failed to load skill setup openers: {error}")))?;

    Ok(rows
        .into_iter()
        .map(|row| {
            let content: String = row.get("content");
            let reply_provider: Option<String> = row.get("reply_provider");
            // The command is its first line; anything after it is context the
            // runtime does not read here, so it stays out of the payload.
            let command = content.trim().lines().next().unwrap_or_default();
            let mut entry = JsonMap::new();
            entry.insert(
                "content".to_string(),
                JsonValue::String(command.to_string()),
            );
            if let Some(provider) = reply_provider {
                entry.insert("replyProvider".to_string(), JsonValue::String(provider));
            }
            JsonValue::Object(entry)
        })
        .collect())
}

fn should_include_message_in_agent_history(
    role: &str,
    metadata: &JsonValue,
    message_type: Option<&str>,
) -> bool {
    if !role.eq_ignore_ascii_case("assistant") {
        return true;
    }

    let normalized_message_type = message_type
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty());
    if matches!(
        normalized_message_type.as_deref(),
        Some("reasoning" | "token_usage")
    ) {
        return false;
    }

    // A secret card is not a progress update, whatever its metadata says. It is
    // a standing request, and the next turn has to be able to see that it was
    // already made. Dropped here, the agent asks for the same value again the
    // next time anything touches setup, because from where it is standing it
    // never asked at all: a person who ran skill setup twice got two live cards
    // for one token, worded differently, and answered neither.
    if normalized_message_type.as_deref() == Some("secret_request") {
        return true;
    }

    let metadata = metadata.as_object();
    let kind = metadata
        .and_then(|map| map.get("kind"))
        .and_then(JsonValue::as_str)
        .map(|value| value.trim().to_ascii_lowercase());
    let source = metadata
        .and_then(|map| map.get("source"))
        .and_then(JsonValue::as_str)
        .map(|value| value.trim().to_ascii_lowercase());
    let outcome = metadata
        .and_then(|map| map.get("outcome"))
        .and_then(JsonValue::as_str)
        .map(|value| value.trim().to_ascii_lowercase());

    // The line that ends an automation's quiet run is Instafy's, for whoever
    // opens the thread. The agent answered with the decline word, and one that
    // read this line as its own earlier answer would give it again, in words
    // that are posted and notify.
    if metadata
        .and_then(|map| map.get("details"))
        .and_then(|details| details.get("kind"))
        .and_then(JsonValue::as_str)
        == Some(crate::group_participation::NOTHING_TO_REPORT_KIND)
    {
        return false;
    }

    // A browser turn's findings note (runtime-agent `move_findings_into_details`) wears the
    // same stamp and is no progress: a later building turn reads that browser turn by it
    // alone (runtime-agent `conversation_context::is_findings_note`), as the hand-back does
    // (`browser_hand_back::finding_lines_note`).
    if source.as_deref() == Some("agent")
        && kind.as_deref() == Some("update")
        && outcome.as_deref() == Some("in_progress")
    {
        return is_browser_findings_note(metadata);
    }

    // A dispatch runtime alert is the controller telling the person that no
    // runtime could take the request, such as "Workspace startup failed. Open
    // Machines to reconnect Instafy Cloud." It is stored as an assistant row,
    // so the agent read it as its own earlier reply. But the jobs it held back
    // run only once a runtime leases them, so by the time an agent reads the
    // alert a runtime is up, and the Studio hides the alert once its run
    // produces output. On Oct 1 the agent, running in a healthy workspace,
    // told the person the workspace had failed to start and to reconnect it in
    // Machines.
    //
    // A scheduled run's launch failure wears the same kind but stays: no job
    // ran, the Studio keeps showing it, and its cause (access denied, a
    // self-hosted machine that is off) can still hold. Cancellation notices
    // stay too: they record what the person stopped.
    if source.as_deref() == Some("controller")
        && kind.as_deref() == Some("runtime_alert")
        && !is_automation_launch_failure_notice(metadata)
    {
        return false;
    }

    true
}

/// Whether a row is a browser turn's findings note: its details carry
/// `browserFindings`, where the history query and the hand-back look for it.
fn is_browser_findings_note(metadata: Option<&JsonMap<String, JsonValue>>) -> bool {
    let details = metadata.and_then(|map| map.get("details"));
    [details, details.and_then(|details| details.get("details"))]
        .into_iter()
        .flatten()
        .any(|details| details.get("browserFindings").is_some())
}

/// Whether a controller `runtime_alert` row is a scheduled run's launch
/// failure (automations.rs, `build_launch_failure_details`) rather than a
/// dispatch alert. The Studio's `resolveRuntimeAlertContent` reads the reason
/// the same way: every other reason, or none, is a runtime start notice.
fn is_automation_launch_failure_notice(metadata: Option<&JsonMap<String, JsonValue>>) -> bool {
    let reason = metadata.and_then(|map| {
        map.get("details")
            .and_then(|details| details.get("reason"))
            .or_else(|| map.get("reason"))
            .and_then(JsonValue::as_str)
    });
    reason.is_some_and(|value| {
        value
            .trim()
            .eq_ignore_ascii_case("automation_launch_failed")
    })
}

/// Puts the label from `failed_run_label_for_agent_history` in place of a
/// failed run's content in the agent's copy of the row, and takes the same raw
/// text out of that copy's `metadata.errorMessage`, so nothing that reads the
/// payload's metadata later brings it back. Any other row is left alone.
fn relabel_failed_run_for_agent_history(
    role: &str,
    message_type: Option<&str>,
    content: &mut String,
    metadata: &mut JsonValue,
) {
    let Some(label) = failed_run_label_for_agent_history(role, metadata, message_type, content)
    else {
        return;
    };
    *content = label;
    if let Some(map) = metadata.as_object_mut() {
        map.remove("errorMessage");
    }
}

/// What the agent reads in place of a failed run's stored text, or `None` for
/// any other row. The stored row keeps the raw error, because the Studio and
/// the CLI show it. Replayed as is, it read as the agent's own earlier answer:
/// after a 429 the agent saw "exceeded retry limit, last status: 429 Too Many
/// Requests" with nothing tying it to the AI provider, and told the person
/// their workspace had a problem. The label says what is known: the attempt
/// stopped, and why. It does not say whether the attempt changed files or
/// answered in part, because a run can fail after its earlier tool calls wrote
/// to the workspace; what is there now is for the agent to look at.
fn failed_run_label_for_agent_history(
    role: &str,
    metadata: &JsonValue,
    message_type: Option<&str>,
    content: &str,
) -> Option<String> {
    (role.eq_ignore_ascii_case("assistant") && is_failed_agent_run_message(metadata, message_type))
        .then(|| failed_run_history_label(content))
}

/// Whether an assistant row is the terminal message of a failed agent run.
/// `build_agent_message_metadata` stamps those with `source: "agent"`,
/// `outcome: "failed"` and `messageType: "error"`, and the row's content is the
/// runtime's raw error text.
fn is_failed_agent_run_message(metadata: &JsonValue, message_type: Option<&str>) -> bool {
    let metadata = metadata.as_object();
    let field = |key: &str| {
        metadata
            .and_then(|map| map.get(key))
            .and_then(JsonValue::as_str)
            .map(|value| value.trim().to_ascii_lowercase())
    };
    if field("source").as_deref() != Some("agent") {
        return false;
    }
    field("outcome").as_deref() == Some("failed")
        || message_type
            .map(|value| value.trim().eq_ignore_ascii_case("error"))
            .unwrap_or(false)
}

/// Longest failure reason the agent reads for an earlier failed run.
const FAILED_RUN_REASON_MAX_CHARS: usize = 200;

const PROVIDER_RATE_LIMITED_HISTORY_LABEL: &str = "(An earlier attempt stopped before finishing because the AI provider was limiting requests. That was not a workspace problem, and it has passed.)";

/// A provider rate limit gets a fixed label. Any other failure keeps the first
/// line of its reason, bounded, so the agent can still answer a question about
/// why the earlier attempt stopped.
fn failed_run_history_label(content: &str) -> String {
    if is_provider_rate_limited_failure(content) {
        return PROVIDER_RATE_LIMITED_HISTORY_LABEL.to_string();
    }
    let first_line = content
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or_default();
    if first_line.is_empty() {
        return "(An earlier attempt stopped before finishing.)".to_string();
    }
    let reason = if first_line.chars().count() > FAILED_RUN_REASON_MAX_CHARS {
        let cut: String = first_line
            .chars()
            .take(FAILED_RUN_REASON_MAX_CHARS - 1)
            .collect();
        format!("{}\u{2026}", cut.trim_end())
    } else {
        first_line.to_string()
    };
    format!("(An earlier attempt stopped before finishing. Reason: {reason})")
}

/// The Studio's provider rate-limit failure kind, for labelling a failed run in
/// the agent's history. It mirrors `PROVIDER_RATE_LIMITED_PATTERNS` and
/// `PROVIDER_QUOTA_EXHAUSTED_PATTERN` in
/// packages/frontend/src/conversations/runFailurePresentation.ts, and both
/// sides are pinned to `run_failure_fixtures.json` next to this file, so a
/// pattern changed on one side and not the other fails a test on both.
///
/// A 429 that names a spent quota or plan limit will not clear after a short
/// wait, so it keeps its own reason rather than a label that says it passed.
/// Neither does a spent usage window ("You've hit your usage limit"), which the
/// Studio names before it looks for a rate limit. The plan's rate-limit retry
/// (`multi_agent_plan::rate_limit_retry`) builds on this too.
pub(crate) fn is_provider_rate_limited_failure(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    if lower.contains("hit your usage limit") {
        return false;
    }
    let rate_limited = retry_limit_ended_on_429(&lower)
        || contains_word(&lower, "backend responded with 429")
        || contains_word(&lower, "upstream_rate_limit")
        || lower.contains("upstream provider rate limit was reached");
    if !rate_limited {
        return false;
    }
    let quota_exhausted = [
        "insufficient_quota",
        "quota_exceeded",
        "usage_limit_reached",
        "usage_not_included",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
        || contains_word(&lower, "quota");
    !quota_exhausted
}

/// `/exceeded retry limit, last status:\s*429\b/` on lowercased text.
fn retry_limit_ended_on_429(lower: &str) -> bool {
    const PREFIX: &str = "exceeded retry limit, last status:";
    lower.match_indices(PREFIX).any(|(at, _)| {
        let rest = lower[at + PREFIX.len()..].trim_start();
        rest.strip_prefix("429")
            .is_some_and(|after| !after.starts_with(is_regex_word_char))
    })
}

/// A substring match with a regex `\b` on both ends, for needles that start
/// and end with a word character.
fn contains_word(haystack: &str, needle: &str) -> bool {
    haystack.match_indices(needle).any(|(at, _)| {
        let before = haystack[..at].chars().next_back();
        let after = haystack[at + needle.len()..].chars().next();
        !before.is_some_and(is_regex_word_char) && !after.is_some_and(is_regex_word_char)
    })
}

fn is_regex_word_char(value: char) -> bool {
    value.is_ascii_alphanumeric() || value == '_'
}

fn assistant_message_belongs_to_agent_scope(
    metadata: &JsonValue,
    agent_id: Option<&Uuid>,
    agent_handle: Option<&str>,
) -> bool {
    let metadata = metadata.as_object();
    let source = metadata
        .and_then(|map| map.get("source"))
        .and_then(JsonValue::as_str)
        .map(|value| value.trim().to_ascii_lowercase());
    if source.as_deref() != Some("agent") {
        return true;
    }

    let agent = metadata
        .and_then(|map| map.get("agent"))
        .and_then(JsonValue::as_object);
    let metadata_id = agent
        .and_then(|agent| agent.get("id"))
        .and_then(JsonValue::as_str)
        .and_then(|value| Uuid::parse_str(value.trim()).ok());
    if let Some(agent_id) = agent_id {
        if metadata_id == Some(*agent_id) {
            return true;
        }
    }

    let normalized_handle = agent_handle
        .map(|value| value.trim().trim_start_matches('@').to_ascii_lowercase())
        .filter(|value| !value.is_empty());
    let metadata_handle = agent
        .and_then(|agent| agent.get("handle"))
        .and_then(JsonValue::as_str)
        .map(|value| value.trim().trim_start_matches('@').to_ascii_lowercase())
        .filter(|value| !value.is_empty());

    if let Some(expected_handle) = normalized_handle {
        return metadata_handle.as_deref() == Some(expected_handle.as_str());
    }

    agent_id.is_none()
}

fn format_image_attachment_context_for_agent(metadata: &JsonValue) -> Option<String> {
    let metadata = metadata.as_object()?;

    let mut attachment_sources: Vec<&JsonValue> = Vec::new();
    if let Some(attachments) = metadata.get("attachments") {
        attachment_sources.push(attachments);
    }
    if let Some(prompt_meta) = metadata.get("prompt_metadata") {
        attachment_sources.push(prompt_meta);
    }
    if let Some(prompt_meta) = metadata.get("promptMetadata") {
        attachment_sources.push(prompt_meta);
    }

    if attachment_sources.is_empty() {
        return None;
    }

    let mut unique_paths = HashSet::new();
    let mut lines = Vec::new();

    for source in attachment_sources {
        let attachment_array = match source {
            JsonValue::Array(entries) => Some(entries),
            JsonValue::Object(map) => map.get("attachments").and_then(JsonValue::as_array),
            _ => None,
        };
        let Some(attachment_array) = attachment_array else {
            continue;
        };

        for attachment in attachment_array {
            let Some(entry) = attachment.as_object() else {
                continue;
            };
            let kind = entry
                .get("kind")
                .and_then(JsonValue::as_str)
                .unwrap_or_default()
                .trim()
                .to_ascii_lowercase();
            if kind != "image" {
                continue;
            }
            let workspace_path = entry
                .get("workspacePath")
                .and_then(JsonValue::as_str)
                .or_else(|| entry.get("workspace_path").and_then(JsonValue::as_str))
                .map(|value| value.trim())
                .filter(|value| !value.is_empty());
            let Some(workspace_path) = workspace_path else {
                continue;
            };
            if !unique_paths.insert(workspace_path.to_string()) {
                continue;
            }

            let file_name = entry
                .get("fileName")
                .and_then(JsonValue::as_str)
                .or_else(|| entry.get("file_name").and_then(JsonValue::as_str))
                .map(|value| value.trim())
                .filter(|value| !value.is_empty());
            let mime_type = entry
                .get("mimeType")
                .and_then(JsonValue::as_str)
                .or_else(|| entry.get("mime_type").and_then(JsonValue::as_str))
                .map(|value| value.trim())
                .filter(|value| !value.is_empty());
            let size_bytes = entry
                .get("sizeBytes")
                .and_then(JsonValue::as_u64)
                .or_else(|| entry.get("size_bytes").and_then(JsonValue::as_u64));

            let mut line = String::new();
            line.push_str("workspacePath: ");
            line.push_str(workspace_path);
            if file_name.is_some() || mime_type.is_some() || size_bytes.is_some() {
                line.push_str(" (");
                let mut wrote_detail = false;
                if let Some(file_name) = file_name {
                    line.push_str("fileName: ");
                    line.push_str(file_name);
                    wrote_detail = true;
                }
                if let Some(mime_type) = mime_type {
                    if wrote_detail {
                        line.push_str(", ");
                    }
                    line.push_str("mimeType: ");
                    line.push_str(mime_type);
                    wrote_detail = true;
                }
                if let Some(size_bytes) = size_bytes {
                    if wrote_detail {
                        line.push_str(", ");
                    }
                    line.push_str(&format!("sizeBytes: {size_bytes}"));
                }
                line.push(')');
            }
            lines.push(line);
        }
    }

    if lines.is_empty() {
        return None;
    }

    let mut section = String::new();
    section.push_str("User attached image(s):\n");
    for line in lines {
        section.push_str("- ");
        section.push_str(&line);
        section.push('\n');
    }
    section
        .push_str("Before answering, call the `view_image` tool with the `workspacePath` above.\n");
    Some(section)
}

pub(crate) async fn persist_run_completion_metadata(
    transaction: &tokio_postgres::Transaction<'_>,
    run_id: &Uuid,
    job_id: &Uuid,
    provider: Option<&str>,
    conversation_state: Option<&JsonValue>,
    summary: Option<&str>,
    error_message: Option<&str>,
    artifacts_count: Option<usize>,
    task_usage: Option<(&Uuid, &crate::task_usage::TaskUsageReceipt)>,
) -> Result<(), tokio_postgres::Error> {
    // Run metadata may originate in a dispatch request. Keep the resumable
    // snapshot on the exact job, written only by its authenticated completion
    // (including the fenced planning receipt), rather than trusting that copy.
    let completion_state = json!({
        "provider": provider,
        "conversation": conversation_state,
    });
    transaction
        .execute(
            "update agent_jobs set proxy_metadata = $3::jsonb
             where id = $1 and run_id = $2",
            &[job_id, run_id, &PgJson(&completion_state)],
        )
        .await?;

    let row = transaction
        .query_opt(
            "select metadata from runs where id = $1 for no key update",
            &[run_id],
        )
        .await?;
    let existing_metadata = row
        .and_then(|row| row.get::<_, Option<PgJson<JsonValue>>>("metadata"))
        .map(|json| json.0);
    let merged_metadata = merge_run_completion_metadata(
        existing_metadata.as_ref(),
        provider,
        conversation_state,
        summary,
        error_message,
        artifacts_count,
        task_usage,
    );
    let metadata_param = PgJson(&merged_metadata);
    transaction
        .execute(
            "update runs set metadata = $2::jsonb where id = $1",
            &[run_id, &metadata_param],
        )
        .await
        .map(|_| ())
}

fn merge_run_completion_metadata(
    existing: Option<&JsonValue>,
    provider: Option<&str>,
    conversation_state: Option<&JsonValue>,
    summary: Option<&str>,
    error_message: Option<&str>,
    artifacts_count: Option<usize>,
    task_usage: Option<(&Uuid, &crate::task_usage::TaskUsageReceipt)>,
) -> JsonValue {
    let mut root = match existing.cloned() {
        Some(JsonValue::Object(map)) => map,
        _ => JsonMap::new(),
    };

    if provider.is_some() || conversation_state.is_some() {
        let mut provider_map = root
            .remove("provider")
            .and_then(|value| match value {
                JsonValue::Object(map) => Some(map),
                _ => None,
            })
            .unwrap_or_default();

        if let Some(value) = provider {
            provider_map.insert("id".to_string(), JsonValue::String(value.to_string()));
        }
        if let Some(state) = conversation_state {
            provider_map.insert("conversation".to_string(), state.clone());
        }

        root.insert("provider".to_string(), JsonValue::Object(provider_map));
    }

    if let Some(value) = summary {
        root.insert("summary".to_string(), JsonValue::String(value.to_string()));
    }
    if let Some(value) = error_message {
        root.insert(
            "errorMessage".to_string(),
            JsonValue::String(value.to_string()),
        );
    }
    if let Some(value) = artifacts_count {
        root.insert("artifactsCount".to_string(), JsonValue::from(value));
    }
    if let Some((job_id, receipt)) = task_usage {
        if !crate::task_usage::merge_into_metadata(&mut root, job_id, receipt) {
            warn!(job_id = %job_id, "task usage run metadata reached its receipt cap");
        }
    }

    JsonValue::Object(root)
}

/// Per-agent participation preamble for ambient skill-mode evaluations. It
/// must be self-contained: custom agents can run on runtimes without the
/// bundled instafy-group-participation skill file, so the delivered turn
/// itself addresses the agent by its own identity, states the full decline
/// protocol, and lists the other AI participants (from the roster dispatch
/// stamped as `groupAiParticipants`) that are also evaluating this turn.
/// Claude Code (`lane`) loads none of a space's skills, so its instruction
/// says how to decide, too: sent to one it doesn't have, it would go and look
/// for it.
fn build_ambient_evaluation_preamble(metadata: &JsonValue, lane: bool) -> String {
    let agent = metadata.get("agent").and_then(JsonValue::as_object);
    let self_handle = agent
        .and_then(|map| map.get("handle"))
        .and_then(JsonValue::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let self_display_name = agent
        .and_then(|map| map.get("displayName"))
        .and_then(JsonValue::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let addressed = match (self_display_name, self_handle) {
        (Some(name), Some(handle)) => format!("you ({name}, @{handle})"),
        (Some(name), None) => format!("you ({name})"),
        (None, Some(handle)) => format!("you (@{handle})"),
        (None, None) => "you".to_string(),
    };

    let decide_first = if lane {
        "First decide whether this turn is yours to answer, from the message alone, before any tool, file or other text. It is yours if it asks the room a factual or technical question, or leaves open a technical task that nobody was given. It is not yours if it is addressed to a person, if people are asked for a preference, an approval or a decision, or if it is small talk or unclear."
    } else {
        "Decide participation first per the instafy-group-participation skill."
    };
    let mut preamble = format!(
        "[Ambient group turn — nobody addressed {addressed} directly. {decide_first} If this turn is not yours to answer, reply with exactly NO_RESPONSE and nothing else; statements about not answering (\"X should answer this\", \"I'll stay out\") are visible answers, not declines. If it is yours and takes work, first say in one short sentence what you will do: until you say something, nobody sees that you are at work."
    );

    let other_participants = metadata
        .get("groupAiParticipants")
        .and_then(JsonValue::as_array)
        .map(|entries| {
            entries
                .iter()
                .filter_map(JsonValue::as_object)
                .filter_map(|entry| {
                    let handle = entry
                        .get("handle")
                        .and_then(JsonValue::as_str)
                        .map(str::trim)
                        .filter(|value| !value.is_empty())?;
                    if self_handle.is_some_and(|own| own.eq_ignore_ascii_case(handle)) {
                        return None;
                    }
                    let display_name = entry
                        .get("displayName")
                        .and_then(JsonValue::as_str)
                        .map(str::trim)
                        .filter(|value| !value.is_empty());
                    let description = entry
                        .get("description")
                        .and_then(JsonValue::as_str)
                        .map(str::trim)
                        .filter(|value| !value.is_empty());
                    Some(match (display_name, description) {
                        (Some(name), Some(description)) => {
                            format!("@{handle} ({name} — {description})")
                        }
                        (Some(name), None) => format!("@{handle} ({name})"),
                        (None, Some(description)) => format!("@{handle} ({description})"),
                        (None, None) => format!("@{handle}"),
                    })
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    if !other_participants.is_empty() {
        preamble.push_str(&format!(
            " Other AI participants are also evaluating this turn: {}. If this turn is better suited to another listed agent, reply NO_RESPONSE and let them take it; an explicit mention of another agent is never yours.",
            other_participants.join(", ")
        ));
    }
    preamble.push(']');
    preamble
}

fn build_agent_evaluation_preamble(metadata: &JsonValue, lane: bool) -> String {
    let reason = metadata
        .get("groupParticipation")
        .and_then(|participation| participation.get("reason"))
        .and_then(JsonValue::as_str);
    if reason == Some(crate::group_participation::AUTOMATION_NOTHING_TO_REPORT_REASON) {
        let mut instruction = concat!(
            "[Scheduled automation run — carry out the requested task normally. ",
            "Monitoring, including tracking changes across runs, is read-only unless explicitly asked to write. ",
            "Compare the source and earlier reports without creating tracking files. ",
            "If and only if the task succeeds and there is nothing worth reporting, ",
            "reply with exactly NO_RESPONSE and nothing else. Never use NO_RESPONSE ",
            "for an error or an incomplete check.]"
        )
        .to_string();
        if !lane {
            if let Some(timing) = crate::automations::deferral::instructions(metadata) {
                instruction.push(' ');
                instruction.push_str(&timing);
            }
        }
        return instruction;
    }
    build_ambient_evaluation_preamble(metadata, lane)
}

pub(crate) fn build_agent_job_payload(
    project: &ProjectRecord,
    context: &RequestContext,
    request: &DispatchPromptNormalized,
    run_id: &Uuid,
    prompt_id: &Uuid,
    provider_conversation_state: Option<&JsonValue>,
) -> Result<JsonValue, (StatusCode, Json<ApiError>)> {
    // A turn its person's own Claude Code runs (crate::claude_code_lane)
    // carries the turn's text as for any engine, an evaluation's instruction
    // included, no client metadata but the keys the lane allows, and no
    // bootstrap.
    let lane = request.claude_code_lane.is_some();
    let mut map = JsonMap::new();
    let bootstrap = request
        .metadata
        .as_object()
        .filter(|_| !lane)
        .and_then(|metadata| metadata.get("bootstrap"))
        .cloned();
    map.insert("version".to_string(), JsonValue::String("1.0".into()));
    if let Some(placement) = request.placement.as_ref() {
        let runtime_id = request
            .runtime_id
            .ok_or_else(|| internal_error("Cannot queue a placed message without its runtime"))?;
        map.insert("required_runtime_id".into(), json!(runtime_id));
        map.insert("required_placement".into(), json!(placement));
    }
    map.insert(
        "project_id".to_string(),
        JsonValue::String(project.id.to_string()),
    );
    if let Some(user_id) = context.user_id {
        map.insert(
            "user_id".to_string(),
            JsonValue::String(user_id.to_string()),
        );
    }
    if let Some(session_id) = request.session_id {
        map.insert(
            "session_id".to_string(),
            JsonValue::String(session_id.to_string()),
        );
    }
    if let Some(conversation_id) = request.conversation_id {
        map.insert(
            "conversation_id".to_string(),
            JsonValue::String(conversation_id.to_string()),
        );
        map.insert(
            "targetThreadId".to_string(),
            JsonValue::String(conversation_id.to_string()),
        );
    }
    map.insert(
        "prompt_id".to_string(),
        JsonValue::String(prompt_id.to_string()),
    );
    map.insert("run_id".to_string(), JsonValue::String(run_id.to_string()));
    map.insert(
        "intent".to_string(),
        JsonValue::String(request.intent.clone()),
    );
    // A lane turn names the lane's workspace mode for its execution mode,
    // never one a client's metadata chose.
    let workspace_mode = if lane {
        crate::claude_code_lane::workspace_mode(&request.execution_mode)
    } else {
        request.workspace_mode.as_str()
    };
    map.insert(
        "executionMode".to_string(),
        JsonValue::String(workspace_mode.to_string()),
    );
    // Controller-marked evaluations get their participation instruction inside
    // the delivered turn itself. The persisted conversation message keeps the
    // original prompt — this wrapper exists only in the runtime-facing payload.
    let delivered_prompt_text =
        if crate::group_participation::metadata_marks_agent_evaluation(&request.metadata) {
            format!(
                "{}\n\n{}",
                build_agent_evaluation_preamble(&request.metadata, lane),
                request.prompt_text
            )
        } else {
            request.prompt_text.clone()
        };
    map.insert(
        "prompt_text".to_string(),
        JsonValue::String(delivered_prompt_text),
    );
    if let Some(plan_seed) = request.plan_seed.as_ref().filter(|_| !lane) {
        map.insert("plan_seed".to_string(), plan_seed.clone());
    }
    if lane {
        map.insert(
            "metadata".to_string(),
            JsonValue::Object(crate::claude_code_lane::payload_metadata(
                &request.metadata,
                &request.execution_mode,
                request.goal_wakeup.is_some(),
            )),
        );
    } else if let Some(metadata) = request.metadata.as_object() {
        let mut metadata = metadata.clone();
        // The proxy-backed runtime rejects plan_only before it reads the
        // prompt. Run its normal job loop with the review's read-only scope.
        // Keep plan_only on the recorded request and on local-engine jobs.
        if request
            .metadata
            .pointer("/agentReview/mode")
            .and_then(JsonValue::as_str)
            == Some("review")
            && workspace_mode == "shared_read"
            && request
                .metadata
                .pointer("/writeScope/mode")
                .and_then(JsonValue::as_str)
                == Some("read_only")
            && metadata.get("writeIntent") == Some(&JsonValue::Bool(false))
        {
            metadata.insert("execution_mode".into(), json!("apply"));
        }
        map.insert("metadata".to_string(), JsonValue::Object(metadata));
    } else {
        map.insert("metadata".to_string(), request.metadata.clone());
    }
    if let Some(bootstrap) = bootstrap {
        map.insert("bootstrap".to_string(), bootstrap);
    }
    if let Some(state) = provider_conversation_state {
        map.insert("provider_conversation_state".to_string(), state.clone());
    }
    if let Some(tool_limits) = request.tool_limits.as_ref().filter(|_| !lane) {
        map.insert("tool_limits".to_string(), tool_limits.clone());
    }
    if let Some(write_intent) = request
        .metadata
        .as_object()
        .and_then(|metadata| metadata.get("writeIntent"))
        .cloned()
    {
        map.insert("writeIntent".to_string(), write_intent);
    }
    if let Some(repo) = request.repo.as_ref().filter(|_| !lane) {
        let mut repo_map = JsonMap::new();
        if let Some(owner) = repo.owner.as_ref() {
            repo_map.insert("owner".to_string(), JsonValue::String(owner.clone()));
        }
        if let Some(name) = repo.name.as_ref() {
            repo_map.insert("name".to_string(), JsonValue::String(name.clone()));
        }
        if let Some(installation) = repo.installation_id {
            repo_map.insert("installation_id".to_string(), JsonValue::from(installation));
        }
        if !repo_map.is_empty() {
            map.insert("repo".to_string(), JsonValue::Object(repo_map));
        }
    }

    Ok(JsonValue::Object(map))
}

// Ensure every agent message keeps the runtime selection metadata that dispatch attached to the job,
// so downstream consumers (UI, history, tests) can see which runtime handled the response.
/// Copy the run's AI access decision (`aiAccessMode`: "managed" for Instafy
/// AI, "byoc" for the person's own credential, "claude-code" for a turn its
/// person's own Claude Code ran) from the job onto its final message. The
/// Studio words a provider limit on Instafy's account differently from one on
/// the person's own. A lane turn's message also gets the controller's
/// `claudeCode` stamp, naming `lane_login`, the Claude Code login its lease
/// took, and `managedAiUsed: false` (crate::claude_code_lane,
/// docs/Local-Engine-Turns.md 11.19).
pub(crate) fn stamp_ai_access_mode_from_job_payload(
    metadata: JsonValue,
    job_payload: &JsonValue,
    lane_login: Option<Uuid>,
) -> JsonValue {
    let mode = job_payload
        .get("metadata")
        .and_then(|metadata| metadata.get("aiAccessMode"))
        .and_then(JsonValue::as_str)
        .filter(|mode| {
            matches!(*mode, "managed" | "byoc") || *mode == crate::claude_code_lane::AI_ACCESS_MODE
        });
    match (metadata, mode) {
        (JsonValue::Object(mut map), Some(mode))
            if mode == crate::claude_code_lane::AI_ACCESS_MODE =>
        {
            crate::claude_code_lane::stamp(&mut map, lane_login);
            JsonValue::Object(map)
        }
        (JsonValue::Object(mut map), Some(mode)) => {
            map.insert(
                "aiAccessMode".to_string(),
                JsonValue::String(mode.to_string()),
            );
            JsonValue::Object(map)
        }
        (metadata, _) => metadata,
    }
}

fn merge_runtime_preference_from_job_payload(
    metadata: JsonValue,
    job_payload: &JsonValue,
) -> JsonValue {
    let agent_identity = job_payload
        .get("metadata")
        .and_then(JsonValue::as_object)
        .and_then(|map| map.get("agent"))
        .cloned();
    let runtime_preference = job_payload
        .get("metadata")
        .and_then(JsonValue::as_object)
        .and_then(|map| map.get("runtimePreference"))
        .cloned();
    let thread_id = job_payload
        .get("conversation_id")
        .and_then(JsonValue::as_str)
        .map(str::to_string);
    let source_agent_id = job_payload
        .get("metadata")
        .and_then(JsonValue::as_object)
        .and_then(|map| map.get("agent"))
        .and_then(JsonValue::as_object)
        .and_then(|agent| agent.get("id"))
        .and_then(JsonValue::as_str)
        .map(str::to_string);
    let execution_mode = job_payload
        .get("executionMode")
        .and_then(JsonValue::as_str)
        .map(str::to_string)
        .or_else(|| {
            job_payload
                .get("metadata")
                .and_then(JsonValue::as_object)
                .and_then(|map| {
                    map.get("executionMode")
                        .or_else(|| map.get("workspaceMode"))
                })
                .and_then(JsonValue::as_str)
                .map(str::to_string)
        });
    let write_intent = job_payload.get("writeIntent").cloned().or_else(|| {
        job_payload
            .get("metadata")
            .and_then(JsonValue::as_object)
            .and_then(|map| map.get("writeIntent"))
            .cloned()
    });
    let linked_thread_id = job_payload
        .get("metadata")
        .and_then(JsonValue::as_object)
        .and_then(|map| map.get("linkedThreadId"))
        .cloned();
    let advisory_scope_claims = job_payload
        .get("metadata")
        .and_then(JsonValue::as_object)
        .and_then(|map| map.get("advisoryScopeClaims"))
        .cloned();
    let agent_collaboration = job_payload
        .get("metadata")
        .and_then(JsonValue::as_object)
        .and_then(|map| map.get("agentCollaboration"))
        .cloned();
    let write_scope = extract_write_scope_from_job_payload(job_payload);
    let multi_agent_plan = extract_multi_agent_plan_from_job_payload(job_payload);

    let Some(preference_value) = runtime_preference else {
        return match metadata {
            JsonValue::Object(mut map) => {
                if let Some(identity) = agent_identity {
                    map.insert("agent".to_string(), identity);
                }
                if let Some(thread_id) = thread_id {
                    map.insert("agentThreadId".to_string(), JsonValue::String(thread_id));
                }
                if let Some(source_agent_id) = source_agent_id {
                    map.insert(
                        "sourceAgentId".to_string(),
                        JsonValue::String(source_agent_id),
                    );
                }
                if let Some(execution_mode) = execution_mode {
                    map.insert(
                        "executionMode".to_string(),
                        JsonValue::String(execution_mode),
                    );
                }
                if let Some(write_intent) = write_intent {
                    map.insert("writeIntent".to_string(), write_intent);
                }
                if let Some(linked_thread_id) = linked_thread_id {
                    map.insert("linkedThreadId".to_string(), linked_thread_id);
                }
                if let Some(advisory_scope_claims) = advisory_scope_claims {
                    map.insert("advisoryScopeClaims".to_string(), advisory_scope_claims);
                }
                if let Some(agent_collaboration) = agent_collaboration {
                    map.insert("agentCollaboration".to_string(), agent_collaboration);
                }
                if let Some(write_scope) = write_scope {
                    map.insert("writeScope".to_string(), write_scope);
                }
                if let Some(multi_agent_plan) = multi_agent_plan {
                    map.insert("multiAgentPlan".to_string(), multi_agent_plan);
                }
                JsonValue::Object(map)
            }
            other => other,
        };
    };

    match metadata {
        JsonValue::Object(mut map) => {
            map.insert("runtimePreference".to_string(), preference_value.clone());
            if let Some(identity) = agent_identity {
                map.insert("agent".to_string(), identity);
            }
            if let Some(thread_id) = thread_id {
                map.insert("agentThreadId".to_string(), JsonValue::String(thread_id));
            }
            if let Some(source_agent_id) = source_agent_id {
                map.insert(
                    "sourceAgentId".to_string(),
                    JsonValue::String(source_agent_id),
                );
            }
            if let Some(execution_mode) = execution_mode {
                map.insert(
                    "executionMode".to_string(),
                    JsonValue::String(execution_mode),
                );
            }
            if let Some(write_intent) = write_intent {
                map.insert("writeIntent".to_string(), write_intent);
            }
            if let Some(linked_thread_id) = linked_thread_id {
                map.insert("linkedThreadId".to_string(), linked_thread_id);
            }
            if let Some(advisory_scope_claims) = advisory_scope_claims {
                map.insert("advisoryScopeClaims".to_string(), advisory_scope_claims);
            }
            if let Some(agent_collaboration) = agent_collaboration {
                map.insert("agentCollaboration".to_string(), agent_collaboration);
            }
            if let Some(write_scope) = write_scope {
                map.insert("writeScope".to_string(), write_scope);
            }
            if let Some(multi_agent_plan) = multi_agent_plan {
                map.insert("multiAgentPlan".to_string(), multi_agent_plan);
            }

            if let Some(preference_object) = preference_value.as_object() {
                let runtime_id = preference_object
                    .get("runtimeId")
                    .and_then(JsonValue::as_str)
                    .map(str::to_string);
                let source = preference_object
                    .get("source")
                    .and_then(JsonValue::as_str)
                    .map(str::to_string);
                let display_name = preference_object
                    .get("displayName")
                    .and_then(JsonValue::as_str)
                    .map(str::to_string);

                if let Some(details_value) = map.get_mut("details") {
                    if let JsonValue::Object(details_map) = details_value {
                        if let Some(ref runtime_id_value) = runtime_id {
                            details_map
                                .entry("runtimeId".to_string())
                                .or_insert(JsonValue::String(runtime_id_value.clone()));
                        }
                        if let Some(ref source_value) = source {
                            details_map
                                .entry("source".to_string())
                                .or_insert(JsonValue::String(source_value.clone()));
                        }
                        if let Some(ref display_value) = display_name {
                            details_map
                                .entry("displayName".to_string())
                                .or_insert(JsonValue::String(display_value.clone()));
                        }
                        details_map
                            .entry("kind".to_string())
                            .or_insert(JsonValue::String("runtime_selection".to_string()));
                        return JsonValue::Object(map);
                    }
                }

                if let Some(runtime_id_value) = runtime_id {
                    let mut details_map = JsonMap::new();
                    details_map.insert(
                        "kind".to_string(),
                        JsonValue::String("runtime_selection".to_string()),
                    );
                    details_map
                        .insert("runtimeId".to_string(), JsonValue::String(runtime_id_value));
                    if let Some(source_value) = source {
                        details_map.insert("source".to_string(), JsonValue::String(source_value));
                    }
                    if let Some(display_value) = display_name {
                        details_map
                            .insert("displayName".to_string(), JsonValue::String(display_value));
                    }
                    map.insert("details".to_string(), JsonValue::Object(details_map));
                }
            }

            JsonValue::Object(map)
        }
        other => other,
    }
}

fn build_agent_message_metadata(
    outcome: &str,
    provider: Option<&str>,
    artifacts_count: Option<usize>,
    artifacts: &JsonValue,
    error_message: Option<&str>,
    job_id: &Uuid,
    suggested_replies: &[String],
) -> JsonValue {
    let mut map = JsonMap::new();
    map.insert("source".to_string(), JsonValue::String("agent".to_string()));
    map.insert(
        "outcome".to_string(),
        JsonValue::String(outcome.to_string()),
    );
    if outcome.eq_ignore_ascii_case("failed") {
        map.insert(
            "messageType".to_string(),
            JsonValue::String("error".to_string()),
        );
    }
    map.insert("jobId".to_string(), JsonValue::String(job_id.to_string()));
    if let Some(value) = provider {
        map.insert("provider".to_string(), JsonValue::String(value.to_string()));
    }
    if let Some(count) = artifacts_count {
        map.insert("artifactsCount".to_string(), JsonValue::from(count));
    }
    if !artifacts.is_null() {
        // Same size cap as the agent_jobs.artifacts column: the full payload is
        // also embedded here in conversation_messages.metadata, so a runaway
        // artifact would otherwise land as a multi-MB row on this path too.
        map.insert(
            "artifacts".to_string(),
            cap_artifacts_payload(artifacts).into_owned(),
        );
    }
    if let Some(message) = error_message {
        map.insert(
            "errorMessage".to_string(),
            JsonValue::String(message.to_string()),
        );
    }
    if !suggested_replies.is_empty() {
        map.insert(
            "ui".to_string(),
            json!({
                "suggestedReplies": suggested_replies,
                "suggestedRepliesMode": "send",
            }),
        );
    }
    JsonValue::Object(map)
}

/// Turns the metadata of a completion's message into that of the line which
/// ends a turn that declined where people can see it, an automation's quiet
/// run in its thread above all: Studio shows it as the end of the turn, which
/// without it goes on as if it were still running, or leaves the prompt alone
/// with no sign of what became of it. It is kept out of the transcript, so it
/// is no reply, notifies nobody and is never unread, and an agent never reads
/// it as an answer it gave ([`should_include_message_in_agent_history`]).
fn end_quiet_run_with(metadata: &mut JsonValue) {
    metadata["messageType"] = json!("status");
    metadata["presentation"] = json!({ "hidden": true });
    metadata["details"] = json!({ "kind": crate::group_participation::NOTHING_TO_REPORT_KIND });
}

fn extract_ui_suggested_replies(metadata: &Option<JsonValue>) -> Vec<String> {
    const MAX_REPLIES: usize = 3;
    const MAX_REPLY_CHARS: usize = 160;

    let mut out = Vec::new();
    let mut dedupe = std::collections::HashSet::new();

    let Some(root) = metadata.as_ref().and_then(JsonValue::as_object) else {
        return out;
    };
    let Some(ui) = root.get("ui").and_then(JsonValue::as_object) else {
        return out;
    };

    if let Some(entries) = ui.get("suggestedReplies").and_then(JsonValue::as_array) {
        for entry in entries {
            let candidate = entry.as_str().map(str::to_owned).or_else(|| {
                entry
                    .as_object()
                    .and_then(|map| {
                        map.get("text")
                            .or_else(|| map.get("prompt"))
                            .or_else(|| map.get("reply"))
                            .or_else(|| map.get("label"))
                    })
                    .and_then(JsonValue::as_str)
                    .map(str::to_owned)
            });
            let Some(candidate) = candidate else {
                continue;
            };
            let trimmed = candidate.trim();
            if trimmed.is_empty() {
                continue;
            }
            let normalized = if trimmed.chars().count() > MAX_REPLY_CHARS {
                trimmed.chars().take(MAX_REPLY_CHARS).collect::<String>()
            } else {
                trimmed.to_string()
            };
            if !dedupe.insert(normalized.to_lowercase()) {
                continue;
            }
            out.push(normalized);
            if out.len() >= MAX_REPLIES {
                return out;
            }
        }
    }

    if let Some(value) = ui.get("suggestedReply").and_then(JsonValue::as_str) {
        let trimmed = value.trim();
        if !trimmed.is_empty() {
            let normalized = if trimmed.chars().count() > MAX_REPLY_CHARS {
                trimmed.chars().take(MAX_REPLY_CHARS).collect::<String>()
            } else {
                trimmed.to_string()
            };
            if dedupe.insert(normalized.to_lowercase()) {
                out.push(normalized);
            }
        }
    }

    out.truncate(MAX_REPLIES);
    out
}

fn build_agent_update_metadata(
    job_id: &Uuid,
    message_type: Option<&str>,
    details: Option<JsonValue>,
) -> JsonValue {
    let mut map = JsonMap::new();
    map.insert("source".to_string(), JsonValue::String("agent".to_string()));
    map.insert(
        "outcome".to_string(),
        JsonValue::String("in_progress".to_string()),
    );
    map.insert("kind".to_string(), JsonValue::String("update".to_string()));
    map.insert("jobId".to_string(), JsonValue::String(job_id.to_string()));
    let normalized_message_type = message_type
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned);
    if let Some(kind) = normalized_message_type.as_deref() {
        map.insert(
            "messageType".to_string(),
            JsonValue::String(kind.to_string()),
        );
    }
    if let Some(details) = details {
        if normalized_message_type
            .as_deref()
            .map(|value| value.eq_ignore_ascii_case("multi_agent_plan"))
            .unwrap_or(false)
        {
            if let Some(plan) = extract_multi_agent_plan_details(&details) {
                map.insert("multiAgentPlan".to_string(), plan.clone());
            }
        }
        map.insert("details".to_string(), details);
    }
    // The step's plain-language label: checked, then lifted out of the runtime's details.
    crate::chat_activity::lift_agent_activity(&mut map);
    JsonValue::Object(map)
}

fn extract_multi_agent_plan_details(value: &JsonValue) -> Option<&JsonValue> {
    let object = value.as_object()?;
    if object.get("agents").and_then(JsonValue::as_array).is_some()
        || object
            .get("type")
            .and_then(JsonValue::as_str)
            .map(|kind| kind.eq_ignore_ascii_case("multi_agent_plan"))
            .unwrap_or(false)
    {
        return Some(value);
    }
    for key in ["multiAgentPlan", "multi_agent_plan", "details"] {
        if let Some(plan) = object.get(key).and_then(extract_multi_agent_plan_details) {
            return Some(plan);
        }
    }
    None
}

#[cfg(test)]
#[path = "agent/deleted_space_fence_tests.rs"]
mod deleted_space_fence_tests;

#[cfg(test)]
#[path = "agent/leasing_runtime_tests.rs"]
mod leasing_runtime_tests;

#[cfg(test)]
#[path = "agent_proxy_token_tests.rs"]
mod proxy_token_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn managed_ai_failure_reaches_no_model(error_message: Option<&str>) -> bool {
        managed_ai_failure_refund_reason(error_message).is_some()
    }

    #[test]
    fn managed_ai_failure_classifier_matches_only_proxy_rejections() {
        assert!(managed_ai_failure_reaches_no_model(Some(
            "unexpected status 401 Unauthorized: proxy token missing credential_id for BYOC request, url: http://proxy:8789/v1/responses"
        )));
        assert!(managed_ai_failure_reaches_no_model(Some(
            "Unexpected status 401 Unauthorized"
        )));
        assert!(managed_ai_failure_reaches_no_model(Some(
            "proxy token missing credential_id for BYOC request"
        )));
        assert!(managed_ai_failure_reaches_no_model(Some(
            "proxy controller integration is not configured"
        )));

        assert!(!managed_ai_failure_reaches_no_model(Some(
            "unexpected status 429 Too Many Requests"
        )));
        assert!(!managed_ai_failure_reaches_no_model(Some(
            "unexpected status 500 Internal Server Error"
        )));
        assert!(!managed_ai_failure_reaches_no_model(Some(
            "unexpected status 502 Bad Gateway: upstream request failed"
        )));
        assert!(!managed_ai_failure_reaches_no_model(Some(
            "request timed out after 120s"
        )));
        assert!(!managed_ai_failure_reaches_no_model(Some("   ")));
        assert!(!managed_ai_failure_reaches_no_model(None));
    }

    #[test]
    fn the_proxys_own_refusals_never_reached_a_model() {
        // As Codex stores them: the status and the envelope's message, no code.
        for text in [
            "unexpected status 424 Failed Dependency: Upstream credentials could not be refreshed., url: http://proxy:8789/v1/responses",
            "unexpected status 424 Failed Dependency: The upstream request configuration is invalid., url: http://proxy:8789/v1/responses",
            "unexpected status 403 Forbidden: The upstream provider denied access., url: http://proxy:8789/v1/responses",
            "unexpected status 424: {\"error\":{\"type\":\"upstream_error\",\"code\":\"upstream_credential_refresh_failed\",\"message\":\"Safe.\"}}",
        ] {
            assert_eq!(
                managed_ai_failure_refund_reason(Some(text)),
                Some(PROXY_AUTH_REJECTED_REFUND_REASON),
                "{text}"
            );
        }
        for text in [
            "unexpected status 402 Payment Required: The upstream provider has no available quota., url: http://proxy:8789/v1/responses",
            "unexpected status 429 Too Many Requests: The upstream plan usage limit was reached., url: http://proxy:8789/v1/responses",
            "unexpected status 429 Too Many Requests: The upstream plan does not include this usage., url: http://proxy:8789/v1/responses",
        ] {
            assert_eq!(
                managed_ai_failure_refund_reason(Some(text)),
                Some(PROVIDER_LIMIT_REJECTED_REFUND_REASON),
                "{text}"
            );
        }
        // A throttle, a 5xx and a dropped connection may have cut a paid
        // answer short.
        for text in [
            "unexpected status 429 Too Many Requests: The upstream provider rate limit was reached., url: http://proxy:8789/v1/responses",
            "unexpected status 503 Service Unavailable: The upstream provider rejected the request., url: http://proxy:8789/v1/responses",
            "unexpected status 502 Bad Gateway: The upstream request failed., url: http://proxy:8789/v1/responses",
            "unexpected status 504 Gateway Timeout: The upstream request timed out., url: http://proxy:8789/v1/responses",
        ] {
            assert_eq!(managed_ai_failure_refund_reason(Some(text)), None, "{text}");
        }
    }

    #[test]
    fn a_runs_final_message_says_whose_ai_it_used() {
        let message = json!({"source": "agent", "outcome": "failed"});
        let managed = stamp_ai_access_mode_from_job_payload(
            message.clone(),
            &json!({"metadata": {"aiAccessMode": "managed", "managedAiUsed": false}}),
            None,
        );
        assert_eq!(managed["aiAccessMode"], "managed");
        let byoc = stamp_ai_access_mode_from_job_payload(
            message.clone(),
            &json!({"metadata": {"aiAccessMode": "byoc"}}),
            None,
        );
        assert_eq!(byoc["aiAccessMode"], "byoc");
        assert_eq!(
            stamp_ai_access_mode_from_job_payload(message.clone(), &json!({"metadata": {}}), None),
            message
        );
        assert_eq!(
            stamp_ai_access_mode_from_job_payload(
                message.clone(),
                &json!({"metadata": {"aiAccessMode": "<script>"}}),
                None,
            ),
            message
        );
        // A lane turn's reply names the Claude Code login its lease took.
        let login = Uuid::new_v4();
        let lane = stamp_ai_access_mode_from_job_payload(
            message.clone(),
            &json!({"metadata": {"aiAccessMode": "claude-code"}}),
            Some(login),
        );
        assert_eq!(
            lane["claudeCode"],
            json!({ "version": 1, "loginId": login.to_string() })
        );
        assert_eq!(lane["aiAccessMode"], "claude-code");
        assert_eq!(lane["managedAiUsed"], false);
    }

    #[test]
    fn a_spent_provider_limit_never_reached_a_model() {
        for text in [
            "You\u{2019}ve hit your usage limit. Try again at Oct 23rd, 2026 8:40 AM.",
            "You've hit your usage limit. Upgrade to Pro or try again later.",
            "unexpected status 429 Too Many Requests: {\"error\":{\"type\":\"usage_limit_reached\"}}",
            "exceeded retry limit, last status: 429 Too Many Requests: insufficient_quota",
        ] {
            assert_eq!(
                managed_ai_failure_refund_reason(Some(text)),
                Some(PROVIDER_LIMIT_REJECTED_REFUND_REASON),
                "{text}"
            );
        }
        assert_eq!(
            managed_ai_failure_refund_reason(Some("proxy token missing credential_id")),
            Some(PROXY_AUTH_REJECTED_REFUND_REASON)
        );
        // A plain throttle may have cut a paid answer short.
        assert_eq!(
            managed_ai_failure_refund_reason(Some(
                "exceeded retry limit, last status: 429 Too Many Requests"
            )),
            None
        );
    }

    #[test]
    fn a_usage_receipt_with_an_answered_call_shows_the_model_was_reached() {
        let only_failed = json!([{"kind": "ai/task-usage", "calls": [
            {"phase": "routing", "outcome": "error"}]}]);
        assert!(!usage_receipt_shows_a_model_answered(&only_failed));
        let answered = json!([{"kind": "ai/task-usage", "calls": [
            {"phase": "routing", "outcome": "success"}, {"phase": "main", "outcome": "error"}]}]);
        assert!(usage_receipt_shows_a_model_answered(&answered));
        assert!(!usage_receipt_shows_a_model_answered(&json!([])));
        // A call carries usage only once a model response in it completed, so
        // a call that failed after an answer (a plan step, then a sign-in the
        // proxy could not renew) still shows the model was reached.
        let answered_then_failed = json!([{"kind": "ai/task-usage", "calls": [
            {"phase": "main", "outcome": "error", "usageStatus": "partial", "usage": {
                "input_tokens": 100, "cached_input_tokens": 0, "cache_write_input_tokens": 0,
                "output_tokens": 10, "reasoning_output_tokens": 0, "total_tokens": 110}}]}]);
        assert!(usage_receipt_shows_a_model_answered(&answered_then_failed));
        let unknown = json!([{"kind": "ai/task-usage", "calls": [
            {"phase": "main", "outcome": "error", "usageStatus": "unknown"}]}]);
        assert!(!usage_receipt_shows_a_model_answered(&unknown));
    }

    #[test]
    fn a_request_the_ai_refused_as_sent_never_reached_a_model() {
        // The proxy answers with a status only before it streams anything, so
        // a client error other than a timeout or a throttle was decided before
        // any model answered: the proxy's own 400, or the provider's 400, 404
        // or 413 that the proxy passes on.
        for text in [
            "unexpected status 400 Bad Request: The upstream provider rejected the request., url: http://proxy:8789/v1/responses",
            "unexpected status 404 Not Found: The upstream provider rejected the request., url: http://proxy:8789/v1/responses",
            "unexpected status 400 Bad Request: service_tier \"flex\" is not available on this credential, url: http://proxy:8789/v1/responses",
            "unexpected status 413 Payload Too Large: length limit exceeded, url: http://proxy:8789/v1/responses",
        ] {
            assert_eq!(
                managed_ai_failure_refund_reason(Some(text)),
                Some(REQUEST_REJECTED_REFUND_REASON),
                "{text}"
            );
        }
        for text in [
            "unexpected status 408 Request Timeout: The upstream provider rejected the request., url: http://proxy:8789/v1/responses",
            "unexpected status 429 Too Many Requests",
            "unexpected status 500 Internal Server Error",
            "unexpected status 400 Bad Request: after unexpected status 502 Bad Gateway: The upstream request failed.",
            "unexpected status 4000",
            "the request returned status 400",
        ] {
            assert_eq!(managed_ai_failure_refund_reason(Some(text)), None, "{text}");
        }
    }

    #[test]
    fn turn_usage_is_absent_when_the_turn_reported_none() {
        // The runtime leaves `usage` out of a turn that reported none and keeps only the
        // thread's running total. That must read as no usage, so the flat reserve stands.
        let thread_total =
            json!({"input_tokens":150_000,"cached_input_tokens":135_000,"output_tokens":3_000});
        let unreported = json!([{"kind":"codex/run-log","events":[
            {"type":"turn.completed","threadTotalUsage":thread_total}
        ]}]);
        assert!(extract_turn_usage_from_artifacts(&unreported).is_none());

        let reported = json!([{"kind":"codex/run-log","events":[
            {"type":"turn.completed","usageScope":"turn","threadTotalUsage":thread_total,
                "usage":{"input_tokens":50_000,"cached_input_tokens":45_000,"output_tokens":1_000}}
        ]}]);
        let usage = extract_turn_usage_from_artifacts(&reported).expect("the turn's usage");
        assert_eq!(
            (
                usage.input_tokens,
                usage.cached_input_tokens,
                usage.output_tokens
            ),
            (50_000, 45_000, 1_000)
        );

        // A zero usage is not the same: it prices to nothing and refunds the whole reserve.
        let config = crate::tests::build_app_config(
            crate::tests::test_origin_private_key(),
            crate::tests::test_origin_public_key(),
            "test-key",
        );
        let zero = crate::credits::calculate_managed_ai_usage_charge(
            &config,
            ManagedAiTokenUsage {
                input_tokens: 0,
                cached_input_tokens: 0,
                output_tokens: 0,
            },
        );
        assert!(zero.reserve_units > 0);
        assert_eq!(zero.charged_units, 0);
        assert_eq!(zero.adjustment_units, -zero.reserve_units);
    }

    /// What a job's web searches cost comes from its completion's own report, whatever its run
    /// logs hold: a turn that ended in an error has no `turn.completed`, and a recovery retry's
    /// run log comes after the first attempt's, whose usage is the one charged for tokens.
    /// Several reports add up; a completion that searched nothing has none.
    #[test]
    fn web_search_usage_is_read_from_the_jobs_own_report() {
        let report = |searches: u64, input: u64, output: u64| {
            json!({"kind": "ai/web-search-usage", "searches": searches, "input_tokens": input,
                   "cached_input_tokens": 0, "output_tokens": output})
        };
        let usage =
            json!({"input_tokens":50_000,"cached_input_tokens":45_000,"output_tokens":1_000});
        let retried = json!([
            {"kind":"codex/run-log","metadata":{"attempt":1},
             "events":[{"type":"turn.completed","usageScope":"turn","usage":usage}]},
            {"kind":"codex/run-log","events":[{"type":"turn.completed","usageScope":"turn",
                                               "usage":usage}]},
            report(2, 16_824, 782),
        ]);
        assert_eq!(
            extract_web_search_usage_from_artifacts(&retried),
            Some(crate::credits::ManagedAiWebSearchUsage {
                searches: 2,
                input_tokens: 16_824,
                cached_input_tokens: 0,
                output_tokens: 782,
            })
        );
        let failed = json!([{"kind":"codex/run-log","events":[]}, report(1, 8_412, 391),
                             report(1, 8_412, 391)]);
        assert_eq!(
            extract_web_search_usage_from_artifacts(&failed).map(|usage| usage.searches),
            Some(2)
        );
        for unsearched in [
            json!([{"kind":"codex/run-log","events":[]}]),
            json!([report(0, 0, 0)]),
            json!({"kind": "ai/web-search-usage", "searches": 3}),
            JsonValue::Null,
        ] {
            assert_eq!(
                extract_web_search_usage_from_artifacts(&unsearched),
                None,
                "{unsearched}"
            );
        }
    }

    #[test]
    fn turn_usage_is_read_past_an_artifact_without_a_kind_or_a_log_without_events() {
        let usage = json!({"input_tokens":86_110,"cached_input_tokens":63_488,"output_tokens":339});
        let artifacts = json!([
            {"payload": {}},
            {"kind": 7},
            {"kind": "codex/run-log", "metadata": {"attempt": 1}},
            {"kind": "codex/run-log", "events": [
                {"type": "item.completed", "item": {"type": "agent_message", "text": "Stopped."}},
                {"type": "turn.completed", "usageScope": "turn", "usage": usage}
            ]}
        ]);
        let usage = extract_turn_usage_from_artifacts(&artifacts).expect("the turn's usage");
        assert_eq!(
            (
                usage.input_tokens,
                usage.cached_input_tokens,
                usage.output_tokens
            ),
            (86_110, 63_488, 339)
        );
    }

    #[test]
    fn completion_silences_only_successful_explicit_declines() {
        assert!(completion_is_successful_explicit_decline(
            "succeeded",
            Some("NO_RESPONSE"),
            None,
            true,
            false,
        ));
        assert!(completion_is_successful_explicit_decline(
            "succeeded",
            None,
            None,
            false,
            true,
        ));
        assert!(completion_is_successful_explicit_decline(
            "succeeded",
            Some("  "),
            None,
            false,
            true,
        ));

        for (outcome, summary, error, evaluating, declined) in [
            ("succeeded", None, None, true, false),
            ("succeeded", Some("A real finding"), None, true, false),
            ("succeeded", Some("A real finding"), None, false, true),
            (
                "failed",
                Some("NO_RESPONSE"),
                Some("scan failed"),
                true,
                false,
            ),
            ("canceled", Some("NO_RESPONSE"), None, true, false),
            (
                "succeeded",
                Some("NO_RESPONSE"),
                Some("scan failed"),
                true,
                false,
            ),
            ("succeeded", Some("NO_RESPONSE"), None, false, false),
        ] {
            assert!(
                !completion_is_successful_explicit_decline(
                    outcome, summary, error, evaluating, declined,
                ),
                "unexpected silence for outcome={outcome}, summary={summary:?}, error={error:?}"
            );
        }
    }

    #[test]
    fn completion_content_changes_are_scoped_to_authenticated_evaluations() {
        assert_eq!(
            select_completion_message_content(
                "failed",
                Some("legacy summary"),
                Some("failure detail"),
                false,
            ),
            Some("legacy summary")
        );
        assert_eq!(
            select_completion_message_content(
                "failed",
                Some("NO_RESPONSE"),
                Some("failure detail"),
                true,
            ),
            Some("failure detail")
        );
        assert_eq!(
            select_completion_message_content("succeeded", Some("   "), None, true),
            None
        );
        assert_eq!(
            select_completion_message_content("succeeded", Some("   "), None, false),
            Some("   ")
        );
        assert_eq!(
            select_completion_message_content(
                "succeeded",
                Some("NO_RESPONSE"),
                Some("failure detail"),
                true,
            ),
            Some("failure detail")
        );
        assert_eq!(
            select_completion_message_content("succeeded", Some("NO_RESPONSE"), Some("   "), true,),
            None
        );
    }

    #[test]
    fn participation_visibility_matches_delivered_metadata_and_activity() {
        for kind in NON_CONVERSATIONAL_AGENT_MESSAGE_TYPES {
            for kind in [kind.to_string(), format!(" {} ", kind.to_uppercase())] {
                let delivered = build_agent_update_metadata(&Uuid::nil(), Some(&kind), None);
                assert!(!agent_message_can_drive_evaluation(
                    Some(&kind),
                    Some(&delivered)
                ));
                assert!(!crate::activity::is_visible_reply(
                    "assistant",
                    None,
                    "progress",
                    &delivered
                ));
            }
        }
        for kind in [
            None,
            Some("assistant"),
            Some("secret_request"),
            Some("multi_agent_plan"),
            Some("action_request"),
            Some("goal_update"),
            Some("integration_request"),
        ] {
            let delivered = build_agent_update_metadata(&Uuid::nil(), kind, None);
            assert!(agent_message_can_drive_evaluation(kind, Some(&delivered)));
            assert!(crate::activity::is_visible_reply(
                "assistant",
                None,
                "answer",
                &delivered
            ));
        }
        for kind in ["goal_update", "status"] {
            for hidden in [json!(true), json!(false), json!("true"), JsonValue::Null] {
                let delivered = build_agent_update_metadata(
                    &Uuid::nil(),
                    Some(kind),
                    Some(json!({
                        "kind": "agent_message", "presentation": {"hidden": hidden}
                    })),
                );
                assert_eq!(delivered["details"]["presentation"]["hidden"], hidden);
                assert_eq!(
                    agent_message_can_drive_evaluation(Some(kind), Some(&delivered)),
                    hidden != json!(true)
                );
                assert_eq!(
                    crate::activity::is_visible_reply("assistant", None, "answer", &delivered),
                    hidden != json!(true)
                );
            }
        }
        let top_level_hidden = json!({"presentation":{"hidden":true}});
        assert!(!agent_message_can_drive_evaluation(
            None,
            Some(&top_level_hidden)
        ));
        assert!(!crate::activity::is_visible_reply(
            "assistant",
            None,
            "answer",
            &top_level_hidden
        ));
    }

    #[test]
    fn only_marked_commentary_is_said_along_the_way() {
        let said = |phase: JsonValue| {
            build_agent_update_metadata(
                &Uuid::nil(),
                Some("status"),
                Some(json!({ "kind": "agent_message", "event": {
                    "type": "item.completed",
                    "item": { "type": "agent_message", "phase": phase, "text": "Checking." }
                }})),
            )
        };
        assert!(agent_message_is_said_along_the_way(&said(json!(
            "commentary"
        ))));
        // A model that names no phase may have answered with these words.
        for phase in [json!("final_answer"), json!("partial_answer"), json!(null)] {
            assert!(
                !agent_message_is_said_along_the_way(&said(phase.clone())),
                "{phase}"
            );
        }
        assert!(!agent_message_is_said_along_the_way(
            &build_agent_update_metadata(&Uuid::nil(), Some("action_request"), None)
        ));
    }

    #[test]
    fn plain_text_final_status_can_drive_an_authenticated_evaluation() {
        assert!(agent_message_can_drive_evaluation(
            Some("status"),
            Some(&json!({
                "kind": "agent_message",
                "event": { "type": "item.completed" }
            })),
        ));
        assert!(!agent_message_can_drive_evaluation(
            Some("status"),
            Some(&json!({ "kind": "runtime_status" })),
        ));
        assert!(agent_message_can_drive_evaluation(Some("assistant"), None,));
    }

    #[test]
    fn automation_evaluation_preamble_explains_the_success_only_protocol() {
        let metadata = json!({
            "groupParticipation": {
                "decision": "agent_evaluation",
                "reason": crate::group_participation::AUTOMATION_NOTHING_TO_REPORT_REASON,
                "enforcedBy": "runtime-controller"
            }
        });

        let preamble = build_agent_evaluation_preamble(&metadata, false);

        assert!(preamble.contains("Scheduled automation run"));
        assert!(preamble.contains("nothing worth reporting"));
        assert!(preamble.contains("read-only unless explicitly asked to write"));
        assert!(preamble.contains("Never use NO_RESPONSE for an error"));
        assert_eq!(preamble, build_agent_evaluation_preamble(&metadata, true));
    }

    #[test]
    fn an_ambient_preamble_says_how_to_decide_where_no_skill_is_loaded() {
        let metadata = json!({
            "agent": { "handle": "claude", "displayName": "Claude" },
            "groupParticipation": {
                "decision": "agent_evaluation",
                "reason": crate::group_participation::SKILL_MODE_AMBIENT_REASON,
                "enforcedBy": "runtime-controller"
            }
        });
        for (lane, decides_by) in [
            (false, "per the instafy-group-participation skill."),
            (true, "It is not yours if it is addressed to a person,"),
        ] {
            let preamble = build_agent_evaluation_preamble(&metadata, lane);
            assert!(
                preamble.starts_with(
                    "[Ambient group turn — nobody addressed you (Claude, @claude) directly."
                ),
                "{preamble}"
            );
            assert!(preamble.contains(decides_by), "{preamble}");
            assert_eq!(preamble.contains("skill"), !lane, "{preamble}");
            assert!(preamble.contains("reply with exactly NO_RESPONSE and nothing else"));
            assert!(preamble.contains("first say in one short sentence what you will do"));
        }
    }

    /// The predicates of `sql`'s `where` clause in order, whitespace
    /// collapsed: everything between `where` and the `for update` or
    /// `returning` that ends it, split on `and`.
    fn where_predicates(sql: &str) -> Vec<String> {
        let sql = sql.split_whitespace().collect::<Vec<_>>().join(" ");
        let clause = sql.split(" where ").nth(1).expect("a where clause");
        let clause = clause.split(" for update").next().unwrap_or(clause);
        let clause = clause.split(" returning ").next().unwrap_or(clause);
        clause.split(" and ").map(str::to_string).collect()
    }

    #[test]
    fn agent_message_delivery_locks_the_exact_live_job_row() {
        let sql = AGENT_MESSAGE_JOB_SELECT_SQL.to_ascii_lowercase();
        assert!(sql.contains("from agent_jobs"));
        assert_eq!(
            sql.matches("for update").count(),
            1,
            "job row must be locked exactly once"
        );
        // Only the runtime that leased the job posts to it, while it is
        // leased: no coalesce lets a job no runtime holds match, and no
        // engine case gives local-engine turns a rule of their own.
        assert_eq!(
            where_predicates(&sql),
            [
                "id = $1",
                "project_id = $2",
                "status = 'leased'",
                "leased_by_runtime_id = $3",
            ]
        );
        assert!(!sql.contains("coalesce"));
    }

    #[test]
    fn agent_completion_ends_only_a_job_its_own_runtime_holds() {
        let sql = AGENT_COMPLETE_JOB_UPDATE_SQL.to_ascii_lowercase();
        assert!(sql.starts_with("update agent_jobs"));
        // Only the runtime that leased the job ends it, while it is leased:
        // never a queued job, never through a coalesce that lets a job no
        // runtime holds match, and with no check of the lease's expiry, so a
        // lapsed lease that nothing requeued still ends.
        assert_eq!(
            where_predicates(&sql),
            [
                "id = $1",
                "project_id = $2",
                "status = 'leased'",
                "leased_by_runtime_id = $8",
            ]
        );
        assert!(!sql.contains("coalesce(leased_by_runtime_id"));
        assert!(!sql.contains("'queued'"));
        assert!(!sql.contains("lease_expires_at >"));
    }

    #[test]
    fn runtime_scoped_agent_cannot_override_identity_when_strict_mode_is_off() {
        let token_runtime = Uuid::new_v4();
        let victim_runtime = Uuid::new_v4();

        assert!(runtime_override_matches_token_scope(
            Some(token_runtime),
            Some(token_runtime)
        ));
        assert!(!runtime_override_matches_token_scope(
            Some(token_runtime),
            Some(victim_runtime)
        ));
        // A body-supplied runtime ID is never an identity credential. This
        // must also fail when strict mode is off and the token is unscoped.
        assert!(!runtime_override_matches_token_scope(
            None,
            Some(victim_runtime)
        ));
    }

    #[test]
    fn personal_browser_runtime_must_be_live_self_hosted_and_attested_to_lease() {
        let owner = Uuid::new_v4();
        let personal = json!({
            "personalBrowser": {
                "enabled": true,
                "ownerUserId": owner.to_string(),
            }
        });

        assert!(runtime_record_can_lease(
            "self-hosted",
            "ready",
            &personal,
            true
        ));
        assert!(!runtime_record_can_lease(
            "docker", "ready", &personal, true
        ));
        assert!(!runtime_record_can_lease(
            "self-hosted",
            "stopped",
            &personal,
            true
        ));
        assert!(!runtime_record_can_lease(
            "self-hosted",
            "ready",
            &json!({ "personalBrowser": { "enabled": true } }),
            true
        ));
        assert!(runtime_record_can_lease(
            "docker",
            "running",
            &json!({ "agent": true }),
            false
        ));
        assert!(!runtime_record_can_lease(
            "self-hosted",
            "draining",
            &personal,
            true
        ));
    }

    #[test]
    fn heartbeat_only_continues_on_live_runtime_statuses() {
        assert!(runtime_status_can_heartbeat("ready"));
        assert!(runtime_status_can_heartbeat("running"));
        assert!(runtime_status_can_heartbeat("draining"));
        for status in [
            "requested",
            "launching",
            "stopping",
            "stopped",
            "offline",
            "removed",
            "error",
        ] {
            assert!(
                !runtime_status_can_heartbeat(status),
                "{status} must not renew an agent job lease"
            );
        }
    }

    #[test]
    fn agent_capabilities_require_a_current_active_runtime() {
        ensure_agent_token_runtime_is_active("ready")
            .expect("ready runtime must retain agent capabilities");
        ensure_agent_token_runtime_is_active("running")
            .expect("running runtime must retain agent capabilities");
        ensure_agent_token_runtime_is_active("draining")
            .expect("draining runtime must finish its active job");

        for status in [
            "requested",
            "launching",
            "stopping",
            "stopped",
            "offline",
            "removed",
            "error",
        ] {
            let (response_status, body) = ensure_agent_token_runtime_is_active(status)
                .expect_err("non-active runtime must lose agent capabilities");
            assert_eq!(response_status, StatusCode::UNAUTHORIZED);
            assert_eq!(body.0.message, "agent token runtime is no longer active");
        }
    }

    #[test]
    fn agent_token_generation_must_equal_active_runtime_lease() {
        let active_lease_id = Uuid::new_v4();
        ensure_agent_token_generation_matches(Some(active_lease_id), Some(active_lease_id))
            .expect("current hosted generation should be accepted");
        ensure_agent_token_generation_matches(None, None)
            .expect("unleased self-hosted runtime should be accepted");

        for token_lease_id in [None, Some(Uuid::new_v4())] {
            let (status, body) =
                ensure_agent_token_generation_matches(token_lease_id, Some(active_lease_id))
                    .expect_err("missing or stale hosted generation must be rejected");
            assert_eq!(status, StatusCode::UNAUTHORIZED);
            assert_eq!(
                body.0.message,
                "agent token runtime lease scope is no longer active"
            );
        }

        let (status, _) = ensure_agent_token_generation_matches(Some(active_lease_id), None)
            .expect_err("released generation must not authorize an unleased runtime");
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }

    #[test]
    fn self_hosted_agent_token_requires_exact_persisted_runtime_generation() {
        let current_generation = Uuid::new_v4();
        let stale_generation = Uuid::new_v4();
        let mut capabilities = json!({ "agent": true });

        let (status, body) =
            ensure_agent_token_runtime_binding_matches(&capabilities, None, None, None, true)
                .expect_err("unattested self-hosted runtime must be quarantined");
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert_eq!(
            body.0.message,
            "private self-hosted runtime is missing its controller owner attestation"
        );

        let owner = Uuid::new_v4();
        runtime::set_self_hosted_access_attestation(
            capabilities
                .as_object_mut()
                .expect("test capabilities object"),
            owner,
        );
        runtime::set_runtime_generation_capability(&mut capabilities, current_generation);
        ensure_agent_token_runtime_binding_matches(
            &capabilities,
            None,
            None,
            Some(current_generation),
            true,
        )
        .expect("current self-hosted generation should be accepted");

        for token_generation in [None, Some(stale_generation)] {
            let (status, body) = ensure_agent_token_runtime_binding_matches(
                &capabilities,
                None,
                None,
                token_generation,
                true,
            )
            .expect_err("unmarked or stale generation must fail after a successor is persisted");
            assert_eq!(status, StatusCode::UNAUTHORIZED);
            assert_eq!(
                body.0.message,
                "runtime token generation is no longer current"
            );
        }

        // Hosted runtime authority remains lease-bound; its self-hosted
        // generation marker is intentionally ignored.
        let hosted_lease = Uuid::new_v4();
        ensure_agent_token_runtime_binding_matches(
            &capabilities,
            Some(hosted_lease),
            Some(hosted_lease),
            Some(stale_generation),
            false,
        )
        .expect("hosted runtime behavior must remain lease-bound");
    }

    #[test]
    fn agent_token_verification_parses_and_requires_well_formed_lease_scope() {
        let config = crate::tests::build_app_config(
            crate::tests::test_origin_private_key(),
            crate::tests::test_origin_public_key(),
            "agent-token-lease-scope",
        );
        let project_id = Uuid::new_v4();
        let runtime_id = Uuid::new_v4();
        let lease_id = Uuid::new_v4();

        let mint = |lease_id: Option<String>| {
            crate::tokens::mint_scoped_token(
                &config,
                ScopedTokenRequest {
                    audience: runtime_id.to_string(),
                    subject: "runtime.test".to_string(),
                    project_id: project_id.to_string(),
                    origin_id: None,
                    runtime_id: Some(runtime_id.to_string()),
                    protocol: None,
                    scopes: vec!["agent.lease".to_string()],
                    lease_id,
                    run_id: None,
                    prefer_runtime: None,
                    ttl_seconds: Some(120),
                },
            )
            .expect("mint agent token")
            .token
        };

        let token = mint(Some(lease_id.to_string()));
        let context = verify_agent_token_with_scopes(&config, &token, &["agent.lease"])
            .expect("verify lease-bound token");
        assert_eq!(context.project_id, project_id);
        assert_eq!(context.runtime_id, Some(runtime_id));
        assert_eq!(context.lease_id, Some(lease_id));

        let malformed = mint(Some("not-a-uuid".to_string()));
        let (status, body) = verify_agent_token_with_scopes(&config, &malformed, &["agent.lease"])
            .expect_err("malformed lease claim must fail closed");
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert_eq!(body.0.message, "agent token runtime lease scope invalid");
    }

    #[test]
    fn build_agent_lease_metrics_captures_runtime_handle_and_queue_wait() {
        let queued_at = DateTime::parse_from_rfc3339("2026-05-12T10:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let leased_at = DateTime::parse_from_rfc3339("2026-05-12T10:00:02.250Z")
            .unwrap()
            .with_timezone(&Utc);
        let completed_at = DateTime::parse_from_rfc3339("2026-05-12T10:00:06.500Z")
            .unwrap()
            .with_timezone(&Utc);
        let runtime_id = Uuid::parse_str("11111111-1111-4111-8111-111111111111").unwrap();

        let metrics = build_agent_lease_metrics(
            &json!({
                "metadata": {
                    "agent": {
                        "handle": "@Octo"
                    }
                }
            }),
            queued_at,
            Some(leased_at),
            Some(completed_at),
            2,
            Some(runtime_id),
            Some(3),
        );

        assert_eq!(metrics.queue_wait_ms, Some(2250));
        assert_eq!(metrics.wall_time_ms, Some(4250));
        assert_eq!(metrics.completed_at, Some(completed_at));
        assert_eq!(metrics.lease_attempts, 2);
        assert_eq!(metrics.leased_by_runtime_id, Some(runtime_id));
        assert_eq!(metrics.tool_update_count, Some(3));
        assert_eq!(metrics.agent_handle.as_deref(), Some("octo"));
    }

    #[test]
    fn build_agent_update_metadata_wraps_details() {
        let job_id = Uuid::parse_str("00000000-0000-0000-0000-000000000000").unwrap();
        let details = json!({
            "kind": "agent_message",
            "event": { "type": "item.completed" }
        });

        let metadata = build_agent_update_metadata(&job_id, Some("status"), Some(details));
        assert_eq!(metadata["source"], json!("agent"));
        assert_eq!(metadata["kind"], json!("update"));
        assert_eq!(metadata["messageType"], json!("status"));
        assert!(metadata.get("details").is_some());
        let details_obj = metadata["details"].as_object().expect("details map");
        assert_eq!(
            details_obj.get("kind").and_then(JsonValue::as_str),
            Some("agent_message")
        );
    }

    #[test]
    fn agent_message_lifts_a_valid_activity_to_the_top_level() {
        let job_id = Uuid::parse_str("00000000-0000-0000-0000-000000000000").unwrap();
        let activity = json!({
            "v": 1, "key": "pack/interactive-map/uw/add-point", "role": "content",
            "live": "Looking up places",
            "done": { "one": "looked up a place", "other": "looked up {n} places", "some": "looked up places" },
            "count": null, "also": [
                { "key": "pack/interactive-map/uw/validate", "role": "outcome", "live": "Checking the map",
                  "done": "built the map", "when": "success", "count": 1 }
            ]
        });
        let details = json!({
            "kind": "codex_command_execution",
            "command": "bash -lc 'uw add-point …'",
            "activity": activity,
        });
        let metadata =
            build_agent_update_metadata(&job_id, Some("command_execution"), Some(details));
        assert_eq!(metadata["source"], json!("agent"));
        assert_eq!(metadata["activity"], activity);
        assert!(metadata["details"].get("activity").is_none());
        assert_eq!(
            metadata["details"]["kind"],
            json!("codex_command_execution")
        );
    }

    #[test]
    fn agent_message_drops_an_activity_with_a_url_or_markup() {
        let job_id = Uuid::parse_str("00000000-0000-0000-0000-000000000000").unwrap();
        for bad in [
            json!({ "v": 1, "key": "a", "role": "quiet", "live": "Open https://example.com", "count": 1 }),
            json!({ "v": 1, "key": "a", "role": "quiet", "live": "Visit evil.example", "count": 1 }),
            json!({ "v": 1, "key": "a", "role": "content", "live": "Reading", "done": "<img src=x>", "count": 1 }),
            json!({ "v": 1, "key": "a", "role": "content", "live": "Reading", "done": "[read](http://x)", "count": 1 }),
            json!({ "v": 1, "key": "a", "role": "quiet", "live": "Reading\u{202e}pages", "count": 1 }),
            json!({ "v": 1, "key": "a", "role": "quiet", "live": "Reading", "count": 1, "html": "<b>" }),
            json!("Looked up 14 places"),
        ] {
            let metadata = build_agent_update_metadata(
                &job_id,
                Some("command_execution"),
                Some(json!({ "kind": "codex_command_execution", "activity": bad })),
            );
            assert!(metadata.get("activity").is_none(), "{metadata}");
            assert!(metadata["details"].get("activity").is_none(), "{metadata}");
        }
    }

    #[test]
    fn build_agent_update_metadata_promotes_multi_agent_plan_details() {
        let job_id = Uuid::parse_str("00000000-0000-0000-0000-000000000000").unwrap();
        let details = json!({
            "messageType": "multi_agent_plan",
            "details": {
                "type": "multi_agent_plan",
                "mode": "read_only",
                "agents": [
                    {
                        "handle": "source-review",
                        "prompt": "Inspect source."
                    }
                ]
            }
        });

        let metadata =
            build_agent_update_metadata(&job_id, Some("multi_agent_plan"), Some(details));

        assert_eq!(metadata["messageType"], json!("multi_agent_plan"));
        assert_eq!(
            metadata["multiAgentPlan"]["agents"][0]["handle"],
            json!("source-review")
        );
        assert_eq!(metadata["details"]["details"]["mode"], json!("read_only"));
    }

    #[test]
    fn sanitize_json_for_postgres_replaces_nested_nul_characters() {
        let value = sanitize_json_for_postgres(json!({
            "content": "before\u{0000}after",
            "events": [
                {
                    "output": "line\u{0000}tail"
                }
            ],
            "ok": true
        }));

        assert_eq!(value["content"], json!("before\u{FFFD}after"));
        assert_eq!(value["events"][0]["output"], json!("line\u{FFFD}tail"));
        assert_eq!(value["ok"], json!(true));
    }

    #[test]
    fn agent_history_excludes_progress_updates() {
        let job_id = Uuid::parse_str("00000000-0000-0000-0000-000000000000").unwrap();
        let command_update = build_agent_update_metadata(
            &job_id,
            Some("command_execution"),
            Some(json!({ "command": "python AGENTS.py" })),
        );
        assert!(!should_include_message_in_agent_history(
            "assistant",
            &command_update,
            Some("command_execution"),
        ));

        let plan_update = build_agent_update_metadata(
            &job_id,
            Some("multi_agent_plan"),
            Some(json!({ "mode": "read_only" })),
        );
        assert!(!should_include_message_in_agent_history(
            "assistant",
            &plan_update,
            Some("multi_agent_plan"),
        ));

        let usage_update = json!({
            "source": "agent",
            "messageType": "token_usage",
        });
        assert!(!should_include_message_in_agent_history(
            "assistant",
            &usage_update,
            Some("token_usage"),
        ));

        let reasoning_update = json!({
            "source": "agent",
            "kind": "codex_reasoning",
            "messageType": "reasoning",
        });
        assert!(!should_include_message_in_agent_history(
            "assistant",
            &reasoning_update,
            Some("reasoning"),
        ));

        // The one carve-out: a secret card wears the same in-progress stamp as
        // everything above, and must survive it anyway, or the agent cannot see
        // that it has already asked.
        let secret_card = build_agent_update_metadata(
            &job_id,
            Some("secret_request"),
            Some(json!({ "name": "NOTION_API_KEY" })),
        );
        assert_eq!(secret_card["kind"], json!("update"));
        assert_eq!(secret_card["outcome"], json!("in_progress"));
        assert!(should_include_message_in_agent_history(
            "assistant",
            &secret_card,
            Some("secret_request"),
        ));
    }

    #[test]
    fn agent_history_leaves_out_the_line_that_ends_a_quiet_run() {
        let job_id = Uuid::parse_str("00000000-0000-0000-0000-000000000000").unwrap();
        let mut line = build_agent_message_metadata(
            "succeeded",
            Some("codex-embedded"),
            Some(1),
            &JsonValue::Null,
            None,
            &job_id,
            &[],
        );
        assert!(should_include_message_in_agent_history(
            "assistant",
            &line,
            None
        ));
        end_quiet_run_with(&mut line);
        assert_eq!(line["messageType"], json!("status"));
        assert_eq!(line["outcome"], json!("succeeded"));
        assert!(!should_include_message_in_agent_history(
            "assistant",
            &line,
            Some("status"),
        ));
        // It is no reply either: not on Home, and not to the run it ends.
        assert!(!agent_message_can_drive_evaluation(
            Some("status"),
            Some(&line)
        ));
        assert!(!crate::activity::is_visible_reply(
            "assistant",
            None,
            crate::group_participation::NOTHING_TO_REPORT,
            &line
        ));
    }

    /// A local test, Nov 7: a page built after three question turns in the
    /// browser read each of them as `{"findings":[]}`, and read their three
    /// sites again itself. Each turn's findings note, which a later building
    /// turn reads it by, wears a progress row's stamp, and the history left it
    /// out with the progress rows. It stays now, whichever details hold it;
    /// any other status row with that stamp is still progress.
    #[test]
    fn agent_history_keeps_a_browser_turns_findings_note() {
        let job_id = Uuid::parse_str("00000000-0000-0000-0000-000000000000").unwrap();
        let findings = json!({ "pages": 1, "pagesRead": 0 });
        for details in [
            json!({ "kind": "agent_message", "browserFindings": findings }),
            json!({ "details": { "kind": "agent_message", "browserFindings": findings } }),
        ] {
            let note = build_agent_update_metadata(&job_id, Some("status"), Some(details.clone()));
            assert_eq!(note["kind"], json!("update"));
            assert_eq!(note["outcome"], json!("in_progress"));
            assert!(
                should_include_message_in_agent_history("assistant", &note, Some("status")),
                "{details}"
            );
        }
        let status = build_agent_update_metadata(
            &job_id,
            Some("status"),
            Some(json!({ "kind": "agent_message" })),
        );
        assert!(!should_include_message_in_agent_history(
            "assistant",
            &status,
            Some("status"),
        ));
    }

    /// Oct 1: a backend release stopped the hosted runtime, the person pressed
    /// Try again, and dispatch stored "Workspace startup failed. Open Machines
    /// to reconnect Instafy Cloud." as an assistant row. The job ran once the
    /// runtime was back, read that row as its own last reply, and told the
    /// person to reconnect a workspace it was running in.
    #[test]
    fn agent_history_leaves_out_dispatch_runtime_alerts() {
        let startup_failed = crate::dispatch::build_runtime_alert_conversation_metadata(
            json!({
                "reason": "runtime_not_ready",
                "detail": "status=stopped",
                "reconnect": { "status": "failed", "error": "no capacity" },
            }),
            Some(json!({ "id": "11111111-1111-1111-1111-111111111111", "handle": "octo" })),
        );
        assert!(!should_include_message_in_agent_history(
            "assistant",
            &startup_failed,
            None,
        ));
        // Every other dispatch reason, and an older alert with none, which the
        // Studio also words as a runtime start notice.
        for details in [
            json!({ "reason": "runtime_unavailable" }),
            json!({ "reason": "runtime_inspection_failed", "detail": "status=500" }),
            json!({ "reason": "runtime_not_ready", "detail": "status=starting" }),
            json!({}),
            JsonValue::Null,
        ] {
            let alert = crate::dispatch::build_runtime_alert_conversation_metadata(details, None);
            assert!(
                !should_include_message_in_agent_history("assistant", &alert, None),
                "{alert}"
            );
        }

        // A scheduled run that could not start wears the same kind, but no job
        // ran, the Studio keeps showing it, and its cause can still hold: the
        // agent has to be able to see it when the person asks why the run did
        // not happen.
        let launch_failed = json!({
            "source": "controller",
            "kind": "runtime_alert",
            "messageType": "runtime_alert",
            "details": {
                "reason": "automation_launch_failed",
                "automationId": "22222222-2222-2222-2222-222222222222",
                "automationName": "Morning books",
                "failureCode": "automation_access_denied",
            },
        });
        assert!(should_include_message_in_agent_history(
            "assistant",
            &launch_failed,
            Some("runtime_alert"),
        ));
        // Read the way the Studio reads it: trimmed, any case, or at the top
        // level of an older notice.
        assert!(should_include_message_in_agent_history(
            "assistant",
            &json!({
                "source": "controller",
                "kind": "runtime_alert",
                "details": { "reason": " Automation_Launch_Failed " },
            }),
            None,
        ));
        assert!(should_include_message_in_agent_history(
            "assistant",
            &json!({
                "source": "controller",
                "kind": "runtime_alert",
                "reason": "automation_launch_failed",
            }),
            None,
        ));

        // What the person stopped, a run's own failure and a standing secret
        // card all stay.
        assert!(should_include_message_in_agent_history(
            "assistant",
            &json!({
                "source": "controller",
                "kind": "run_cancellation",
                "details": { "reason": "Stopped by the person." },
            }),
            None,
        ));
        let job_id = Uuid::parse_str("00000000-0000-0000-0000-000000000000").unwrap();
        let failed_run = build_agent_message_metadata(
            "failed",
            Some("codex-embedded"),
            None,
            &JsonValue::Null,
            Some("exceeded retry limit, last status: 429 Too Many Requests"),
            &job_id,
            &[],
        );
        assert!(should_include_message_in_agent_history(
            "assistant",
            &failed_run,
            Some("error"),
        ));
        let secret_card = build_agent_update_metadata(
            &job_id,
            Some("secret_request"),
            Some(json!({ "name": "FREEFINANCE_CLIENT_ID" })),
        );
        assert!(should_include_message_in_agent_history(
            "assistant",
            &secret_card,
            Some("secret_request"),
        ));
        // A person cannot hide their own words by claiming the kind.
        assert!(should_include_message_in_agent_history(
            "user",
            &json!({ "source": "controller", "kind": "runtime_alert" }),
            None,
        ));
    }

    /// Sep 26: a run failed on a provider 429 and its stored text, "exceeded
    /// retry limit, last status: 429 Too Many Requests", was replayed as an
    /// ordinary assistant turn. Next to a startup notice it read as a workspace
    /// failure, and the agent repeated "the last status was 429" to the person.
    #[test]
    fn agent_history_labels_failed_runs_for_the_agent() {
        let job_id = Uuid::parse_str("00000000-0000-0000-0000-000000000000").unwrap();
        let failed_metadata = |error: &str| {
            build_agent_message_metadata(
                "failed",
                Some("codex-embedded"),
                None,
                &JsonValue::Null,
                Some(error),
                &job_id,
                &[],
            )
        };

        let rate_limited = "exceeded retry limit, last status: 429 Too Many Requests";
        assert_eq!(
            failed_run_label_for_agent_history(
                "assistant",
                &failed_metadata(rate_limited),
                Some("error"),
                rate_limited,
            )
            .as_deref(),
            Some(
                "(An earlier attempt stopped before finishing because the AI provider was \
                 limiting requests. That was not a workspace problem, and it has passed.)"
            ),
        );

        // Any other failure keeps the first line of its reason.
        let missing_final = "Codex completed without returning a final assistant message after retry.\nThe run trace contains the raw Codex events.";
        assert_eq!(
            failed_run_label_for_agent_history(
                "assistant",
                &failed_metadata(missing_final),
                Some("error"),
                missing_final,
            )
            .as_deref(),
            Some(
                "(An earlier attempt stopped before finishing. Reason: Codex completed \
                 without returning a final assistant message after retry.)"
            ),
        );

        // A quota that is spent does not pass, so it is not called a rate limit.
        let quota = "exceeded retry limit, last status: 429 Too Many Requests: insufficient_quota";
        assert_eq!(
            failed_run_label_for_agent_history(
                "assistant",
                &failed_metadata(quota),
                Some("error"),
                quota,
            )
            .as_deref(),
            Some(
                "(An earlier attempt stopped before finishing. Reason: exceeded retry \
                 limit, last status: 429 Too Many Requests: insufficient_quota)"
            ),
        );

        // A long reason is cut to 200 characters.
        let long_reason = format!("  \n{}", "x".repeat(500));
        let label = failed_run_label_for_agent_history(
            "assistant",
            &failed_metadata(&long_reason),
            Some("error"),
            &long_reason,
        )
        .expect("failed run label");
        let reason = label
            .strip_prefix("(An earlier attempt stopped before finishing. Reason: ")
            .and_then(|rest| rest.strip_suffix(')'))
            .expect("reason inside the label");
        assert_eq!(reason.chars().count(), FAILED_RUN_REASON_MAX_CHARS);
        assert!(reason.ends_with('\u{2026}'));

        // A failure with no text at all still says the attempt stopped.
        assert_eq!(
            failed_run_label_for_agent_history(
                "assistant",
                &failed_metadata(""),
                Some("error"),
                " \n ",
            )
            .as_deref(),
            Some("(An earlier attempt stopped before finishing.)"),
        );

        // Either stamp is enough on an agent row.
        assert!(failed_run_label_for_agent_history(
            "assistant",
            &json!({ "source": "agent", "outcome": "failed" }),
            None,
            rate_limited,
        )
        .is_some());
        assert!(failed_run_label_for_agent_history(
            "assistant",
            &json!({ "source": "agent", "outcome": "succeeded" }),
            Some("error"),
            rate_limited,
        )
        .is_some());

        // Everything else passes through as stored: answers, the person's own
        // words, and the controller's failure notices, which already speak
        // for themselves.
        let succeeded = build_agent_message_metadata(
            "succeeded",
            Some("codex-embedded"),
            None,
            &JsonValue::Null,
            None,
            &job_id,
            &[],
        );
        assert_eq!(
            failed_run_label_for_agent_history("assistant", &succeeded, None, rate_limited),
            None
        );
        assert_eq!(
            failed_run_label_for_agent_history(
                "user",
                &failed_metadata(rate_limited),
                Some("error"),
                rate_limited,
            ),
            None
        );
        assert_eq!(
            failed_run_label_for_agent_history(
                "assistant",
                &json!({
                    "source": "controller",
                    "kind": "managed_ai_hosted_runtime_required",
                    "outcome": "failed",
                    "messageType": "error",
                }),
                Some("error"),
                "Managed AI runs only on Instafy Cloud.",
            ),
            None
        );
    }

    /// The payload carries each row's metadata next to its content, and a
    /// failed run's metadata repeats the raw error as `errorMessage`. A label
    /// on the content alone would leave the raw text one field away.
    #[test]
    fn agent_history_relabel_takes_the_raw_error_out_of_the_metadata_too() {
        let job_id = Uuid::parse_str("00000000-0000-0000-0000-000000000000").unwrap();
        let rate_limited = "exceeded retry limit, last status: 429 Too Many Requests";
        let mut metadata = build_agent_message_metadata(
            "failed",
            Some("codex-embedded"),
            None,
            &JsonValue::Null,
            Some(rate_limited),
            &job_id,
            &[],
        );
        assert_eq!(metadata["errorMessage"], json!(rate_limited));
        let mut content = rate_limited.to_string();
        relabel_failed_run_for_agent_history(
            "assistant",
            Some("error"),
            &mut content,
            &mut metadata,
        );
        assert_eq!(content, PROVIDER_RATE_LIMITED_HISTORY_LABEL);
        assert!(metadata.get("errorMessage").is_none(), "{metadata}");
        // The rest of the metadata still tells the runtime whose row it is.
        assert_eq!(metadata["source"], json!("agent"));
        assert_eq!(metadata["outcome"], json!("failed"));
        assert_eq!(metadata["jobId"], json!(job_id.to_string()));

        // A row that gets no label keeps its content and metadata as stored.
        let mut answer_metadata = json!({
            "source": "agent",
            "outcome": "succeeded",
            "errorMessage": "kept",
        });
        let before = answer_metadata.clone();
        let mut answer = "Done.".to_string();
        relabel_failed_run_for_agent_history("assistant", None, &mut answer, &mut answer_metadata);
        assert_eq!(answer, "Done.");
        assert_eq!(answer_metadata, before);
    }

    #[test]
    fn provider_rate_limit_matches_the_studio_failure_card() {
        // The same list the frontend's runFailurePresentation test reads. A
        // pattern changed on one side and not the other fails here first.
        let parsed: JsonValue =
            serde_json::from_str(include_str!("run_failure_fixtures.json")).expect("fixtures");
        let cases = parsed["cases"].as_array().expect("cases array");
        assert!(cases.len() >= 15, "fixtures got thin: {}", cases.len());
        for case in cases {
            let text = case["text"].as_str().expect("text");
            let expected = case["providerRateLimited"].as_bool().expect("expected");
            assert_eq!(
                is_provider_rate_limited_failure(text),
                expected,
                "fixture {:?}",
                case["name"]
            );
            let label = failed_run_history_label(text);
            assert_eq!(
                label == PROVIDER_RATE_LIMITED_HISTORY_LABEL,
                expected,
                "fixture {:?}",
                case["name"]
            );
        }
    }

    #[test]
    fn agent_history_keeps_user_and_terminal_assistant_messages() {
        let terminal_message = json!({
            "source": "agent",
            "outcome": "succeeded",
            "jobId": "00000000-0000-0000-0000-000000000000"
        });

        assert!(should_include_message_in_agent_history(
            "assistant",
            &terminal_message,
            None,
        ));
        assert!(should_include_message_in_agent_history(
            "user",
            &json!({
                "source": "agent",
                "kind": "update",
                "outcome": "in_progress",
                "messageType": "command_execution"
            }),
            Some("command_execution"),
        ));
    }

    #[test]
    fn extract_ui_suggested_replies_prefers_array_and_dedupes() {
        let metadata = Some(json!({
            "ui": {
                "suggestedReplies": [
                    "  open the logs  ",
                    "Open the logs",
                    { "prompt": "run the migration" },
                    "",
                    "deploy to production"
                ],
                "suggestedReply": "fallback value"
            }
        }));

        let replies = extract_ui_suggested_replies(&metadata);
        assert_eq!(
            replies,
            vec![
                "open the logs".to_string(),
                "run the migration".to_string(),
                "deploy to production".to_string()
            ]
        );
    }

    #[test]
    fn build_agent_message_metadata_includes_suggested_replies() {
        let job_id = Uuid::parse_str("00000000-0000-0000-0000-000000000000").unwrap();
        let replies = vec!["open the logs".to_string(), "run the migration".to_string()];

        let metadata = build_agent_message_metadata(
            "succeeded",
            Some("codex-embedded"),
            Some(0),
            &JsonValue::Null,
            None,
            &job_id,
            &replies,
        );

        assert_eq!(metadata["ui"]["suggestedReplies"], json!(replies));
        assert_eq!(metadata["ui"]["suggestedRepliesMode"], json!("send"));
    }

    #[test]
    fn build_agent_message_metadata_marks_failed_outcomes_as_error() {
        let job_id = Uuid::parse_str("00000000-0000-0000-0000-000000000000").unwrap();

        let metadata = build_agent_message_metadata(
            "failed",
            Some("codex-embedded"),
            None,
            &JsonValue::Null,
            Some("Backend said no"),
            &job_id,
            &[],
        );

        assert_eq!(metadata["messageType"], json!("error"));
        assert_eq!(metadata["errorMessage"], json!("Backend said no"));
    }

    #[test]
    fn assistant_message_belongs_to_agent_scope_filters_other_agent_messages() {
        let planner_id = Uuid::parse_str("11111111-1111-1111-1111-111111111111").unwrap();

        assert!(assistant_message_belongs_to_agent_scope(
            &json!({
                "source": "agent",
                "agent": {
                    "id": planner_id,
                    "handle": "planner"
                }
            }),
            Some(&planner_id),
            Some("planner"),
        ));

        assert!(!assistant_message_belongs_to_agent_scope(
            &json!({
                "source": "agent",
                "agent": {
                    "id": "22222222-2222-2222-2222-222222222222",
                    "handle": "builder"
                }
            }),
            Some(&planner_id),
            Some("planner"),
        ));

        assert!(assistant_message_belongs_to_agent_scope(
            &json!({
                "source": "agent",
                "agent": {
                    "handle": "planner"
                }
            }),
            None,
            Some("planner"),
        ));

        assert!(!assistant_message_belongs_to_agent_scope(
            &json!({
                "source": "agent",
                "agent": {
                    "handle": "builder"
                }
            }),
            None,
            Some("planner"),
        ));

        assert!(assistant_message_belongs_to_agent_scope(
            &json!({
                "messageType": "status"
            }),
            Some(&planner_id),
            Some("planner"),
        ));
    }

    #[test]
    fn every_message_of_a_lane_wears_its_face() {
        let job_id = Uuid::new_v4();
        let agent = json!({
            "handle": "reading_list",
            "avatarSeed": "hatchling:3",
        });
        let plan = json!({"groupId": "group-1", "role": "worker"});
        let bare = json!({"metadata": {"agent": agent, "multiAgentPlan": plan}});
        let pinned = json!({"metadata": {
            "agent": agent,
            "multiAgentPlan": plan,
            "runtimePreference": {"runtimeId": Uuid::new_v4().to_string(), "source": "project"},
        }});
        for payload in [&bare, &pinned] {
            let update = build_agent_update_metadata(
                &job_id,
                Some("command_execution"),
                Some(json!({"command": "ls"})),
            );
            let usage = build_agent_update_metadata(
                &job_id,
                Some("token_usage"),
                Some(json!({"kind": "codex_turn_usage"})),
            );
            let reply = build_agent_message_metadata(
                "succeeded",
                None,
                None,
                &json!([]),
                None,
                &job_id,
                &[],
            );
            for metadata in [update, usage, reply] {
                let merged = merge_runtime_preference_from_job_payload(metadata, payload);
                assert_eq!(merged["agent"], agent, "{merged}");
            }
        }
    }

    #[test]
    fn merge_runtime_preference_from_job_payload_preserves_workspace_mode_metadata() {
        let merged = merge_runtime_preference_from_job_payload(
            json!({
                "source": "agent"
            }),
            &json!({
                "conversation_id": "00000000-0000-0000-0000-000000000123",
                "executionMode": "shared_write",
                "metadata": {
                    "agent": {
                        "id": "00000000-0000-0000-0000-000000000999",
                        "handle": "builder"
                    },
                    "linkedThreadId": "thread-local-123",
                    "advisoryScopeClaims": [{
                        "kind": "task",
                        "label": "Investigate auth middleware",
                        "scope": "Investigate auth middleware",
                        "advisory": true,
                        "source": "prompt"
                    }],
                    "agentCollaboration": {
                        "mode": "thread"
                    },
                    "writeScope": {
                        "mode": "owned",
                        "ownedPaths": ["src/App.tsx"],
                        "rationale": "explicit owned path"
                    },
                    "multiAgentPlan": {
                        "groupId": "group-1",
                        "role": "worker",
                        "parentJobId": "job-parent-1"
                    },
                    "writeIntent": true
                }
            }),
        );

        assert_eq!(
            merged["agentThreadId"],
            json!("00000000-0000-0000-0000-000000000123")
        );
        assert_eq!(
            merged["sourceAgentId"],
            json!("00000000-0000-0000-0000-000000000999")
        );
        assert_eq!(merged["executionMode"], json!("shared_write"));
        assert_eq!(merged["writeIntent"], json!(true));
        assert_eq!(merged["linkedThreadId"], json!("thread-local-123"));
        assert_eq!(
            merged["advisoryScopeClaims"],
            json!([{
                "kind": "task",
                "label": "Investigate auth middleware",
                "scope": "Investigate auth middleware",
                "advisory": true,
                "source": "prompt"
            }])
        );
        assert_eq!(merged["agentCollaboration"], json!({ "mode": "thread" }));
        assert_eq!(merged["writeScope"]["mode"], json!("owned"));
        assert_eq!(merged["writeScope"]["ownedPaths"], json!(["src/App.tsx"]));
        assert_eq!(merged["multiAgentPlan"]["role"], json!("worker"));
        assert_eq!(
            merged["multiAgentPlan"]["parentJobId"],
            json!("job-parent-1")
        );
    }

    #[test]
    fn job_controller_token_scopes_withhold_provider_calls_and_write_for_read_only_jobs() {
        let mut job = AgentJob {
            id: Uuid::new_v4(),
            project_id: Uuid::new_v4(),
            run_id: Some(Uuid::new_v4()),
            prompt_id: None,
            session_id: None,
            conversation_id: None,
            credential_id: None,
            intent: None,
            status: "leased".to_string(),
            outcome: None,
            payload: json!({}),
            priority: 0,
            lease_attempts: 1,
            leased_at: Some(Utc::now()),
            lease_expires_at: None,
            leased_by_runtime_id: Some(Uuid::new_v4()),
            target_runtime_id: None,
            heartbeat_at: None,
            created_at: Utc::now(),
            updated_at: Utc::now(),
            lease_metrics: AgentLeaseMetrics {
                queued_at: Utc::now(),
                leased_at: Some(Utc::now()),
                completed_at: None,
                queue_wait_ms: None,
                wall_time_ms: None,
                lease_attempts: 1,
                leased_by_runtime_id: None,
                agent_handle: None,
                tool_update_count: None,
            },
            persistent: false,
            proxy: None,
            controller_token: None,
            controller_token_expires_at: None,
            controller_token_scopes: None,
            workspace_token: None,
            workspace_token_expires_at: None,
            workspace_token_scopes: None,
            grants: Vec::new(),
            grant_token: None,
            engine: None,
            claude_code_login_id: None,
        };

        assert_eq!(
            job_controller_token_scopes(&job),
            vec!["prompt.execute".to_string(), "fs.write".to_string()]
        );

        job.payload = json!({
            "metadata": {
                "writeScope": {
                    "mode": "read_only",
                    "readOnlyPaths": ["src/**"]
                }
            }
        });
        assert_eq!(
            job_controller_token_scopes(&job),
            vec!["prompt.execute".to_string()]
        );

        job.payload = json!({
            "writeIntent": false,
            "metadata": {}
        });
        assert_eq!(
            job_controller_token_scopes(&job),
            vec!["prompt.execute".to_string()]
        );

        job.payload = json!({
            "metadata": {
                "workspaceMode": "shared_read"
            }
        });
        assert_eq!(
            job_controller_token_scopes(&job),
            vec!["prompt.execute".to_string()]
        );

        job.payload = json!({
            "metadata": {
                "execution_mode": "plan_only"
            }
        });
        assert_eq!(
            job_controller_token_scopes(&job),
            vec!["prompt.execute".to_string()]
        );

        job.payload = json!({
            "metadata": {
                "writeScope": {
                    "mode": "owned",
                    "ownedPaths": ["src/App.tsx"]
                }
            }
        });
        assert_eq!(
            job_controller_token_scopes(&job),
            vec!["prompt.execute".to_string(), "fs.write".to_string()]
        );

        job.payload = json!({
            "writeIntent": true,
            "executionMode": "shared_write"
        });
        assert_eq!(
            job_controller_token_scopes(&job),
            vec!["prompt.execute".to_string(), "fs.write".to_string()]
        );
    }

    #[test]
    fn extract_controller_subject_user_id_uses_payload_user_id() {
        let user_id = Uuid::parse_str("11111111-1111-1111-1111-111111111111").unwrap();
        let job = AgentJob {
            id: Uuid::new_v4(),
            project_id: Uuid::new_v4(),
            run_id: None,
            prompt_id: None,
            session_id: None,
            conversation_id: None,
            credential_id: None,
            intent: None,
            status: "queued".to_string(),
            outcome: None,
            payload: json!({
                "user_id": user_id.to_string()
            }),
            priority: 0,
            lease_attempts: 0,
            leased_at: None,
            lease_expires_at: None,
            leased_by_runtime_id: None,
            target_runtime_id: None,
            heartbeat_at: None,
            created_at: Utc::now(),
            updated_at: Utc::now(),
            lease_metrics: AgentLeaseMetrics {
                queued_at: Utc::now(),
                leased_at: None,
                completed_at: None,
                queue_wait_ms: None,
                wall_time_ms: None,
                lease_attempts: 0,
                leased_by_runtime_id: None,
                agent_handle: None,
                tool_update_count: None,
            },
            persistent: false,
            proxy: None,
            controller_token: None,
            controller_token_expires_at: None,
            controller_token_scopes: None,
            workspace_token: None,
            workspace_token_expires_at: None,
            workspace_token_scopes: None,
            grants: Vec::new(),
            grant_token: None,
            engine: None,
            claude_code_login_id: None,
        };

        assert_eq!(extract_controller_subject_user_id(&job), Some(user_id));
    }

    #[test]
    fn extract_controller_subject_user_id_ignores_invalid_payload_user_id() {
        let job = AgentJob {
            id: Uuid::new_v4(),
            project_id: Uuid::new_v4(),
            run_id: None,
            prompt_id: None,
            session_id: None,
            conversation_id: None,
            credential_id: None,
            intent: None,
            status: "queued".to_string(),
            outcome: None,
            payload: json!({
                "user_id": "not-a-uuid"
            }),
            priority: 0,
            lease_attempts: 0,
            leased_at: None,
            lease_expires_at: None,
            leased_by_runtime_id: None,
            target_runtime_id: None,
            heartbeat_at: None,
            created_at: Utc::now(),
            updated_at: Utc::now(),
            lease_metrics: AgentLeaseMetrics {
                queued_at: Utc::now(),
                leased_at: None,
                completed_at: None,
                queue_wait_ms: None,
                wall_time_ms: None,
                lease_attempts: 0,
                leased_by_runtime_id: None,
                agent_handle: None,
                tool_update_count: None,
            },
            persistent: false,
            proxy: None,
            controller_token: None,
            controller_token_expires_at: None,
            controller_token_scopes: None,
            workspace_token: None,
            workspace_token_expires_at: None,
            workspace_token_scopes: None,
            grants: Vec::new(),
            grant_token: None,
            engine: None,
            claude_code_login_id: None,
        };

        assert_eq!(extract_controller_subject_user_id(&job), None);
    }

    #[test]
    fn controller_token_attachment_negotiates_separate_workspace_credential() {
        let config = crate::tests::build_app_config(
            crate::tests::test_origin_private_key(),
            crate::tests::test_origin_public_key(),
            "job-workspace-token-negotiation",
        );
        let project_id = Uuid::new_v4();
        let user_id = Uuid::new_v4();
        let runtime_id = Uuid::new_v4();
        let runtime_lease_id = Uuid::new_v4();
        let runtime_generation = Uuid::new_v4();
        let run_id = Uuid::new_v4();
        let build_job = || AgentJob {
            id: Uuid::new_v4(),
            project_id,
            run_id: Some(run_id),
            prompt_id: None,
            session_id: None,
            conversation_id: Some(Uuid::new_v4()),
            credential_id: None,
            intent: Some("feature".to_string()),
            status: "leased".to_string(),
            outcome: None,
            payload: json!({
                "user_id": user_id,
                "writeIntent": true,
            }),
            priority: 0,
            lease_attempts: 1,
            leased_at: Some(Utc::now()),
            lease_expires_at: Some(Utc::now() + chrono::Duration::minutes(5)),
            leased_by_runtime_id: Some(runtime_id),
            target_runtime_id: Some(runtime_id),
            heartbeat_at: None,
            created_at: Utc::now(),
            updated_at: Utc::now(),
            lease_metrics: AgentLeaseMetrics {
                queued_at: Utc::now(),
                leased_at: Some(Utc::now()),
                completed_at: None,
                queue_wait_ms: Some(1),
                wall_time_ms: None,
                lease_attempts: 1,
                leased_by_runtime_id: Some(runtime_id),
                agent_handle: None,
                tool_update_count: None,
            },
            persistent: false,
            proxy: None,
            controller_token: None,
            controller_token_expires_at: None,
            controller_token_scopes: None,
            workspace_token: None,
            workspace_token_expires_at: None,
            workspace_token_scopes: None,
            grants: Vec::new(),
            grant_token: None,
            engine: None,
            claude_code_login_id: None,
        };

        let mut legacy_jobs = vec![build_job()];
        attach_controller_tokens(
            &config,
            Some(&runtime_id),
            Some(&runtime_lease_id),
            Some(runtime_generation),
            false,
            &mut legacy_jobs,
        );
        let legacy = &legacy_jobs[0];
        assert!(legacy.workspace_token.is_none());
        let legacy_scopes = legacy
            .controller_token_scopes
            .as_ref()
            .expect("legacy controller token scopes");
        assert!(legacy_scopes.iter().any(|scope| scope == "prompt.execute"));
        assert!(legacy_scopes
            .iter()
            .any(|scope| scope == crate::origins::JOB_GIT_TOKEN_MINT_SCOPE));
        assert!(!legacy_scopes
            .iter()
            .any(|scope| scope == crate::origins::JOB_TOKEN_SEPARATED_SCOPE));
        let legacy_claims = decode_scoped_token(
            &config,
            legacy
                .controller_token
                .as_deref()
                .expect("legacy controller token"),
            "legacy job token",
        )
        .expect("decode legacy job token");
        assert_eq!(
            legacy_claims.exp - legacy_claims.iat,
            config.origin_token_ttl_seconds
        );
        // A self-hosted Support worker needs its event for a final check
        // after a long turn. No ordinary job token should last longer.
        let mut support = build_job();
        support.payload["support_subscription_only"] = json!(true);
        let event = mint_job_controller_token(
            &config,
            Some(&runtime_id),
            None,
            Some(runtime_generation),
            &support,
            true,
        )
        .expect("private worker event token");
        let event = decode_scoped_token(&config, &event.token, "support event").unwrap();
        assert_eq!(event.exp - event.iat, 3600);
        assert_eq!(
            event.scopes,
            ["support.event", crate::origins::JOB_TOKEN_SEPARATED_SCOPE]
        );
        assert_eq!(event.lease_id, None);
        assert_eq!(
            event.runtime_generation,
            Some(runtime_generation.to_string())
        );
        assert_eq!(
            legacy_claims.lease_id.as_deref(),
            Some(runtime_lease_id.to_string().as_str())
        );

        let mut current_jobs = vec![build_job()];
        attach_controller_tokens(
            &config,
            Some(&runtime_id),
            Some(&runtime_lease_id),
            Some(runtime_generation),
            true,
            &mut current_jobs,
        );
        let current = &current_jobs[0];
        let controller_scopes = current
            .controller_token_scopes
            .as_ref()
            .expect("controller token scopes");
        assert!(controller_scopes
            .iter()
            .any(|scope| scope == crate::origins::JOB_TOKEN_SEPARATED_SCOPE));
        assert!(!controller_scopes
            .iter()
            .any(|scope| scope == crate::origins::JOB_WORKSPACE_LEASE_WRITE_SCOPE));
        assert!(!controller_scopes
            .iter()
            .any(|scope| scope == crate::origins::JOB_ORIGIN_TOKEN_MINT_SCOPE));
        assert_eq!(
            current.workspace_token_scopes.as_deref(),
            Some(
                [
                    crate::origins::JOB_WORKSPACE_LEASE_WRITE_SCOPE.to_string(),
                    crate::origins::JOB_ORIGIN_TOKEN_MINT_SCOPE.to_string(),
                ]
                .as_slice()
            )
        );

        for token in [
            current
                .controller_token
                .as_deref()
                .expect("controller token"),
            current.workspace_token.as_deref().expect("workspace token"),
        ] {
            let claims = decode_scoped_token(&config, token, "job token")
                .expect("decode negotiated job token");
            assert_eq!(claims.project_id, project_id.to_string());
            assert_eq!(
                claims.runtime_id.as_deref(),
                Some(runtime_id.to_string().as_str())
            );
            assert_eq!(claims.run_id.as_deref(), Some(run_id.to_string().as_str()));
            assert_eq!(
                claims.lease_id.as_deref(),
                Some(runtime_lease_id.to_string().as_str())
            );
            assert_eq!(claims.aud, runtime_id.to_string());
            assert_eq!(
                claims.runtime_generation.as_deref(),
                Some(runtime_generation.to_string().as_str())
            );
        }

        for write_intent in [Some(false), None] {
            let mut job = build_job();
            let payload = job
                .payload
                .as_object_mut()
                .expect("test job payload must be an object");
            match write_intent {
                Some(value) => {
                    payload.insert("writeIntent".to_string(), json!(value));
                }
                None => {
                    payload.remove("writeIntent");
                }
            }
            let mut jobs = vec![job];
            attach_controller_tokens(
                &config,
                Some(&runtime_id),
                Some(&runtime_lease_id),
                Some(runtime_generation),
                true,
                &mut jobs,
            );
            assert!(jobs[0].controller_token.is_some());
            assert!(
                jobs[0].workspace_token.is_none(),
                "workspace credential must require explicit writeIntent=true"
            );
            assert!(
                !jobs[0]
                    .controller_token_scopes
                    .as_deref()
                    .unwrap_or_default()
                    .iter()
                    .any(|scope| scope == crate::origins::JOB_TOKEN_SEPARATED_SCOPE),
                "controller token must not promise an omitted workspace credential"
            );
        }

        let mut read_only_job = build_job();
        read_only_job.payload["metadata"] = json!({
            "writeScope": { "mode": "read-only" },
        });
        let mut read_only_jobs = vec![read_only_job];
        attach_controller_tokens(
            &config,
            Some(&runtime_id),
            Some(&runtime_lease_id),
            Some(runtime_generation),
            true,
            &mut read_only_jobs,
        );
        assert!(read_only_jobs[0].controller_token.is_some());
        assert!(
            read_only_jobs[0].workspace_token.is_none(),
            "explicit read-only scope must not receive a workspace credential"
        );

        let claude_plan = || {
            let mut job = build_job();
            job.engine = Some(crate::claude_code_lane::ENGINE.to_string());
            job.claude_code_login_id = Some(Uuid::new_v4());
            job.target_runtime_id = None;
            job.payload["writeIntent"] = json!(false);
            job.payload["executionMode"] = json!("shared_read");
            job.payload["metadata"] = json!({
                "execution_mode": "plan_only",
                "writeScope": { "mode": "read_only" },
            });
            job
        };
        let mut claude_plans = [claude_plan(), claude_plan(), claude_plan(), claude_plan()];
        claude_plans[1].leased_by_runtime_id = Some(Uuid::new_v4());
        claude_plans[2].claude_code_login_id = None;
        // An `apply` turn that may change nothing gets no token either, so
        // dispatch makes a Claude Code turn without write intent `plan_only`.
        claude_plans[3].payload["executionMode"] = json!("shared_write");
        claude_plans[3].payload["metadata"] = json!({});
        attach_controller_tokens(
            &config,
            Some(&runtime_id),
            Some(&runtime_lease_id),
            Some(runtime_generation),
            true,
            &mut claude_plans,
        );
        assert!(claude_plans
            .iter()
            .all(|job| job.controller_token.is_none()));
        assert!(claude_plans[0].workspace_token.is_some());
        assert_eq!(
            claude_plans[0].workspace_token_scopes,
            current.workspace_token_scopes
        );
        assert!(!crate::origins::job_allows_workspace_mutation(
            &claude_plans[0].payload
        ));
        assert!(claude_plans[1].workspace_token.is_none());
        assert!(claude_plans[2].workspace_token.is_none());
        assert!(claude_plans[3].workspace_token.is_none());

        let mut shared_browser_job = build_job();
        shared_browser_job.payload["writeIntent"] = json!(false);
        shared_browser_job.payload["metadata"] = json!({
            "browserTransport": "shared",
            "writeScope": { "mode": "read-only" },
        });
        let mut shared_browser_jobs = vec![shared_browser_job];
        attach_controller_tokens(
            &config,
            Some(&runtime_id),
            Some(&runtime_lease_id),
            Some(runtime_generation),
            true,
            &mut shared_browser_jobs,
        );
        let shared_browser_job = &shared_browser_jobs[0];
        assert!(shared_browser_job.controller_token.is_some());
        assert!(
            shared_browser_job.workspace_token.is_some(),
            "an exact-runtime Shared Browser job must receive the separated internal token"
        );
        assert_eq!(
            shared_browser_job.workspace_token_scopes.as_deref(),
            Some(
                [
                    crate::origins::JOB_WORKSPACE_LEASE_WRITE_SCOPE.to_string(),
                    crate::origins::JOB_ORIGIN_TOKEN_MINT_SCOPE.to_string(),
                ]
                .as_slice()
            )
        );
        assert!(
            !crate::origins::job_allows_workspace_mutation(&shared_browser_job.payload),
            "the internal protocol token must not make the browser job writable"
        );
        assert!(
            serde_json::to_value(shared_browser_job)
                .expect("serialize Shared Browser lease")
                .get("target_runtime_id")
                .is_none(),
            "controller-only target binding must not leak into the lease response"
        );

        let mut mismatched_shared_job = build_job();
        mismatched_shared_job.payload["writeIntent"] = json!(false);
        mismatched_shared_job.payload["metadata"] = json!({
            "browser_transport": "shared",
            "write_scope": { "mode": "read_only" },
        });
        mismatched_shared_job.target_runtime_id = Some(Uuid::new_v4());
        let mut mismatched_shared_jobs = vec![mismatched_shared_job];
        attach_controller_tokens(
            &config,
            Some(&runtime_id),
            Some(&runtime_lease_id),
            Some(runtime_generation),
            true,
            &mut mismatched_shared_jobs,
        );
        assert!(
            mismatched_shared_jobs[0].workspace_token.is_none(),
            "Shared Browser protocol credentials require the exact dispatch runtime"
        );

        let mut terminal_job = build_job();
        terminal_job.intent = Some("terminal_command".to_string());
        terminal_job.payload["writeIntent"] = json!(false);
        terminal_job.payload["metadata"] = json!({
            "runtimeExpectations": { "commandExecution": true },
        });
        let mut terminal_jobs = vec![terminal_job];
        attach_controller_tokens(
            &config,
            Some(&runtime_id),
            Some(&runtime_lease_id),
            Some(runtime_generation),
            true,
            &mut terminal_jobs,
        );
        assert!(
            terminal_jobs[0].workspace_token.is_none(),
            "a read-only terminal job stays on the unseparated controller token"
        );
        assert!(
            !terminal_jobs[0]
                .controller_token_scopes
                .as_deref()
                .unwrap_or_default()
                .iter()
                .any(|scope| scope == crate::origins::JOB_TOKEN_SEPARATED_SCOPE),
            "a read-only terminal job must not promise a separated workspace credential"
        );
        assert!(
            !crate::origins::job_allows_workspace_mutation(&terminal_jobs[0].payload),
            "the terminal lane must not broaden a read-only terminal job"
        );

        let mut personal_browser_job = build_job();
        personal_browser_job.payload["writeIntent"] = json!(false);
        personal_browser_job.payload["metadata"] = json!({
            "browserTransport": "desktop-personal",
            "writeScope": { "mode": "read-only" },
        });
        let mut personal_browser_jobs = vec![personal_browser_job];
        attach_controller_tokens(
            &config,
            Some(&runtime_id),
            Some(&runtime_lease_id),
            Some(runtime_generation),
            true,
            &mut personal_browser_jobs,
        );
        assert!(
            personal_browser_jobs[0].workspace_token.is_none(),
            "the Shared Browser protocol exception must not broaden Personal Browser jobs"
        );
    }

    #[test]
    fn read_only_terminal_apply_lease_does_not_promise_workspace_token() {
        let config = crate::tests::build_app_config(
            crate::tests::test_origin_private_key(),
            crate::tests::test_origin_public_key(),
            "terminal-apply-no-workspace-token",
        );
        let project_id = Uuid::new_v4();
        let user_id = Uuid::new_v4();
        let runtime_id = Uuid::new_v4();
        let runtime_lease_id = Uuid::new_v4();
        let runtime_generation = Uuid::new_v4();
        let run_id = Uuid::new_v4();
        let now = Utc::now();
        let mut jobs = vec![AgentJob {
            id: Uuid::new_v4(),
            project_id,
            run_id: Some(run_id),
            prompt_id: None,
            session_id: None,
            conversation_id: Some(Uuid::new_v4()),
            credential_id: None,
            intent: Some("terminal_command".to_string()),
            status: "leased".to_string(),
            outcome: None,
            payload: json!({
                "user_id": user_id,
                "writeIntent": false,
                "executionMode": "shared_write",
                "metadata": {
                    "execution_mode": "apply",
                    "runtimeExpectations": {
                        "commandExecution": true
                    },
                    "terminalCommand": {
                        "command": "pwd",
                        "shell": "bash"
                    },
                    "writeIntent": false
                }
            }),
            priority: 0,
            lease_attempts: 1,
            leased_at: Some(now),
            lease_expires_at: Some(now + chrono::Duration::minutes(5)),
            leased_by_runtime_id: Some(runtime_id),
            target_runtime_id: Some(runtime_id),
            heartbeat_at: None,
            created_at: now,
            updated_at: now,
            lease_metrics: AgentLeaseMetrics {
                queued_at: now,
                leased_at: Some(now),
                completed_at: None,
                queue_wait_ms: Some(1),
                wall_time_ms: None,
                lease_attempts: 1,
                leased_by_runtime_id: Some(runtime_id),
                agent_handle: None,
                tool_update_count: None,
            },
            persistent: false,
            proxy: None,
            controller_token: None,
            controller_token_expires_at: None,
            controller_token_scopes: None,
            workspace_token: None,
            workspace_token_expires_at: None,
            workspace_token_scopes: None,
            grants: Vec::new(),
            grant_token: None,
            engine: None,
            claude_code_login_id: None,
        }];

        attach_controller_tokens(
            &config,
            Some(&runtime_id),
            Some(&runtime_lease_id),
            Some(runtime_generation),
            true,
            &mut jobs,
        );

        let job = &jobs[0];
        assert!(
            !crate::origins::job_allows_workspace_mutation(&job.payload),
            "terminal command fixture must remain outside origin write authority"
        );
        assert!(
            !job.controller_token_scopes
                .as_deref()
                .unwrap_or_default()
                .iter()
                .any(|scope| scope == crate::origins::JOB_TOKEN_SEPARATED_SCOPE),
            "controller token must not promise an omitted workspace credential"
        );
        assert!(
            job.workspace_token.is_none(),
            "read-only terminal command does not consume an internal workspace token"
        );
        assert!(job.workspace_token_scopes.is_none());

        let claims = decode_scoped_token(
            &config,
            job.controller_token
                .as_deref()
                .expect("terminal apply controller token"),
            "terminal apply controller token",
        )
        .expect("decode terminal apply controller token");
        assert_eq!(claims.project_id, project_id.to_string());
        assert_eq!(
            claims.runtime_id.as_deref(),
            Some(runtime_id.to_string().as_str())
        );
        assert_eq!(claims.run_id.as_deref(), Some(run_id.to_string().as_str()));
        assert!(claims.scopes.iter().any(|scope| scope == "prompt.execute"));
        assert!(!claims
            .scopes
            .iter()
            .any(|scope| scope == crate::origins::JOB_TOKEN_SEPARATED_SCOPE));
        assert_eq!(
            claims.lease_id.as_deref(),
            Some(runtime_lease_id.to_string().as_str())
        );
        assert_eq!(
            claims.runtime_generation.as_deref(),
            Some(runtime_generation.to_string().as_str())
        );
    }

    #[test]
    fn merge_run_completion_metadata_preserves_existing_provider_conversation() {
        let merged = merge_run_completion_metadata(
            Some(&json!({
                "provider": {
                    "conversation": {
                        "responseId": "resp_123"
                    }
                },
                "custom": true
            })),
            Some("openai"),
            None,
            Some("Done"),
            None,
            Some(3),
            None,
        );

        assert_eq!(merged["provider"]["id"], json!("openai"));
        assert_eq!(
            merged["provider"]["conversation"]["responseId"],
            json!("resp_123")
        );
        assert_eq!(merged["summary"], json!("Done"));
        assert_eq!(merged["artifactsCount"], json!(3));
        assert_eq!(merged["custom"], json!(true));
    }

    #[test]
    fn merge_run_completion_metadata_replaces_non_object_provider_shape() {
        let merged = merge_run_completion_metadata(
            Some(&json!({
                "provider": "legacy"
            })),
            Some("codex"),
            Some(&json!({
                "responseId": "resp_new"
            })),
            None,
            Some("Backend said no"),
            None,
            None,
        );

        assert_eq!(merged["provider"]["id"], json!("codex"));
        assert_eq!(
            merged["provider"]["conversation"]["responseId"],
            json!("resp_new")
        );
        assert_eq!(merged["errorMessage"], json!("Backend said no"));
    }

    #[test]
    fn backup_blocks_replay_and_survives_large_failed_turns_without_extra_fields() {
        let job = Uuid::new_v4();
        let backup = json!({
            "kind": "workspace/unsaved", "projectId": Uuid::new_v4(), "originId": Uuid::new_v4(),
            "rev": "b".repeat(40),
        });
        let mut reported = backup.clone();
        reported["unexpected"] = json!("x".repeat(MAX_ARTIFACTS_PAYLOAD_BYTES));
        let artifacts = json!([reported]);
        assert_eq!(workspace_backup(&artifacts), Some(backup.clone()));
        let meta =
            build_agent_message_metadata("failed", None, Some(1), &artifacts, None, &job, &[]);
        assert_eq!(meta["artifacts"][0]["kind"], "instafy/artifacts-truncated");
        assert_eq!(meta["artifacts"][1], backup);
        assert!(meta.to_string().len() < 1024);
        let mut invalid = backup;
        invalid["rev"] = json!("latest");
        assert!(workspace_backup(&json!([invalid])).is_none());
        assert!(workspace_backup(&json!([{"kind": "working-state"}])).is_none());
    }

    #[test]
    fn task_usage_survives_artifact_cap_for_silent_and_failed_completions() {
        let receipt = crate::task_usage::tests::receipt_fixture();
        let artifacts = json!([
            { "kind": "codex/run-log", "log": "x".repeat(MAX_ARTIFACTS_PAYLOAD_BYTES) },
            receipt
        ]);
        let parsed = crate::task_usage::extract(&artifacts).unwrap().unwrap();
        let stored = cap_artifacts_payload(&artifacts);
        assert_eq!(stored[0]["kind"], "instafy/artifacts-truncated");
        assert!(crate::task_usage::extract(&stored).unwrap().is_none());
        let job_id = Uuid::new_v4();
        for (summary, error) in [(Some("NO_RESPONSE"), None), (None, Some("run failed"))] {
            let merged = merge_run_completion_metadata(
                None,
                None,
                None,
                summary,
                error,
                Some(2),
                Some((&job_id, &parsed)),
            );
            assert_eq!(merged["aiTaskUsage"][job_id.to_string()], receipt);
            assert!(merged.get("managedAiCredit").is_none());
            let replay = merge_run_completion_metadata(
                Some(&merged),
                None,
                None,
                summary,
                error,
                Some(2),
                Some((&job_id, &parsed)),
            );
            assert_eq!(replay, merged);
        }
        let legacy = merge_run_completion_metadata(
            None,
            None,
            None,
            Some("NO_RESPONSE"),
            None,
            Some(0),
            None,
        );
        assert!(legacy.get("aiTaskUsage").is_none());
    }

    // NOTE: Conversation history replay policy is intentionally kept outside unit tests here.
    // The controller always provides recent conversation context to agent jobs.
}

pub(crate) async fn record_agent_conversation_message(
    transaction: &tokio_postgres::Transaction<'_>,
    project_id: &Uuid,
    conversation_id: &Uuid,
    session_id: Option<Uuid>,
    prompt_id: Option<Uuid>,
    run_id: Option<Uuid>,
    content: String,
    metadata: JsonValue,
) -> Result<ConversationMessageRow, (StatusCode, Json<ApiError>)> {
    let internal_conversation =
        crate::conversations::is_internal_conversation(transaction, conversation_id).await?;
    let message = insert_agent_conversation_message(
        transaction,
        project_id,
        conversation_id,
        session_id,
        prompt_id,
        run_id,
        content,
        metadata,
        internal_conversation,
        true,
    )
    .await?;

    // Home's feed: an agent conversationally speaking is a reply row.
    crate::activity::record_reply_if_visible(
        transaction,
        project_id,
        conversation_id,
        run_id,
        prompt_id,
        &message.content,
        &message.metadata,
    )
    .await;

    Ok(message)
}

/// Insert an agent's message, without its Home row. The caller says whether
/// the conversation is an internal review anchor, and whether this message
/// bumps the conversation: a completion writes its usage row and its reply
/// together, and only the reply, its last message, bumps it.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn insert_agent_conversation_message(
    transaction: &tokio_postgres::Transaction<'_>,
    project_id: &Uuid,
    conversation_id: &Uuid,
    session_id: Option<Uuid>,
    prompt_id: Option<Uuid>,
    run_id: Option<Uuid>,
    content: String,
    metadata: JsonValue,
    internal_conversation: bool,
    bump_conversation: bool,
) -> Result<ConversationMessageRow, (StatusCode, Json<ApiError>)> {
    let mut metadata = metadata;
    crate::conversations::stamp_known_internal_conversation_metadata(
        &mut metadata,
        internal_conversation,
    );
    let message_id = Uuid::new_v4();
    let metadata_param = PgJson(&metadata);

    let row = transaction
        .query_one(
            "insert into conversation_messages (
                 id,
                 conversation_id,
                 project_id,
                 session_id,
                 prompt_id,
                 run_id,
                 role,
                 content,
                 metadata,
                 created_by
             ) values ($1, $2, $3, $4, $5, $6, 'assistant', $7, $8::jsonb, null)
             returning id,
                       conversation_id,
                       project_id,
                       session_id,
                       created_by,
                       prompt_id,
                       run_id,
                       role,
                       content,
                       metadata,
                       created_at",
            &[
                &message_id,
                conversation_id,
                project_id,
                &session_id,
                &prompt_id,
                &run_id,
                &content,
                &metadata_param,
            ],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to insert agent conversation message: {error}"
            ))
        })?;

    if bump_conversation {
        let last_message_preview =
            crate::conversations::build_conversation_last_message_preview(&content);
        transaction
            .execute(
                "update conversations
                 set updated_at = now(),
                     last_message_id = $2,
                     last_message_at = now(),
                     last_message_preview = $3
                 where id = $1",
                &[conversation_id, &message_id, &last_message_preview],
            )
            .await
            .map_err(|error| {
                internal_error(format!("failed to bump conversation timestamp: {error}"))
            })?;

        transaction
            .execute(
                "update conversations
                 set updated_at = now()
                 where id = (select root_conversation_id from conversations where id = $1)
                   and id <> $1",
                &[conversation_id],
            )
            .await
            .map_err(|error| {
                internal_error(format!(
                    "failed to bump root conversation timestamp: {error}"
                ))
            })?;
    }

    Ok(map_conversation_message_row(&row))
}

pub(crate) fn verify_agent_token_with_scopes(
    config: &AppConfig,
    token: &str,
    required_scopes: &[&str],
) -> Result<TokenContext, (StatusCode, Json<ApiError>)> {
    let claims = decode_scoped_token(config, token, "agent token")?;
    let project_id = Uuid::from_str(&claims.project_id)
        .map_err(|_| unauthorized("agent token project scope invalid"))?;

    let runtime_id = match claims.runtime_id.as_ref() {
        Some(value) => Some(
            Uuid::from_str(value).map_err(|_| unauthorized("agent token runtime scope invalid"))?,
        ),
        None => None,
    };
    let lease_id = match claims.lease_id.as_ref() {
        Some(value) => Some(
            Uuid::from_str(value)
                .map_err(|_| unauthorized("agent token runtime lease scope invalid"))?,
        ),
        None => None,
    };
    let runtime_generation = match claims.runtime_generation.as_ref() {
        Some(value) => Some(
            Uuid::from_str(value)
                .map_err(|_| unauthorized("agent token runtime generation scope invalid"))?,
        ),
        None => None,
    };

    if lease_id.is_some() && runtime_id.is_none() {
        return Err(unauthorized(
            "agent token runtime lease scope requires runtime scope",
        ));
    }

    if config.strict_mode && runtime_id.is_none() {
        return Err(unauthorized(
            "agent token missing runtime scope while strict mode is enabled",
        ));
    }

    if let Some(runtime_uuid) = runtime_id {
        if !claims.aud.is_empty() && claims.aud != runtime_uuid.to_string() {
            return Err(unauthorized("agent token audience mismatch"));
        }
    }

    for scope in required_scopes {
        if !claims.scopes.iter().any(|value| value == scope) {
            return Err(unauthorized("agent token missing required scope"));
        }
    }

    Ok(TokenContext {
        project_id,
        runtime_id,
        lease_id,
        runtime_generation,
    })
}

pub(crate) fn extract_agent_token<'a>(
    headers: &'a HeaderMap,
) -> Result<&'a str, (StatusCode, Json<ApiError>)> {
    let auth_header = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
        .ok_or_else(|| unauthorized("missing authorization header"))?;

    if !auth_header.starts_with("Bearer ") {
        return Err(unauthorized("authorization header must be Bearer token"));
    }

    let token = auth_header.trim_start_matches("Bearer ").trim();
    if token.is_empty() {
        return Err(unauthorized("authorization token is empty"));
    }
    Ok(token)
}

fn default_max_jobs() -> u32 {
    1
}

fn default_lease_seconds() -> u32 {
    120
}

fn unauthorized(message: impl Into<String>) -> (StatusCode, Json<ApiError>) {
    super::unauthorized(message)
}

#[cfg(test)]
#[path = "agent/reply_draft_tests.rs"]
mod reply_draft_tests;
