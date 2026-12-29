//! Home activity feed: one append-only ledger of what happened across every
//! team a user belongs to.
//!
//! Rows are written by the controller inside the transaction that mutates
//! the source (a message, a run) — one row per event, never one per
//! recipient. Who may see a row is decided at read time with the same
//! project and conversation grant checks the inbox and the events stream
//! use, so a revoked membership hides history instantly.
//!
//! Writers never fail their caller: a missing table (migration lag) or an
//! insert error is logged and swallowed behind a savepoint.

use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map as JsonMap, Value as JsonValue};
use tokio_postgres::types::Json as PgJson;
use tokio_postgres::types::ToSql;
use tokio_postgres::GenericClient;
use uuid::Uuid;

use crate::auth::{authenticate_request, require_user_session};
use crate::conversations::{build_conversation_last_message_preview, ConversationRecord};
use crate::{bad_request, internal_error, ApiError, AppState};

mod recent_chats;

pub(crate) const KIND_CONVERSATION_REPLY: &str = "conversation.reply";
pub(crate) const KIND_CONVERSATION_CREATED: &str = "conversation.created";
pub(crate) const KIND_RUN_STARTED: &str = "run.started";
pub(crate) const KIND_RUN_FINISHED: &str = "run.finished";
pub(crate) const KIND_RUN_FAILED: &str = "run.failed";
pub(crate) const KIND_RUN_STOPPED: &str = "run.stopped";
/// A run's end that Home does not list ([`record_run_ended_quietly`]).
pub(crate) const KIND_RUN_QUIET: &str = "run.quiet";

const VISIBILITY_PROJECT: &str = "project";
const VISIBILITY_CONVERSATION: &str = "conversation";

const ACTOR_USER: &str = "user";
const ACTOR_AGENT: &str = "agent";
const ACTOR_SYSTEM: &str = "system";

/// Previews are bounded so a row never carries a whole message.
const PREVIEW_MAX_CHARS: usize = 240;
/// `since=` catch-up reads a little behind the cursor: identity ids are
/// assigned at insert time, so a lower id can commit after a higher one was
/// already served. Clients dedupe by id.
const SINCE_OVERLAP: i64 = 200;
const DEFAULT_LIMIT: i64 = 50;
const MAX_LIMIT: i64 = 200;

pub(crate) fn router() -> Router<AppState> {
    Router::new()
        .route("/me/activity", get(list_my_activity))
        .route("/me/recent-chats", get(recent_chats::list))
        .route("/me/activity/seen", post(mark_my_activity_seen))
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub(crate) struct ActivityActor {
    kind: &'static str,
    user_id: Option<Uuid>,
    /// `{handle, displayName, avatarSeed}` — nothing else is ever stored.
    agent: Option<JsonValue>,
}

impl ActivityActor {
    fn system() -> Self {
        Self {
            kind: ACTOR_SYSTEM,
            user_id: None,
            agent: None,
        }
    }

    fn user(user_id: Uuid) -> Self {
        Self {
            kind: ACTOR_USER,
            user_id: Some(user_id),
            agent: None,
        }
    }

    fn agent(agent: JsonValue) -> Self {
        Self {
            kind: ACTOR_AGENT,
            user_id: None,
            agent: Some(agent),
        }
    }
}

#[derive(Debug, Clone)]
pub(crate) struct ActivityRow {
    pub(crate) kind: &'static str,
    pub(crate) org_id: Option<Uuid>,
    pub(crate) project_id: Option<Uuid>,
    pub(crate) conversation_id: Option<Uuid>,
    pub(crate) run_id: Option<Uuid>,
    pub(crate) prompt_id: Option<Uuid>,
    pub(crate) visibility: &'static str,
    pub(crate) actor: ActivityActor,
    pub(crate) owner_user_id: Option<Uuid>,
    pub(crate) target_user_id: Option<Uuid>,
    pub(crate) title: Option<String>,
    pub(crate) preview: Option<String>,
    pub(crate) data: JsonValue,
}

/// The agent identity a dispatch stamps on messages and job payloads
/// (`metadata.agent`), reduced to the three fields a feed row may carry.
pub(crate) fn agent_actor_from_metadata(metadata: &JsonValue) -> Option<JsonValue> {
    let agent = metadata.get("agent")?.as_object()?;
    let handle = agent
        .get("handle")
        .and_then(JsonValue::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())?;
    let mut allowed = JsonMap::new();
    allowed.insert("handle".to_string(), JsonValue::String(handle.to_string()));
    if let Some(display_name) = agent
        .get("displayName")
        .and_then(JsonValue::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        allowed.insert(
            "displayName".to_string(),
            JsonValue::String(display_name.to_string()),
        );
    }
    if let Some(avatar_seed) = agent
        .get("avatarSeed")
        .and_then(JsonValue::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        allowed.insert(
            "avatarSeed".to_string(),
            JsonValue::String(avatar_seed.to_string()),
        );
    }
    Some(JsonValue::Object(allowed))
}

fn json_uuid(value: Option<&JsonValue>) -> Option<Uuid> {
    value
        .and_then(JsonValue::as_str)
        .map(str::trim)
        .and_then(|raw| Uuid::parse_str(raw).ok())
}

fn bounded_preview(value: &str) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return None;
    }
    let preview = build_conversation_last_message_preview(trimmed);
    Some(preview.chars().take(PREVIEW_MAX_CHARS).collect())
}

