use std::str::FromStr;

use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use chrono::{DateTime, Utc};
use runtime_contracts::AccessTokenClaims;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value as JsonValue};
use tokio_postgres::Transaction;
use tracing::{info, warn};
use uuid::Uuid;

use crate::auth::{
    authenticate_request, bearer_token, claims_have_scopes, issue_agent_token_for_runtime,
    issue_proxy_envelope,
};
use crate::projects::{ensure_project_not_deleted, space_deleted};
use crate::tokens::{
    decode_scoped_token, mint_scoped_token_with_runtime_generation, ScopedTokenRequest,
};
use crate::{coerce_idle_ttl, forbidden, internal_error, load_project_record, unauthorized};
use crate::{ApiError, AppState};

use super::db::{
    ensure_project_exists, ensure_runtime_record, fetch_runtime_lease_for_update, map_runtime_row,
    mark_runtime_lease_active, mark_runtime_lease_released, record_runtime_event,
    runtime_lease_is_only_asked_for, RuntimeLeaseDetails, RuntimeRecord,
};
use super::lease::parse_lease_scope;
use super::provider::authorize_provider_for_project;
use super::returning_computer;
use super::token::{
    default_runtime_token_scopes, effective_runtime_generation, ensure_runtime_generation_matches,
    set_runtime_generation_capability, CLAUDE_CODE_TURNS_SCOPE, PERSONAL_BROWSER_RUNTIME_SCOPE,
    RUNTIME_TOKEN_GENERATION_CAPABILITY, RUNTIME_TOKEN_REQUIRED_SCOPES,
};
use super::utils::normalize_display_name_owned;
#[cfg(test)]
use crate::runtime::RUNTIME_TOKEN_DEFAULT_SCOPES;

pub(super) const RENEWED_RUNTIME_TOKEN_MIN_TTL_SECONDS: i64 = 3600;

/// The capability that says whether a runtime's own Claude Code can run
/// local-engine turns (docs/Local-Engine-Turns.md 2.10, 3.2). Only
/// registration writes it ([`attest_runtime_capabilities`]); dispatch's G6
/// and the lease read it as the controller's.
pub(super) const CLAUDE_CODE_CAPABILITY: &str = "claudeCode";
const CLAUDE_CODE_CAPABILITY_SNAKE: &str = "claude_code";
/// The one version registration keeps (docs/Local-Engine-Turns.md 11.19): the
/// program once, and each Claude Code login of the grant apart. A version 1
/// capability, from a runtime older than the logins, is dropped, so that
/// runtime takes no lane turn.
const CLAUDE_CODE_CAPABILITY_VERSION: u64 = runtime_contracts::claude_code_lane::CAPABILITY_VERSION;
/// The key of the capability's Claude Code logins, keyed by the login's id.
const CLAUDE_CODE_LOGINS: &str = "logins";
/// The most logins a capability lists, as a grant carries at most.
const CLAUDE_CODE_MAX_LOGINS: usize = runtime_contracts::claude_code_lane::MAX_LOGINS;
/// The most Claude Code turns a runtime attests it runs at once (11.23).
const CLAUDE_CODE_MAX_TURNS_AT_ONCE: u64 = runtime_contracts::claude_code_lane::MAX_TURNS_AT_ONCE;
/// Why the `claude` program cannot take a turn, as runtime-agent's probe
/// reports it (docs/Local-Engine-Turns.md 3.2, 11.19): runtime-contracts'
/// list, which the runtime and Studio are tested against too.
const CLAUDE_CODE_PROGRAM_NOT_READY_REASONS: [&str;
    runtime_contracts::claude_code_lane::PROGRAM_NOT_READY_REASONS.len()] =
    runtime_contracts::claude_code_lane::PROGRAM_NOT_READY_REASONS;
/// Why one Claude Code login cannot take a turn: the program's reasons, and
/// `plan_limit` while the login's hold lasts (11.11, 11.19).
const CLAUDE_CODE_NOT_READY_REASONS: [&str;
    runtime_contracts::claude_code_lane::NOT_READY_REASONS.len()] =
    runtime_contracts::claude_code_lane::NOT_READY_REASONS;
/// The one reason that carries a reset time: a Claude plan's limit (11.11).
const CLAUDE_CODE_PLAN_LIMIT: &str = "plan_limit";
/// How far ahead a held login's `resetsAt` may be: a Claude plan's longest
/// limit is weekly, and the runtime holds at most 7 days
/// (docs/Local-Engine-Turns.md 11.11).
const CLAUDE_CODE_RESETS_AT_MAX_DAYS: i64 = 8;

/// A runtime's `claudeCode` capability, read from what the runtime reported
/// (docs/Local-Engine-Turns.md 2.10, 11.19): version 2 with a boolean
/// `ready`, and of the rest only the known fields, each kept only when
/// well-formed. A path, or any other key, is never kept.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct ClaudeCodeCapability {
    /// Whether the `claude` program can take a turn.
    pub(super) ready: bool,
    /// Why the program is not ready, from
    /// [`CLAUDE_CODE_PROGRAM_NOT_READY_REASONS`]; never set while ready.
    pub(super) reason: Option<&'static str>,
    /// The probed Claude Code version, as a semver such as `2.1.314`
    /// ([`is_claude_code_cli_version`]).
    pub(super) cli: Option<String>,
    /// Whether `cli` is at most the newest version Instafy verified
    /// (`CLAUDE_CODE_LANE_VERIFIED_THROUGH`).
    pub(super) verified: Option<bool>,
    /// Whether the runtime streams partial messages.
    pub(super) partial_messages: Option<bool>,
    /// How many Claude Code turns the runtime runs at once, each in a folder
    /// of its own (11.23): 1 to [`CLAUDE_CODE_MAX_TURNS_AT_ONCE`]; none when
    /// it reported no such whole number, which the lease reads as 1.
    pub(super) turns_at_once: Option<u64>,
    /// The Claude Code logins the runtime's grant holds, at most
    /// [`CLAUDE_CODE_MAX_LOGINS`], by id, as the runtime listed them.
    pub(super) logins: Vec<(Uuid, ClaudeCodeLoginCapability)>,
}

/// One Claude Code login of a runtime's `claudeCode` capability (11.19).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct ClaudeCodeLoginCapability {
    /// Whether a turn can run on this login now: never while the program
    /// cannot.
    pub(super) ready: bool,
    /// Why it is not ready, from [`CLAUDE_CODE_NOT_READY_REASONS`]: the
    /// program's reason while the program is not ready, else the login's own.
    /// Never set while ready.
    pub(super) reason: Option<&'static str>,
    /// When the login's Claude plan limit resets (11.11), as an RFC 3339 UTC
    /// time; set only with `plan_limit`.
    pub(super) resets_at: Option<String>,
    /// Whether the probe found a Claude plan sign-in in the login's folder.
    pub(super) plan_sign_in: Option<bool>,
    /// How `claude auth status` exited for the login: true for 0, false for
    /// 1; none when the probe could not tell.
    pub(super) signed_in: Option<bool>,
}

impl ClaudeCodeCapability {
    /// The capability `reported` describes, or none: a value that is not
    /// version 2 with a boolean `ready` is no capability at all.
    pub(super) fn from_reported(reported: &JsonValue) -> Option<Self> {
        if reported.get("version").and_then(JsonValue::as_u64)
            != Some(CLAUDE_CODE_CAPABILITY_VERSION)
        {
            return None;
        }
        let ready = reported.get("ready")?.as_bool()?;
        let reason = known_reason(reported, ready, &CLAUDE_CODE_PROGRAM_NOT_READY_REASONS);
        let cli = reported
            .get("cli")
            .and_then(JsonValue::as_str)
            .filter(|cli| is_claude_code_cli_version(cli))
            .map(str::to_string);
        let flag = |key: &str| reported.get(key).and_then(JsonValue::as_bool);
        let logins = reported
            .get(CLAUDE_CODE_LOGINS)
            .and_then(JsonValue::as_object)
            .into_iter()
            .flatten()
            .filter_map(|(id, login)| {
                let id = canonical_login_id(id)?;
                Some((
                    id,
                    ClaudeCodeLoginCapability::from_reported(login, ready, reason)?,
                ))
            })
            .take(CLAUDE_CODE_MAX_LOGINS)
            .collect();
        Some(Self {
            ready,
            reason,
            cli,
            verified: flag("verified"),
            partial_messages: flag("partialMessages"),
            turns_at_once: reported
                .get("turnsAtOnce")
                .and_then(JsonValue::as_u64)
                .filter(|turns| (1..=CLAUDE_CODE_MAX_TURNS_AT_ONCE).contains(turns)),
            logins,
        })
    }

    /// The value registration stores, and the status route shows its owner:
    /// version 2, the fields this has, and its logins, `{}` when it has none.
    pub(super) fn to_json(&self) -> JsonValue {
        let mut capability = serde_json::Map::new();
        capability.insert("version".to_string(), json!(CLAUDE_CODE_CAPABILITY_VERSION));
        capability.insert("ready".to_string(), JsonValue::Bool(self.ready));
        if let Some(reason) = self.reason {
            capability.insert("reason".to_string(), json!(reason));
        }
        if let Some(cli) = &self.cli {
            capability.insert("cli".to_string(), json!(cli));
        }
        for (key, value) in [
            ("verified", self.verified),
            ("partialMessages", self.partial_messages),
        ] {
            if let Some(value) = value {
                capability.insert(key.to_string(), JsonValue::Bool(value));
            }
        }
        if let Some(turns) = self.turns_at_once {
            capability.insert("turnsAtOnce".to_string(), json!(turns));
        }
        capability.insert(
            CLAUDE_CODE_LOGINS.to_string(),
            JsonValue::Object(
                self.logins
                    .iter()
                    .map(|(id, login)| (id.to_string(), login.to_json()))
                    .collect(),
            ),
        );
        JsonValue::Object(capability)
    }
}

impl ClaudeCodeLoginCapability {
    /// The login `reported` describes, on a program that is `program_ready`
    /// or not for `program_reason`, or none without a boolean `ready`. While
    /// the program is not ready, neither is the login, for the program's
    /// reason.
    fn from_reported(
        reported: &JsonValue,
        program_ready: bool,
        program_reason: Option<&'static str>,
    ) -> Option<Self> {
        let reported_ready = reported.get("ready")?.as_bool()?;
        let ready = reported_ready && program_ready;
        let reason = if program_ready {
            known_reason(reported, ready, &CLAUDE_CODE_NOT_READY_REASONS)
        } else {
            program_reason
        };
        let resets_at = reported
            .get("resetsAt")
            .and_then(JsonValue::as_str)
            .filter(|_| reason == Some(CLAUDE_CODE_PLAN_LIMIT))
            .and_then(claude_code_resets_at);
        let flag = |key: &str| reported.get(key).and_then(JsonValue::as_bool);
        Some(Self {
            ready,
            reason,
            resets_at,
            plan_sign_in: flag("planSignIn"),
            signed_in: flag("signedIn"),
        })
    }

    fn to_json(&self) -> JsonValue {
        let mut login = serde_json::Map::new();
        login.insert("ready".to_string(), JsonValue::Bool(self.ready));
        if let Some(reason) = self.reason {
            login.insert("reason".to_string(), json!(reason));
        }
        if let Some(resets_at) = &self.resets_at {
            login.insert("resetsAt".to_string(), json!(resets_at));
        }
        for (key, value) in [
            ("planSignIn", self.plan_sign_in),
            ("signedIn", self.signed_in),
        ] {
            if let Some(value) = value {
                login.insert(key.to_string(), JsonValue::Bool(value));
            }
        }
        JsonValue::Object(login)
    }
}

