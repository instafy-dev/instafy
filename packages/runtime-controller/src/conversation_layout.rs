//! Personal, portable chat views. Reading a layout never grants access to the
//! named files or previews. They must be opened through the usual readers.
use std::collections::HashSet;
use std::sync::LazyLock;

use axum::extract::{rejection::JsonRejection, DefaultBodyLimit, Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::routing::get;
use axum::{Json, Router};
use regex::Regex;
use serde::{Deserialize, Serialize};
use tokio_postgres::types::Json as PgJson;
use uuid::Uuid;

use crate::auth::{authenticate_request, require_user_session};
use crate::{bad_request, errors::forbidden, internal_error, ApiError, AppState};

type Error = (StatusCode, Json<ApiError>);

pub(crate) fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/conversations/:conversation_id/layout",
            get(read).put(write),
        )
        .layer(DefaultBodyLimit::max(128_000))
        .layer(axum::middleware::map_response(
            |mut response: axum::response::Response| async move {
                response.headers_mut().insert(
                    header::CACHE_CONTROL,
                    axum::http::HeaderValue::from_static("no-store"),
                );
                response
            },
        ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Scope {
    expected_project_id: Uuid,
    expected_user_id: Uuid,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Change {
    // Omission must never be treated as an explicit create or clear.
    #[serde(deserialize_with = "Option::deserialize")]
    base_revision: Option<Uuid>,
    #[serde(deserialize_with = "Option::deserialize")]
    layout: Option<Layout>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Layout {
    schema_version: u8,
    files: Vec<String>,
    preview_ids: Vec<String>,
    active_id: String,
    #[serde(deserialize_with = "Option::deserialize")]
    resource_id: Option<String>,
    context: Context,
}

#[derive(Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Context {
    Auto,
    None,
    Paused,
}

#[derive(Serialize)]
struct Snapshot {
    revision: Option<Uuid>,
    layout: Option<Layout>,
}

// Keep in sync with Studio's isArtifactPath. No URLs, hidden workspace
// metadata, traversal, credentials or invisible controls in a portable path.
fn file_path(path: &str) -> bool {
    static UNSAFE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)[\\:?#\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|(?:^|/)(?:\.env|id_rsa|id_ed25519|id_ecdsa|\.(?:npmrc|pypirc|netrc|credentials\.json)$|\.git\.instafy-hidden-|(?:\.{1,2}|\.(?:git|instafy|bind)[. ]*)(?:/|$))|\.(?:pem|key)$")
            .expect("static layout file exclusions")
    });
    path.len() <= 1024
        && path == path.trim()
        && !path.split('/').any(str::is_empty)
        && !UNSAFE.is_match(path)
}

impl Layout {
    fn valid(&self) -> bool {
        if self.schema_version != 1 || self.files.len() > 30 || self.preview_ids.len() > 10 {
            return false;
        }
        let mut ids = HashSet::new();
        for path in &self.files {
            if !file_path(path) || !ids.insert(format!("file:{path}")) {
                return false;
            }
        }
        for id in &self.preview_ids {
            if !Uuid::parse_str(id).is_ok_and(|uuid| uuid.to_string() == *id)
                || !ids.insert(format!("preview:{id}"))
            {
                return false;
            }
        }
        let resource = self.resource_id.as_ref();
        resource.is_none_or(|id| ids.contains(id))
            && (self.active_id == "chat" || resource == Some(&self.active_id))
            && (self.context != Context::Auto || resource.is_some())
            && (self.context == Context::Paused || !ids.is_empty())
    }
}

async fn read(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
    Query(scope): Query<Scope>,
) -> Result<Json<Snapshot>, Error> {
    request(state, headers, id, scope, None).await
}

async fn write(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
    Query(scope): Query<Scope>,
    body: Result<Json<Change>, JsonRejection>,
) -> Result<Json<Snapshot>, Error> {
    let Json(change) = body.map_err(|_| bad_request("Invalid chat layout"))?;
    if change.layout.as_ref().is_some_and(|layout| !layout.valid()) {
        return Err(bad_request("Invalid chat layout"));
    }
    request(state, headers, id, scope, Some(change)).await
}

// Match the current conversation and every parent against the signed-in
// reader in the same statement snapshot as the read or conditional write.
// A broken, cyclic or excessively deep thread has no reachable root.
const ACCESS: &str = "
    with recursive chain as (
        select id, parent_conversation_id, metadata, 0 as depth
          from conversations where id = $1 and project_id = $3
        union all
        select p.id, p.parent_conversation_id, p.metadata, c.depth + 1
          from conversations p join chain c on p.id = c.parent_conversation_id
         where p.project_id = $3 and c.depth < 64
    ), allowed as materialized (
        select 1 where exists(select 1 from chain where parent_conversation_id is null)
           and not exists(
             select 1 from chain
              where not notification_conversation_authorized(id, $2)
                 or lower(btrim(coalesce(metadata -> $4::text ->> 'status',
                                         metadata ->> $4::text, ''), $5)) in ('hidden','deleted')
           )
    )";

const READ: &str = "
    select l.revision, l.layout from allowed
    left join conversation_layouts l on l.conversation_id = $1 and l.owner_user_id = $2";

// Never upsert a stale update into a missing row. Keep a revision even on
// clear, so a delayed first write from another device cannot reopen views.
const WRITE: &str = ",
    created as (
        insert into conversation_layouts(conversation_id,owner_user_id,layout)
        select $1, $2, $7 from allowed where $6::uuid is null
        on conflict do nothing returning revision, layout
    ), changed as (
        update conversation_layouts set layout = $7, revision = gen_random_uuid(), updated_at = now()
          from allowed
         where conversation_id = $1 and owner_user_id = $2 and revision = $6
        returning revision, layout
    )
    select revision, layout from allowed left join
        (select * from created union all select * from changed) saved on true";

async fn request(
    state: AppState,
    headers: HeaderMap,
    id: Uuid,
    scope: Scope,
    change: Option<Change>,
) -> Result<Json<Snapshot>, Error> {
    let context = authenticate_request(&state.config, &headers).await?;
    let user = require_user_session(&context)?;
    if user != scope.expected_user_id {
        return Err(forbidden("Chat session changed"));
    }
    let connection = state
        .pool
        .get()
        .await
        .map_err(|_| internal_error("Chat layout unavailable"))?;
    let key = format!("instafy_conversation_lifecycle_v1_{user}");
    let whitespace = crate::message_search::LIFECYCLE_WHITESPACE;
    let project = scope.expected_project_id;
    let row = if let Some(change) = &change {
        let layout = change.layout.as_ref().map(PgJson);
        connection
            .query_opt(
                &format!("{ACCESS}{WRITE}"),
                &[
                    &id,
                    &user,
                    &project,
                    &key,
                    &whitespace,
                    &change.base_revision,
                    &layout,
                ],
            )
            .await
    } else {
        connection
            .query_opt(
                &format!("{ACCESS}{READ}"),
                &[&id, &user, &project, &key, &whitespace],
            )
            .await
    }
    .map_err(|_| internal_error("Chat layout unavailable"))?
    .ok_or_else(|| {
        // A missing route on an older controller must not erase a local layout.
        (
            StatusCode::NOT_FOUND,
            Json(ApiError {
                code: Some("conversation_layout_unavailable".into()),
                ..ApiError::new("Conversation not found")
            }),
        )
    })?;
    let revision: Option<Uuid> = row.get("revision");
    if change.is_some() && revision.is_none() {
        return Err((
            StatusCode::CONFLICT,
            Json(ApiError::new("Chat layout changed on another device")),
        ));
    }
    let layout = row
        .try_get::<_, Option<PgJson<Layout>>>("layout")
        .map_err(|_| internal_error("Unsupported chat layout"))?
        .map(|value| value.0);
    if layout.as_ref().is_some_and(|value| !value.valid()) {
        return Err(internal_error("Unsupported chat layout"));
    }
    Ok(Json(Snapshot { revision, layout }))
}

#[cfg(test)]
#[path = "conversation_layout_tests.rs"]
mod tests;
