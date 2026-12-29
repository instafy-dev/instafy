//! Personal chat shortcuts. Paginating events cannot reliably produce the
//! last N chats: one busy chat can occupy a whole page. Choose conversations
//! first and return only the names and read state the sidebar displays.
use super::{
    authenticate_request, bad_request, internal_error, require_user_session, ApiError, AppState,
    DateTime, HeaderMap, Json, Query, State, StatusCode, Utc, Uuid, ACCESS_CTE,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Params {
    include_ids: Option<String>,
    conversation_id: Option<Uuid>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Shortcut {
    project_id: Uuid,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    is_personal_home: bool,
    project_name: Option<String>,
    org_id: Option<Uuid>,
    conversation_id: Uuid,
    title: Option<String>,
    at: DateTime<Utc>,
    unread: bool,
}

#[derive(Serialize)]
pub(super) struct Page {
    items: Vec<Shortcut>,
}

// Keep Home's root-only visibility, project grants, and private-chat checks.
// A local visit or a notification is never itself evidence of access. As in
// message search, handle both historical and object-valued lifecycle metadata.
const VISIBLE: &str = "
    select c.id, c.project_id, p.name, p.org_id, c.metadata ->> 'title' as title,
           coalesce(c.last_message_at, c.created_at) as at,
           case when (c.created_by = $1 or cp.user_id is not null)
                     and cp.last_seen_message_id is distinct from c.last_message_id
                then c.last_message_id end as pending
    from conversations c
    join accessible p on p.id = c.project_id
    left join conversation_participants cp on cp.conversation_id = c.id and cp.user_id = $1
    where c.parent_conversation_id is null
      and c.thread_kind is distinct from 'automation'
      and not public.is_internal_conversation(c.id)
      and (c.visibility <> 'private' or c.created_by = $1 or cp.user_id is not null)
      and lower(btrim(coalesce(c.metadata -> $2::text ->> 'status',
                               c.metadata ->> $2::text, ''), $3)) not in ('hidden','deleted','archived')";

pub(super) async fn list(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<Params>,
) -> Result<Json<Page>, (StatusCode, Json<ApiError>)> {
    let context = authenticate_request(&state.config, &headers).await?;
    let user = require_user_session(&context)?;
    let included =
        crate::conversations::parse_included_conversation_ids(params.include_ids.as_deref(), 24)?;
    if params.conversation_id.is_some() && !included.is_empty() {
        return Err(bad_request("Use either conversationId or includeIds"));
    }
    let connection = state
        .pool
        .get()
        .await
        .map_err(|_| internal_error("Chat list unavailable"))?;
    let key = format!("instafy_conversation_lifecycle_v1_{user}");
    let whitespace = crate::message_search::LIFECYCLE_WHITESPACE;
    // The single-destination check restricts both scans to one ID. Automatic
    // refreshes include all unread destinations, even those older than the
    // newest notification and legacy inbox pages.
    let rows = connection.query(
        &format!("{ACCESS_CTE},
            replies as (
              select distinct e.conversation_id, e.project_id
              from notification_recipients r join notification_events e on e.id = r.event_id
              where r.user_id = $1 and r.read_at is null and r.archived_at is null
                and e.event_name = 'conversation.reply'
                and ($4::uuid is null or e.conversation_id = $4)
                and notification_recipient_authorized(e.id, $1)
            ),
            visible as (
              {VISIBLE} and ($4::uuid is null or c.id = $4)
              -- Team membership alone does not make someone else's work a shortcut.
              and (c.created_by = $1 or cp.user_id is not null or c.id = $4 or c.id = any($5::uuid[])
                   or exists (select 1 from replies r where r.conversation_id = c.id and r.project_id = c.project_id))
            ),
            ranked as (
              select *, row_number() over(order by at desc, id) <= 24 or id = any($5::uuid[]) as recent
              from visible
            )
            select c.*, r.conversation_id is not null as unread,
                   exists(select 1 from home_spaces h where h.project_id=c.project_id and h.user_id=$1) as is_personal_home,
                   m.role as role, m.metadata as metadata
            from ranked c
            left join replies r on r.conversation_id = c.id and r.project_id = c.project_id
            left join conversation_messages m on m.id = c.pending and m.conversation_id = c.id
                 and lower(m.role) = 'assistant'
            where c.recent or r.conversation_id is not null or m.id is not null
            order by c.at desc, c.id"),
        &[&user, &key, &whitespace, &params.conversation_id, &included],
    ).await.map_err(|error| {
        tracing::warn!(%error, "unable to load recent chats");
        internal_error("Chat list unavailable")
    })?;
    let items = rows
        .into_iter()
        .filter_map(|row| {
            let unread = row.get::<_, bool>("unread")
                || row.get::<_, Option<&str>>("role").is_some_and(|role| {
                    let metadata: Option<Value> = row.get("metadata");
                    crate::notifications::should_include_inbox_message(
                        role,
                        metadata.as_ref().unwrap_or(&Value::Null),
                    )
                });
            let is_personal_home = row.get("is_personal_home");
            (unread || row.get("recent")).then(|| Shortcut {
                project_id: row.get("project_id"),
                is_personal_home,
                project_name: row.get("name"),
                org_id: if is_personal_home {
                    None
                } else {
                    row.get("org_id")
                },
                conversation_id: row.get("id"),
                title: row.get("title"),
                at: row.get("at"),
                unread,
            })
        })
        .collect();
    Ok(Json(Page { items }))
}

#[cfg(test)]
#[path = "recent_chats_tests.rs"]
mod tests;