/// `reported`'s `reason` when it is not `ready` and the reason is one of
/// `known`; none otherwise.
fn known_reason(reported: &JsonValue, ready: bool, known: &[&'static str]) -> Option<&'static str> {
    let reason = reported
        .get("reason")
        .and_then(JsonValue::as_str)
        .filter(|_| !ready)?;
    known.iter().copied().find(|known| *known == reason)
}

/// A login's key as registration keeps it: a UUID written the canonical way,
/// lowercase and hyphenated, as the controller writes login ids. Anything
/// else is no login.
fn canonical_login_id(key: &str) -> Option<Uuid> {
    Uuid::parse_str(key)
        .ok()
        .filter(|id| id.as_hyphenated().to_string() == key)
}

/// A held login's `resetsAt` as registration keeps it: an RFC 3339 time no
/// more than [`CLAUDE_CODE_RESETS_AT_MAX_DAYS`] ahead, written again in UTC
/// to the second. Anything else is left off.
fn claude_code_resets_at(text: &str) -> Option<String> {
    let at = chrono::DateTime::parse_from_rfc3339(text.trim())
        .ok()?
        .with_timezone(&chrono::Utc);
    if at > chrono::Utc::now() + chrono::Duration::days(CLAUDE_CODE_RESETS_AT_MAX_DAYS) {
        return None;
    }
    Some(at.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
}

/// A Claude Code version as a semver, read as Studio reads it:
/// `MAJOR.MINOR.PATCH` of one to six digits each, and at most one
/// pre-release or build suffix of one to 64 characters from `[0-9A-Za-z.-]`.
fn is_claude_code_cli_version(text: &str) -> bool {
    let (core, suffix) = match text.find(|ch| ch == '-' || ch == '+') {
        Some(index) => (&text[..index], Some(&text[index + 1..])),
        None => (text, None),
    };
    let number =
        |part: &str| (1..=6).contains(&part.len()) && part.bytes().all(|b| b.is_ascii_digit());
    let mut parts = core.split('.');
    let core_ok = (0..3).all(|_| parts.next().is_some_and(number)) && parts.next().is_none();
    core_ok
        && suffix.map_or(true, |suffix| {
            (1..=64).contains(&suffix.len())
                && suffix
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
        })
}

#[derive(Debug)]
struct RuntimeRegistrationIdentity {
    lease_details: Option<RuntimeLeaseDetails>,
    runtime_id: Option<Uuid>,
    /// The runtime's locked row, if it has one.
    locked_row: Option<returning_computer::LockedRow>,
}

fn registration_conflict(message: impl Into<String>) -> (StatusCode, Json<ApiError>) {
    (StatusCode::CONFLICT, Json(ApiError::new(message)))
}

fn resolve_registration_runtime_id(
    lease_runtime_id: Option<Uuid>,
    token_runtime_id: Option<Uuid>,
) -> Result<Option<Uuid>, (StatusCode, Json<ApiError>)> {
    if let (Some(lease_runtime_id), Some(token_runtime_id)) = (lease_runtime_id, token_runtime_id) {
        if lease_runtime_id != token_runtime_id {
            return Err(unauthorized(
                "runtime token does not match the requested runtime lease",
            ));
        }
    }
    Ok(lease_runtime_id.or(token_runtime_id))
}

fn ensure_runtime_token_lease_matches_request(
    has_scoped_token: bool,
    token_lease_id: Option<Uuid>,
    requested_lease_id: Option<Uuid>,
) -> Result<(), (StatusCode, Json<ApiError>)> {
    if has_scoped_token && token_lease_id != requested_lease_id {
        return Err(unauthorized(
            "runtime token lease scope does not match requested runtime lease",
        ));
    }
    Ok(())
}

/// Resolve and lock the rows that establish a runtime registration's identity.
///
/// Runtime lifecycle paths consistently lock `runtimes` before
/// `runtime_leases`. Registration must use the same order or a concurrent stop
/// can deadlock with it (stop owns runtime and waits for lease while register
/// owns lease and waits for runtime). The first lease read is deliberately
/// unlocked and is only an identity hint; after locking the runtime we lock the
/// exact lease and revalidate every identity field before proceeding.
async fn lock_runtime_registration_identity(
    state: &AppState,
    transaction: &Transaction<'_>,
    project_id: &Uuid,
    lease_id: Option<Uuid>,
    runtime_id_from_token: Option<Uuid>,
    presented_self_hosted_owner: Option<Uuid>,
) -> Result<RuntimeRegistrationIdentity, (StatusCode, Json<ApiError>)> {
    let lease_hint = if let Some(lease_id) = lease_id {
        // A tenant lease registers nothing: it attaches a project to a
        // runtime that the runtime's own project registers under its shared
        // lease. It is answered as a lease that does not exist, before any
        // lock is taken. The runtime lock below covers only a runtime of the
        // request's project, and a tenant lease usually names another
        // project's runtime: locking the tenant lease without that runtime
        // could deadlock with a stop of it, which locks the runtime and then
        // its tenant leases.
        let row = transaction
            .query_opt(
                "select project_id, runtime_id
                 from runtime_leases
                 where id = $1
                   and scope <> 'tenant'",
                &[&lease_id],
            )
            .await
            .map_err(|error| {
                internal_error(format!("failed to resolve runtime lease identity: {error}"))
            })?;
        let Some(row) = row else {
            return Err(crate::not_found("runtime lease not found"));
        };
        let lease_project_id: Uuid = row.get("project_id");
        if lease_project_id != *project_id {
            return Err(forbidden("runtime lease does not belong to project"));
        }
        Some(row.get::<_, Option<Uuid>>("runtime_id"))
    } else {
        None
    };

    let hinted_runtime_id =
        resolve_registration_runtime_id(lease_hint.flatten(), runtime_id_from_token)?;
    if lease_id.is_some() && hinted_runtime_id.is_none() {
        return Err(crate::bad_request(
            "runtime lease is not associated with a runtime",
        ));
    }

    // Runtime IDs are visible to project collaborators, so possession of an
    // arbitrary project-scoped token must not be enough to replace or clear a
    // Personal Browser owner's controller attestation. This is also the first
    // row lock in registration, matching stop/sweep lifecycle order.
    let mut locked_row = None;
    if let Some(runtime_id) = hinted_runtime_id {
        let existing = transaction
            .query_opt(
                "select provider, capabilities, status, last_seen_at, now() as now
                 from runtimes
                 where project_id = $1 and id = $2
                 for update",
                &[project_id, &runtime_id],
            )
            .await
            .map_err(|error| {
                internal_error(format!(
                    "failed to lock existing runtime ownership: {error}"
                ))
            })?;
        if let Some(existing) = existing {
            let provider: String = existing.get("provider");
            let capabilities: JsonValue = existing.get("capabilities");
            if super::access::runtime_is_private_self_hosted(state, &provider, &capabilities)
                && !existing_self_hosted_owner_is_authorized(
                    &capabilities,
                    presented_self_hosted_owner,
                )
            {
                return Err(forbidden("Self-hosted runtime belongs to a different user"));
            }
            if !super::access::runtime_is_private_self_hosted(state, &provider, &capabilities)
                && presented_self_hosted_owner.is_some()
            {
                return Err(forbidden(
                    "Self-hosted runtime token cannot register a provider-managed runtime",
                ));
            }
            locked_row = Some(returning_computer::LockedRow {
                capabilities,
                status: existing.get("status"),
                last_seen_at: existing.get("last_seen_at"),
                now: existing.get("now"),
            });
        }
    }

    let lease_details = if let Some(lease_id) = lease_id {
        let lease = fetch_runtime_lease_for_update(transaction, &lease_id).await?;
        if lease.project_id != *project_id {
            return Err(forbidden("runtime lease does not belong to project"));
        }
        let locked_runtime_id =
            resolve_registration_runtime_id(lease.runtime_id, runtime_id_from_token)?;
        if locked_runtime_id != hinted_runtime_id {
            return Err(registration_conflict(
                "runtime lease identity changed during registration; retry",
            ));
        }
        Some(lease)
    } else {
        None
    };

    Ok(RuntimeRegistrationIdentity {
        lease_details,
        runtime_id: hinted_runtime_id,
        locked_row,
    })
}

fn ensure_runtime_lease_is_registerable(
    lease: &RuntimeLeaseDetails,
) -> Result<(), (StatusCode, Json<ApiError>)> {
    if lease.released_at.is_some() {
        return Err(crate::bad_request(
            "runtime lease has already been released",
        ));
    }
    match lease.status.as_str() {
        "pending" | "launching" | "active" => Ok(()),
        "released" => Err(crate::bad_request(
            "runtime lease has already been released",
        )),
        "failed" => Err(crate::bad_request(
            "runtime lease failed to launch and cannot be registered",
        )),
        other => Err(crate::bad_request(format!(
            "runtime lease in state {other} cannot be registered"
        ))),
    }
}

#[derive(Debug, Deserialize)]
pub(crate) struct RuntimeRegisterPayload {
    #[serde(rename = "projectId", alias = "project_id")]
    pub(crate) project_id: String,
    #[serde(default, rename = "runtimeId", alias = "runtime_id")]
    pub(crate) runtime_id: Option<String>,
    #[serde(default)]
    #[serde(
        rename = "provider",
        alias = "runtimeType",
        alias = "type",
        alias = "runtime_type"
    )]
    pub(crate) provider: Option<String>,
    pub(crate) version: Option<String>,
    pub(crate) capabilities: Option<JsonValue>,
    pub(crate) metadata: Option<JsonValue>,
    pub(crate) endpoint_url: Option<String>,
    pub(crate) task_ref: Option<String>,
    #[serde(rename = "idleTtlSeconds", alias = "idle_ttl_seconds")]
    pub(crate) idle_ttl_seconds: Option<u32>,
    #[serde(rename = "displayName", alias = "display_name")]
    pub(crate) display_name: Option<String>,
    #[serde(rename = "leaseId", alias = "lease_id")]
    pub(crate) lease_id: Option<String>,
    #[serde(default, rename = "workspaceManifest", alias = "workspace_manifest")]
    pub(crate) workspace_manifest: Option<JsonValue>,
    #[serde(default, rename = "leaseScope", alias = "lease_scope")]
    pub(crate) lease_scope: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub(crate) struct RuntimeRegisterResponse {
    pub(crate) runtime_id: Uuid,
    pub(crate) agent_token: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) agent_token_issued_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) agent_token_expires_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) agent_token_scopes: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) agent_token_ttl: Option<i64>,
    pub(crate) lease_url: String,
    pub(crate) heartbeat_url: String,
    pub(crate) stop_url: Option<String>,
    #[serde(rename = "leaseId", skip_serializing_if = "Option::is_none")]
    pub(crate) lease_id: Option<Uuid>,
    pub(crate) proxy: Option<runtime_contracts::ProxyEnvelopePayload>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) runtime_token: Option<String>,
}

fn attested_personal_browser_owner(
    claims: Option<&AccessTokenClaims>,
) -> Result<Option<Uuid>, (StatusCode, Json<ApiError>)> {
    let Some(claims) = claims else {
        return Ok(None);
    };
    if !claims
        .scopes
        .iter()
        .any(|scope| scope == PERSONAL_BROWSER_RUNTIME_SCOPE)
    {
        return Ok(None);
    }
    Uuid::parse_str(claims.sub.trim()).map(Some).map_err(|_| {
        unauthorized("Personal Browser runtime token is missing its authenticated user owner")
    })
}

