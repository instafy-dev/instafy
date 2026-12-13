use std::str::FromStr;

use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{delete, get, patch, post};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use runtime_contracts::agent_face;
use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;
use tokio_postgres::error::SqlState;
use tokio_postgres::Transaction;
use uuid::Uuid;

use crate::active_job_auth::{
    authorize_active_job_if_scoped, ActiveJobAuthorization, ActiveJobProjectAccess,
};
use crate::auth::{authenticate_request, require_user_session, RequestContext};
use crate::credentials;
use crate::projects::{
    ensure_project_access, ensure_project_read_access, ensure_project_write_access,
    load_project_record,
};
use crate::sign_in_room::{self, OwnerSignIns, SignIn};
use crate::typed_sql::typed;
use crate::utils::double_option;
use crate::{bad_request, forbidden, internal_error, not_found, ApiError, AppState};

const MAX_HANDLE_LEN: usize = 20;
const MAX_DESCRIPTION_LEN: usize = 800;
const MAX_BIO_LEN: usize = 500;
const MAX_MODEL_LEN: usize = 120;

const PROVIDER_OPENAI: &str = "openai";
const PROVIDER_DEEPSEEK: &str = "deepseek";
const PROVIDER_ZAI: &str = "zai";
const PROVIDER_GEMINI: &str = "gemini";
const PROVIDER_ASSISTANT: &str = "assistant";
/// An agent whose turns run on its owner's own Claude Code, on their own
/// computer (docs/Local-Engine-Turns.md 11.3). Only its owner chooses it, and
/// only with no credential: no credential's hint ever makes an agent one.
const PROVIDER_CLAUDE_CODE: &str = crate::claude_code_lane::PROVIDER;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentProfile {
    id: String,
    handle: String,
    display_name: Option<String>,
    description: Option<String>,
    bio: Option<String>,
    avatar_seed: String,
    provider: String,
    model: Option<String>,
    reasoning_effort: Option<String>,
    credential_id: Option<String>,
    /// The Claude Code login a Claude Code agent's turns run on
    /// (docs/Local-Engine-Turns.md 11.19); null for its owner's first login,
    /// and for every other agent.
    claude_code_login_id: Option<String>,
    /// Its backup AIs (docs/Local-Engine-Turns.md 11.20), in order, only the
    /// live ones: a connection its owner holds and has not revoked, a Claude
    /// Code login that exists for them. Each `{"credentialId": "<uuid>"}` or
    /// `{"claudeCodeLoginId": "<uuid>"}`; empty for an agent on Instafy AI or
    /// the default.
    backup_ais: Vec<JsonValue>,
    /// An owner-only hint for an ordinary chat. Dispatch still checks the
    /// turn's permissions, current usage, and which engines can take it.
    #[serde(skip_serializing_if = "Option::is_none")]
    primary_limit: Option<PrimaryLimit>,
    #[serde(skip_serializing_if = "Option::is_none")]
    route_hint: Option<RouteHint>,
    /// Older controllers ignore agentReview. Studio may offer guarded
    /// handoffs only when the serving controller enforces them.
    supports_agent_review: bool,
    runtime_id: Option<String>,
    deleted_at: Option<String>,
    created_at: String,
    updated_at: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PrimaryLimit {
    resets_at: String,
    backup: Option<JsonValue>,
}

/// Exceptions to a normal primary, only on the owner's list. No names,
/// usage totals, or references beyond the agent's own listed backups.
#[derive(Debug, Serialize)]
struct RouteHint {
    reason: RouteReason,
    text: RouteChoice,
    attachments: RouteChoice,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "snake_case")]
