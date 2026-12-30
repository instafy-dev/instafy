//! Directional, owner-approved reads of shared chat excerpts. There is no
//! transitive access, project credential or change to normal chat permissions.
use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    routing::{delete, get},
    Json, Router,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use tokio_postgres::Transaction;
use uuid::Uuid;

use crate::{
    active_job_auth::{
        authorize_active_job_if_scoped, ActiveJobAuthorization, ActiveJobProjectAccess,
    },
    agent::before_speaking::NOT_HELD_BACK_SQL,
    auth::{authenticate_request, require_user_session},
    bad_request,
    conversations::{MESSAGE_SPEAKER_SQL, SHOWN_CONTENT_SQL},
    database_unavailable, forbidden,
    message_search::LIFECYCLE_WHITESPACE,
    not_found, ApiError, AppState,
};

type Error = (StatusCode, Json<ApiError>);
type Response<T> = Result<Json<T>, Error>;

pub(crate) fn router() -> Router<AppState> {
    Router::new()
        .route("/projects/:project_id/connections", get(list).post(grant))
        .route("/projects/:project_id/connections/briefing", get(briefing))
        .route(
            "/projects/:project_id/connections/conversations",
            get(conversations),
        )
        .route(
            "/projects/:project_id/connections/:target_project_id/chats/:conversation_id/messages",
            get(messages),
        )
        .route(
            "/projects/:project_id/connections/:connection_id",
            delete(revoke),
        )
        .route(
            "/projects/:project_id/connections/:target_project_id/chats/:conversation_id",
            get(check_link),
        )
        .layer(axum::middleware::map_response(
            |mut response: axum::response::Response| async move {
                response.headers_mut().insert(
                    axum::http::header::CACHE_CONTROL,
                    axum::http::HeaderValue::from_static("no-store"),
                );
                response
            },
        ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Grant {
    target_project_id: Uuid,
    #[serde(default)]
    include_reviews: bool,
    // Omitted by the normal Connected spaces settings.
    request_message_id: Option<Uuid>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Connection {
    id: Uuid,
    target_project_id: Uuid,
    target_name: String,
    include_reviews: bool,
}

#[derive(Serialize)]
struct Connections {
    connections: Vec<Connection>,
}

#[derive(Serialize)]
struct Revoked {
    revoked: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Link {
    project_id: Uuid,
    conversation_id: Uuid,
}

fn storage(error: impl std::fmt::Display) -> Error {
    database_unavailable("Space connections", error)
}

fn unavailable() -> Error {
    not_found("Connected chat unavailable")
}

// Lock both ends through the read or grant so a concurrent transfer cannot
// change either audience. Membership, even team ownership, is insufficient.
const OWNED: &str = "p.owner_user_id = $1 and p.project_type = 'customer'
    and p.status = 'active' and (p.expires_at is null or p.expires_at > clock_timestamp())";
const NAME: &str = "coalesce(nullif(left(btrim(p.name), 160), ''), 'Untitled space')";

pub(crate) async fn owned_project(
    tx: &Transaction<'_>,
    owner: Uuid,
    id: Uuid,
) -> Result<String, Error> {
    let row = tx
        .query_opt(
            &format!("select {NAME} from projects p where p.id = $2 and {OWNED} for share"),
            &[&owner, &id],
        )
        .await
        .map_err(storage)?
        .ok_or_else(|| forbidden("Only your own active spaces can be connected"))?;
    Ok(row.get(0))
}

const MAX_SPACES: usize = 8;

// The source is checked independently. Only the interactive owner gets
// management IDs. A review's result omits even the names of other grants.
async fn current(
    tx: &Transaction<'_>,
    owner: Uuid,
    source: Uuid,
    review: bool,
) -> Result<Vec<Connection>, Error> {
    let rows = tx
        .query(
            &format!(
                "select g.id, g.target_project_id, {NAME}, g.include_reviews
                 from space_connections g join projects p on p.id = g.target_project_id
                 where g.owner_user_id = $1 and g.source_project_id = $2 and {OWNED}
                   and g.revoked_at is null and (not $3::boolean or g.include_reviews)
                 order by g.created_at, g.id limit {MAX_SPACES} for share of p,g"
            ),
            &[&owner, &source, &review],
        )
        .await
        .map_err(storage)?;
    Ok(rows
        .into_iter()
        .map(|row| Connection {
            id: row.get(0),
            target_project_id: row.get(1),
            target_name: row.get(2),
            include_reviews: row.get(3),
        })
        .collect())
}

async fn list(
    State(state): State<AppState>,
    Path(source): Path<Uuid>,
    headers: HeaderMap,
) -> Response<Connections> {
    let owner = require_user_session(&authenticate_request(&state.config, &headers).await?)?;
    let mut db = state.pool.get().await.map_err(storage)?;
    let tx = db.transaction().await.map_err(storage)?;
    owned_project(&tx, owner, source).await?;
    let connections = current(&tx, owner, source, false).await?;
    tx.commit().await.map_err(storage)?;
    Ok(Json(Connections { connections }))
}

// A card can offer one connection. It cannot supply the target, add review
// access or be reused after a disconnect. Consume it in the grant transaction.
async fn accept_request(
    tx: &Transaction<'_>,
    owner: Uuid,
    source: Uuid,
    message: Uuid,
    connection: Uuid,
) -> Result<(), Error> {
    let stale = || {
        (
            StatusCode::CONFLICT,
            Json(ApiError::new(
                "This space access request is no longer current",
            )),
        )
    };
    let chat: Uuid = tx
        .query_opt(
            "select m.conversation_id from conversation_messages m
         where m.id=$1 and m.project_id=$2 and m.role='assistant' and m.created_by is null
           and m.metadata->>'messageType'='action_request'
           and coalesce(m.metadata #> '{details,details}', m.metadata->'details')
             = '{\"spaceAccess\":true}'::jsonb",
            &[&message, &source],
        )
        .await
        .map_err(storage)?
        .ok_or_else(stale)?
        .get(0);
    let root = crate::recommendations::validate_private_root(tx, &source, &owner, &chat).await?;
    if !root.is_active_for(owner) || root.thread_kind.is_some() {
        return Err(stale());
    }
    let accepted = tx
        .execute(
            "update conversation_messages m
         set metadata = m.metadata || jsonb_build_object('spaceAccessConnectionId', $4::uuid)
         from agent_jobs j join prompts p on p.id=j.prompt_id
         where m.id=$1 and m.conversation_id=$2 and m.prompt_id=p.id and p.user_id=$3
           and j.conversation_id=$2 and j.run_id=m.run_id and j.id::text=m.metadata->>'jobId'
           and m.metadata #> '{leaseMetrics,leaseAttempts}' = to_jsonb(j.lease_attempts)
           and j.status='completed' and j.engine is null and j.parent_job_id is null
           and j.plan_group_id is null and j.grant_ids is null
           and j.payload #> '{metadata,_controllerGoal,userTurn}'='true'::jsonb
           and j.payload #> '{metadata,spaceAccessReply}' is null
           and not m.metadata ? 'spaceAccessConnectionId'
           and not exists (select from conversation_messages newer
             where newer.conversation_id=$2 and newer.created_at>=p.created_at
               and newer.role='user' and newer.prompt_id is null)
           and not exists (select from prompts newer
             where newer.conversation_id=$2 and newer.created_at>=p.created_at and newer.id<>p.id)",
            &[&message, &chat, &owner, &connection],
        )
        .await
        .map_err(storage)?;
    if accepted != 1 {
        return Err(stale());
    }
    Ok(())
}

async fn grant(
    State(state): State<AppState>,
    Path(source): Path<Uuid>,
    headers: HeaderMap,
    Json(body): Json<Grant>,
) -> Response<Connection> {
    let owner = require_user_session(&authenticate_request(&state.config, &headers).await?)?;
    let target = body.target_project_id;
    if source == target {
        return Err(bad_request("Choose a different space to connect"));
    }
    let mut db = state.pool.get().await.map_err(storage)?;
    let tx = db.transaction().await.map_err(storage)?;
    owned_project(&tx, owner, source).await?;
    let target_name = owned_project(&tx, owner, target).await?;
    // Serialize the count and insertion across simultaneous requests from
    // different clients. Retrying never changes a grant's review permission.
    tx.query_one(
        "select pg_advisory_xact_lock(hashtextextended('space-connections:' || $1::uuid::text,0))",
        &[&source],
    )
    .await
    .map_err(storage)?;
    if body.request_message_id.is_some() && body.include_reviews {
        return Err(bad_request("Manage review access in Connected spaces"));
    }
    let connections = current(&tx, owner, source, false).await?;
    let full = connections.len() >= MAX_SPACES;
    let connection = if let Some(existing) = connections
        .into_iter()
        .find(|c| c.target_project_id == target)
    {
        if existing.include_reviews != body.include_reviews {
            return Err((
                StatusCode::CONFLICT,
                Json(ApiError::new(
                    "Disconnect the space before changing review access",
                )),
            ));
        }
        existing
    } else {
        if full {
            return Err(bad_request(format!("Connect up to {MAX_SPACES} spaces")));
        }
        let id = tx
        .query_one(
            "insert into space_connections(owner_user_id,source_project_id,target_project_id,include_reviews)
             values($1,$2,$3,$4) returning id",
            &[&owner,&source,&target,&body.include_reviews],
        )
        .await
        .map_err(storage)?
        .get(0);
        Connection {
            id,
            target_project_id: target,
            target_name,
            include_reviews: body.include_reviews,
        }
    };
    if let Some(message) = body.request_message_id {
        accept_request(&tx, owner, source, message, connection.id).await?;
    }
    tx.commit().await.map_err(storage)?;
    Ok(Json(connection))
}

async fn revoke(
    State(state): State<AppState>,
    Path((source, id)): Path<(Uuid, Uuid)>,
    headers: HeaderMap,
) -> Response<Revoked> {
    let owner = require_user_session(&authenticate_request(&state.config, &headers).await?)?;
    // Keep withdrawal possible even if a space has expired. A stale button
    // cannot affect a later grant between the same two spaces.
    let db = state.pool.get().await.map_err(storage)?;
    let count = db
        .execute(
            "update space_connections set revoked_at = clock_timestamp()
             where owner_user_id = $1 and source_project_id = $2 and id = $3 and revoked_at is null",
            &[&owner, &source, &id],
        )
        .await
        .map_err(storage)?;
    Ok(Json(Revoked {
        revoked: count == 1,
    }))
}

// $1 is always the viewer. Keep the two historical lifecycle formats and
// Studio's whitespace semantics in sync with personal recent chats.
const VISIBLE_ROOT: &str =
    "c.parent_conversation_id is null and coalesce(c.root_conversation_id,c.id) = c.id
    and lower(btrim(coalesce(
        c.metadata -> ('instafy_conversation_lifecycle_v1_' || $1::uuid::text) ->> 'status',
        c.metadata ->> ('instafy_conversation_lifecycle_v1_' || $1::uuid::text), ''), $2::text))
        not in ('archived','deleted','hidden')";
const SHARED_CHAT: &str =
    "c.visibility = 'public' and c.thread_kind is null and c.internal_purpose is null";

async fn check_link(
    State(state): State<AppState>,
    Path((source, target, chat)): Path<(Uuid, Uuid, Uuid)>,
    headers: HeaderMap,
) -> Response<Link> {
    let owner = require_user_session(&authenticate_request(&state.config, &headers).await?)?;
    let mut db = state.pool.get().await.map_err(storage)?;
    let tx = db.transaction().await.map_err(storage)?;
    check_chat(&tx, owner, source, target, chat, false).await?;
    tx.commit().await.map_err(storage)?;
    Ok(Json(Link {
        project_id: target,
        conversation_id: chat,
    }))
}

// Check again when a review is submitted, listed or due for a reminder.
// A past briefing or a link copied from a chat never grants access.
pub(crate) async fn validate_source(
    tx: &Transaction<'_>,
    owner: Uuid,
    source_project_id: Uuid,
    target_project_id: Uuid,
    conversation_id: Uuid,
) -> Result<(), Error> {
    check_chat(
        tx,
        owner,
        source_project_id,
        target_project_id,
        conversation_id,
        true,
    )
    .await
}

async fn check_chat(
    tx: &Transaction<'_>,
    owner: Uuid,
    source: Uuid,
    target: Uuid,
    chat: Uuid,
    review: bool,
) -> Result<(), Error> {
    if source_chats(tx, owner, source, Some(target), &[chat], review)
        .await?
        .is_empty()
    {
        return Err(unavailable());
    }
    Ok(())
}

// A link names an exact pair. Replies and reviews may resolve a bare chat
// ID across eligible grants. Only interactive replies need titles here.
async fn source_chats(
    tx: &Transaction<'_>,
    owner: Uuid,
    source: Uuid,
    target: Option<Uuid>,
    chats: &[Uuid],
    review: bool,
) -> Result<Vec<tokio_postgres::Row>, Error> {
    owned_project(tx, owner, source).await?;
    tx.query(
        &format!(
            "select c.id, c.project_id,
                    case when $4::uuid is null and not $6::boolean then jsonb_build_object('title', c.metadata->'title') end
             from space_connections g
             join projects p on p.id = g.target_project_id
             join conversations c on c.project_id = p.id
             where g.owner_user_id = $1 and g.source_project_id = $3
               and ($4 is null or g.target_project_id = $4)
               and g.revoked_at is null and (not $6::boolean or g.include_reviews)
               and c.id = any($5::uuid[]) and {OWNED} and {VISIBLE_ROOT} and {SHARED_CHAT}
             for share of p,g,c"
        ),
        &[
            &owner,
            &LIFECYCLE_WHITESPACE,
            &source,
            &target,
            &chats,
            &review,
        ],
    )
    .await
    .map_err(storage)
}

/// Resolve visible references in an interactive reply while its runtime
/// still holds the job. A review supplies its sources through evidence.
pub(crate) async fn reply_sources(
    tx: &Transaction<'_>,
    job: Uuid,
    project: Uuid,
    runtime: Uuid,
    chat_ids: &[Uuid],
) -> Result<HashMap<Uuid, (Uuid, String)>, Error> {
    if chat_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let turn = connected_turn(tx, job, project, runtime, true).await?;
    if turn.review {
        return Ok(HashMap::new());
    }
    let rows = source_chats(tx, turn.owner, project, None, chat_ids, false).await?;
    Ok(rows
        .into_iter()
        .map(|row| {
            let label = crate::recommendations::source_chat_label(Some(&row.get(2)));
            (row.get(0), (row.get(1), label))
        })
        .collect())
}

struct ConnectedTurn {
    owner: Uuid,
    chat: Uuid,
    attempt: i32,
    review: bool,
}

fn denied() -> Error {
    forbidden("Connected spaces require an owner-only private chat or review")
}

// None means this lease cannot carry owner hints, even if a Home shortcut
// outlived a change of ownership or audience. Only report an empty set when
// there are no unrevoked grants. Anything else needs the live, scoped read.
pub(crate) async fn interactive_owner_connections_empty(
    tx: &Transaction<'_>,
    job: Uuid,
    project: Uuid,
    runtime: Uuid,
) -> Result<Option<bool>, Error> {
    let turn = match connected_turn(tx, job, project, runtime, false).await {
        Ok(turn) if turn.review => return Ok(None),
        Ok(turn) => turn,
        Err((StatusCode::FORBIDDEN, _)) => return Ok(None),
        Err(error) => return Err(error),
    };
    // The lease holds the job lock. Deletion locks the project before the
    // job, so only observe ownership here. Reads still lock both projects.
    let active = tx
        .query_opt(
            &format!(
                "select not exists (
                    select 1 from space_connections g
                    where g.owner_user_id = $1 and g.source_project_id = $2 and g.revoked_at is null
                 ) from projects p where p.id = $2 and {OWNED}"
            ),
            &[&turn.owner, &project],
        )
        .await
        .map_err(storage)?;
    Ok(active.map(|row| row.get(0)))
}

// Scoped CLI reads also have to match the subject and lease established
// by active_job_auth. Message publication uses a runtime token instead.
async fn job_is_review(tx: &Transaction<'_>, job: &ActiveJobAuthorization) -> Result<bool, Error> {
    if job.subject_context().is_service_role || job.root_conversation_id != job.conversation_id {
        return Err(denied());
    }
    let lease = job.lease();
    let turn = connected_turn(tx, job.job_id, job.project_id, lease.runtime_id, false).await?;
    if turn.owner != job.subject_user_id
        || turn.chat != job.conversation_id
        || turn.attempt != lease.attempt
    {
        return Err(denied());
    }
    Ok(turn.review)
}

async fn connected_turn(
    tx: &Transaction<'_>,
    job: Uuid,
    project: Uuid,
    runtime: Uuid,
    publishing: bool,
) -> Result<ConnectedTurn, Error> {
    // Progress writes lock the job before inserting messages, which need
    // a key-share lock on the conversation. Take locks in that same order.
    // Completion must not upgrade a shared job lock while a concurrent
    // reader holding a shared lock waits on the private conversation.
    let lock = if publishing {
        "for update"
    } else {
        "for share"
    };
    let row = tx
        .query_opt(
            &format!(
                "select conversation_id, lease_attempts, payload->>'user_id' as owner
         from agent_jobs where id = $1 and project_id = $2 and leased_by_runtime_id = $3
           and engine is null and status = 'leased' {lock}"
            ),
            &[&job, &project, &runtime],
        )
        .await
        .map_err(storage)?
        .ok_or_else(denied)?;
    let owner = row
        .get::<_, Option<String>>("owner")
        .and_then(|id| Uuid::parse_str(id.trim()).ok())
        .ok_or_else(denied)?;
    let conversation = row
        .get::<_, Option<Uuid>>("conversation_id")
        .ok_or_else(denied)?;
    let attempt = row.get("lease_attempts");
    let chat = crate::recommendations::validate_private_root(tx, &project, &owner, &conversation)
        .await
        .map_err(|error| match error.0 {
            StatusCode::CONFLICT => denied(),
            _ => error,
        })?;
    if !chat.is_active_for(owner) {
        return Err(denied());
    }
    // conversation_goals::bind_dispatch stamps userTurn on a send from
    // the owner's session, even without an active goal. Dispatch strips
    // caller-supplied stamps. Continuations and background jobs act as the
    // same subject but cannot use the interactive permission.
    // A real review has both a controller-stamped dispatch and the owner's
    // matching managed schedule. A once-only schedule can already be paused
    // while the turn runs. Its deletion invalidates the association.
    let review = tx
        .query_opt(
            "select case
            when c.thread_kind is null and c.internal_purpose is null
              and j.payload #> '{metadata,_controllerGoal,userTurn}' = 'true'::jsonb
              and j.payload #>> '{metadata,_controllerGoal,ownerUserId}' = c.created_by::text
              and j.payload #>> '{metadata,_controllerGoal,takesOver}' is null
              and j.payload #>> '{metadata,researchAgentId}' is null
              and j.payload #>> '{metadata,parallelCheck}' is null
              and j.payload #>> '{metadata,automation}' is null
              and j.payload #>> '{metadata,spaceReview}' is null
              and not exists (select from automations a where a.conversation_id = c.id)
              then false
            when c.thread_kind = 'automation' and c.internal_purpose = 'space_review'
              and j.payload #>> '{metadata,spaceReview,enforcedBy}' = 'runtime-controller'
              and exists (
                select from automations a
                where a.id::text = j.payload #>> '{metadata,spaceReview,automationId}'
                  and a.project_id = c.project_id and a.conversation_id = c.id
                  and a.user_id = c.created_by and a.mode = 'space_review'
                  and a.result_visibility = 'private' for share of a skip locked)
              then true
         end
         from agent_jobs j join conversations c on c.id = j.conversation_id
         where j.id = $1 and c.id = $2 and j.project_id = c.project_id
           and j.grant_ids is null and j.parent_job_id is null and j.plan_group_id is null
           and j.leased_by_runtime_id = $3 and j.lease_attempts = $4
           and j.status = 'leased' and j.lease_expires_at > clock_timestamp()",
            &[&job, &chat.id, &runtime, &attempt],
        )
        .await
        .map_err(storage)?
        .and_then(|row| row.get::<_, Option<bool>>(0))
        .ok_or_else(denied)?;
    Ok(ConnectedTurn {
        owner,
        chat: chat.id,
        attempt,
        review,
    })
}

pub(crate) async fn require_review(
    tx: &Transaction<'_>,
    job: &ActiveJobAuthorization,
) -> Result<(), Error> {
    if !job_is_review(tx, job).await? {
        return Err(forbidden(
            "Connected evidence requires a private space review",
        ));
    }
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ConversationList {
    #[serde(skip_serializing_if = "Option::is_none")]
    viewer_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    read_at: Option<DateTime<Utc>>,
    // Only reviews and paged Home reads include this space's shared chats.
    #[serde(skip_serializing_if = "Option::is_none")]
    local_chats: Option<Vec<Chat>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    local_next_cursor: Option<String>,
    spaces: Vec<Space>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Space {
    project_id: Uuid,
    name: String,
    chats: Vec<Chat>,
    #[serde(skip_serializing_if = "Option::is_none")]
    next_cursor: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Chat {
    conversation_id: Uuid,
    #[serde(skip_serializing_if = "Option::is_none")]
    citation: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    read_at: Option<DateTime<Utc>>,
    title: Option<String>,
    updated_at: DateTime<Utc>,
    last_run_status: Option<String>,
    messages: Vec<Message>,
    #[serde(skip_serializing_if = "Option::is_none")]
    messages_truncated: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    next_cursor: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Message {
    #[serde(skip)]
    id: Uuid,
    #[serde(skip_serializing_if = "Option::is_none")]
    truncated: Option<bool>,
    role: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    speaker: Option<String>,
    content: String,
    created_at: DateTime<Utc>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PageQuery {
    target_project_id: Option<Uuid>,
    limit: Option<i64>,
    cursor: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct Cursor {
    project: Uuid,
    chat: Option<Uuid>,
    at: DateTime<Utc>,
    id: Uuid,
}

impl Cursor {
    fn encode(project: Uuid, chat: Option<Uuid>, at: DateTime<Utc>, id: Uuid) -> String {
        let cursor = Self {
            project,
            chat,
            at,
            id,
        };
        URL_SAFE_NO_PAD.encode(serde_json::to_vec(&cursor).expect("serializable cursor"))
    }

    fn decode(value: &str, project: Option<Uuid>, chat: Option<Uuid>) -> Result<Self, Error> {
        if value.len() > 256 || project.is_none() {
            return Err(bad_request(
                "Cursor requires a target and at most 256 characters",
            ));
        }
        URL_SAFE_NO_PAD
            .decode(value)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Self>(&bytes).ok())
            .filter(|cursor| Some(cursor.project) == project && cursor.chat == chat)
            .ok_or_else(|| bad_request("Invalid cursor for this space or chat"))
    }
}

// A cursor is only an exclusive position. Every read locks the current grants
// and rechecks the caller, chat audience and message visibility from scratch.
struct Page {
    target: Option<Uuid>,
    chat: Option<Uuid>,
    cursor: Option<Cursor>,
    chat_limit: i64,
    message_limit: i64,
    legacy: bool,
}

impl Page {
    fn new(query: PageQuery, chat: Option<Uuid>) -> Result<Self, Error> {
        let target = query.target_project_id;
        let limit = query.limit.unwrap_or(if chat.is_some() { 12 } else { 8 });
        if !(1..=25).contains(&limit) {
            return Err(bad_request("Limit must be between 1 and 25"));
        }
        let cursor = query
            .cursor
            .as_deref()
            .map(|value| Cursor::decode(value, target, chat))
            .transpose()?;
        Ok(Self {
            target,
            chat,
            cursor,
            chat_limit: if chat.is_some() { 1 } else { limit },
            message_limit: if chat.is_some() { limit } else { 3 },
            legacy: false,
        })
    }
}

async fn briefing(
    State(state): State<AppState>,
    Path(source): Path<Uuid>,
    headers: HeaderMap,
) -> Response<ConversationList> {
    let page = Page {
        target: None,
        chat: None,
        cursor: None,
        chat_limit: 4,
        message_limit: 3,
        legacy: true,
    };
    read_page(&state, source, &headers, page).await
}

async fn conversations(
    State(state): State<AppState>,
    Path(source): Path<Uuid>,
    headers: HeaderMap,
    Query(query): Query<PageQuery>,
) -> Response<ConversationList> {
    read_page(&state, source, &headers, Page::new(query, None)?).await
}

async fn messages(
    State(state): State<AppState>,
    Path((source, target, chat)): Path<(Uuid, Uuid, Uuid)>,
    headers: HeaderMap,
    Query(mut query): Query<PageQuery>,
) -> Response<Chat> {
    if query.target_project_id.replace(target).is_some() {
        return Err(bad_request("The space is specified in the chat path"));
    }
    let Json(mut list) = read_page(&state, source, &headers, Page::new(query, Some(chat))?).await?;
    list.local_chats
        .or_else(|| list.spaces.pop().map(|space| space.chats))
        .and_then(|mut chats| chats.pop())
        .map(Json)
        .ok_or_else(unavailable)
}

async fn read_page(
    state: &AppState,
    source: Uuid,
    headers: &HeaderMap,
    page: Page,
) -> Response<ConversationList> {
    let context = authenticate_request(&state.config, headers).await?;
    let mut db = state.pool.get().await.map_err(storage)?;
    let tx = db.transaction().await.map_err(storage)?;
    let job =
        authorize_active_job_if_scoped(&tx, state, &context, ActiveJobProjectAccess::Read).await?;
    let (owner, review) = match job.as_ref() {
        Some(job) => {
            job.ensure_project_id(&source)?;
            (job.subject_user_id, job_is_review(&tx, job).await?)
        }
        None => (require_user_session(&context)?, false),
    };
    let source_name = owned_project(&tx, owner, source).await?;
    let connections = current(&tx, owner, source, review).await?;
    let mut spaces: Vec<_> = connections
        .iter()
        .map(|connection| Space {
            project_id: connection.target_project_id,
            name: connection.target_name.clone(),
            chats: Vec::new(),
            next_cursor: None,
        })
        .collect();
    // job_is_review already checked the live private turn and its audience.
    // Recheck the shortcut on each Home page, including a single-chat read.
    // The lease hint and a cursor are not proof that this is still Home.
    let home = match job.as_ref() {
        Some(job) if !review && !page.legacy && page.target.is_none_or(|id| id == source) => tx
            .query_opt(
                "select 1 from home_chats where user_id=$1 and conversation_id=$2 for share",
                &[&owner, &job.conversation_id],
            )
            .await
            .map_err(storage)?
            .is_some(),
        _ => false,
    };
    // Use the same bounded shared-root query without counting the source
    // as a connection or including it in review coverage.
    if review || home {
        spaces.push(Space {
            project_id: source,
            name: source_name,
            chats: Vec::new(),
            next_cursor: None,
        });
    }
    if let Some(target) = page.target {
        spaces.retain(|space| space.project_id == target);
        if spaces.is_empty() {
            return Err(unavailable());
        }
    }
    read_chats(&tx, owner, &mut spaces, &page).await?;
    let (local_chats, local_next_cursor) = match spaces.pop_if(|space| space.project_id == source) {
        Some(local) => (Some(local.chats), local.next_cursor),
        None => (None, None),
    };
    // A profile name helps interpret named assignments, never grants access
    // and is only a hint. Do not fall back to the account email.
    let viewer_name = if job.is_some() && page.target.is_none() && !page.legacy {
        tx.query_opt(
            "select nullif(left(btrim(full_name),80),'') from profiles
             where user_id=$1 and position('@' in full_name)=0",
            &[&owner],
        )
        .await
        .map_err(storage)?
        .and_then(|row| row.get(0))
    } else {
        None
    };
    // A targeted read can investigate an earlier lead but cannot establish
    // that the review checked every enabled connection on this lease.
    if let Some(job) = job.filter(|_| review && page.target.is_none()) {
        let ids: Vec<_> = connections.iter().map(|g| g.id).collect();
        tx.execute(
            "insert into space_review_briefings(job_id, lease_attempt, connection_ids)
             values ($1,$2,$3) on conflict (job_id, lease_attempt) do update
             set connection_ids = excluded.connection_ids, checked_at = clock_timestamp()",
            &[&job.job_id, &job.lease().attempt, &ids],
        )
        .await
        .map_err(storage)?;
    }
    tx.commit().await.map_err(storage)?;
    Ok(Json(ConversationList {
        viewer_name,
        read_at: (!page.legacy).then(Utc::now),
        local_chats,
        local_next_cursor,
        spaces,
    }))
}

// Dispatch strips this stamp from ordinary jobs. It cannot grant access
// on its own. job_is_review still checks the live schedule and audience.
pub(crate) fn is_review(payload: &serde_json::Value) -> bool {
    payload
        .pointer("/metadata/spaceReview/enforcedBy")
        .and_then(|v| v.as_str())
        == Some("runtime-controller")
}

// A replacement grant, even for the same space, needs a fresh read. Revoked
// grants no longer count. An empty chat list still covers its connection.
pub(crate) async fn review_covered(
    tx: &Transaction<'_>,
    owner: Uuid,
    project: Uuid,
    job: Uuid,
    attempt: i32,
) -> Result<bool, Error> {
    let connections = current(tx, owner, project, true).await?;
    if connections.is_empty() {
        return Ok(true);
    }
    let ids: Vec<_> = connections.iter().map(|g| g.id).collect();
    Ok(tx
        .query_opt(
            "select 1 from space_review_briefings
         where job_id = $1 and lease_attempt = $2 and connection_ids @> $3::uuid[]",
            &[&job, &attempt, &ids],
        )
        .await
        .map_err(storage)?
        .is_some())
}

// A managed review may omit the space for chat-only evidence. Resolve it
// under the same lease and grants as coverage, then use the normal exact
// pair validation on submission, delivery and every later read.
pub(crate) async fn review_sources(
    tx: &Transaction<'_>,
    job: &ActiveJobAuthorization,
    ids: &[Uuid],
) -> Result<HashMap<Uuid, Uuid>, Error> {
    if !job.space_review {
        return Ok(HashMap::new());
    }
    require_review(tx, job).await?;
    if !review_covered(
        tx,
        job.subject_user_id,
        job.project_id,
        job.job_id,
        job.lease().attempt,
    )
    .await?
    {
        return Err((StatusCode::CONFLICT, Json(ApiError::new(
            "Check the connected spaces with instafy conversation list --connected --json before submitting a finding.",
        ))));
    }
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let rows = match source_chats(tx, job.subject_user_id, job.project_id, None, ids, true).await {
        Ok(rows) => rows,
        // A write member can still review local chats.
        Err((StatusCode::FORBIDDEN, _)) => return Ok(HashMap::new()),
        Err(error) => return Err(error),
    };
    Ok(rows
        .into_iter()
        .map(|row| (row.get(0), row.get(1)))
        .collect())
}

// Only ordinary visible text, including the final agent_message adapter
// form. Project the displayed user text, never an expanded /goal instruction.
// Filtering precedes LIMIT so tool telemetry cannot crowd out the answer.
const TEXT_MESSAGE: &str = "
    m.role in ('user','assistant') and (m.role = 'user' or m.created_by is null)
    and m.metadata #> '{presentation,hidden}' is distinct from 'true'::jsonb
    and m.metadata #> '{details,presentation,hidden}' is distinct from 'true'::jsonb
    and m.metadata ->> 'evidenceCheck' is distinct from 'reading'
    and m.metadata #>> '{prompt_metadata,automation}' is null
    and coalesce(jsonb_typeof(m.metadata #> '{prompt_metadata,displayContent}'),'string') in ('string','null')
    and coalesce(jsonb_typeof(m.metadata -> 'displayContent'),'string') in ('string','null')
    and m.metadata ->> 'goalContinuation' is null and m.metadata ->> 'goal_continuation' is null
    and m.metadata #>> '{prompt_metadata,goal_continuation}' is null
    and (jsonb_typeof(m.metadata #> '{prompt_metadata,goalContinuation}') is distinct from 'object'
         or m.metadata #>> '{prompt_metadata,goalContinuation,source}' = 'manual_resume')
    and lower(btrim(coalesce(m.metadata #>> '{multiAgentPlan,role}',
                            m.metadata #>> '{multi_agent_plan,role}', ''), $2)) <> 'worker'
    and (coalesce(m.metadata->>'kind', '') in ('','text','message','assistant_message','user_message')
         or (m.role = 'assistant' and m.metadata->>'kind' = 'update'
             and m.metadata #>> '{details,kind}' = 'agent_message'
             and m.metadata #>> '{details,event,item,phase}' = 'final_answer'))
    and coalesce(m.metadata #>> '{details,kind}', '') in ('','runtime_selection','agent_message')
    and lower(btrim(coalesce(m.metadata #>> '{details,event,item,phase}', ''))) <> 'commentary'
    and not coalesce((m.metadata->'details') ?| array['messageType','message_type','type','details'], false)
    and (coalesce(m.metadata->>'messageType',m.metadata->>'message_type','')
           in ('','text','message','assistant_message','user_message','agent_message')
         or (m.role = 'assistant' and coalesce(m.metadata->>'messageType',m.metadata->>'message_type') = 'status'
             and m.metadata #>> '{details,kind}' = 'agent_message'))";

async fn read_chats(
    tx: &Transaction<'_>,
    owner: Uuid,
    spaces: &mut [Space],
    page: &Page,
) -> Result<(), Error> {
    if spaces.is_empty() {
        return Ok(());
    }
    let ids = spaces
        .iter()
        .map(|space| space.project_id)
        .collect::<Vec<_>>();
    // Fetch one extra record only on pageable reads to detect the end.
    let chat_limit = page.chat_limit + i64::from(!page.legacy && page.chat.is_none());
    let message_limit = page.message_limit + i64::from(!page.legacy);
    let at = page.cursor.as_ref().map(|cursor| cursor.at);
    let id = page.cursor.as_ref().map(|cursor| cursor.id);
    // One bounded query across all targets. Select roots first, then text.
    // Preserve empty spaces and chats and return messages oldest first.
    let rows = tx.query(
        &format!(
            "select s.ord, c.id, c.title, c.at, r.status, m.role, m.speaker, m.words, m.created_at, m.id as message_id
             from unnest($3::uuid[]) with ordinality as s(project_id,ord)
             cross join lateral (
                select c.id, c.project_id, coalesce(c.last_message_at,c.created_at) as at,
                       case when jsonb_typeof(c.metadata->'title') = 'string'
                            then left(c.metadata->>'title', 160) end as title
                from conversations c
                where c.project_id = s.project_id and {VISIBLE_ROOT} and {SHARED_CHAT}
                  and ($4::uuid is null or c.id = $4)
                  and ($4 is not null or $5::timestamptz is null
                       or (coalesce(c.last_message_at,c.created_at),c.id) < ($5,$6::uuid))
                order by at desc,c.id desc limit $7 for share of c
             ) c
             left join lateral (
                select status from runs
                where project_id = c.project_id and conversation_id = c.id
                order by created_at desc,id desc limit 1
             ) r on true
             left join lateral (
                select m.id, m.role, {MESSAGE_SPEAKER_SQL} as speaker,
                       left(shown.content,501) as words, m.created_at
                from conversation_messages m
                cross join lateral (
                    select case m.role when 'user' then {SHOWN_CONTENT_SQL} else m.content end as content
                ) shown
                where m.project_id = c.project_id and m.conversation_id = c.id
                  and {NOT_HELD_BACK_SQL} and {TEXT_MESSAGE} and btrim(shown.content) <> ''
                  and ($4 is null or $5 is null or (m.created_at,m.id) < ($5,$6))
                order by m.created_at desc,m.id desc limit $8
             ) m on true
             order by s.ord, c.at desc, c.id desc, m.created_at desc, m.id desc"
        ),
        &[&owner, &LIFECYCLE_WHITESPACE, &ids, &page.chat, &at, &id, &chat_limit, &message_limit],
    ).await.map_err(storage)?;
    for row in rows {
        let chats = &mut spaces[row.get::<_, i64>("ord") as usize - 1].chats;
        let conversation_id: Uuid = row.get("id");
        if chats
            .last()
            .is_none_or(|chat| chat.conversation_id != conversation_id)
        {
            chats.push(Chat {
                conversation_id,
                citation: (!page.legacy).then(|| {
                    format!(
                        "[[conversation:~{}]]",
                        URL_SAFE_NO_PAD.encode(conversation_id.as_bytes())
                    )
                }),
                read_at: page.chat.map(|_| Utc::now()),
                title: row.get("title"),
                updated_at: row.get("at"),
                last_run_status: row.get("status"),
                messages: Vec::new(),
                messages_truncated: (!page.legacy).then_some(false),
                next_cursor: None,
            });
        }
        if let (Some(chat), Some(role)) = (chats.last_mut(), row.get::<_, Option<String>>("role")) {
            let mut content: String = row.get("words");
            let clipped = content.char_indices().nth(500);
            if let Some((end, _)) = clipped {
                content.truncate(end);
            }
            chat.messages.push(Message {
                id: row.get("message_id"),
                truncated: (!page.legacy && clipped.is_some()).then_some(true),
                role,
                speaker: row.get("speaker"),
                content,
                created_at: row.get("created_at"),
            });
        }
    }
    for space in spaces {
        if space.chats.len() > page.chat_limit as usize {
            space.chats.pop();
            let last = space.chats.last().expect("nonempty conversation page");
            space.next_cursor = Some(Cursor::encode(
                space.project_id,
                None,
                last.updated_at,
                last.conversation_id,
            ));
        }
        for chat in &mut space.chats {
            if chat.messages.len() > page.message_limit as usize {
                chat.messages.pop();
                chat.messages_truncated = Some(true);
                if page.chat.is_some() {
                    let last = chat.messages.last().expect("nonempty message page");
                    chat.next_cursor = Some(Cursor::encode(
                        space.project_id,
                        page.chat,
                        last.created_at,
                        last.id,
                    ));
                }
            }
            chat.messages.reverse();
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;
