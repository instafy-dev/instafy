use std::collections::HashSet;
use std::str::FromStr;

use anyhow::{Context, Result as AnyResult};
use axum::extract::{Path, Query};
use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value as JsonValue};
use tokio_postgres::types::ToSql;
use tracing::{debug, instrument, warn};
use uuid::Uuid;

use crate::auth::{authenticate_request, RequestContext};
use crate::projects::space_deleted;
use crate::state::publish_controller_event_to_user;
use crate::state::{RuntimePreferenceEntry, RuntimePreferenceRegistry, RuntimeResourceUsageEntry};
use crate::tunnels::revoke_tunnels_for_scope;
use crate::workspace::{endpoint_matches_local, fetch_runtime_candidate, status_is_viable};
use crate::{
    bad_request, database_unavailable, ensure_project_access, ensure_project_write_access,
    internal_error, load_project_record, parse_optional_uuid_param, publish_controller_event,
    unauthorized, ApiError, AppState,
};
use crate::{workspace::LOCAL_RUNTIME_RECENCY_SECONDS, workspace::REMOTE_RUNTIME_RECENCY_SECONDS};

use super::db::{ensure_project_exists, sanitize_runtime_event_data};
use super::ensure::RuntimeEnsureOriginInfo;
use super::pre_stop_flush::FlushPolicy;
use super::stop::{stop_runtime_safely_with, RuntimeIdentityExpectation, StopOptions};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RuntimeActivityPayload {
    status: Option<String>,
    #[serde(default)]
    last_interaction_at: Option<String>,
    #[serde(default, rename = "idleTtlSeconds")]
    idle_ttl_seconds: Option<i64>,
    #[serde(default)]
    tenants: Option<Vec<RuntimeActivityTenantPayload>>,
}

#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct RuntimeActivityTenantPayload {
    #[serde(rename = "projectId", alias = "project_id")]
    project_id: Option<String>,
    #[serde(default, rename = "workspacePath", alias = "workspace_path")]
    workspace_path: Option<String>,
    #[serde(default)]
    status: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RuntimeActivityResponse {
    ok: bool,
    released_jobs: usize,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RuntimeStatusQuery {
    session_id: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RuntimeStatusEntry {
    runtime_id: String,
    status: String,
    provider: String,
    idle_ttl_seconds: i32,
    #[serde(skip_serializing_if = "Option::is_none", rename = "createdAt")]
    created_at: Option<String>,
    last_seen_at: Option<String>,
    /// When the active lease was requested. With `lastSeenAt` still empty,
    /// it tells a client how long the current launch has been coming up.
    #[serde(skip_serializing_if = "Option::is_none")]
    launch_requested_at: Option<String>,
    /// When a stop took the runtime out of service, while that stop's
    /// provider release is still pending: its quarantine leaves the runtime
    /// `requested` and unseen on the lease it ran on, which `status` and
    /// `launchRequestedAt` alone cannot tell from a launch that stalled. The
    /// next launch clears it.
    #[serde(skip_serializing_if = "Option::is_none")]
    stop_requested_at: Option<String>,
    /// That stop's reason, such as `user_stop` or `idle`, as a bounded token.
    #[serde(skip_serializing_if = "Option::is_none")]
    stop_reason: Option<String>,
    /// The reason of the runtime's newest stop since it last came up, as a
    /// bounded token like `stopReason`, for as long as it has not come up
    /// again: the stop above while its quarantine lasts, and its `stopped`
    /// record once the provider release is done. A tab that missed the stop's
    /// `runtime.stopped` can tell from it that the machine it lost was
    /// stopped. Its next registration clears it (see
    /// [`last_stop_since_ready`]).
    #[serde(skip_serializing_if = "Option::is_none")]
    last_stop_reason: Option<String>,
    /// When that stop was recorded: its quarantine (`stopRequestedAt`) while
    /// it lasts, then the stop's finish.
    #[serde(skip_serializing_if = "Option::is_none")]
    last_stopped_at: Option<String>,
    /// Whether it is up or starting, by the rule that has the space's unpinned
    /// jobs wait for the picked runtime
    /// ([`super::picked_runtime::runtime_is_up_or_starting`]), without the
    /// starts that messages are still asking for.
    is_up_or_starting: bool,
    /// Whether the agents that have it for their own run their turns on it
    /// ([`super::picked_runtime::runtime_runs_its_agents`]), as dispatch has
    /// it. While they do not, they run where the space's other agents do.
    runs_its_agents: bool,
    endpoint_url: Option<String>,
    task_ref: Option<String>,
    #[serde(default)]
    is_local: bool,
    #[serde(default)]
    is_private_self_hosted: bool,
    #[serde(default)]
    is_preferred: bool,
    /// Whether a person picked it, for the space or for themselves, rather
    /// than its computer having connected, which selects it with no word from
    /// anyone ([`RuntimePreferenceEntry::chosen_by_a_person`]).
    is_picked_by_person: bool,
    #[serde(default)]
    health: String,
    #[serde(skip_serializing_if = "Option::is_none", rename = "displayName")]
    display_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    origin: Option<RuntimeEnsureOriginInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    resources: Option<RuntimeResourceUsageEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    runtime_image: Option<String>,
    /// Present only on a space's own machine that hosts Instafy's browser on
    /// demand for its live lease, while the policy covers the space.
    #[serde(skip_serializing_if = "Option::is_none")]
    shared_browser_host: Option<SharedBrowserHostStatus>,
    /// The skill packs this runtime writes into every space it serves (its `skillPacks`
    /// registration capability), checked and bounded: Studio lists them beside the space's own
    /// skills, although their files are never saved with the space. Absent when it named none.
    #[serde(skip_serializing_if = "Option::is_none")]
    skill_packs: Option<Vec<RuntimeSkillPack>>,
    /// This runtime's own Claude Code, as registration attested it
    /// (docs/Local-Engine-Turns.md 2.10, 11.19), in the capability's own
    /// version 2 shape ([`claude_code_status_from_capabilities`]). Present
    /// only on the viewer's own private runtime, and only while local-engine
    /// turns are on for them.
    #[serde(skip_serializing_if = "Option::is_none")]
    claude_code: Option<JsonValue>,
}

/// `claudeCode` on a runtime status entry, the shape registration attests
/// (docs/Local-Engine-Turns.md 11.19): the program's `version` (2), `ready`,
/// `reason` while not ready, `cli`, `verified` and `partialMessages`, and
/// `logins`, each Claude Code login of the runtime's grant by its id, with
/// its `ready`, its `reason` while not ready, `resetsAt` while a Claude
/// plan's limit holds it (11.11), `planSignIn` and `signedIn`. A field the
/// runtime did not report is absent. Read from the stored capability as
/// registration reads a report ([`super::register::ClaudeCodeCapability`]),
/// so nothing it would drop shows; none when absent or malformed, as a
/// version 1 capability is.
fn claude_code_status_from_capabilities(capabilities: &JsonValue) -> Option<JsonValue> {
    super::register::ClaudeCodeCapability::from_reported(
        capabilities.get(super::register::CLAUDE_CODE_CAPABILITY)?,
    )
    .map(|capability| capability.to_json())
}

/// One entry of `skillPacks` on a runtime status entry.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub(crate) struct RuntimeSkillPack {
    name: String,
    version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    summary: Option<String>,
}

const MAX_RUNTIME_SKILL_PACKS: usize = 16;
const MAX_SKILL_PACK_TITLE_CHARS: usize = 80;
const MAX_SKILL_PACK_SUMMARY_CHARS: usize = 200;

/// A pack name as the runtime accepts one: lowercase letters, digits and dashes, ≤ 64 bytes.
fn is_skill_pack_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .bytes()
            .next()
            .is_some_and(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
        && name
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

/// One line of display text: control characters as spaces, runs of white space as one, at most
/// `max` characters; `None` when nothing is left.
fn skill_pack_text(value: Option<&JsonValue>, max: usize) -> Option<String> {
    let text = value?.as_str()?;
    let line = text
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    (!line.is_empty()).then(|| line.chars().take(max).collect())
}

/// `skillPacks` from a runtime's registration capabilities (`{"version": 1, "packs": [...]}`), as
/// Studio may show it: only version 1, at most 16 packs, each with a valid pack name and a short
/// version; titles and summaries as bounded plain lines. Anything else reads as no packs.
pub(crate) fn skill_packs_from_capabilities(
    capabilities: &JsonValue,
) -> Option<Vec<RuntimeSkillPack>> {
    let capability = capabilities.get("skillPacks")?;
    if capability.get("version").and_then(JsonValue::as_u64) != Some(1) {
        return None;
    }
    let mut seen = HashSet::new();
    let packs: Vec<RuntimeSkillPack> = capability
        .get("packs")?
        .as_array()?
        .iter()
        .filter_map(|pack| {
            let name = pack.get("name")?.as_str()?;
            let version = pack.get("version")?.as_str()?;
            let version_ok = !version.is_empty()
                && version.len() <= 32
                && version
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b'+'));
            (is_skill_pack_name(name) && version_ok && seen.insert(name.to_string())).then(|| {
                RuntimeSkillPack {
                    name: name.to_string(),
                    version: version.to_string(),
                    title: skill_pack_text(pack.get("title"), MAX_SKILL_PACK_TITLE_CHARS),
                    summary: skill_pack_text(pack.get("summary"), MAX_SKILL_PACK_SUMMARY_CHARS),
                }
            })
        })
        .take(MAX_RUNTIME_SKILL_PACKS)
        .collect();
    (!packs.is_empty()).then_some(packs)
}

/// `sharedBrowserHost` on a runtime status entry:
/// `{"version":1,"mode":"lazy"}`. It carries no lease or generation id.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub(crate) struct SharedBrowserHostStatus {
    version: u8,
    mode: &'static str,
}

impl SharedBrowserHostStatus {
    const LAZY: Self = Self {
        version: 1,
        mode: super::managed::MANAGED_BROWSER_HOST_LAZY_MODE,
    };
}

/// `sharedBrowserHostPolicy`: whether the hosted browser policy covers the
/// space. Always present, so a client can also tell a controller that knows
/// about browser hosts from one that does not.
pub(crate) const SHARED_BROWSER_HOST_POLICY_COVERED: &str = "covered";
pub(crate) const SHARED_BROWSER_HOST_POLICY_OFF: &str = "off";

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RuntimeStatusResponse {
    runtimes: Vec<RuntimeStatusEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    preferred_runtime_id: Option<String>,
    shared_browser_host_policy: &'static str,
    /// `true` when local-engine turns are on for the viewer
    /// (`CLAUDE_CODE_LANE_USER_IDS`, docs/Local-Engine-Turns.md 2.10), and
    /// absent otherwise. Studio needs it to offer their setup: until then no
    /// runtime has `claudeCode`.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    claude_code_lane: bool,
}