enum RouteReason {
    Limited,
    Missing,
    Unavailable,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RouteChoice {
    backup: Option<JsonValue>,
    blocked: bool,
    /// Next time to check the ordering, not a provider-guaranteed reset.
    check_at: Option<String>,
}

fn route_hint(
    ais: &sign_in_room::AgentAis,
    lane_allowed: bool,
    default_limit: Option<DateTime<Utc>>,
) -> Option<RouteHint> {
    use sign_in_room::FirstAi;
    let first = ais.ais.first().filter(|ai| ai.first);
    let inherited = ais.first == FirstAi::NotOwn;
    let reason = match first {
        Some(ai) if ai.limited_until.is_some() => RouteReason::Limited,
        Some(ai) if !lane_allowed && ai.sign_in.login().is_some() => RouteReason::Unavailable,
        Some(_) => return None,
        None if inherited && default_limit.is_some() => RouteReason::Limited,
        None if inherited => return None,
        None => RouteReason::Missing,
    };
    let choice = |refuses_login: bool| {
        let selected = ais
            .choose_for_turn(refuses_login)
            .map(|index| &ais.ais[index]);
        let backup = selected.filter(|ai| !ai.first).map(|ai| ai.sign_in.entry());
        // A missing connection with no live backup falls back to the
        // person's default. A Claude Code agent without a login waits.
        let falls_back = selected.is_none() && !matches!(ais.first, FirstAi::ClaudeCode(_));
        let blocked = if falls_back {
            default_limit.is_some()
        } else {
            selected.is_none_or(|ai| {
                ai.limited_until.is_some() || (refuses_login && ai.sign_in.login().is_some())
            })
        };
        let check_at = if falls_back {
            default_limit
        } else {
            ais.ais
                .iter()
                .filter(|ai| !refuses_login || ai.sign_in.login().is_none())
                .filter_map(|ai| ai.limited_until)
                .min()
        };
        RouteChoice {
            backup,
            blocked,
            check_at: check_at.map(|time| time.to_rfc3339()),
        }
    };
    Some(RouteHint {
        reason,
        text: choice(!lane_allowed),
        attachments: choice(true),
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListMyAgentsQuery {
    project_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CreateAgentBody {
    credential_id: Option<String>,
    handle: Option<String>,
    display_name: Option<String>,
    description: Option<String>,
    bio: Option<String>,
    avatar_seed: Option<String>,
    provider: Option<String>,
    model: Option<String>,
    reasoning_effort: Option<String>,
    /// One of the owner's own Claude Code logins, with `provider:
    /// "claude-code"` only (11.19).
    claude_code_login_id: Option<String>,
    /// Its backup AIs, in order (11.20, crate::sign_in_room): absent or null
    /// for none.
    backup_ais: Option<JsonValue>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateAgentBody {
    handle: Option<String>,
    #[serde(default, deserialize_with = "double_option")]
    display_name: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    description: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    bio: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    avatar_seed: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    credential_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    model: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    reasoning_effort: Option<Option<String>>,
    /// The agent's AI when it has no credential: `"claude-code"` makes it a
    /// Claude Code agent (11.3), which takes no credential in the same body.
    provider: Option<String>,
    /// The Claude Code login its turns run on (11.19): absent keeps it, null
    /// clears it (its owner's first login), and a value, one of the owner's
    /// own logins, sets it on an agent whose AI is Claude Code after the
    /// request.
    #[serde(default, deserialize_with = "double_option")]
    claude_code_login_id: Option<Option<String>>,
    /// Its backup AIs (11.20, crate::sign_in_room): absent keeps them, a
    /// list replaces them, and `[]` or null clears them. Choosing Instafy AI
    /// or the default clears them too.
    #[serde(default, deserialize_with = "double_option")]
    backup_ais: Option<Option<JsonValue>>,
    project_id: Option<String>,
    #[serde(default, deserialize_with = "double_option")]
    runtime_id: Option<Option<String>>,
}

pub(crate) fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/projects/:project_id/agents/:agent_id/profile",
            get(get_project_agent_profile),
        )
        .route("/me/agents", get(list_my_agents))
        .route("/me/agents", post(create_my_agent))
        .route("/me/agents/:agent_id", patch(update_my_agent))
        .route("/me/agents/:agent_id", delete(delete_my_agent))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PublicAgentProfile {
    id: Uuid,
    handle: String,
    display_name: Option<String>,
    avatar_seed: String,
    bio: Option<String>,
}

async fn get_project_agent_profile(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath((project_id_raw, agent_id_raw)): AxumPath<(String, String)>,
) -> Result<Json<PublicAgentProfile>, (StatusCode, Json<ApiError>)> {
    let context = authenticate_request(&state.config, &headers).await?;
    require_user_session(&context)?;
    let project_id = Uuid::from_str(project_id_raw.trim())
        .map_err(|_| bad_request("projectId must be a valid UUID"))?;
    let agent_id = Uuid::from_str(agent_id_raw.trim())
        .map_err(|_| bad_request("agentId must be a valid UUID"))?;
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
    ensure_project_read_access(&transaction, &project, &context, None).await?;
    let row = transaction
        .query_opt(
            "select id, user_id, handle, display_name, avatar_seed, bio
             from user_agents where id = $1 and deleted_at is null",
            &[&agent_id],
        )
        .await
        .map_err(|error| internal_error(format!("failed to load agent profile: {error}")))?
        .ok_or_else(|| not_found("agent profile not found"))?;
    // An old message or membership in another space does not make the
    // owner's current public profile available in this project.
    let owner_context = RequestContext {
        user_id: Some(row.get("user_id")),
        is_service_role: false,
        scoped_claims: None,
    };
    ensure_project_read_access(&transaction, &project, &owner_context, None).await?;
    let profile = PublicAgentProfile {
        id: row.get("id"),
        handle: row.get("handle"),
        display_name: row.get("display_name"),
        avatar_seed: row.get("avatar_seed"),
        bio: row.get("bio"),
    };
    transaction
        .commit()
        .await
        .map_err(|error| internal_error(format!("failed to finish agent profile read: {error}")))?;
    Ok(Json(profile))
}

fn normalize_handle(input: &str) -> Result<String, (StatusCode, Json<ApiError>)> {
    let trimmed = input.trim().trim_start_matches('@').trim().to_lowercase();
    if trimmed.is_empty() {
        return Err(bad_request("handle is required"));
    }
    if trimmed.len() > MAX_HANDLE_LEN {
        return Err(bad_request("handle is too long (max 20 chars)"));
    }
    let bytes = trimmed.as_bytes();
    let first = *bytes.first().unwrap();
    let valid_first = (b'a'..=b'z').contains(&first) || (b'0'..=b'9').contains(&first);
    if !valid_first {
        return Err(bad_request("handle must start with a letter or number"));
    }
    for &byte in bytes {
        let ok = (b'a'..=b'z').contains(&byte)
            || (b'0'..=b'9').contains(&byte)
            || byte == b'_'
            || byte == b'-';
        if !ok {
            return Err(bad_request(
                "handle must contain only letters, numbers, '_' or '-'",
            ));
        }
    }
    if trimmed == "octo" || trimmed == "ai" {
        return Err(bad_request("handle is reserved"));
    }
    Ok(trimmed)
}

fn normalize_optional_text(value: Option<String>) -> Option<String> {
    value
        .map(|entry| entry.trim().to_string())
        .filter(|entry| !entry.is_empty())
}

/// A saved agent's face (docs/Brand.md, "Octo's hatchlings") is a picture or the
/// hatchling its owner picked, exactly `hatchling:1` to `hatchling:8`; Octo keeps
/// its own tile and takes no hatchling. Studio sends the agent's own id
/// (`agent_id`, once there is an agent) when Octo's picture is removed, and an
/// older Studio sends it for any agent; it saves as before. Any other seed is
/// refused, a value that only looks like a stamp included.
fn validate_avatar_seed(
    seed: &str,
    agent_id: Option<&Uuid>,
    octo: bool,
) -> Result<(), (StatusCode, Json<ApiError>)> {
    if agent_face::is_picture_seed(seed) || agent_id.is_some_and(|id| seed == id.to_string()) {
        return Ok(());
    }
    if octo {
        return Err(bad_request("Octo's avatarSeed must be a picture"));
    }
    if agent_face::parse_hatchling_seed(seed).is_none() {
        return Err(bad_request(
            "avatarSeed must be a picture or hatchling:1 to hatchling:8",
        ));
    }
    Ok(())
}

fn normalize_optional_description(
    value: Option<String>,
) -> Result<Option<String>, (StatusCode, Json<ApiError>)> {
    let normalized = normalize_optional_text(value);
    if let Some(ref description) = normalized {
        if description.len() > MAX_DESCRIPTION_LEN {
            return Err(bad_request(format!(
                "description is too long (max {} chars)",
                MAX_DESCRIPTION_LEN
            )));
        }
    }
    Ok(normalized)
}

fn normalize_optional_bio(
    value: Option<String>,
) -> Result<Option<String>, (StatusCode, Json<ApiError>)> {
    let normalized = normalize_optional_text(value);
    if normalized
        .as_ref()
        .is_some_and(|bio| bio.chars().count() > MAX_BIO_LEN)
    {
        return Err(bad_request("bio is too long (max 500 characters)"));
    }
    Ok(normalized)
}

fn normalize_provider_id(raw: Option<&str>) -> Option<String> {
    raw.map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty())
        .map(|value| match value.as_str() {
            PROVIDER_OPENAI => PROVIDER_OPENAI.to_string(),
            PROVIDER_DEEPSEEK => PROVIDER_DEEPSEEK.to_string(),
            PROVIDER_ZAI => PROVIDER_ZAI.to_string(),
            PROVIDER_GEMINI | "google" | "google-ai" | "google_gemini" | "google-gemini" => {
                PROVIDER_GEMINI.to_string()
            }
            PROVIDER_ASSISTANT => PROVIDER_ASSISTANT.to_string(),
            _ => PROVIDER_OPENAI.to_string(),
        })
}

/// Whether a request body's `provider` chooses Claude Code.
fn chooses_claude_code(provider: Option<&str>) -> bool {
    provider.is_some_and(|value| value.trim().eq_ignore_ascii_case(PROVIDER_CLAUDE_CODE))
}

/// Refuses Claude Code as an agent's AI when the rollout switch does not cover
/// its owner, or when the same body also picks a credential.
fn ensure_claude_code_choice(
    state: &AppState,
    user_id: Uuid,
    picks_credential: bool,
) -> Result<(), (StatusCode, Json<ApiError>)> {
    if picks_credential {
        return Err(bad_request(
            "A Claude Code agent takes no credential: send provider or credentialId, not both.",
        ));
    }
    if !state.config.claude_code_lane.allow(user_id) {
        return Err(crate::claude_code_lane::not_allowed());
    }
    Ok(())
}

/// A `claudeCodeLoginId` that names no Claude Code login of the agent
/// owner's own.
const CLAUDE_CODE_LOGIN_UNKNOWN: &str = "claude_code_login_unknown";

/// The Claude Code login `raw` names for an agent whose provider after the
/// request is `provider` (docs/Local-Engine-Turns.md 11.19): one of
/// `user_id`'s own logins, on a Claude Code agent only. The login is held
/// until the request ends, so a delete of it waits for the agent's save and
/// then clears it there too (`on delete set null`). The composite reference
/// on `user_agents` keeps any other person's login out whoever writes the
/// row; this answers the person with the reason instead.
async fn resolve_claude_code_login(
    transaction: &Transaction<'_>,
    user_id: &Uuid,
    provider: &str,
    raw: &str,
) -> Result<Uuid, (StatusCode, Json<ApiError>)> {
    if provider != PROVIDER_CLAUDE_CODE {
        return Err(bad_request(
            "claudeCodeLoginId goes only with an agent whose AI is Claude Code.",
        ));
    }
    let unknown = || {
        (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(ApiError::with_details(
                "That Claude Code login isn't one of yours.",
                CLAUDE_CODE_LOGIN_UNKNOWN,
                serde_json::json!({ "reason": "unknown" }),
            )),
        )
    };
    let login_id = Uuid::from_str(raw.trim()).map_err(|_| unknown())?;
    let owned = transaction
        .query_opt(
            "select 1 from claude_code_logins
              where id = $1 and user_id = $2
              for key share",
            &[&login_id, user_id],
        )
        .await
        .map_err(|error| {
            internal_error(format!("failed to check the Claude Code login: {error}"))
        })?;
    match owned {
        Some(_) => Ok(login_id),
        None => Err(unknown()),
    }
}

/// The live backups of the agent `row` holds (its `credential_id`,
/// `provider`, `claude_code_login_id` and `backup_ais`), as the agent list
/// returns them (docs/Local-Engine-Turns.md 11.20): in order, each one of
/// `owner`'s live connections or logins and not the agent's first AI, and
/// none for an agent on Instafy AI or the default.
fn live_agent_ais(row: &tokio_postgres::Row, owner: &OwnerSignIns) -> sign_in_room::AgentAis {
    let credential_id: Option<Uuid> = row.get("credential_id");
    let provider: String = row.get("provider");
    let agent_ai = sign_in_room::AgentAiRow {
        credential_id,
        claude_code: provider == PROVIDER_CLAUDE_CODE && credential_id.is_none(),
        claude_code_login_id: row.get("claude_code_login_id"),
        backup_ais: row.get("backup_ais"),
    };
    sign_in_room::AgentAis::of(&agent_ai, owner)
}

fn backup_entries(ais: &sign_in_room::AgentAis) -> Vec<JsonValue> {
    ais.backups().into_iter().map(SignIn::entry).collect()
}

/// The AI an agent with no credential falls back to when it stops using
/// Claude Code: @octo's own, or Instafy AI's default for any other agent.
fn provider_without_credential(handle: &str) -> String {
    if agent_face::is_octo_handle(handle) {
        PROVIDER_ASSISTANT.to_string()
    } else {
        PROVIDER_OPENAI.to_string()
    }
}

fn normalize_optional_model(
    value: Option<String>,
) -> Result<Option<String>, (StatusCode, Json<ApiError>)> {
    let normalized = normalize_optional_text(value);
    if let Some(ref model) = normalized {
        if model.len() > MAX_MODEL_LEN {
            return Err(bad_request(format!(
                "model is too long (max {} chars)",
                MAX_MODEL_LEN
            )));
        }
    }
    Ok(normalized)
}

/// Unknown efforts still inherit. Persistent needs a separate model and
/// credential check after resolving the actual provider.
fn normalize_optional_reasoning_effort(value: Option<String>) -> Option<String> {
    value
        .map(|entry| entry.trim().to_ascii_lowercase())
        .filter(|entry| {
            matches!(
                entry.as_str(),
                "minimal" | "low" | "medium" | "high" | "persistent"
            )
        })
}

pub(crate) fn supports_persistent(
    credential: Option<Uuid>,
    provider: &str,
    model: Option<&str>,
) -> bool {
    credential.is_some() && provider == PROVIDER_OPENAI && model == Some(crate::persistent::MODEL)
}

fn check_effort(effort: Option<&str>, supported: bool) -> Result<(), (StatusCode, Json<ApiError>)> {
    if effort == Some("persistent") && !supported {
        return Err(bad_request(
            "For Persistent mode, choose GPT-6.3 Astra and a personal OpenAI API key or ChatGPT login.",
        ));
    }
    Ok(())
}

/// Every credential an agent create or update selects passes through here,
/// so an agent can only pin a live credential its owner holds.
pub(crate) async fn resolve_agent_provider_for_credential(
    transaction: &Transaction<'_>,
    user_id: &Uuid,
    credential_id: &Uuid,
) -> Result<String, (StatusCode, Json<ApiError>)> {
    let Some(credentials::OwnedCredential { kind, metadata }) =
        credentials::load_owned_live_credential(transaction, user_id, credential_id).await?
    else {
        return Err(not_found("credential not found"));
    };

    if kind == "codex_auth_json" {
        return Ok(PROVIDER_OPENAI.to_string());
    }

    let provider_hint = metadata
        .as_object()
        .and_then(|map| map.get("provider"))
        .and_then(JsonValue::as_str);
    Ok(normalize_provider_id(provider_hint).unwrap_or_else(|| PROVIDER_OPENAI.to_string()))
}

#[derive(Debug, Clone)]
pub(crate) struct OctoAgentProfile {
    pub(crate) id: Uuid,
    pub(crate) display_name: Option<String>,
    pub(crate) description: Option<String>,
}

pub(crate) async fn load_or_create_octo_agent_profile(
    transaction: &Transaction<'_>,
    user_id: &Uuid,
) -> Result<OctoAgentProfile, (StatusCode, Json<ApiError>)> {
    let existing = transaction
        .query_typed_opt(
            "select id, display_name, description
             from user_agents
             where user_id = $1 and lower(handle) = 'octo' and deleted_at is null
             limit 1",
            typed![user_id],
        )
        .await
        .map_err(|error| internal_error(format!("failed to check octo agent profile: {error}")))?;

    if let Some(existing) = existing {
        let id: Uuid = existing.get("id");
        let display_name: Option<String> = existing.get("display_name");
        let description: Option<String> = existing.get("description");
        return Ok(OctoAgentProfile {
            id,
            display_name,
            description,
        });
    }

    let agent_id = Uuid::new_v4();
    let provider = "assistant".to_string();
    let handle = "octo".to_string();
    let display_name = Some("Octo".to_string());
    let description: Option<String> = None;
    let avatar_seed = "octo".to_string();

    let insert = transaction
        .execute(
            "insert into user_agents (
                 id, user_id, provider, handle, display_name, description, avatar_seed
             ) values ($1, $2, $3, $4, $5, $6, $7)",
            &[
                &agent_id,
                user_id,
                &provider,
                &handle,
                &display_name,
                &description,
                &avatar_seed,
            ],
        )
        .await;

    match insert {
        Ok(_) => {}
        Err(error) => {
            if error
                .as_db_error()
                .map(|db| db.code() == &SqlState::UNIQUE_VIOLATION)
                .unwrap_or(false)
            {
                // Another request created @octo in the meantime; fall through to reload.
            } else {
                return Err(internal_error(format!(
                    "failed to insert octo agent profile: {error}"
                )));
            }
        }
    }

    let row = transaction
        .query_typed_one(
            "select id, display_name, description
             from user_agents
             where user_id = $1 and lower(handle) = 'octo' and deleted_at is null
             limit 1",
            typed![user_id],
        )
        .await
        .map_err(|error| internal_error(format!("failed to reload octo agent profile: {error}")))?;

    let id: Uuid = row.get("id");
    let display_name: Option<String> = row.get("display_name");
    let description: Option<String> = row.get("description");

    Ok(OctoAgentProfile {
        id,
        display_name,
        description,
    })
}

fn generate_handle_base(label: Option<&str>) -> String {
    let raw = label.unwrap_or("codex");
    let lowered = raw.trim().to_lowercase();
    let mut out = String::with_capacity(lowered.len());
    let mut prev_sep = false;
    for ch in lowered.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch);
            prev_sep = false;
            continue;
        }
        if !prev_sep {
            out.push('-');
            prev_sep = true;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    let trimmed = if trimmed.is_empty() {
        "codex".to_string()
    } else {
        trimmed
    };
    let trimmed = if trimmed.len() > MAX_HANDLE_LEN {
        trimmed[..MAX_HANDLE_LEN].to_string()
    } else {
        trimmed
    };
    let starts_ok = trimmed
        .as_bytes()
        .first()
        .map(|byte| (b'a'..=b'z').contains(byte) || (b'0'..=b'9').contains(byte))
        .unwrap_or(false);
    if starts_ok {
        trimmed
    } else {
        format!("bot-{}", trimmed)
            .chars()
            .take(MAX_HANDLE_LEN)
            .collect::<String>()
            .trim_matches('-')
            .to_string()
    }
}

async fn handle_exists(
    transaction: &Transaction<'_>,
    user_id: &Uuid,
    handle: &str,
) -> Result<bool, (StatusCode, Json<ApiError>)> {
    let row = transaction
        .query_opt(
            "select 1 from user_agents where user_id = $1 and lower(handle) = lower($2) and deleted_at is null limit 1",
            &[user_id, &handle],
        )
        .await
        .map_err(|error| internal_error(format!("failed to check agent handle uniqueness: {error}")))?;
    Ok(row.is_some())
}

pub(crate) async fn create_default_agent_for_credential(
    transaction: &Transaction<'_>,
    user_id: Uuid,
    credential_id: Uuid,
    label: Option<&str>,
    description: Option<String>,
    model: Option<String>,
    reasoning_effort: Option<String>,
    provider: &str,
) -> Result<(Uuid, String), (StatusCode, Json<ApiError>)> {
    let base = generate_handle_base(label);
    let mut handle = base.clone();
    if handle == "octo" || handle == "ai" {
        handle = "codex".to_string();
    }
    if handle.len() > MAX_HANDLE_LEN {
        handle = handle[..MAX_HANDLE_LEN].to_string();
    }
    handle = handle.trim_matches('-').to_string();
    if handle.is_empty() {
        handle = "codex".to_string();
    }

    if handle_exists(transaction, &user_id, &handle).await? {
        for suffix in 2..=50 {
            let suffix_str = suffix.to_string();
            let max_base = MAX_HANDLE_LEN.saturating_sub(1 + suffix_str.len());
            let trimmed_base = base.chars().take(max_base.max(1)).collect::<String>();
            let candidate = format!("{}-{}", trimmed_base.trim_matches('-'), suffix_str);
            if candidate.len() > MAX_HANDLE_LEN {
                continue;
            }
            if !handle_exists(transaction, &user_id, &candidate).await? {
                handle = candidate;
                break;
            }
        }
    }

    let agent_id = Uuid::new_v4();
    // Credential-created agents take the agent id as their avatar seed, like
    // every other new agent.
    let avatar_seed = agent_id.to_string();
    let display_name = label
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let description = normalize_optional_description(description)?;
    let model = normalize_optional_model(model)?;
    let reasoning_effort = normalize_optional_reasoning_effort(reasoning_effort);

    transaction
        .execute(
            "insert into user_agents (
                 id, user_id, credential_id, provider, model, reasoning_effort, handle, display_name, description, avatar_seed
             ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
            &[
                &agent_id,
                &user_id,
                &credential_id,
                &provider,
                &model,
                &reasoning_effort,
                &handle,
                &display_name,
                &description,
                &avatar_seed,
            ],
        )
        .await
        .map_err(|error| internal_error(format!("failed to insert agent profile: {error}")))?;

    Ok((agent_id, handle))
}

async fn list_my_agents(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<ListMyAgentsQuery>,
) -> Result<Json<Vec<AgentProfile>>, (StatusCode, Json<ApiError>)> {
    let context = authenticate_request(&state.config, &headers).await?;

    let project_id = query
        .project_id
        .as_deref()
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
        .map(|value| {
            Uuid::from_str(value).map_err(|_| bad_request("projectId must be a valid UUID"))
        })
        .transpose()?;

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
        let requested_project_id = project_id.as_ref().ok_or_else(|| {
            bad_request("projectId is required when listing agents with a job token")
        })?;
        active_job.ensure_project_id(requested_project_id)?;
    }
    let access_context = active_job
        .as_ref()
        .map(ActiveJobAuthorization::subject_context)
        .unwrap_or_else(|| context.clone());
    let user_id = if let Some(active_job) = active_job.as_ref() {
        active_job.subject_user_id
    } else {
        require_user_session(&context)?
    };

    if let Some(project_id) = project_id.as_ref() {
        let project = load_project_record(&transaction, project_id).await?;
        ensure_project_access(&transaction, &project, &access_context, None).await?;
    }

    let _ = load_or_create_octo_agent_profile(&transaction, &user_id).await?;

    let rows = transaction
        .query(
            "select ua.id,
                    ua.handle,
                    ua.display_name,
                    ua.description,
                    ua.bio,
                    ua.avatar_seed,
                    ua.provider,
                    ua.model,
                    ua.reasoning_effort,
                    ua.credential_id,
                    ua.claude_code_login_id,
                    ua.backup_ais,
                    ua.deleted_at,
                    ua.created_at,
                    ua.updated_at,
                    uaps.runtime_id as runtime_id
             from user_agents ua
             left join user_agent_project_settings uaps
               on uaps.user_id = ua.user_id
              and uaps.agent_id = ua.id
              and uaps.project_id = $2
             where ua.user_id = $1 and ua.deleted_at is null
             order by ua.created_at asc, ua.id asc
             limit 200",
            &[&user_id, &project_id],
        )
        .await
        .map_err(|error| internal_error(format!("failed to list agents: {error}")))?;
    let owner_sign_ins = OwnerSignIns::load(&transaction, &user_id).await?;

    let default_limit = owner_sign_ins.default_limit();
    let lane_allowed = state.config.claude_code_lane.allow(user_id);
    let agents = rows
        .into_iter()
        .map(|row| {
            let ais = live_agent_ais(&row, &owner_sign_ins);
            let backup_ais = backup_entries(&ais);
            // Do not expose plan information to scoped job tokens, including
            // when the job runs on behalf of this owner.
            let primary_limit = if active_job.is_none() {
                ais.ais
                    .iter()
                    .find(|ai| ai.first)
                    .and_then(|ai| ai.limited_until)
                    .map(|reset| PrimaryLimit {
                        resets_at: reset.to_rfc3339(),
                        backup: ais.next_with_room().map(SignIn::entry),
                    })
            } else {
                None
            };
            let id: Uuid = row.get("id");
            let handle: String = row.get("handle");
            let display_name: Option<String> = row.get("display_name");
            let description: Option<String> = row.get("description");
            let bio: Option<String> = row.get("bio");
            let avatar_seed: String = row.get("avatar_seed");
            let provider: String = row.get("provider");
            let model: Option<String> = row.get("model");
            let reasoning_effort: Option<String> = row.get("reasoning_effort");
            let credential_id: Option<Uuid> = row.get("credential_id");
            let claude_code_login_id: Option<Uuid> = row.get("claude_code_login_id");
            let runtime_id: Option<Uuid> = row.get("runtime_id");
            let deleted_at: Option<DateTime<Utc>> = row.get("deleted_at");
            let created_at: DateTime<Utc> = row.get("created_at");
            let updated_at: DateTime<Utc> = row.get("updated_at");

            AgentProfile {
                id: id.to_string(),
                handle,
                display_name,
                description,
                bio,
                avatar_seed,
                provider,
                model,
                reasoning_effort,
                credential_id: credential_id.map(|value| value.to_string()),
                claude_code_login_id: claude_code_login_id.map(|value| value.to_string()),
                backup_ais,
                primary_limit,
                supports_agent_review: true,
                route_hint: if active_job.is_none() {
                    route_hint(&ais, lane_allowed, default_limit)
                } else {
                    None
                },
                runtime_id: runtime_id.map(|value| value.to_string()),
                deleted_at: deleted_at.map(|dt| dt.to_rfc3339()),
                created_at: created_at.to_rfc3339(),
                updated_at: updated_at.to_rfc3339(),
            }
        })
        .collect();

    transaction
        .commit()
        .await
        .map_err(|error| internal_error(format!("failed to commit agent list: {error}")))?;

    Ok(Json(agents))
}

async fn create_my_agent(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<CreateAgentBody>,
) -> Result<Json<AgentProfile>, (StatusCode, Json<ApiError>)> {
    let context = authenticate_request(&state.config, &headers).await?;
    let user_id = require_user_session(&context)?;

    let credential_id = body
        .credential_id
        .as_deref()
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
        .map(|value| {
            Uuid::from_str(value).map_err(|_| bad_request("credentialId must be a valid UUID"))
        })
        .transpose()?;

    let display_name = normalize_optional_text(body.display_name);
    let description = normalize_optional_description(body.description)?;
    let bio = normalize_optional_bio(body.bio)?;
    let model = normalize_optional_model(body.model)?;
    let reasoning_effort = normalize_optional_reasoning_effort(body.reasoning_effort);

    let mut connection = state
        .pool
        .get()
        .await
        .map_err(|error| internal_error(format!("failed to get connection: {error}")))?;
    let transaction = connection
        .transaction()
        .await
        .map_err(|error| internal_error(format!("failed to start transaction: {error}")))?;

    let provider = if chooses_claude_code(body.provider.as_deref()) {
        ensure_claude_code_choice(&state, user_id, credential_id.is_some())?;
        PROVIDER_CLAUDE_CODE.to_string()
    } else {
        match credential_id.as_ref() {
            Some(credential_id) => {
                resolve_agent_provider_for_credential(&transaction, &user_id, credential_id).await?
            }
            None => normalize_provider_id(body.provider.as_deref())
                .unwrap_or_else(|| PROVIDER_OPENAI.to_string()),
        }
    };
    check_effort(
        reasoning_effort.as_deref(),
        supports_persistent(credential_id, &provider, model.as_deref()),
    )?;
    // The login a Claude Code agent's turns run on, one of the owner's own
    // (11.19). None: their first login.
    let claude_code_login_id = match body.claude_code_login_id.as_deref() {
        Some(raw) => Some(resolve_claude_code_login(&transaction, &user_id, &provider, raw).await?),
        None => None,
    };
    // Its backups (11.20): each one of the owner's own live connections and
    // logins, after a first AI of their own (crate::sign_in_room).
    let owner_sign_ins = OwnerSignIns::load(&transaction, &user_id).await?;
    let backup_ais = match body.backup_ais.as_ref() {
        Some(requested) => sign_in_room::checked_backup_ais(
            requested,
            sign_in_room::FirstAi::of(
                credential_id,
                provider == PROVIDER_CLAUDE_CODE,
                claude_code_login_id,
                &owner_sign_ins,
            ),
            &owner_sign_ins,
            state.config.claude_code_lane.allow(user_id),
        )?,
        None => Vec::new(),
    };

    let (agent_id, _handle) = if let Some(handle) = body
        .handle
        .as_deref()
        .filter(|value| !value.trim().is_empty())
    {
        let handle = normalize_handle(handle)?;
        if handle_exists(&transaction, &user_id, &handle).await? {
            return Err(bad_request("handle is already in use"));
        }
        let agent_id = Uuid::new_v4();
        let avatar_seed = normalize_optional_text(body.avatar_seed);
        if let Some(seed) = avatar_seed.as_deref() {
            validate_avatar_seed(seed, None, false)?;
        }
        let avatar_seed = avatar_seed.unwrap_or_else(|| agent_id.to_string());
        transaction
            .execute(
                "insert into user_agents (
                     id, user_id, credential_id, provider, model, reasoning_effort, handle, display_name, description, avatar_seed, claude_code_login_id
                 ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)",
                &[
                    &agent_id,
                    &user_id,
                    &credential_id,
                    &provider,
                    &model,
                    &reasoning_effort,
                    &handle,
                    &display_name,
                    &description,
                    &avatar_seed,
                    &claude_code_login_id,
                ],
            )
            .await
            .map_err(|error| internal_error(format!("failed to insert agent profile: {error}")))?;
        (agent_id, handle)
    } else {
        let credential_id = credential_id
            .ok_or_else(|| bad_request("credentialId is required when handle is omitted"))?;
        let credential_row = transaction
            .query_opt(
                "select label from user_credentials where id = $1 and user_id = $2 and revoked_at is null limit 1",
                &[&credential_id, &user_id],
            )
            .await
            .map_err(|error| internal_error(format!("failed to load credential label: {error}")))?;
        let Some(credential_row) = credential_row else {
            return Err(not_found("credential not found"));
        };
        let credential_label: Option<String> = credential_row.get("label");
        let seed_label = display_name
            .as_deref()
            .or_else(|| credential_label.as_deref());
        create_default_agent_for_credential(
            &transaction,
            user_id,
            credential_id,
            seed_label,
            description.clone(),
            model.clone(),
            reasoning_effort.clone(),
            &provider,
        )
        .await?
    };

