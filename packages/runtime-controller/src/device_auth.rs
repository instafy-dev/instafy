use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{Path as AxumPath, State};
use axum::http::{HeaderMap, StatusCode as HttpStatusCode};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use base64::engine::general_purpose::URL_SAFE_NO_PAD as BASE64URL;
use base64::Engine;
use chrono::{DateTime, Utc};
use futures_util::StreamExt;
use serde::de::Deserializer;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map as JsonMap, Value as JsonValue};
use tokio::sync::RwLock;
use tokio::time::timeout;
use tokio_postgres::{error::SqlState, GenericClient, Row, Transaction};
use uuid::Uuid;

use crate::auth::{authenticate_request, require_user_session};
use crate::config::PgPool;
use crate::credential_keys::CredentialKeyRing;
use crate::credential_labels::{self, CredentialLabel};
use crate::credentials;
use crate::{bad_request, internal_error, not_found, ApiError, AppState};

const DEFAULT_CODEX_ISSUER: &str = "https://auth.openai.com";
/// The object of OpenAI's ID token that holds its ChatGPT claims.
const OPENAI_AUTH_CLAIMS: &str = "https://api.openai.com/auth";
const DEFAULT_CODEX_CLIENT_ID: &str = "app_EMoamEEZ73f0CkXaXp7hrann";
const GITHUB_DEVICE_CODE_URL: &str = "https://github.com/login/device/code";
const GITHUB_DEVICE_TOKEN_URL: &str = "https://github.com/login/oauth/access_token";
const USER_OAUTH_TOKEN_PROVIDER_GITHUB: &str = "github";
const CODEX_DEVICE_AUTH_UNAVAILABLE_MESSAGE: &str = "Device-code login is unavailable on the configured Codex authentication server. Check the server configuration or try another connection method.";
const GITHUB_DEVICE_AUTH_ASSERTION_TTL_MINUTES: i64 = 30;
const GITHUB_DEVICE_AUTH_TERMINAL_RETENTION_MINUTES: i64 = 30;
const GITHUB_DEVICE_AUTH_STORAGE_UNAVAILABLE_MESSAGE: &str =
    "GitHub connection storage is not configured.";
const GITHUB_DEVICE_AUTH_TIMED_OUT_MESSAGE: &str = "GitHub device login timed out.";
const GITHUB_DEVICE_AUTH_INTERRUPTED_MESSAGE: &str =
    "GitHub device login was interrupted. Start again.";
const GITHUB_DEVICE_AUTH_RESPONSE_MAX_BYTES: usize = 64 * 1024;
const GITHUB_DEVICE_AUTH_START_RATE_LIMIT: i64 = 5;
const GITHUB_DEVICE_AUTH_START_RATE_WINDOW_SECONDS: i64 = 60;
const GITHUB_DEVICE_AUTH_PENDING_PER_USER_LIMIT: i64 = 2;
const GITHUB_DEVICE_AUTH_PENDING_GLOBAL_LIMIT: i64 = 256;
const GITHUB_DEVICE_AUTH_START_RESERVATION_SECONDS: i64 = 30;
const GITHUB_DEVICE_AUTH_START_ATTEMPT_RETENTION_MINUTES: i64 = 30;
const GITHUB_DEVICE_AUTH_POLL_LEASE_SECONDS: i64 = 90;
const GITHUB_DEVICE_AUTH_POLL_SHUTDOWN_GRACE_SECONDS: i64 = 60;
const GITHUB_DEVICE_AUTH_DEFAULT_LIFETIME_SECONDS: u64 = 15 * 60;
const GITHUB_DEVICE_AUTH_MAX_LIFETIME_SECONDS: u64 = 15 * 60;
const GITHUB_DEVICE_AUTH_DEFAULT_POLL_INTERVAL_SECONDS: u64 = 5;
const GITHUB_DEVICE_AUTH_MAX_POLL_INTERVAL_SECONDS: u64 = 30;

fn github_device_auth_service_unavailable(
    message: impl Into<String>,
) -> (HttpStatusCode, Json<ApiError>) {
    (
        HttpStatusCode::SERVICE_UNAVAILABLE,
        Json(ApiError::new(message)),
    )
}

fn oauth_token_storage_unavailable() -> (HttpStatusCode, Json<ApiError>) {
    (
        HttpStatusCode::SERVICE_UNAVAILABLE,
        Json(ApiError::with_details(
            "OAuth connection storage is not ready. Please try again shortly.",
            "oauth_token_storage_unavailable",
            json!({ "retryable": true }),
        )),
    )
}

#[derive(Clone)]
pub(crate) struct DeviceAuthRegistry {
    inner: Arc<RwLock<HashMap<Uuid, DeviceAuthSession>>>,
}

