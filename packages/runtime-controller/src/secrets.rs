use std::str::FromStr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

#[cfg(test)]
#[path = "secrets_initialization_tests.rs"]
mod initialization_tests;

use axum::extract::{Path as AxumPath, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, patch, post};
use axum::{Extension, Json, Router};
use chrono::{DateTime, Utc};
use runtime_contracts::proxy_route::is_proxy_route_env_key;
use serde::{Deserialize, Serialize};
use serde_json::{Map as JsonMap, Value as JsonValue};
use tokio_postgres::error::SqlState;
use tokio_postgres::types::Json as PgJson;
use uuid::Uuid;

use crate::active_job_auth::{
    authorize_active_job_if_scoped, ActiveJobAuthorization, ActiveJobProjectAccess,
};
use crate::agent::{
    ensure_agent_token_matches_runtime_lease_for_job, extract_agent_token,
    verify_agent_token_with_scopes,
};
use crate::auth::authenticate_request;
use crate::claude_material::{
    claude_credential_refused, is_claude_secret_value, is_refused_secret, is_reserved_secret_name,
};
use crate::config::PgPool;
use crate::credential_keys::CredentialKeyRing;
use crate::model_defaults::{resolve_agent_model_for_provider, DEFAULT_MANAGED_AI_PROVIDER_ID};
use crate::projects::load_project_record;
use crate::typed_sql::typed;
use crate::{
    bad_request, ensure_project_access, ensure_project_write_access, internal_error, not_found,
    unauthorized, ApiError, AppState,
};

/// The job secret that carries the managed chat reasoning effort to the
/// runtime (see `apply_managed_ai_env_overrides`).
const MANAGED_AI_REASONING_EFFORT_ENV: &str = "CODEX_MANAGED_AI_REASONING_EFFORT";

/// The error code of the 400 that refuses a value under one of the proxy
/// route's names (`runtime_contracts::proxy_route`).
const PROXY_ROUTE_NAME_REFUSED_CODE: &str = "proxy_route_name_reserved";

const SECRET_NAME_MAX_LEN: usize = 64;
const SECRET_DESCRIPTION_MAX_LEN: usize = 800;
const SECRET_VALUE_MAX_LEN: usize = 16_384;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectSecretListItem {
    id: String,
    name: String,
    description: Option<String>,
    agent_ids: Vec<String>,
    agent_handles: Vec<String>,
    last_used_at: Option<String>,
    revoked_at: Option<String>,
    created_at: String,
    updated_at: String,
    /// Present, and true, only for a secret the credential guard refuses: its
    /// name is reserved or its value is a Claude sign-in. Such a secret is
    /// never delivered, and Studio asks for it to be removed.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    refused: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateProjectSecretBody {
    name: String,
    value: String,
    description: Option<String>,
    #[serde(default)]
    agent_handles: Vec<String>,
    #[serde(default)]
    agent_ids: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CreateProjectSecretResponse {
    id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateProjectSecretBody {
    description: Option<Option<String>>,
    value: Option<String>,
    #[serde(default)]
    agent_handles: Option<Vec<String>>,
    #[serde(default)]
    agent_ids: Option<Vec<String>>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RevokeProjectSecretResponse {
    ok: bool,
}

#[derive(Debug, Deserialize)]
struct AgentSecretsRequest {
    #[serde(rename = "job_id", alias = "jobId")]
    job_id: String,
    #[serde(default)]
    touch: Option<bool>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AgentSecretInventoryItem {
    name: String,
    description: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AgentSecretsResponse {
    env: JsonValue,
    inventory: Vec<AgentSecretInventoryItem>,
    runtime_settings: runtime_contracts::multi_agent::AgentRuntimeSettings,
    research_budget_token: Option<String>,
}

pub(crate) fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/projects/:project_id/secrets",
            get(list_project_secrets).post(create_project_secret),
        )
        .route(
            "/projects/:project_id/secrets/:secret_id",
            patch(update_project_secret).delete(revoke_project_secret),
        )
        .route("/agent/secrets", post(agent_secrets))
        .layer(Extension(SecretTablesFound::default()))
}

/// Whether this controller has found the secret tables in the database. The
/// migrations 20261225153204 to 20261225153208 make them, and for one release a
/// controller that starts before those ran still makes them itself. Once it has
/// found them, no request looks again.
#[derive(Clone, Default)]
struct SecretTablesFound(Arc<AtomicBool>);

fn normalize_secret_name(input: &str) -> Result<String, (StatusCode, Json<ApiError>)> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err(bad_request("name is required"));
    }
    if trimmed.len() > SECRET_NAME_MAX_LEN {
        return Err(bad_request(format!(
            "name is too long (max {SECRET_NAME_MAX_LEN} chars)"
        )));
    }
    let normalized = trimmed.replace([' ', '-'], "_").to_ascii_uppercase();
    let bytes = normalized.as_bytes();
    let first = *bytes
        .first()
        .ok_or_else(|| bad_request("name is required"))?;
    if !(b'A'..=b'Z').contains(&first) {
        return Err(bad_request("name must start with a letter (A-Z)"));
    }
    for &byte in bytes {
        let ok = (b'A'..=b'Z').contains(&byte) || (b'0'..=b'9').contains(&byte) || byte == b'_';
        if !ok {
            return Err(bad_request(
                "name must contain only letters, numbers, or '_'",
            ));
        }
    }
    Ok(normalized)
}

fn normalize_optional_description(
    value: Option<String>,
) -> Result<Option<String>, (StatusCode, Json<ApiError>)> {
    let normalized = value
        .map(|entry| entry.trim().to_string())
        .filter(|entry| !entry.is_empty());
    if let Some(ref description) = normalized {
        if description.len() > SECRET_DESCRIPTION_MAX_LEN {
            return Err(bad_request(format!(
                "description is too long (max {SECRET_DESCRIPTION_MAX_LEN} chars)"
            )));
        }
    }
    Ok(normalized)
}

fn normalize_secret_value(value: &str) -> Result<String, (StatusCode, Json<ApiError>)> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(bad_request("value is required"));
    }
    if trimmed.len() > SECRET_VALUE_MAX_LEN {
        return Err(bad_request(format!(
            "value is too long (max {SECRET_VALUE_MAX_LEN} chars)"
        )));
    }
    Ok(trimmed.to_string())
}

/// Whether the credential guard refuses a stored secret, judged as
/// `agent_secrets` judges it. The value is opened here, inside the controller,
/// and never returned. A row no configured key opens, or whose value is not
/// UTF-8, is judged by its name alone and logged by its id.
fn stored_secret_is_refused(
    keys: Option<&CredentialKeyRing>,
    secret_id: Uuid,
    name: &str,
    nonce_b64: &str,
    ciphertext_b64: &str,
) -> bool {
    if is_reserved_secret_name(name) {
        return true;
    }
    let Some(keys) = keys else {
        return false;
    };
    let value = keys
        .open(nonce_b64, ciphertext_b64)
        .ok()
        .and_then(|plaintext| String::from_utf8(plaintext).ok());
    if value.is_none() {
        tracing::warn!(
            %secret_id,
            "could not read a project secret to check it for a Claude sign-in"
        );
    }
    is_refused_secret(name, value.as_deref())
}

/// Whether a project secret's name is one of the proxy route's
/// (`runtime_contracts::proxy_route`) once `normalize_secret_name` has trimmed
/// it, turned its spaces and hyphens into `_` and upper-cased it. A turn's
/// model traffic and its proxy grant go wherever those variables point, so no
/// value is saved under one of these names and a secret stored under one
/// earlier is never delivered.
fn is_proxy_route_secret_name(name: &str) -> bool {
    let key = name.trim().replace([' ', '-'], "_");
    is_proxy_route_env_key(&key)
        || key.eq_ignore_ascii_case(crate::persistent::GRANT)
        || key.eq_ignore_ascii_case(crate::automations::subscription::GRANT)
}

/// The 400 that refuses a value under one of the proxy route's names, which it
/// names as `normalize_secret_name` writes it.
fn proxy_route_name_refused(name: &str) -> (StatusCode, Json<ApiError>) {
    let name = name.trim().replace([' ', '-'], "_").to_ascii_uppercase();
    (
        StatusCode::BAD_REQUEST,
        Json(ApiError {
            message: format!(
                "{name} is reserved: Instafy uses it in every turn to send the AI's requests \
                 through Instafy. Save your value under another name, such as APP_{name}."
            ),
            code: Some(PROXY_ROUTE_NAME_REFUSED_CODE.to_string()),
            details: None,
        }),
    )
}

