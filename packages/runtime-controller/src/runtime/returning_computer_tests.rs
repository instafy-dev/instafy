//! Which computer comes back after its tokens ran out ([`super`]), as far as
//! that needs no database: each condition alone keeps it out, nothing else
//! reads an expired token, and one that brings nothing back is told only that
//! it expired. And when a registration says that its computer came back.
//! `revocation_tests.rs` tests the rest on the migrated database, and
//! `tests_idle_lease_poll.rs` what waits for a computer that came back.

use axum::body::{to_bytes, Body};
use axum::http::{HeaderMap, Request};
use tower::ServiceExt;

use super::*;
use crate::auth::authenticate_request;
use crate::projects::space_deleted;
use crate::runtime::access::SELF_HOSTED_ACCESS_CAPABILITY;
use crate::runtime::token::RUNTIME_TOKEN_GENERATION_CAPABILITY;
use crate::tests::{
    build_app_config, build_test_state, sign_test_claims, test_origin_private_key,
    test_origin_public_key,
};
use crate::tokens::decode_scoped_token;
use crate::{bad_request, forbidden, internal_error, not_found, unauthorized};

const NIGHT: i64 = 9 * 60 * 60;
const MONTH: i64 = 30 * 24 * 60 * 60;

/// The last runtime token of a person's own computer, run out a night before
/// `now`.
fn last_token(now: i64) -> AccessTokenClaims {
    let runtime_id = Uuid::new_v4().to_string();
    AccessTokenClaims {
        aud: runtime_id.clone(),
        sub: Uuid::new_v4().to_string(),
        project_id: Uuid::new_v4().to_string(),
        origin_id: None,
        runtime_id: Some(runtime_id),
        protocol: None,
        scopes: RUNTIME_TOKEN_REQUIRED_SCOPES
            .iter()
            .map(|scope| scope.to_string())
            .collect(),
        lease_id: None,
        runtime_generation: Some(Uuid::new_v4().to_string()),
        run_id: None,
        iat: now - NIGHT - 3600,
        exp: now - NIGHT,
        jti: Uuid::new_v4().to_string(),
        prefer_runtime: None,
        actor_label: None,
        browser_session_id: None,
    }
}

/// What the row of that computer says.
fn row_of(claims: &AccessTokenClaims) -> JsonValue {
    json!({
        (SELF_HOSTED_ACCESS_CAPABILITY): { "mode": "private", "ownerUserId": claims.sub },
        (RUNTIME_TOKEN_GENERATION_CAPABILITY): claims.runtime_generation,
        (RUNTIME_TOKEN_IDS_CAPABILITY): [claims.jti],
    })
}

fn assert_expired((status, body): (StatusCode, Json<ApiError>), message: &str) {
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(body.message, message);
}