impl DeviceAuthRegistry {
    pub(crate) fn new() -> Self {
        Self {
            inner: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    pub(crate) async fn insert(&self, session: DeviceAuthSession) {
        let mut guard = self.inner.write().await;
        guard.insert(session.session_id, session);
        prune_sessions(&mut guard);
    }

    pub(crate) async fn get(&self, session_id: &Uuid) -> Option<DeviceAuthSession> {
        let mut guard = self.inner.write().await;
        prune_sessions(&mut guard);
        guard.get(session_id).cloned()
    }

    pub(crate) async fn update_status(
        &self,
        session_id: &Uuid,
        status: DeviceAuthStatus,
    ) -> Option<DeviceAuthSession> {
        let mut guard = self.inner.write().await;
        prune_sessions(&mut guard);
        let session = guard.get_mut(session_id)?;
        session.status = status;
        session.completed_at = match &session.status {
            DeviceAuthStatus::Pending => None,
            _ => Some(Utc::now()),
        };
        Some(session.clone())
    }

    pub(crate) async fn cancel(&self, session_id: &Uuid, user_id: &Uuid) -> bool {
        let mut guard = self.inner.write().await;
        prune_sessions(&mut guard);
        let Some(session) = guard.get_mut(session_id) else {
            return false;
        };
        if &session.user_id != user_id {
            return false;
        }
        if matches!(session.status, DeviceAuthStatus::Pending) {
            session.status = DeviceAuthStatus::Cancelled;
            session.completed_at = Some(Utc::now());
        }
        true
    }
}

fn prune_sessions(sessions: &mut HashMap<Uuid, DeviceAuthSession>) {
    let now = Utc::now();
    for session in sessions.values_mut() {
        if session.expires_at <= now && matches!(session.status, DeviceAuthStatus::Pending) {
            session.status = DeviceAuthStatus::Failed {
                error: "Device login timed out.".to_string(),
            };
            session.completed_at = Some(now);
        } else if !matches!(session.status, DeviceAuthStatus::Pending)
            && session.completed_at.is_none()
        {
            session.completed_at = Some(now);
        }
    }
    sessions.retain(|_, session| match session.status {
        DeviceAuthStatus::Pending => true,
        _ => session
            .completed_at
            .map(|dt| now - dt < chrono::Duration::minutes(30))
            .unwrap_or(true),
    });
}

#[derive(Clone)]
pub(crate) struct DeviceAuthSession {
    pub(crate) session_id: Uuid,
    pub(crate) user_id: Uuid,
    pub(crate) provider: String,
    pub(crate) verification_url: String,
    pub(crate) user_code: String,
    pub(crate) poll_interval_seconds: u64,
    pub(crate) expires_at: DateTime<Utc>,
    pub(crate) status: DeviceAuthStatus,
    pub(crate) completed_at: Option<DateTime<Utc>>,
    pub(crate) provider_state: DeviceAuthProviderState,
}

#[derive(Clone, Debug)]
pub(crate) enum DeviceAuthStatus {
    Pending,
    Completed {
        credential_id: Option<Uuid>,
        /// What became of the sign-in a ChatGPT sign-in was started to
        /// replace, if any.
        replacement: Option<SignInReplacement>,
    },
    Failed {
        error: String,
    },
    Cancelled,
}

#[derive(Clone)]
pub(crate) enum DeviceAuthProviderState {
    Codex {
        issuer: String,
        client_id: String,
        device_auth_id: String,
        /// The person's live ChatGPT sign-in this one was started to replace
        /// (`replacesCredentialId`), whose place it takes when it is saved if
        /// that one is still live and of the same account (`chatgpt_sign_in`).
        replaces_credential_id: Option<Uuid>,
        preserve_default: bool,
    },
    Github {
        client_id: String,
        device_code: String,
        access_token: Option<String>,
        scope: Option<String>,
    },
}

pub(crate) enum GithubDeviceAuthSessionResolution {
    Pending,
    Completed { access_token: String },
    Failed { error: String },
    Cancelled,
    NotFoundOrExpired,
}

struct GithubDeviceAuthSessionRecord {
    status: String,
    verification_url: String,
    user_code: String,
    poll_interval_seconds: u64,
    device_expires_at: DateTime<Utc>,
    assertion_expires_at: Option<DateTime<Utc>>,
    error_message: Option<String>,
    token_nonce_b64: Option<String>,
    token_ciphertext_b64: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum GithubDeviceAuthCompletionOutcome {
    Completed { completed_at: DateTime<Utc> },
    AlreadyTerminal,
    Expired,
}

struct PreparedOauthToken {
    nonce_b64: String,
    ciphertext_b64: String,
    scope: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
enum GithubDeviceAuthStartReservation {
    Reserved,
    RateLimited { retry_after_seconds: u64 },
    PendingLimitReached,
    GlobalLimitReached,
}

pub(crate) fn router() -> Router<AppState> {
    Router::new()
        .route("/me/auth/device/:provider/start", post(start_device_auth))
        .route("/me/auth/device/:session_id", get(get_device_auth_status))
        .route("/me/auth/device/:session_id", delete(cancel_device_auth))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct DeviceAuthStartResponse {
    session_id: String,
    provider: String,
    verification_url: String,
    user_code: String,
    expires_at: String,
    poll_interval_seconds: u64,
}

/// The optional body of `POST /me/auth/device/:provider/start`. A start with
/// no body, or with `null`, replaces nothing.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeviceAuthStartBody {
    /// The connection the sign-in replaces: for `codex`, one of the person's
    /// live ChatGPT sign-ins. GitHub's sign-in replaces no connection.
    #[serde(default)]
    replaces_credential_id: Option<String>,
    /// Leave the default alone until the person finishes setup. During the
    /// device flow their remaining managed allowance may have changed.
    #[serde(default)]
    preserve_default: bool,
}

/// The 422 for a `replacesCredentialId` that names no connection the sign-in
/// can replace, at a device sign-in's start and when an uploaded sign-in is
/// saved (`credentials::insert_user_credential`).
pub(crate) const CREDENTIAL_REPLACE_UNKNOWN_CODE: &str = "credential_replace_unknown";
const CREDENTIAL_REPLACE_UNKNOWN_MESSAGE: &str =
    "The connection this sign-in would replace isn't one of your ChatGPT sign-ins.";

pub(crate) fn credential_replace_unknown() -> (HttpStatusCode, Json<ApiError>) {
    (
        HttpStatusCode::UNPROCESSABLE_ENTITY,
        Json(ApiError {
            message: CREDENTIAL_REPLACE_UNKNOWN_MESSAGE.to_string(),
            code: Some(CREDENTIAL_REPLACE_UNKNOWN_CODE.to_string()),
            details: None,
        }),
    )
}

fn parse_device_auth_start_body(
    body: &[u8],
) -> Result<DeviceAuthStartBody, (HttpStatusCode, Json<ApiError>)> {
    if body.iter().all(u8::is_ascii_whitespace) {
        return Ok(DeviceAuthStartBody::default());
    }
    serde_json::from_slice::<Option<DeviceAuthStartBody>>(body)
        .map(Option::unwrap_or_default)
        .map_err(|error| bad_request(format!("invalid device login request: {error}")))
}

/// The person's own live ChatGPT sign-in that `raw` names, which a Codex
/// device sign-in may replace, or the 422 that refuses it. The reserved
/// managed id is never one (`credentials::load_owned_live_credential`).
async fn replaced_chatgpt_sign_in(
    state: &AppState,
    user_id: &Uuid,
    raw: &str,
) -> Result<Uuid, (HttpStatusCode, Json<ApiError>)> {
    let credential_id = Uuid::parse_str(raw.trim()).map_err(|_| credential_replace_unknown())?;
    let connection = state
        .pool
        .get()
        .await
        .map_err(|error| internal_error(format!("failed to get connection: {error}")))?;
    match credentials::load_owned_live_credential(&*connection, user_id, &credential_id).await? {
        Some(credential) if credential.kind == credentials::CREDENTIAL_KIND_CODEX_AUTH_JSON => {
            Ok(credential_id)
        }
        _ => Err(credential_replace_unknown()),
    }
}

/// What saving a ChatGPT sign-in did with the sign-in it named to replace
/// (`replacesCredentialId`): a device sign-in when it was started, an
/// uploaded one (Reconnect) in the request that saves it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SignInReplacement {
    /// It took that sign-in's place, which was still one of the person's live
    /// ChatGPT sign-ins and of the same ChatGPT account: its name, its
    /// default and its agents, and that one was retired in the same
    /// transaction.
    Replaced { id: Uuid, was_default: bool },
    /// That sign-in is of another ChatGPT account, so this one was saved as a
    /// new connection beside it, which stays.
    DifferentAccount,
    /// Which ChatGPT account one of the two is of could not be read, so they
    /// are not taken for one: this one was saved as a new connection beside
    /// that one, which stays.
    AccountUnknown,
    /// That sign-in was removed meanwhile, so this one was saved as a new one.
    /// Only a device sign-in ends so: an upload that names a sign-in which is
    /// not there is refused instead.
    Gone,
}

impl SignInReplacement {
    /// How a route's answer says what became of the sign-in a new one named
    /// to replace: whether it took that one's place (`replaced`), and why not
    /// (`reason`). Neither when it named none.
    pub(crate) fn answer(replacement: Option<Self>) -> (Option<bool>, Option<&'static str>) {
        match replacement {
            None => (None, None),
            Some(Self::Replaced { .. }) => (Some(true), None),
            Some(Self::DifferentAccount) => (Some(false), Some("different_account")),
            Some(Self::AccountUnknown) => (Some(false), Some("account_unknown")),
            Some(Self::Gone) => (Some(false), Some("gone")),
        }
    }
}

/// The name a finished ChatGPT sign-in is saved with, and what became of the
/// sign-in it was started to replace, if any.
pub(crate) struct ChatGptSignIn {
    pub(crate) label: CredentialLabel,
    pub(crate) replacement: Option<SignInReplacement>,
}

/// Whether two ChatGPT sign-ins are of one ChatGPT account, decided only on
/// account ids both of them name.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AccountMatch {
    Same,
    Different,
    Unknown,
}

fn chatgpt_account_match(replaced: Option<&str>, new: Option<&str>) -> AccountMatch {
    match (known_account_id(replaced), known_account_id(new)) {
        (Some(replaced), Some(new)) if replaced == new => AccountMatch::Same,
        (Some(_), Some(_)) => AccountMatch::Different,
        _ => AccountMatch::Unknown,
    }
}

fn known_account_id(id: Option<&str>) -> Option<&str> {
    id.map(str::trim).filter(|id| !id.is_empty())
}

/// The ChatGPT account a saved sign-in is of: its metadata's `account_id`,
/// or, for one saved before device sign-ins stored it, the account its own
/// sealed auth.json names (`tokens.account_id`, else its ID token's claim).
/// The auth.json is opened as a lease opens it, read for that one id and
/// dropped; none of it is kept. None when neither says.
fn saved_chatgpt_account_id(
    keys: &CredentialKeyRing,
    metadata_account_id: Option<&str>,
    nonce_b64: &str,
    ciphertext_b64: &str,
) -> Option<String> {
    if let Some(account_id) = known_account_id(metadata_account_id) {
        return Some(account_id.to_string());
    }
    let auth_json =
        credentials::decode_authoritative_credential_payload(keys, nonce_b64, ciphertext_b64)
            .ok()?;
    auth_json_chatgpt_account_id(&auth_json)
}

/// The ChatGPT account an auth.json names: `tokens.account_id`, else its ID
/// token's claim. A saved sign-in's own is read so, and an uploaded one's
/// before it is saved, so the two are compared by one rule. None when neither
/// says.
pub(crate) fn auth_json_chatgpt_account_id(auth_json: &JsonValue) -> Option<String> {
    let tokens = auth_json.get("tokens")?;
    known_account_id(tokens.get("account_id").and_then(JsonValue::as_str))
        .map(str::to_string)
        .or_else(|| {
            tokens
                .get("id_token")
                .and_then(JsonValue::as_str)
                .and_then(extract_chatgpt_account_id)
        })
}

/// Decides, in the transaction that saves a finished ChatGPT device sign-in
/// (`credentials::insert_user_credential`), what it is called and whether it
/// takes the place of the sign-in it was started to replace. An uploaded
/// sign-in that names the one it replaces (Reconnect) is decided here too,
/// and keeps the name the person gave it.
///
/// It does when that sign-in is still one of the person's live ChatGPT
/// sign-ins and both name the same ChatGPT account: `account_id`, the new
/// sign-in's from its tokens, and the old one's (`saved_chatgpt_account_id`).
/// The new one then takes its name, and the saving transaction gives it the
/// old one's default and agents and retires the old one, so nothing is left
/// for Studio to finish. The old row is locked here, before any agent row, as
/// a revoke locks them, and without blocking the key-share locks agent writes
/// take on it. Otherwise, the old one gone, revoked, of another account or of
/// an account that cannot be read, the new one is a sign-in like any other,
/// with the numbered default name (`credential_labels::chatgpt_sign_in_label`). A number is
/// free when no live connection of the person's and none of their agents that
/// are not deleted goes by it: an agent outlives a removed connection with the
/// connection's name, so a later sign-in must not give a second agent that
/// name. The lock on the person's connection names makes two sign-ins that
/// finish together take different numbers.
pub(crate) async fn chatgpt_sign_in(
    transaction: &Transaction<'_>,
    keys: &CredentialKeyRing,
    user_id: Uuid,
    replaces: Option<Uuid>,
    account_id: Option<&str>,
) -> Result<ChatGptSignIn, (HttpStatusCode, Json<ApiError>)> {
    let reserved = crate::config::managed_ai_credential_id();
    let replaced = match replaces {
        Some(replaced_id) => transaction
            .query_opt(
                "select label, is_default, metadata->>'account_id' as account_id,
                        nonce_b64, ciphertext_b64
                 from user_credentials
                 where id = $1 and user_id = $2 and id <> $3
                   and kind = 'codex_auth_json' and revoked_at is null
                 for no key update",
                &[&replaced_id, &user_id, &reserved],
            )
            .await
            .map_err(|error| {
                internal_error(format!("failed to load the replaced credential: {error}"))
            })?
            .map(|row| (replaced_id, row)),
        None => None,
    };
    let (replacement, replaced_label) = match (replaces, replaced) {
        (None, _) => (None, None),
        (Some(_), None) => (Some(SignInReplacement::Gone), None),
        (Some(_), Some((id, row))) => {
            let replaced_account = saved_chatgpt_account_id(
                keys,
                row.get("account_id"),
                row.get("nonce_b64"),
                row.get("ciphertext_b64"),
            );
            match chatgpt_account_match(replaced_account.as_deref(), account_id) {
                AccountMatch::Same => {
                    let replacement = SignInReplacement::Replaced {
                        id,
                        was_default: row.get("is_default"),
                    };
                    (Some(replacement), row.get::<_, Option<String>>("label"))
                }
                AccountMatch::Different => (Some(SignInReplacement::DifferentAccount), None),
                AccountMatch::Unknown => (Some(SignInReplacement::AccountUnknown), None),
            }
        }
    };

    let mut taken: Vec<String> = transaction
        .query(
            "select label from user_credentials
             where user_id = $1 and revoked_at is null and id <> $2 and label is not null",
            &[&user_id, &reserved],
        )
        .await
        .map_err(|error| internal_error(format!("failed to load connection names: {error}")))?
        .iter()
        .map(|row| row.get("label"))
        .collect();
    taken.extend(
        transaction
            .query(
                "select display_name from user_agents
                 where user_id = $1 and deleted_at is null and display_name is not null",
                &[&user_id],
            )
            .await
            .map_err(|error| internal_error(format!("failed to load agent names: {error}")))?
            .iter()
            .map(|row| row.get::<_, String>("display_name")),
    );
    Ok(ChatGptSignIn {
        label: credential_labels::chatgpt_sign_in_label(
            replaced_label.as_deref(),
            taken.iter().map(String::as_str),
        ),
        replacement,
    })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct DeviceAuthStatusResponse {
    session_id: String,
    provider: String,
    status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    verification_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    user_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    expires_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    poll_interval_seconds: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    credential_id: Option<String>,
    /// For a finished ChatGPT sign-in started with `replacesCredentialId`:
    /// whether it took that sign-in's place.
    #[serde(skip_serializing_if = "Option::is_none")]
    replaced: Option<bool>,
    /// Why it did not: `different_account`, `account_unknown` or `gone`.
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

fn github_device_auth_assertion_expires_at(completed_at: DateTime<Utc>) -> DateTime<Utc> {
    completed_at + chrono::Duration::minutes(GITHUB_DEVICE_AUTH_ASSERTION_TTL_MINUTES)
}

fn github_device_auth_completion_outcome(
    status: &str,
    device_expires_at: DateTime<Utc>,
    now: DateTime<Utc>,
) -> GithubDeviceAuthCompletionOutcome {
    if status != "pending" {
        GithubDeviceAuthCompletionOutcome::AlreadyTerminal
    } else if device_expires_at <= now {
        GithubDeviceAuthCompletionOutcome::Expired
    } else {
        GithubDeviceAuthCompletionOutcome::Completed { completed_at: now }
    }
}

fn github_device_auth_expires_at(
    now: DateTime<Utc>,
    provider_expires_in_seconds: u64,
) -> DateTime<Utc> {
    let lifetime_seconds = if provider_expires_in_seconds == 0 {
        GITHUB_DEVICE_AUTH_DEFAULT_LIFETIME_SECONDS
    } else {
        provider_expires_in_seconds.min(GITHUB_DEVICE_AUTH_MAX_LIFETIME_SECONDS)
    };
    now + chrono::Duration::seconds(i64::try_from(lifetime_seconds).unwrap_or(900))
}

fn github_device_auth_poll_interval(provider_interval_seconds: u64) -> u64 {
    if provider_interval_seconds == 0 {
        GITHUB_DEVICE_AUTH_DEFAULT_POLL_INTERVAL_SECONDS
    } else {
        provider_interval_seconds.min(GITHUB_DEVICE_AUTH_MAX_POLL_INTERVAL_SECONDS)
    }
}

async fn github_device_auth_sessions_table_exists(
    client: &impl GenericClient,
) -> Result<bool, tokio_postgres::Error> {
    client
        .query_one(
            "select to_regclass('public.github_device_auth_sessions') is not null as exists",
            &[],
        )
        .await
        .map(|row| row.get::<_, bool>("exists"))
}

async fn github_device_auth_start_storage_ready(
    client: &impl GenericClient,
) -> Result<bool, tokio_postgres::Error> {
    client
        .query_one(
            "select
               to_regclass('public.github_device_auth_sessions') is not null
               and to_regclass('public.github_device_auth_start_attempts') is not null
               and exists (
                 select 1 from information_schema.columns
                 where table_schema = 'public'
                   and table_name = 'github_device_auth_sessions'
                   and column_name = 'poll_owner_id'
               )
               and exists (
                 select 1 from information_schema.columns
                 where table_schema = 'public'
                   and table_name = 'github_device_auth_sessions'
                   and column_name = 'poll_lease_expires_at'
               ) as ready",
            &[],
        )
        .await
        .map(|row| row.get::<_, bool>("ready"))
}

async fn reserve_github_device_auth_start(
    pool: &PgPool,
    user_id: Uuid,
    attempt_id: Uuid,
) -> Result<GithubDeviceAuthStartReservation, (HttpStatusCode, Json<ApiError>)> {
    let mut connection = pool
        .get()
        .await
        .map_err(|error| internal_error(format!("failed to get connection: {error}")))?;
    let ready = github_device_auth_start_storage_ready(&*connection)
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to inspect GitHub device auth start storage: {error}"
            ))
        })?;
    if !ready {
        return Err(github_device_auth_service_unavailable(
            "GitHub connection storage is not ready. Please try again shortly.",
        ));
    }

    let transaction = connection.transaction().await.map_err(|error| {
        internal_error(format!(
            "failed to start GitHub device auth reservation transaction: {error}"
        ))
    })?;
    let global_lock_key = "github-device-auth-start:global";
    let user_lock_key = format!("github-device-auth-start:user:{user_id}");
    transaction
        .query_one(
            "select pg_advisory_xact_lock(hashtextextended($1, 0))",
            &[&global_lock_key],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to serialize GitHub device auth starts: {error}"
            ))
        })?;
    transaction
        .query_one(
            "select pg_advisory_xact_lock(hashtextextended($1, 0))",
            &[&user_lock_key],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to serialize GitHub device auth user starts: {error}"
            ))
        })?;

    transaction
        .execute(
            "update github_device_auth_sessions
             set status = 'failed',
                 completed_at = now(),
                 assertion_expires_at = null,
                 error_message = case
                   when device_expires_at <= now() then $2
                   else $3
                 end,
                 token_nonce_b64 = null,
                 token_ciphertext_b64 = null,
                 token_scope = null,
                 poll_owner_id = null,
                 poll_lease_expires_at = null,
                 updated_at = now()
             where user_id = $1
               and status = 'pending'
               and (
                 device_expires_at <= now()
                 or poll_owner_id is null
                 or poll_lease_expires_at is null
                 or poll_lease_expires_at <= now()
               )",
            &[
                &user_id,
                &GITHUB_DEVICE_AUTH_TIMED_OUT_MESSAGE,
                &GITHUB_DEVICE_AUTH_INTERRUPTED_MESSAGE,
            ],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to expire orphaned GitHub device auth sessions: {error}"
            ))
        })?;
    transaction
        .execute(
            "delete from github_device_auth_start_attempts
             where user_id = $1
               and created_at <= now() - ($2::bigint * interval '1 minute')",
            &[
                &user_id,
                &GITHUB_DEVICE_AUTH_START_ATTEMPT_RETENTION_MINUTES,
            ],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to prune GitHub device auth start attempts: {error}"
            ))
        })?;

    let recent = transaction
        .query_one(
            "select count(*)::bigint as attempt_count, min(created_at) as oldest_attempt
             from github_device_auth_start_attempts
             where user_id = $1
               and created_at > now() - ($2::bigint * interval '1 second')",
            &[&user_id, &GITHUB_DEVICE_AUTH_START_RATE_WINDOW_SECONDS],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to inspect GitHub device auth start rate: {error}"
            ))
        })?;
    let attempt_count: i64 = recent.get("attempt_count");
    if attempt_count >= GITHUB_DEVICE_AUTH_START_RATE_LIMIT {
        let oldest_attempt: Option<DateTime<Utc>> = recent.get("oldest_attempt");
        let retry_after_seconds = oldest_attempt
            .map(|value| {
                (value + chrono::Duration::seconds(GITHUB_DEVICE_AUTH_START_RATE_WINDOW_SECONDS)
                    - Utc::now())
                .num_seconds()
                .max(1) as u64
            })
            .unwrap_or(1);
        transaction.commit().await.map_err(|error| {
            internal_error(format!(
                "failed to finish GitHub device auth rate-limit transaction: {error}"
            ))
        })?;
        return Ok(GithubDeviceAuthStartReservation::RateLimited {
            retry_after_seconds,
        });
    }

    let active = transaction
        .query_one(
            "select
               (
                 (select count(*) from github_device_auth_sessions
                  where user_id = $1
                    and status = 'pending'
                    and device_expires_at > now()
                    and poll_lease_expires_at > now())
                 +
                 (select count(*) from github_device_auth_start_attempts
                  where user_id = $1
                    and completed_at is null
                    and reservation_expires_at > now())
               )::bigint as user_active,
               (
                 (select count(*) from github_device_auth_sessions
                  where status = 'pending'
                    and device_expires_at > now()
                    and poll_lease_expires_at > now())
                 +
                 (select count(*) from github_device_auth_start_attempts
                  where completed_at is null
                    and reservation_expires_at > now())
               )::bigint as global_active",
            &[&user_id],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to inspect active GitHub device auth starts: {error}"
            ))
        })?;
    let user_active: i64 = active.get("user_active");
    let global_active: i64 = active.get("global_active");
    let limit_outcome = if user_active >= GITHUB_DEVICE_AUTH_PENDING_PER_USER_LIMIT {
        Some(GithubDeviceAuthStartReservation::PendingLimitReached)
    } else if global_active >= GITHUB_DEVICE_AUTH_PENDING_GLOBAL_LIMIT {
        Some(GithubDeviceAuthStartReservation::GlobalLimitReached)
    } else {
        None
    };
    if let Some(outcome) = limit_outcome {
        transaction.commit().await.map_err(|error| {
            internal_error(format!(
                "failed to finish GitHub device auth capacity transaction: {error}"
            ))
        })?;
        return Ok(outcome);
    }

    transaction
        .execute(
            "insert into github_device_auth_start_attempts (
               attempt_id, user_id, reservation_expires_at
             ) values (
               $1, $2, now() + ($3::bigint * interval '1 second')
             )",
            &[
                &attempt_id,
                &user_id,
                &GITHUB_DEVICE_AUTH_START_RESERVATION_SECONDS,
            ],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to reserve GitHub device auth start: {error}"
            ))
        })?;
    transaction.commit().await.map_err(|error| {
        internal_error(format!(
            "failed to commit GitHub device auth start reservation: {error}"
        ))
    })?;
    Ok(GithubDeviceAuthStartReservation::Reserved)
}