/// Opens a secret granted to a job, or gives `None` for one that is never
/// delivered: one named after the proxy route, or one the credential guard
/// refuses, which is a reserved name or a value that is Claude sign-in
/// material. Either name is skipped before anything is decrypted. A skipped
/// secret is logged by its id and name only.
fn open_deliverable_secret(
    keys: &CredentialKeyRing,
    secret_id: Uuid,
    name: &str,
    nonce_b64: &str,
    ciphertext_b64: &str,
) -> Result<Option<String>, (StatusCode, Json<ApiError>)> {
    if is_proxy_route_secret_name(name) {
        tracing::debug!(
            %secret_id,
            secret_name = %name,
            "not delivering a project secret named after the proxy route"
        );
        return Ok(None);
    }
    if !is_reserved_secret_name(name) {
        let plaintext = keys.open(nonce_b64, ciphertext_b64).map_err(|error| {
            internal_error(format!("failed to decrypt secret payload: {error}"))
        })?;
        let value = String::from_utf8(plaintext)
            .map_err(|_| internal_error("secret payload must be utf-8"))?;
        if !is_claude_secret_value(&value) {
            return Ok(Some(value));
        }
    }
    tracing::warn!(
        %secret_id,
        secret_name = %name,
        "not delivering a project secret that holds a Claude sign-in"
    );
    Ok(None)
}

async fn ensure_project_secrets_table(
    connection: &impl tokio_postgres::GenericClient,
) -> anyhow::Result<()> {
    connection
        .batch_execute(
            "
            create table if not exists project_secrets (
              id uuid primary key,
              project_id uuid not null,
              user_id uuid not null,
              name text not null,
              description text,
              nonce_b64 text not null,
              ciphertext_b64 text not null,
              last_used_at timestamptz,
              revoked_at timestamptz,
              created_at timestamptz not null default now(),
              updated_at timestamptz not null default now()
            );

            -- Acquire the strongest relation lock before CREATE INDEX's weaker
            -- lock, so concurrent readers can finish writing without an upgrade cycle.
            alter table project_secrets enable row level security;
            revoke all privileges on table project_secrets from anon, authenticated;

            create unique index if not exists project_secrets_unique
              on project_secrets (project_id, user_id, name)
              where revoked_at is null;

            create unique index if not exists project_secrets_unique_project
              on project_secrets (project_id, name)
              where revoked_at is null;
            ",
        )
        .await?;
    Ok(())
}

async fn ensure_project_secret_grants_table(
    connection: &impl tokio_postgres::GenericClient,
) -> anyhow::Result<()> {
    connection
        .batch_execute(
            "
            create table if not exists project_secret_agent_grants (
              secret_id uuid not null references project_secrets(id) on delete cascade,
              agent_id uuid not null references user_agents(id) on delete cascade,
              created_at timestamptz not null default now(),
              primary key (secret_id, agent_id)
            );

            alter table project_secret_agent_grants enable row level security;
            revoke all privileges on table project_secret_agent_grants from anon, authenticated;
            ",
        )
        .await?;
    Ok(())
}

async fn ensure_project_secret_handle_grants_table(
    connection: &impl tokio_postgres::GenericClient,
) -> anyhow::Result<()> {
    connection
        .batch_execute(
            "
            create table if not exists project_secret_agent_handle_grants (
              secret_id uuid not null references project_secrets(id) on delete cascade,
              agent_handle text not null,
              created_at timestamptz not null default now(),
              primary key (secret_id, agent_handle)
            );

            alter table project_secret_agent_handle_grants enable row level security;
            revoke all privileges on table project_secret_agent_handle_grants from anon, authenticated;
            ",
        )
        .await?;
    Ok(())
}

pub(crate) async fn create_secret_tables(
    transaction: &tokio_postgres::Transaction<'_>,
) -> anyhow::Result<()> {
    ensure_project_secrets_table(transaction).await?;
    ensure_project_secret_grants_table(transaction).await?;
    ensure_project_secret_handle_grants_table(transaction).await?;
    Ok(())
}

async fn lock_secret_table_initialization(
    transaction: &tokio_postgres::Transaction<'_>,
) -> anyhow::Result<()> {
    transaction
        .query_one(
            "select pg_advisory_xact_lock(hashtextextended('instafy:secret-tables', 0))",
            &[],
        )
        .await?;
    Ok(())
}

async fn ensure_secret_tables_once_for_agents(
    pool: &PgPool,
    found: &SecretTablesFound,
) -> anyhow::Result<()> {
    if found.0.load(Ordering::Acquire) {
        return Ok(());
    }
    ensure_secret_tables(pool).await?;
    found.0.store(true, Ordering::Release);
    Ok(())
}

pub(crate) async fn ensure_secret_tables(pool: &PgPool) -> anyhow::Result<()> {
    let mut connection = pool.get().await?;
    let transaction = connection.transaction().await?;
    create_missing_secret_tables(&transaction).await?;
    transaction.commit().await?;
    Ok(())
}

async fn secret_tables_exist(
    transaction: &tokio_postgres::Transaction<'_>,
) -> anyhow::Result<bool> {
    // Scan the catalog: a table-free to_regclass lookup can retain negative
    // relation-cache entries after waiting for another initializer to commit.
    Ok(transaction
        .query_one(
            "select count(*) = 3 from pg_class
             where relname in ('project_secrets', 'project_secret_agent_grants',
                               'project_secret_agent_handle_grants')
               and relkind in ('r', 'p') and pg_table_is_visible(oid)",
            &[],
        )
        .await?
        .get(0))
}

/// Makes the secret tables unless they are there. Returns whether they were.
async fn create_missing_secret_tables(
    transaction: &tokio_postgres::Transaction<'_>,
) -> anyhow::Result<bool> {
    if secret_tables_exist(transaction).await? {
        return Ok(true);
    }
    lock_secret_table_initialization(transaction).await?;
    // Another first request may have committed the schema while we waited.
    if secret_tables_exist(transaction).await? {
        return Ok(true);
    }
    tracing::warn!(
        "the project secrets tables are not migrated yet \
         (20261225153204 to 20261225153208): making them"
    );
    create_secret_tables(transaction).await?;
    Ok(false)
}

/// Called after project authorization and before any secret query. An undefined
/// table aborts PostgreSQL's transaction, so creating it on another connection
/// cannot make a retry in that transaction work. Initialize atomically here,
/// without a look at the catalog on every request once the tables exist.
async fn ensure_secret_tables_for_request(
    transaction: &tokio_postgres::Transaction<'_>,
    found: &SecretTablesFound,
) -> Result<(), (StatusCode, Json<ApiError>)> {
    if found.0.load(Ordering::Acquire) {
        return Ok(());
    }
    // Tables made here are gone again if this request rolls back, so only ones
    // that were there already count as found.
    if create_missing_secret_tables(transaction)
        .await
        .map_err(|error| internal_error(format!("failed to initialize secret tables: {error}")))?
    {
        found.0.store(true, Ordering::Release);
    }
    Ok(())
}

fn normalize_agent_handles(values: &[String]) -> Result<Vec<String>, (StatusCode, Json<ApiError>)> {
    let mut out: Vec<String> = Vec::new();
    for raw in values {
        let trimmed = raw.trim().trim_start_matches('@').trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.len() > 32 {
            return Err(bad_request("agentHandles entries are too long"));
        }
        let normalized = trimmed.to_ascii_lowercase();
        if out.contains(&normalized) {
            continue;
        }
        out.push(normalized);
    }
    out.sort();
    out.dedup();
    Ok(out)
}