    if !backup_ais.is_empty() {
        transaction
            .execute(
                "update user_agents set backup_ais = $3 where id = $1 and user_id = $2",
                &[&agent_id, &user_id, &sign_in_room::entries(&backup_ais)],
            )
            .await
            .map_err(|error| internal_error(format!("failed to save agent backups: {error}")))?;
    }

    // Credential-created defaults also accept public profile text without
    // feeding it into the runtime description or credential bootstrap path.
    if bio.is_some() {
        transaction
            .execute(
                "update user_agents set bio = $3 where id = $1 and user_id = $2",
                &[&agent_id, &user_id, &bio],
            )
            .await
            .map_err(|error| internal_error(format!("failed to save agent bio: {error}")))?;
    }

    let row = transaction
        .query_one(
            "select id, handle, display_name, description, bio, avatar_seed, provider, model, reasoning_effort, credential_id, claude_code_login_id, backup_ais, deleted_at, created_at, updated_at
             from user_agents
             where id = $1 and user_id = $2
             limit 1",
            &[&agent_id, &user_id],
        )
        .await
        .map_err(|error| internal_error(format!("failed to load new agent: {error}")))?;
    let backup_ais = backup_entries(&live_agent_ais(&row, &owner_sign_ins));

    transaction
        .commit()
        .await
        .map_err(|error| internal_error(format!("failed to commit agent insert: {error}")))?;