async fn release_github_device_auth_start(
    pool: &PgPool,
    user_id: Uuid,
    attempt_id: Uuid,
) -> Result<(), (HttpStatusCode, Json<ApiError>)> {
    let connection = pool
        .get()
        .await
        .map_err(|error| internal_error(format!("failed to get connection: {error}")))?;
    connection
        .execute(
            "update github_device_auth_start_attempts
             set completed_at = coalesce(completed_at, now()),
                 reservation_expires_at = least(reservation_expires_at, now())
             where attempt_id = $1 and user_id = $2",
            &[&attempt_id, &user_id],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to release GitHub device auth start reservation: {error}"
            ))
        })?;
    Ok(())
}

async fn prune_expired_github_device_auth_sessions(
    client: &impl GenericClient,
) -> Result<u64, tokio_postgres::Error> {
    let deleted_sessions = client
        .execute(
            "delete from github_device_auth_sessions
             where (
               status <> 'pending'
               and (
                 (assertion_expires_at is not null and assertion_expires_at <= now())
                 or (
                   assertion_expires_at is null
                   and completed_at <= now() - ($1::bigint * interval '1 minute')
                 )
               )
             )
             or (
               status = 'pending'
               and device_expires_at <= now() - ($1::bigint * interval '1 minute')
             )",
            &[&GITHUB_DEVICE_AUTH_TERMINAL_RETENTION_MINUTES],
        )
        .await?;
    let deleted_attempts = client
        .execute(
            "delete from github_device_auth_start_attempts
             where ctid in (
               select ctid
               from github_device_auth_start_attempts
               where created_at <= now() - ($1::bigint * interval '1 minute')
               order by created_at asc
               limit 1000
             )",
            &[&GITHUB_DEVICE_AUTH_START_ATTEMPT_RETENTION_MINUTES],
        )
        .await?;
    Ok(deleted_sessions.saturating_add(deleted_attempts))
}

async fn insert_github_device_auth_session(
    state: &AppState,
    session: &DeviceAuthSession,
    attempt_id: Uuid,
) -> Result<(), (HttpStatusCode, Json<ApiError>)> {
    // PostgreSQL `integer` is INT4, so tokio-postgres requires an i32 here.
    // Passing an i64 fails client-side with "error serializing parameter 4"
    // before the insert reaches PostgreSQL.
    let poll_interval_seconds = i32::try_from(session.poll_interval_seconds)
        .map_err(|_| internal_error("GitHub device auth poll interval is invalid"))?;
    let poll_lease_expires_at =
        Utc::now() + chrono::Duration::seconds(GITHUB_DEVICE_AUTH_POLL_LEASE_SECONDS);
    let mut connection = state
        .pool
        .get()
        .await
        .map_err(|error| internal_error(format!("failed to get connection: {error}")))?;
    let transaction = connection.transaction().await.map_err(|error| {
        internal_error(format!(
            "failed to start GitHub device auth persistence transaction: {error}"
        ))
    })?;
    let global_lock_key = "github-device-auth-start:global";
    let user_lock_key = format!("github-device-auth-start:user:{}", session.user_id);
    transaction
        .query_one(
            "select pg_advisory_xact_lock(hashtextextended($1, 0))",
            &[&global_lock_key],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to serialize GitHub device auth persistence: {error}"
            ))
        })?;
    transaction
        .query_one(
            "select pg_advisory_xact_lock(hashtextextended($1, 0))",
            &[&user_lock_key],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to serialize GitHub device auth user persistence: {error}"
            ))
        })?;
    let reservation_active = transaction
        .query_opt(
            "select 1
             from github_device_auth_start_attempts
             where attempt_id = $1
               and user_id = $2
               and completed_at is null
               and reservation_expires_at > now()
             for update",
            &[&attempt_id, &session.user_id],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to lock GitHub device auth start reservation: {error}"
            ))
        })?
        .is_some();
    if !reservation_active {
        transaction.commit().await.map_err(|error| {
            internal_error(format!(
                "failed to finish expired GitHub device auth reservation: {error}"
            ))
        })?;
        return Err((
            HttpStatusCode::CONFLICT,
            Json(ApiError::with_details(
                "The GitHub connection request took too long to start. Try again.",
                "github_device_auth_start_expired",
                json!({ "retryable": true }),
            )),
        ));
    }

    match transaction
        .execute(
            "insert into github_device_auth_sessions (
               session_id,
               user_id,
               status,
               verification_url,
               user_code,
               poll_interval_seconds,
               device_expires_at,
               poll_owner_id,
               poll_lease_expires_at
             ) values ($1, $2, 'pending', $3, $4, $5, $6, $1, $7)",
            &[
                &session.session_id,
                &session.user_id,
                &session.verification_url,
                &session.user_code,
                &poll_interval_seconds,
                &session.expires_at,
                &poll_lease_expires_at,
            ],
        )
        .await
    {
        Ok(_) => {}
        Err(error)
            if error
                .as_db_error()
                .map(|db| db.code() == &SqlState::UNDEFINED_TABLE)
                .unwrap_or(false) =>
        {
            return Err(github_device_auth_service_unavailable(
                "GitHub connection storage is not ready. Please try again shortly.",
            ));
        }
        Err(error) => {
            return Err(internal_error(format!(
                "failed to persist GitHub device auth session: {error}"
            )));
        }
    }

    let released = transaction
        .execute(
            "update github_device_auth_start_attempts
             set completed_at = now(), reservation_expires_at = now()
             where attempt_id = $1 and user_id = $2 and completed_at is null",
            &[&attempt_id, &session.user_id],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to complete GitHub device auth start reservation: {error}"
            ))
        })?;
    if released != 1 {
        return Err(internal_error(
            "GitHub device auth start reservation changed before persistence",
        ));
    }
    transaction.commit().await.map_err(|error| {
        internal_error(format!(
            "failed to commit GitHub device auth session: {error}"
        ))
    })?;

    if let Err(error) = prune_expired_github_device_auth_sessions(&*connection).await {
        tracing::warn!(
            ?error,
            "failed to prune expired GitHub device auth sessions"
        );
    }
    Ok(())
}

fn github_device_auth_record_from_row(row: Row) -> GithubDeviceAuthSessionRecord {
    let poll_interval_seconds = row
        .get::<_, i64>("poll_interval_seconds")
        .try_into()
        .unwrap_or(1);
    GithubDeviceAuthSessionRecord {
        status: row.get("status"),
        verification_url: row.get("verification_url"),
        user_code: row.get("user_code"),
        poll_interval_seconds,
        device_expires_at: row.get("device_expires_at"),
        assertion_expires_at: row.get("assertion_expires_at"),
        error_message: row.get("error_message"),
        token_nonce_b64: row.get("token_nonce_b64"),
        token_ciphertext_b64: row.get("token_ciphertext_b64"),
    }
}

async fn load_github_device_auth_session_record(
    state: &AppState,
    user_id: Uuid,
    session_id: Uuid,
) -> Result<Option<GithubDeviceAuthSessionRecord>, (HttpStatusCode, Json<ApiError>)> {
    let connection = state
        .pool
        .get()
        .await
        .map_err(|error| internal_error(format!("failed to get connection: {error}")))?;
    let table_exists = github_device_auth_sessions_table_exists(&*connection)
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to inspect GitHub device auth storage: {error}"
            ))
        })?;
    if !table_exists {
        return Ok(None);
    }

    connection
        .execute(
            "delete from github_device_auth_sessions
             where session_id = $1
               and user_id = $2
               and status <> 'pending'
               and (
                 (assertion_expires_at is not null and assertion_expires_at <= now())
                 or (
                   assertion_expires_at is null
                   and completed_at <= now() - ($3::bigint * interval '1 minute')
                 )
               )",
            &[
                &session_id,
                &user_id,
                &GITHUB_DEVICE_AUTH_TERMINAL_RETENTION_MINUTES,
            ],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to prune GitHub device auth session: {error}"
            ))
        })?;

    connection
        .execute(
            "update github_device_auth_sessions
             set status = 'failed',
                 completed_at = now(),
                 error_message = case
                   when device_expires_at <= now() then $3
                   else $4
                 end,
                 poll_owner_id = null,
                 poll_lease_expires_at = null,
                 updated_at = now()
             where session_id = $1
               and user_id = $2
               and status = 'pending'
               and (
                 device_expires_at <= now()
                 or poll_owner_id is null
                 or poll_lease_expires_at is null
                 or poll_lease_expires_at <= now()
               )",
            &[
                &session_id,
                &user_id,
                &GITHUB_DEVICE_AUTH_TIMED_OUT_MESSAGE,
                &GITHUB_DEVICE_AUTH_INTERRUPTED_MESSAGE,
            ],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to expire GitHub device auth session: {error}"
            ))
        })?;

    let row = connection
        .query_opt(
            "select
               status,
               verification_url,
               user_code,
               poll_interval_seconds::bigint as poll_interval_seconds,
               device_expires_at,
               assertion_expires_at,
               error_message,
               token_nonce_b64,
               token_ciphertext_b64
             from github_device_auth_sessions
             where session_id = $1 and user_id = $2",
            &[&session_id, &user_id],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to load GitHub device auth session: {error}"
            ))
        })?;

    Ok(row.map(github_device_auth_record_from_row))
}

async fn cancel_github_device_auth_session(
    state: &AppState,
    user_id: Uuid,
    session_id: Uuid,
) -> Result<bool, (HttpStatusCode, Json<ApiError>)> {
    let connection = state
        .pool
        .get()
        .await
        .map_err(|error| internal_error(format!("failed to get connection: {error}")))?;
    let table_exists = github_device_auth_sessions_table_exists(&*connection)
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to inspect GitHub device auth storage: {error}"
            ))
        })?;
    if !table_exists {
        return Ok(false);
    }

    let transitioned = connection
        .query_opt(
            "update github_device_auth_sessions
             set status = case
                   when device_expires_at <= now() then 'failed'
                   else 'cancelled'
                 end,
                 completed_at = now(),
                 error_message = case
                   when device_expires_at <= now() then $3
                   else null
                 end,
                 poll_owner_id = null,
                 poll_lease_expires_at = null,
                 updated_at = now()
             where session_id = $1
               and user_id = $2
               and status = 'pending'
             returning status",
            &[&session_id, &user_id, &GITHUB_DEVICE_AUTH_TIMED_OUT_MESSAGE],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to cancel GitHub device auth session: {error}"
            ))
        })?;
    if transitioned.is_some() {
        return Ok(true);
    }

    connection
        .query_opt(
            "select 1 from github_device_auth_sessions where session_id = $1 and user_id = $2",
            &[&session_id, &user_id],
        )
        .await
        .map(|row| row.is_some())
        .map_err(|error| {
            internal_error(format!(
                "failed to load GitHub device auth session after cancel: {error}"
            ))
        })
}

async fn fail_github_device_auth_session(
    state: &AppState,
    user_id: Uuid,
    session_id: Uuid,
    error_message: &str,
) -> Result<bool, (HttpStatusCode, Json<ApiError>)> {
    let connection = state
        .pool
        .get()
        .await
        .map_err(|error| internal_error(format!("failed to get connection: {error}")))?;
    let changed = connection
        .execute(
            "update github_device_auth_sessions
             set status = 'failed',
                 completed_at = now(),
                 error_message = $3,
                 poll_owner_id = null,
                 poll_lease_expires_at = null,
                 updated_at = now()
             where session_id = $1
               and user_id = $2
               and status = 'pending'",
            &[&session_id, &user_id, &error_message],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to fail GitHub device auth session: {error}"
            ))
        })?;
    Ok(changed == 1)
}

async fn renew_github_device_auth_poll_lease(
    state: &AppState,
    user_id: Uuid,
    session_id: Uuid,
) -> Result<bool, (HttpStatusCode, Json<ApiError>)> {
    let connection = state
        .pool
        .get()
        .await
        .map_err(|error| internal_error(format!("failed to get connection: {error}")))?;
    let changed = connection
        .execute(
            "update github_device_auth_sessions
             set poll_lease_expires_at = now() + ($3::bigint * interval '1 second'),
                 updated_at = now()
             where session_id = $1
               and user_id = $2
               and status = 'pending'
               and poll_owner_id = $1
               and poll_lease_expires_at > now()
               and device_expires_at > now()",
            &[
                &session_id,
                &user_id,
                &GITHUB_DEVICE_AUTH_POLL_LEASE_SECONDS,
            ],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to renew GitHub device auth poll lease: {error}"
            ))
        })?;
    Ok(changed == 1)
}