async fn list_project_secrets(
    State(state): State<AppState>,
    Extension(tables): Extension<SecretTablesFound>,
    headers: HeaderMap,
    AxumPath(project_id_raw): AxumPath<String>,
) -> Result<Json<Vec<ProjectSecretListItem>>, (StatusCode, Json<ApiError>)> {
    let context = authenticate_request(&state.config, &headers).await?;

    let project_id = Uuid::from_str(project_id_raw.trim())
        .map_err(|_| bad_request("projectId must be a valid UUID"))?;

    let mut connection = state
        .pool
        .get()
        .await
        .map_err(|error| internal_error(format!("failed to get connection: {error}")))?;
    let transaction = connection
        .transaction()
        .await
        .map_err(|error| internal_error(format!("failed to start transaction: {error}")))?;

    let active_job = authorize_active_job_if_scoped(
        &transaction,
        &state,
        &context,
        ActiveJobProjectAccess::Read,
    )
    .await?;
    if let Some(active_job) = active_job.as_ref() {
        active_job.ensure_project_id(&project_id)?;
    }
    let access_context = active_job
        .as_ref()
        .map(ActiveJobAuthorization::subject_context)
        .unwrap_or_else(|| context.clone());
    if access_context.user_id.is_none() && !access_context.is_service_role {
        return Err(unauthorized("user session required"));
    }

    let project = load_project_record(&transaction, &project_id).await?;
    ensure_project_access(&transaction, &project, &access_context, None).await?;
    ensure_secret_tables_for_request(&transaction, &tables).await?;

    let rows = transaction
        .query(
            "select id, name, description, last_used_at, revoked_at, created_at, updated_at,
                    nonce_b64, ciphertext_b64
             from project_secrets
             where project_id = $1 and revoked_at is null
             order by created_at desc",
            &[&project_id],
        )
        .await
        .map_err(|error| internal_error(format!("failed to list secrets: {error}")))?;

    let keys = state.config.credential_keys.as_ref();
    let mut secret_ids: Vec<Uuid> = Vec::new();
    let mut base: Vec<(Uuid, ProjectSecretListItem)> = Vec::new();
    for row in rows {
        let id: Uuid = row.get("id");
        let name: String = row.get("name");
        let description: Option<String> = row.get("description");
        let last_used_at: Option<DateTime<Utc>> = row.get("last_used_at");
        let revoked_at: Option<DateTime<Utc>> = row.get("revoked_at");
        let created_at: DateTime<Utc> = row.get("created_at");
        let updated_at: DateTime<Utc> = row.get("updated_at");
        let nonce_b64: String = row.get("nonce_b64");
        let ciphertext_b64: String = row.get("ciphertext_b64");
        let refused = stored_secret_is_refused(keys, id, &name, &nonce_b64, &ciphertext_b64);
        secret_ids.push(id);
        base.push((
            id,
            ProjectSecretListItem {
                id: id.to_string(),
                name,
                description,
                agent_ids: Vec::new(),
                agent_handles: Vec::new(),
                last_used_at: last_used_at.map(|dt| dt.to_rfc3339()),
                revoked_at: revoked_at.map(|dt| dt.to_rfc3339()),
                created_at: created_at.to_rfc3339(),
                updated_at: updated_at.to_rfc3339(),
                refused,
            },
        ));
    }

    if secret_ids.is_empty() {
        transaction
            .commit()
            .await
            .map_err(|error| internal_error(format!("failed to commit list secrets: {error}")))?;
        return Ok(Json(Vec::new()));
    }

    let mut grants_by_secret: std::collections::HashMap<Uuid, (Vec<String>, Vec<String>)> =
        std::collections::HashMap::new();

    // Legacy agent-id grants (best-effort).
    if let Ok(grants) = transaction
        .query(
            "select g.secret_id, ua.id as agent_id, ua.handle
             from project_secret_agent_grants g
             join user_agents ua on ua.id = g.agent_id
             where g.secret_id = any($1::uuid[])
               and ua.deleted_at is null
             order by ua.handle asc",
            &[&secret_ids],
        )
        .await
    {
        for row in grants {
            let secret_id: Uuid = row.get("secret_id");
            let agent_id: Uuid = row.get("agent_id");
            let handle: String = row.get("handle");
            let entry = grants_by_secret
                .entry(secret_id)
                .or_insert_with(|| (Vec::new(), Vec::new()));
            entry.0.push(agent_id.to_string());
            entry.1.push(handle);
        }
    }

    // Handle grants (preferred).
    let handle_grants = transaction
        .query(
            "select secret_id, agent_handle
             from project_secret_agent_handle_grants
             where secret_id = any($1::uuid[])
             order by agent_handle asc",
            &[&secret_ids],
        )
        .await
        .map_err(|error| internal_error(format!("failed to load secret handle grants: {error}")))?;

    for row in handle_grants {
        let secret_id: Uuid = row.get("secret_id");
        let handle: String = row.get("agent_handle");
        let entry = grants_by_secret
            .entry(secret_id)
            .or_insert_with(|| (Vec::new(), Vec::new()));
        entry.1.push(handle);
    }

    let mut out: Vec<ProjectSecretListItem> = Vec::new();
    for (id, mut item) in base {
        if let Some((agent_ids, agent_handles)) = grants_by_secret.remove(&id) {
            item.agent_ids = agent_ids;
            let mut handles = agent_handles;
            handles.sort();
            handles.dedup();
            item.agent_handles = handles;
        }
        out.push(item);
    }

    transaction
        .commit()
        .await
        .map_err(|error| internal_error(format!("failed to commit list secrets: {error}")))?;

    Ok(Json(out))
}

async fn create_project_secret(
    State(state): State<AppState>,
    Extension(tables): Extension<SecretTablesFound>,
    headers: HeaderMap,
    AxumPath(project_id_raw): AxumPath<String>,
    Json(body): Json<CreateProjectSecretBody>,
) -> Result<Json<CreateProjectSecretResponse>, (StatusCode, Json<ApiError>)> {
    let context = authenticate_request(&state.config, &headers).await?;
    let user_id = context
        .user_id
        .ok_or_else(|| unauthorized("user session required"))?;

    let project_id = Uuid::from_str(project_id_raw.trim())
        .map_err(|_| bad_request("projectId must be a valid UUID"))?;

    let name = normalize_secret_name(&body.name)?;
    let description = normalize_optional_description(body.description)?;
    let value = normalize_secret_value(&body.value)?;
    // The credential guard: no Claude sign-in is stored, under the reserved
    // name or as any secret's value. API keys stay allowed under any other name.
    if is_reserved_secret_name(&name) || is_claude_secret_value(&value) {
        return Err(claude_credential_refused());
    }
    if is_proxy_route_secret_name(&name) {
        return Err(proxy_route_name_refused(&name));
    }

    let keys = state
        .config
        .credential_keys
        .as_ref()
        .ok_or_else(|| internal_error("credential encryption key missing"))?;

    let (nonce_b64, ciphertext_b64) = keys
        .seal(value.as_bytes())
        .map_err(|error| internal_error(format!("failed to encrypt secret: {error}")))?;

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
    ensure_project_write_access(&transaction, &project, &context, None).await?;
    ensure_secret_tables_for_request(&transaction, &tables).await?;

    let mut agent_handles = normalize_agent_handles(&body.agent_handles)?;
    if agent_handles.is_empty() && !body.agent_ids.is_empty() {
        let mut agent_ids: Vec<Uuid> = Vec::new();
        for raw in body.agent_ids.iter() {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                continue;
            }
            let id = Uuid::from_str(trimmed).map_err(|_| bad_request("agentIds must be UUIDs"))?;
            agent_ids.push(id);
        }
        agent_ids.sort();
        agent_ids.dedup();

        if !agent_ids.is_empty() {
            let rows = transaction
                .query(
                    "select handle from user_agents where user_id = $1 and id = any($2::uuid[]) and deleted_at is null",
                    &[&user_id, &agent_ids],
                )
                .await
                .map_err(|error| internal_error(format!("failed to validate agents: {error}")))?;
            if rows.len() != agent_ids.len() {
                return Err(bad_request("agentIds must belong to the signed-in user"));
            }
            let handles: Vec<String> = rows
                .into_iter()
                .map(|row| row.get::<_, String>("handle"))
                .collect();
            agent_handles = normalize_agent_handles(&handles)?;
        }
    }

    if agent_handles.is_empty() {
        agent_handles.push("octo".to_string());
    }

    let secret_id = Uuid::new_v4();

    if transaction
        .query_opt(
            "select id from project_secrets where project_id = $1 and name = $2 and revoked_at is null limit 1",
            &[&project_id, &name],
        )
        .await
        .map_err(|error| internal_error(format!("failed to check secret name: {error}")))?
        .is_some()
    {
        return Err(bad_request("secret name already exists"));
    }

    transaction
        .execute(
            "insert into project_secrets (
                 id, project_id, user_id, name, description, nonce_b64, ciphertext_b64
             ) values ($1, $2, $3, $4, $5, $6, $7)",
            &[
                &secret_id,
                &project_id,
                &user_id,
                &name,
                &description,
                &nonce_b64,
                &ciphertext_b64,
            ],
        )
        .await
        .map_err(|error| {
            if error
                .as_db_error()
                .map(|db| db.code() == &SqlState::UNIQUE_VIOLATION)
                .unwrap_or(false)
            {
                bad_request("secret name already exists")
            } else {
                internal_error(format!("failed to insert secret: {error}"))
            }
        })?;

    async {
        for handle in agent_handles.iter() {
            transaction
                .execute(
                    "insert into project_secret_agent_handle_grants (secret_id, agent_handle)
                     values ($1, $2)
                     on conflict do nothing",
                    &[&secret_id, handle],
                )
                .await?;
        }
        Ok::<(), tokio_postgres::Error>(())
    }
    .await
    .map_err(|error| internal_error(format!("failed to insert secret grants: {error}")))?;

    transaction
        .commit()
        .await
        .map_err(|error| internal_error(format!("failed to commit create secret: {error}")))?;

    Ok(Json(CreateProjectSecretResponse {
        id: secret_id.to_string(),
    }))
}