    let id: Uuid = row.get("id");
    let handle: String = row.get("handle");
    let display_name: Option<String> = row.get("display_name");
    let description: Option<String> = row.get("description");
    let bio: Option<String> = row.get("bio");
    let avatar_seed: String = row.get("avatar_seed");
    let provider: String = row.get("provider");
    let model: Option<String> = row.get("model");
    let reasoning_effort: Option<String> = row.get("reasoning_effort");
    let credential_id: Option<Uuid> = row.get("credential_id");
    let claude_code_login_id: Option<Uuid> = row.get("claude_code_login_id");
    let deleted_at: Option<DateTime<Utc>> = row.get("deleted_at");
    let created_at: DateTime<Utc> = row.get("created_at");
    let updated_at: DateTime<Utc> = row.get("updated_at");

    Ok(Json(AgentProfile {
        id: id.to_string(),
        handle,
        display_name,
        description,
        bio,
        avatar_seed,
        provider,
        model,
        reasoning_effort,
        credential_id: credential_id.map(|value| value.to_string()),
        claude_code_login_id: claude_code_login_id.map(|value| value.to_string()),
        backup_ais,
        primary_limit: None,
        supports_agent_review: true,
        route_hint: None,
        runtime_id: None,
        deleted_at: deleted_at.map(|dt| dt.to_rfc3339()),
        created_at: created_at.to_rfc3339(),
        updated_at: updated_at.to_rfc3339(),
    }))
}

