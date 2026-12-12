//! A person's own computer that comes back by itself after a sleep.
//!
//! Its agent and runtime tokens last an hour by default and are renewed only
//! while it is awake, so after a night both have run out.
//! `POST /runtime/register`, and nothing else, then still takes its last
//! runtime token, for one thing: renewing that computer's registration.
//!
//! - The token names a person, one runtime and no lease, holds the scopes a
//!   registration needs and ran out no more than
//!   [`COMES_BACK_WITHIN_SECONDS`] ago ([`claims_to_come_back_on`]).
//! - The runtime is that person's own, still on the token's generation, so
//!   whatever ends a computer ([`super::revocation`]) ends this too. And the
//!   token is the last one the controller gave it, or the one handed in for
//!   that last one, whose answer may have got lost ([`row_lets_it_back`]).
//!
//! Registration checks the rest as for a token in its time: the space and the
//! runtime of the request, and that the person may still write there.
//!
//! The work that waited for it starts only once it has been back for a while
//! ([`waited_for_a_computer_just_back`]).

use axum::http::StatusCode;
use axum::Json;
use chrono::{DateTime, Duration, Utc};
use jsonwebtoken::{decode, Algorithm, DecodingKey, Validation};
use runtime_contracts::AccessTokenClaims;
use serde_json::{json, Value as JsonValue};
use uuid::Uuid;

use super::access::self_hosted_owner_user_id;
use super::revocation::RUNTIME_OWNER_ACCESS_REVOKED_CODE;
use super::token::{ensure_runtime_generation_matches, RUNTIME_TOKEN_REQUIRED_SCOPES};
use crate::auth::claims_have_scopes;
use crate::config::AppConfig;
use crate::dispatch::DISPATCHABLE_RUNTIME_HEARTBEAT_MAX_AGE_SECONDS;
use crate::projects::SPACE_DELETED_CODE;
use crate::ApiError;

/// How long after its time a computer's last runtime token still brings it
/// back: 30 days, so a laptop closed for a holiday comes back by itself.
pub(super) const COMES_BACK_WITHIN_SECONDS: i64 = 30 * 24 * 60 * 60;

/// The ids (`jti`) of the last runtime token registration gave a runtime and
/// of the one handed in for it. No secrets, but the controller's own, like the
/// token generation next to them. Only a person's own computer has them.
pub(super) const RUNTIME_TOKEN_IDS_CAPABILITY: &str = "_instafyRuntimeTokenIds";

/// When a person's own computer came back, in milliseconds since 1970 by the
/// database's clock. The controller's own too: it is written as the computer
/// registers ([`back_since`]) or polls ([`super::touch_runtime_last_seen`]).
pub(super) const BACK_SINCE_CAPABILITY: &str = "_instafyBackSinceMs";

/// The claims of a runtime token whose time has run out, if the token itself
/// lets its computer come back. The runtime's row has the last word
/// ([`row_lets_it_back`]).
pub(super) fn claims_to_come_back_on(config: &AppConfig, token: &str) -> Option<AccessTokenClaims> {
    let now = Utc::now().timestamp();
    read_token_past_its_time(config, token)
        .filter(|claims| token_lets_it_back(claims, config.service_runtime_user_id, now))
}

/// Reads a rightly signed token whether or not its time has run out. For
/// [`claims_to_come_back_on`] alone: everywhere else an expired runtime token
/// is refused.
fn read_token_past_its_time(config: &AppConfig, token: &str) -> Option<AccessTokenClaims> {
    let key_pem = config
        .origin_token_public_key
        .as_ref()
        .or(config.origin_token_private_key.as_ref())?;
    let key = DecodingKey::from_ed_pem(key_pem.as_bytes()).ok()?;
    let mut validation = Validation::new(Algorithm::EdDSA);
    validation.validate_exp = false;
    validation.validate_aud = false;
    let token = decode::<AccessTokenClaims>(token, &key, &validation).ok()?;
    Some(token.claims)
}

fn token_lets_it_back(claims: &AccessTokenClaims, service: Option<Uuid>, now: i64) -> bool {
    let person = Uuid::parse_str(claims.sub.trim()).ok();
    person.is_some()
        && person != service
        && claims.runtime_id.is_some()
        && claims.lease_id.is_none()
        && claims_have_scopes(claims, RUNTIME_TOKEN_REQUIRED_SCOPES)
        && (0..=COMES_BACK_WITHIN_SECONDS).contains(&(now - claims.exp))
}

/// Whether the row of the runtime `claims` name lets its computer come back on
/// them. Only a private self-hosted runtime has an owner. Read the row under
/// its lock, so that nothing that ends the computer comes in between.
pub(super) fn row_lets_it_back(capabilities: &JsonValue, claims: &AccessTokenClaims) -> bool {
    let person = Uuid::parse_str(claims.sub.trim()).ok();
    person.is_some()
        && self_hosted_owner_user_id(capabilities) == person
        && matches!(
            ensure_runtime_generation_matches(capabilities, claims),
            Ok(Some(_))
        )
        && capabilities
            .get(RUNTIME_TOKEN_IDS_CAPABILITY)
            .and_then(JsonValue::as_array)
            .is_some_and(|ids| ids.iter().any(|id| id.as_str() == Some(&claims.jti)))
}