async fn update_project_secret(
    State(state): State<AppState>,
    Extension(tables): Extension<SecretTablesFound>,
    headers: HeaderMap,
    AxumPath((project_id_raw, secret_id_raw)): AxumPath<(String, String)>,
    Json(body): Json<UpdateProjectSecretBody>,
) -> Result<Json<ProjectSecretListItem>, (StatusCode, Json<ApiError>)> {
    let context = authenticate_request(&state.config, &headers).await?;
    let user_id = context
        .user_id
        .ok_or_else(|| unauthorized("user session required"))?;

    let project_id = Uuid::from_str(project_id_raw.trim())
        .map_err(|_| bad_request("projectId must be a valid UUID"))?;
    let secret_id = Uuid::from_str(secret_id_raw.trim())
        .map_err(|_| bad_request("secretId must be a valid UUID"))?;

    let (description_present, description_next) = match body.description {
        Some(value) => (true, normalize_optional_description(value)?),
        None => (false, None),
    };
    let value = body
        .value
        .as_deref()
        .map(normalize_secret_value)
        .transpose()?;
    if value.as_deref().is_some_and(is_claude_secret_value) {
        return Err(claude_credential_refused());
    }

    let keys = state
        .config
        .credential_keys
        .as_ref()
        .ok_or_else(|| internal_error("credential encryption key missing"))?;

    let (nonce_b64, ciphertext_b64) = match value.as_deref() {
        Some(value) => {
            let (nonce, cipher) = keys
                .seal(value.as_bytes())
                .map_err(|error| internal_error(format!("failed to encrypt secret: {error}")))?;
            (Some(nonce), Some(cipher))
        }
        None => (None, None),
    };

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
    ensure_project_write_access(&transaction, &project, &context, None).await?;
    ensure_secret_tables_for_request(&transaction, &tables).await?;

    // An update carries no name, so a new value for a secret stored under the
    // reserved name, or under one of the proxy route's, is refused by the name
    // already stored.
    if value.is_some() {
        let stored_name = transaction
            .query_opt(
                "select name from project_secrets
                 where id = $1 and project_id = $2 and revoked_at is null",
                &[&secret_id, &project_id],
            )
            .await
            .map_err(|error| internal_error(format!("failed to load secret: {error}")))?
            .map(|row| row.get::<_, String>("name"));
        if stored_name.as_deref().is_some_and(is_reserved_secret_name) {
            return Err(claude_credential_refused());
        }
        if let Some(name) = stored_name.filter(|name| is_proxy_route_secret_name(name)) {
            return Err(proxy_route_name_refused(&name));
        }
    }

    let updated = transaction
        .query_opt(
            "update project_secrets
             set description = case when $3 then $4 else description end,
                 nonce_b64 = coalesce($5, nonce_b64),
                 ciphertext_b64 = coalesce($6, ciphertext_b64),
                 updated_at = now()
             where id = $1 and project_id = $2 and revoked_at is null
             returning id, name, description, last_used_at, revoked_at, created_at, updated_at,
                       nonce_b64, ciphertext_b64",
            &[
                &secret_id,
                &project_id,
                &description_present,
                &description_next,
                &nonce_b64,
                &ciphertext_b64,
            ],
        )
        .await
        .map_err(|error| internal_error(format!("failed to update secret: {error}")))?;

    let Some(row) = updated else {
        return Err(not_found("secret not found"));
    };

    if body.agent_handles.is_some() || body.agent_ids.is_some() {
        let mut next_handles = body
            .agent_handles
            .as_ref()
            .map(|handles| normalize_agent_handles(handles))
            .transpose()?
            .unwrap_or_default();

        if next_handles.is_empty() {
            if let Some(ids) = body.agent_ids.as_ref() {
                let mut agent_ids: Vec<Uuid> = Vec::new();
                for raw in ids.iter() {
                    let trimmed = raw.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let id = Uuid::from_str(trimmed)
                        .map_err(|_| bad_request("agentIds must be UUIDs"))?;
                    agent_ids.push(id);
                }
                agent_ids.sort();
                agent_ids.dedup();
                if !agent_ids.is_empty() {
                    let rows = transaction
                        .query(
                            "select handle from user_agents where user_id = $1 and id = any($2::uuid[]) and deleted_at is null",
                            &[&user_id, &agent_ids],
                        )
                        .await
                        .map_err(|error| internal_error(format!("failed to validate agents: {error}")))?;
                    if rows.len() != agent_ids.len() {
                        return Err(bad_request("agentIds must belong to the signed-in user"));
                    }
                    let handles: Vec<String> = rows
                        .into_iter()
                        .map(|row| row.get::<_, String>("handle"))
                        .collect();
                    next_handles = normalize_agent_handles(&handles)?;
                }
            }
        }

        if next_handles.is_empty() {
            next_handles.push("octo".to_string());
        }

        // Clear both legacy and handle grants, then re-insert handle grants.
        async {
            transaction
                .execute(
                    "delete from project_secret_agent_grants where secret_id = $1",
                    &[&secret_id],
                )
                .await?;
            transaction
                .execute(
                    "delete from project_secret_agent_handle_grants where secret_id = $1",
                    &[&secret_id],
                )
                .await?;
            for handle in next_handles.iter() {
                transaction
                    .execute(
                        "insert into project_secret_agent_handle_grants (secret_id, agent_handle)
                         values ($1, $2)
                         on conflict do nothing",
                        &[&secret_id, handle],
                    )
                    .await?;
            }
            Ok::<(), tokio_postgres::Error>(())
        }
        .await
        .map_err(|error| internal_error(format!("failed to update secret grants: {error}")))?;
    }

    let mut agent_id_out: Vec<String> = Vec::new();
    let mut agent_handle_out: Vec<String> = Vec::new();

    if let Ok(grant_rows) = transaction
        .query(
            "select ua.id as agent_id, ua.handle
             from project_secret_agent_grants g
             join user_agents ua on ua.id = g.agent_id
             where g.secret_id = $1 and ua.deleted_at is null
             order by ua.handle asc",
            &[&secret_id],
        )
        .await
    {
        for row in grant_rows {
            let agent_id: Uuid = row.get("agent_id");
            let handle: String = row.get("handle");
            agent_id_out.push(agent_id.to_string());
            agent_handle_out.push(handle);
        }
    }

    let handle_grants = transaction
        .query(
            "select agent_handle from project_secret_agent_handle_grants where secret_id = $1 order by agent_handle asc",
            &[&secret_id],
        )
        .await
        .map_err(|error| internal_error(format!("failed to load secret grants: {error}")))?;

    for row in handle_grants {
        let handle: String = row.get("agent_handle");
        agent_handle_out.push(handle);
    }

    agent_handle_out.sort();
    agent_handle_out.dedup();

    transaction
        .commit()
        .await
        .map_err(|error| internal_error(format!("failed to commit update secret: {error}")))?;

    let id: Uuid = row.get("id");
    let name: String = row.get("name");
    let description: Option<String> = row.get("description");
    let last_used_at: Option<DateTime<Utc>> = row.get("last_used_at");
    let revoked_at: Option<DateTime<Utc>> = row.get("revoked_at");
    let created_at: DateTime<Utc> = row.get("created_at");
    let updated_at: DateTime<Utc> = row.get("updated_at");
    let nonce_b64: String = row.get("nonce_b64");
    let ciphertext_b64: String = row.get("ciphertext_b64");
    // A secret stored before the guard keeps its mark after an edit of its
    // description or grants, as the listing shows it.
    let refused = stored_secret_is_refused(Some(keys), id, &name, &nonce_b64, &ciphertext_b64);

    Ok(Json(ProjectSecretListItem {
        id: id.to_string(),
        name,
        description,
        agent_ids: agent_id_out,
        agent_handles: agent_handle_out,
        last_used_at: last_used_at.map(|dt| dt.to_rfc3339()),
        revoked_at: revoked_at.map(|dt| dt.to_rfc3339()),
        created_at: created_at.to_rfc3339(),
        updated_at: updated_at.to_rfc3339(),
        refused,
    }))
}