async fn update_my_agent(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(agent_id_raw): AxumPath<String>,
    Json(body): Json<UpdateAgentBody>,
) -> Result<Json<AgentProfile>, (StatusCode, Json<ApiError>)> {
    let context = authenticate_request(&state.config, &headers).await?;
    let user_id = require_user_session(&context)?;

    let agent_id = Uuid::from_str(agent_id_raw.trim())
        .map_err(|_| bad_request("agentId must be a valid UUID"))?;

    let desired_handle = body
        .handle
        .as_deref()
        .map(|value| normalize_handle(value))
        .transpose()?;
    let bio_update = body.bio.map(normalize_optional_bio).transpose()?;
    let update_bio = bio_update.is_some();
    let next_bio = bio_update.flatten();

    let mut connection = state
        .pool
        .get()
        .await
        .map_err(|error| internal_error(format!("failed to get connection: {error}")))?;
    let transaction = connection
        .transaction()
        .await
        .map_err(|error| internal_error(format!("failed to start transaction: {error}")))?;

    // A concurrent partial edit must not reinstate a Persistent opt-in
    // that the owner just cleared on this agent.
    let existing = transaction
        .query_opt(
            "select handle, display_name, description, avatar_seed, provider, model, reasoning_effort, credential_id, claude_code_login_id
             from user_agents
             where id = $1 and user_id = $2 and deleted_at is null
             for no key update",
            &[&agent_id, &user_id],
        )
        .await
        .map_err(|error| internal_error(format!("failed to load agent: {error}")))?;

    let Some(existing) = existing else {
        return Err(not_found("agent not found"));
    };

    let existing_handle: String = existing.get("handle");
    let existing_display_name: Option<String> = existing.get("display_name");
    let existing_description: Option<String> = existing.get("description");
    let existing_avatar_seed: String = existing.get("avatar_seed");
    let existing_provider: String = existing.get("provider");
    let existing_model: Option<String> = existing.get("model");
    let existing_reasoning_effort: Option<String> = existing.get("reasoning_effort");
    let existing_credential_id: Option<Uuid> = existing.get("credential_id");
    let existing_claude_code_login_id: Option<Uuid> = existing.get("claude_code_login_id");

    let next_handle = desired_handle.unwrap_or_else(|| existing_handle.clone());
    if next_handle != existing_handle {
        let row = transaction
            .query_opt(
                "select 1 from user_agents
                 where user_id = $1 and lower(handle) = lower($2) and id <> $3 and deleted_at is null
                 limit 1",
                &[&user_id, &next_handle, &agent_id],
            )
            .await
            .map_err(|error| internal_error(format!("failed to check handle uniqueness: {error}")))?;
        if row.is_some() {
            return Err(bad_request("handle is already in use"));
        }
    }

    let next_display_name = match body.display_name {
        None => existing_display_name,
        Some(value) => normalize_optional_text(value),
    };

    let next_description = match body.description {
        None => existing_description,
        Some(value) => normalize_optional_description(value)?,
    };

    let next_avatar_seed = match body.avatar_seed {
        None => existing_avatar_seed,
        Some(value) => match normalize_optional_text(value) {
            // A seed the agent already has saves unchecked, as before.
            Some(candidate) if candidate != existing_avatar_seed => {
                validate_avatar_seed(
                    &candidate,
                    Some(&agent_id),
                    agent_face::is_octo_handle(&existing_handle),
                )?;
                candidate
            }
            _ => existing_avatar_seed,
        },
    };

    let claude_code_chosen = chooses_claude_code(body.provider.as_deref());
    if claude_code_chosen {
        ensure_claude_code_choice(&state, user_id, body.credential_id.is_some())?;
    }
    let credential_cleared = matches!(body.credential_id, Some(None));
    let next_credential_id = match body.credential_id {
        None if claude_code_chosen => None,
        None => existing_credential_id,
        Some(None) => None,
        Some(Some(value)) => {
            let trimmed = value.trim();
            if trimmed.is_empty() {
                return Err(bad_request("credentialId cannot be empty"));
            }
            let credential_id = Uuid::from_str(trimmed)
                .map_err(|_| bad_request("credentialId must be a valid UUID"))?;
            let row = transaction
                .query_opt(
                    "select 1 from user_credentials
                     where id = $1 and user_id = $2 and revoked_at is null
                     limit 1",
                    &[&credential_id, &user_id],
                )
                .await
                .map_err(|error| {
                    internal_error(format!("failed to validate credential selection: {error}"))
                })?;
            if row.is_none() {
                return Err(not_found("credential not found"));
            }
            Some(credential_id)
        }
    };

    let next_provider = match next_credential_id.as_ref() {
        _ if claude_code_chosen => PROVIDER_CLAUDE_CODE.to_string(),
        Some(credential_id) => {
            resolve_agent_provider_for_credential(&transaction, &user_id, credential_id).await?
        }
        // Another AI with no credential, named in the body: Instafy AI.
        None if body.provider.is_some() => normalize_provider_id(body.provider.as_deref())
            .unwrap_or_else(|| provider_without_credential(&next_handle)),
        // Clearing a Claude Code agent's credential, which it never has,
        // chooses Instafy AI: it stops using Claude Code.
        None if credential_cleared && existing_provider == PROVIDER_CLAUDE_CODE => {
            provider_without_credential(&next_handle)
        }
        None => existing_provider,
    };
    // The login a Claude Code agent's turns run on (11.19): set or cleared as
    // the body says while the agent's AI is Claude Code, and cleared whenever
    // it no longer is, as choosing a connection or Instafy AI does. Otherwise
    // the update leaves the column as the row holds it then, never as this
    // request read it: a delete of the login since then has cleared it, and
    // writing the old id back would name a login that is gone.
    let claude_code_login_update: Option<Option<Uuid>> = match body.claude_code_login_id.as_ref() {
        Some(Some(raw)) => Some(Some(
            resolve_claude_code_login(&transaction, &user_id, &next_provider, raw).await?,
        )),
        Some(None) => Some(None),
        None if next_provider == PROVIDER_CLAUDE_CODE => None,
        None => Some(None),
    };
    let update_claude_code_login = claude_code_login_update.is_some();
    // The agent's first AI after the request, and its backups (11.20,
    // crate::sign_in_room): a list in the body replaces them, checked against
    // that first AI, and `[]` or null clears them, as choosing Instafy AI or
    // the default does. Absent keeps them as the row holds them then, less an
    // entry that has become the agent's own first AI.
    let owner_sign_ins = OwnerSignIns::load(&transaction, &user_id).await?;
    let first_ai = sign_in_room::FirstAi::of(
        next_credential_id,
        next_provider == PROVIDER_CLAUDE_CODE,
        claude_code_login_update.unwrap_or(existing_claude_code_login_id),
        &owner_sign_ins,
    );
    let backup_update: Option<Vec<SignIn>> = match body.backup_ais.as_ref() {
        Some(Some(requested)) => Some(sign_in_room::checked_backup_ais(
            requested,
            first_ai,
            &owner_sign_ins,
            state.config.claude_code_lane.allow(user_id),
        )?),
        Some(None) => Some(Vec::new()),
        None if !first_ai.is_own() => Some(Vec::new()),
        None => None,
    };
    let replace_backup_ais = backup_update.is_some();
    let next_backup_ais = sign_in_room::entries(&backup_update.unwrap_or_default());
    let first_ai_entry: Option<JsonValue> = first_ai.sign_in().map(SignIn::entry);
    let next_claude_code_login_id = claude_code_login_update.flatten();

    let next_model = match body.model {
        None => existing_model,
        Some(value) => normalize_optional_model(value)?,
    };

    let supported = supports_persistent(next_credential_id, &next_provider, next_model.as_deref());
    let next_reasoning_effort = match body.reasoning_effort {
        // A partial edit must not transfer the opt-in to a different account.
        None if existing_reasoning_effort.as_deref() == Some("persistent")
            && (!supported || existing_credential_id != next_credential_id) =>
        {
            None
        }
        None => existing_reasoning_effort,
        Some(value) => normalize_optional_reasoning_effort(value),
    };
    check_effort(next_reasoning_effort.as_deref(), supported)?;

    let project_id = body
        .project_id
        .as_deref()
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
        .map(|value| {
            Uuid::from_str(value).map_err(|_| bad_request("projectId must be a valid UUID"))
        })
        .transpose()?;

    if project_id.is_none() && body.runtime_id.is_some() {
        return Err(bad_request("projectId is required when updating runtimeId"));
    }

    if let Some(project_id) = project_id.as_ref() {
        let project = load_project_record(&transaction, project_id).await?;
        if body.runtime_id.is_some() {
            ensure_project_write_access(&transaction, &project, &context, None).await?;
        } else {
            ensure_project_access(&transaction, &project, &context, None).await?;
        }
    }

    if let (Some(project_id), Some(runtime_update)) =
        (project_id.as_ref(), body.runtime_id.as_ref())
    {
        match runtime_update.as_deref() {
            Some(raw) => {
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    return Err(bad_request("runtimeId cannot be empty"));
                }
                let runtime_id = Uuid::from_str(trimmed)
                    .map_err(|_| bad_request("runtimeId must be a valid UUID"))?;
                let row = transaction
                    .query_opt(
                        "select provider, capabilities
                         from runtimes
                         where id = $1 and project_id = $2
                         limit 1
                         for share",
                        &[&runtime_id, project_id],
                    )
                    .await
                    .map_err(|error| {
                        internal_error(format!("failed to validate runtime selection: {error}"))
                    })?;
                let Some(row) = row else {
                    return Err(not_found("runtime not found"));
                };
                let provider: String = row.get("provider");
                let capabilities: JsonValue = row.get("capabilities");
                let provider_is_self_hosted = crate::runtime::runtime_is_private_self_hosted(
                    &state,
                    &provider,
                    &capabilities,
                );
                if !agent_runtime_is_selectable(
                    &provider,
                    &capabilities,
                    user_id,
                    provider_is_self_hosted,
                ) {
                    return Err(forbidden(
                        "Self-hosted runtime is private to its authenticated owner",
                    ));
                }

                transaction
                    .execute(
                        "insert into user_agent_project_settings (user_id, project_id, agent_id, runtime_id)
                         values ($1, $2, $3, $4)
                         on conflict (user_id, project_id, agent_id)
                         do update set runtime_id = excluded.runtime_id, updated_at = now()",
                        &[&user_id, project_id, &agent_id, &runtime_id],
                    )
                    .await
                    .map_err(|error| {
                        internal_error(format!(
                            "failed to persist agent runtime preference: {error}"
                        ))
                    })?;
            }
            None => {
                transaction
                    .execute(
                        "delete from user_agent_project_settings
                         where user_id = $1 and project_id = $2 and agent_id = $3",
                        &[&user_id, project_id, &agent_id],
                    )
                    .await
                    .map_err(|error| {
                        internal_error(format!("failed to clear agent runtime preference: {error}"))
                    })?;
            }
        }
    }

    let agent_runtime_id: Option<Uuid> = if let Some(project_id) = project_id.as_ref() {
        transaction
            .query_opt(
                "select runtime_id
                 from user_agent_project_settings
                 where user_id = $1 and project_id = $2 and agent_id = $3
                 limit 1",
                &[&user_id, project_id, &agent_id],
            )
            .await
            .map(|row| row.and_then(|row| row.get::<_, Option<Uuid>>("runtime_id")))
            .map_err(|error| {
                internal_error(format!("failed to load agent runtime preference: {error}"))
            })?
    } else {
        None
    };

    let updated = transaction
        .query_opt(
            "update user_agents
             set handle = $3,
                 display_name = $4,
                 description = $5,
                 avatar_seed = $6,
                 credential_id = $7,
                 provider = $8,
                 model = $9,
                 reasoning_effort = $10,
                 bio = case when $12 then $11 else bio end,
                 claude_code_login_id = case when $14 then $13 else claude_code_login_id end,
                 backup_ais = case
                     when $15 then $16::jsonb
                     else coalesce(
                         (select jsonb_agg(kept.entry order by kept.position)
                            from jsonb_array_elements(
                                     case when jsonb_typeof(user_agents.backup_ais) = 'array'
                                          then user_agents.backup_ais else '[]'::jsonb end
                                 ) with ordinality as kept(entry, position)
                           where $17::jsonb is null or kept.entry <> $17::jsonb),
                         '[]'::jsonb
                     )
                 end,
                 updated_at = now()
             where id = $1 and user_id = $2 and deleted_at is null
             returning id, handle, display_name, description, bio, avatar_seed, provider, model, reasoning_effort, credential_id, claude_code_login_id, backup_ais, deleted_at, created_at, updated_at",
            &[
                &agent_id,
                &user_id,
                &next_handle,
                &next_display_name,
                &next_description,
                &next_avatar_seed,
                &next_credential_id,
                &next_provider,
                &next_model,
                &next_reasoning_effort,
                &next_bio,
                &update_bio,
                &next_claude_code_login_id,
                &update_claude_code_login,
                &replace_backup_ais,
                &next_backup_ais,
                &first_ai_entry,
            ],
        )
        .await
        .map_err(|error| internal_error(format!("failed to update agent: {error}")))?;

    let Some(row) = updated else {
        return Err(not_found("agent not found"));
    };
    let backup_ais = backup_entries(&live_agent_ais(&row, &owner_sign_ins));

    transaction
        .commit()
        .await
        .map_err(|error| internal_error(format!("failed to commit agent update: {error}")))?;

    let id: Uuid = row.get("id");
    let handle: String = row.get("handle");
    let display_name: Option<String> = row.get("display_name");
    let description: Option<String> = row.get("description");
    let bio: Option<String> = row.get("bio");
    let avatar_seed: String = row.get("avatar_seed");
    let provider: String = row.get("provider");
    let model: Option<String> = row.get("model");
    let reasoning_effort: Option<String> = row.get("reasoning_effort");
    let credential_id: Option<Uuid> = row.get("credential_id");
    let claude_code_login_id: Option<Uuid> = row.get("claude_code_login_id");
    let deleted_at: Option<DateTime<Utc>> = row.get("deleted_at");
    let created_at: DateTime<Utc> = row.get("created_at");
    let updated_at: DateTime<Utc> = row.get("updated_at");

    Ok(Json(AgentProfile {
        id: id.to_string(),
        handle,
        display_name,
        description,
        bio,
        avatar_seed,
        provider,
        model,
        reasoning_effort,
        credential_id: credential_id.map(|value| value.to_string()),
        claude_code_login_id: claude_code_login_id.map(|value| value.to_string()),
        backup_ais,
        primary_limit: None,
        supports_agent_review: true,
        route_hint: None,
        runtime_id: agent_runtime_id.map(|value| value.to_string()),
        deleted_at: deleted_at.map(|dt| dt.to_rfc3339()),
        created_at: created_at.to_rfc3339(),
        updated_at: updated_at.to_rfc3339(),
    }))
}