fn message_type(metadata: &JsonValue) -> String {
    metadata
        .get("messageType")
        .or_else(|| metadata.get("message_type"))
        .and_then(JsonValue::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase()
}

/// Does the Studio keep this message out of the conversation transcript on
/// its own metadata (`shouldDisplayChatMessage`)? A hidden presentation hint,
/// at the top level or under details and only as JSON `true`, or a plan
/// helper's own message, which folds into the plan card; a helper's question
/// to a person stays a row. The reply notification trigger applies the same
/// rule (`20261028120002_hidden_reply_notifications.sql`).
pub(crate) fn is_kept_out_of_transcript(metadata: &JsonValue) -> bool {
    if ["/presentation/hidden", "/details/presentation/hidden"]
        .iter()
        .any(|path| metadata.pointer(path).and_then(JsonValue::as_bool) == Some(true))
    {
        return true;
    }
    let plan_role = ["multiAgentPlan", "multi_agent_plan"]
        .iter()
        .find_map(|key| metadata.get(*key).filter(|plan| plan.is_object()))
        .and_then(|plan| plan.get("role"))
        .and_then(JsonValue::as_str)
        .map(|role| role.trim().to_ascii_lowercase());
    // The Studio's isUUID: the hyphenated form, an RFC version and variant.
    let worker_question = message_type(metadata) == "action_request"
        && metadata
            .pointer("/details/userInputRequestId")
            .and_then(JsonValue::as_str)
            .map(str::trim)
            .filter(|raw| raw.len() == 36)
            .and_then(|raw| Uuid::parse_str(raw).ok())
            .is_some_and(|id| {
                (1..=5).contains(&id.get_version_num())
                    && id.get_variant() == uuid::Variant::RFC4122
            });
    plan_role.as_deref() == Some("worker") && !worker_question
}

/// Is this assistant message the agent conversationally speaking? Mirrors
/// the SQL predicate the run ledger uses (`run_has_visible_assistant_message`)
/// so the feed and the transcript agree on what a reply is: tool/status
/// telemetry and controller notices (runtime alerts, cancellations) are not.
/// The one difference is a plan helper's own message: it still counts as its
/// run replying, but it folds into the plan card, so it is no feed reply.
pub(crate) fn is_visible_reply(
    role: &str,
    created_by: Option<Uuid>,
    content: &str,
    metadata: &JsonValue,
) -> bool {
    if !role.eq_ignore_ascii_case("assistant") || created_by.is_some() || content.trim().is_empty()
    {
        return false;
    }
    if is_kept_out_of_transcript(metadata) {
        return false;
    }
    let message_type = message_type(metadata);
    let timeline_type = matches!(
        message_type.as_str(),
        "command_execution"
            | "mcp_tool_call"
            | "web_search"
            | "file_change"
            | "status"
            | "runtime_alert"
            | "run_cancellation"
            | "runtime_switch"
            | "agent_job_thread"
            | "token_usage"
            | "reasoning"
            | "learn_router"
            | "todo_list"
            | "browser_decision"
            | "error"
    );
    let status_agent_message = message_type == "status"
        && metadata
            .pointer("/details/kind")
            .and_then(JsonValue::as_str)
            .map(|value| value.trim().eq_ignore_ascii_case("agent_message"))
            .unwrap_or(false);
    if timeline_type && !status_agent_message {
        return false;
    }
    let kind = metadata
        .get("kind")
        .and_then(JsonValue::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    !matches!(
        kind.as_str(),
        "runtime_alert" | "run_cancellation" | "runtime_switch" | "agent_job_thread"
    )
}

/// Phase 1 only writes rows for root conversations: a child thread does not
/// inherit its parent's visibility server-side yet, so a public child under a
/// private root must not surface cross-team.
async fn conversation_is_root(client: &impl GenericClient, conversation_id: &Uuid) -> bool {
    match client
        .query_opt(
            "select parent_conversation_id is null and not public.is_internal_conversation(id) as is_root from conversations where id = $1",
            &[conversation_id],
        )
        .await
    {
        Ok(Some(row)) => row.get::<_, bool>("is_root"),
        Ok(None) => false,
        Err(error) => {
            tracing::warn!(%conversation_id, %error, "activity: failed to check conversation root");
            false
        }
    }
}

/// Insert one row. Never fails the caller: errors (including a missing table
/// while the migration lags) roll back to a savepoint and return `None`.
pub(crate) async fn append(client: &impl GenericClient, row: &ActivityRow) -> Option<i64> {
    let savepoint_created = client
        .execute("savepoint activity_append", &[])
        .await
        .is_ok();
    if let Some(conversation_id) = row.conversation_id {
        let internal = client
            .query_one(
                "select public.is_internal_conversation($1)",
                &[&conversation_id],
            )
            .await;
        match internal {
            Ok(record) if record.get::<_, bool>(0) => {
                if savepoint_created {
                    let _ = client
                        .execute("release savepoint activity_append", &[])
                        .await;
                }
                return None;
            }
            Ok(_) => {}
            Err(error) => {
                if savepoint_created {
                    let _ = client
                        .execute("rollback to savepoint activity_append", &[])
                        .await;
                    let _ = client
                        .execute("release savepoint activity_append", &[])
                        .await;
                }
                tracing::warn!(%error, "activity: failed to check internal conversation");
                return None;
            }
        }
    }
    let actor_agent = row.actor.agent.as_ref().map(PgJson);
    let data = PgJson(&row.data);
    let result = client
        .query_one(
            "insert into activity_events (
                 kind, org_id, project_id, conversation_id, run_id, prompt_id,
                 visibility, actor_kind, actor_user_id, actor_agent,
                 owner_user_id, target_user_id, title, preview, data
             ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $13, $14, $15::jsonb)
             returning id",
            &[
                &row.kind,
                &row.org_id,
                &row.project_id,
                &row.conversation_id,
                &row.run_id,
                &row.prompt_id,
                &row.visibility,
                &row.actor.kind,
                &row.actor.user_id,
                &actor_agent,
                &row.owner_user_id,
                &row.target_user_id,
                &row.title,
                &row.preview,
                &data,
            ],
        )
        .await;
    match result {
        Ok(inserted) => {
            if savepoint_created {
                let _ = client
                    .execute("release savepoint activity_append", &[])
                    .await;
            }
            Some(inserted.get::<_, i64>("id"))
        }
        Err(error) => {
            tracing::warn!(kind = row.kind, %error, "activity: append failed; row dropped");
            if savepoint_created {
                let _ = client
                    .execute("rollback to savepoint activity_append", &[])
                    .await;
                let _ = client
                    .execute("release savepoint activity_append", &[])
                    .await;
            }
            None
        }
    }
}

/// An agent message just landed in a conversation.
pub(crate) async fn record_reply_if_visible(
    client: &impl GenericClient,
    project_id: &Uuid,
    conversation_id: &Uuid,
    run_id: Option<Uuid>,
    prompt_id: Option<Uuid>,
    content: &str,
    metadata: &JsonValue,
) -> Option<i64> {
    if !is_visible_reply("assistant", None, content, metadata) {
        return None;
    }
    if !conversation_is_root(client, conversation_id).await {
        return None;
    }
    let actor = agent_actor_from_metadata(metadata)
        .map(ActivityActor::agent)
        .unwrap_or_else(ActivityActor::system);
    append(
        client,
        &ActivityRow {
            kind: KIND_CONVERSATION_REPLY,
            org_id: None,
            project_id: Some(*project_id),
            conversation_id: Some(*conversation_id),
            run_id,
            prompt_id,
            visibility: VISIBILITY_CONVERSATION,
            actor,
            owner_user_id: None,
            target_user_id: None,
            title: None,
            preview: bounded_preview(content),
            data: json!({}),
        },
    )
    .await
}

/// A root conversation was created (blank, or by a first send).
pub(crate) async fn record_conversation_created(
    client: &impl GenericClient,
    conversation: &ConversationRecord,
) -> Option<i64> {
    if conversation.parent_conversation_id.is_some() {
        return None;
    }
    let title = conversation
        .metadata
        .as_ref()
        .and_then(|metadata| metadata.get("title"))
        .and_then(JsonValue::as_str);
    record_conversation_created_raw(
        client,
        &conversation.project_id,
        &conversation.id,
        conversation.created_by,
        title,
        conversation.thread_kind.as_deref(),
    )
    .await
}

/// Same, for writers that insert the conversation row themselves.
pub(crate) async fn record_conversation_created_raw(
    client: &impl GenericClient,
    project_id: &Uuid,
    conversation_id: &Uuid,
    created_by: Option<Uuid>,
    title: Option<&str>,
    thread_kind: Option<&str>,
) -> Option<i64> {
    let title = title
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| value.chars().take(PREVIEW_MAX_CHARS).collect::<String>());
    let actor = created_by
        .map(ActivityActor::user)
        .unwrap_or_else(ActivityActor::system);
    append(
        client,
        &ActivityRow {
            kind: KIND_CONVERSATION_CREATED,
            org_id: None,
            project_id: Some(*project_id),
            conversation_id: Some(*conversation_id),
            run_id: None,
            prompt_id: None,
            visibility: VISIBILITY_CONVERSATION,
            actor,
            owner_user_id: None,
            target_user_id: None,
            title,
            preview: None,
            data: json!({ "threadKind": thread_kind }),
        },
    )
    .await
}