async fn complete_github_device_auth_session(
    state: &AppState,
    user_id: Uuid,
    session_id: Uuid,
    access_token: &str,
    scope: Option<&str>,
) -> Result<GithubDeviceAuthCompletionOutcome, (HttpStatusCode, Json<ApiError>)> {
    let keys = state.config.credential_keys.as_ref().ok_or_else(|| {
        github_device_auth_service_unavailable(GITHUB_DEVICE_AUTH_STORAGE_UNAVAILABLE_MESSAGE)
    })?;
    let completed_at = Utc::now();
    let assertion_expires_at = github_device_auth_assertion_expires_at(completed_at);
    let prepared = prepare_oauth_token(
        keys,
        access_token,
        scope,
        Some((session_id, assertion_expires_at)),
    )?;

    let mut connection = state
        .pool
        .get()
        .await
        .map_err(|error| internal_error(format!("failed to get connection: {error}")))?;
    ensure_user_oauth_tokens_storage_ready(&*connection).await?;
    let transaction = connection
        .transaction()
        .await
        .map_err(|error| internal_error(format!("failed to start transaction: {error}")))?;

    let row = transaction
        .query_opt(
            "select status, device_expires_at
             from github_device_auth_sessions
             where session_id = $1 and user_id = $2
             for update",
            &[&session_id, &user_id],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to lock GitHub device auth session: {error}"
            ))
        })?;
    let Some(row) = row else {
        transaction.commit().await.map_err(|error| {
            internal_error(format!(
                "failed to finish missing GitHub device auth session transaction: {error}"
            ))
        })?;
        return Ok(GithubDeviceAuthCompletionOutcome::AlreadyTerminal);
    };
    let status: String = row.get("status");
    let device_expires_at: DateTime<Utc> = row.get("device_expires_at");
    let outcome = github_device_auth_completion_outcome(&status, device_expires_at, completed_at);

    match outcome {
        GithubDeviceAuthCompletionOutcome::AlreadyTerminal => {
            transaction.commit().await.map_err(|error| {
                internal_error(format!(
                    "failed to finish GitHub device auth transaction: {error}"
                ))
            })?;
            Ok(outcome)
        }
        GithubDeviceAuthCompletionOutcome::Expired => {
            transaction
                .execute(
                    "update github_device_auth_sessions
                     set status = 'failed',
                         completed_at = $3,
                         error_message = $4,
                         poll_owner_id = null,
                         poll_lease_expires_at = null,
                         updated_at = now()
                     where session_id = $1 and user_id = $2 and status = 'pending'",
                    &[
                        &session_id,
                        &user_id,
                        &completed_at,
                        &GITHUB_DEVICE_AUTH_TIMED_OUT_MESSAGE,
                    ],
                )
                .await
                .map_err(|error| {
                    internal_error(format!(
                        "failed to expire GitHub device auth session: {error}"
                    ))
                })?;
            transaction.commit().await.map_err(|error| {
                internal_error(format!(
                    "failed to commit expired GitHub device auth session: {error}"
                ))
            })?;
            Ok(outcome)
        }
        GithubDeviceAuthCompletionOutcome::Completed { .. } => {
            upsert_prepared_user_oauth_access_token(
                &transaction,
                user_id,
                USER_OAUTH_TOKEN_PROVIDER_GITHUB,
                &prepared,
            )
            .await
            .map_err(|error| internal_error(format!("failed to upsert oauth token: {error}")))?;

            let scope = prepared.scope.as_deref();
            let changed = transaction
                .execute(
                    "update github_device_auth_sessions
                     set status = 'completed',
                         completed_at = $3,
                         assertion_expires_at = $4,
                         error_message = null,
                         token_nonce_b64 = $5,
                         token_ciphertext_b64 = $6,
                         token_scope = $7,
                         poll_owner_id = null,
                         poll_lease_expires_at = null,
                         updated_at = now()
                     where session_id = $1 and user_id = $2 and status = 'pending'",
                    &[
                        &session_id,
                        &user_id,
                        &completed_at,
                        &assertion_expires_at,
                        &prepared.nonce_b64,
                        &prepared.ciphertext_b64,
                        &scope,
                    ],
                )
                .await
                .map_err(|error| {
                    internal_error(format!(
                        "failed to complete GitHub device auth session: {error}"
                    ))
                })?;
            if changed != 1 {
                return Err(internal_error(
                    "GitHub device auth session changed while completing",
                ));
            }
            transaction.commit().await.map_err(|error| {
                internal_error(format!(
                    "failed to commit GitHub device auth session: {error}"
                ))
            })?;
            Ok(outcome)
        }
    }
}

fn github_device_auth_status_response(
    session_id: Uuid,
    record: GithubDeviceAuthSessionRecord,
) -> Result<DeviceAuthStatusResponse, (HttpStatusCode, Json<ApiError>)> {
    let (status, error, include_codes) = match record.status.as_str() {
        "pending" => ("pending".to_string(), None, true),
        "completed" => ("completed".to_string(), None, false),
        "cancelled" => ("cancelled".to_string(), None, false),
        "failed" => (
            "failed".to_string(),
            Some(
                record
                    .error_message
                    .clone()
                    .unwrap_or_else(|| "GitHub device login failed.".to_string()),
            ),
            false,
        ),
        _ => {
            return Err(internal_error(
                "GitHub device auth session status is invalid",
            ))
        }
    };

    Ok(DeviceAuthStatusResponse {
        session_id: session_id.to_string(),
        provider: "github".to_string(),
        status,
        verification_url: include_codes.then(|| record.verification_url),
        user_code: include_codes.then(|| record.user_code),
        expires_at: include_codes.then(|| record.device_expires_at.to_rfc3339()),
        poll_interval_seconds: include_codes.then_some(record.poll_interval_seconds),
        credential_id: None,
        replaced: None,
        reason: None,
        error,
    })
}

async fn start_device_auth(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(provider): AxumPath<String>,
    body: Bytes,
) -> Result<Json<DeviceAuthStartResponse>, (HttpStatusCode, Json<ApiError>)> {
    let provider = provider.trim().to_ascii_lowercase();

    let context = authenticate_request(&state.config, &headers).await?;
    let user_id = require_user_session(&context)?;
    let start = parse_device_auth_start_body(&body)?;
    let now = Utc::now();
    let session_id = Uuid::new_v4();
    match provider.as_str() {
        "codex" => {
            // Checked before OpenAI issues a code, so a refused start leaves
            // nothing behind.
            let replaces_credential_id = match start.replaces_credential_id.as_deref() {
                Some(raw) => Some(replaced_chatgpt_sign_in(&state, &user_id, raw).await?),
                None => None,
            };
            let issuer = read_env_trimmed("CODEX_DEVICE_AUTH_ISSUER")
                .unwrap_or_else(|| DEFAULT_CODEX_ISSUER.to_string());
            let client_id = read_env_trimmed("CODEX_DEVICE_AUTH_CLIENT_ID")
                .unwrap_or_else(|| DEFAULT_CODEX_CLIENT_ID.to_string());
            let challenge = request_codex_user_code(&state, &issuer, &client_id).await?;

            let expires_at = now + chrono::Duration::minutes(15);
            let verification_url = format!("{}/codex/device", issuer.trim_end_matches('/'));

            let session = DeviceAuthSession {
                session_id,
                user_id,
                provider: "codex".to_string(),
                verification_url: verification_url.clone(),
                user_code: challenge.user_code.clone(),
                poll_interval_seconds: challenge.interval.max(1),
                expires_at,
                status: DeviceAuthStatus::Pending,
                completed_at: None,
                provider_state: DeviceAuthProviderState::Codex {
                    issuer: issuer.clone(),
                    client_id: client_id.clone(),
                    device_auth_id: challenge.device_auth_id.clone(),
                    replaces_credential_id,
                    preserve_default: start.preserve_default && replaces_credential_id.is_none(),
                },
            };

            state.device_auth_sessions.insert(session).await;
            tokio::spawn(poll_codex_device_auth(state.clone(), session_id));

            Ok(Json(DeviceAuthStartResponse {
                session_id: session_id.to_string(),
                provider: "codex".to_string(),
                verification_url,
                user_code: challenge.user_code,
                expires_at: expires_at.to_rfc3339(),
                poll_interval_seconds: challenge.interval.max(1),
            }))
        }
        "github" => {
            if start.replaces_credential_id.is_some() {
                return Err(credential_replace_unknown());
            }
            if state.config.credential_keys.is_none() {
                return Err(github_device_auth_service_unavailable(
                    GITHUB_DEVICE_AUTH_STORAGE_UNAVAILABLE_MESSAGE,
                ));
            }
            let client_id = read_env_trimmed("GITHUB_DEVICE_AUTH_CLIENT_ID")
                .ok_or_else(|| {
                    bad_request(
                        "GitHub device-code login is not configured. Set GITHUB_DEVICE_AUTH_CLIENT_ID in the controller environment.",
                    )
                })?;
            let scope =
                read_env_trimmed("GITHUB_DEVICE_AUTH_SCOPE").unwrap_or_else(|| "repo".to_string());
            let attempt_id = Uuid::new_v4();
            match reserve_github_device_auth_start(&state.pool, user_id, attempt_id).await? {
                GithubDeviceAuthStartReservation::Reserved => {}
                GithubDeviceAuthStartReservation::RateLimited {
                    retry_after_seconds,
                } => {
                    return Err((
                        HttpStatusCode::TOO_MANY_REQUESTS,
                        Json(ApiError::with_details(
                            format!(
                                "Too many GitHub connection attempts. Try again in {retry_after_seconds}s."
                            ),
                            "github_device_auth_rate_limited",
                            json!({
                                "retryable": true,
                                "retryAfterSeconds": retry_after_seconds,
                            }),
                        )),
                    ));
                }
                GithubDeviceAuthStartReservation::PendingLimitReached => {
                    return Err((
                        HttpStatusCode::CONFLICT,
                        Json(ApiError::with_details(
                            "Two GitHub connection requests are already pending. Finish or cancel one before starting another.",
                            "github_device_auth_pending_limit",
                            json!({ "retryable": true }),
                        )),
                    ));
                }
                GithubDeviceAuthStartReservation::GlobalLimitReached => {
                    return Err((
                        HttpStatusCode::SERVICE_UNAVAILABLE,
                        Json(ApiError::with_details(
                            "GitHub connection capacity is temporarily full. Try again shortly.",
                            "github_device_auth_capacity_reached",
                            json!({ "retryable": true }),
                        )),
                    ));
                }
            }

            let challenge = match request_github_device_code(&state, &client_id, &scope).await {
                Ok(challenge) => challenge,
                Err(error) => {
                    if let Err((status, _)) =
                        release_github_device_auth_start(&state.pool, user_id, attempt_id).await
                    {
                        tracing::warn!(
                            http_status = %status,
                            user_id = %user_id,
                            attempt_id = %attempt_id,
                            "failed to release rejected GitHub device auth start"
                        );
                    }
                    return Err(error);
                }
            };
            let expires_at = github_device_auth_expires_at(Utc::now(), challenge.expires_in);
            let poll_interval_seconds = github_device_auth_poll_interval(challenge.interval);

            let session = DeviceAuthSession {
                session_id,
                user_id,
                provider: "github".to_string(),
                verification_url: challenge.verification_uri.clone(),
                user_code: challenge.user_code.clone(),
                poll_interval_seconds,
                expires_at,
                status: DeviceAuthStatus::Pending,
                completed_at: None,
                provider_state: DeviceAuthProviderState::Github {
                    client_id: client_id.clone(),
                    device_code: challenge.device_code.clone(),
                    access_token: None,
                    scope: None,
                },
            };

            if let Err(error) =
                insert_github_device_auth_session(&state, &session, attempt_id).await
            {
                if let Err((status, _)) =
                    release_github_device_auth_start(&state.pool, user_id, attempt_id).await
                {
                    tracing::warn!(
                        http_status = %status,
                        user_id = %user_id,
                        attempt_id = %attempt_id,
                        "failed to release unpersisted GitHub device auth start"
                    );
                }
                return Err(error);
            }
            state.device_auth_sessions.insert(session).await;
            tokio::spawn(poll_github_device_auth(state.clone(), session_id));

            Ok(Json(DeviceAuthStartResponse {
                session_id: session_id.to_string(),
                provider: "github".to_string(),
                verification_url: challenge.verification_uri,
                user_code: challenge.user_code,
                expires_at: expires_at.to_rfc3339(),
                poll_interval_seconds,
            }))
        }
        // Google no longer permits this login for Gemini, so the flow is gone
        // rather than merely unconfigured. Named explicitly so an old client
        // gets the reason instead of "unknown device auth provider".
        "gemini" | "google" | "google-ai" | "google_gemini" | "google-gemini" => Err(bad_request(
            "Gemini connects with an API key. Google login is no longer supported.",
        )),
        _ => Err(not_found("unknown device auth provider")),
    }
}

async fn get_device_auth_status(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(session_id): AxumPath<String>,
) -> Result<Json<DeviceAuthStatusResponse>, (HttpStatusCode, Json<ApiError>)> {
    let context = authenticate_request(&state.config, &headers).await?;
    let user_id = require_user_session(&context)?;

    let session_id = Uuid::parse_str(session_id.trim())
        .map_err(|_| bad_request("invalid device auth session id"))?;
    let local_session = state.device_auth_sessions.get(&session_id).await;
    if let Some(session) = local_session.as_ref() {
        if session.user_id != user_id {
            return Err(not_found("device auth session not found"));
        }
        // Codex and Gemini remain intentionally process-local. Their status
        // path must not gain a PostgreSQL availability dependency merely
        // because GitHub sessions are now durable.
        if session.provider != "github" {
            return Ok(Json(local_device_auth_status_response(session.clone())));
        }
    }

    if let Some(record) =
        load_github_device_auth_session_record(&state, user_id, session_id).await?
    {
        return github_device_auth_status_response(session_id, record).map(Json);
    }

    let session = local_session.ok_or_else(|| not_found("device auth session not found"))?;

    Ok(Json(local_device_auth_status_response(session)))
}