fn agent_runtime_is_selectable(
    provider: &str,
    capabilities: &JsonValue,
    owner_user_id: Uuid,
    provider_is_self_hosted: bool,
) -> bool {
    if !provider_is_self_hosted
        && !crate::runtime::runtime_has_private_self_hosted_identity(provider, capabilities)
    {
        return true;
    }

    crate::runtime::self_hosted_owner_user_id(capabilities) == Some(owner_user_id)
}

async fn delete_my_agent(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(agent_id_raw): AxumPath<String>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<ApiError>)> {
    let context = authenticate_request(&state.config, &headers).await?;
    let user_id = require_user_session(&context)?;

    let agent_id = Uuid::from_str(agent_id_raw.trim())
        .map_err(|_| bad_request("agentId must be a valid UUID"))?;

    let connection = state
        .pool
        .get()
        .await
        .map_err(|error| internal_error(format!("failed to get connection: {error}")))?;

    let existing = connection
        .query_opt(
            "select handle
             from user_agents
             where id = $1 and user_id = $2 and deleted_at is null
             limit 1",
            &[&agent_id, &user_id],
        )
        .await
        .map_err(|error| internal_error(format!("failed to load agent: {error}")))?;

    let Some(existing) = existing else {
        return Err(not_found("agent not found"));
    };

    let handle: String = existing.get("handle");
    if handle.trim().to_ascii_lowercase() == "octo" {
        return Err(bad_request("cannot delete @octo"));
    }

    let updated = connection
        .execute(
            "update user_agents
             set deleted_at = now(), updated_at = now()
             where id = $1 and user_id = $2 and deleted_at is null",
            &[&agent_id, &user_id],
        )
        .await
        .map_err(|error| internal_error(format!("failed to delete agent: {error}")))?;

    if updated == 0 {
        return Err(not_found("agent not found"));
    }

    Ok(Json(serde_json::json!({ "ok": true })))
}

