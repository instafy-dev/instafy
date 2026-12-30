//! A space owner can rule out Instafy AI. An allow here never overrides
//! deployment settings, credential checks or the team's credit limits.

use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    routing::{get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use tokio_postgres::Transaction;
use uuid::Uuid;

use crate::{
    auth::{authenticate_request, require_user_session},
    forbidden, internal_error,
    projects::{ensure_project_not_deleted, ensure_project_read_access, load_project_record},
    typed_sql::typed,
    ApiError, AppState,
};

type ApiResult<T> = Result<T, (StatusCode, Json<ApiError>)>;

pub(crate) const DISABLED_CODE: &str = "managed_ai_disabled_for_space";
pub(crate) const DISABLED_MESSAGE: &str =
    "Instafy AI is off for this space. Choose a personal AI connection to continue.";

pub(crate) fn router() -> Router<AppState> {
    Router::new()
        .route("/projects/:project_id/ai-policy", get(read).put(update))
        .route("/internal/managed-ai/authorize", post(authorize_proxy))
}

/// Admissions may run concurrently, but a change must wait for them to
/// commit, even the first time a space gets a policy row. Read the setting
/// in a separate statement so it sees any change we waited for.
async fn lock_policy(tx: &Transaction<'_>, project_id: &Uuid, writing: bool) -> ApiResult<()> {
    let sql = if writing {
        "select pg_advisory_xact_lock(hashtextextended($1, 0))"
    } else {
        "select pg_advisory_xact_lock_shared(hashtextextended($1, 0))"
    };
    let key = format!("project-ai-policy:{project_id}");
    tx.query_typed_one(sql, typed![&key])
        .await
        .map_err(|error| internal_error(format!("failed to lock space AI policy: {error}")))?;
    Ok(())
}

pub(crate) async fn allows_managed_ai(tx: &Transaction<'_>, project_id: &Uuid) -> ApiResult<bool> {
    lock_policy(tx, project_id, false).await?;
    let row = tx
        .query_typed_opt(
            "select allow_managed_ai from project_ai_policies where project_id = $1",
            typed![project_id],
        )
        .await
        .map_err(|error| internal_error(format!("failed to read space AI policy: {error}")))?;
    Ok(row.is_none_or(|row| row.get("allow_managed_ai")))
}

pub(crate) async fn require_managed_ai(tx: &Transaction<'_>, project_id: &Uuid) -> ApiResult<()> {
    if !allows_managed_ai(tx, project_id).await? {
        return Err(disabled());
    }
    Ok(())
}

pub(crate) fn disabled() -> (StatusCode, Json<ApiError>) {
    (
        StatusCode::FORBIDDEN,
        Json(ApiError {
            message: DISABLED_MESSAGE.into(),
            code: Some(DISABLED_CODE.into()),
            details: None,
        }),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProxyRequest {
    project_id: Uuid,
}

/// A signed proxy token or a cached credential can outlive a policy change.
/// Read the project and its setting together on every request. The proxy
/// supplies the project from the verified token, never the model payload.
async fn authorize_proxy(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(request): Json<ProxyRequest>,
) -> ApiResult<StatusCode> {
    crate::credentials::require_proxy_credential_lease_token(&state.config, &headers)?;
    let db = state
        .pool
        .get()
        .await
        .map_err(|error| internal_error(format!("failed to get connection: {error}")))?;
    let row = db
        .query_typed_opt(
            "select coalesce(policy.allow_managed_ai, true)
             from projects p
             left join project_ai_policies policy on policy.project_id = p.id
             where p.id = $1 and p.status <> 'deleted'",
            typed![&request.project_id],
        )
        .await
        .map_err(|error| internal_error(format!("failed to read space AI policy: {error}")))?
        .ok_or_else(|| crate::not_found("project not found"))?;
    if !row.get::<_, bool>(0) {
        return Err(disabled());
    }
    Ok(StatusCode::NO_CONTENT)
}

/// Hold the exclusive policy lock here. Lease admission can already hold
/// a job lock before it asks for the policy, so never lock job rows here.
async fn ensure_no_managed_lease(tx: &Transaction<'_>, project_id: &Uuid) -> ApiResult<()> {
    let active: bool = tx
        .query_typed_one(
            concat!(
                "select exists (
                     select 1 from agent_jobs aj
                     where aj.project_id = $1 and aj.status = 'leased'
                       and aj.lease_expires_at > statement_timestamp() and ",
                crate::agent::platform_ai_job!("aj"),
                ")"
            ),
            typed![project_id],
        )
        .await
        .map_err(|error| internal_error(format!("failed to check active AI turns: {error}")))?
        .get(0);
    if active {
        return Err((
            StatusCode::CONFLICT,
            Json(ApiError::new(
                "Wait for active Instafy AI turns to finish or stop them before turning off Instafy AI for this space.",
            )),
        ));
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PolicyUpdate {
    allow_managed_ai: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Policy {
    project_id: Uuid,
    allow_managed_ai: bool,
    can_edit: bool,
}

async fn read(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<Uuid>,
) -> ApiResult<Json<Policy>> {
    policy(&state, &headers, project_id, None).await
}

async fn update(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<Uuid>,
    Json(update): Json<PolicyUpdate>,
) -> ApiResult<Json<Policy>> {
    policy(&state, &headers, project_id, Some(update)).await
}

async fn policy(
    state: &AppState,
    headers: &HeaderMap,
    project_id: Uuid,
    update: Option<PolicyUpdate>,
) -> ApiResult<Json<Policy>> {
    let context = authenticate_request(&state.config, headers).await?;
    let user_id = require_user_session(&context)?;
    let mut db = state
        .pool
        .get()
        .await
        .map_err(|error| internal_error(format!("failed to get connection: {error}")))?;
    let tx = db
        .transaction()
        .await
        .map_err(|error| internal_error(format!("failed to start transaction: {error}")))?;

    if update.is_some() {
        // Keep ownership and deletion status stable through the write.
        ensure_project_not_deleted(&tx, &project_id, true, StatusCode::NOT_FOUND).await?;
    }
    let project = load_project_record(&tx, &project_id).await?;
    ensure_project_read_access(&tx, &project, &context, None).await?;
    let can_edit = project.owner_user_id == Some(user_id);
    let allow_managed_ai = if let Some(update) = update {
        if !can_edit {
            return Err(forbidden("Only the space owner can change its AI policy."));
        }
        lock_policy(&tx, &project_id, true).await?;
        if !update.allow_managed_ai {
            ensure_no_managed_lease(&tx, &project_id).await?;
        }
        tx.execute_typed(
            "insert into project_ai_policies (project_id, allow_managed_ai)
             values ($1, $2)
             on conflict (project_id) do update set allow_managed_ai = excluded.allow_managed_ai",
            typed![&project_id, &update.allow_managed_ai],
        )
        .await
        .map_err(|error| internal_error(format!("failed to save space AI policy: {error}")))?;
        tx.commit().await.map_err(|error| {
            internal_error(format!("failed to commit space AI policy: {error}"))
        })?;
        update.allow_managed_ai
    } else {
        allows_managed_ai(&tx, &project_id).await?
    };
    Ok(Json(Policy {
        project_id,
        allow_managed_ai,
        can_edit,
    }))
}

#[cfg(test)]
mod tests;