fn local_device_auth_status_response(session: DeviceAuthSession) -> DeviceAuthStatusResponse {
    let mut replacement = None;
    let (status, credential_id, error, include_codes) = match session.status {
        DeviceAuthStatus::Pending => ("pending".to_string(), None, None, true),
        DeviceAuthStatus::Cancelled => ("cancelled".to_string(), None, None, false),
        DeviceAuthStatus::Completed {
            credential_id,
            replacement: outcome,
        } => {
            replacement = outcome;
            (
                "completed".to_string(),
                credential_id.map(|value| value.to_string()),
                None,
                false,
            )
        }
        DeviceAuthStatus::Failed { error } => ("failed".to_string(), None, Some(error), false),
    };
    let (replaced, reason) = SignInReplacement::answer(replacement);

    DeviceAuthStatusResponse {
        session_id: session.session_id.to_string(),
        provider: session.provider,
        status,
        verification_url: include_codes.then(|| session.verification_url),
        user_code: include_codes.then(|| session.user_code),
        expires_at: include_codes.then(|| session.expires_at.to_rfc3339()),
        poll_interval_seconds: include_codes.then(|| session.poll_interval_seconds),
        credential_id,
        replaced,
        reason,
        error,
    }
}

async fn cancel_device_auth(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(session_id): AxumPath<String>,
) -> Result<HttpStatusCode, (HttpStatusCode, Json<ApiError>)> {
    let context = authenticate_request(&state.config, &headers).await?;
    let user_id = require_user_session(&context)?;

    let session_id = Uuid::parse_str(session_id.trim())
        .map_err(|_| bad_request("invalid device auth session id"))?;
    if let Some(session) = state.device_auth_sessions.get(&session_id).await {
        if session.user_id != user_id {
            return Err(not_found("device auth session not found"));
        }
        if session.provider != "github" {
            let cancelled = state
                .device_auth_sessions
                .cancel(&session_id, &user_id)
                .await;
            return if cancelled {
                Ok(HttpStatusCode::NO_CONTENT)
            } else {
                Err(not_found("device auth session not found"))
            };
        }
    }

    if cancel_github_device_auth_session(&state, user_id, session_id).await? {
        let _ = state
            .device_auth_sessions
            .cancel(&session_id, &user_id)
            .await;
        return Ok(HttpStatusCode::NO_CONTENT);
    }

    let cancelled = state
        .device_auth_sessions
        .cancel(&session_id, &user_id)
        .await;
    if !cancelled {
        return Err(not_found("device auth session not found"));
    }
    Ok(HttpStatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct CodexUserCodeResp {
    device_auth_id: String,
    #[serde(alias = "user_code", alias = "usercode")]
    user_code: String,
    #[serde(default, deserialize_with = "deserialize_interval")]
    interval: u64,
}

#[derive(Serialize)]
struct CodexUserCodeReq {
    client_id: String,
}

#[derive(Clone, Debug)]
struct CodexTokenPollResp {
    authorization_code: String,
    code_verifier: String,
}

#[derive(Serialize)]
struct CodexTokenPollReq {
    device_auth_id: String,
    user_code: String,
}

#[derive(Deserialize)]
struct CodexOauthTokenResp {
    id_token: String,
    access_token: String,
    refresh_token: String,
}

fn deserialize_interval<'de, D>(deserializer: D) -> Result<u64, D::Error>
where
    D: Deserializer<'de>,
{
    let value = JsonValue::deserialize(deserializer)?;
    match value {
        JsonValue::Number(number) => number
            .as_u64()
            .ok_or_else(|| serde::de::Error::custom("interval number is not a valid u64")),
        JsonValue::String(raw) => raw
            .trim()
            .parse::<u64>()
            .map_err(|error| serde::de::Error::custom(format!("invalid interval: {error}"))),
        _ => Err(serde::de::Error::custom("invalid interval value")),
    }
}

fn read_env_trimmed(key: &str) -> Option<String> {
    std::env::var(key)
        .ok()
        .map(|raw| raw.trim().to_string())
        .filter(|value| !value.is_empty())
}

async fn request_codex_user_code(
    state: &AppState,
    issuer: &str,
    client_id: &str,
) -> Result<CodexUserCodeResp, (HttpStatusCode, Json<ApiError>)> {
    let issuer = issuer.trim_end_matches('/');
    let url = format!("{issuer}/api/accounts/deviceauth/usercode");
    let request = state
        .http_client
        .post(url)
        .header("Content-Type", "application/json")
        .json(&CodexUserCodeReq {
            client_id: client_id.to_string(),
        });
    let response = timeout(Duration::from_secs(8), request.send())
        .await
        .map_err(|_| internal_error("device auth request timed out"))?
        .map_err(|error| internal_error(format!("device auth request failed: {error}")))?;
    let status = response.status();
    if status == reqwest::StatusCode::NOT_FOUND {
        return Err(bad_request(CODEX_DEVICE_AUTH_UNAVAILABLE_MESSAGE));
    }
    if !status.is_success() {
        return Err(internal_error(format!(
            "device auth returned {}",
            status.as_u16()
        )));
    }
    response
        .json::<CodexUserCodeResp>()
        .await
        .map_err(|error| internal_error(format!("device auth response invalid: {error}")))
}

async fn poll_codex_device_auth(state: AppState, session_id: Uuid) {
    let Some(session) = state.device_auth_sessions.get(&session_id).await else {
        return;
    };

    let DeviceAuthProviderState::Codex {
        issuer,
        client_id,
        device_auth_id,
        replaces_credential_id,
        preserve_default,
    } = session.provider_state.clone()
    else {
        return;
    };

    let mut interval = Duration::from_secs(session.poll_interval_seconds.max(1));
    // Reading the registry also expires stale challenges. A response may
    // arrive after cancellation or expiry, even on a retry.
    let pending = || async {
        state
            .device_auth_sessions
            .get(&session_id)
            .await
            .is_some_and(|session| matches!(session.status, DeviceAuthStatus::Pending))
    };
    while pending().await {
        let result = poll_codex_token(&state, &issuer, &device_auth_id, &session.user_code).await;
        if !pending().await {
            return;
        }
        match result {
            Ok(Some(code)) => {
                let exchange =
                    exchange_codex_code_for_tokens(&state, &issuer, &client_id, &code).await;
                if !pending().await {
                    return;
                }
                match exchange {
                    Ok(tokens) => {
                        let account_id = extract_chatgpt_account_id(&tokens.id_token);
                        let auth_json = build_codex_auth_json(tokens, account_id.as_deref());
                        let metadata = build_codex_metadata("device_code", account_id.as_deref());

                        let result = credentials::insert_user_credential(
                            &state,
                            session.user_id,
                            credentials::CREDENTIAL_KIND_CODEX_AUTH_JSON.to_string(),
                            metadata,
                            auth_json,
                            credentials::NewCredentialLabel::ChatGptSignIn {
                                replaces: replaces_credential_id,
                            },
                            preserve_default.then_some(false),
                        )
                        .await;

                        match result {
                            Ok(created) => {
                                let _ = state
                                    .device_auth_sessions
                                    .update_status(
                                        &session_id,
                                        DeviceAuthStatus::Completed {
                                            credential_id: Some(created.credential_id),
                                            replacement: created.replacement,
                                        },
                                    )
                                    .await;
                                let mut guard = state.device_auth_sessions.inner.write().await;
                                if let Some(entry) = guard.get_mut(&session_id) {
                                    entry.completed_at = Some(Utc::now());
                                }
                                return;
                            }
                            Err((_, error)) => {
                                let message = error.0.message.clone();
                                let _ = state
                                    .device_auth_sessions
                                    .update_status(
                                        &session_id,
                                        DeviceAuthStatus::Failed { error: message },
                                    )
                                    .await;
                                return;
                            }
                        }
                    }
                    Err(error) => {
                        let _ = state
                            .device_auth_sessions
                            .update_status(&session_id, DeviceAuthStatus::Failed { error })
                            .await;
                        return;
                    }
                }
            }
            Ok(None) => {
                // Keep polling.
            }
            Err(error) => {
                let _ = state
                    .device_auth_sessions
                    .update_status(&session_id, DeviceAuthStatus::Failed { error })
                    .await;
                return;
            }
        }

        tokio::time::sleep(interval).await;
        if interval < Duration::from_secs(10) {
            interval = Duration::from_secs(10);
        }
    }
}

#[derive(Deserialize)]
struct GithubDeviceCodeResp {
    device_code: String,
    user_code: String,
    verification_uri: String,
    #[serde(default)]
    expires_in: u64,
    #[serde(default, deserialize_with = "deserialize_interval")]
    interval: u64,
}

async fn request_github_device_code(
    state: &AppState,
    client_id: &str,
    scope: &str,
) -> Result<GithubDeviceCodeResp, (HttpStatusCode, Json<ApiError>)> {
    let request = state
        .http_client
        .post(GITHUB_DEVICE_CODE_URL)
        .header("Accept", "application/json")
        .form(&[("client_id", client_id.trim()), ("scope", scope.trim())]);

    let (status, body) = timeout(Duration::from_secs(8), async {
        let response = request
            .send()
            .await
            .map_err(|error| format!("GitHub device auth request failed: {error}"))?;
        read_github_device_auth_response(response).await
    })
    .await
    .map_err(|_| internal_error("GitHub device auth request timed out"))?
    .map_err(internal_error)?;

    if !status.is_success() {
        let text = String::from_utf8_lossy(&body);
        return Err(bad_request(format!(
            "GitHub device auth request failed ({}): {}",
            status.as_u16(),
            text
        )));
    }

    serde_json::from_slice::<GithubDeviceCodeResp>(&body)
        .map_err(|error| internal_error(format!("GitHub device auth response invalid: {error}")))
}

async fn read_github_device_auth_response(
    response: reqwest::Response,
) -> Result<(reqwest::StatusCode, Vec<u8>), String> {
    let status = response.status();
    let mut stream = response.bytes_stream();
    let mut body = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|error| format!("GitHub response failed: {error}"))?;
        let next_len = body
            .len()
            .checked_add(chunk.len())
            .ok_or_else(|| "GitHub response is too large".to_string())?;
        if next_len > GITHUB_DEVICE_AUTH_RESPONSE_MAX_BYTES {
            return Err(format!(
                "GitHub response exceeds {GITHUB_DEVICE_AUTH_RESPONSE_MAX_BYTES} bytes"
            ));
        }
        body.extend_from_slice(&chunk);
    }
    Ok((status, body))
}

enum GithubTokenPollOutcome {
    Pending,
    SlowDown,
    Completed {
        access_token: String,
        scope: Option<String>,
    },
}

#[derive(Debug, PartialEq, Eq)]
enum GithubTokenPollError {
    Retryable(String),
    Terminal(String),
}

fn github_token_poll_http_error(status: reqwest::StatusCode) -> GithubTokenPollError {
    let message = format!(
        "GitHub device auth poll failed with status {}",
        status.as_u16()
    );
    if status == reqwest::StatusCode::TOO_MANY_REQUESTS || status.is_server_error() {
        GithubTokenPollError::Retryable(message)
    } else {
        GithubTokenPollError::Terminal(message)
    }
}

#[derive(Deserialize)]
struct GithubTokenPollResp {
    access_token: Option<String>,
    scope: Option<String>,
    error: Option<String>,
    error_description: Option<String>,
}

async fn poll_github_token(
    state: &AppState,
    client_id: &str,
    device_code: &str,
) -> Result<GithubTokenPollOutcome, GithubTokenPollError> {
    let request = state
        .http_client
        .post(GITHUB_DEVICE_TOKEN_URL)
        .header("Accept", "application/json")
        .form(&[
            ("client_id", client_id.trim()),
            ("device_code", device_code.trim()),
            ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
        ]);

    let (status, body) = match timeout(Duration::from_secs(8), async {
        let response = request
            .send()
            .await
            .map_err(|error| format!("GitHub device auth poll failed: {error}"))?;
        read_github_device_auth_response(response).await
    })
    .await
    {
        Ok(Ok(response)) => response,
        Ok(Err(error)) => {
            return Err(GithubTokenPollError::Retryable(error));
        }
        Err(_) => {
            return Err(GithubTokenPollError::Retryable(
                "GitHub device auth poll timed out".to_string(),
            ))
        }
    };

    if !status.is_success() {
        return Err(github_token_poll_http_error(status));
    }

    let payload = serde_json::from_slice::<GithubTokenPollResp>(&body).map_err(|error| {
        GithubTokenPollError::Retryable(format!(
            "GitHub device auth poll response invalid: {error}"
        ))
    })?;

    if let Some(token) = payload
        .access_token
        .as_deref()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
    {
        return Ok(GithubTokenPollOutcome::Completed {
            access_token: token,
            scope: payload
                .scope
                .as_deref()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty()),
        });
    }

    let Some(error_code) = payload
        .error
        .as_deref()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
    else {
        return Err(GithubTokenPollError::Retryable(
            "GitHub device auth poll response missing error/access_token".to_string(),
        ));
    };

    match error_code.as_str() {
        "authorization_pending" => Ok(GithubTokenPollOutcome::Pending),
        "slow_down" => Ok(GithubTokenPollOutcome::SlowDown),
        "expired_token" => Err(GithubTokenPollError::Terminal(
            "GitHub device login expired. Try again.".to_string(),
        )),
        "access_denied" => Err(GithubTokenPollError::Terminal(
            "GitHub device login was denied.".to_string(),
        )),
        _ => Err(GithubTokenPollError::Terminal(
            payload
                .error_description
                .unwrap_or_else(|| format!("GitHub device auth failed: {error_code}")),
        )),
    }
}

async fn sync_local_github_device_auth_session_from_database(
    state: &AppState,
    user_id: Uuid,
    session_id: Uuid,
) -> Result<(), (HttpStatusCode, Json<ApiError>)> {
    let record = load_github_device_auth_session_record(state, user_id, session_id).await?;
    let Some(record) = record else {
        state
            .device_auth_sessions
            .inner
            .write()
            .await
            .remove(&session_id);
        return Ok(());
    };

    match record.status.as_str() {
        "pending" => {}
        "completed" => {
            // Another executor completed the canonical row. Drop the tokenless
            // local mirror so imports resolve the encrypted per-session token.
            state
                .device_auth_sessions
                .inner
                .write()
                .await
                .remove(&session_id);
        }
        "cancelled" => {
            let _ = state
                .device_auth_sessions
                .cancel(&session_id, &user_id)
                .await;
        }
        "failed" => {
            let error = record
                .error_message
                .unwrap_or_else(|| "GitHub device login failed.".to_string());
            let _ = state
                .device_auth_sessions
                .update_status(&session_id, DeviceAuthStatus::Failed { error })
                .await;
        }
        _ => {
            state
                .device_auth_sessions
                .inner
                .write()
                .await
                .remove(&session_id);
            return Err(internal_error(
                "GitHub device auth session status is invalid",
            ));
        }
    }
    Ok(())
}