#[cfg(test)]
mod tests {
    use super::UpdateAgentBody;
    use super::{
        agent_runtime_is_selectable, normalize_optional_bio, validate_avatar_seed, CreateAgentBody,
    };
    use serde_json::json;
    use uuid::Uuid;

    #[test]
    fn route_hint_skips_unavailable_logins_without_changing_the_agents_backups() {
        use crate::sign_in_room::{AgentAis, Ai, FirstAi, SignIn};
        let account = Uuid::new_v4();
        let login = Uuid::new_v4();
        let mut ais = AgentAis {
            first: FirstAi::ClaudeCode(None),
            ais: vec![Ai {
                sign_in: SignIn::Credential(account),
                first: false,
                limited_until: None,
            }],
        };
        let hint = super::route_hint(&ais, true, None).unwrap();
        assert!(matches!(hint.reason, super::RouteReason::Missing));
        assert_eq!(hint.text.backup, Some(json!({"credentialId": account})));
        assert!(!hint.text.blocked);
        ais.ais.clear();
        assert!(super::route_hint(&ais, true, None).unwrap().text.blocked);
        let reset = chrono::Utc::now() + chrono::Duration::minutes(30);
        ais.first = FirstAi::NotOwn;
        let hint = super::route_hint(&ais, true, Some(reset)).unwrap();
        assert!(hint.text.blocked);
        assert_eq!(hint.text.check_at, Some(reset.to_rfc3339()));

        ais.first = FirstAi::Connection(Uuid::nil());
        ais.ais = vec![
            Ai {
                sign_in: SignIn::Credential(Uuid::nil()),
                first: true,
                limited_until: Some(reset),
            },
            Ai {
                sign_in: SignIn::Login(login),
                first: false,
                limited_until: None,
            },
            Ai {
                sign_in: SignIn::Credential(account),
                first: false,
                limited_until: None,
            },
        ];
        let hint = super::route_hint(&ais, true, None).unwrap();
        assert_eq!(hint.text.backup, Some(json!({"claudeCodeLoginId": login})));
        assert_eq!(
            hint.attachments.backup,
            Some(json!({"credentialId": account}))
        );
        assert!(!hint.attachments.blocked);
        let hint = super::route_hint(&ais, false, None).unwrap();
        assert_eq!(hint.text.backup, Some(json!({"credentialId": account})));
    }