#[test]
fn each_condition_alone_keeps_a_computer_out() {
    const NOW: i64 = 1_800_000_000;
    const SERVICE: Uuid = Uuid::from_u128(1);
    let lets_it_back = |claims: &AccessTokenClaims| token_lets_it_back(claims, Some(SERVICE), NOW);
    let tokens: [(&str, fn(&mut AccessTokenClaims)); 7] = [
        ("no runtime", |token| token.runtime_id = None),
        ("a lease", |token| token.lease_id = token.runtime_id.clone()),
        ("a scope short", |token| drop(token.scopes.pop())),
        ("no person", |token| token.sub = "runtime.service".into()),
        ("the service", |token| token.sub = SERVICE.to_string()),
        ("30 days and a second", |token| token.exp = NOW - MONTH - 1),
        ("still in its time", |token| token.exp = NOW + 1),
    ];
    for (condition, change) in tokens {
        let mut token = last_token(NOW);
        assert!(lets_it_back(&token));
        change(&mut token);
        assert!(!lets_it_back(&token), "{condition}");
    }
    let mut token = last_token(NOW);
    token.exp = NOW - MONTH;
    assert!(lets_it_back(&token), "30 days to the second");

    let another = || json!(Uuid::new_v4());
    let another_owner = json!({ "mode": "private", "ownerUserId": another() });
    let newer_tokens = json!([another(), another()]);
    let rows: [(&str, &str, Option<JsonValue>); 7] = [
        ("no owner", SELF_HOSTED_ACCESS_CAPABILITY, None),
        (
            "another owner",
            SELF_HOSTED_ACCESS_CAPABILITY,
            Some(another_owner),
        ),
        ("no generation", RUNTIME_TOKEN_GENERATION_CAPABILITY, None),
        (
            "a newer generation",
            RUNTIME_TOKEN_GENERATION_CAPABILITY,
            Some(another()),
        ),
        ("no ids", RUNTIME_TOKEN_IDS_CAPABILITY, None),
        (
            "only newer ids",
            RUNTIME_TOKEN_IDS_CAPABILITY,
            Some(newer_tokens),
        ),
        ("no list", RUNTIME_TOKEN_IDS_CAPABILITY, Some(another())),
    ];
    for (condition, key, value) in rows {
        let token = last_token(NOW);
        let mut row = row_of(&token);
        assert!(row_lets_it_back(&row, &token));
        let keys = row.as_object_mut().expect("a row");
        keys.remove(key);
        keys.extend(value.map(|value| (key.to_string(), value)));
        assert!(!row_lets_it_back(&row, &token), "{condition}");
    }
    token.sub = "runtime.service".into();
    assert!(!row_lets_it_back(&row_of(&token), &token), "no person");
}

#[test]
fn a_row_knows_the_last_token_and_the_one_handed_in_for_it() {
    let first = last_token(0);
    let mut row = row_of(&first);
    let (second, third) = (Uuid::new_v4(), Uuid::new_v4());
    let token = |id: Uuid| AccessTokenClaims {
        jti: id.to_string(),
        ..first.clone()
    };
    let known = |row: &JsonValue| {
        [&first, &token(second), &token(third)].map(|token| row_lets_it_back(row, token))
    };
    set_runtime_token_ids_capability(&mut row, Some(second), Some(&first));
    assert_eq!(known(&row), [true, true, false]);
    set_runtime_token_ids_capability(&mut row, Some(third), Some(&token(second)));
    assert_eq!(known(&row), [false, true, true]);
}

#[test]
fn a_computer_that_was_away_is_back_since_it_registers() {
    const NOW: i64 = 1_800_000_000;
    const EARLIER: i64 = NOW * 1000 - 60_000;
    let token = last_token(NOW);
    let row = |status: &str, silent_for: Option<i64>, back_since: JsonValue| {
        let mut capabilities = row_of(&token);
        capabilities[BACK_SINCE_CAPABILITY] = back_since;
        LockedRow {
            capabilities,
            status: status.to_string(),
            last_seen_at: silent_for.and_then(|age| DateTime::from_timestamp(NOW - age, 0)),
            now: DateTime::from_timestamp(NOW, 0).expect("a time"),
        }
    };
    let now = Some(NOW * 1000);
    for (status, silent_for, says, expected) in [
        ("ready", Some(91), json!(EARLIER), now),
        ("ready", Some(NIGHT), json!(null), now),
        // Whatever ends a silent computer says when it did so, and a message
        // to it unsets that.
        ("stopped", Some(5), json!(EARLIER), now),
        ("removed", Some(5), json!(null), now),
        ("requested", None, json!(null), now),
        // An ordinary renewal keeps what the row says.
        ("ready", Some(90), json!(EARLIER), Some(EARLIER)),
        ("running", Some(0), json!(EARLIER), Some(EARLIER)),
        ("draining", Some(30), json!(EARLIER), Some(EARLIER)),
        ("ready", Some(30), json!(null), None),
        ("ready", Some(30), json!("soon"), None),
    ] {
        let row = row(status, silent_for, says);
        assert_eq!(back_since(&row, &token), expected, "{row:?}");
    }

    let asleep = row("ready", Some(NIGHT), json!(EARLIER));
    let another = || Uuid::new_v4().to_string();
    let new_start = AccessTokenClaims {
        jti: another(),
        ..token.clone()
    };
    let after_a_stop = AccessTokenClaims {
        runtime_generation: Some(another()),
        ..token.clone()
    };
    let leased = AccessTokenClaims {
        lease_id: Some(another()),
        ..token.clone()
    };
    for (label, token) in [
        ("a new start", new_start),
        ("a generation its owner ended", after_a_stop),
        ("a leased machine", leased),
    ] {
        assert_eq!(back_since(&asleep, &token), None, "{label}");
    }

    // The lease reads the key that registration writes.
    let condition = waited_for_a_computer_just_back!("aj", "r");
    let key = format!("'{BACK_SINCE_CAPABILITY}'");
    assert_eq!(condition.matches(&key).count(), 2, "{condition}");
}