async fn poll_github_device_auth(state: AppState, session_id: Uuid) {
    let Some(session) = state.device_auth_sessions.get(&session_id).await else {
        return;
    };

    let user_id = session.user_id;
    let (client_id, device_code) = match session.provider_state.clone() {
        DeviceAuthProviderState::Github {
            client_id,
            device_code,
            ..
        } => (client_id, device_code),
        _ => return,
    };

    let mut interval = Duration::from_secs(
        session
            .poll_interval_seconds
            .clamp(1, GITHUB_DEVICE_AUTH_MAX_POLL_INTERVAL_SECONDS),
    );
    let shutdown_deadline = session.expires_at
        + chrono::Duration::seconds(GITHUB_DEVICE_AUTH_POLL_SHUTDOWN_GRACE_SECONDS);
    let mut completed_token: Option<(String, Option<String>)> = None;
    let mut pending_failure: Option<String> = None;

    loop {
        if Utc::now() >= shutdown_deadline {
            let error_message = GITHUB_DEVICE_AUTH_TIMED_OUT_MESSAGE.to_string();
            if let Err((status, _)) =
                fail_github_device_auth_session(&state, user_id, session_id, &error_message).await
            {
                tracing::warn!(
                    http_status = %status,
                    session_id = %session_id,
                    user_id = %user_id,
                    "GitHub device auth poller reached its hard deadline before persisting failure"
                );
            }
            let _ = state
                .device_auth_sessions
                .update_status(
                    &session_id,
                    DeviceAuthStatus::Failed {
                        error: error_message,
                    },
                )
                .await;
            return;
        }

        match renew_github_device_auth_poll_lease(&state, user_id, session_id).await {
            Ok(true) => {}
            Ok(false) => {
                let _ = sync_local_github_device_auth_session_from_database(
                    &state, user_id, session_id,
                )
                .await;
                return;
            }
            Err((status, _)) => {
                tracing::warn!(
                    http_status = %status,
                    session_id = %session_id,
                    user_id = %user_id,
                    "failed to renew GitHub device auth poll lease"
                );
                tokio::time::sleep(interval).await;
                continue;
            }
        }

        let record = match load_github_device_auth_session_record(&state, user_id, session_id).await
        {
            Ok(Some(record)) => record,
            Ok(None) => {
                state
                    .device_auth_sessions
                    .inner
                    .write()
                    .await
                    .remove(&session_id);
                return;
            }
            Err((status, _)) => {
                tracing::warn!(
                    http_status = %status,
                    session_id = %session_id,
                    user_id = %user_id,
                    "failed to load canonical GitHub device auth session"
                );
                tokio::time::sleep(interval).await;
                continue;
            }
        };
        match record.status.as_str() {
            "pending" => {}
            "completed" | "failed" | "cancelled" => {
                if let Err((status, _)) =
                    sync_local_github_device_auth_session_from_database(&state, user_id, session_id)
                        .await
                {
                    tracing::warn!(
                        http_status = %status,
                        session_id = %session_id,
                        user_id = %user_id,
                        "failed to synchronize terminal GitHub device auth session"
                    );
                }
                return;
            }
            _ => {
                state
                    .device_auth_sessions
                    .inner
                    .write()
                    .await
                    .remove(&session_id);
                return;
            }
        }

        if Utc::now() >= record.device_expires_at && pending_failure.is_none() {
            pending_failure = Some(GITHUB_DEVICE_AUTH_TIMED_OUT_MESSAGE.to_string());
        }

        if let Some(error_message) = pending_failure.take() {
            match fail_github_device_auth_session(&state, user_id, session_id, &error_message).await
            {
                Ok(true) => {
                    let _ = state
                        .device_auth_sessions
                        .update_status(
                            &session_id,
                            DeviceAuthStatus::Failed {
                                error: error_message,
                            },
                        )
                        .await;
                    return;
                }
                Ok(false) => {
                    let _ = sync_local_github_device_auth_session_from_database(
                        &state, user_id, session_id,
                    )
                    .await;
                    return;
                }
                Err((status, _)) => {
                    tracing::warn!(
                        http_status = %status,
                        session_id = %session_id,
                        user_id = %user_id,
                        "failed to persist terminal GitHub device auth failure"
                    );
                    pending_failure = Some(error_message);
                    tokio::time::sleep(interval).await;
                    continue;
                }
            }
        }

        if let Some((access_token, scope)) = completed_token.take() {
            match complete_github_device_auth_session(
                &state,
                user_id,
                session_id,
                &access_token,
                scope.as_deref(),
            )
            .await
            {
                Ok(GithubDeviceAuthCompletionOutcome::Completed { completed_at }) => {
                    let mut guard = state.device_auth_sessions.inner.write().await;
                    if let Some(entry) = guard.get_mut(&session_id) {
                        entry.status = DeviceAuthStatus::Completed {
                            credential_id: None,
                            replacement: None,
                        };
                        entry.completed_at = Some(completed_at);
                        if let DeviceAuthProviderState::Github {
                            access_token: stored,
                            scope: stored_scope,
                            ..
                        } = &mut entry.provider_state
                        {
                            *stored = Some(access_token);
                            *stored_scope = scope;
                        }
                    }
                    return;
                }
                Ok(
                    GithubDeviceAuthCompletionOutcome::AlreadyTerminal
                    | GithubDeviceAuthCompletionOutcome::Expired,
                ) => {
                    let _ = sync_local_github_device_auth_session_from_database(
                        &state, user_id, session_id,
                    )
                    .await;
                    return;
                }
                Err((status, _)) => {
                    tracing::warn!(
                        http_status = %status,
                        session_id = %session_id,
                        user_id = %user_id,
                        "failed to persist completed GitHub device auth session"
                    );
                    completed_token = Some((access_token, scope));
                    tokio::time::sleep(interval).await;
                    continue;
                }
            }
        }

        match poll_github_token(&state, &client_id, &device_code).await {
            Ok(GithubTokenPollOutcome::Completed {
                access_token,
                scope,
            }) => {
                completed_token = Some((access_token, scope));
                continue;
            }
            Ok(GithubTokenPollOutcome::SlowDown) => {
                interval = interval.saturating_add(Duration::from_secs(5));
            }
            Ok(GithubTokenPollOutcome::Pending) => {
                // keep polling
            }
            Err(GithubTokenPollError::Terminal(error)) => {
                pending_failure = Some(error);
                continue;
            }
            Err(GithubTokenPollError::Retryable(error)) => {
                tracing::warn!(
                    session_id = %session_id,
                    user_id = %user_id,
                    error = %error,
                    "transient GitHub device auth poll failure"
                );
                interval = interval.saturating_add(Duration::from_secs(5));
            }
        }

        if interval < Duration::from_secs(5) {
            interval = Duration::from_secs(5);
        }
        if interval > Duration::from_secs(30) {
            interval = Duration::from_secs(30);
        }
        tokio::time::sleep(interval).await;
    }
}

fn decrypt_oauth_access_token_payload(
    keys: &CredentialKeyRing,
    nonce_b64: &str,
    ciphertext_b64: &str,
    expected_device_auth_session_id: Option<Uuid>,
) -> Result<Option<String>, (HttpStatusCode, Json<ApiError>)> {
    let plaintext = keys.open(nonce_b64, ciphertext_b64).map_err(|error| {
        internal_error(format!("failed to decrypt oauth token payload: {error}"))
    })?;
    let parsed: JsonValue = serde_json::from_slice(&plaintext).map_err(|error| {
        internal_error(format!("oauth token payload is not valid JSON: {error}"))
    })?;

    if let Some(expected_session_id) = expected_device_auth_session_id {
        let stored_session_id = parsed
            .get("device_auth_session_id")
            .and_then(JsonValue::as_str)
            .and_then(|value| Uuid::parse_str(value.trim()).ok());
        let stored_session_expires_at = parsed
            .get("device_auth_session_expires_at")
            .and_then(JsonValue::as_str)
            .and_then(|value| DateTime::parse_from_rfc3339(value.trim()).ok())
            .map(|value| value.with_timezone(&Utc));
        if stored_session_id != Some(expected_session_id)
            || stored_session_expires_at
                .map(|expires_at| expires_at <= Utc::now())
                .unwrap_or(true)
        {
            return Ok(None);
        }
    }

    Ok(parsed
        .get("access_token")
        .and_then(JsonValue::as_str)
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty()))
}

async fn load_user_oauth_access_token_for_session(
    state: &AppState,
    user_id: Uuid,
    provider: &str,
    expected_device_auth_session_id: Option<Uuid>,
) -> Result<Option<String>, (HttpStatusCode, Json<ApiError>)> {
    let provider = provider.trim().to_ascii_lowercase();
    if provider.is_empty() {
        return Ok(None);
    }

    let Some(keys) = state.config.credential_keys.as_ref() else {
        return Ok(None);
    };

    let connection = state
        .pool
        .get()
        .await
        .map_err(|error| internal_error(format!("failed to get connection: {error}")))?;

    ensure_user_oauth_tokens_storage_ready(&*connection).await?;

    let row = connection
        .query_opt(
            "select nonce_b64, ciphertext_b64 from user_oauth_tokens where user_id = $1 and provider = $2 and revoked_at is null limit 1",
            &[&user_id, &provider],
        )
        .await
        .map_err(|error| internal_error(format!("failed to load oauth token: {error}")))?;

    let Some(row) = row else {
        return Ok(None);
    };

    let nonce_b64: String = row.get("nonce_b64");
    let ciphertext_b64: String = row.get("ciphertext_b64");
    let access_token = decrypt_oauth_access_token_payload(
        keys,
        &nonce_b64,
        &ciphertext_b64,
        expected_device_auth_session_id,
    )?;

    if access_token.is_some() {
        let _ = connection
            .execute(
                "update user_oauth_tokens set last_used_at = now(), updated_at = now() where user_id = $1 and provider = $2",
                &[&user_id, &provider],
            )
            .await;
    }

    Ok(access_token)
}

pub(crate) async fn resolve_github_device_auth_session(
    state: &AppState,
    user_id: Uuid,
    session_id: Uuid,
) -> Result<GithubDeviceAuthSessionResolution, (HttpStatusCode, Json<ApiError>)> {
    let record = load_github_device_auth_session_record(state, user_id, session_id).await?;
    let Some(record) = record else {
        return load_user_oauth_access_token_for_session(
            state,
            user_id,
            USER_OAUTH_TOKEN_PROVIDER_GITHUB,
            Some(session_id),
        )
        .await
        .map(|token| match token {
            Some(access_token) => GithubDeviceAuthSessionResolution::Completed { access_token },
            None => GithubDeviceAuthSessionResolution::NotFoundOrExpired,
        });
    };

    match record.status.as_str() {
        "pending" => Ok(GithubDeviceAuthSessionResolution::Pending),
        "cancelled" => Ok(GithubDeviceAuthSessionResolution::Cancelled),
        "failed" => Ok(GithubDeviceAuthSessionResolution::Failed {
            error: record
                .error_message
                .unwrap_or_else(|| "GitHub device login failed.".to_string()),
        }),
        "completed" => {
            if record
                .assertion_expires_at
                .map(|expires_at| expires_at <= Utc::now())
                .unwrap_or(true)
            {
                return Ok(GithubDeviceAuthSessionResolution::NotFoundOrExpired);
            }
            let keys = state.config.credential_keys.as_ref().ok_or_else(|| {
                github_device_auth_service_unavailable(
                    GITHUB_DEVICE_AUTH_STORAGE_UNAVAILABLE_MESSAGE,
                )
            })?;
            let nonce_b64 = record.token_nonce_b64.ok_or_else(|| {
                internal_error("GitHub device auth session is missing its encrypted token")
            })?;
            let ciphertext_b64 = record.token_ciphertext_b64.ok_or_else(|| {
                internal_error("GitHub device auth session is missing its encrypted token")
            })?;
            let access_token = decrypt_oauth_access_token_payload(
                keys,
                &nonce_b64,
                &ciphertext_b64,
                Some(session_id),
            )?
            .ok_or_else(|| internal_error("GitHub device auth session token binding is invalid"))?;
            Ok(GithubDeviceAuthSessionResolution::Completed { access_token })
        }
        _ => Err(internal_error(
            "GitHub device auth session status is invalid",
        )),
    }
}

pub(crate) async fn load_user_oauth_access_token(
    state: &AppState,
    user_id: Uuid,
    provider: &str,
) -> Result<Option<String>, (HttpStatusCode, Json<ApiError>)> {
    load_user_oauth_access_token_for_session(state, user_id, provider, None).await
}

pub(crate) async fn load_user_github_access_token(
    state: &AppState,
    user_id: Uuid,
) -> Result<Option<String>, (HttpStatusCode, Json<ApiError>)> {
    load_user_oauth_access_token(state, user_id, USER_OAUTH_TOKEN_PROVIDER_GITHUB).await
}

fn prepare_oauth_token(
    keys: &CredentialKeyRing,
    access_token: &str,
    scope: Option<&str>,
    source_session: Option<(Uuid, DateTime<Utc>)>,
) -> Result<PreparedOauthToken, (HttpStatusCode, Json<ApiError>)> {
    let scope = scope
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let (source_session_id, source_session_expires_at) = source_session
        .map(|(session_id, expires_at)| {
            (Some(session_id.to_string()), Some(expires_at.to_rfc3339()))
        })
        .unwrap_or((None, None));
    let payload = json!({
        "access_token": access_token,
        "scope": scope,
        "device_auth_session_id": source_session_id,
        "device_auth_session_expires_at": source_session_expires_at,
    });
    let plaintext = serde_json::to_vec(&payload).map_err(|error| {
        internal_error(format!("failed to encode oauth token payload: {error}"))
    })?;
    let (nonce_b64, ciphertext_b64) = keys.seal(&plaintext).map_err(|error| {
        internal_error(format!("failed to encrypt oauth token payload: {error}"))
    })?;

    Ok(PreparedOauthToken {
        nonce_b64,
        ciphertext_b64,
        scope,
    })
}