/// A scheduled run could not even start. It is a failed run in the owner's
/// feed, addressed to them, so it reaches Home like any other failure. Like
/// a failed run's row (`record_run_completed`), it keeps no preview: why the
/// run couldn't start is told in the scheduled conversation's own notice.
pub(crate) async fn record_launch_failure(
    client: &impl GenericClient,
    project_id: &Uuid,
    conversation_id: &Uuid,
    owner_user_id: Uuid,
    automation_id: &Uuid,
    failure_code: Option<&str>,
) -> Option<i64> {
    // Same discriminator the conversation notice carries, so Home can branch on
    // the cause later without re-deriving it from the prose. Omitted, never
    // null, when the cause could not be established.
    let mut data =
        json!({ "outcome": "failed", "launch": true, "automationId": automation_id.to_string() });
    if let (Some(code), Some(object)) = (failure_code, data.as_object_mut()) {
        object.insert("failureCode".into(), JsonValue::String(code.to_string()));
    }
    append(
        client,
        &ActivityRow {
            kind: KIND_RUN_FAILED,
            org_id: None,
            project_id: Some(*project_id),
            conversation_id: Some(*conversation_id),
            run_id: None,
            prompt_id: None,
            visibility: VISIBILITY_CONVERSATION,
            actor: ActivityActor::system(),
            owner_user_id: None,
            target_user_id: Some(owner_user_id),
            title: None,
            preview: None,
            data,
        },
    )
    .await
}