/// What registration grants a managed runtime's lease for Shared Browser
/// work, before the capabilities are stored.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct RegistrationSharedBrowserConsent {
    /// The controller's Shared Browser agent consent.
    consent: bool,
    /// The lease generation stored as the runtime's `browserHost`, when the
    /// runtime hosts Instafy's browser on demand.
    browser_host: Option<Uuid>,
}

/// Consent follows the controller's own launch attestation for the active
/// lease, never the runtime's word alone:
///
/// - a webdev launch keeps its consent, as before;
/// - a space's own machine gets consent and `browserHost` only when it
///   reports `browserHost` `{version: 1, modes: ["lazy"]}` and the
///   controller launched exactly this lease generation as a browser host.
///
/// The attestation already encodes the hosted browser policy: a reuse with
/// the policy off drops it, so there is no separate policy check here.
fn registration_shared_browser_consent(
    provider: &str,
    active_lease_id: Option<Uuid>,
    lease_id: Uuid,
    lease_metadata: Option<&JsonValue>,
    reported_capabilities: Option<&JsonValue>,
) -> RegistrationSharedBrowserConsent {
    if active_lease_id != Some(lease_id) {
        return RegistrationSharedBrowserConsent::default();
    }
    let webdev =
        super::managed::managed_webdev_launch_is_attested(provider, lease_metadata, lease_id);
    let browser_host = (!webdev
        && super::managed::runtime_reports_lazy_browser_host(reported_capabilities)
        && super::managed::managed_browser_host_is_attested(provider, lease_metadata, lease_id))
    .then_some(lease_id);
    RegistrationSharedBrowserConsent {
        consent: webdev || browser_host.is_some(),
        browser_host,
    }
}

/// The person this registration attests the runtime's `claudeCode`
/// capability for (docs/Local-Engine-Turns.md 2.10), when all of these hold:
/// - the runtime token holds [`CLAUDE_CODE_TURNS_SCOPE`], which only a
///   person's own session gets, while the switch covers them;
/// - the runtime is private self-hosted;
/// - its attested owner is a person, the token's own subject, and never the
///   controller's service runtime user;
/// - it is not a Personal Browser runtime, which leases only browser jobs and
///   which dispatch's G6 refuses.
///
/// Registration renewal carries the scope forward to that person only.
fn attested_claude_code_owner(
    claims: Option<&AccessTokenClaims>,
    private_self_hosted: bool,
    self_hosted_owner: Option<Uuid>,
    personal_browser_owner: Option<Uuid>,
    service_runtime_user_id: Option<Uuid>,
) -> Option<Uuid> {
    let claims = claims?;
    if !private_self_hosted
        || personal_browser_owner.is_some()
        || !claims
            .scopes
            .iter()
            .any(|scope| scope == CLAUDE_CODE_TURNS_SCOPE)
        || runtime_token_subject_is_controller_service(&claims.sub, service_runtime_user_id)
    {
        return None;
    }
    let owner = self_hosted_owner.filter(|owner| service_runtime_user_id != Some(*owner))?;
    (Uuid::parse_str(claims.sub.trim()).ok() == Some(owner)).then_some(owner)
}

fn attest_runtime_capabilities(
    supplied: Option<JsonValue>,
    personal_browser_owner: Option<Uuid>,
    self_hosted_owner: Option<Uuid>,
    shared_browser_agent_consent: bool,
    browser_host: Option<Uuid>,
    claude_code_lane: bool,
) -> JsonValue {
    let mut capabilities = match supplied {
        Some(JsonValue::Object(map)) => map,
        _ => serde_json::Map::new(),
    };
    // These keys are controller-owned. A runtime payload cannot self-assert a
    // Personal Browser or choose its owner without the signed token scope.
    capabilities.remove("personalBrowser");
    capabilities.remove("personal_browser");
    // So is `claudeCode`: dispatch and the lease read it as leave to run
    // local-engine turns. It is written back, rebuilt from its known fields,
    // only for a runtime `attested_claude_code_owner` admits.
    let reported_claude_code = capabilities.remove(CLAUDE_CODE_CAPABILITY);
    capabilities.remove(CLAUDE_CODE_CAPABILITY_SNAKE);
    capabilities.remove(RUNTIME_TOKEN_GENERATION_CAPABILITY);
    capabilities.remove(returning_computer::RUNTIME_TOKEN_IDS_CAPABILITY);
    capabilities.remove(returning_computer::BACK_SINCE_CAPABILITY);
    capabilities.remove(super::managed::SHARED_BROWSER_AGENT_CONSENT_CAPABILITY);
    // The runtime reports `browserHost` as `{version, modes}`; the stored
    // value is the controller's, bound to the attested lease generation.
    capabilities.remove(super::managed::BROWSER_HOST_CAPABILITY);
    capabilities.remove(super::managed::BROWSER_HOST_CAPABILITY_SNAKE);
    super::access::remove_self_hosted_access_attestation(&mut capabilities);
    if let Some(owner_user_id) = self_hosted_owner {
        super::access::set_self_hosted_access_attestation(&mut capabilities, owner_user_id);
    }
    if let Some(owner_user_id) = personal_browser_owner {
        capabilities.insert(
            "personalBrowser".to_string(),
            json!({
                "enabled": true,
                "ownerUserId": owner_user_id.to_string(),
            }),
        );
    }
    if shared_browser_agent_consent {
        capabilities.insert(
            super::managed::SHARED_BROWSER_AGENT_CONSENT_CAPABILITY.to_string(),
            json!({
                "version": super::managed::SHARED_BROWSER_AGENT_CONSENT_VERSION,
            }),
        );
    }
    if let Some(lease_id) = browser_host {
        capabilities.insert(
            super::managed::BROWSER_HOST_CAPABILITY.to_string(),
            super::managed::browser_host_capability(lease_id),
        );
    }
    if let Some(capability) = reported_claude_code
        .filter(|_| claude_code_lane)
        .as_ref()
        .and_then(ClaudeCodeCapability::from_reported)
    {
        capabilities.insert(CLAUDE_CODE_CAPABILITY.to_string(), capability.to_json());
    }
    JsonValue::Object(capabilities)
}

fn existing_self_hosted_owner_is_authorized(
    capabilities: &JsonValue,
    presented_owner: Option<Uuid>,
) -> bool {
    super::access::self_hosted_owner_user_id(capabilities)
        .is_some_and(|existing_owner| presented_owner == Some(existing_owner))
}

fn renewed_runtime_token_subject(
    self_hosted_owner: Option<Uuid>,
    service_runtime_user_id: Option<Uuid>,
) -> String {
    self_hosted_owner
        .or(service_runtime_user_id)
        .map(|id| id.to_string())
        .unwrap_or_else(|| "runtime.service".to_string())
}

/// The scopes registration renews a runtime token with: the defaults, plus
/// the Personal Browser and local-engine scopes it attested, but never a
/// scope the presented token did not hold. Renewal keeps a runtime running;
/// it must not widen what a person minted (`instafy runtime token --scope`).
/// A service or dev-mode registration, which presents no runtime token, gets
/// the defaults.
fn renewed_runtime_token_scopes(
    presented: Option<&AccessTokenClaims>,
    personal_browser: bool,
    claude_code: bool,
) -> Vec<String> {
    default_runtime_token_scopes()
        .into_iter()
        .chain(personal_browser.then(|| PERSONAL_BROWSER_RUNTIME_SCOPE.to_string()))
        .chain(claude_code.then(|| CLAUDE_CODE_TURNS_SCOPE.to_string()))
        .filter(|scope| {
            presented.is_none_or(|claims| claims.scopes.iter().any(|held| held == scope))
        })
        .collect()
}

fn attested_self_hosted_owner(
    provider_is_self_hosted: bool,
    claims: Option<&AccessTokenClaims>,
    fallback_context: Option<&crate::auth::RequestContext>,
    service_runtime_user_id: Option<Uuid>,
) -> Result<Option<Uuid>, (StatusCode, Json<ApiError>)> {
    if !provider_is_self_hosted {
        return Ok(None);
    }

    if let Some(claims) = claims {
        if runtime_token_subject_is_controller_service(&claims.sub, service_runtime_user_id) {
            return service_runtime_user_id.map(Some).ok_or_else(|| {
                unauthorized("self-hosted service runtime is missing its controller identity")
            });
        }
        return Uuid::parse_str(claims.sub.trim()).map(Some).map_err(|_| {
            unauthorized("self-hosted runtime token is missing its authenticated user owner")
        });
    }

    let Some(context) = fallback_context else {
        return Err(unauthorized(
            "self-hosted runtime registration requires an authenticated owner",
        ));
    };
    if context.is_service_role {
        return service_runtime_user_id.map(Some).ok_or_else(|| {
            unauthorized("self-hosted service runtime is missing its controller identity")
        });
    }
    context.user_id.map(Some).ok_or_else(|| {
        unauthorized("self-hosted runtime registration requires an authenticated user owner")
    })
}

pub(crate) fn runtime_token_subject_is_controller_service(
    subject: &str,
    service_runtime_user_id: Option<Uuid>,
) -> bool {
    let subject = subject.trim();
    subject == "runtime.service"
        || service_runtime_user_id.is_some_and(|service_id| subject == service_id.to_string())
}

fn ensure_provider_managed_registration_is_controller_attested(
    provider_is_self_hosted: bool,
    scoped_claims: Option<&AccessTokenClaims>,
    service_runtime_user_id: Option<Uuid>,
) -> Result<(), (StatusCode, Json<ApiError>)> {
    if provider_is_self_hosted {
        return Ok(());
    }
    let Some(claims) = scoped_claims else {
        // The only non-scoped fallback admitted by `runtime_register` is an
        // authenticated service role (or the explicit local dev fallback).
        return Ok(());
    };
    if runtime_token_subject_is_controller_service(&claims.sub, service_runtime_user_id) {
        return Ok(());
    }
    Err(unauthorized(
        "provider-managed runtime registration requires a controller-issued service token",
    ))
}