async fn upsert_prepared_user_oauth_access_token(
    client: &impl GenericClient,
    user_id: Uuid,
    provider: &str,
    prepared: &PreparedOauthToken,
) -> Result<u64, tokio_postgres::Error> {
    let scope = prepared.scope.as_deref();
    client
        .execute(
            "insert into user_oauth_tokens (user_id, provider, nonce_b64, ciphertext_b64, scope, last_used_at, revoked_at)
             values ($1, $2, $3, $4, $5, now(), null)
             on conflict (user_id, provider) do update set
               nonce_b64 = excluded.nonce_b64,
               ciphertext_b64 = excluded.ciphertext_b64,
               scope = excluded.scope,
               last_used_at = now(),
               revoked_at = null,
               updated_at = now()",
            &[
                &user_id,
                &provider,
                &prepared.nonce_b64,
                &prepared.ciphertext_b64,
                &scope,
            ],
        )
        .await
}

async fn ensure_user_oauth_tokens_storage_ready(
    client: &impl GenericClient,
) -> Result<(), (HttpStatusCode, Json<ApiError>)> {
    let ready = client
        .query_one(
            "select to_regclass('public.user_oauth_tokens') is not null as ready",
            &[],
        )
        .await
        .map_err(|error| internal_error(format!("failed to inspect OAuth token storage: {error}")))?
        .get::<_, bool>("ready");
    if !ready {
        return Err(oauth_token_storage_unavailable());
    }
    Ok(())
}

async fn poll_codex_token(
    state: &AppState,
    issuer: &str,
    device_auth_id: &str,
    user_code: &str,
) -> Result<Option<CodexTokenPollResp>, String> {
    let issuer = issuer.trim_end_matches('/');
    let url = format!("{issuer}/api/accounts/deviceauth/token");
    let request = state
        .http_client
        .post(url)
        .header("Content-Type", "application/json")
        .json(&CodexTokenPollReq {
            device_auth_id: device_auth_id.to_string(),
            user_code: user_code.to_string(),
        });

    // A missed poll says nothing about approval. Keep the same challenge
    // and let the existing loop pace retries. Never retry a token exchange.
    let response = match request.timeout(Duration::from_secs(8)).send().await {
        Ok(response) => response,
        Err(error) if error.is_timeout() || error.is_connect() => return Ok(None),
        Err(error) => return Err(format!("device auth poll failed: {error}")),
    };

    let status = response.status();
    if status.is_success() {
        let payload = match response.json::<JsonValue>().await {
            Ok(payload) => payload,
            Err(error) if error.is_timeout() => return Ok(None),
            Err(error) => return Err(format!("device auth poll response invalid: {error}")),
        };

        let authorization_code =
            extract_json_string(&payload, &["authorization_code", "authorizationCode"]);
        let code_verifier = extract_json_string(&payload, &["code_verifier", "codeVerifier"]);

        if let (Some(authorization_code), Some(code_verifier)) = (authorization_code, code_verifier)
        {
            return Ok(Some(CodexTokenPollResp {
                authorization_code,
                code_verifier,
            }));
        }

        let error_code = extract_json_string(&payload, &["error", "error_code", "code"]);
        if matches!(
            error_code.as_deref(),
            Some("authorization_pending" | "pending" | "not_found" | "not_ready")
        ) {
            return Ok(None);
        }

        let keys = payload
            .as_object()
            .map(|obj| {
                let mut keys = obj.keys().cloned().collect::<Vec<_>>();
                keys.sort();
                keys.join(", ")
            })
            .unwrap_or_else(|| payload.to_string());

        return Err(format!(
            "device auth poll response invalid: missing authorization_code/code_verifier (keys: {keys})"
        ));
    }

    codex_poll_http_error(status)
}

fn codex_poll_http_error(
    status: reqwest::StatusCode,
) -> Result<Option<CodexTokenPollResp>, String> {
    // Codex's device token endpoint uses both 403 and 404 while the user has
    // not finished authorizing the code. A polling 403 does not tell us whether
    // their account has device-code login enabled. Match codex-login's pending
    // semantics and let the session's existing expiry/cancellation end polling.
    if status == reqwest::StatusCode::FORBIDDEN || status == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }

    Err(format!(
        "device auth failed with status {}",
        status.as_u16()
    ))
}