fn run_actor(job_payload: &JsonValue) -> ActivityActor {
    job_payload
        .get("metadata")
        .and_then(agent_actor_from_metadata)
        .map(ActivityActor::agent)
        .unwrap_or_else(ActivityActor::system)
}

fn run_trigger_user(job_payload: &JsonValue) -> Option<Uuid> {
    json_uuid(job_payload.get("user_id"))
}

async fn run_scope(
    client: &impl GenericClient,
    conversation_id: Option<Uuid>,
) -> Option<(Option<Uuid>, &'static str)> {
    match conversation_id {
        Some(conversation) => {
            if conversation_is_root(client, &conversation).await {
                Some((Some(conversation), VISIBILITY_CONVERSATION))
            } else {
                None
            }
        }
        None => Some((None, VISIBILITY_PROJECT)),
    }
}

/// A job was leased: its run is now in progress.
pub(crate) async fn record_run_started(
    client: &impl GenericClient,
    project_id: &Uuid,
    run_id: &Uuid,
    conversation_id: Option<Uuid>,
    prompt_id: Option<Uuid>,
    job_payload: &JsonValue,
) -> Option<i64> {
    let (conversation_id, visibility) = run_scope(client, conversation_id).await?;
    append(
        client,
        &ActivityRow {
            kind: KIND_RUN_STARTED,
            org_id: None,
            project_id: Some(*project_id),
            conversation_id,
            run_id: Some(*run_id),
            prompt_id,
            visibility,
            actor: run_actor(job_payload),
            owner_user_id: None,
            target_user_id: run_trigger_user(job_payload),
            title: None,
            preview: None,
            data: json!({ "promptId": prompt_id }),
        },
    )
    .await
}

/// A run reached a terminal state. A finished run's row previews its summary.
/// A failed run's row keeps no preview: its error is a diagnostic (a status
/// line, a service's inside address) that the conversation shows only behind
/// its failure row's Details, while this feed is read by everyone who can
/// open the conversation (Home, the Team panel and any other client).
pub(crate) async fn record_run_completed(
    client: &impl GenericClient,
    project_id: &Uuid,
    run_id: &Uuid,
    conversation_id: Option<Uuid>,
    prompt_id: Option<Uuid>,
    job_payload: &JsonValue,
    succeeded: bool,
    summary: Option<&str>,
) -> Option<i64> {
    let (conversation_id, visibility) = run_scope(client, conversation_id).await?;
    let preview = if succeeded {
        summary.and_then(bounded_preview)
    } else {
        None
    };
    append(
        client,
        &ActivityRow {
            kind: if succeeded {
                KIND_RUN_FINISHED
            } else {
                KIND_RUN_FAILED
            },
            org_id: None,
            project_id: Some(*project_id),
            conversation_id,
            run_id: Some(*run_id),
            prompt_id,
            visibility,
            actor: run_actor(job_payload),
            owner_user_id: None,
            target_user_id: run_trigger_user(job_payload),
            title: None,
            preview,
            data: json!({
                "promptId": prompt_id,
                "outcome": if succeeded { "success" } else { "failed" },
            }),
        },
    )
    .await
}

