//! Home owns one ordinary personal project per account. Its default private
//! chat can be replaced without losing the space or granting any new access.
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
    projects::{
        check_org_capacity, ensure_project_write_access, insert_org_project, load_project_record,
        upsert_org, OrgUpsertOutcome,
    },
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
    // Older clients explicitly choose a host. Never redirect such a request
    // into a different project with different files and billing.
    project_id: Option<Uuid>,
    #[serde(default)]
    confirm_last_slot: bool,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
struct Home {
    user_id: Uuid,
    project_id: Uuid,
    conversation_id: Uuid,
    is_personal_home: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Selection {
    home: Option<Home>,
    personal_space: bool,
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
    let Some(row) = tx
        .query_opt(
            "select c.project_id, c.id, exists (
             select 1 from home_spaces s where s.user_id=h.user_id and s.project_id=c.project_id
         ) as personal
         from home_chats h join conversations c on c.id=h.conversation_id
         where h.user_id=$1 and c.thread_kind is distinct from 'automation'
           and not public.is_internal_conversation(c.id)",
            &[&user_id],
        )
        .await
        .map_err(storage)?
    else {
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
            is_personal_home: row.get("personal"),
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
        Json(Selection {
            home,
            personal_space: true,
        }),
    ))
}

// Called only under the caller's per-account Home lock. Never resolve a
// project or billing owner by a display name or a client-supplied slug.
async fn personal_project(
    tx: &Transaction<'_>,
    user_id: Uuid,
    org_limit: i64,
    confirm_last_slot: bool,
) -> Result<Uuid, Error> {
    let existing = tx
        .query_opt(
            "select s.project_id, s.org_id, p.status, p.org_id = s.org_id as same_org
         from home_spaces s join projects p on p.id=s.project_id
         where s.user_id=$1 for update of s, p",
            &[&user_id],
        )
        .await
        .map_err(storage)?;
    let org_id = if let Some(row) = existing {
        if row.get::<_, Option<bool>>("same_org") != Some(true) {
            return Err(forbidden("Home space is no longer available"));
        }
        if row.get::<_, &str>("status") != "deleted" {
            return Ok(row.get("project_id"));
        }
        // A space deletion tombstones the project. Reuse its billing scope
        // without reviving any of its content, connections or schedules.
        row.get("org_id")
    } else {
        if check_org_capacity(tx, user_id, org_limit).await? == Some(1) && !confirm_last_slot {
            return Err((
                StatusCode::CONFLICT,
                Json(ApiError::with_details(
                    "Home would use the last organization slot",
                    "home_last_organization_slot",
                    serde_json::json!({"limit": org_limit}),
                )),
            ));
        }
        let slug = format!("home-{}", Uuid::new_v4().simple());
        match upsert_org(tx, &slug, "Home", Some(user_id)).await? {
            OrgUpsertOutcome::Created(id, _) => id,
            _ => return Err(storage("could not allocate personal space")),
        }
    };
    let project_id =
        insert_org_project(tx, org_id, Some(user_id), None, "customer", Some("Home")).await?;
    tx.execute(
        "insert into home_spaces(user_id, project_id, org_id) values ($1,$2,$3)
         on conflict(user_id) do update set project_id=excluded.project_id",
        &[&user_id, &project_id, &org_id],
    )
    .await
    .map_err(storage)?;
    Ok(project_id)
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
    let current = current_home(&tx, &context, user_id).await?;
    if let Some(home) = current.as_ref().filter(|home| {
        body.project_id
            .map_or(home.is_personal_home, |id| id == home.project_id)
    }) {
        tx.commit().await.map_err(storage)?;
        return Ok(Json(*home));
    }
    let (project_id, is_personal_home) = if let Some(project_id) = body.project_id {
        let personal = tx
            .query_opt(
                "select project_id from home_spaces where user_id=$1",
                &[&user_id],
            )
            .await
            .map_err(storage)?
            .map(|row| row.get::<_, Uuid>(0));
        if current.is_some() || personal.is_some_and(|id| id != project_id) {
            return Err((
                StatusCode::CONFLICT,
                Json(ApiError::new("Home chat already has a space")),
            ));
        }
        (project_id, personal.is_some())
    } else {
        (
            personal_project(
                &tx,
                user_id,
                state.config.max_orgs_per_user,
                body.confirm_last_slot,
            )
            .await?,
            true,
        )
    };
    require_host(&tx, &context, user_id, project_id).await?;
    let title = if is_personal_home { "General" } else { "Home" };
    let conversation_id = create_private_root(&tx, &project_id, &user_id, title).await?;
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
        is_personal_home,
    }))
}