async fn revoke_project_secret(
    State(state): State<AppState>,
    Extension(tables): Extension<SecretTablesFound>,
    headers: HeaderMap,
    AxumPath((project_id_raw, secret_id_raw)): AxumPath<(String, String)>,
) -> Result<Json<RevokeProjectSecretResponse>, (StatusCode, Json<ApiError>)> {
    let context = authenticate_request(&state.config, &headers).await?;
    if context.user_id.is_none() && !context.is_service_role {
        return Err(unauthorized("user session required"));
    }

    let project_id = Uuid::from_str(project_id_raw.trim())
        .map_err(|_| bad_request("projectId must be a valid UUID"))?;
    let secret_id = Uuid::from_str(secret_id_raw.trim())
        .map_err(|_| bad_request("secretId must be a valid UUID"))?;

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
    ensure_project_write_access(&transaction, &project, &context, None).await?;
    ensure_secret_tables_for_request(&transaction, &tables).await?;

    let updated = transaction
        .execute(
            "update project_secrets
             set revoked_at = now(), updated_at = now()
             where id = $1 and project_id = $2 and revoked_at is null",
            &[&secret_id, &project_id],
        )
        .await
        .map_err(|error| internal_error(format!("failed to revoke secret: {error}")))?;

    if updated == 0 {
        return Err(not_found("secret not found"));
    }

    transaction
        .commit()
        .await
        .map_err(|error| internal_error(format!("failed to commit revoke secret: {error}")))?;

    Ok(Json(RevokeProjectSecretResponse { ok: true }))
}

fn parse_agent_job_identity(payload: &JsonValue) -> (Option<Uuid>, Option<String>, Option<Uuid>) {
    let meta = payload
        .get("metadata")
        .and_then(JsonValue::as_object)
        .or_else(|| {
            payload
                .get("prompt_metadata")
                .and_then(JsonValue::as_object)
        });

    let user_id = meta
        .and_then(|map| map.get("userId").or_else(|| map.get("user_id")))
        .and_then(JsonValue::as_str)
        .and_then(|value| Uuid::from_str(value.trim()).ok());

    let agent_meta = meta
        .and_then(|map| map.get("agent"))
        .and_then(JsonValue::as_object);

    let agent_handle = agent_meta
        .and_then(|map| map.get("handle"))
        .and_then(JsonValue::as_str)
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());

    let agent_id = agent_meta
        .and_then(|map| map.get("id"))
        .and_then(JsonValue::as_str)
        .and_then(|value| Uuid::from_str(value.trim()).ok());

    (user_id, agent_handle, agent_id)
}

/// Point Codex's local model at the managed model for a job on the platform
/// lane: an AI job whose target has no credential, which the proxy pins to
/// that model. This keys on the job's own columns rather than the
/// `managedAiUsed` payload flag, which stays false for service-role jobs and
/// for ambient evaluations until they answer. Terminal commands and BYO jobs
/// keep their model, and so does every job when managed AI is off, because
/// the credential-less lane is then the proxy's own key.
///
/// A chat turn (intent `feature`) on that lane also gets the managed chat
/// reasoning effort (`MANAGED_AI_CHAT_REASONING_EFFORT`, default `medium`) as
/// `CODEX_MANAGED_AI_REASONING_EFFORT`, which the runtime uses in place of its
/// own `high` default for such a turn. With the setting empty or `off` none is
/// sent. The same rule leaves BYO jobs, and every job when managed AI is off,
/// at the runtime's default. Team plan workers and lead checkpoints have their
/// own intents and keep theirs.
fn apply_managed_ai_env_overrides(
    env: &mut JsonMap<String, JsonValue>,
    config: &crate::config::AppConfig,
    credential_id: Option<Uuid>,
    intent: Option<&str>,
) {
    if !config.managed_ai_enabled
        || credential_id.is_some()
        || !crate::dispatch::dispatch_requires_ai_access(intent.unwrap_or_default())
    {
        return;
    }

    env.insert(
        "CODEX_MODEL".to_string(),
        JsonValue::String(config.managed_ai_model_id.clone()),
    );
    env.insert(
        "CODEX_MODEL_PROVIDER".to_string(),
        JsonValue::String(DEFAULT_MANAGED_AI_PROVIDER_ID.to_string()),
    );
    // Matched exactly, as the runtime matches it for its own `high`.
    if intent == Some(crate::dispatch::DEFAULT_PROMPT_INTENT) {
        if let Some(effort) = config.managed_ai_chat_reasoning_effort.as_deref() {
            env.insert(
                MANAGED_AI_REASONING_EFFORT_ENV.to_string(),
                JsonValue::String(effort.to_string()),
            );
        }
    }
}

/// A bring-your-own AI job without an agent model still names its model: the
/// credential's default. Otherwise the runtime would fall back to whatever
/// model it was launched with, which no one chose for this job.
async fn apply_credential_default_model(
    transaction: &tokio_postgres::Transaction<'_>,
    env: &mut JsonMap<String, JsonValue>,
    credential_id: Option<Uuid>,
    intent: Option<&str>,
) {
    let Some(credential_id) = credential_id else {
        return;
    };
    if !crate::dispatch::dispatch_requires_ai_access(intent.unwrap_or_default())
        || env
            .get("CODEX_MODEL")
            .and_then(JsonValue::as_str)
            .is_some_and(|model| !model.trim().is_empty())
    {
        return;
    }
    let row = match transaction
        .query_opt(
            "select kind, metadata from user_credentials where id = $1",
            &[&credential_id],
        )
        .await
    {
        Ok(row) => row,
        Err(error) => {
            tracing::warn!(?error, %credential_id, "could not load the job credential's default model");
            return;
        }
    };
    let Some(row) = row else {
        return;
    };
    let kind: String = row.get("kind");
    let metadata: JsonValue = row.get::<_, PgJson<JsonValue>>("metadata").0;
    env.insert(
        "CODEX_MODEL".to_string(),
        JsonValue::String(crate::credentials::credential_default_model(
            &kind, &metadata,
        )),
    );
}

/// Resolved per-agent runtime overrides loaded from `user_agents`. `model` is
/// provider-resolved; `reasoning_effort` is the raw per-agent value (one of
/// minimal|low|medium|high|persistent, already normalized on write) or None to inherit.
/// `provider` is the provider they belong to, the agent's first AI's: its
/// `user_agents.provider`, with `assistant` read as the default credential's.
struct AgentRuntimeOverrides {
    model: Option<String>,
    reasoning_effort: Option<String>,
    provider: Option<String>,
}

/// The provider of the person's connection `credential_id`, as a job on it
/// runs it (`credentials::provider_for_credential`); None when it cannot be
/// read.
async fn credential_provider(
    transaction: &tokio_postgres::Transaction<'_>,
    credential_id: Uuid,
) -> Option<String> {
    match transaction
        .query_opt(
            "select kind, metadata from user_credentials where id = $1",
            &[&credential_id],
        )
        .await
    {
        Ok(row) => row.map(|row| {
            let kind: String = row.get("kind");
            let metadata: JsonValue = row.get::<_, PgJson<JsonValue>>("metadata").0;
            crate::credentials::provider_for_credential(&kind, &metadata)
        }),
        Err(error) => {
            tracing::warn!(?error, %credential_id, "could not load the job credential's provider");
            None
        }
    }
}