/// A run was stopped before it ended (a person's Stop, or the work it was
/// part of was cancelled). Its started row stops showing once the run is
/// over, so this row is its end on Home, which reads it as "Stopped".
pub(crate) async fn record_run_stopped(
    client: &impl GenericClient,
    project_id: &Uuid,
    run_id: &Uuid,
    conversation_id: Option<Uuid>,
    job_payload: &JsonValue,
) -> Option<i64> {
    let (conversation_id, visibility) = run_scope(client, conversation_id).await?;
    append(
        client,
        &ActivityRow {
            kind: KIND_RUN_STOPPED,
            org_id: None,
            project_id: Some(*project_id),
            conversation_id,
            run_id: Some(*run_id),
            prompt_id: None,
            visibility,
            actor: run_actor(job_payload),
            owner_user_id: None,
            target_user_id: run_trigger_user(job_payload),
            title: None,
            preview: None,
            data: json!({ "outcome": "stopped" }),
        },
    )
    .await
}

/// A run ended with nothing to tell: its agent declined. Home has no row for
/// that. But a page keeps a started row it once read until another row ends
/// the run, so this one does, and is listed nowhere itself. A run Home never
/// showed at work (`crate::agent::before_speaking`) has nothing to end.
pub(crate) async fn record_run_ended_quietly(
    client: &impl GenericClient,
    project_id: &Uuid,
    run_id: &Uuid,
    conversation_id: Option<Uuid>,
    job_payload: &JsonValue,
) -> Option<i64> {
    let conversation_id = conversation_id?;
    let shown = client
        .query_one(
            "select exists (
                 select 1 from activity_events
                 where conversation_id = $1 and run_id = $2 and kind = $3
             )",
            &[&conversation_id, run_id, &KIND_RUN_STARTED],
        )
        .await;
    match shown {
        Ok(row) if row.get::<_, bool>(0) => {}
        Ok(_) => return None,
        Err(error) => {
            tracing::warn!(%run_id, %error, "activity: failed to look up a quiet run's start");
            return None;
        }
    }
    append(
        client,
        &ActivityRow {
            kind: KIND_RUN_QUIET,
            org_id: None,
            project_id: Some(*project_id),
            conversation_id: Some(conversation_id),
            run_id: Some(*run_id),
            prompt_id: None,
            visibility: VISIBILITY_CONVERSATION,
            actor: run_actor(job_payload),
            owner_user_id: None,
            target_user_id: run_trigger_user(job_payload),
            title: None,
            preview: None,
            data: json!({ "outcome": "quiet" }),
        },
    )
    .await
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

