//! An opt-in attached to the job at dispatch, never to a user-supplied prompt or a
//! renewable token. Every model send on this job consumes one reservation, including
//! preflight, retries and helpers. A lost response costs a slot, never a second send.
use crate::{credentials, internal_error, ApiError, AppState};
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    routing::post,
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio_postgres::Transaction;
use uuid::Uuid;

pub(crate) const MODEL: &str = "gpt-6.3-astra";
pub(crate) const GRANT: &str = "CODEX_AGENT_PERSISTENT_ALLOWED";
const MAX_REQUESTS: i32 = 50;
type ApiResult<T> = Result<T, (StatusCode, Json<ApiError>)>;

pub(crate) fn router() -> Router<AppState> {
    Router::new().route("/internal/persistent-model-request/claim", post(claim))
}

pub(crate) async fn enable(tx: &Transaction<'_>, job_id: Uuid) -> ApiResult<()> {
    tx.query_one(
        "update agent_jobs set persistent_model_requests = 0
         where id = $1 and credential_id is not null and engine is null and run_id is not null
           and intent = 'feature' and persistent_model_requests is null returning id",
        &[&job_id],
    )
    .await
    .map_err(|error| internal_error(format!("failed to bind Persistent job: {error}")))?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Claim {
    project_id: Uuid,
    runtime_id: Uuid,
    job_id: Uuid,
    lease_attempt: i32,
    credential_id: Uuid,
    run_id: Uuid,
}

async fn claim(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(request): Json<Claim>,
) -> ApiResult<Json<Value>> {
    credentials::require_proxy_credential_lease_token(&state.config, &headers)?;
    let mut connection = state
        .pool
        .get()
        .await
        .map_err(|error| internal_error(format!("failed to get connection: {error}")))?;
    let tx = connection
        .transaction()
        .await
        .map_err(|error| internal_error(format!("failed to start Persistent claim: {error}")))?;
    // Lock before reading the clock. A concurrent Stop, lease handoff or the
    // fiftieth send might have completed while this request waited for the row.
    let row = tx
        .query_opt(
            "select persistent_model_requests from agent_jobs
         where id = $1 and project_id = $2 and leased_by_runtime_id = $3
           and lease_attempts = $4 and credential_id = $5 and run_id = $6
           and status = 'leased' and engine is null and intent = 'feature'
           and persistent_model_requests is not null for update",
            &[
                &request.job_id,
                &request.project_id,
                &request.runtime_id,
                &request.lease_attempt,
                &request.credential_id,
                &request.run_id,
            ],
        )
        .await
        .map_err(|error| internal_error(format!("failed to lock Persistent job: {error}")))?;
    let Some(row) = row else {
        return Ok(Json(json!({"granted": false, "refused": "ended"})));
    };
    if row.get::<_, i32>(0) >= MAX_REQUESTS {
        return Ok(Json(json!({"granted": false, "refused": "used"})));
    }
    let count = tx
        .execute(
            "update agent_jobs set persistent_model_requests = persistent_model_requests + 1
         where id = $1 and lease_expires_at > clock_timestamp()
           and exists (select 1 from user_credentials
                       where id = agent_jobs.credential_id and revoked_at is null)",
            &[&request.job_id],
        )
        .await
        .map_err(|error| {
            internal_error(format!("failed to reserve Persistent request: {error}"))
        })?;
    tx.commit()
        .await
        .map_err(|error| internal_error(format!("failed to commit Persistent request: {error}")))?;
    Ok(Json(if count == 1 {
        json!({"granted": true})
    } else {
        json!({"granted": false, "refused": "ended"})
    }))
}