fn read_agent_reasoning_effort(row: &tokio_postgres::Row) -> Option<String> {
    row.get::<_, Option<String>>("reasoning_effort")
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

async fn load_agent_model(
    transaction: &tokio_postgres::Transaction<'_>,
    user_id: &Uuid,
    agent_id: Option<&Uuid>,
    agent_handle: Option<&str>,
) -> Result<AgentRuntimeOverrides, (StatusCode, Json<ApiError>)> {
    if let Some(agent_id) = agent_id {
        let row = transaction
            .query_opt(
                "select provider, model, reasoning_effort
                 from user_agents
                 where id = $1 and user_id = $2 and deleted_at is null
                 limit 1",
                &[agent_id, user_id],
            )
            .await
            .map_err(|error| internal_error(format!("failed to load agent model: {error}")))?;
        let Some(row) = row else {
            return Ok(AgentRuntimeOverrides {
                model: None,
                reasoning_effort: None,
                provider: None,
            });
        };
        let provider: String = row.get("provider");
        let provider = resolve_effective_agent_model_provider(transaction, user_id, &provider)
            .await?
            .unwrap_or(provider);
        let model = row
            .get::<_, Option<String>>("model")
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let reasoning_effort = read_agent_reasoning_effort(&row);
        return Ok(AgentRuntimeOverrides {
            model: resolve_agent_model_for_provider(&provider, model),
            reasoning_effort,
            provider: Some(provider),
        });
    }

    let Some(handle) = agent_handle else {
        return Ok(AgentRuntimeOverrides {
            model: None,
            reasoning_effort: None,
            provider: None,
        });
    };
    let trimmed = handle.trim().trim_start_matches('@').trim();
    if trimmed.is_empty() {
        return Ok(AgentRuntimeOverrides {
            model: None,
            reasoning_effort: None,
            provider: None,
        });
    }

    let row = transaction
        .query_opt(
            "select provider, model, reasoning_effort
             from user_agents
             where user_id = $1 and lower(handle) = lower($2) and deleted_at is null
             limit 1",
            &[user_id, &trimmed],
        )
        .await
        .map_err(|error| internal_error(format!("failed to load agent model: {error}")))?;

    let Some(row) = row else {
        return Ok(AgentRuntimeOverrides {
            model: None,
            reasoning_effort: None,
            provider: None,
        });
    };
    let provider: String = row.get("provider");
    let provider = resolve_effective_agent_model_provider(transaction, user_id, &provider)
        .await?
        .unwrap_or(provider);
    let model = row
        .get::<_, Option<String>>("model")
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let reasoning_effort = read_agent_reasoning_effort(&row);
    Ok(AgentRuntimeOverrides {
        model: resolve_agent_model_for_provider(&provider, model),
        reasoning_effort,
        provider: Some(provider),
    })
}

async fn resolve_effective_agent_model_provider(
    transaction: &tokio_postgres::Transaction<'_>,
    user_id: &Uuid,
    provider: &str,
) -> Result<Option<String>, (StatusCode, Json<ApiError>)> {
    if !provider.eq_ignore_ascii_case("assistant") {
        return Ok(Some(provider.to_string()));
    }

    let row = transaction
        .query_opt(
            "select kind, metadata
             from user_credentials
             where user_id = $1 and is_default = true and revoked_at is null
             order by updated_at desc, created_at desc
             limit 1",
            &[user_id],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to load default credential provider for agent model: {error}"
            ))
        })?;

    let Some(row) = row else {
        return Ok(None);
    };

    let kind: String = row.get("kind");
    let metadata: JsonValue = row.get::<_, PgJson<JsonValue>>("metadata").0;
    Ok(Some(crate::credentials::provider_for_credential(
        &kind, &metadata,
    )))
}