#[derive(Debug, Default, Deserialize)]
pub(crate) struct ActivityListQuery {
    /// History page: rows with id < before, newest first.
    before: Option<String>,
    /// Catch-up: rows with id > since (minus an overlap window). Newest first,
    /// like every page, so a caller that is far behind still sees the newest
    /// rows and walks the rest back through `nextBefore`.
    since: Option<String>,
    limit: Option<i64>,
    /// `all` (default), `needs`, or `activity`.
    lane: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ActivityRef {
    id: Uuid,
    name: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ActivityConversationRef {
    id: Uuid,
    title: Option<String>,
    visibility: Option<String>,
    /// "automation" for a scheduled conversation; null for an ordinary one.
    thread_kind: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ActivityRunRef {
    id: Uuid,
    status: Option<String>,
    prompt_id: Option<Uuid>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ActivityActorView {
    kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    user_id: Option<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    display_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    handle: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    avatar_seed: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ActivityItem {
    /// The cursor, serialized as a string so JavaScript never rounds it.
    id: String,
    kind: String,
    at: String,
    project: Option<ActivityRef>,
    org: Option<ActivityRef>,
    conversation: Option<ActivityConversationRef>,
    run: Option<ActivityRunRef>,
    actor: ActivityActorView,
    title: Option<String>,
    preview: Option<String>,
    needs_you: bool,
    /// Work still in flight (a started run whose run is queued or running).
    live: bool,
    seen: bool,
    data: JsonValue,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ActivityListResponse {
    ok: bool,
    items: Vec<ActivityItem>,
    next_before: Option<String>,
    has_more: bool,
    last_seen_event_id: String,
    server_time: String,
}

fn parse_cursor(
    raw: Option<&String>,
    name: &str,
) -> Result<Option<i64>, (StatusCode, Json<ApiError>)> {
    match raw
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
    {
        None => Ok(None),
        Some(value) => value
            .parse::<i64>()
            .map(Some)
            .map_err(|_| bad_request(format!("{name} must be an integer cursor"))),
    }
}

/// The viewer's current grants, computed once so the scan is bounded to the
/// projects and teams they belong to (the same rule the inbox applies). The
/// Credits panel names a turn's chat by the same rule
/// (crate::credits::load_turn_chat_names).
pub(crate) const ACCESS_CTE: &str = "with accessible as (
        select p.id, p.org_id, p.name
        from projects p
        where p.status <> 'deleted'
          and (
            p.owner_user_id = $1
            or exists (
              select 1 from project_memberships pm
              where pm.project_id = p.id and pm.user_id = $1
                and lower(pm.role) in ('viewer', 'builder')
            )
            or exists (
              select 1 from org_memberships om
              where p.org_id is not null and om.org_id = p.org_id and om.user_id = $1
                and lower(om.role) in ('viewer', 'builder', 'admin', 'owner')
            )
          )
    ),
    member_orgs as (
        select om.org_id from org_memberships om where om.user_id = $1
    )";

/// One predicate, in one place: project grant, private-conversation access,
/// owner-only rows, and superseded run.started rows.
const VISIBLE_WHERE: &str = "(
        (e.project_id is not null and e.project_id in (select id from accessible))
        or (e.project_id is null and e.org_id in (select org_id from member_orgs))
      )
      and (
        e.conversation_id is null
        or (
          c.id is not null
          and (c.visibility <> 'private' or c.created_by = $1 or cp.user_id is not null)
        )
      )
      and not public.is_internal_conversation(e.conversation_id)
      and (e.visibility <> 'owner' or e.owner_user_id = $1 or e.target_user_id = $1)
      and not (
        e.kind = 'run.started'
        and (r.id is null or r.status not in ('queued', 'in_progress'))
      )";

// Both booleans are coalesced: a null created_by or a missing run must read
// as "no", never as a null the row mapper cannot decode.
const NEEDS_YOU_EXPR: &str = "coalesce(case
        when e.kind = 'conversation.reply' then
          (c.created_by = $1 or cp.user_id is not null)
          and e.created_at > coalesce(cp.last_seen_at, '-infinity'::timestamptz)
        when e.kind in ('run.failed', 'automation.failed', 'credit.exhausted') then
          (e.target_user_id = $1 or e.owner_user_id = $1) and a.event_id is null
        else false
      end, false)";

const LIVE_EXPR: &str =
    "coalesce(e.kind = 'run.started' and r.status in ('queued', 'in_progress'), false)";

async fn list_my_activity(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<ActivityListQuery>,
) -> Result<Json<ActivityListResponse>, (StatusCode, Json<ApiError>)> {
    let context = authenticate_request(&state.config, &headers).await?;
    let user_id = require_user_session(&context)?;

    let before = parse_cursor(params.before.as_ref(), "before")?;
    let since = parse_cursor(params.since.as_ref(), "since")?;
    if before.is_some() && since.is_some() {
        return Err(bad_request("pass either before or since, not both"));
    }
    let limit = params.limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT);
    let lane = params
        .lane
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("all")
        .to_ascii_lowercase();
    if !matches!(lane.as_str(), "all" | "needs" | "activity") {
        return Err(bad_request("lane must be all, needs or activity"));
    }

    let connection = state
        .pool
        .get()
        .await
        .map_err(|error| internal_error(format!("failed to get connection: {error}")))?;

    let last_seen_event_id: i64 = connection
        .query_opt(
            "select last_seen_event_id from activity_seen where user_id = $1",
            &[&user_id],
        )
        .await
        .map_err(|error| internal_error(format!("failed to load activity cut: {error}")))?
        .map(|row| row.get::<_, i64>("last_seen_event_id"))
        .unwrap_or(0);

    let fetch_limit = limit + 1;
    let mut query_params: Vec<&(dyn ToSql + Sync)> = vec![&user_id, &fetch_limit];
    let mut cursor_clause = String::new();
    let since_floor = since.map(|value| (value - SINCE_OVERLAP).max(0));
    if let Some(before_id) = before.as_ref() {
        query_params.push(before_id);
        cursor_clause = format!("and e.id < ${}", query_params.len());
    } else if let Some(floor) = since_floor.as_ref() {
        query_params.push(floor);
        cursor_clause = format!("and e.id > ${}", query_params.len());
    }
    let lane_clause = match lane.as_str() {
        "needs" => format!("and ({NEEDS_YOU_EXPR})"),
        _ => String::new(),
    };

    let sql = format!(
        "{ACCESS_CTE}
         select e.id, e.kind, e.created_at, e.project_id, e.conversation_id, e.run_id,
                e.prompt_id, e.actor_kind, e.actor_user_id, e.actor_agent,
                e.title as row_title, e.preview, e.data,
                ap.name as project_name,
                o.id as org_id, o.name as org_name,
                c.visibility as conversation_visibility,
                c.thread_kind as conversation_thread_kind,
                nullif(btrim(c.metadata ->> 'title'), '') as conversation_title,
                r.status as run_status,
                coalesce(
                  nullif(btrim(pr.full_name), ''),
                  nullif(btrim(u.raw_user_meta_data ->> 'full_name'), ''),
                  nullif(btrim(u.raw_user_meta_data ->> 'name'), '')
                ) as actor_display_name,
                ({NEEDS_YOU_EXPR}) as needs_you,
                {LIVE_EXPR} as live
         from activity_events e
         left join accessible ap on ap.id = e.project_id
         left join organizations o on o.id = coalesce(e.org_id, ap.org_id)
             and not exists (select 1 from home_spaces h where h.org_id = o.id)
         left join conversations c on c.id = e.conversation_id
         left join conversation_participants cp
           on cp.conversation_id = e.conversation_id and cp.user_id = $1
         left join runs r on r.id = e.run_id
         left join activity_acks a on a.event_id = e.id and a.user_id = $1
         left join profiles pr on pr.user_id = e.actor_user_id
         left join auth.users u on u.id = e.actor_user_id
         where {VISIBLE_WHERE}
           {cursor_clause}
           {lane_clause}
         order by e.id desc
         limit $2"
    );

    let rows = connection
        .query(sql.as_str(), &query_params)
        .await
        .map_err(|error| internal_error(format!("failed to load activity: {error}")))?;

    let has_more = rows.len() as i64 > limit;
    let mut items: Vec<ActivityItem> = Vec::with_capacity(rows.len().min(limit as usize));
    for row in rows.iter().take(limit as usize) {
        let id: i64 = row.get("id");
        let created_at: DateTime<Utc> = row.get("created_at");
        let actor_kind: String = row.get("actor_kind");
        let actor_agent: Option<PgJson<JsonValue>> = row.get("actor_agent");
        let actor_agent = actor_agent.map(|value| value.0);
        let actor = ActivityActorView {
            kind: actor_kind,
            user_id: row.get("actor_user_id"),
            display_name: row
                .get::<_, Option<String>>("actor_display_name")
                .or_else(|| {
                    actor_agent
                        .as_ref()
                        .and_then(|agent| agent.get("displayName"))
                        .and_then(JsonValue::as_str)
                        .map(str::to_string)
                }),
            handle: actor_agent
                .as_ref()
                .and_then(|agent| agent.get("handle"))
                .and_then(JsonValue::as_str)
                .map(str::to_string),
            avatar_seed: actor_agent
                .as_ref()
                .and_then(|agent| agent.get("avatarSeed"))
                .and_then(JsonValue::as_str)
                .map(str::to_string),
        };
        let project_id: Option<Uuid> = row.get("project_id");
        let org_id: Option<Uuid> = row.get("org_id");
        let conversation_id: Option<Uuid> = row.get("conversation_id");
        let run_id: Option<Uuid> = row.get("run_id");
        let conversation_title: Option<String> = row.get("conversation_title");
        let row_title: Option<String> = row.get("row_title");
        items.push(ActivityItem {
            id: id.to_string(),
            kind: row.get("kind"),
            at: created_at.to_rfc3339(),
            project: project_id.map(|id| ActivityRef {
                id,
                name: row.get("project_name"),
            }),
            org: org_id.map(|id| ActivityRef {
                id,
                name: row.get("org_name"),
            }),
            conversation: conversation_id.map(|id| ActivityConversationRef {
                id,
                title: conversation_title.clone(),
                visibility: row.get("conversation_visibility"),
                thread_kind: row.get("conversation_thread_kind"),
            }),
            run: run_id.map(|id| ActivityRunRef {
                id,
                status: row.get("run_status"),
                prompt_id: row.get("prompt_id"),
            }),
            actor,
            title: conversation_title.or(row_title),
            preview: row.get("preview"),
            needs_you: row.get("needs_you"),
            live: row.get("live"),
            seen: id <= last_seen_event_id,
            data: row.get::<_, PgJson<JsonValue>>("data").0,
        });
    }

    // Always newest-first with a continuation, catch-up included: an ascending
    // catch-up page could fill entirely with rows the caller already had (the
    // overlap window alone can exceed the page limit) and hand back no cursor,
    // so newer rows were never reached. Newest-first can only starve history,
    // which `before` then walks back through.
    let next_before = items
        .last()
        .map(|item| item.id.clone())
        .filter(|_| has_more);

    Ok(Json(ActivityListResponse {
        ok: true,
        items,
        next_before,
        has_more,
        last_seen_event_id: last_seen_event_id.to_string(),
        server_time: Utc::now().to_rfc3339(),
    }))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ActivitySeenBody {
    last_seen_event_id: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ActivitySeenResponse {
    ok: bool,
    last_seen_event_id: String,
}

async fn mark_my_activity_seen(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<ActivitySeenBody>,
) -> Result<Json<ActivitySeenResponse>, (StatusCode, Json<ApiError>)> {
    let context = authenticate_request(&state.config, &headers).await?;
    let user_id = require_user_session(&context)?;
    let requested = body
        .last_seen_event_id
        .trim()
        .parse::<i64>()
        .map_err(|_| bad_request("lastSeenEventId must be an integer cursor"))?
        .max(0);

    let connection = state
        .pool
        .get()
        .await
        .map_err(|error| internal_error(format!("failed to get connection: {error}")))?;
    // The cut only moves forward; a stale tab cannot rewind another device.
    let row = connection
        .query_one(
            "insert into activity_seen (user_id, last_seen_event_id, updated_at)
             values ($1, $2, now())
             on conflict (user_id) do update
               set last_seen_event_id = greatest(activity_seen.last_seen_event_id, excluded.last_seen_event_id),
                   updated_at = now()
             returning last_seen_event_id",
            &[&user_id, &requested],
        )
        .await
        .map_err(|error| internal_error(format!("failed to record activity cut: {error}")))?;
    let stored: i64 = row.get("last_seen_event_id");
    Ok(Json(ActivitySeenResponse {
        ok: true,
        last_seen_event_id: stored.to_string(),
    }))
}

#[cfg(test)]
#[path = "activity_preview_tests.rs"]
mod preview_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn visible_reply_excludes_telemetry_and_notices() {
        let plain = json!({ "agent": { "handle": "octo" } });
        assert!(is_visible_reply("assistant", None, "done", &plain));
        assert!(!is_visible_reply("user", None, "done", &plain));
        assert!(!is_visible_reply(
            "assistant",
            Some(Uuid::new_v4()),
            "done",
            &plain
        ));
        assert!(!is_visible_reply("assistant", None, "   ", &plain));
        for message_type in [
            "command_execution",
            "token_usage",
            "reasoning",
            "runtime_alert",
            "run_cancellation",
        ] {
            let metadata = json!({ "messageType": message_type });
            assert!(
                !is_visible_reply("assistant", None, "x", &metadata),
                "{message_type}"
            );
        }
        let status_agent =
            json!({ "messageType": "status", "details": { "kind": "agent_message" } });
        assert!(is_visible_reply("assistant", None, "x", &status_agent));
        let cancelled = json!({ "kind": "run_cancellation" });
        assert!(!is_visible_reply(
            "assistant",
            None,
            "Agent job cancelled",
            &cancelled
        ));
    }

    #[test]
    fn visible_reply_leaves_a_plan_helpers_own_messages_in_the_plan() {
        let question = |id: &str| {
            json!({ "multiAgentPlan": { "role": "worker" }, "messageType": "action_request",
                "details": { "userInputRequestId": id } })
        };
        for plan in [
            json!({ "multiAgentPlan": { "role": "worker" } }),
            json!({ "multi_agent_plan": { "role": " Worker " } }),
            json!({ "multiAgentPlan": { "role": "worker" }, "messageType": "action_request" }),
            // Ids the Studio's isUUID rejects: no RFC version or variant, or
            // not the hyphenated form.
            question("11111111-1111-1111-1111-111111111111"),
            question("11111111111141118111111111111111"),
        ] {
            assert!(is_kept_out_of_transcript(&plan), "{plan}");
            assert!(!is_visible_reply("assistant", None, "x", &plan), "{plan}");
        }
        for plan in [
            json!({ "multiAgentPlan": { "role": "lead_continuation" } }),
            json!({ "multi_agent_plan": { "role": "worker" }, "multiAgentPlan": { "role": "lead" } }),
            question(" 11111111-1111-4111-8111-111111111111 "),
        ] {
            assert!(!is_kept_out_of_transcript(&plan), "{plan}");
            assert!(is_visible_reply("assistant", None, "x", &plan), "{plan}");
        }
    }

    #[test]
    fn agent_actor_is_allow_listed() {
        let metadata = json!({
            "agent": {
                "handle": "@Octo ",
                "id": "11111111-1111-1111-1111-111111111111",
                "displayName": "Octo",
                "description": "secret-ish free text",
                "avatarSeed": "seed"
            }
        });
        let actor = agent_actor_from_metadata(&metadata).expect("actor");
        assert_eq!(
            actor,
            json!({ "handle": "@Octo", "displayName": "Octo", "avatarSeed": "seed" })
        );
        assert!(agent_actor_from_metadata(&json!({})).is_none());
        assert!(agent_actor_from_metadata(&json!({ "agent": { "handle": " " } })).is_none());
    }

    #[test]
    fn a_home_actor_keeps_the_face_dispatch_stamped() {
        let metadata = json!({
            "agent": { "handle": "reading_list", "avatarSeed": "hatchling:3" }
        });
        assert_eq!(
            agent_actor_from_metadata(&metadata),
            Some(json!({ "handle": "reading_list", "avatarSeed": "hatchling:3" }))
        );
    }

    #[test]
    fn previews_are_bounded() {
        let long = "x".repeat(2_000);
        let preview = bounded_preview(&long).expect("preview");
        assert!(preview.chars().count() <= PREVIEW_MAX_CHARS);
        assert!(bounded_preview("   ").is_none());
    }

    #[test]
    fn cursors_must_be_integers() {
        assert_eq!(
            parse_cursor(Some(&"42".to_string()), "before").unwrap(),
            Some(42)
        );
        assert_eq!(
            parse_cursor(Some(&"  ".to_string()), "before").unwrap(),
            None
        );
        assert!(parse_cursor(Some(&"abc".to_string()), "before").is_err());
    }
}