fn runtime_token_has_required_scopes(claims: &AccessTokenClaims) -> bool {
    claims_have_scopes(claims, RUNTIME_TOKEN_REQUIRED_SCOPES)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ScopedRuntimeRegistrationBinding {
    runtime_id: Option<Uuid>,
    lease_id: Option<Uuid>,
}

fn parse_scoped_binding_uuid(
    value: Option<&str>,
    label: &str,
) -> Result<Option<Uuid>, (StatusCode, Json<ApiError>)> {
    let Some(value) = value else {
        return Ok(None);
    };
    let value = value.trim();
    if value.is_empty() {
        return Err(unauthorized(format!(
            "runtime token has an invalid {label} binding"
        )));
    }
    Uuid::parse_str(value)
        .map(Some)
        .map_err(|_| unauthorized(format!("runtime token has an invalid {label} binding")))
}

fn validate_scoped_runtime_registration_binding(
    claims: &AccessTokenClaims,
    project_id: Uuid,
    requested_runtime_id: Option<Uuid>,
    requested_lease_id: Option<Uuid>,
) -> Result<ScopedRuntimeRegistrationBinding, (StatusCode, Json<ApiError>)> {
    let claimed_project_id = Uuid::parse_str(claims.project_id.trim())
        .map_err(|_| unauthorized("runtime token has an invalid project binding"))?;
    if claimed_project_id != project_id {
        return Err(unauthorized("runtime token project mismatch"));
    }
    if claims.origin_id.is_some() {
        return Err(unauthorized(
            "origin-scoped token cannot register a runtime",
        ));
    }

    let runtime_id = parse_scoped_binding_uuid(claims.runtime_id.as_deref(), "runtime")?;
    let lease_id = parse_scoped_binding_uuid(claims.lease_id.as_deref(), "lease")?;
    let audience = Uuid::parse_str(claims.aud.trim())
        .map_err(|_| unauthorized("runtime token has an invalid audience binding"))?;

    // Current runtime tokens are addressed to their runtime. Controllers
    // before the runtime-audience rollout addressed renewed, runtime-bound
    // tokens to the project instead. That legacy audience remains safe only
    // while the signed runtime_id below stays authoritative.
    let audience_matches = match runtime_id {
        Some(runtime_id) => audience == runtime_id || audience == project_id,
        None => audience == project_id,
    };
    if !audience_matches {
        return Err(unauthorized("runtime token audience mismatch"));
    }

    // A caller may omit runtimeId for compatibility with older runtime-agent
    // builds, but it may never override (or introduce) a signed binding.
    if requested_runtime_id.is_some() && requested_runtime_id != runtime_id {
        return Err(unauthorized("runtime token runtime mismatch"));
    }
    // Lease selection is security-sensitive and has no safe implicit upgrade:
    // a scoped caller must reproduce the signed lease binding exactly.
    if requested_lease_id != lease_id {
        return Err(unauthorized("runtime token lease mismatch"));
    }

    Ok(ScopedRuntimeRegistrationBinding {
        runtime_id,
        lease_id,
    })
}

fn validate_loaded_lease_binding(
    binding: ScopedRuntimeRegistrationBinding,
    loaded_lease_id: Uuid,
    loaded_runtime_id: Option<Uuid>,
) -> Result<(), (StatusCode, Json<ApiError>)> {
    if binding.lease_id != Some(loaded_lease_id) {
        return Err(unauthorized(
            "runtime token does not match the selected runtime lease",
        ));
    }
    if let (Some(claimed_runtime_id), Some(loaded_runtime_id)) =
        (binding.runtime_id, loaded_runtime_id)
    {
        if claimed_runtime_id != loaded_runtime_id {
            return Err(unauthorized(
                "runtime token does not match the runtime lease binding",
            ));
        }
    }
    Ok(())
}

/// Ends a start that somebody asked for on a person's own computer, now that
/// the computer itself registers.
///
/// Such a computer takes no lease, as only its person starts it. But a message
/// to it while it is off, and Reconnect, ask for its start like a hosted
/// machine's. No machine can claim that lease, and it refused the computer
/// too: its tokens name no lease, so it could neither take work nor register
/// until the launch timeout ended the start, 15 minutes after the message.
///
/// A lease that a machine registered under stays. Returns the lease it ended:
/// a later check can still refuse the registration, so only the caller knows
/// when that holds.
async fn end_start_asked_for_own_computer(
    transaction: &Transaction<'_>,
    runtime: &mut RuntimeRecord,
) -> Result<Option<Uuid>, (StatusCode, Json<ApiError>)> {
    let Some(lease_id) = runtime.active_lease_id else {
        return Ok(None);
    };
    if !runtime_lease_is_only_asked_for(transaction, &runtime.id, &lease_id).await? {
        return Ok(None);
    }
    mark_runtime_lease_released(transaction, &runtime.id, &lease_id, false).await?;
    // The computer's own origin has a row of its own, without a lease.
    transaction
        .execute(
            "update origin_instances
             set status = 'released',
                 required = false,
                 endpoint = null,
                 updated_at = now()
             where runtime_id = $1
               and lease_id = $2",
            &[&runtime.id, &lease_id],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to release the asked-for start's origin: {error}"
            ))
        })?;
    runtime.active_lease_id = None;
    Ok(Some(lease_id))
}

pub(crate) async fn runtime_register(
    axum::extract::State(state): axum::extract::State<AppState>,
    headers: HeaderMap,
    axum::Json(payload): axum::Json<RuntimeRegisterPayload>,
) -> Result<Json<RuntimeRegisterResponse>, (StatusCode, Json<ApiError>)> {
    let scoped_claims = match bearer_token(&headers) {
        Some(token) => match decode_scoped_token(&state.config, &token, "runtime token") {
            Ok(claims) => {
                if runtime_token_has_required_scopes(&claims) {
                    Some(claims)
                } else {
                    warn!(scopes = ?claims.scopes, "runtime token missing required scopes");
                    return Err(unauthorized(
                        "runtime token is missing required registration scopes",
                    ));
                }
            }
            Err((status, error)) => {
                warn!(
                    status = ?status,
                    message = %error.0.message,
                    "failed to decode scoped runtime token"
                );
                None
            }
        },
        None => None,
    };
    let auth_context = if scoped_claims.is_some() {
        None
    } else {
        // Fallback: allow service role (or dev mode) tokens to proceed, to keep local/dev stacks usable.
        let auth = match authenticate_request(&state.config, &headers).await {
            Ok(auth) => auth,
            Err(refusal) => {
                // A person's own computer that slept longer than its tokens
                // live comes back on its last one. Unless it does, it is told
                // what every expired token is.
                let Some(claims) = bearer_token(&headers).and_then(|token| {
                    returning_computer::claims_to_come_back_on(&state.config, &token)
                }) else {
                    return Err(refusal);
                };
                return register_runtime(state, payload, Some(claims), None, true)
                    .await
                    .map_err(|failure| returning_computer::answer(failure, refusal));
            }
        };
        if !auth.is_service_role && !state.config.dev_mode {
            info!("runtime register missing scoped runtime token");
            return Err(unauthorized(
                "runtime register requires bearer token with agent/origin scopes",
            ));
        }
        Some(auth)
    };
    register_runtime(state, payload, scoped_claims, auth_context, false).await
}