/// Whether a status row shows `sharedBrowserHost`: its active lease is live
/// (not released or failed, not quarantined by a stop), the runtime is not a private
/// self-hosted one, it registered as a browser host for exactly that lease,
/// and the policy covers the space.
fn shared_browser_host_status(
    policy_covers_project: bool,
    is_private_self_hosted: bool,
    provider: &str,
    capabilities: &JsonValue,
    lease_id: Option<Uuid>,
    lease_status: Option<&str>,
    lease_released_at: Option<DateTime<Utc>>,
) -> Option<SharedBrowserHostStatus> {
    let lease_is_live = lease_id.is_some()
        && lease_released_at.is_none()
        && lease_status
            .is_some_and(|status| !matches!(status, "cleanup_pending" | "released" | "failed"));
    (policy_covers_project
        && lease_is_live
        && !is_private_self_hosted
        && super::managed::runtime_is_registered_browser_host(provider, capabilities, lease_id))
    .then_some(SharedBrowserHostStatus::LAZY)
}

/// A stop as a status entry reports it in `lastStopReason` and
/// `lastStoppedAt`.
#[derive(Debug, Clone, PartialEq, Eq)]
struct LastStop {
    reason: String,
    at: DateTime<Utc>,
}

/// The newest stop of a runtime since it last came up, or none.
///
/// - A stop whose quarantine holds the active lease (`quarantine`) is that
///   stop: no registration gets past a quarantine.
/// - Otherwise it is the runtime's newest `stopped` record (`finished`), when
///   that is newer than its newest registration. A stop of a runtime that
///   came up again since is no longer its last word.
/// - A runtime that reads `ready`, `running` or `draining` is up, whatever
///   the records say: retention prunes a registration after 14 days but never
///   a `stopped` record.
///
/// The reason is the bounded token `stopReason` uses.
fn last_stop_since_ready(
    status: &str,
    quarantine: Option<(DateTime<Utc>, &str)>,
    finished: Option<(DateTime<Utc>, &str)>,
    last_registered_at: Option<DateTime<Utc>>,
) -> Option<LastStop> {
    if matches!(status, "ready" | "running" | "draining") {
        return None;
    }
    let (at, reason) = match quarantine {
        Some(stop) => stop,
        None => finished.filter(|(stopped_at, _)| {
            last_registered_at.map_or(true, |ready| *stopped_at > ready)
        })?,
    };
    Some(LastStop {
        reason: super::run_interruptions::interruption_reason_token(reason).to_string(),
        at,
    })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RuntimeDrainResponse {
    ok: bool,
    contract_version: u8,
    runtime_id: String,
    status: String,
    active_job_count: i64,
    drain_expires_at: Option<DateTime<Utc>>,
}

const RUNTIME_DRAIN_LEASE_SECONDS: i64 = 90;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RuntimeLogsQuery {
    session_id: Option<String>,
    limit: Option<u32>,
    runtime_id: Option<String>,
    kind: Option<String>,
    since: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RuntimeLogEntry {
    runtime_id: String,
    kind: String,
    created_at: String,
    data: JsonValue,
}

fn build_runtime_logs_sql(
    has_runtime_filter: bool,
    has_kind_filter: bool,
    has_since_filter: bool,
) -> String {
    let mut sql = String::from(
        "select e.runtime_id, e.kind, e.data, e.created_at,
                runtime_record.provider as runtime_provider,
                runtime_record.capabilities as runtime_capabilities
         from runtime_events e
         left join runtimes runtime_record
           on runtime_record.id = e.runtime_id
          and runtime_record.project_id = e.project_id
         where e.project_id = $1
           and (
             $2::boolean
             or (
               e.kind <> 'shared_tenant_heartbeat'
               and not (e.kind = 'agent.complete' and e.conversation_id is null)
             )
           )
           and (
             $2::boolean
             or e.conversation_id is null
             or exists (
               select 1
               from conversations c
               where c.id = e.conversation_id
                 and c.project_id = e.project_id
                 and (
                   lower(c.visibility) <> 'private'
                   or c.created_by = $3
                   or exists (
                     select 1
                     from conversation_participants cp
                     where cp.conversation_id = c.id
                       and cp.user_id = $3
                   )
                 )
             )
           )
           and (
             $2::boolean
             or not exists (
               select 1
               from runtimes private_runtime
               where private_runtime.id = e.runtime_id
                 and (
                   regexp_replace(lower(btrim(private_runtime.provider)), '[-_[:space:]]+', '_', 'g') = 'self_hosted'
                   or not (
                     regexp_replace(lower(btrim(private_runtime.provider)), '[-_[:space:]]+', '_', 'g') = any($4::text[])
                   )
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
                 ) is distinct from $3::uuid::text
             )
           )",
    );
    let mut next_index = 5;

    if has_runtime_filter {
        sql.push_str(&format!(" and e.runtime_id = ${next_index}"));
        next_index += 1;
    }

    if has_kind_filter {
        sql.push_str(&format!(" and e.kind = ${next_index}"));
        next_index += 1;
    }

    if has_since_filter {
        sql.push_str(&format!(" and e.created_at >= ${next_index}"));
        next_index += 1;
    }

    sql.push_str(&format!(" order by e.created_at desc limit ${next_index}"));
    sql
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RuntimePreferenceBody {
    runtime_id: Option<String>,
    #[serde(default)]
    source: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RuntimePreferenceResponse {
    project_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    runtime_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    source: Option<String>,
    updated_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", rename = "displayName")]
    display_name: Option<String>,
}

fn origin_info_from_status_row(row: &tokio_postgres::Row) -> Option<RuntimeEnsureOriginInfo> {
    let instance_id: Option<Uuid> = row.get("origin_instance_id");
    let status: Option<String> = row.get("origin_status");
    let origin_id: Option<Uuid> = row.get("origin_origin_id");
    let lease_id: Option<Uuid> = row.get("origin_lease_id");
    let mode: Option<String> = row.get("origin_mode");
    let endpoint: Option<String> = row.get("origin_endpoint");
    let protocols: Option<Vec<String>> = row.get("origin_protocols");
    let metadata: Option<JsonValue> = row.get("origin_metadata");

    if instance_id.is_none() && origin_id.is_none() && endpoint.is_none() && metadata.is_none() {
        return None;
    }

    Some(RuntimeEnsureOriginInfo {
        status,
        origin_id: origin_id.map(|value| value.to_string()),
        lease_id: lease_id.map(|value| value.to_string()),
        mode,
        protocols: protocols.unwrap_or_default(),
        endpoint,
        metadata,
    })
}

/// The image a launch asked for: its top-level `runtimeAgentImage`. An image named only in
/// `metadata.env` is not one, since neither the Docker nor the Hetzner allocator starts it.
fn extract_runtime_image_from_metadata(metadata: Option<&JsonValue>) -> Option<String> {
    let object = metadata?.as_object()?;
    object
        .get("runtimeAgentImage")
        .or_else(|| object.get("runtime_agent_image"))
        .or_else(|| object.get("runtime-agent-image"))
        .and_then(JsonValue::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn ensure_runtime_activity_identity(
    context: &RequestContext,
) -> Result<(), (StatusCode, Json<ApiError>)> {
    if context.scoped_claims.is_some() {
        return Err(unauthorized(
            "scoped runtime tokens cannot report user activity",
        ));
    }
    Ok(())
}

#[instrument(skip(state, headers, payload))]
pub(crate) async fn runtime_activity(
    axum::extract::State(state): axum::extract::State<AppState>,
    Path(project_id_raw): Path<String>,
    headers: HeaderMap,
    axum::Json(payload): axum::Json<RuntimeActivityPayload>,
) -> Result<Json<RuntimeActivityResponse>, (StatusCode, Json<ApiError>)> {
    let project_id = Uuid::from_str(project_id_raw.trim())
        .map_err(|_| bad_request("project_id must be a valid UUID"))?;

    let auth_context = authenticate_request(&state.config, &headers).await?;
    ensure_runtime_activity_identity(&auth_context)?;

    let processed_tenants: Vec<(Uuid, Option<String>, Option<String>)> = payload
        .tenants
        .as_ref()
        .into_iter()
        .flatten()
        .filter_map(|tenant| {
            let tenant_id = tenant
                .project_id
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .and_then(|value| Uuid::from_str(value).ok())?;
            Some((
                tenant_id,
                tenant.workspace_path.clone(),
                tenant.status.clone(),
            ))
        })
        .collect();

    {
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
        for (tenant_id, _, _) in &processed_tenants {
            let tenant_project = load_project_record(&transaction, tenant_id).await?;
            ensure_project_write_access(&transaction, &tenant_project, &auth_context, None).await?;
        }
        transaction.commit().await.map_err(|error| {
            internal_error(format!("failed to commit activity transaction: {error}"))
        })?;
    }

    let status_is_idle = payload
        .status
        .as_deref()
        .map(|value| value.eq_ignore_ascii_case("idle"))
        .unwrap_or(false);
    let last_interaction_at = payload
        .last_interaction_at
        .as_deref()
        .and_then(|value| DateTime::parse_from_rfc3339(value).ok())
        .map(|value| value.with_timezone(&Utc));
    let idle_ttl_override = payload.idle_ttl_seconds;
    let entry = state
        .runtime_activity
        .mark_active(project_id, idle_ttl_override, last_interaction_at)
        .await;

    // Durable copy of GENUINE user activity (this endpoint is only called by
    // real clients — sweep bookkeeping never writes here). The idle-stop sweep
    // reads this table, so it survives controller restarts and cannot be
    // confused by in-memory refreshes. Active pings only; an explicit idle
    // signal must not extend the activity window.
    if !status_is_idle {
        let connection = state
            .pool
            .get()
            .await
            .map_err(|error| internal_error(format!("failed to get connection: {error}")))?;
        let result = connection
            .execute(
                "insert into project_user_activity (project_id, last_active_at)
                 values ($1, now())
                 on conflict (project_id) do update set last_active_at = now()",
                &[&project_id],
            )
            .await;
        if let Err(error) = result {
            let code = error.as_db_error().map(|db_error| db_error.code());
            if !matches!(
                code,
                Some(&tokio_postgres::error::SqlState::UNDEFINED_TABLE)
            ) {
                warn!(project_id = %project_id, %error, "failed to persist project user activity");
            }
        }
    }

    let mut released_jobs = 0usize;
    if status_is_idle {
        released_jobs = release_leases_for_project(
            &state,
            &project_id,
            entry.idle_ttl_seconds,
            "explicit_idle_signal",
            IdleRelease::Requested,
        )
        .await
        .map_err(|error| internal_error(format!("failed to release leases: {error}")))?;
        if released_jobs > 0 {
            state.runtime_activity.mark_released(&project_id).await;
        }
    }

    if !processed_tenants.is_empty() {
        let tenant_json_items: Vec<JsonValue> = processed_tenants
            .iter()
            .map(|(tenant_id, workspace_path, status)| {
                let mut map = serde_json::Map::new();
                map.insert(
                    "projectId".to_string(),
                    JsonValue::String(tenant_id.to_string()),
                );
                if let Some(path) = workspace_path {
                    map.insert("workspacePath".to_string(), JsonValue::String(path.clone()));
                }
                if let Some(state_value) = status {
                    map.insert("status".to_string(), JsonValue::String(state_value.clone()));
                }
                JsonValue::Object(map)
            })
            .collect();
        let tenant_json_value = JsonValue::Array(tenant_json_items.clone());
        let tenant_metadata = {
            let mut map = serde_json::Map::new();
            map.insert("tenants".to_string(), tenant_json_value.clone());
            JsonValue::Object(map)
        };

        let touched_runtime_ids: Vec<Uuid> = {
            let mut touched_runtime_ids: Vec<Uuid> = Vec::new();
            let mut lease_conn = state.pool.get().await.map_err(|error| {
                internal_error(format!(
                    "failed to get connection for tenant heartbeat: {error}"
                ))
            })?;
            let lease_tx = lease_conn.transaction().await.map_err(|error| {
                internal_error(format!(
                    "failed to start tenant heartbeat transaction: {error}"
                ))
            })?;
            let host_runtimes = lease_tx
                    .query(
                        "select id, active_lease_id from runtimes where project_id = $1 and active_lease_id is not null",
                        &[&project_id],
                    )
                    .await
                    .map_err(|error| {
                        internal_error(format!(
                            "failed to load runtime leases for tenant heartbeat: {error}"
                        ))
                    })?;

            for host in host_runtimes {
                let runtime_id: Uuid = host.get("id");
                let lease_id: Option<Uuid> = host.get("active_lease_id");
                let Some(lease_id) = lease_id else {
                    continue;
                };
                let scope_row = lease_tx
                    .query_opt(
                        "select scope from runtime_leases where id = $1 for update",
                        &[&lease_id],
                    )
                    .await
                    .map_err(|error| {
                        internal_error(format!("failed to inspect runtime lease scope: {error}"))
                    })?;
                let Some(scope_row) = scope_row else {
                    continue;
                };
                let scope: String = scope_row.get("scope");
                if scope != "shared" {
                    continue;
                }
                lease_tx
                        .execute(
                            "update runtime_leases set metadata = coalesce(metadata, '{}'::jsonb) || $2::jsonb, updated_at = now() where id = $1",
                            &[&lease_id, &tenant_metadata],
                        )
                        .await
                        .map_err(|error| {
                            internal_error(format!("failed to store tenant manifest: {error}"))
                        })?;
                // Liveness and the manifest already persist via the lease
                // row (metadata + updated_at) and the runtime.shared_tenants
                // pub/sub event below. We deliberately do NOT write a
                // runtime_events row per heartbeat: nothing reads it, and at
                // heartbeat frequency it was the dominant source of the
                // table's unbounded growth.
                touched_runtime_ids.push(runtime_id);
            }

            lease_tx.commit().await.map_err(|error| {
                internal_error(format!("failed to commit tenant heartbeat: {error}"))
            })?;

            touched_runtime_ids
        };

        for runtime_id in touched_runtime_ids {
            publish_controller_event(
                &state.events,
                "runtime.shared_tenants",
                Some(project_id),
                Some(runtime_id),
                None,
                None,
                tenant_metadata.clone(),
            );
        }
    }

    Ok(Json(RuntimeActivityResponse {
        ok: true,
        released_jobs,
    }))
}

#[instrument(skip(state, headers, query))]
pub(crate) async fn runtime_status(
    axum::extract::State(state): axum::extract::State<AppState>,
    Path(project_id_raw): Path<String>,
    headers: HeaderMap,
    Query(query): Query<RuntimeStatusQuery>,
) -> Result<Json<RuntimeStatusResponse>, (StatusCode, Json<ApiError>)> {
    let project_id = Uuid::from_str(project_id_raw.trim())
        .map_err(|_| bad_request("project_id must be a valid UUID"))?;

    let session_id = parse_optional_uuid_param(query.session_id.clone(), "sessionId")?;
    let auth_context = authenticate_request(&state.config, &headers).await?;

    let mut connection = state
        .pool
        .get()
        .await
        .map_err(|error| database_unavailable("Runtime status", error))?;
    let transaction = connection
        .transaction()
        .await
        .map_err(|error| database_unavailable("Runtime status", error))?;

    let project = match load_project_record(&transaction, &project_id).await {
        Ok(project) => project,
        Err((status, _))
            if status == StatusCode::NOT_FOUND && state.config.auto_create_projects =>
        {
            ensure_project_exists(&transaction, &project_id, state.config.auto_create_projects)
                .await?;
            load_project_record(&transaction, &project_id).await?
        }
        Err(err) => return Err(err),
    };
    ensure_project_access(&transaction, &project, &auth_context, session_id).await?;

    // Local-engine turns are shown only to a person's own session that the
    // switch covers: never to the service role or a scoped token
    // (docs/Local-Engine-Turns.md 2.10).
    let claude_code_viewer = crate::auth::require_user_session(&auth_context)
        .ok()
        .filter(|viewer| state.config.claude_code_lane.allow(*viewer));
    let response = load_runtime_status_response_for_viewer(
        &state,
        &transaction,
        &project_id,
        auth_context.user_id,
        auth_context.is_service_role,
        claude_code_viewer,
    )
    .await?;

    transaction.commit().await.map_err(|error| {
        internal_error(format!("failed to finalize runtime status check: {error}"))
    })?;

    tracing::info!(
        project_id = %project_id,
        entry_count = response.runtimes.len(),
        first_status = response.runtimes.get(0).map(|e| e.status.clone()).unwrap_or_default(),
        first_health = response.runtimes.get(0).map(|e| e.health.clone()).unwrap_or_default(),
        "[runtime_status] returning runtimes"
    );

    Ok(Json(response))
}

/// Every runtime of the space, private ones included, for a caller with no
/// viewer, such as the operator support snapshot. It shows no runtime's
/// `claudeCode`, which only its owner sees.
pub(crate) async fn load_runtime_status_response(
    state: &AppState,
    transaction: &tokio_postgres::Transaction<'_>,
    project_id: &Uuid,
) -> Result<RuntimeStatusResponse, (StatusCode, Json<ApiError>)> {
    load_runtime_status_response_for_viewer(state, transaction, project_id, None, true, None).await
}

enum DrainAction {
    Drain,
    DrainIfIdle,
    Resume,
}

/// Fence a user-owned desktop runtime from taking another lease while allowing
/// its already-leased job to heartbeat and complete. Electron calls this only
/// after the user chooses to wait for a safe quit/update restart.
#[instrument(skip(state, headers))]
pub(super) async fn drain_runtime(
    axum::extract::State(state): axum::extract::State<AppState>,
    Path((project_id_raw, runtime_id_raw)): Path<(String, String)>,
    headers: HeaderMap,
) -> Result<Json<RuntimeDrainResponse>, (StatusCode, Json<ApiError>)> {
    set_runtime_drain_state(
        state,
        project_id_raw,
        runtime_id_raw,
        headers,
        DrainAction::Drain,
    )
    .await
}

/// Automatic restarts use a distinct route so an older controller cannot
/// silently ignore the idle requirement and fence a busy machine.
#[instrument(skip(state, headers))]
pub(super) async fn drain_runtime_if_idle(
    axum::extract::State(state): axum::extract::State<AppState>,
    Path((project_id_raw, runtime_id_raw)): Path<(String, String)>,
    headers: HeaderMap,
) -> Result<Json<RuntimeDrainResponse>, (StatusCode, Json<ApiError>)> {
    set_runtime_drain_state(
        state,
        project_id_raw,
        runtime_id_raw,
        headers,
        DrainAction::DrainIfIdle,
    )
    .await
}

#[instrument(skip(state, headers))]
pub(super) async fn resume_runtime(
    axum::extract::State(state): axum::extract::State<AppState>,
    Path((project_id_raw, runtime_id_raw)): Path<(String, String)>,
    headers: HeaderMap,
) -> Result<Json<RuntimeDrainResponse>, (StatusCode, Json<ApiError>)> {
    set_runtime_drain_state(
        state,
        project_id_raw,
        runtime_id_raw,
        headers,
        DrainAction::Resume,
    )
    .await
}

async fn set_runtime_drain_state(
    state: AppState,
    project_id_raw: String,
    runtime_id_raw: String,
    headers: HeaderMap,
    action: DrainAction,
) -> Result<Json<RuntimeDrainResponse>, (StatusCode, Json<ApiError>)> {
    let project_id = Uuid::from_str(project_id_raw.trim())
        .map_err(|_| bad_request("project_id must be a valid UUID"))?;
    let runtime_id = Uuid::from_str(runtime_id_raw.trim())
        .map_err(|_| bad_request("runtime_id must be a valid UUID"))?;
    let auth_context = authenticate_request(&state.config, &headers).await?;

    let mut connection = state
        .pool
        .get()
        .await
        .map_err(|error| database_unavailable("Runtime drain", error))?;
    let transaction = connection
        .transaction()
        .await
        .map_err(|error| database_unavailable("Runtime drain", error))?;

    let project = load_project_record(&transaction, &project_id).await?;
    if project
        ._status
        .as_deref()
        .is_some_and(|status| status.eq_ignore_ascii_case("deleted"))
    {
        return deleted_space_drain_state(
            &state,
            &transaction,
            &auth_context,
            &project_id,
            &runtime_id,
            matches!(action, DrainAction::Drain),
        )
        .await;
    }
    ensure_project_write_access(&transaction, &project, &auth_context, None).await?;

    let row = transaction
        .query_opt(
            "select provider, capabilities, status
             from runtimes
             where id = $1 and project_id = $2
             for update",
            &[&runtime_id, &project_id],
        )
        .await
        .map_err(|error| internal_error(format!("failed to load runtime for drain: {error}")))?;
    let Some(row) = row else {
        return Err(crate::not_found("runtime not found for project"));
    };
    let provider: String = row.get("provider");
    let capabilities: JsonValue = row.get("capabilities");
    let status: String = row.get("status");
    if !super::access::runtime_is_private_self_hosted(&state, &provider, &capabilities) {
        return Err(crate::forbidden(
            "Only a private self-hosted runtime can be drained by its desktop owner",
        ));
    }
    super::access::ensure_self_hosted_runtime_access(
        &state,
        &provider,
        &capabilities,
        auth_context.user_id,
        auth_context.is_service_role,
    )?;

    if !matches!(status.as_str(), "ready" | "running" | "draining") {
        return Err((
            StatusCode::CONFLICT,
            Json(ApiError::new(format!(
                "runtime cannot change drain state from status {status}"
            ))),
        ));
    }

    // Lease and placement transactions take a shared lock on this runtime.
    // Read jobs after acquiring its row lock, before changing status: even a
    // brief drain can fail a queued turn that requires this exact machine.
    let idle_only = matches!(action, DrainAction::DrainIfIdle);
    let active_job_count: i64 = transaction
        .query_one(
            "select count(*)::bigint
             from agent_jobs
             where (leased_by_runtime_id = $1 and status = 'leased')
                or ($2 and target_runtime_id = $1 and status = 'queued')",
            &[&runtime_id, &idle_only],
        )
        .await
        .map_err(|error| internal_error(format!("failed to count draining jobs: {error}")))?
        .get(0);
    if idle_only && (status == "draining" || active_job_count != 0) {
        return Err((
            StatusCode::CONFLICT,
            Json(ApiError::new("runtime is not idle")),
        ));
    }

    let should_drain = !matches!(action, DrainAction::Resume);
    let target_status = if should_drain { "draining" } else { "ready" };
    let drain_expires_at =
        should_drain.then(|| Utc::now() + ChronoDuration::seconds(RUNTIME_DRAIN_LEASE_SECONDS));
    transaction
        .execute(
            "update runtimes
             set status = $3,
                 drain_expires_at = $4,
                 updated_at = now()
             where id = $1 and project_id = $2",
            &[&runtime_id, &project_id, &target_status, &drain_expires_at],
        )
        .await
        .map_err(|error| {
            internal_error(format!("failed to change runtime drain state: {error}"))
        })?;

    transaction
        .commit()
        .await
        .map_err(|error| internal_error(format!("failed to finalize runtime drain: {error}")))?;

    Ok(Json(RuntimeDrainResponse {
        ok: true,
        contract_version: 1,
        runtime_id: runtime_id.to_string(),
        status: target_status.to_string(),
        active_job_count,
        drain_expires_at,
    }))
}

/// The drain state of a runtime of the deleted space `project_id`, for the
/// Desktop that runs it and is about to quit.
///
/// Desktop fences its runtime and waits until no job is active. A deleted
/// space's runtime has nothing left to wait for: the delete canceled every
/// job of the space and stopped the runtime, and the controller refuses its
/// leases, heartbeats and job calls. So its owner gets the fence with no
/// active job, which lets Desktop quit, and the stopped runtime is not
/// written. A resume is refused, since nothing brings the space back. Anyone
/// else gets the `404` every deleted space answers.
async fn deleted_space_drain_state(
    state: &AppState,
    transaction: &tokio_postgres::Transaction<'_>,
    auth_context: &RequestContext,
    project_id: &Uuid,
    runtime_id: &Uuid,
    should_drain: bool,
) -> Result<Json<RuntimeDrainResponse>, (StatusCode, Json<ApiError>)> {
    let row = if auth_context.scoped_claims.is_some() {
        None
    } else {
        transaction
            .query_opt(
                "select provider, capabilities
                 from runtimes
                 where id = $1 and project_id = $2",
                &[runtime_id, project_id],
            )
            .await
            .map_err(|error| internal_error(format!("failed to load runtime for drain: {error}")))?
    };
    let owned = row.is_some_and(|row| {
        let provider: String = row.get("provider");
        let capabilities: JsonValue = row.get("capabilities");
        super::access::runtime_is_private_self_hosted(state, &provider, &capabilities)
            && super::access::self_hosted_runtime_is_accessible_to_user(
                state,
                &provider,
                &capabilities,
                auth_context.user_id,
                auth_context.is_service_role,
            )
    });
    if !owned {
        return Err(crate::not_found("project not found"));
    }
    if !should_drain {
        return Err(space_deleted(StatusCode::GONE));
    }
    Ok(Json(RuntimeDrainResponse {
        ok: true,
        contract_version: 1,
        runtime_id: runtime_id.to_string(),
        status: "draining".to_string(),
        active_job_count: 0,
        drain_expires_at: Some(Utc::now() + ChronoDuration::seconds(RUNTIME_DRAIN_LEASE_SECONDS)),
    }))
}

/// The space's runtimes as `viewer_user_id` may see them: another person's
/// private runtime only with `include_all_private_runtimes`.
/// `claude_code_viewer` is the person whose own private runtimes show their
/// `claudeCode`, set only for a person's own session that local-engine turns
/// are on for; it also sets `claudeCodeLane`.
async fn load_runtime_status_response_for_viewer(
    state: &AppState,
    transaction: &tokio_postgres::Transaction<'_>,
    project_id: &Uuid,
    viewer_user_id: Option<Uuid>,
    include_all_private_runtimes: bool,
    claude_code_viewer: Option<Uuid>,
) -> Result<RuntimeStatusResponse, (StatusCode, Json<ApiError>)> {
    let rows = transaction
        .query(
            &format!(
                "select r.id,
                    r.provider,
                    r.capabilities,
                    r.status,
                    r.idle_ttl_seconds,
                    r.created_at,
                    r.last_seen_at,
                    r.endpoint_url,
                    r.task_ref,
                    r.updated_at,
                    r.display_name,
                    {up_or_starting} as is_up_or_starting,
                    {runs_its_agents} as runs_its_agents,
                    oi.id as origin_instance_id,
                    oi.status as origin_status,
                    oi.origin_id as origin_origin_id,
                    oi.lease_id as origin_lease_id,
                    -- An instance a dispatch started before its mode was
                    -- recorded reports its registered origin's mode.
                    coalesce(
                      oi.mode,
                      (select o.mode from workspace_origins o
                       where o.id = oi.origin_id and o.project_id = oi.project_id)
                    ) as origin_mode,
                    oi.endpoint as origin_endpoint,
                    oi.protocols as origin_protocols,
                    oi.metadata as origin_metadata,
                    rl.metadata as lease_metadata,
                    rl.requested_at as lease_requested_at,
                    rl.id as lease_id,
                    rl.status as lease_status,
                    rl.released_at as lease_released_at,
                    quarantine.created_at as stop_requested_at,
                    quarantine.reason as stop_reason,
                    finished_stop.created_at as finished_stop_at,
                    finished_stop.reason as finished_stop_reason,
                    last_registration.created_at as last_registered_at
             from runtimes r
             left join runtime_leases rl
               on rl.id = r.active_lease_id
             -- The stop whose quarantine holds the active lease while its
             -- provider release is pending, as its first quarantine recorded
             -- it: a later stop of the lease, such as the runtime's own
             -- shutdown or the sweep's retry, is still that stop. A launch
             -- quarantined after a failed provider call records another kind
             -- and is not a stop.
             left join lateral (
                select e.created_at, e.data ->> 'reason' as reason
                from runtime_events e
                where rl.status = 'cleanup_pending'
                  and rl.released_at is null
                  and e.runtime_id = r.id
                  and e.kind = 'provider_release_cleanup_pending'
                  and e.data ->> 'runtimeLeaseId' = rl.id::text
                order by e.created_at asc
                limit 1
             ) quarantine on true
             -- The runtime's newest finished stop and its newest
             -- registration, which tell whether that stop is still its last
             -- word once the quarantine is gone (last_stop_since_ready). Each
             -- reads one row of runtime_events_runtime_idx.
             left join lateral (
                select e.created_at, e.data ->> 'reason' as reason
                from runtime_events e
                where e.runtime_id = r.id
                  and e.kind = 'stopped'
                order by e.created_at desc
                limit 1
             ) finished_stop on true
             left join lateral (
                select e.created_at
                from runtime_events e
                where e.runtime_id = r.id
                  and e.kind = 'registered'
                order by e.created_at desc
                limit 1
             ) last_registration on true
             left join lateral (
                select oi.*
                from origin_instances oi
                where oi.runtime_id = r.id
                  -- Only the runtime's own project's origins, never one a
                  -- tenant attach recorded for another project.
                  and oi.project_id = r.project_id
                  and oi.status <> 'released'
                order by oi.updated_at desc
                limit 1
             ) oi on true
             where r.project_id = $1
               and r.status <> 'removed'
             order by
               case
                 when coalesce(rl.metadata #>> '{{source}}', '') = 'skill_multi_agent_plan' then 1
                 else 0
               end,
               r.updated_at desc",
                up_or_starting = super::picked_runtime::runtime_is_up_or_starting("r", "rl", "$2"),
                runs_its_agents = super::picked_runtime::runtime_runs_its_agents("r", "rl"),
            ),
            // None that a message is still asking for.
            &[project_id, &Vec::<Uuid>::new()],
        )
        .await
        .map_err(|error| internal_error(format!("failed to load runtime status: {error}")))?;

    let preference = if let Some(viewer_user_id) = viewer_user_id {
        state
            .runtime_preferences
            .get_private(project_id, &viewer_user_id)
            .await
            .or(state.runtime_preferences.get(project_id).await)
    } else {
        state.runtime_preferences.get(project_id).await
    };
    let preferred_runtime_id = preference
        .as_ref()
        .and_then(|entry| entry.runtime_id)
        .map(|id| id.to_string());
    let picked_by_person = preference
        .as_ref()
        .is_some_and(RuntimePreferenceEntry::chosen_by_a_person);

    let policy_covers_project = state.config.hosted_browser_host.allows_project(project_id);
    let mut entries: Vec<RuntimeStatusEntry> = Vec::with_capacity(rows.len());
    for row in rows {
        let runtime_id: Uuid = row.get("id");
        let status: String = row.get("status");
        let provider: String = row.get("provider");
        let capabilities: JsonValue = row.get("capabilities");
        if !super::access::self_hosted_runtime_is_accessible_to_user(
            state,
            &provider,
            &capabilities,
            viewer_user_id,
            include_all_private_runtimes,
        ) {
            continue;
        }
        let endpoint_url: Option<String> = row.get("endpoint_url");
        let last_seen_at: Option<DateTime<Utc>> = row.get("last_seen_at");
        let created_at: Option<DateTime<Utc>> = row.get("created_at");
        let launch_requested_at: Option<DateTime<Utc>> = row.get("lease_requested_at");
        let stop_requested_at: Option<DateTime<Utc>> = row.get("stop_requested_at");
        let quarantine_reason: Option<&str> = row.get("stop_reason");
        let stop_reason = stop_requested_at.map(|_| {
            super::run_interruptions::interruption_reason_token(
                quarantine_reason.unwrap_or_default(),
            )
            .to_string()
        });
        let finished_stop_at: Option<DateTime<Utc>> = row.get("finished_stop_at");
        let finished_stop_reason: Option<&str> = row.get("finished_stop_reason");
        let last_stop = last_stop_since_ready(
            &status,
            stop_requested_at.map(|at| (at, quarantine_reason.unwrap_or_default())),
            finished_stop_at.map(|at| (at, finished_stop_reason.unwrap_or_default())),
            row.get("last_registered_at"),
        );
        let idle_ttl_seconds: i32 = row.get("idle_ttl_seconds");
        let origin = origin_info_from_status_row(&row);
        let is_private_self_hosted =
            super::access::runtime_is_private_self_hosted(state, &provider, &capabilities);
        let is_local = origin
            .as_ref()
            .and_then(|info| info.mode.clone())
            .map(|mode| mode.to_ascii_lowercase() == "desktop")
            .unwrap_or(false)
            || is_private_self_hosted
            || endpoint_matches_local(endpoint_url.as_deref());
        let health =
            determine_runtime_health(last_seen_at, idle_ttl_seconds, status.as_str(), is_local);
        let resources = state
            .runtime_resource_usage
            .get(&runtime_id)
            .await
            .map(RuntimeResourceUsageEntry::from);
        let lease_metadata: Option<JsonValue> = row.get("lease_metadata");
        let runtime_image = extract_runtime_image_from_metadata(lease_metadata.as_ref());
        let shared_browser_host = shared_browser_host_status(
            policy_covers_project,
            is_private_self_hosted,
            &provider,
            &capabilities,
            row.get("lease_id"),
            row.get("lease_status"),
            row.get("lease_released_at"),
        );
        // Checked here rather than left to the private-row filter above,
        // which the service role and the operator snapshot skip.
        let claude_code = claude_code_viewer
            .filter(|viewer| {
                is_private_self_hosted
                    && super::access::self_hosted_owner_user_id(&capabilities) == Some(*viewer)
            })
            .and_then(|_| claude_code_status_from_capabilities(&capabilities));

        let is_preferred = preferred_runtime_id
            .as_ref()
            .is_some_and(|value| value == &runtime_id.to_string());

        entries.push(RuntimeStatusEntry {
            runtime_id: runtime_id.to_string(),
            status,
            provider,
            idle_ttl_seconds,
            created_at: created_at.map(|value| value.to_rfc3339()),
            last_seen_at: last_seen_at.map(|value| value.to_rfc3339()),
            launch_requested_at: launch_requested_at.map(|value| value.to_rfc3339()),
            stop_requested_at: stop_requested_at.map(|value| value.to_rfc3339()),
            stop_reason,
            last_stopped_at: last_stop.as_ref().map(|stop| stop.at.to_rfc3339()),
            last_stop_reason: last_stop.map(|stop| stop.reason),
            is_up_or_starting: row.get("is_up_or_starting"),
            runs_its_agents: row.get("runs_its_agents"),
            endpoint_url: endpoint_url.clone(),
            task_ref: row.get("task_ref"),
            is_local,
            is_private_self_hosted,
            is_preferred,
            is_picked_by_person: is_preferred && picked_by_person,
            health,
            display_name: row.get::<_, Option<String>>("display_name"),
            origin,
            resources,
            runtime_image,
            shared_browser_host,
            skill_packs: skill_packs_from_capabilities(&capabilities),
            claude_code,
        });
        // Apply the public response cap only after private-runtime ownership
        // filtering. Otherwise another user's private rows can consume the SQL
        // limit and hide runtimes this viewer is actually allowed to see.
        if entries.len() == 20 {
            break;
        }
    }

    let preferred_runtime_id = preferred_runtime_id.filter(|preferred| {
        entries
            .iter()
            .any(|entry| entry.runtime_id.as_str() == preferred.as_str())
    });

    Ok(RuntimeStatusResponse {
        runtimes: entries,
        preferred_runtime_id,
        shared_browser_host_policy: if policy_covers_project {
            SHARED_BROWSER_HOST_POLICY_COVERED
        } else {
            SHARED_BROWSER_HOST_POLICY_OFF
        },
        claude_code_lane: claude_code_viewer.is_some(),
    })
}

#[instrument(skip(state, headers))]
pub(super) async fn runtime_preference(
    axum::extract::State(state): axum::extract::State<AppState>,
    Path(project_id_raw): Path<String>,
    headers: HeaderMap,
    Query(query): Query<RuntimeStatusQuery>,
) -> Result<Json<RuntimePreferenceResponse>, (StatusCode, Json<ApiError>)> {
    let project_id = Uuid::from_str(project_id_raw.trim())
        .map_err(|_| bad_request("project_id must be a valid UUID"))?;

    let session_id = parse_optional_uuid_param(query.session_id.clone(), "sessionId")?;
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
    ensure_project_access(&transaction, &project, &auth_context, session_id).await?;

    let preference = if let Some(user_id) = auth_context.user_id {
        state
            .runtime_preferences
            .get_private(&project_id, &user_id)
            .await
            .or(state.runtime_preferences.get(&project_id).await)
    } else {
        state.runtime_preferences.get(&project_id).await
    };
    let mut runtime_id = preference
        .as_ref()
        .and_then(|entry| entry.runtime_id)
        .map(|id| id.to_string());
    if let Some(preferred_id) = preference.as_ref().and_then(|entry| entry.runtime_id) {
        let row = transaction
            .query_opt(
                "select provider, capabilities from runtimes where project_id = $1 and id = $2",
                &[&project_id, &preferred_id],
            )
            .await
            .map_err(|error| {
                internal_error(format!(
                    "failed to validate preferred runtime owner: {error}"
                ))
            })?;
        let accessible = row.is_some_and(|row| {
            let provider: String = row.get("provider");
            let capabilities: JsonValue = row.get("capabilities");
            super::access::self_hosted_runtime_is_accessible_to_user(
                &state,
                &provider,
                &capabilities,
                auth_context.user_id,
                auth_context.is_service_role,
            )
        });
        if !accessible {
            runtime_id = None;
        }
    }
    transaction.commit().await.map_err(|error| {
        internal_error(format!("failed to finalize preference lookup: {error}"))
    })?;

    let visible_preference = runtime_id.is_some();
    let source = visible_preference
        .then(|| preference.as_ref().and_then(|entry| entry.source.clone()))
        .flatten();
    let updated_at = visible_preference
        .then(|| {
            preference
                .as_ref()
                .map(|entry| entry.updated_at.to_rfc3339())
        })
        .flatten();
    let display_name = visible_preference
        .then(|| {
            preference
                .as_ref()
                .and_then(|entry| entry.display_name.clone())
        })
        .flatten();

    Ok(Json(RuntimePreferenceResponse {
        project_id: project_id.to_string(),
        runtime_id,
        source,
        updated_at,
        display_name,
    }))
}

#[instrument(skip(state, headers, body))]
pub(super) async fn set_runtime_preference(
    axum::extract::State(state): axum::extract::State<AppState>,
    Path(project_id_raw): Path<String>,
    headers: HeaderMap,
    Json(body): Json<RuntimePreferenceBody>,
) -> Result<Json<RuntimePreferenceResponse>, (StatusCode, Json<ApiError>)> {
    let project_id = Uuid::from_str(project_id_raw.trim())
        .map_err(|_| bad_request("project_id must be a valid UUID"))?;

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

    transaction.commit().await.map_err(|error| {
        internal_error(format!("failed to finalize preference change: {error}"))
    })?;

    let requested_runtime = body
        .runtime_id
        .as_ref()
        .map(|value| Uuid::from_str(value.trim()))
        .transpose()
        .map_err(|_| bad_request("runtimeId must be a valid UUID"))?;

    let mut preference_target_user = None;
    let preference_entry = if let Some(runtime_id) = requested_runtime {
        let candidate = fetch_runtime_candidate(&state.pool, &project_id, &runtime_id).await?;
        let Some(candidate) = candidate else {
            return Err(bad_request("runtimeId not found for project"));
        };
        super::access::ensure_self_hosted_runtime_access(
            &state,
            &candidate.provider,
            &candidate.capabilities,
            auth_context.user_id,
            auth_context.is_service_role,
        )?;
        // One that is off can be picked too, when the next message starts it.
        let starts_on_request = matches!(candidate.status.as_str(), "stopped" | "offline")
            && super::picked_runtime::runtime_starts_on_request(
                &state,
                &candidate.provider,
                &candidate.capabilities,
                project.org_id,
            );
        if !status_is_viable(candidate.status.as_str()) && !starts_on_request {
            return Err(bad_request("runtimeId is not ready for leases"));
        }
        let is_private = super::access::runtime_is_private_self_hosted(
            &state,
            &candidate.provider,
            &candidate.capabilities,
        );
        let source = body.source.clone().or_else(|| Some("user".to_string()));
        let display_name = candidate.display_name.clone();
        if is_private {
            let owner_user_id = auth_context.user_id.ok_or_else(|| {
                unauthorized("private runtime preference requires an authenticated owner")
            })?;
            preference_target_user = Some(owner_user_id);
            state
                .runtime_preferences
                .set_private(
                    project_id,
                    owner_user_id,
                    Some(candidate.id),
                    source.clone(),
                    display_name.clone(),
                )
                .await
        } else {
            set_shared_runtime_preference_for_context(
                &state.runtime_preferences,
                project_id,
                &auth_context,
                candidate.id,
                source.clone(),
                display_name.clone(),
            )
            .await
        }
    } else {
        preference_target_user = clear_runtime_preference_for_context(
            &state.runtime_preferences,
            &project_id,
            &auth_context,
        )
        .await;
        RuntimePreferenceEntry {
            runtime_id: None,
            source: body.source.clone(),
            updated_at: Utc::now(),
            display_name: None,
        }
    };

    let preference_event = json!({
        "runtimeId": preference_entry.runtime_id,
        "source": preference_entry.source.clone(),
        "updatedAt": preference_entry.updated_at,
        "displayName": preference_entry.display_name.clone(),
    });
    if let Some(target_user_id) = preference_target_user {
        publish_controller_event_to_user(
            &state.events,
            "runtime.preference_updated",
            Some(project_id),
            target_user_id,
            preference_event,
        );
    } else {
        publish_controller_event(
            &state.events,
            "runtime.preference_updated",
            Some(project_id),
            None,
            None,
            None,
            preference_event,
        );
    }

    Ok(Json(RuntimePreferenceResponse {
        project_id: project_id.to_string(),
        runtime_id: preference_entry.runtime_id.map(|id| id.to_string()),
        source: preference_entry.source.clone(),
        updated_at: Some(preference_entry.updated_at.to_rfc3339()),
        display_name: preference_entry.display_name.clone(),
    }))
}

/// Select a hosted runtime for the space, as the person who picked it asked. A
/// computer of theirs that was selected for them alone stands before it
/// ([`RuntimePreferenceRegistry::get_private`]), so that selection ends here:
/// their own messages would stay with the computer otherwise.
async fn set_shared_runtime_preference_for_context(
    preferences: &RuntimePreferenceRegistry,
    project_id: Uuid,
    context: &RequestContext,
    runtime_id: Uuid,
    source: Option<String>,
    display_name: Option<String>,
) -> RuntimePreferenceEntry {
    if !context.is_service_role {
        if let Some(user_id) = context.user_id {
            preferences.clear_private(&project_id, &user_id).await;
        }
    }
    preferences
        .set(project_id, Some(runtime_id), source, display_name)
        .await
}

async fn clear_runtime_preference_for_context(
    preferences: &RuntimePreferenceRegistry,
    project_id: &Uuid,
    context: &RequestContext,
) -> Option<Uuid> {
    if !context.is_service_role {
        if let Some(user_id) = context.user_id {
            if preferences.clear_private(project_id, &user_id).await {
                return Some(user_id);
            }
        }
    }

    preferences.clear(project_id).await;
    None
}

#[instrument(skip(state, headers, query))]
pub(crate) async fn runtime_logs(
    axum::extract::State(state): axum::extract::State<AppState>,
    Path(project_id_raw): Path<String>,
    headers: HeaderMap,
    Query(query): Query<RuntimeLogsQuery>,
) -> Result<Json<Vec<RuntimeLogEntry>>, (StatusCode, Json<ApiError>)> {
    let project_id = Uuid::from_str(project_id_raw.trim())
        .map_err(|_| bad_request("project_id must be a valid UUID"))?;

    let session_id = parse_optional_uuid_param(query.session_id.clone(), "sessionId")?;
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
    ensure_project_access(&transaction, &project, &auth_context, session_id).await?;

    let mut limit = query.limit.unwrap_or(50);
    if limit == 0 {
        limit = 50;
    }
    if limit > 200 {
        limit = 200;
    }
    let limit_i64: i64 = limit.into();

    let kind_filter = query
        .kind
        .as_ref()
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
        .map(|value| value.to_string());

    let since_filter = if let Some(raw) = query
        .since
        .as_ref()
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
    {
        Some(
            DateTime::parse_from_rfc3339(raw)
                .map_err(|_| bad_request("since must be an RFC3339 timestamp"))?
                .with_timezone(&Utc),
        )
    } else {
        None
    };

    let runtime_filter = query
        .runtime_id
        .as_ref()
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
        .map(|value| Uuid::from_str(value))
        .transpose()
        .map_err(|_| bad_request("runtimeId must be a valid UUID"))?;

    let conversation_filter_bypass = auth_context.is_service_role;
    let viewer_user_id = auth_context.user_id;
    let mut managed_runtime_provider_ids =
        vec![crate::provider_identifiers::PROVIDER_ID_INSTAFY_CLOUD.to_string()];
    managed_runtime_provider_ids.extend(
        state
            .provider_registry
            .provider_configs()
            .into_iter()
            .filter(|provider| {
                !crate::provider_identifiers::is_self_hosted_provider_kind(&provider.kind)
            })
            .map(|provider| crate::provider_identifiers::provider_id_key(&provider.id)),
    );
    managed_runtime_provider_ids.sort();
    managed_runtime_provider_ids.dedup();
    let sql = build_runtime_logs_sql(
        runtime_filter.is_some(),
        kind_filter.is_some(),
        since_filter.is_some(),
    );
    let mut params: Vec<&(dyn ToSql + Sync)> = Vec::new();
    params.push(&project_id);
    params.push(&conversation_filter_bypass);
    params.push(&viewer_user_id);
    params.push(&managed_runtime_provider_ids);

    if let Some(ref runtime_uuid) = runtime_filter {
        params.push(runtime_uuid);
    }

    if let Some(ref kind) = kind_filter {
        params.push(kind);
    }

    if let Some(ref since) = since_filter {
        params.push(since);
    }

    params.push(&limit_i64);

    let rows = transaction
        .query(sql.as_str(), &params)
        .await
        .map_err(|error| internal_error(format!("failed to load runtime logs: {error}")))?;

    transaction.commit().await.map_err(|error| {
        internal_error(format!("failed to finalize runtime logs check: {error}"))
    })?;

    let entries = rows
        .into_iter()
        .filter_map(|row| {
            let runtime_provider: Option<String> = row.get("runtime_provider");
            let runtime_capabilities: Option<JsonValue> = row.get("runtime_capabilities");
            if runtime_provider
                .as_deref()
                .zip(runtime_capabilities.as_ref())
                .is_some_and(|(provider, capabilities)| {
                    !super::access::self_hosted_runtime_is_accessible_to_user(
                        &state,
                        provider,
                        capabilities,
                        auth_context.user_id,
                        auth_context.is_service_role,
                    )
                })
            {
                return None;
            }
            let kind = row.get::<_, String>("kind");
            Some(RuntimeLogEntry {
                runtime_id: row.get::<_, Uuid>("runtime_id").to_string(),
                data: sanitize_runtime_event_data(&kind, row.get::<_, JsonValue>("data")),
                kind,
                created_at: row.get::<_, DateTime<Utc>>("created_at").to_rfc3339(),
            })
        })
        .collect();

    Ok(Json(entries))
}

/// Who set off an idle lease release.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum IdleRelease {
    /// The controller's own idle sweep.
    Sweep,
    /// A client's idle signal (`POST .../runtime/activity`).
    Requested,
}

/// Requeue the project's expired job leases and stop the runtimes that held
/// them. Each such stop interrupts the requeued turn, so its pre-stop flush
/// sets that turn's commits aside instead of publishing them. Only the
/// controller's own sweep may save under the space owner's permission; a
/// client's idle signal saves only under a workspace lease holder.
pub(super) async fn release_leases_for_project(
    state: &AppState,
    project_id: &Uuid,
    idle_ttl_seconds: i64,
    reason: &str,
    released_by: IdleRelease,
) -> AnyResult<usize> {
    let mut connection = state
        .pool
        .get()
        .await
        .context("failed to get connection for lease release")?;
    let transaction = connection
        .transaction()
        .await
        .context("failed to start lease release transaction")?;

    // Locks the jobs in id order, as a space delete and a conversation's
    // stop lock theirs, so it cannot deadlock with either.
    let rows = transaction
        .query(
            "with expired_jobs as (
                 select id, leased_by_runtime_id
                 from agent_jobs
                 where project_id = $1
                   and status = 'leased'
                   and (lease_expires_at is null or lease_expires_at < now())
                 order by id
                 for update
             ), released_jobs as (
                 update agent_jobs jobs
                 set status = 'queued',
                     leased_by_runtime_id = null,
                     lease_expires_at = null,
                     leased_at = null,
                     active_input_ready_runtime_id = null,
                     active_input_ready_expires_at = null,
                     active_input_ready_turn_id = null,
                     heartbeat_at = null,
                     updated_at = now()
                 from expired_jobs expired
                 where jobs.id = expired.id
                 returning jobs.id
             )
             select released.id, expired.leased_by_runtime_id, r.provider, r.active_lease_id
             from released_jobs released
             join expired_jobs expired on expired.id = released.id
             left join runtimes r on r.id = expired.leased_by_runtime_id and r.project_id = $1
               and not exists (select 1 from runtime_leases t where t.parent_lease_id = r.active_lease_id
                               and t.scope = 'tenant' and t.released_at is null)",
            &[project_id],
        )
        .await
        .context("failed to release idle leases")?;

    let mut job_input_state_updates = Vec::new();
    for row in &rows {
        let job_id: Uuid = row.get("id");
        let updates = crate::send_intents::reject_unacknowledged_inputs_for_job(
            &transaction,
            &job_id,
            "agent job lease ended before input acknowledgement",
        )
        .await
        .map_err(|(status, Json(error))| {
            anyhow::anyhow!(
                "failed to reject inputs for expired job lease ({}): {}",
                status,
                error.message
            )
        })?;
        job_input_state_updates.extend(updates);
    }

    // Capture the generation in the statement that found expired work.
    // A tenant may have leased a job on a different project's host. The
    // left join keeps that job in the requeue and omits its host from stops.
    let mut runtime_ids = HashSet::new();
    let mut targets = Vec::new();
    for row in &rows {
        let Some(id) = row.get::<_, Option<Uuid>>("leased_by_runtime_id") else {
            continue;
        };
        if runtime_ids.insert(id) {
            if let Some(provider) = row.get::<_, Option<String>>("provider") {
                targets.push((id, provider, row.get::<_, Option<Uuid>>("active_lease_id")));
            }
        }
    }

    transaction
        .commit()
        .await
        .context("failed to commit idle lease release")?;
    crate::send_intents::publish_job_input_state_updates(state, &job_input_state_updates);
    // Runtime cleanup and tunnel revocation both acquire their own pool
    // connections. Drop this one before the loop so pool size one remains a
    // supported production configuration.
    drop(connection);

    let released_job_ids: Vec<Uuid> = rows.iter().map(|row| row.get("id")).collect();
    for (runtime_id, provider, lease_id) in &targets {
        let safe_stop = stop_runtime_safely_with(
            state,
            runtime_id,
            StopOptions {
                source: "idle_lease_release",
                reason: Some(reason.to_string()),
                // Another still-live hosted job may have renewed or acquired
                // the runtime after the expired rows were requeued.
                skip_if_active_jobs: true,
                require_idle_timeout: false,
                allow_cleanup_pending_release: false,
                expected_identity: Some(RuntimeIdentityExpectation {
                    project_id: Some(*project_id),
                    provider: Some(provider.clone()),
                    display_name: None,
                    lease_id: *lease_id,
                }),
            },
            FlushPolicy {
                owner_grant: released_by == IdleRelease::Sweep,
                // This runtime's job lease just ran out mid-turn and the job
                // was requeued above: its turn is interrupted, whatever the
                // jobs table shows now.
                turn_interrupted: true,
            },
        )
        .await;

        match safe_stop {
            Ok(stopped) if stopped.outcome.status_changed => {
                if let Err((status, payload)) = revoke_tunnels_for_scope(
                    state,
                    project_id,
                    Some(runtime_id),
                    stopped.outcome.released_runtime_lease_id.as_ref(),
                    reason,
                )
                .await
                {
                    warn!(
                        project_id = %project_id,
                        runtime_id = %runtime_id,
                        %status,
                        error = payload.0.message,
                        "failed to auto-revoke tunnels during lease release"
                    );
                }
            }
            Ok(_) => {}
            Err((status, payload)) => {
                warn!(
                    project_id = %project_id,
                    runtime_id = %runtime_id,
                    %status,
                    error = payload.0.message,
                    "runtime cleanup remains fenced after idle job release"
                );
            }
        }
    }

    if !released_job_ids.is_empty() {
        let job_strings: Vec<String> = released_job_ids.iter().map(|id| id.to_string()).collect();
        let runtime_strings: Vec<String> = runtime_ids.iter().map(|id| id.to_string()).collect();
        publish_controller_event(
            &state.events,
            "runtime.dev_isolation",
            Some(*project_id),
            None,
            None,
            None,
            json!({
                "action": "lease_released_idle",
                "reason": reason,
                "idleTtlSeconds": idle_ttl_seconds,
                "releasedJobCount": released_job_ids.len(),
                "jobIds": job_strings,
                "runtimeIds": runtime_strings,
            }),
        );
        tracing::info!(
            project_id = %project_id,
            released_jobs = released_job_ids.len(),
            %reason,
            "released leased jobs due to idle workspace"
        );
    }

    Ok(released_job_ids.len())
}

pub(crate) fn determine_runtime_health(
    last_seen_at: Option<DateTime<Utc>>,
    idle_ttl_seconds: i32,
    status: &str,
    is_local: bool,
) -> String {
    let normalized_status = status.trim().to_ascii_lowercase();
    if matches!(
        normalized_status.as_str(),
        "offline" | "stopped" | "stopping" | "error"
    ) {
        debug!(
            status = normalized_status.as_str(),
            "runtime health forced offline due to terminal status"
        );
        return "offline".to_string();
    }
    let Some(last_seen) = last_seen_at else {
        debug!("runtime health offline: runtime has never reported a heartbeat");
        return "offline".to_string();
    };
    let now = Utc::now();
    let elapsed = now.signed_duration_since(last_seen).num_seconds();
    let recency_grace = if is_local {
        *LOCAL_RUNTIME_RECENCY_SECONDS
    } else {
        *REMOTE_RUNTIME_RECENCY_SECONDS
    };
    let ttl = idle_ttl_seconds.max(1) as i64;
    let online_threshold = std::cmp::min(ttl, recency_grace);
    let idle_threshold = std::cmp::max(ttl.saturating_mul(3), recency_grace);
    if elapsed <= online_threshold {
        "online".to_string()
    } else if elapsed <= idle_threshold {
        "idle".to_string()
    } else {
        debug!(
            elapsed_seconds = elapsed,
            online_threshold_seconds = online_threshold,
            idle_threshold_seconds = idle_threshold,
            is_local,
            "runtime health offline due to heartbeat TTL expiry"
        );
        "offline".to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Duration as ChronoDuration;

    #[test]
    fn the_runtime_image_is_the_one_a_launch_asked_for_at_the_top_level() {
        assert_eq!(
            extract_runtime_image_from_metadata(Some(&json!({
                "runtimeAgentImage": " ghcr.io/acme/runtime:top ",
                "env": { "RUNTIME_AGENT_IMAGE": "ghcr.io/acme/runtime:env" }
            }))),
            Some("ghcr.io/acme/runtime:top".to_string())
        );
        // No allocator starts an image named only in metadata.env.
        assert_eq!(
            extract_runtime_image_from_metadata(Some(&json!({
                "env": { "RUNTIME_AGENT_IMAGE": "ghcr.io/acme/runtime:env" }
            }))),
            None
        );
        assert_eq!(extract_runtime_image_from_metadata(None), None);
    }

    #[test]
    fn skill_packs_show_only_well_formed_bounded_entries() {
        let capabilities = json!({
            "skillPacks": { "version": 1, "packs": [
                { "name": "interactive-map", "version": "0.1.4", "title": "Interactive map\u{0007} sites",
                  "summary": format!("Maps and trips {}", "x".repeat(400)) },
                { "name": "Bad Name", "version": "1.0.0" },
                { "name": "no-version" },
                { "name": "odd-version", "version": "1.0; rm -rf /" },
                { "name": "interactive-map", "version": "9.9.9" },
                { "name": "plain", "version": "2.0.0", "title": "   " },
            ]}
        });
        let packs = skill_packs_from_capabilities(&capabilities).expect("packs");
        assert_eq!(packs.len(), 2);
        assert_eq!(packs[0].name, "interactive-map");
        assert_eq!(packs[0].version, "0.1.4", "the first entry of a name wins");
        assert_eq!(packs[0].title.as_deref(), Some("Interactive map sites"));
        assert_eq!(
            packs[0].summary.as_ref().map(|s| s.chars().count()),
            Some(MAX_SKILL_PACK_SUMMARY_CHARS)
        );
        assert_eq!(
            packs[1],
            RuntimeSkillPack {
                name: "plain".into(),
                version: "2.0.0".into(),
                title: None,
                summary: None
            }
        );
        let many: Vec<JsonValue> = (0..40)
            .map(|i| json!({ "name": format!("pack-{i}"), "version": "1.0.0" }))
            .collect();
        assert_eq!(
            skill_packs_from_capabilities(
                &json!({ "skillPacks": { "version": 1, "packs": many } })
            )
            .map(|p| p.len()),
            Some(MAX_RUNTIME_SKILL_PACKS)
        );
        for other in [
            json!({}),
            json!({ "skillPacks": { "version": 2, "packs": [{ "name": "a", "version": "1" }] } }),
            json!({ "skillPacks": { "version": 1, "packs": [] } }),
            json!({ "skillPacks": "interactive-map" }),
        ] {
            assert_eq!(skill_packs_from_capabilities(&other), None, "{other}");
        }
        let entry = serde_json::to_value(&packs[1]).unwrap();
        assert_eq!(entry, json!({ "name": "plain", "version": "2.0.0" }));
    }

    /// The status shape of `claudeCode` (docs/Local-Engine-Turns.md 2.10,
    /// 11.19): the version 2 capability registration attests, its logins
    /// included, from a well-formed stored capability, and nothing from a
    /// malformed one or one of version 1.
    #[test]
    fn claude_code_status_shows_only_the_known_fields() {
        let (work, home) = (
            "6f1c2a43-7b7e-4c51-9a0e-2d4b1f6a8c01",
            "0b8e5d27-91a4-4f6c-b3d2-5e7a9c1f4e02",
        );
        let status = |claude_code: JsonValue| {
            claude_code_status_from_capabilities(
                &json!({ "agent": true, "claudeCode": claude_code }),
            )
        };
        let ready = json!({
            "version": 2,
            "ready": true,
            "cli": "2.1.314",
            "verified": true,
            "partialMessages": true,
            "logins": {
                work: { "ready": true, "planSignIn": true, "signedIn": true },
                home: { "ready": false, "reason": "binary_unsafe", "signedIn": false },
            },
        });
        assert_eq!(status(ready.clone()), Some(ready));
        assert_eq!(
            status(
                json!({ "version": 2, "ready": false, "reason": "binary_missing", "logins": {} })
            ),
            Some(json!({ "version": 2, "ready": false, "reason": "binary_missing", "logins": {} }))
        );
        // A stored value is read as registration attests one: unknown fields
        // and ill-formed values never show.
        assert_eq!(
            status(json!({
                "version": 2,
                "ready": true,
                "reason": "bare_default",
                "cli": "/home/someone/.local/bin/claude",
                "verified": "true",
                "planSignIn": true,
                "resetsAt": "2026-11-22T18:00:00Z",
                "path": "/home/someone/.local/bin/claude",
                "logins": {
                    work: { "ready": true, "planSignIn": "yes", "folder": "/home/someone" },
                    "not-a-login": { "ready": true },
                },
            })),
            Some(json!({ "version": 2, "ready": true, "logins": { work: { "ready": true } } }))
        );
        for malformed in [
            json!({ "version": 1, "ready": true, "planSignIn": true }),
            json!({ "version": 2, "ready": "true" }),
            json!({ "ready": true }),
            json!(null),
        ] {
            assert_eq!(status(malformed.clone()), None, "{malformed}");
        }
        assert_eq!(claude_code_status_from_capabilities(&json!({})), None);
        assert_eq!(
            claude_code_status_from_capabilities(
                &json!({ "claude_code": { "version": 2, "ready": true } })
            ),
            None
        );
    }

    #[test]
    fn shared_browser_host_shows_only_for_a_live_covered_registered_host() {
        let lease_id = Uuid::new_v4();
        let registered = json!({
            "_instafySharedBrowserAgentConsent": { "version": 1 },
            "browserHost": super::super::managed::browser_host_capability(lease_id),
        });
        let derive = |covered: bool,
                      private: bool,
                      provider: &str,
                      lease: Option<Uuid>,
                      status: Option<&str>,
                      released_at: Option<DateTime<Utc>>| {
            shared_browser_host_status(
                covered,
                private,
                provider,
                &registered,
                lease,
                status,
                released_at,
            )
        };

        let shown = derive(
            true,
            false,
            "instafy-cloud",
            Some(lease_id),
            Some("active"),
            None,
        )
        .expect("live covered host");
        assert_eq!(
            serde_json::to_value(shown).expect("serialize"),
            json!({ "version": 1, "mode": "lazy" })
        );
        // A lease still coming up is live too.
        assert!(derive(
            true,
            false,
            "instafy-cloud",
            Some(lease_id),
            Some("launching"),
            None
        )
        .is_some());

        // Policy off, private self-hosted, another provider.
        assert!(derive(
            false,
            false,
            "instafy-cloud",
            Some(lease_id),
            Some("active"),
            None
        )
        .is_none());
        assert!(derive(
            true,
            true,
            "instafy-cloud",
            Some(lease_id),
            Some("active"),
            None
        )
        .is_none());
        assert!(derive(
            true,
            false,
            "self-hosted",
            Some(lease_id),
            Some("active"),
            None
        )
        .is_none());
        // A stop's quarantine, an ended lease, no lease, another generation.
        for ended in ["cleanup_pending", "released", "failed"] {
            assert!(
                derive(
                    true,
                    false,
                    "instafy-cloud",
                    Some(lease_id),
                    Some(ended),
                    None
                )
                .is_none(),
                "{ended}"
            );
        }
        assert!(derive(
            true,
            false,
            "instafy-cloud",
            Some(lease_id),
            Some("released"),
            Some(Utc::now())
        )
        .is_none());
        assert!(derive(
            true,
            false,
            "instafy-cloud",
            Some(lease_id),
            Some("active"),
            Some(Utc::now())
        )
        .is_none());
        assert!(derive(true, false, "instafy-cloud", None, None, None).is_none());
        assert!(derive(
            true,
            false,
            "instafy-cloud",
            Some(Uuid::new_v4()),
            Some("active"),
            None
        )
        .is_none());
    }

    #[test]
    fn runtime_logs_query_filters_unsafe_project_wide_events_before_pagination() {
        let sql = build_runtime_logs_sql(false, false, false);
        let heartbeat_filter = sql
            .find("e.kind <> 'shared_tenant_heartbeat'")
            .expect("heartbeat filter");
        let conversationless_completion_filter = sql
            .find("not (e.kind = 'agent.complete' and e.conversation_id is null)")
            .expect("conversationless agent completion filter");
        let order = sql.find("order by e.created_at desc").expect("ordering");
        let limit = sql.find("limit $5").expect("limit");

        assert!(heartbeat_filter < order);
        assert!(conversationless_completion_filter < order);
        assert!(order < limit);
        assert!(sql.contains(
            "$2::boolean\n             or (\n               e.kind <> 'shared_tenant_heartbeat'"
        ));
    }

    #[test]
    fn runtime_logs_query_keeps_optional_parameter_order_stable() {
        let sql = build_runtime_logs_sql(true, true, true);

        assert!(sql.contains("e.runtime_id = $5"));
        assert!(sql.contains("e.kind = $6"));
        assert!(sql.contains("e.created_at >= $7"));
        assert!(sql.ends_with("limit $8"));
    }

    #[test]
    fn runtime_logs_query_treats_deleted_conversation_ids_as_private_tombstones() {
        let sql = build_runtime_logs_sql(false, false, false);

        assert!(sql.contains(
            "$2::boolean\n             or e.conversation_id is null\n             or exists ("
        ));
        assert!(sql.contains("where c.id = e.conversation_id"));
        assert!(sql.contains("and c.project_id = e.project_id"));
    }

    #[test]
    fn runtime_activity_rejects_scoped_machine_tokens() {
        let project_id = Uuid::new_v4();
        let scoped = RequestContext {
            user_id: Some(Uuid::new_v4()),
            is_service_role: false,
            scoped_claims: Some(runtime_contracts::AccessTokenClaims {
                aud: project_id.to_string(),
                sub: Uuid::new_v4().to_string(),
                project_id: project_id.to_string(),
                origin_id: None,
                runtime_id: Some(Uuid::new_v4().to_string()),
                protocol: None,
                scopes: vec!["agent.heartbeat".to_string()],
                lease_id: None,
                runtime_generation: None,
                run_id: None,
                iat: 1,
                exp: i64::MAX,
                jti: Uuid::new_v4().to_string(),
                prefer_runtime: None,
                actor_label: None,
                browser_session_id: None,
            }),
        };
        assert!(ensure_runtime_activity_identity(&scoped).is_err());

        let interactive = RequestContext {
            user_id: Some(Uuid::new_v4()),
            is_service_role: false,
            scoped_claims: None,
        };
        assert!(ensure_runtime_activity_identity(&interactive).is_ok());

        let trusted_service = RequestContext {
            user_id: None,
            is_service_role: true,
            scoped_claims: None,
        };
        assert!(ensure_runtime_activity_identity(&trusted_service).is_ok());
    }

    #[tokio::test]
    async fn human_private_preference_clear_preserves_shared_preference() {
        let preferences = RuntimePreferenceRegistry::new();
        let project_id = Uuid::new_v4();
        let owner_user_id = Uuid::new_v4();
        let shared_runtime_id = Uuid::new_v4();
        let private_runtime_id = Uuid::new_v4();
        preferences
            .set(
                project_id,
                Some(shared_runtime_id),
                Some("shared".to_string()),
                None,
            )
            .await;
        preferences
            .set_private(
                project_id,
                owner_user_id,
                Some(private_runtime_id),
                Some("private".to_string()),
                None,
            )
            .await;

        let target = clear_runtime_preference_for_context(
            &preferences,
            &project_id,
            &RequestContext {
                user_id: Some(owner_user_id),
                is_service_role: false,
                scoped_claims: None,
            },
        )
        .await;

        assert_eq!(target, Some(owner_user_id));
        assert!(preferences
            .get_private(&project_id, &owner_user_id)
            .await
            .is_none());
        assert_eq!(
            preferences
                .get(&project_id)
                .await
                .and_then(|entry| entry.runtime_id),
            Some(shared_runtime_id)
        );
    }

    #[tokio::test]
    async fn human_without_private_preference_clears_shared_preference() {
        let preferences = RuntimePreferenceRegistry::new();
        let project_id = Uuid::new_v4();
        preferences
            .set(
                project_id,
                Some(Uuid::new_v4()),
                Some("shared".to_string()),
                None,
            )
            .await;

        let target = clear_runtime_preference_for_context(
            &preferences,
            &project_id,
            &RequestContext {
                user_id: Some(Uuid::new_v4()),
                is_service_role: false,
                scoped_claims: None,
            },
        )
        .await;

        assert_eq!(target, None);
        assert!(preferences.get(&project_id).await.is_none());
    }

    #[tokio::test]
    async fn service_role_clear_leaves_private_preference_untouched() {
        let preferences = RuntimePreferenceRegistry::new();
        let project_id = Uuid::new_v4();
        let owner_user_id = Uuid::new_v4();
        preferences
            .set(project_id, Some(Uuid::new_v4()), None, None)
            .await;
        preferences
            .set_private(project_id, owner_user_id, Some(Uuid::new_v4()), None, None)
            .await;

        let target = clear_runtime_preference_for_context(
            &preferences,
            &project_id,
            &RequestContext {
                user_id: Some(owner_user_id),
                is_service_role: true,
                scoped_claims: None,
            },
        )
        .await;

        assert_eq!(target, None);
        assert!(preferences.get(&project_id).await.is_none());
        assert!(preferences
            .get_private(&project_id, &owner_user_id)
            .await
            .is_some());
    }

    #[tokio::test]
    async fn picking_a_hosted_runtime_ends_the_persons_own_selection() {
        let preferences = RuntimePreferenceRegistry::new();
        let project_id = Uuid::new_v4();
        let person = Uuid::new_v4();
        let teammate = Uuid::new_v4();
        let teammates_computer = Uuid::new_v4();
        for (user_id, computer) in [(person, Uuid::new_v4()), (teammate, teammates_computer)] {
            preferences
                .set_private(
                    project_id,
                    user_id,
                    Some(computer),
                    Some("user".to_string()),
                    None,
                )
                .await;
        }

        let hosted_runtime_id = Uuid::new_v4();
        let entry = set_shared_runtime_preference_for_context(
            &preferences,
            project_id,
            &RequestContext {
                user_id: Some(person),
                is_service_role: false,
                scoped_claims: None,
            },
            hosted_runtime_id,
            Some("user".to_string()),
            Some("Hosted Runtime".to_string()),
        )
        .await;

        assert_eq!(entry.runtime_id, Some(hosted_runtime_id));
        assert_eq!(entry.source.as_deref(), Some("user"));
        assert_eq!(entry.display_name.as_deref(), Some("Hosted Runtime"));
        // The person's messages go where they just said, and nobody else's
        // selection changed.
        assert!(preferences
            .get_private(&project_id, &person)
            .await
            .is_none());
        let selected = |entry: Option<RuntimePreferenceEntry>| entry.and_then(|it| it.runtime_id);
        assert_eq!(
            selected(preferences.get(&project_id).await),
            Some(hosted_runtime_id)
        );
        assert_eq!(
            selected(preferences.get_private(&project_id, &teammate).await),
            Some(teammates_computer)
        );
    }

    #[tokio::test]
    async fn service_role_pick_leaves_private_preference_untouched() {
        let preferences = RuntimePreferenceRegistry::new();
        let project_id = Uuid::new_v4();
        let owner_user_id = Uuid::new_v4();
        preferences
            .set_private(project_id, owner_user_id, Some(Uuid::new_v4()), None, None)
            .await;

        set_shared_runtime_preference_for_context(
            &preferences,
            project_id,
            &RequestContext {
                user_id: Some(owner_user_id),
                is_service_role: true,
                scoped_claims: None,
            },
            Uuid::new_v4(),
            None,
            None,
        )
        .await;

        assert!(preferences
            .get_private(&project_id, &owner_user_id)
            .await
            .is_some());
    }

    #[test]
    fn the_last_stop_outlives_its_quarantine_until_the_runtime_comes_up() {
        let launched = Utc::now() - ChronoDuration::hours(1);
        let quarantined = launched + ChronoDuration::minutes(31);
        let finished = quarantined + ChronoDuration::seconds(47);
        let stop = |reason: &str, at| {
            Some(LastStop {
                reason: reason.to_string(),
                at,
            })
        };

        // While the idle stop's quarantine holds the lease, and after its
        // release, the entry names that stop.
        assert_eq!(
            last_stop_since_ready(
                "requested",
                Some((quarantined, "idle")),
                None,
                Some(launched)
            ),
            stop("idle", quarantined)
        );
        assert_eq!(
            last_stop_since_ready("stopped", None, Some((finished, "idle")), Some(launched)),
            stop("idle", finished)
        );
        // Also a person's stop, and a runtime whose registration retention
        // pruned.
        assert_eq!(
            last_stop_since_ready("stopped", None, Some((finished, "user_stop")), None),
            stop("user_stop", finished)
        );
        // A reason that is not a plain token reads as `other`, like
        // `stopReason`.
        assert_eq!(
            last_stop_since_ready("stopped", None, Some((finished, "Stopped by ops")), None),
            stop("other", finished)
        );

        // A stop the runtime came up after is not its last word. A launch
        // asked for since the stop that has not come up yet still names it:
        // the Studio compares it with `launchRequestedAt`.
        let registered = finished + ChronoDuration::minutes(5);
        assert_eq!(
            last_stop_since_ready(
                "requested",
                None,
                Some((finished, "idle")),
                Some(registered)
            ),
            None
        );
        assert_eq!(
            last_stop_since_ready("requested", None, Some((finished, "idle")), Some(launched)),
            stop("idle", finished)
        );
        // A runtime that reads up has come up, whatever the records say.
        for status in ["ready", "running", "draining"] {
            assert_eq!(
                last_stop_since_ready(status, None, Some((finished, "idle")), None),
                None,
                "{status}"
            );
        }
        // A runtime that never stopped has none.
        assert_eq!(
            last_stop_since_ready("requested", None, None, Some(launched)),
            None
        );
    }

    #[test]
    fn health_respects_terminal_status() {
        let now = Utc::now();
        let health = determine_runtime_health(Some(now), 120, "offline", false);
        assert_eq!(health, "offline");
        let health = determine_runtime_health(Some(now), 120, "error", false);
        assert_eq!(health, "offline");
        let health = determine_runtime_health(Some(now), 120, "stopped", false);
        assert_eq!(health, "offline");
    }

    #[test]
    fn health_marks_online_when_recent() {
        let now = Utc::now();
        let last_seen = now - ChronoDuration::seconds(5);
        let health = determine_runtime_health(Some(last_seen), 120, "ready", false);
        assert_eq!(health, "online");
    }

    #[test]
    fn health_marks_idle_when_not_recent() {
        let last_seen = Utc::now() - ChronoDuration::seconds(200);
        let health = determine_runtime_health(Some(last_seen), 60, "ready", false);
        assert_eq!(health, "idle");
    }

    #[test]
    fn health_marks_offline_when_runtime_has_never_heartbeat() {
        let health = determine_runtime_health(None, 60, "ready", false);
        assert_eq!(health, "offline");
    }

    #[test]
    fn health_falls_offline_after_ttl_expiry() {
        let last_seen = Utc::now() - ChronoDuration::seconds(400);
        let health = determine_runtime_health(Some(last_seen), 20, "ready", false);
        assert_eq!(health, "offline");
    }
}

pub(crate) fn runtime_supports_conversation_state(capabilities: &JsonValue) -> bool {
    fn pointer_is_true(value: &JsonValue, pointer: &str) -> bool {
        matches!(value.pointer(pointer), Some(JsonValue::Bool(true)))
    }

    pointer_is_true(capabilities, "/conversations/stateful")
        || pointer_is_true(capabilities, "/llm/statefulConversation")
        || pointer_is_true(capabilities, "/statefulConversation")
        || pointer_is_true(capabilities, "/conversationStateful")
        || capabilities
            .get("supportsStatefulConversations")
            .and_then(JsonValue::as_bool)
            .unwrap_or(false)
}

pub(crate) fn runtime_supports_agent_and_origin(capabilities: &JsonValue) -> bool {
    fn pointer_is_true(value: &JsonValue, pointer: &str) -> bool {
        matches!(value.pointer(pointer), Some(JsonValue::Bool(true)))
    }
    let agent = pointer_is_true(capabilities, "/agent")
        || pointer_is_true(capabilities, "/runs")
        || pointer_is_true(capabilities, "/llm/agent");
    let origin = pointer_is_true(capabilities, "/origin")
        || pointer_is_true(capabilities, "/fs")
        || pointer_is_true(capabilities, "/workspace");
    agent && origin
}