    #[test]
    fn saved_agents_wear_a_picture_or_one_of_the_eight_hatchlings() {
        for seed in [
            "hatchling:1",
            "hatchling:8",
            "https://cdn.example.com/pia.png",
            "/identity-images/agents/pia.png",
            "data:image/png;base64,AAAA",
        ] {
            assert!(validate_avatar_seed(seed, None, false).is_ok(), "{seed}");
        }
        // An older Studio removing a picture sends the agent's own id, which still saves.
        let id = Uuid::parse_str("3f6c1f0e-8a1b-4c55-9d1e-2b7a6c9e4f10").unwrap();
        assert!(validate_avatar_seed(&id.to_string(), Some(&id), false).is_ok());
        for seed in [
            "hatchling",
            "hatchling:",
            "hatchling:0",
            "hatchling:9",
            "hatchling:03",
            "hatchling: 3",
            "Hatchling:3",
            "HATCHLING:2",
            "hatchlings",
            // JavaScript's trim drops a byte-order mark, so a client could read this as face 3.
            "\u{feff}hatchling:3",
            "reviewer",
            "octo",
            "data:text/plain,hatchling:3",
            "3f6c1f0e-8a1b-4c55-9d1e-2b7a6c9e4f10",
        ] {
            assert!(validate_avatar_seed(seed, None, false).is_err(), "{seed}");
        }
        assert!(validate_avatar_seed(&Uuid::new_v4().to_string(), Some(&id), false).is_err());
        // Octo keeps its own tile, but may still take a picture, or its id, which Studio
        // sends when its picture is removed.
        for seed in ["hatchling:3", "\u{feff}hatchling:3", "reviewer"] {
            assert!(
                validate_avatar_seed(seed, Some(&id), true).is_err(),
                "{seed}"
            );
        }
        assert!(validate_avatar_seed("https://cdn.example.com/octo.png", Some(&id), true).is_ok());
        assert!(validate_avatar_seed(&id.to_string(), Some(&id), true).is_ok());
    }

    #[test]
    fn agent_bio_normalizes_blank_and_counts_unicode_code_points() {
        assert_eq!(normalize_optional_bio(None).unwrap(), None);
        assert_eq!(normalize_optional_bio(Some(" \n ".into())).unwrap(), None);
        assert_eq!(
            normalize_optional_bio(Some(" About this bot \n".into())).unwrap(),
            Some("About this bot".into())
        );
        assert_eq!(
            normalize_optional_bio(Some("🤖".repeat(500))).unwrap(),
            Some("🤖".repeat(500))
        );
        assert!(normalize_optional_bio(Some("🤖".repeat(501))).is_err());
        // Combining marks count individually, matching PostgreSQL char_length.
        assert!(normalize_optional_bio(Some("a\u{0301}".repeat(251))).is_err());
    }

    #[test]
    fn agent_bio_patch_distinguishes_omitted_clear_and_public_text() {
        let absent: UpdateAgentBody = serde_json::from_value(json!({})).unwrap();
        assert_eq!(absent.bio, None);
        let clear: UpdateAgentBody = serde_json::from_value(json!({"bio": null})).unwrap();
        assert_eq!(clear.bio, Some(None));
        let update: UpdateAgentBody = serde_json::from_value(json!({
            "bio": "I help with builds.", "description": "Use focused tests."
        }))
        .unwrap();
        assert_eq!(update.bio, Some(Some("I help with builds.".into())));
        assert_eq!(update.description, Some(Some("Use focused tests.".into())));
        let create: CreateAgentBody = serde_json::from_value(json!({"bio": null})).unwrap();
        assert_eq!(create.bio, None);
        assert!(serde_json::from_value::<UpdateAgentBody>(json!({"bio": 42})).is_err());
    }

    #[test]
    fn agent_runtime_preference_requires_attested_self_hosted_owner() {
        let owner = Uuid::new_v4();
        let teammate = Uuid::new_v4();
        let capabilities = json!({
            "_instafySelfHostedAccess": {
                "mode": "private",
                "ownerUserId": owner.to_string(),
            }
        });

        assert!(agent_runtime_is_selectable(
            "self-hosted",
            &capabilities,
            owner,
            true,
        ));
        assert!(!agent_runtime_is_selectable(
            "self-hosted",
            &capabilities,
            teammate,
            true,
        ));
    }

    #[test]
    fn custom_self_hosted_agent_runtime_fails_closed_without_attestation() {
        let owner = Uuid::new_v4();

        assert!(!agent_runtime_is_selectable(
            "developer-workstation",
            &json!({}),
            owner,
            true,
        ));
        assert!(agent_runtime_is_selectable(
            "instafy-cloud",
            &json!({}),
            owner,
            false,
        ));
    }

    #[test]
    fn update_body_distinguishes_null_from_absent() {
        // present-but-null must clear (Some(None)); absent must keep (None).
        let cleared: UpdateAgentBody =
            serde_json::from_str(r#"{"runtimeId": null, "model": null}"#).expect("parse");
        assert_eq!(cleared.runtime_id, Some(None));
        assert_eq!(cleared.model, Some(None));

        let absent: UpdateAgentBody = serde_json::from_str(r#"{}"#).expect("parse");
        assert_eq!(absent.runtime_id, None);
        assert_eq!(absent.model, None);

        let set: UpdateAgentBody = serde_json::from_str(r#"{"model": "gpt-5.5"}"#).expect("parse");
        assert_eq!(set.model, Some(Some("gpt-5.5".to_string())));
        assert_eq!(set.runtime_id, None);

        // An agent's Claude Code login: absent keeps, null clears, a value sets.
        assert_eq!(absent.claude_code_login_id, None);
        let cleared: UpdateAgentBody =
            serde_json::from_str(r#"{"claudeCodeLoginId": null}"#).expect("parse");
        assert_eq!(cleared.claude_code_login_id, Some(None));
        let login = Uuid::new_v4().to_string();
        let set: UpdateAgentBody =
            serde_json::from_value(json!({ "claudeCodeLoginId": login })).expect("parse");
        assert_eq!(set.claude_code_login_id, Some(Some(login)));

        // Its backups: absent keeps them, null or a list sets them.
        assert_eq!(absent.backup_ais, None);
        let cleared: UpdateAgentBody =
            serde_json::from_str(r#"{"backupAis": null}"#).expect("parse");
        assert_eq!(cleared.backup_ais, Some(None));
        let list = json!([{ "credentialId": Uuid::new_v4().to_string() }]);
        let set: UpdateAgentBody =
            serde_json::from_value(json!({ "backupAis": list })).expect("parse");
        assert_eq!(set.backup_ais, Some(Some(list.clone())));
        let created: CreateAgentBody =
            serde_json::from_value(json!({ "backupAis": list })).expect("parse");
        assert_eq!(created.backup_ais, Some(list));
        let created: CreateAgentBody = serde_json::from_value(json!({})).expect("parse");
        assert_eq!(created.backup_ais, None);
    }
}