/// The registration [`runtime_register`] let in: on a runtime token's claims,
/// or on none for the service role (or in dev mode). `past_its_time` says that
/// the token has run out, which is good for nothing but bringing its own
/// computer back ([`returning_computer`]).
async fn register_runtime(
    state: AppState,
    payload: RuntimeRegisterPayload,
    scoped_claims: Option<AccessTokenClaims>,
    auth_context: Option<crate::auth::RequestContext>,
    past_its_time: bool,
) -> Result<Json<RuntimeRegisterResponse>, (StatusCode, Json<ApiError>)> {
    let personal_browser_owner = attested_personal_browser_owner(scoped_claims.as_ref())?;
    let project_id = Uuid::from_str(&payload.project_id)
        .map_err(|_| crate::bad_request("project_id must be a valid UUID"))?;
    let requested_runtime_id = payload
        .runtime_id
        .as_deref()
        .map(|value| {
            Uuid::from_str(value).map_err(|_| crate::bad_request("runtimeId must be a valid UUID"))
        })
        .transpose()?;
    let lease_id = payload
        .lease_id
        .as_deref()
        .map(|value| {
            Uuid::from_str(value).map_err(|_| crate::bad_request("leaseId must be a valid UUID"))
        })
        .transpose()?;
    let scoped_binding = scoped_claims
        .as_ref()
        .map(|claims| {
            validate_scoped_runtime_registration_binding(
                claims,
                project_id,
                requested_runtime_id,
                lease_id,
            )
        })
        .transpose()?;
    let runtime_id_from_token = scoped_binding.and_then(|binding| binding.runtime_id);
    info!(
        project_id = %project_id,
        has_runtime_id = runtime_id_from_token.is_some(),
        "runtime register request received"
    );
    let runtime_provider = payload
        .provider
        .as_ref()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| state.provider_registry.default_provider_id());
    let runtime_provider_is_self_hosted =
        super::provider::provider_is_self_hosted(&state, &runtime_provider);
    ensure_provider_managed_registration_is_controller_attested(
        runtime_provider_is_self_hosted,
        scoped_claims.as_ref(),
        state.config.service_runtime_user_id,
    )?;
    let self_hosted_owner = attested_self_hosted_owner(
        runtime_provider_is_self_hosted,
        scoped_claims.as_ref(),
        auth_context.as_ref(),
        state.config.service_runtime_user_id,
    )?;
    if let Some(personal_browser_owner) = personal_browser_owner {
        if self_hosted_owner != Some(personal_browser_owner) {
            return Err(unauthorized(
                "Personal Browser and self-hosted runtime owners do not match",
            ));
        }
    }
    let idle_ttl_seconds = coerce_idle_ttl(payload.idle_ttl_seconds);
    let display_name = normalize_display_name_owned(payload.display_name);
    let lease_id_from_token = scoped_claims
        .as_ref()
        .and_then(|claims| claims.lease_id.as_deref())
        .map(|value| {
            Uuid::from_str(value).map_err(|_| unauthorized("runtime token lease scope is invalid"))
        })
        .transpose()?;
    ensure_runtime_token_lease_matches_request(
        scoped_claims.is_some(),
        lease_id_from_token,
        lease_id,
    )?;
    let workspace_manifest = payload.workspace_manifest.clone();
    let lease_scope_override = payload.lease_scope.clone();

    let mut conn = state
        .pool
        .get()
        .await
        .map_err(|error| internal_error(format!("failed to get connection: {error}")))?;
    let transaction = conn
        .transaction()
        .await
        .map_err(|error| internal_error(format!("failed to start transaction: {error}")))?;
    // Before any row lock: a membership change's fence for this person either
    // waits for this registration and rotates the runtime it commits, or this
    // registration waits for the fence and its owner check below sees the
    // change (see `super::revocation`).
    if let Some(owner) = super::revocation::self_hosted_person_owner(&state, self_hosted_owner) {
        super::revocation::share_runtime_owner_lock(&transaction, owner).await?;
    }

    let project = match load_project_record(&transaction, &project_id).await {
        Ok(project) => project,
        Err((status, _))
            if status == StatusCode::NOT_FOUND && state.config.auto_create_projects =>
        {
            ensure_project_exists(&transaction, &project_id, state.config.auto_create_projects)
                .await?;
            load_project_record(&transaction, &project_id).await?
        }
        Err(err) => return Err(err),
    };
    if project._status.as_deref() == Some("deleted") {
        return Err(space_deleted(StatusCode::GONE));
    }
    authorize_provider_for_project(&state, &runtime_provider, project.org_id)?;

    let registration_identity = lock_runtime_registration_identity(
        &state,
        &transaction,
        &project_id,
        lease_id,
        runtime_id_from_token,
        self_hosted_owner,
    )
    .await?;
    // The locked row has the last word on a token past its time.
    let returning_claims = scoped_claims.as_ref().filter(|_| past_its_time);
    if let Some(claims) = returning_claims {
        let row = registration_identity.locked_row.as_ref();
        if !row.is_some_and(|row| returning_computer::row_lets_it_back(&row.capabilities, claims)) {
            return Err(unauthorized("runtime token expired"));
        }
    }
    let lease_details = registration_identity.lease_details;
    let runtime_id_override = registration_identity.runtime_id;

    // A scoped runtime token's signed lease/runtime binding was validated
    // against the request earlier. Revalidate it against the lease row that was
    // actually locked so a rejected token cannot use a different lease as a
    // runtime-selection oracle.
    if let Some(binding) = scoped_binding {
        if let Some(lease) = lease_details.as_ref() {
            validate_loaded_lease_binding(binding, lease.id, lease.runtime_id)?;
        }
    }

    let mut runtime = ensure_runtime_record(
        &transaction,
        &project_id,
        runtime_id_override,
        &runtime_provider,
        idle_ttl_seconds,
        display_name.as_deref(),
        payload.metadata.clone(),
        true,
    )
    .await?;
    // Only with a token that names this very computer, and before the space's
    // lock below, as every path locks runtime, lease, project. A check further
    // down that refuses the registration rolls this back with it.
    let mut ended_start = None;
    if lease_id.is_none()
        && runtime_id_from_token == Some(runtime.id)
        && super::access::runtime_is_private_self_hosted(
            &state,
            &runtime.provider,
            &runtime.capabilities,
        )
    {
        ended_start = end_start_asked_for_own_computer(&transaction, &mut runtime).await?;
    }
    // The runtime row is locked now. Read the space again under a share lock
    // (runtime -> lease -> project, the launch's order too): a delete that
    // committed since the read above is refused here, and a later one waits
    // for this registration, so the stop that follows it sees this runtime
    // ready and stops it. Without this, a registration that raced the delete
    // could mark a runtime the delete just stopped ready again.
    ensure_project_not_deleted(&transaction, &project_id, true, StatusCode::GONE).await?;
    // The payload provider is client-controlled. Revalidate against the
    // locked/loaded runtime record as well, so a member token cannot label an
    // existing hosted runtime as self-hosted and upgrade itself to an agent
    // token for that allocation.
    ensure_provider_managed_registration_is_controller_attested(
        super::access::runtime_is_private_self_hosted(
            &state,
            &runtime.provider,
            &runtime.capabilities,
        ),
        scoped_claims.as_ref(),
        state.config.service_runtime_user_id,
    )?;

    let runtime_generation = if super::access::runtime_is_private_self_hosted(
        &state,
        &runtime.provider,
        &runtime.capabilities,
    ) {
        if let Some(claims) = scoped_claims.as_ref() {
            Some(
                ensure_runtime_generation_matches(&runtime.capabilities, claims)?
                    .unwrap_or(effective_runtime_generation(claims)?),
            )
        } else {
            Some(Uuid::new_v4())
        }
    } else {
        None
    };
    // Renewal must end when the person the runtime acts for can no longer
    // write the space: removed from it and its team, or made a viewer. Checked
    // after the deleted-space refusal and the generation, so a deleted space
    // still answers space_deleted and a rotated token its generation.
    if super::access::runtime_is_private_self_hosted(
        &state,
        &runtime.provider,
        &runtime.capabilities,
    ) {
        if let Some(owner) = super::revocation::self_hosted_person_owner(&state, self_hosted_owner)
        {
            super::revocation::ensure_self_hosted_owner_may_write(&transaction, &project, owner)
                .await?;
        }
    }

    if let Some(expected) = runtime.active_lease_id {
        let provided = lease_details.as_ref().map(|lease| lease.id).or(lease_id);
        let Some(provided_id) = provided else {
            return Err(crate::bad_request(
                "leaseId is required to register this runtime",
            ));
        };
        if provided_id != expected {
            return Err(crate::bad_request(
                "leaseId does not match the active runtime lease",
            ));
        }
    }

    if let Some(lease) = lease_details.as_ref() {
        if lease.project_id != project_id {
            return Err(forbidden("runtime lease does not belong to project"));
        }
        let lease_runtime_id = lease.runtime_id.or(runtime_id_from_token);
        if lease.runtime_id.is_none() {
            if let Some(runtime_id) = lease_runtime_id {
                transaction
                    .execute(
                        "update runtime_leases set runtime_id = $2, updated_at = now() where id = $1",
                        &[&lease.id, &runtime_id],
                    )
                    .await
                    .map_err(|error| {
                        internal_error(format!(
                            "failed to associate runtime lease with runtime: {error}"
                        ))
                    })?;
            }
        }
        let Some(lease_runtime_id) = lease_runtime_id else {
            return Err(crate::bad_request(
                "runtime lease is not associated with a runtime",
            ));
        };
        if lease_runtime_id != runtime.id {
            return Err(crate::bad_request(
                "runtime lease does not match requested runtime",
            ));
        }
        ensure_runtime_lease_is_registerable(lease)?;
        if let Some(scope_raw) = lease_scope_override.as_deref() {
            let expected_scope = parse_lease_scope(Some(scope_raw))?;
            if lease.scope != expected_scope {
                return Err(crate::bad_request(
                    "leaseScope does not match active runtime lease",
                ));
            }
        }
        if let Some(manifest) = workspace_manifest.clone() {
            let mut meta_map = serde_json::Map::new();
            meta_map.insert("workspaceManifest".to_string(), manifest.clone());
            let metadata_value = JsonValue::Object(meta_map);
            transaction
                .execute(
                    "update runtime_leases set metadata = coalesce(metadata, '{}'::jsonb) || $2::jsonb, updated_at = now() where id = $1",
                    &[&lease.id, &metadata_value],
                )
                .await
                .map_err(|error| {
                    internal_error(format!(
                        "failed to update runtime lease workspace metadata: {error}"
                    ))
                })?;
        }
        mark_runtime_lease_active(&transaction, &lease.id).await?;
    }

    let shared_browser = lease_details
        .as_ref()
        .map(|lease| {
            registration_shared_browser_consent(
                &runtime.provider,
                runtime.active_lease_id,
                lease.id,
                lease.metadata.as_ref(),
                payload.capabilities.as_ref(),
            )
        })
        .unwrap_or_default();
    let claude_code_owner = attested_claude_code_owner(
        scoped_claims.as_ref(),
        super::access::runtime_is_private_self_hosted(
            &state,
            &runtime.provider,
            &runtime.capabilities,
        ),
        self_hosted_owner,
        personal_browser_owner,
        state.config.service_runtime_user_id,
    );
    let mut capabilities = attest_runtime_capabilities(
        payload.capabilities,
        personal_browser_owner,
        self_hosted_owner,
        shared_browser.consent,
        shared_browser.browser_host,
        claude_code_owner.is_some(),
    );
    // Signed before the update below, so that its id is committed with the row:
    // a computer whose last token the row does not know cannot come back.
    let runtime_token = mint_scoped_token_with_runtime_generation(
        &state.config,
        ScopedTokenRequest {
            audience: runtime.id.to_string(),
            // Preserve the immutable authenticated owner on every renewed
            // self-hosted token. Otherwise an ordinary desktop runtime would
            // silently become service-owned after its first registration.
            subject: renewed_runtime_token_subject(
                self_hosted_owner,
                state.config.service_runtime_user_id,
            ),
            project_id: project_id.to_string(),
            origin_id: None,
            runtime_id: Some(runtime.id.to_string()),
            protocol: None,
            scopes: renewed_runtime_token_scopes(
                scoped_claims.as_ref(),
                personal_browser_owner.is_some(),
                claude_code_owner.is_some(),
            ),
            lease_id: lease_details.as_ref().map(|lease| lease.id.to_string()),
            run_id: None,
            prefer_runtime: None,
            // The runtime-agent keeps this token for its next agent-token
            // renewal. It must outlive the agent token instead of inheriting
            // the short origin-only default (typically five minutes).
            ttl_seconds: Some(
                state
                    .config
                    .agent_token_ttl_seconds
                    .max(RENEWED_RUNTIME_TOKEN_MIN_TTL_SECONDS),
            ),
        },
        runtime_generation,
    )
    .ok();

    if let Some(generation) = runtime_generation {
        set_runtime_generation_capability(&mut capabilities, generation);
    }
    if super::revocation::self_hosted_person_owner(&state, self_hosted_owner).is_some() {
        returning_computer::set_runtime_token_ids_capability(
            &mut capabilities,
            runtime_token.as_ref().map(|token| token.jti),
            scoped_claims.as_ref(),
        );
        let back_since = registration_identity
            .locked_row
            .zip(scoped_claims.as_ref())
            .and_then(|(row, claims)| returning_computer::back_since(&row, claims));
        if let Some(back_since) = back_since {
            capabilities[returning_computer::BACK_SINCE_CAPABILITY] = json!(back_since);
        }
    }

    let endpoint_url = payload.endpoint_url.clone();
    let task_ref = payload.task_ref.clone();

    let updated = transaction
        .query_one(
            r#"
            update runtimes
            set status = case
                    when status = 'draining' and drain_expires_at > now() then 'draining'
                    else 'ready'
                end,
                drain_expires_at = case
                    when status = 'draining' and drain_expires_at > now() then drain_expires_at
                    else null
                end,
                endpoint_url = $1,
                task_ref = $2,
                capabilities = coalesce($3::jsonb, '{}'::jsonb),
                idle_ttl_seconds = $4,
                display_name = coalesce($5, display_name),
                last_seen_at = now(),
                updated_at = now()
            where id = $6
            returning id, project_id, provider, status, endpoint_url, task_ref, capabilities, idle_ttl_seconds, display_name, active_lease_id
            "#,
            &[
                &endpoint_url,
                &task_ref,
                &capabilities,
                &(idle_ttl_seconds as i32),
                &display_name,
                &runtime.id,
            ],
        )
        .await
        .map_err(|error| internal_error(format!("failed to update runtime: {error}")))?;

    let updated_runtime = map_runtime_row(&updated)?;

    let mut registration_details = json!({
        "version": payload.version,
        "endpoint_url": endpoint_url,
        "task_ref": task_ref,
        "metadata": payload.metadata,
        "display_name": display_name
    });
    if let Some(lease) = lease_details.as_ref() {
        if let Some(map) = registration_details.as_object_mut() {
            map.insert(
                "lease_id".to_string(),
                JsonValue::String(lease.id.to_string()),
            );
            map.insert(
                "lease_scope".to_string(),
                JsonValue::String(lease.scope.as_str().to_string()),
            );
            if let Some(manifest) = workspace_manifest.clone() {
                map.insert("workspace_manifest".to_string(), manifest);
            }
            if let Some(scope_override) = lease_scope_override.clone() {
                map.insert(
                    "requested_lease_scope".to_string(),
                    JsonValue::String(scope_override),
                );
            }
        }
    }

    record_runtime_event(
        &transaction,
        &updated_runtime.id,
        &project_id,
        "registered",
        registration_details,
    )
    .await?;

    transaction
        .commit()
        .await
        .map_err(|error| internal_error(format!("failed to commit runtime/register: {error}")))?;
    if let Some(lease_id) = ended_start {
        info!(
            runtime_id = %updated_runtime.id,
            %project_id,
            %lease_id,
            "a person's own computer registered; ended the start asked for while it was off"
        );
    }
    if let Some(claims) = returning_claims {
        info!(
            runtime_id = %updated_runtime.id,
            %project_id,
            expired_seconds_ago = Utc::now().timestamp() - claims.exp,
            "a person's own computer came back on a runtime token that had run out"
        );
    }

    let agent_token = issue_agent_token_for_runtime(
        &state.config,
        &project_id,
        &updated_runtime.id,
        updated_runtime.active_lease_id.as_ref(),
        runtime_generation,
        &updated_runtime.provider,
        &updated_runtime.capabilities,
    )?;
    let agent_token_issued_at =
        DateTime::<Utc>::from_timestamp(agent_token.issued_at, 0).map(|dt| dt.to_rfc3339());
    let agent_token_expires_at =
        DateTime::<Utc>::from_timestamp(agent_token.expires_at, 0).map(|dt| dt.to_rfc3339());

    let proxy_envelope = issue_proxy_envelope(
        &state.config,
        &project_id,
        &updated_runtime.id,
        None,
        None,
        None,
        None,
        None,
        None,
    );

    let response = RuntimeRegisterResponse {
        runtime_id: updated_runtime.id,
        agent_token: agent_token.token,
        agent_token_issued_at,
        agent_token_expires_at,
        agent_token_scopes: Some(agent_token.scopes.clone()),
        agent_token_ttl: Some(agent_token.expires_in),
        lease_url: state.config.lease_path.clone(),
        heartbeat_url: state.config.heartbeat_path.clone(),
        stop_url: Some(state.config.stop_path.clone()),
        lease_id: lease_details.as_ref().map(|lease| lease.id),
        proxy: proxy_envelope,
        runtime_token: runtime_token.as_ref().map(|t| t.token.clone()),
    };

    Ok(Json(response))
}