fn extract_json_string(payload: &JsonValue, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(value) = payload.get(*key).and_then(JsonValue::as_str) {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

async fn exchange_codex_code_for_tokens(
    state: &AppState,
    issuer: &str,
    client_id: &str,
    code: &CodexTokenPollResp,
) -> Result<CodexOauthTokenResp, String> {
    let issuer = issuer.trim_end_matches('/');
    let url = format!("{issuer}/oauth/token");
    let redirect_uri = format!("{issuer}/deviceauth/callback");
    let body = format!(
        "grant_type=authorization_code&code={}&redirect_uri={}&client_id={}&code_verifier={}",
        urlencoding::encode(&code.authorization_code),
        urlencoding::encode(&redirect_uri),
        urlencoding::encode(client_id),
        urlencoding::encode(&code.code_verifier),
    );

    let request = state
        .http_client
        .post(url)
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(body);
    let response = match timeout(Duration::from_secs(12), request.send()).await {
        Ok(Ok(response)) => response,
        Ok(Err(error)) => return Err(format!("token exchange request failed: {error}")),
        Err(_) => return Err("token exchange request timed out".to_string()),
    };

    let status = response.status();
    if !status.is_success() {
        return Err(format!(
            "token exchange failed with status {}",
            status.as_u16()
        ));
    }

    response
        .json::<CodexOauthTokenResp>()
        .await
        .map_err(|error| format!("token exchange response invalid: {error}"))
}

/// The ChatGPT account an OpenAI ID token is for. OpenAI puts the claim in
/// the token's `https://api.openai.com/auth` object, where Codex reads it; a
/// top-level `chatgpt_account_id` is read only when that one is missing.
fn extract_chatgpt_account_id(id_token: &str) -> Option<String> {
    let payload_b64 = id_token.split('.').nth(1)?;
    let decoded = BASE64URL.decode(payload_b64.as_bytes()).ok()?;
    let json: JsonValue = serde_json::from_slice(&decoded).ok()?;
    let claim = |claims: Option<&JsonValue>| {
        claims
            .and_then(|claims| claims.get("chatgpt_account_id"))
            .and_then(JsonValue::as_str)
            .and_then(|value| known_account_id(Some(value)))
            .map(str::to_string)
    };
    claim(json.get(OPENAI_AUTH_CLAIMS)).or_else(|| claim(Some(&json)))
}

fn build_codex_auth_json(tokens: CodexOauthTokenResp, account_id: Option<&str>) -> JsonValue {
    let mut map = JsonMap::new();
    map.insert("id_token".to_string(), JsonValue::String(tokens.id_token));
    map.insert(
        "access_token".to_string(),
        JsonValue::String(tokens.access_token),
    );
    map.insert(
        "refresh_token".to_string(),
        JsonValue::String(tokens.refresh_token),
    );
    if let Some(account_id) = account_id {
        map.insert(
            "account_id".to_string(),
            JsonValue::String(account_id.to_string()),
        );
    }
    json!({
        "last_refresh": Utc::now().to_rfc3339(),
        "tokens": JsonValue::Object(map)
    })
}

fn build_codex_metadata(source: &str, account_id: Option<&str>) -> JsonValue {
    let mut map = JsonMap::new();
    map.insert("source".to_string(), JsonValue::String(source.to_string()));
    if let Some(account_id) = account_id {
        map.insert(
            "account_id".to_string(),
            JsonValue::String(account_id.to_string()),
        );
    }
    JsonValue::Object(map)
}

#[cfg(test)]
mod device_auth_session_tests {
    use std::collections::HashMap;

    use bb8::Pool;
    use bb8_postgres::PostgresConnectionManager;
    use chrono::{Duration as ChronoDuration, Utc};
    use httpmock::{Method::POST, MockServer};
    use serde_json::json;
    use uuid::Uuid;

    use super::{
        codex_poll_http_error, exchange_codex_code_for_tokens,
        github_device_auth_assertion_expires_at, github_device_auth_completion_outcome,
        github_device_auth_expires_at, github_device_auth_poll_interval,
        github_token_poll_http_error, poll_codex_token, prune_sessions,
        release_github_device_auth_start, request_codex_user_code,
        reserve_github_device_auth_start, DeviceAuthProviderState, DeviceAuthRegistry,
        DeviceAuthSession, DeviceAuthStatus, GithubDeviceAuthCompletionOutcome,
        GithubDeviceAuthStartReservation, GithubTokenPollError,
        GITHUB_DEVICE_AUTH_ASSERTION_TTL_MINUTES, GITHUB_DEVICE_AUTH_INTERRUPTED_MESSAGE,
        GITHUB_DEVICE_AUTH_MAX_LIFETIME_SECONDS, GITHUB_DEVICE_AUTH_MAX_POLL_INTERVAL_SECONDS,
    };

    fn test_session(
        session_id: Uuid,
        user_id: Uuid,
        expires_at: chrono::DateTime<Utc>,
        status: DeviceAuthStatus,
        completed_at: Option<chrono::DateTime<Utc>>,
    ) -> DeviceAuthSession {
        DeviceAuthSession {
            session_id,
            user_id,
            provider: "codex".to_string(),
            verification_url: "https://auth.openai.com/codex/device".to_string(),
            user_code: "ABCD-EFGH".to_string(),
            poll_interval_seconds: 5,
            expires_at,
            status,
            completed_at,
            provider_state: DeviceAuthProviderState::Codex {
                issuer: "https://auth.openai.com".to_string(),
                client_id: "test-client".to_string(),
                device_auth_id: "test-device-auth".to_string(),
                replaces_credential_id: None,
                preserve_default: false,
            },
        }
    }

    #[test]
    fn expired_pending_session_becomes_observable_failure() {
        let before_prune = Utc::now();
        let session_id = Uuid::new_v4();
        let user_id = Uuid::new_v4();
        let mut sessions = HashMap::from([(
            session_id,
            test_session(
                session_id,
                user_id,
                before_prune - ChronoDuration::seconds(1),
                DeviceAuthStatus::Pending,
                None,
            ),
        )]);

        prune_sessions(&mut sessions);

        let session = sessions
            .get(&session_id)
            .expect("expired session should be retained as a terminal result");
        assert!(matches!(
            &session.status,
            DeviceAuthStatus::Failed { error } if error == "Device login timed out."
        ));
        assert!(session.completed_at.is_some_and(|at| at >= before_prune));
    }

    #[test]
    fn terminal_sessions_are_retained_for_thirty_minutes() {
        let now = Utc::now();
        let user_id = Uuid::new_v4();
        let recent_id = Uuid::new_v4();
        let stale_id = Uuid::new_v4();
        let mut sessions = HashMap::from([
            (
                recent_id,
                test_session(
                    recent_id,
                    user_id,
                    now + ChronoDuration::minutes(10),
                    DeviceAuthStatus::Cancelled,
                    Some(now - ChronoDuration::minutes(29)),
                ),
            ),
            (
                stale_id,
                test_session(
                    stale_id,
                    user_id,
                    now + ChronoDuration::minutes(10),
                    DeviceAuthStatus::Cancelled,
                    Some(now - ChronoDuration::minutes(31)),
                ),
            ),
        ]);

        prune_sessions(&mut sessions);

        assert!(sessions.contains_key(&recent_id));
        assert!(!sessions.contains_key(&stale_id));
    }

    #[test]
    fn github_completion_only_transitions_unexpired_pending_sessions() {
        let now = Utc::now();
        assert_eq!(
            github_device_auth_completion_outcome("pending", now + ChronoDuration::seconds(1), now,),
            GithubDeviceAuthCompletionOutcome::Completed { completed_at: now }
        );
        assert_eq!(
            github_device_auth_completion_outcome("pending", now, now),
            GithubDeviceAuthCompletionOutcome::Expired
        );
        for terminal_status in ["completed", "failed", "cancelled"] {
            assert_eq!(
                github_device_auth_completion_outcome(
                    terminal_status,
                    now + ChronoDuration::minutes(10),
                    now,
                ),
                GithubDeviceAuthCompletionOutcome::AlreadyTerminal
            );
        }
    }

    #[test]
    fn github_session_assertion_uses_the_terminal_retention_window() {
        let completed_at = Utc::now();
        assert_eq!(
            github_device_auth_assertion_expires_at(completed_at),
            completed_at + ChronoDuration::minutes(GITHUB_DEVICE_AUTH_ASSERTION_TTL_MINUTES)
        );
    }

    #[test]
    fn github_provider_lifetime_and_poll_interval_are_bounded() {
        let now = Utc::now();
        assert_eq!(
            github_device_auth_expires_at(now, u64::MAX),
            now + ChronoDuration::seconds(GITHUB_DEVICE_AUTH_MAX_LIFETIME_SECONDS as i64)
        );
        assert_eq!(github_device_auth_poll_interval(0), 5);
        assert_eq!(
            github_device_auth_poll_interval(u64::MAX),
            GITHUB_DEVICE_AUTH_MAX_POLL_INTERVAL_SECONDS
        );
    }

    #[tokio::test]
    async fn github_start_reservations_are_atomic_rate_limited_and_reap_orphans(
    ) -> anyhow::Result<()> {
        let database_url = match std::env::var("TEST_DATABASE_URL") {
            Ok(value) if !value.trim().is_empty() => value,
            _ => {
                eprintln!(
                    "skipping GitHub device auth reservation test: TEST_DATABASE_URL not set"
                );
                return Ok(());
            }
        };
        let manager = PostgresConnectionManager::new_from_stringlike(
            database_url,
            crate::config::database_tls(),
        )?;
        let pool = Pool::builder().max_size(8).build(manager).await?;
        let capacity_user_id = Uuid::new_v4();
        let rate_user_id = Uuid::new_v4();
        let orphan_user_id = Uuid::new_v4();
        let connection = pool.get().await?;
        for user_id in [capacity_user_id, rate_user_id, orphan_user_id] {
            connection
                .execute("insert into auth.users (id) values ($1)", &[&user_id])
                .await?;
        }
        drop(connection);

        let capacity_attempts = [Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4()];
        let (first, second, third) = tokio::join!(
            reserve_github_device_auth_start(&pool, capacity_user_id, capacity_attempts[0]),
            reserve_github_device_auth_start(&pool, capacity_user_id, capacity_attempts[1]),
            reserve_github_device_auth_start(&pool, capacity_user_id, capacity_attempts[2]),
        );
        let capacity_outcomes = [
            first.expect("first reservation should complete"),
            second.expect("second reservation should complete"),
            third.expect("third reservation should complete"),
        ];
        let reserved_count = capacity_outcomes
            .iter()
            .filter(|outcome| matches!(outcome, GithubDeviceAuthStartReservation::Reserved))
            .count();
        let limited_count = capacity_outcomes
            .iter()
            .filter(|outcome| {
                matches!(
                    outcome,
                    GithubDeviceAuthStartReservation::PendingLimitReached
                )
            })
            .count();
        for (attempt_id, outcome) in capacity_attempts.iter().zip(capacity_outcomes.iter()) {
            if matches!(outcome, GithubDeviceAuthStartReservation::Reserved) {
                release_github_device_auth_start(&pool, capacity_user_id, *attempt_id)
                    .await
                    .expect("reserved capacity slot should release");
            }
        }

        for _ in 0..5 {
            let attempt_id = Uuid::new_v4();
            assert_eq!(
                reserve_github_device_auth_start(&pool, rate_user_id, attempt_id)
                    .await
                    .expect("rate-limit probe should complete"),
                GithubDeviceAuthStartReservation::Reserved
            );
            release_github_device_auth_start(&pool, rate_user_id, attempt_id)
                .await
                .expect("rate-limit probe should release");
        }
        let rate_limited = reserve_github_device_auth_start(&pool, rate_user_id, Uuid::new_v4())
            .await
            .expect("rate-limited reservation should complete");

        let orphan_session_id = Uuid::new_v4();
        let connection = pool.get().await?;
        connection
            .execute(
                "insert into github_device_auth_sessions (
                   session_id, user_id, status, verification_url, user_code,
                   poll_interval_seconds, device_expires_at,
                   poll_owner_id, poll_lease_expires_at
                 ) values (
                   $1, $2, 'pending', 'https://github.com/login/device', 'TEST-CODE',
                   5, now() + interval '10 minutes', $1, now() - interval '1 second'
                 )",
                &[&orphan_session_id, &orphan_user_id],
            )
            .await?;
        drop(connection);
        let orphan_attempt_id = Uuid::new_v4();
        let orphan_outcome =
            reserve_github_device_auth_start(&pool, orphan_user_id, orphan_attempt_id)
                .await
                .expect("orphan-reaping reservation should complete");
        release_github_device_auth_start(&pool, orphan_user_id, orphan_attempt_id)
            .await
            .expect("orphan-reaping reservation should release");
        let connection = pool.get().await?;
        let orphan = connection
            .query_one(
                "select status, error_message, poll_owner_id, poll_lease_expires_at
                 from github_device_auth_sessions where session_id = $1",
                &[&orphan_session_id],
            )
            .await?;
        let orphan_status: String = orphan.get("status");
        let orphan_error: Option<String> = orphan.get("error_message");
        let orphan_owner: Option<Uuid> = orphan.get("poll_owner_id");
        let orphan_lease: Option<chrono::DateTime<Utc>> = orphan.get("poll_lease_expires_at");

        for user_id in [capacity_user_id, rate_user_id, orphan_user_id] {
            connection
                .execute("delete from auth.users where id = $1", &[&user_id])
                .await?;
        }

        assert_eq!(reserved_count, 2);
        assert_eq!(limited_count, 1);
        assert!(matches!(
            rate_limited,
            GithubDeviceAuthStartReservation::RateLimited {
                retry_after_seconds: 1..=60
            }
        ));
        assert_eq!(orphan_outcome, GithubDeviceAuthStartReservation::Reserved);
        assert_eq!(orphan_status, "failed");
        assert_eq!(
            orphan_error.as_deref(),
            Some(GITHUB_DEVICE_AUTH_INTERRUPTED_MESSAGE)
        );
        assert!(orphan_owner.is_none());
        assert!(orphan_lease.is_none());
        Ok(())
    }

    #[tokio::test]
    async fn terminal_registry_transitions_record_completion_time() {
        let registry = DeviceAuthRegistry::new();
        let user_id = Uuid::new_v4();
        let failed_id = Uuid::new_v4();
        registry
            .insert(test_session(
                failed_id,
                user_id,
                Utc::now() + ChronoDuration::minutes(10),
                DeviceAuthStatus::Pending,
                None,
            ))
            .await;

        let failed = registry
            .update_status(
                &failed_id,
                DeviceAuthStatus::Failed {
                    error: "test failure".to_string(),
                },
            )
            .await
            .expect("session should exist");
        assert!(failed.completed_at.is_some());

        let cancelled_id = Uuid::new_v4();
        registry
            .insert(test_session(
                cancelled_id,
                user_id,
                Utc::now() + ChronoDuration::minutes(10),
                DeviceAuthStatus::Pending,
                None,
            ))
            .await;
        assert!(registry.cancel(&cancelled_id, &user_id).await);
        let cancelled = registry
            .get(&cancelled_id)
            .await
            .expect("cancelled session should be retained");
        assert!(matches!(cancelled.status, DeviceAuthStatus::Cancelled));
        assert!(cancelled.completed_at.is_some());

        let completed_id = Uuid::new_v4();
        let completed_at = Utc::now();
        registry
            .insert(test_session(
                completed_id,
                user_id,
                Utc::now() + ChronoDuration::minutes(10),
                DeviceAuthStatus::Completed {
                    credential_id: None,
                    replacement: None,
                },
                Some(completed_at),
            ))
            .await;
        assert!(registry.cancel(&completed_id, &user_id).await);
        let completed = registry
            .get(&completed_id)
            .await
            .expect("completed session should be retained");
        assert!(matches!(
            completed.status,
            DeviceAuthStatus::Completed { .. }
        ));
        assert_eq!(completed.completed_at, Some(completed_at));
    }

    #[test]
    fn codex_forbidden_and_not_found_polls_remain_pending() {
        for status in [
            reqwest::StatusCode::FORBIDDEN,
            reqwest::StatusCode::NOT_FOUND,
        ] {
            assert!(matches!(codex_poll_http_error(status), Ok(None)));
        }
    }

    #[test]
    fn codex_unexpected_poll_errors_still_fail() {
        for status in [
            reqwest::StatusCode::BAD_REQUEST,
            reqwest::StatusCode::UNAUTHORIZED,
            reqwest::StatusCode::INTERNAL_SERVER_ERROR,
        ] {
            let result = codex_poll_http_error(status);
            assert!(matches!(result, Err(error) if error.contains(&status.as_u16().to_string())));
        }
    }

    // These HTTP contract tests never acquire a database connection or contact
    // OpenAI. Use inert fixtures instead of a developer's ChatGPT credentials.
    fn codex_http_test_state() -> crate::AppState {
        let manager = PostgresConnectionManager::new_from_stringlike(
            "postgresql://localhost:1/unused",
            crate::config::database_tls(),
        )
        .expect("parse unused test database URL");
        let pool = Pool::builder().max_size(1).build_unchecked(manager);
        let config = crate::tests::build_app_config(
            crate::tests::test_origin_private_key(),
            crate::tests::test_origin_public_key(),
            "codex-device-auth-test",
        );
        crate::tests::build_test_state(pool, config)
    }

    #[tokio::test(start_paused = true)]
    async fn a_stalled_codex_poll_keeps_the_challenge_pending() {
        // Accept connections without answering. Only the poll may time out.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let issuer = format!("http://{}", listener.local_addr().unwrap());
        let state = codex_http_test_state();
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(10),
            poll_codex_token(&state, &issuer, "test-device-auth", "ABCD-EFGH"),
        )
        .await
        .expect("bounded poll");
        assert!(matches!(result, Ok(None)));
    }

    #[tokio::test]
    async fn cancellation_during_codex_exchange_discards_the_response() {
        use axum::{routing::post, Json, Router};

        let state = codex_http_test_state();
        let registry = state.device_auth_sessions.clone();
        let (id, user) = (Uuid::new_v4(), Uuid::new_v4());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut session = test_session(
            id,
            user,
            Utc::now() + ChronoDuration::minutes(1),
            DeviceAuthStatus::Pending,
            None,
        );
        let DeviceAuthProviderState::Codex { issuer, .. } = &mut session.provider_state else {
            unreachable!()
        };
        *issuer = format!("http://{}", listener.local_addr().unwrap());
        registry.insert(session).await;

        let poll = post(|| async {
            Json(json!({"authorization_code": "code", "code_verifier": "verifier"}))
        });
        let sessions = registry.clone();
        let exchange = post(move || async move {
            // Cancel after approval but before the controller receives the tokens.
            sessions.cancel(&id, &user).await;
            Json(json!({"id_token": "id", "access_token": "access", "refresh_token": "refresh"}))
        });
        let app = Router::new()
            .route("/api/accounts/deviceauth/token", poll)
            .route("/oauth/token", exchange);
        let _server = crate::tests::spawn_aborting(async move { axum::serve(listener, app).await });

        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            super::poll_codex_device_auth(state, id),
        )
        .await
        .expect("cancelled exchange should stop before credential storage");
        assert!(matches!(
            registry.get(&id).await.unwrap().status,
            DeviceAuthStatus::Cancelled
        ));
    }

    #[tokio::test]
    async fn codex_device_login_waits_for_authorization_then_exchanges_code() {
        let server = MockServer::start_async().await;
        let state = codex_http_test_state();
        let start = server
            .mock_async(|when, then| {
                when.method(POST)
                    .path("/api/accounts/deviceauth/usercode")
                    .json_body(json!({ "client_id": "test-client" }));
                then.status(200).json_body(json!({
                    "device_auth_id": "test-device-auth",
                    "user_code": "ABCD-EFGH",
                    "interval": "5",
                }));
            })
            .await;
        let challenge = request_codex_user_code(&state, &server.base_url(), "test-client")
            .await
            .expect("issue a code");
        start.assert_async().await;
        assert_eq!(challenge.user_code, "ABCD-EFGH");
        assert_eq!(challenge.interval, 5);

        // The first poll happens before the user has opened OpenAI's page.
        // Subsequent polls must keep the same challenge alive while they sign in.
        for status in [403, 403, 404] {
            let pending = server
                .mock_async(|when, then| {
                    when.method(POST)
                        .path("/api/accounts/deviceauth/token")
                        .json_body(json!({
                            "device_auth_id": "test-device-auth",
                            "user_code": "ABCD-EFGH",
                        }));
                    then.status(status);
                })
                .await;
            let result = poll_codex_token(
                &state,
                &server.base_url(),
                &challenge.device_auth_id,
                &challenge.user_code,
            )
            .await;
            assert!(
                matches!(result, Ok(None)),
                "HTTP {status} must remain pending"
            );
            pending.assert_async().await;
            pending.delete_async().await;
        }

        let authorized = server
            .mock_async(|when, then| {
                when.method(POST)
                    .path("/api/accounts/deviceauth/token")
                    .json_body(json!({
                        "device_auth_id": "test-device-auth",
                        "user_code": "ABCD-EFGH",
                    }));
                then.status(200).json_body(json!({
                    "authorization_code": "test-authorization-code",
                    "code_verifier": "test-code-verifier",
                }));
            })
            .await;
        let exchange = server
            .mock_async(|when, then| {
                when.method(POST)
                    .path("/oauth/token")
                    .header("content-type", "application/x-www-form-urlencoded")
                    .body_contains("grant_type=authorization_code")
                    .body_contains("code=test-authorization-code")
                    .body_contains("client_id=test-client")
                    .body_contains("code_verifier=test-code-verifier")
                    .body_contains(format!(
                        "redirect_uri={}",
                        urlencoding::encode(&format!("{}/deviceauth/callback", server.base_url()))
                    ));
                then.status(200).json_body(json!({
                    "id_token": "test-id-token",
                    "access_token": "test-access-token",
                    "refresh_token": "test-refresh-token",
                }));
            })
            .await;
        let code = poll_codex_token(
            &state,
            &server.base_url(),
            &challenge.device_auth_id,
            &challenge.user_code,
        )
        .await
        .expect("poll succeeds")
        .expect("authorization code is ready");
        let tokens =
            exchange_codex_code_for_tokens(&state, &server.base_url(), "test-client", &code)
                .await
                .expect("exchange authorized code");
        assert_eq!(tokens.access_token, "test-access-token");
        authorized.assert_async().await;
        exchange.assert_async().await;
    }

    #[tokio::test]
    async fn codex_missing_usercode_endpoint_does_not_claim_account_setting_is_off() {
        let server = MockServer::start_async().await;
        let unavailable = server
            .mock_async(|when, then| {
                when.method(POST).path("/api/accounts/deviceauth/usercode");
                then.status(404);
            })
            .await;
        let result =
            request_codex_user_code(&codex_http_test_state(), &server.base_url(), "test-client")
                .await;
        let Err((_, error)) = result else {
            panic!("missing endpoint must fail")
        };
        assert!(error.0.message.contains("authentication server"));
        assert!(!error.0.message.contains("Settings"));
        unavailable.assert_async().await;
    }

    #[test]
    fn github_poll_retries_rate_limits_and_server_failures() {
        for status in [
            reqwest::StatusCode::TOO_MANY_REQUESTS,
            reqwest::StatusCode::INTERNAL_SERVER_ERROR,
            reqwest::StatusCode::SERVICE_UNAVAILABLE,
        ] {
            assert!(matches!(
                github_token_poll_http_error(status),
                GithubTokenPollError::Retryable(_)
            ));
        }
    }

    #[test]
    fn github_poll_stops_on_non_retryable_http_failures() {
        for status in [
            reqwest::StatusCode::BAD_REQUEST,
            reqwest::StatusCode::UNAUTHORIZED,
            reqwest::StatusCode::FORBIDDEN,
        ] {
            assert!(matches!(
                github_token_poll_http_error(status),
                GithubTokenPollError::Terminal(_)
            ));
        }
    }
}

#[cfg(test)]
#[path = "device_auth_claude_material_tests.rs"]
mod claude_material_tests;

#[cfg(test)]
#[path = "device_auth_sign_in_name_tests.rs"]
mod sign_in_name_tests;