#[test]
fn only_its_silence_leaves_what_a_computer_never_started_waiting() {
    let computer = row_of(&last_token(1_800_000_000));
    assert!(fell_asleep(&computer, "heartbeat_timeout"));
    for reason in [
        "oom_killed",
        "queued_stall_recovery",
        "terminal_runtime_cleanup",
        "idle",
        "user_stop",
    ] {
        assert!(!fell_asleep(&computer, reason), "{reason}");
    }
    // A hosted machine has no token ids.
    assert!(!fell_asleep(&json!({ "agent": true }), "heartbeat_timeout"));
}

#[test]
fn the_machine_list_says_when_a_computer_came_back() {
    let with = |back_since: JsonValue| {
        let mut capabilities = json!({ "agent": true });
        capabilities[BACK_SINCE_CAPABILITY] = back_since;
        came_back_at(&capabilities)
    };
    assert_eq!(
        with(json!(1_800_000_000_000i64)),
        DateTime::from_timestamp(1_800_000_000, 0)
    );
    for wrong in [
        json!(null),
        json!("soon"),
        json!(1e300),
        json!([0]),
        json!(i64::MAX),
    ] {
        assert_eq!(with(wrong.clone()), None, "{wrong}");
    }
    assert_eq!(came_back_at(&json!({ "agent": true })), None);
}

#[test]
fn any_machine_leaves_a_computer_that_dispatch_or_the_lease_would() {
    let condition = asleep_or_just_back("r");
    for part in [
        format!("r.capabilities ? '{RUNTIME_TOKEN_IDS_CAPABILITY}'"),
        format!("'{DISPATCHABLE_RUNTIME_HEARTBEAT_MAX_AGE_SECONDS} seconds'"),
        format!("r.capabilities -> '{BACK_SINCE_CAPABILITY}'"),
        "'240 seconds'".to_string(),
    ] {
        assert!(condition.contains(&part), "{part} in {condition}");
    }
    // Its four minutes are those the lease holds work for.
    assert!(waited_for_a_computer_just_back!("aj", "r").contains("'240 seconds'"));
}

#[test]
fn only_three_failures_are_told() {
    let mut lost_access = forbidden("no longer a writer");
    lost_access.1.code = Some(RUNTIME_OWNER_ACCESS_REVOKED_CODE.to_string());
    for failure in [
        space_deleted(StatusCode::GONE),
        lost_access,
        internal_error("no database"),
    ] {
        let (status, message) = (failure.0, failure.1.message.clone());
        let told = answer(failure, unauthorized("access token expired"));
        assert_eq!((told.0, &told.1.message), (status, &message));
    }
    for failure in [
        bad_request("leaseId is required"),
        unauthorized("generation is no longer current"),
        forbidden("another person's"),
        not_found("no such space"),
    ] {
        let told = answer(failure, unauthorized("access token expired"));
        assert_expired(told, "access token expired");
    }
}