async fn agent_secrets(
    State(state): State<AppState>,
    Extension(tables): Extension<SecretTablesFound>,
    headers: HeaderMap,
    Json(body): Json<AgentSecretsRequest>,
) -> Result<Json<AgentSecretsResponse>, (StatusCode, Json<ApiError>)> {
    let token = extract_agent_token(&headers)?;
    let claims = verify_agent_token_with_scopes(&state.config, token, &["agent.secrets"])?;
    let project_id = claims.project_id;
    let runtime_id = claims
        .runtime_id
        .ok_or_else(|| unauthorized("agent token missing runtime scope"))?;

    let job_id = Uuid::from_str(body.job_id.trim())
        .map_err(|_| bad_request("jobId must be a valid UUID"))?;

    let keys = state
        .config
        .credential_keys
        .as_ref()
        .ok_or_else(|| internal_error("credential encryption key missing"))?;

    if let Err(error) = ensure_secret_tables_once_for_agents(&state.pool, &tables).await {
        tracing::warn!(
            ?error,
            "failed to ensure secret tables before agent secrets"
        );
    }

    let mut connection = state
        .pool
        .get()
        .await
        .map_err(|error| internal_error(format!("failed to get connection: {error}")))?;
    let transaction = connection
        .transaction()
        .await
        .map_err(|error| internal_error(format!("failed to start transaction: {error}")))?;

    ensure_agent_token_matches_runtime_lease_for_job(&state, &transaction, &claims, &runtime_id)
        .await?;

    let row = transaction
        .query_typed_opt(
            "select id, status, leased_by_runtime_id, lease_expires_at, payload, credential_id,
                    intent, run_id, engine, persistent_model_requests
             from agent_jobs
             where id = $1 and project_id = $2
             for share",
            typed![&job_id, &project_id],
        )
        .await
        .map_err(|error| internal_error(format!("failed to load agent job: {error}")))?;

    let Some(row) = row else {
        return Err(not_found("job not found"));
    };

    let status: String = row.get("status");
    if status != "leased" {
        return Err(bad_request("job is not leased"));
    }

    let leased_by_runtime_id: Option<Uuid> = row.get("leased_by_runtime_id");
    if leased_by_runtime_id != Some(runtime_id) {
        return Err(unauthorized("job must be leased by this runtime"));
    }
    let lease_expires_at: Option<DateTime<Utc>> = row.get("lease_expires_at");
    if lease_expires_at.is_none_or(|expires_at| expires_at <= Utc::now()) {
        return Err(unauthorized("job lease is no longer active"));
    }
    // A local-engine turn gets no project secrets, Codex model settings or
    // research budget token (crate::claude_code_lane).
    if row.get::<_, Option<String>>("engine").is_some() {
        return Err(crate::claude_code_lane::takes_no_secrets());
    }

    // Resolve execution policy only after exact live-job authorization. Neither
    // prompt metadata nor granted environment variables can set this value.
    let settings = crate::multi_agent_settings::load(&transaction, &project_id).await?;
    let runtime_settings = runtime_contracts::multi_agent::AgentRuntimeSettings {
        max_native_subagents: settings
            .max_native_subagents
            .try_into()
            .map_err(internal_error)?,
        research_budget: Some(
            crate::research_budget::job_settings(&transaction, project_id, job_id).await?,
        ),
    };

    let payload: JsonValue = row.get::<_, PgJson<JsonValue>>("payload").0;
    let credential_id: Option<Uuid> = row.get("credential_id");
    let intent: Option<String> = row.get("intent");
    if credential_id.is_none()
        && crate::dispatch::dispatch_requires_ai_access(intent.as_deref().unwrap_or_default())
    {
        crate::project_ai_policy::require_managed_ai(&transaction, &project_id).await?;
    }
    let touch = body.touch.unwrap_or(true);

    // The operator-bound worker takes no project secrets, per-agent overrides
    // or backup settings. Only an authenticated lease of this event gets the
    // four fixed runtime settings. No model or credential comes from a client.
    if crate::automations::subscription::check_job(&transaction, job_id, credential_id, &payload)
        .await?
    {
        transaction.commit().await.map_err(|error| {
            internal_error(format!("failed to commit Support job settings: {error}"))
        })?;
        return Ok(Json(AgentSecretsResponse {
            env: serde_json::json!({
                (crate::automations::subscription::GRANT): "1",
                "CODEX_MODEL": "gpt-6.3-astra",
                "CODEX_MODEL_PROVIDER": "openai",
                "CODEX_AGENT_REASONING_EFFORT": "ultra",
            }),
            inventory: Vec::new(),
            runtime_settings,
            research_budget_token: None,
        }));
    }

    let (user_id, agent_handle_raw, agent_id) = parse_agent_job_identity(&payload);
    // A separate narrow credential lets isolated research workers reserve pages without
    // receiving the model-facing prompt/dispatch or runtime registration credentials.
    let research_subject = payload
        .get("user_id")
        .and_then(JsonValue::as_str)
        .and_then(|id| Uuid::parse_str(id).ok())
        .or(state.config.service_runtime_user_id);
    let research_budget_token = match (research_subject, row.get::<_, Option<Uuid>>("run_id")) {
        (Some(subject), Some(run_id)) => Some(
            crate::tokens::mint_scoped_token_with_runtime_generation(
                &state.config,
                crate::tokens::ScopedTokenRequest {
                    audience: runtime_id.to_string(),
                    subject: subject.to_string(),
                    project_id: project_id.to_string(),
                    origin_id: None,
                    runtime_id: Some(runtime_id.to_string()),
                    protocol: None,
                    scopes: vec![runtime_contracts::research::RESEARCH_RESERVE_SCOPE.to_string()],
                    lease_id: claims.lease_id.map(|id| id.to_string()),
                    run_id: Some(run_id.to_string()),
                    prefer_runtime: None,
                    ttl_seconds: Some(state.config.agent_token_ttl_seconds.max(3600)),
                },
                claims.runtime_generation,
            )?
            .token,
        ),
        _ => None,
    };
    let agent_handle = agent_handle_raw
        .as_deref()
        .map(|value| value.trim().trim_start_matches('@').trim())
        .filter(|value| !value.is_empty())
        .map(|value| value.to_ascii_lowercase());

    if agent_handle.is_none() && agent_id.is_none() {
        // No agent identity means no granted secrets and no agent model, but
        // a platform-lane job still runs Codex on the managed model.
        let mut env = JsonMap::new();
        apply_managed_ai_env_overrides(&mut env, &state.config, credential_id, intent.as_deref());
        apply_credential_default_model(&transaction, &mut env, credential_id, intent.as_deref())
            .await;
        transaction
            .commit()
            .await
            .map_err(|error| internal_error(format!("failed to commit agent secrets: {error}")))?;
        return Ok(Json(AgentSecretsResponse {
            env: JsonValue::Object(env),
            inventory: Vec::new(),
            runtime_settings,
            research_budget_token,
        }));
    }

    let mut env = JsonMap::new();
    let mut secret_ids: Vec<Uuid> = Vec::new();
    let mut seen_secret_ids: std::collections::HashSet<Uuid> = std::collections::HashSet::new();
    let mut inventory_by_secret_id: std::collections::HashMap<Uuid, AgentSecretInventoryItem> =
        std::collections::HashMap::new();

    // A job dispatch sent to one of its agent's backups runs that backup's own
    // provider (crate::sign_in_room, docs/Local-Engine-Turns.md 11.20). The
    // agent's model and reasoning effort belong to its first AI's provider, so
    // they go with the job only when the backup is of that provider too; on
    // another, the job takes the backup's default model below
    // (`apply_credential_default_model`), as a job of an agent pinned to that
    // connection with no model of its own does.
    let backup_credential = crate::sign_in_room::job_backup_credential(&payload, credential_id);
    if let Some(user_id) = user_id.as_ref() {
        if let Ok(overrides) = load_agent_model(
            &transaction,
            user_id,
            agent_id.as_ref(),
            agent_handle_raw.as_deref(),
        )
        .await
        {
            let other_provider = match backup_credential {
                Some(backup) => match credential_provider(&transaction, backup).await {
                    Some(provider) => overrides.provider.as_deref() != Some(provider.as_str()),
                    None => false,
                },
                None => false,
            };
            let overrides = if other_provider {
                AgentRuntimeOverrides {
                    model: None,
                    reasoning_effort: None,
                    provider: None,
                }
            } else {
                overrides
            };
            if let Some(model) = overrides.model {
                env.entry("CODEX_MODEL".to_string())
                    .or_insert(JsonValue::String(model));
            }
            // Emit the per-agent reasoning effort only when the agent actually sets
            // one. When it is null we omit the key entirely so the runtime keeps its
            // existing per-job / global reasoning behavior. Use a distinct key from
            // the proxy's global CODEX_REASONING_EFFORT fallback.
            // Persistent is granted from this job's dispatch snapshot below.
            if let Some(reasoning_effort) = overrides.reasoning_effort.filter(|e| e != "persistent")
            {
                env.entry("CODEX_AGENT_REASONING_EFFORT".to_string())
                    .or_insert(JsonValue::String(reasoning_effort));
            }
        }
    }

    if let Some(handle) = agent_handle.as_deref() {
        let attempt = || async {
            transaction
                .query(
                    "select ps.id, ps.name, ps.description, ps.nonce_b64, ps.ciphertext_b64
                     from project_secrets ps
                     join project_secret_agent_handle_grants g on g.secret_id = ps.id
                     where ps.project_id = $1
                       and ps.revoked_at is null
                       and lower(g.agent_handle) = lower($2)
                     order by ps.updated_at asc",
                    &[&project_id, &handle],
                )
                .await
        };
        let rows = match attempt().await {
            Ok(rows) => rows,
            Err(error) => {
                if error
                    .as_db_error()
                    .map(|db| db.code() == &SqlState::UNDEFINED_TABLE)
                    .unwrap_or(false)
                {
                    // Tables may not exist yet; treat as empty.
                    Vec::new()
                } else {
                    return Err(internal_error(format!(
                        "failed to load secret handle grants: {error}"
                    )));
                }
            }
        };

        for row in rows {
            let secret_id: Uuid = row.get("id");
            if !seen_secret_ids.insert(secret_id) {
                continue;
            }
            let name: String = row.get("name");
            let description: Option<String> = row.get("description");
            let nonce_b64: String = row.get("nonce_b64");
            let ciphertext_b64: String = row.get("ciphertext_b64");
            let Some(value) =
                open_deliverable_secret(keys, secret_id, &name, &nonce_b64, &ciphertext_b64)?
            else {
                continue;
            };
            env.insert(name.clone(), JsonValue::String(value));
            inventory_by_secret_id
                .insert(secret_id, AgentSecretInventoryItem { name, description });
            secret_ids.push(secret_id);
        }
    }

    if let Some(agent_id) = agent_id.as_ref() {
        let attempt = || async {
            transaction
                .query(
                    "select ps.id, ps.name, ps.description, ps.nonce_b64, ps.ciphertext_b64
                     from project_secrets ps
                     join project_secret_agent_grants g on g.secret_id = ps.id
                     where ps.project_id = $1
                       and ps.revoked_at is null
                       and g.agent_id = $2
                     order by ps.updated_at asc",
                    &[&project_id, agent_id],
                )
                .await
        };

        let rows = match attempt().await {
            Ok(rows) => rows,
            Err(error) => {
                if error
                    .as_db_error()
                    .map(|db| db.code() == &SqlState::UNDEFINED_TABLE)
                    .unwrap_or(false)
                {
                    Vec::new()
                } else {
                    return Err(internal_error(format!(
                        "failed to load secret grants: {error}"
                    )));
                }
            }
        };

        for row in rows {
            let secret_id: Uuid = row.get("id");
            if !seen_secret_ids.insert(secret_id) {
                continue;
            }
            let name: String = row.get("name");
            let description: Option<String> = row.get("description");
            let nonce_b64: String = row.get("nonce_b64");
            let ciphertext_b64: String = row.get("ciphertext_b64");
            let Some(value) =
                open_deliverable_secret(keys, secret_id, &name, &nonce_b64, &ciphertext_b64)?
            else {
                continue;
            };
            env.insert(name.clone(), JsonValue::String(value));
            inventory_by_secret_id
                .insert(secret_id, AgentSecretInventoryItem { name, description });
            secret_ids.push(secret_id);
        }
    }

    if touch && !secret_ids.is_empty() {
        let _ = transaction
            .execute(
                "update project_secrets
                 set last_used_at = now(), updated_at = now()
                 where id = any($1::uuid[])",
                &[&secret_ids],
            )
            .await;
    }

    apply_managed_ai_env_overrides(&mut env, &state.config, credential_id, intent.as_deref());
    apply_credential_default_model(&transaction, &mut env, credential_id, intent.as_deref()).await;

    // Opting in or out while the job is queued must not change the grant
    // under its proxy token. Preserve the exact model selected at dispatch.
    if credential_id.is_some()
        && intent.as_deref() == Some("feature")
        && row
            .get::<_, Option<i32>>("persistent_model_requests")
            .is_some()
    {
        env.insert(
            "CODEX_MODEL".into(),
            JsonValue::from(crate::persistent::MODEL),
        );
        env.insert(
            "CODEX_AGENT_REASONING_EFFORT".into(),
            JsonValue::from("persistent"),
        );
        env.insert(crate::persistent::GRANT.into(), JsonValue::from("1"));
    }

    transaction
        .commit()
        .await
        .map_err(|error| internal_error(format!("failed to commit agent secrets: {error}")))?;

    let mut inventory: Vec<AgentSecretInventoryItem> =
        inventory_by_secret_id.into_values().collect();
    inventory.sort_by(|left, right| left.name.cmp(&right.name));

    Ok(Json(AgentSecretsResponse {
        env: JsonValue::Object(env),
        inventory,
        runtime_settings,
        research_budget_token,
    }))
}