#[cfg(test)]
#[path = "claude_code_capability_tests.rs"]
mod claude_code_capability_tests;

#[cfg(test)]
mod concurrency_tests {
    use std::time::Duration;

    use tokio::time::{sleep, timeout};

    use super::*;

    async fn run_registration_lifecycle_race(
        final_lease_status: &str,
    ) -> anyhow::Result<(String, Option<(StatusCode, String)>)> {
        let pool = crate::tests::require_origin_test_pool("registration lifecycle race").await?;

        let project_id = Uuid::new_v4();
        let runtime_id = Uuid::new_v4();
        let lease_id = Uuid::new_v4();
        {
            let connection = pool.get().await?;
            connection
                .execute(
                    "insert into projects (id, project_type, status)
                     values ($1, 'customer', 'active')",
                    &[&project_id],
                )
                .await?;
            connection
                .execute(
                    "insert into runtimes
                        (id, project_id, provider, status, idle_ttl_seconds)
                     values ($1, $2, 'default', 'requested', 600)",
                    &[&runtime_id, &project_id],
                )
                .await?;
            connection
                .execute(
                    "insert into runtime_leases
                        (id, project_id, runtime_id, status, requested_at)
                     values ($1, $2, $3, 'launching', now())",
                    &[&lease_id, &project_id, &runtime_id],
                )
                .await?;
            connection
                .execute(
                    "update runtimes set active_lease_id = $2 where id = $1",
                    &[&runtime_id, &lease_id],
                )
                .await?;
        }

        // Model the lifecycle transaction used by stop/sweep code: it owns the
        // runtime row first and will need the active lease next.
        let mut lifecycle_connection = pool.get().await?;
        let lifecycle_transaction = lifecycle_connection.transaction().await?;
        lifecycle_transaction
            .query_one(
                "select id from runtimes where id = $1 for update",
                &[&runtime_id],
            )
            .await?;

        let application_name = format!("register-lock-order-{lease_id}");
        let registration_pool = pool.clone();
        let registration_state = crate::tests::build_test_state(
            pool.clone(),
            crate::tests::build_app_config(
                crate::tests::test_origin_private_key(),
                crate::tests::test_origin_public_key(),
                "register-lock-order",
            ),
        );
        let registration_application_name = application_name.clone();
        let registration_task = tokio::spawn(async move {
            let mut connection = registration_pool.get().await?;
            let transaction = connection.transaction().await?;
            transaction
                .query_one(
                    "select set_config('application_name', $1, true)",
                    &[&registration_application_name],
                )
                .await?;

            let identity = lock_runtime_registration_identity(
                &registration_state,
                &transaction,
                &project_id,
                Some(lease_id),
                None,
                None,
            )
            .await
            .map_err(|(status, body)| {
                anyhow::anyhow!(
                    "registration identity failed ({status}): {}",
                    body.0.message
                )
            })?;
            let lease = identity
                .lease_details
                .as_ref()
                .ok_or_else(|| anyhow::anyhow!("registration lost its requested lease"))?;
            let rejection = ensure_runtime_lease_is_registerable(lease)
                .err()
                .map(|(status, body)| (status, body.0.message));
            let observed_status = lease.status.clone();
            transaction.rollback().await?;
            Ok::<_, anyhow::Error>((observed_status, rejection))
        });

        // Do not use a timing-only assertion. Wait until PostgreSQL confirms
        // that the registration connection is blocked on the runtime lock.
        let observer = pool.get().await?;
        timeout(Duration::from_secs(3), async {
            loop {
                let row = observer
                    .query_opt(
                        "select wait_event_type
                         from pg_stat_activity
                         where application_name = $1
                           and pid <> pg_backend_pid()",
                        &[&application_name],
                    )
                    .await?;
                if row
                    .as_ref()
                    .and_then(|row| row.get::<_, Option<&str>>("wait_event_type"))
                    == Some("Lock")
                {
                    return Ok::<_, anyhow::Error>(());
                }
                sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .map_err(|_| anyhow::anyhow!("registration never waited on the runtime row"))??;

        // If registration had locked the lease before waiting on the runtime,
        // this acquisition would time out and reproduce the old deadlock.
        timeout(
            Duration::from_secs(1),
            lifecycle_transaction.query_one(
                "select id from runtime_leases where id = $1 for update",
                &[&lease_id],
            ),
        )
        .await
        .map_err(|_| anyhow::anyhow!("registration locked lease before runtime"))??;

        let runtime_status = if final_lease_status == "released" {
            "stopped"
        } else {
            "requested"
        };
        lifecycle_transaction
            .execute(
                "update runtime_leases
                 set status = $2,
                     released_at = case when $2 = 'released' then now() else null end,
                     updated_at = now()
                 where id = $1",
                &[&lease_id, &final_lease_status],
            )
            .await?;
        lifecycle_transaction
            .execute(
                "update runtimes set status = $2, updated_at = now() where id = $1",
                &[&runtime_id, &runtime_status],
            )
            .await?;
        lifecycle_transaction.commit().await?;

        let registration_result = timeout(Duration::from_secs(3), registration_task)
            .await
            .map_err(|_| anyhow::anyhow!("registration did not resume after lifecycle commit"))??;
        let result = registration_result?;

        let connection = pool.get().await?;
        connection
            .execute("delete from projects where id = $1", &[&project_id])
            .await?;

        Ok(result)
    }

    #[tokio::test]
    async fn registration_and_stop_share_runtime_then_lease_lock_order() -> anyhow::Result<()> {
        let (observed_status, rejection) = run_registration_lifecycle_race("released").await?;
        assert_eq!(observed_status, "released");
        let (status, message) = rejection.expect("released lease must reject registration");
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(message, "runtime lease has already been released");
        Ok(())
    }

    #[tokio::test]
    async fn registration_observes_concurrent_cleanup_pending_quarantine() -> anyhow::Result<()> {
        let (observed_status, rejection) =
            run_registration_lifecycle_race("cleanup_pending").await?;
        assert_eq!(observed_status, "cleanup_pending");
        let (status, message) = rejection.expect("quarantined lease must reject registration");
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(
            message,
            "runtime lease in state cleanup_pending cannot be registered"
        );
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn runtime_claims(scopes: &[&str]) -> AccessTokenClaims {
        AccessTokenClaims {
            aud: Uuid::new_v4().to_string(),
            sub: Uuid::new_v4().to_string(),
            project_id: Uuid::new_v4().to_string(),
            origin_id: None,
            runtime_id: Some(Uuid::new_v4().to_string()),
            protocol: None,
            scopes: scopes.iter().map(|scope| scope.to_string()).collect(),
            lease_id: Some(Uuid::new_v4().to_string()),
            runtime_generation: None,
            run_id: None,
            iat: Utc::now().timestamp(),
            exp: Utc::now().timestamp() + 300,
            jti: Uuid::new_v4().to_string(),
            prefer_runtime: None,
            actor_label: None,
            browser_session_id: None,
        }
    }

    #[test]
    fn pre_git_delegation_runtime_tokens_remain_valid_during_rolling_deploys() {
        let legacy = runtime_claims(RUNTIME_TOKEN_REQUIRED_SCOPES);
        assert!(runtime_token_has_required_scopes(&legacy));

        let expanded = runtime_claims(RUNTIME_TOKEN_DEFAULT_SCOPES);
        assert!(runtime_token_has_required_scopes(&expanded));

        let mut incomplete = legacy;
        incomplete.scopes.retain(|scope| scope != "agent.lease");
        assert!(!runtime_token_has_required_scopes(&incomplete));
    }

    fn bound_runtime_claims(
        project_id: Uuid,
        runtime_id: Uuid,
        lease_id: Uuid,
    ) -> AccessTokenClaims {
        let mut claims = runtime_claims(RUNTIME_TOKEN_DEFAULT_SCOPES);
        claims.aud = runtime_id.to_string();
        claims.project_id = project_id.to_string();
        claims.runtime_id = Some(runtime_id.to_string());
        claims.lease_id = Some(lease_id.to_string());
        claims
    }

    #[test]
    fn scoped_runtime_registration_accepts_matching_signed_bindings() {
        let project_id = Uuid::new_v4();
        let runtime_id = Uuid::new_v4();
        let lease_id = Uuid::new_v4();
        let claims = bound_runtime_claims(project_id, runtime_id, lease_id);

        let binding = validate_scoped_runtime_registration_binding(
            &claims,
            project_id,
            Some(runtime_id),
            Some(lease_id),
        )
        .expect("matching runtime registration binding");
        assert_eq!(binding.runtime_id, Some(runtime_id));
        assert_eq!(binding.lease_id, Some(lease_id));
        validate_loaded_lease_binding(binding, lease_id, Some(runtime_id))
            .expect("matching loaded lease binding");

        // Older agents omitted runtimeId from the registration body, while
        // older controllers minted project-audience renewed tokens. The
        // signed runtime and lease remain authoritative in that safe rollout
        // combination.
        let mut legacy_claims = claims;
        legacy_claims.aud = project_id.to_string();
        validate_scoped_runtime_registration_binding(
            &legacy_claims,
            project_id,
            None,
            Some(lease_id),
        )
        .expect("safe legacy registration binding");
    }

    #[test]
    fn scoped_runtime_registration_rejects_cross_runtime_binding() {
        let project_id = Uuid::new_v4();
        let runtime_id = Uuid::new_v4();
        let other_runtime_id = Uuid::new_v4();
        let lease_id = Uuid::new_v4();
        let claims = bound_runtime_claims(project_id, runtime_id, lease_id);

        assert!(validate_scoped_runtime_registration_binding(
            &claims,
            project_id,
            Some(other_runtime_id),
            Some(lease_id),
        )
        .is_err());

        let binding = validate_scoped_runtime_registration_binding(
            &claims,
            project_id,
            Some(runtime_id),
            Some(lease_id),
        )
        .expect("valid signed binding");
        assert!(validate_loaded_lease_binding(binding, lease_id, Some(other_runtime_id)).is_err());

        let mut wrong_audience = claims;
        wrong_audience.aud = other_runtime_id.to_string();
        assert!(validate_scoped_runtime_registration_binding(
            &wrong_audience,
            project_id,
            Some(runtime_id),
            Some(lease_id),
        )
        .is_err());
    }

    #[test]
    fn scoped_runtime_registration_rejects_cross_lease_binding() {
        let project_id = Uuid::new_v4();
        let runtime_id = Uuid::new_v4();
        let lease_id = Uuid::new_v4();
        let other_lease_id = Uuid::new_v4();
        let claims = bound_runtime_claims(project_id, runtime_id, lease_id);

        assert!(validate_scoped_runtime_registration_binding(
            &claims,
            project_id,
            Some(runtime_id),
            Some(other_lease_id),
        )
        .is_err());
        assert!(validate_scoped_runtime_registration_binding(
            &claims,
            project_id,
            Some(runtime_id),
            None,
        )
        .is_err());
        let binding = validate_scoped_runtime_registration_binding(
            &claims,
            project_id,
            Some(runtime_id),
            Some(lease_id),
        )
        .expect("valid signed binding");
        assert!(validate_loaded_lease_binding(binding, other_lease_id, Some(runtime_id)).is_err());

        let mut unbound_claims = claims;
        unbound_claims.aud = project_id.to_string();
        unbound_claims.runtime_id = None;
        unbound_claims.lease_id = None;
        assert!(validate_scoped_runtime_registration_binding(
            &unbound_claims,
            project_id,
            None,
            Some(lease_id),
        )
        .is_err());
    }

    #[test]
    fn personal_browser_capability_is_controller_attested() {
        let spoofed = attest_runtime_capabilities(
            Some(json!({
                "agent": true,
                "personalBrowser": {
                    "enabled": true,
                    "ownerUserId": Uuid::new_v4().to_string(),
                },
                (RUNTIME_TOKEN_GENERATION_CAPABILITY): Uuid::new_v4().to_string(),
                (returning_computer::RUNTIME_TOKEN_IDS_CAPABILITY): [Uuid::new_v4().to_string()],
                (returning_computer::BACK_SINCE_CAPABILITY): 1,
            })),
            None,
            None,
            false,
            None,
            false,
        );
        assert_eq!(spoofed["agent"], json!(true));
        assert!(spoofed.get("personalBrowser").is_none());
        assert!(spoofed.get(RUNTIME_TOKEN_GENERATION_CAPABILITY).is_none());
        assert!(spoofed
            .get(returning_computer::RUNTIME_TOKEN_IDS_CAPABILITY)
            .is_none());
        assert!(spoofed
            .get(returning_computer::BACK_SINCE_CAPABILITY)
            .is_none());

        let owner_user_id = Uuid::new_v4();
        let attested = attest_runtime_capabilities(
            Some(json!({ "agent": true })),
            Some(owner_user_id),
            Some(owner_user_id),
            false,
            None,
            false,
        );
        assert_eq!(attested["personalBrowser"]["enabled"], json!(true));
        assert_eq!(
            attested["personalBrowser"]["ownerUserId"],
            json!(owner_user_id.to_string())
        );
        assert_eq!(
            attested[crate::runtime::access::SELF_HOSTED_ACCESS_CAPABILITY]["ownerUserId"],
            json!(owner_user_id.to_string())
        );
    }

    /// A runtime-reported `claudeCode` is always removed, and written back
    /// rebuilt from its known, well-formed fields only for a runtime the
    /// controller attests as lane-capable (docs/Local-Engine-Turns.md 2.10).
    #[test]
    fn claude_code_capability_is_rebuilt_only_for_a_lane_attested_runtime() {
        let login = "6f1c2a43-7b7e-4c51-9a0e-2d4b1f6a8c01";
        let ready = json!({
            "version": 2,
            "ready": true,
            "cli": "2.1.314",
            "verified": true,
            "planSignIn": true,
            "partialMessages": true,
            "reason": "binary_missing",
            "resetsAt": "2026-11-22T18:00:00Z",
            "path": "/home/someone/.local/bin/claude",
            "env": { "CLAUDE_CONFIG_DIR": "/home/someone/.claude" },
            "logins": { login: {
                "ready": true,
                "planSignIn": true,
                "signedIn": true,
                "configDir": "/home/someone/.claude-work",
            } },
        });
        let reported = json!({
            "agent": true,
            "claudeCode": ready,
            "claude_code": { "version": 2, "ready": true },
        });

        let unattested = attest_runtime_capabilities(
            Some(reported.clone()),
            None,
            Some(Uuid::new_v4()),
            false,
            None,
            false,
        );
        assert_eq!(unattested["agent"], json!(true));
        assert!(unattested.get("claudeCode").is_none());
        assert!(unattested.get("claude_code").is_none());

        let attested = attest_runtime_capabilities(
            Some(reported),
            None,
            Some(Uuid::new_v4()),
            false,
            None,
            true,
        );
        // The program's `planSignIn` and `resetsAt` belong to a login now, and
        // a folder is never kept.
        assert_eq!(
            attested["claudeCode"],
            json!({
                "version": 2,
                "ready": true,
                "cli": "2.1.314",
                "verified": true,
                "partialMessages": true,
                "logins": { login: { "ready": true, "planSignIn": true, "signedIn": true } },
            })
        );
        assert!(attested.get("claude_code").is_none());
        assert_eq!(attested["agent"], json!(true));

        let lane = |claude_code: JsonValue| {
            attest_runtime_capabilities(
                Some(json!({ "agent": true, "claudeCode": claude_code })),
                None,
                Some(Uuid::new_v4()),
                false,
                None,
                true,
            )
            .get("claudeCode")
            .cloned()
        };
        // Not ready: the reason is kept only from the program's list.
        assert_eq!(
            lane(
                json!({ "version": 2, "ready": false, "reason": "bare_default", "cli": "2.2.0", "verified": false, "logins": {} })
            ),
            Some(
                json!({ "version": 2, "ready": false, "reason": "bare_default", "cli": "2.2.0", "verified": false, "logins": {} })
            )
        );
        for unknown in ["signed_out", "plan_limit"] {
            assert_eq!(
                lane(json!({ "version": 2, "ready": false, "reason": unknown, "logins": {} })),
                Some(json!({ "version": 2, "ready": false, "logins": {} })),
                "{unknown}"
            );
        }
        // Ill-formed fields are dropped, and the rest kept, `logins` as `{}`
        // when it is missing or not an object.
        assert_eq!(
            lane(json!({
                "version": 2,
                "ready": true,
                "cli": "/opt/homebrew/bin/claude",
                "verified": "yes",
                "planSignIn": 1,
                "partialMessages": null,
                "logins": ["6f1c2a43-7b7e-4c51-9a0e-2d4b1f6a8c01"],
            })),
            Some(json!({ "version": 2, "ready": true, "logins": {} }))
        );
        assert_eq!(
            lane(json!({ "version": 2, "ready": true })),
            Some(json!({ "version": 2, "ready": true, "logins": {} }))
        );
        // No capability at all without version 2 and a boolean `ready`: a
        // version 1 capability, from a runtime older than the logins,
        // included.
        for malformed in [
            json!({ "version": 1, "ready": true }),
            json!({ "version": 1, "ready": true, "logins": { login: { "ready": true } } }),
            json!({ "version": 3, "ready": true, "logins": {} }),
            json!({ "version": "2", "ready": true }),
            json!({ "version": 2.5, "ready": true }),
            json!({ "version": 2, "ready": "true" }),
            json!({ "version": 2 }),
            json!({ "ready": true }),
            json!(true),
            json!("ready"),
            JsonValue::Null,
        ] {
            assert_eq!(lane(malformed.clone()), None, "{malformed}");
        }
    }

    #[test]
    fn claude_code_cli_versions_are_semvers() {
        for good in [
            "2.1.314",
            "0.0.0",
            "123456.0.1",
            "2.2.0-beta.1",
            "2.1.314+build.7",
            "2.1.314-rc-1",
        ] {
            assert!(is_claude_code_cli_version(good), "{good}");
        }
        for bad in [
            "",
            "2.1",
            "2.1.314.1",
            "v2.1.314",
            "2.1.314 (Claude Code)",
            "1234567.0.0",
            "2.1.x",
            "2.1.314-",
            "2.1.314-beta+build",
            "2..314",
            "/usr/local/bin/claude",
            "2.1.314\n",
        ] {
            assert!(!is_claude_code_cli_version(bad), "{bad:?}");
        }
        assert!(!is_claude_code_cli_version(&format!(
            "2.1.314-{}",
            "a".repeat(65)
        )));
    }

    /// Every not-ready reason runtime-contracts lists is kept where it
    /// belongs, so the reason a runtime attests reaches Studio, which words
    /// each one: the program's own reasons on the program, and all of them,
    /// `plan_limit` included, on a login. No other code of the lane is a
    /// reason: a runtime's failure codes and the controller's own stop and
    /// sweep codes are dropped.
    #[test]
    fn claude_code_keeps_exactly_the_shared_not_ready_reasons() {
        use runtime_contracts::claude_code_lane::{
            NOT_READY_REASONS, PROGRAM_NOT_READY_REASONS, RUNTIME_FAILURE_CODES,
            STOP_AND_SWEEP_FAILURE_CODES,
        };
        let login = Uuid::new_v4();
        let program_reason_of = |reason: &str| {
            ClaudeCodeCapability::from_reported(
                &json!({ "version": 2, "ready": false, "reason": reason, "logins": {} }),
            )
            .expect("a capability")
            .reason
        };
        let login_reason_of = |reason: &str| {
            let capability = ClaudeCodeCapability::from_reported(&json!({
                "version": 2,
                "ready": true,
                "logins": { login.to_string(): { "ready": false, "reason": reason } },
            }))
            .expect("a capability");
            assert_eq!(capability.logins.len(), 1, "{reason}");
            capability.logins[0].1.reason
        };
        for reason in PROGRAM_NOT_READY_REASONS {
            assert_eq!(program_reason_of(reason), Some(reason));
        }
        for reason in NOT_READY_REASONS {
            assert_eq!(login_reason_of(reason), Some(reason));
        }
        assert_eq!(program_reason_of("plan_limit"), None);
        for code in RUNTIME_FAILURE_CODES
            .into_iter()
            .chain(STOP_AND_SWEEP_FAILURE_CODES)
            .filter(|code| !NOT_READY_REASONS.contains(code))
        {
            assert_eq!(program_reason_of(code), None, "{code}");
            assert_eq!(login_reason_of(code), None, "{code}");
        }
    }

    /// Only a token holding `claude_code.turns`, for a private self-hosted
    /// runtime that its person owns, attests the capability: never an
    /// unscoped, hosted, service-owned or Personal Browser registration.
    #[test]
    fn claude_code_is_attested_only_for_a_scoped_private_person_owned_runtime() {
        let person = Uuid::new_v4();
        let service = Uuid::new_v4();
        let mut lane_scopes = RUNTIME_TOKEN_DEFAULT_SCOPES.to_vec();
        lane_scopes.push(CLAUDE_CODE_TURNS_SCOPE);
        let mut scoped = runtime_claims(&lane_scopes);
        scoped.sub = person.to_string();

        assert_eq!(
            attested_claude_code_owner(Some(&scoped), true, Some(person), None, Some(service)),
            Some(person)
        );
        assert_eq!(
            attested_claude_code_owner(Some(&scoped), true, Some(person), None, None),
            Some(person)
        );

        // Unscoped: no token, or a token without the scope.
        assert_eq!(
            attested_claude_code_owner(None, true, Some(person), None, Some(service)),
            None
        );
        let mut unscoped = runtime_claims(RUNTIME_TOKEN_DEFAULT_SCOPES);
        unscoped.sub = person.to_string();
        assert_eq!(
            attested_claude_code_owner(Some(&unscoped), true, Some(person), None, Some(service)),
            None
        );

        // Hosted.
        assert_eq!(
            attested_claude_code_owner(Some(&scoped), false, None, None, Some(service)),
            None
        );
        assert_eq!(
            attested_claude_code_owner(Some(&scoped), false, Some(person), None, Some(service)),
            None
        );

        // Service-owned, by the token's subject or by the attested owner.
        for subject in [service.to_string(), "runtime.service".to_string()] {
            let mut service_owned = scoped.clone();
            service_owned.sub = subject.clone();
            assert_eq!(
                attested_claude_code_owner(
                    Some(&service_owned),
                    true,
                    Some(service),
                    None,
                    Some(service)
                ),
                None,
                "{subject}"
            );
        }
        assert_eq!(
            attested_claude_code_owner(Some(&scoped), true, Some(service), None, Some(service)),
            None
        );

        // An owner that is not the token's subject, or no owner.
        assert_eq!(
            attested_claude_code_owner(
                Some(&scoped),
                true,
                Some(Uuid::new_v4()),
                None,
                Some(service)
            ),
            None
        );
        assert_eq!(
            attested_claude_code_owner(Some(&scoped), true, None, None, Some(service)),
            None
        );

        // A Personal Browser runtime.
        assert_eq!(
            attested_claude_code_owner(
                Some(&scoped),
                true,
                Some(person),
                Some(person),
                Some(service)
            ),
            None
        );
    }

    #[test]
    fn shared_browser_agent_consent_capability_is_controller_attested() {
        let protected = crate::runtime::managed::SHARED_BROWSER_AGENT_CONSENT_CAPABILITY;
        let spoofed = attest_runtime_capabilities(
            Some(json!({
                "agent": true,
                (protected): { "version": 999 },
            })),
            None,
            None,
            false,
            None,
            false,
        );
        assert_eq!(spoofed["agent"], true);
        assert!(spoofed.get(protected).is_none());

        let attested = attest_runtime_capabilities(
            Some(json!({
                "agent": true,
                (protected): { "version": 999 },
            })),
            None,
            None,
            true,
            None,
            false,
        );
        assert_eq!(attested[protected], json!({ "version": 1 }));
    }

    #[test]
    fn browser_host_capability_is_controller_attested() {
        use crate::runtime::managed::{BROWSER_HOST_CAPABILITY, BROWSER_HOST_CAPABILITY_SNAKE};
        let lease_id = Uuid::new_v4();
        let reported = json!({
            "agent": true,
            (BROWSER_HOST_CAPABILITY): {
                "version": 1,
                "mode": "lazy",
                "generation": Uuid::new_v4().to_string(),
            },
            (BROWSER_HOST_CAPABILITY_SNAKE): { "version": 1, "modes": ["lazy"] },
        });
        // A spoofed value is always stripped.
        let spoofed =
            attest_runtime_capabilities(Some(reported.clone()), None, None, false, None, false);
        assert_eq!(spoofed["agent"], true);
        assert!(spoofed.get(BROWSER_HOST_CAPABILITY).is_none());
        assert!(spoofed.get(BROWSER_HOST_CAPABILITY_SNAKE).is_none());

        let attested =
            attest_runtime_capabilities(Some(reported), None, None, true, Some(lease_id), false);
        assert_eq!(
            attested[BROWSER_HOST_CAPABILITY],
            json!({ "version": 1, "mode": "lazy", "generation": lease_id.to_string() })
        );
        assert!(attested.get(BROWSER_HOST_CAPABILITY_SNAKE).is_none());
        assert!(crate::runtime::managed::runtime_is_registered_browser_host(
            "instafy-cloud",
            &attested,
            Some(lease_id)
        ));
    }

    fn host_launch_metadata(lease_id: Uuid) -> JsonValue {
        crate::runtime::managed::attest_new_managed_runtime_launch(
            "instafy-cloud",
            Some(json!({ "source": "studio" })),
            lease_id,
            crate::runtime::managed::BrowserHostLaunch::Host,
        )
        .expect("host launch metadata")
    }

    fn webdev_launch_metadata(lease_id: Uuid) -> JsonValue {
        crate::runtime::managed::attest_new_managed_runtime_launch(
            "instafy-cloud",
            Some(json!({ "runtimeFlavor": "webdev" })),
            lease_id,
            crate::runtime::managed::BrowserHostLaunch::Off,
        )
        .expect("webdev launch metadata")
    }

    #[test]
    fn host_consent_needs_the_report_and_the_active_generations_attestation() {
        let lease_id = Uuid::new_v4();
        let report = json!({ "agent": true, "browserHost": { "version": 1, "modes": ["lazy"] } });
        let host = host_launch_metadata(lease_id);

        let granted = registration_shared_browser_consent(
            "instafy-cloud",
            Some(lease_id),
            lease_id,
            Some(&host),
            Some(&report),
        );
        assert_eq!(
            granted,
            RegistrationSharedBrowserConsent {
                consent: true,
                browser_host: Some(lease_id),
            }
        );

        let none = RegistrationSharedBrowserConsent::default();
        // The attestation without the report.
        assert_eq!(
            registration_shared_browser_consent(
                "instafy-cloud",
                Some(lease_id),
                lease_id,
                Some(&host),
                Some(&json!({ "agent": true })),
            ),
            none
        );
        // The report without the attestation.
        assert_eq!(
            registration_shared_browser_consent(
                "instafy-cloud",
                Some(lease_id),
                lease_id,
                Some(&json!({ "source": "studio" })),
                Some(&report),
            ),
            none
        );
        // An earlier generation's attestation.
        let earlier = host_launch_metadata(Uuid::new_v4());
        assert_eq!(
            registration_shared_browser_consent(
                "instafy-cloud",
                Some(lease_id),
                lease_id,
                Some(&earlier),
                Some(&report),
            ),
            none
        );
        // A lease that is not the runtime's active one.
        assert_eq!(
            registration_shared_browser_consent(
                "instafy-cloud",
                Some(Uuid::new_v4()),
                lease_id,
                Some(&host),
                Some(&report),
            ),
            none
        );
        // Another provider.
        assert_eq!(
            registration_shared_browser_consent(
                "instafy-cloud-custom",
                Some(lease_id),
                lease_id,
                Some(&host),
                Some(&report),
            ),
            none
        );
        // A wrong version or mode in the report.
        for wrong in [
            json!({ "browserHost": { "version": 2, "modes": ["lazy"] } }),
            json!({ "browserHost": { "version": 1, "modes": ["eager"] } }),
            json!({ "browserHost": { "version": 1, "mode": "lazy" } }),
        ] {
            assert_eq!(
                registration_shared_browser_consent(
                    "instafy-cloud",
                    Some(lease_id),
                    lease_id,
                    Some(&host),
                    Some(&wrong),
                ),
                none,
                "{wrong}"
            );
        }
    }

    #[test]
    fn webdev_consent_is_unchanged_by_the_browser_host_report() {
        let lease_id = Uuid::new_v4();
        let webdev = webdev_launch_metadata(lease_id);
        for reported in [
            None,
            Some(json!({ "agent": true })),
            Some(json!({ "browserHost": { "version": 1, "modes": ["lazy"] } })),
        ] {
            assert_eq!(
                registration_shared_browser_consent(
                    "instafy-cloud",
                    Some(lease_id),
                    lease_id,
                    Some(&webdev),
                    reported.as_ref(),
                ),
                RegistrationSharedBrowserConsent {
                    consent: true,
                    browser_host: None,
                },
                "{reported:?}"
            );
        }
        // An earlier webdev generation still gives nothing.
        assert_eq!(
            registration_shared_browser_consent(
                "instafy-cloud",
                Some(lease_id),
                lease_id,
                Some(&webdev_launch_metadata(Uuid::new_v4())),
                None,
            ),
            RegistrationSharedBrowserConsent::default()
        );
    }

    #[test]
    fn personal_browser_owner_survives_runtime_token_renewal() {
        let owner_user_id = Uuid::new_v4();
        let service_runtime_user_id = Uuid::new_v4();

        assert_eq!(
            renewed_runtime_token_subject(Some(owner_user_id), Some(service_runtime_user_id)),
            owner_user_id.to_string()
        );
        assert_eq!(
            renewed_runtime_token_subject(None, Some(service_runtime_user_id)),
            service_runtime_user_id.to_string()
        );
        assert_eq!(renewed_runtime_token_subject(None, None), "runtime.service");
    }

    #[test]
    fn hosted_runtime_registration_requires_controller_service_subject() {
        let service_runtime_user_id = Uuid::new_v4();
        let member_user_id = Uuid::new_v4();

        assert!(runtime_token_subject_is_controller_service(
            &service_runtime_user_id.to_string(),
            Some(service_runtime_user_id)
        ));
        assert!(runtime_token_subject_is_controller_service(
            "runtime.service",
            Some(service_runtime_user_id)
        ));
        assert!(!runtime_token_subject_is_controller_service(
            &member_user_id.to_string(),
            Some(service_runtime_user_id)
        ));
    }

    #[test]
    fn existing_self_hosted_owner_cannot_be_replaced_or_cleared() {
        let owner = Uuid::new_v4();
        let other = Uuid::new_v4();
        let capabilities = json!({
            "agent": true,
            "personalBrowser": {
                "enabled": true,
                "ownerUserId": owner.to_string(),
            }
        });

        assert!(existing_self_hosted_owner_is_authorized(
            &capabilities,
            Some(owner)
        ));
        assert!(!existing_self_hosted_owner_is_authorized(
            &capabilities,
            Some(other)
        ));
        assert!(!existing_self_hosted_owner_is_authorized(
            &capabilities,
            None
        ));
        assert!(!existing_self_hosted_owner_is_authorized(
            &json!({ "agent": true }),
            Some(other)
        ));
        assert!(!existing_self_hosted_owner_is_authorized(
            &json!({ "agent": true }),
            None
        ));
    }

    #[test]
    fn lease_identity_cannot_override_runtime_token_identity() {
        let lease_runtime_id = Uuid::new_v4();
        let token_runtime_id = Uuid::new_v4();

        let (status, body) =
            resolve_registration_runtime_id(Some(lease_runtime_id), Some(token_runtime_id))
                .expect_err("a runtime-scoped token must not register another runtime's lease");
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert_eq!(
            body.0.message,
            "runtime token does not match the requested runtime lease"
        );
        assert_eq!(
            resolve_registration_runtime_id(Some(lease_runtime_id), Some(lease_runtime_id))
                .expect("matching identities should resolve"),
            Some(lease_runtime_id)
        );
    }

    #[test]
    fn scoped_runtime_token_is_bound_to_requested_lease_generation() {
        let lease_id = Uuid::new_v4();
        let stale_lease_id = Uuid::new_v4();

        ensure_runtime_token_lease_matches_request(true, Some(lease_id), Some(lease_id))
            .expect("matching lease generation should register");

        for (token_lease_id, requested_lease_id) in [
            (Some(stale_lease_id), Some(lease_id)),
            (Some(lease_id), None),
            (None, Some(lease_id)),
        ] {
            let (status, body) = ensure_runtime_token_lease_matches_request(
                true,
                token_lease_id,
                requested_lease_id,
            )
            .expect_err("scoped token and request must name the same lease");
            assert_eq!(status, StatusCode::UNAUTHORIZED);
            assert_eq!(
                body.0.message,
                "runtime token lease scope does not match requested runtime lease"
            );
        }

        ensure_runtime_token_lease_matches_request(false, None, Some(lease_id))
            .expect("service-role registration is authorized outside scoped token claims");
    }
}
