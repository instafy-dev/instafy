//! Home is an account's shortcut to one ordinary private chat. Neither the
//! shortcut nor the title confers permission to read another space.
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    routing::get,
    Json, Router,
};
use serde::{Deserialize, Serialize};
use tokio_postgres::Transaction;
use uuid::Uuid;

use crate::{
    auth::{authenticate_request, require_user_session, RequestContext},
    database_unavailable, forbidden,
    projects::{ensure_project_write_access, load_project_record},
    recommendations::{conversation_event_payload, create_private_root, validate_private_root},
    ApiError, AppState,
};

type Error = (StatusCode, Json<ApiError>);

pub(crate) fn router() -> Router<AppState> {
    Router::new().route("/me/home", get(get_home).post(open_home))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OpenHome {
    user_id: Uuid,
    project_id: Uuid,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Home {
    user_id: Uuid,
    project_id: Uuid,
    conversation_id: Uuid,
}

#[derive(Serialize)]
struct Selection {
    home: Option<Home>,
}

fn storage(error: impl std::fmt::Display) -> Error {
    database_unavailable("Home chat", error)
}

async fn require_host(
    tx: &Transaction<'_>,
    context: &RequestContext,
    user_id: Uuid,
    project_id: Uuid,
) -> Result<(), Error> {
    crate::space_connections::owned_project(tx, user_id, project_id).await?;
    let project = load_project_record(tx, &project_id).await?;
    ensure_project_write_access(tx, &project, context, None).await?;
    Ok(())
}

async fn current_home(
    tx: &Transaction<'_>,
    context: &RequestContext,
    user_id: Uuid,
) -> Result<Option<Home>, Error> {
    let Some(row) = tx.query_opt(
        "select c.project_id, c.id from home_chats h join conversations c on c.id=h.conversation_id
         where h.user_id=$1 and c.thread_kind is distinct from 'automation'
           and not public.is_internal_conversation(c.id)",
        &[&user_id],
    ).await.map_err(storage)? else {
        return Ok(None);
    };
    let project_id = row.get("project_id");
    let conversation_id = row.get("id");
    // A changed audience, archived chat or lost space is not a request to
    // restore or adopt it. Only a new explicit open may replace the shortcut.
    let check = async {
        require_host(tx, context, user_id, project_id).await?;
        validate_private_root(tx, &project_id, &user_id, &conversation_id).await
    }
    .await;
    match check {
        Ok(chat) if chat.is_active_for(user_id) => Ok(Some(Home {
            user_id,
            project_id,
            conversation_id,
        })),
        Ok(_) | Err((StatusCode::FORBIDDEN | StatusCode::NOT_FOUND | StatusCode::CONFLICT, _)) => {
            Ok(None)
        }
        Err(error) => Err(error),
    }
}

async fn get_home(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<([(axum::http::HeaderName, &'static str); 1], Json<Selection>), Error> {
    let context = authenticate_request(&state.config, &headers).await?;
    let user_id = require_user_session(&context)?;
    let mut db = state.pool.get().await.map_err(storage)?;
    let tx = db.transaction().await.map_err(storage)?;
    let home = current_home(&tx, &context, user_id).await?;
    tx.commit().await.map_err(storage)?;
    Ok((
        [(axum::http::header::CACHE_CONTROL, "no-store")],
        Json(Selection { home }),
    ))
}

async fn open_home(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<OpenHome>,
) -> Result<Json<Home>, Error> {
    let context = authenticate_request(&state.config, &headers).await?;
    let user_id = require_user_session(&context)?;
    if user_id != body.user_id {
        return Err(forbidden("The selected account has changed"));
    }
    let mut db = state.pool.get().await.map_err(storage)?;
    let tx = db.transaction().await.map_err(storage)?;
    // Serialize first opens, including from separate tabs or devices.
    tx.query_one(
        "select pg_advisory_xact_lock(hashtextextended('home-chat:' || $1::uuid::text,0))",
        &[&user_id],
    )
    .await
    .map_err(storage)?;
    if let Some(home) = current_home(&tx, &context, user_id).await? {
        if home.project_id != body.project_id {
            return Err((
                StatusCode::CONFLICT,
                Json(ApiError::new("Home chat already has a space")),
            ));
        }
        tx.commit().await.map_err(storage)?;
        return Ok(Json(home));
    }
    let project_id = body.project_id;
    require_host(&tx, &context, user_id, project_id).await?;
    let conversation_id = create_private_root(&tx, &project_id, &user_id, "Home").await?;
    tx.execute(
        "insert into home_chats(user_id,conversation_id) values($1,$2)
         on conflict(user_id) do update set conversation_id=excluded.conversation_id",
        &[&user_id, &conversation_id],
    )
    .await
    .map_err(storage)?;
    let payload = conversation_event_payload(&tx, &conversation_id).await?;
    tx.commit().await.map_err(storage)?;
    crate::publish_controller_event_with_conversation(
        &state.events,
        "conversation.created",
        Some(project_id),
        None,
        Some(conversation_id),
        None,
        None,
        payload,
    );
    Ok(Json(Home {
        user_id,
        project_id,
        conversation_id,
    }))
}