#[tokio::test]
async fn an_expired_token_is_read_only_to_come_back_on() {
    let config = build_app_config(
        test_origin_private_key(),
        test_origin_public_key(),
        "returning-computer-read",
    );
    let mut claims = last_token(Utc::now().timestamp());
    let expired = sign_test_claims(&claims);
    let comes_back_on = |token: &str| claims_to_come_back_on(&config, token).map(|it| it.jti);
    assert_eq!(comes_back_on(&expired), Some(claims.jti.clone()));

    claims.exp = Utc::now().timestamp() + 3600;
    let live = sign_test_claims(&claims);
    assert_eq!(comes_back_on(&live), None, "a token in its time");
    let (signed_part, _) = expired.rsplit_once('.').expect("a signature");
    let (_, signature) = live.rsplit_once('.').expect("a signature");
    let forged = format!("{signed_part}.{signature}");
    assert_eq!(comes_back_on(&forged), None, "another token's signature");

    let refusal = decode_scoped_token(&config, &expired, "runtime token");
    assert_expired(refusal.expect_err("refused"), "runtime token expired");
    let mut headers = HeaderMap::new();
    let bearer = format!("Bearer {expired}");
    headers.insert("authorization", bearer.parse().expect("a header"));
    let refusal = authenticate_request(&config, &headers).await;
    assert_expired(refusal.expect_err("refused"), "access token expired");
}

/// `/runtime/register` with a pool that never connects: what is refused before
/// the runtime's row is read is told what any expired token is, and the
/// computer's own request goes on to the database and fails there.
#[tokio::test]
async fn a_token_that_brings_nothing_back_is_told_only_that_it_expired() -> anyhow::Result<()> {
    let manager = bb8_postgres::PostgresConnectionManager::new_from_stringlike(
        "postgresql://ignored:ignored@127.0.0.1:1/postgres",
        crate::config::database_tls(),
    )?;
    let pool = bb8::Pool::builder()
        .max_size(1)
        .connection_timeout(std::time::Duration::from_millis(100))
        .build_unchecked(manager);
    let config = build_app_config(
        test_origin_private_key(),
        test_origin_public_key(),
        "returning-computer-register",
    );
    let app = crate::runtime::router().with_state(build_test_state(pool, config));
    let register = |claims: &AccessTokenClaims, changes: JsonValue| {
        let mut body = json!({ "projectId": claims.project_id, "provider": "self-hosted" });
        for (key, value) in changes.as_object().expect("changes to the body") {
            body[key] = value.clone();
        }
        let bearer = format!("Bearer {}", sign_test_claims(claims));
        let request = Request::post("/runtime/register")
            .header("authorization", bearer)
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()));
        let app = app.clone();
        async move {
            let response = app.oneshot(request?).await?;
            let status = response.status();
            let body = to_bytes(response.into_body(), usize::MAX).await?;
            anyhow::Ok((status, serde_json::from_slice::<JsonValue>(&body)?))
        }
    };

    let last = last_token(Utc::now().timestamp());
    let changed = |change: fn(&mut AccessTokenClaims)| {
        let mut claims = last.clone();
        change(&mut claims);
        claims
    };
    let git = changed(|token| token.scopes = vec!["git.read".to_string()]);
    let leased = changed(|token| token.lease_id = Some(Uuid::new_v4().to_string()));
    let too_old = changed(|token| token.exp -= MONTH);
    let expired = (
        StatusCode::UNAUTHORIZED,
        json!({ "message": "access token expired" }),
    );
    for (label, claims, body) in [
        ("another kind of token", &git, json!({})),
        ("a leased machine's token", &leased, json!({})),
        ("a token of last month", &too_old, json!({})),
        (
            "another space",
            &last,
            json!({ "projectId": Uuid::new_v4() }),
        ),
        ("no space", &last, json!({ "projectId": "none" })),
        (
            "another runtime",
            &last,
            json!({ "runtimeId": Uuid::new_v4() }),
        ),
        ("a lease", &last, json!({ "leaseId": Uuid::new_v4() })),
        ("a hosted provider", &last, json!({ "provider": "default" })),
    ] {
        assert_eq!(register(claims, body).await?, expired, "{label}");
    }
    for body in [json!({}), json!({ "runtimeId": last.runtime_id })] {
        let (status, body) = register(&last, body).await?;
        assert!(status.is_server_error(), "{status}: {body}");
    }
    Ok(())
}