/// Keeps the ids of the runtime token a registration gives out and of the one
/// handed in for it, for [`row_lets_it_back`].
pub(super) fn set_runtime_token_ids_capability(
    capabilities: &mut JsonValue,
    given: Option<Uuid>,
    handed_in: Option<&AccessTokenClaims>,
) {
    let given = given.map(|id| id.to_string());
    let handed_in = handed_in.map(|claims| claims.jti.clone());
    let ids: Vec<String> = given.into_iter().chain(handed_in).collect();
    if let Some(map) = capabilities.as_object_mut() {
        map.insert(RUNTIME_TOKEN_IDS_CAPABILITY.to_string(), json!(ids));
    }
}

/// A runtime's row as registration locks it, with the database's time.
#[derive(Debug)]
pub(super) struct LockedRow {
    pub(super) capabilities: JsonValue,
    pub(super) status: String,
    pub(super) last_seen_at: Option<DateTime<Utc>>,
    pub(super) now: DateTime<Utc>,
}

/// The [`BACK_SINCE_CAPABILITY`] of the computer that registers on `claims`:
/// now if it was away, else what its `row` says. None for a new start, whose
/// token the row does not know, and for a leased machine.
pub(super) fn back_since(row: &LockedRow, claims: &AccessTokenClaims) -> Option<i64> {
    if claims.lease_id.is_some() || !row_lets_it_back(&row.capabilities, claims) {
        return None;
    }
    // One that was stopped for its silence, or asked to start, was away too.
    let live = matches!(row.status.as_str(), "ready" | "running" | "draining");
    let silence = Duration::seconds(DISPATCHABLE_RUNTIME_HEARTBEAT_MAX_AGE_SECONDS);
    let awake = live && row.last_seen_at.is_some_and(|at| row.now - at <= silence);
    if awake {
        row.capabilities.get(BACK_SINCE_CAPABILITY)?.as_i64()
    } else {
        Some(row.now.timestamp_millis())
    }
}

/// Whether the queued job `$job` was sent while the person's own computer
/// `$runtime` was away, and that has been back for less than four minutes: a
/// sleeping Mac wakes by itself for up to a minute, sometimes several times in
/// a row. What was sent up to 45 seconds before the controller heard from the
/// computer counts as sent since, as its agent first waits out the poll it fell
/// asleep in. Never a job that holds device grants, which has a minute to
/// start, nor by a time that is missing or wrong.
macro_rules! waited_for_a_computer_just_back {
    ($job:literal, $runtime:literal) => {
        concat!(
            "(",
            $job,
            ".grant_ids is null and case
                when jsonb_typeof(",
            $runtime,
            ".capabilities -> '_instafyBackSinceMs') = 'number'
                then (",
            $runtime,
            ".capabilities ->> '_instafyBackSinceMs')::numeric
                     between extract(epoch from greatest(
                                 coalesce(",
            $job,
            ".trigger_received_at, ",
            $job,
            ".created_at) + interval '45 seconds',
                                 statement_timestamp() - interval '240 seconds'
                             )) * 1000
                         and extract(epoch from statement_timestamp()) * 1000
                else false
              end)"
        )
    };
}
pub(crate) use waited_for_a_computer_just_back;

/// Whether a stop for `reason` is the heartbeat sweep's of a person's own
/// computer that fell asleep: what it never started waits for it unstamped,
/// however long it sleeps, as what was sent once it was away does.
pub(super) fn fell_asleep(capabilities: &JsonValue, reason: &str) -> bool {
    reason == "heartbeat_timeout" && capabilities.get(RUNTIME_TOKEN_IDS_CAPABILITY).is_some()
}

/// When a person's own computer came back, for the machine list.
pub(super) fn came_back_at(capabilities: &JsonValue) -> Option<DateTime<Utc>> {
    DateTime::from_timestamp_millis(capabilities.get(BACK_SINCE_CAPABILITY)?.as_i64()?)
}

/// Whether the runtime `runtime` is a person's own computer that is away, or
/// back for less than the four minutes of [`waited_for_a_computer_just_back`].
pub(crate) fn asleep_or_just_back(runtime: &str) -> String {
    format!(
        "({runtime}.capabilities ? '{RUNTIME_TOKEN_IDS_CAPABILITY}' and (
            coalesce({runtime}.last_seen_at < statement_timestamp()
                - interval '{DISPATCHABLE_RUNTIME_HEARTBEAT_MAX_AGE_SECONDS} seconds', true)
            or case when jsonb_typeof({runtime}.capabilities -> '{BACK_SINCE_CAPABILITY}') = 'number'
                then ({runtime}.capabilities ->> '{BACK_SINCE_CAPABILITY}')::numeric
                     between extract(epoch from statement_timestamp() - interval '240 seconds') * 1000
                         and extract(epoch from statement_timestamp()) * 1000
                else false
              end))"
    )
}

/// What a token past its time is told when its registration ends in `failure`:
/// `refusal`, as every expired token is, so that the answer gives nothing away.
/// Only a deleted space, on which the computer's agent ends itself, its
/// person's lost write access and the controller's own faults are told.
pub(super) fn answer(
    failure: (StatusCode, Json<ApiError>),
    refusal: (StatusCode, Json<ApiError>),
) -> (StatusCode, Json<ApiError>) {
    match failure.1.code.as_deref() {
        Some(SPACE_DELETED_CODE | RUNTIME_OWNER_ACCESS_REVOKED_CODE) => failure,
        _ if failure.0.is_server_error() => failure,
        _ => refusal,
    }
}

#[cfg(test)]
#[path = "returning_computer_tests.rs"]
mod tests;