#[cfg(test)]
#[path = "secrets_security_tests.rs"]
mod security_tests;

#[cfg(test)]
#[path = "secrets_managed_model_tests.rs"]
mod managed_model_tests;

#[cfg(test)]
#[path = "secrets_claude_material_tests.rs"]
mod claude_material_tests;

#[cfg(test)]
#[path = "secrets_proxy_route_tests.rs"]
mod proxy_route_tests;

#[cfg(test)]
mod tests {
    use super::apply_managed_ai_env_overrides;
    use crate::model_defaults::default_managed_ai_model_id;
    use crate::tests::build_app_config;
    use serde_json::{Map as JsonMap, Value as JsonValue};
    use uuid::Uuid;

    #[test]
    fn support_subscription_grant_cannot_be_a_project_secret() {
        assert!(super::is_proxy_route_secret_name(
            "CODEX_SUPPORT_SUBSCRIPTION_ONLY"
        ));
        assert!(super::is_proxy_route_secret_name(
            " codex-support subscription-only "
        ));
    }

    fn agent_model_env() -> JsonMap<String, JsonValue> {
        let mut env = JsonMap::new();
        env.insert(
            "CODEX_MODEL".to_string(),
            JsonValue::String("glm-4.5".to_string()),
        );
        env.insert(
            "CODEX_MODEL_PROVIDER".to_string(),
            JsonValue::String("zai".to_string()),
        );
        env
    }

    fn env_model(env: &JsonMap<String, JsonValue>) -> (Option<&str>, Option<&str>) {
        (
            env.get("CODEX_MODEL").and_then(JsonValue::as_str),
            env.get("CODEX_MODEL_PROVIDER").and_then(JsonValue::as_str),
        )
    }

    #[test]
    fn managed_ai_env_override_forces_managed_model_and_provider() {
        let config = build_app_config("test-private", "test-public", "test-key");
        // A job without an intent predates the column and is an AI job.
        for intent in [Some("feature"), Some("question"), None] {
            let mut env = agent_model_env();

            apply_managed_ai_env_overrides(&mut env, &config, None, intent);

            // Managed turns always pin the operator-paid tier default (Luna).
            assert_eq!(
                env_model(&env),
                (Some(default_managed_ai_model_id()), Some("openai")),
                "{intent:?}"
            );
            assert_eq!(env_model(&env).0, Some("gpt-6-luna"));
        }
    }

    #[test]
    fn an_operators_managed_model_is_not_raised_by_the_own_ai_floor() {
        // The own-AI floor is for a person's own AI. MANAGED_AI_MODEL_ID is the
        // operator's choice, and its prices are set with it, so the controller
        // sends it as configured even below the own-AI default. (It must still
        // be a model OpenAI serves: the runtime replaces retired ids, such as
        // gpt-4* and o3*, with its own default.)
        let mut config = build_app_config("test-private", "test-public", "test-key");
        config.managed_ai_model_id = "gpt-5.6-luna".to_string();
        let mut env = JsonMap::new();
        env.insert(
            "CODEX_MODEL".to_string(),
            JsonValue::String(crate::model_defaults::DEFAULT_OPENAI_MODEL_ID.to_string()),
        );

        apply_managed_ai_env_overrides(&mut env, &config, None, Some("feature"));

        assert_eq!(env_model(&env), (Some("gpt-5.6-luna"), Some("openai")));
    }

    fn env_reasoning_effort(env: &JsonMap<String, JsonValue>) -> Option<&str> {
        env.get("CODEX_MANAGED_AI_REASONING_EFFORT")
            .and_then(JsonValue::as_str)
    }

    #[test]
    fn managed_chat_turn_gets_medium_reasoning_effort() {
        let config = build_app_config("test-private", "test-public", "test-key");
        let mut env = agent_model_env();

        apply_managed_ai_env_overrides(&mut env, &config, None, Some("feature"));

        assert_eq!(env_reasoning_effort(&env), Some("medium"));
        assert_eq!(env_model(&env).0, Some(default_managed_ai_model_id()));
    }

    #[test]
    fn other_managed_lanes_keep_the_runtime_reasoning_effort() {
        // Team plan workers, lead checkpoints and other AI intents still get
        // the managed model, but the runtime keeps choosing their effort. The
        // runtime's `high` is for the exact `feature` intent only, so another
        // spelling is not a chat turn either.
        let config = build_app_config("test-private", "test-public", "test-key");
        for intent in [
            None,
            Some("question"),
            Some("multi_agent_plan"),
            Some("multi_agent_lead_continuation"),
            Some("Feature"),
            Some(" feature "),
        ] {
            let mut env = agent_model_env();

            apply_managed_ai_env_overrides(&mut env, &config, None, intent);

            assert_eq!(env_model(&env).0, Some(default_managed_ai_model_id()));
            assert_eq!(env_reasoning_effort(&env), None, "{intent:?}");
        }
    }

    #[test]
    fn managed_chat_reasoning_effort_follows_the_controller_setting() {
        // A self-hosted operator can pick the effort, or send none with an
        // empty or `off` MANAGED_AI_CHAT_REASONING_EFFORT so the runtime keeps
        // its own `high`. The managed model applies either way.
        let mut config = build_app_config("test-private", "test-public", "test-key");
        config.managed_ai_chat_reasoning_effort = Some("high".to_string());
        let mut env = agent_model_env();
        apply_managed_ai_env_overrides(&mut env, &config, None, Some("feature"));
        assert_eq!(env_reasoning_effort(&env), Some("high"));

        config.managed_ai_chat_reasoning_effort = None;
        let mut env = agent_model_env();
        apply_managed_ai_env_overrides(&mut env, &config, None, Some("feature"));
        assert_eq!(env_reasoning_effort(&env), None);
        assert_eq!(env_model(&env).0, Some(default_managed_ai_model_id()));
    }

    #[test]
    fn own_ai_chat_turn_gets_no_managed_reasoning_effort() {
        // A person's own login or key, and the proxy's own key when managed AI
        // is off, keep the runtime's default effort for a chat turn.
        let config = build_app_config("test-private", "test-public", "test-key");
        let mut env = agent_model_env();
        apply_managed_ai_env_overrides(&mut env, &config, Some(Uuid::new_v4()), Some("feature"));
        assert_eq!(env_reasoning_effort(&env), None);

        let mut config = config;
        config.managed_ai_enabled = false;
        let mut env = agent_model_env();
        apply_managed_ai_env_overrides(&mut env, &config, None, Some("feature"));
        assert_eq!(env_reasoning_effort(&env), None);
    }

    #[test]
    fn credential_or_terminal_intent_keeps_the_agent_model() {
        let config = build_app_config("test-private", "test-public", "test-key");
        for (credential_id, intent) in [
            (Some(Uuid::new_v4()), Some("feature")),
            (Some(Uuid::new_v4()), None),
            (None, Some("terminal_command")),
            (None, Some(" TERMINAL_COMMAND ")),
        ] {
            let mut env = agent_model_env();

            apply_managed_ai_env_overrides(&mut env, &config, credential_id, intent);

            assert_eq!(env, agent_model_env(), "{credential_id:?} {intent:?}");
        }
    }

    #[test]
    fn credentialless_job_keeps_agent_model_when_managed_ai_is_off() {
        // With managed AI off the credential-less lane is the proxy's own key,
        // so the controller has no model to impose on it.
        let mut config = build_app_config("test-private", "test-public", "test-key");
        config.managed_ai_enabled = false;
        let mut env = agent_model_env();

        apply_managed_ai_env_overrides(&mut env, &config, None, Some("feature"));

        assert_eq!(env, agent_model_env());
    }
}
