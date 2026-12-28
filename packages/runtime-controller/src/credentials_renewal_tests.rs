//! ChatGPT takes a refresh token once, and its answer brings the next one. So
//! a renewal is finished and stored even if the request that asked for the
//! login is cut, and it has to end by itself: nobody may be left to end it.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use axum::routing::MethodRouter;
use tokio::sync::Notify;

use super::claude_material_tests::EnvVarGuard;
use super::*;
use crate::config::CredentialEncryptionKey;
use crate::credential_keys::CredentialKeyRing;
use crate::tests::{
    build_app_config, build_test_state, call_router, ensure_test_user, require_origin_test_pool,
    spawn_aborting, sql, sql_one, test_origin_private_key, test_origin_public_key, AbortingTask,
};

/// Sends renewals to `answer` instead of ChatGPT, for as long as both returned
/// guards are kept.
async fn renew_at(answer: MethodRouter) -> anyhow::Result<(EnvVarGuard, AbortingTask<()>)> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let url = format!("http://{}/oauth/token", listener.local_addr()?);
    let server = spawn_aborting(async move {
        axum::serve(listener, Router::new().route("/oauth/token", answer))
            .await
            .expect("serve the stand-in for ChatGPT");
    });
    let refresh_url = EnvVarGuard::set(CODEX_REFRESH_TOKEN_URL_OVERRIDE_ENV_VAR, &url);
    Ok((refresh_url, server))
}

fn test_config() -> crate::AppConfig {
    build_app_config(
        test_origin_private_key(),
        test_origin_public_key(),
        "credentials-renewal",
    )
}

#[tokio::test]
async fn a_renewed_login_is_kept_though_its_request_is_cut() -> anyhow::Result<()> {
    let pool = require_origin_test_pool("a login renewal whose request is cut").await?;
    let used = Arc::new(Notify::new());
    let answer = Arc::new(Notify::new());
    let (token_used, may_answer) = (used.clone(), answer.clone());
    let unused = Arc::new(AtomicBool::new(true));
    let _chatgpt = renew_at(post(move |Json(request): Json<JsonValue>| async move {
        if request["refresh_token"] != json!("first") || !unused.swap(false, Ordering::SeqCst) {
            let error = json!({ "message": "Your refresh token has already been used." });
            return (StatusCode::UNAUTHORIZED, Json(json!({ "error": error })));
        }
        token_used.notify_one();
        may_answer.notified().await;
        let renewed = json!({ "access_token": "renewed", "refresh_token": "second" });
        (StatusCode::OK, Json(renewed))
    }))
    .await?;

    let user_id = Uuid::new_v4();
    let credential_id = Uuid::new_v4();
    ensure_test_user(&pool, &user_id).await?;
    let keys: CredentialKeyRing =
        CredentialEncryptionKey::for_test(&format!("login renewal {user_id}")).into();
    // It does not say when it ends or was last renewed, so a renewal is due.
    let login = json!({ "tokens": { "access_token": "old", "refresh_token": "first" } });
    let (nonce, ciphertext) = keys.seal(&serde_json::to_vec(&login)?)?;
    sql(
        &pool,
        "insert into user_credentials (id, user_id, kind, nonce_b64, ciphertext_b64)
         values ($1, $2, 'codex_auth_json', $3, $4)",
        &[&credential_id, &user_id, &nonce, &ciphertext],
    )
    .await?;
    let mut config = test_config();
    config.credential_keys = Some(keys.clone());
    let app = router().with_state(build_test_state(pool.clone(), config));
    let lease = || {
        call_router(
            &app,
            Some("Bearer credential-lease"),
            "GET",
            format!("/internal/credentials/{credential_id}"),
            None,
        )
    };

    // What axum does with a request whose client has gone: it drops it.
    tokio::select! {
        answer = lease() => anyhow::bail!("answered before ChatGPT did: {answer:?}"),
        () = used.notified() => {}
    }
    // The renewal goes on and holds up no message: the job of a message takes
    // this lock on the login it names.
    let key_share = "select 1 from user_credentials where id = $1 for key share nowait";
    sql(&pool, key_share, &[&credential_id]).await?;
    answer.notify_one();

    let (status, body) = lease().await?;
    let stored = "select array[nonce_b64, ciphertext_b64] from user_credentials where id = $1";
    let stored: Vec<String> = sql_one(&pool, stored, &[&credential_id]).await?;
    let stored: JsonValue = serde_json::from_slice(&keys.open(&stored[0], &stored[1])?)?;
    sql(&pool, "delete from auth.users where id = $1", &[&user_id]).await?;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["accessToken"], json!("renewed"));
    assert_eq!(stored["tokens"]["refresh_token"], json!("second"));
    Ok(())
}

fn renewal_state() -> anyhow::Result<AppState> {
    // The request to ChatGPT never touches the database; an unconnected pool
    // suffices.
    let manager = bb8_postgres::PostgresConnectionManager::new_from_stringlike(
        "postgres://postgres:postgres@127.0.0.1:1/postgres",
        crate::config::database_tls(),
    )?;
    let pool = bb8::Pool::builder().max_size(1).build_unchecked(manager);
    Ok(build_test_state(pool, test_config()))
}

#[tokio::test]
async fn a_login_refusal_and_an_outage_have_distinct_safe_answers() -> anyhow::Result<()> {
    let state = renewal_state()?;
    let login = json!({ "tokens": { "access_token": "old", "refresh_token": "first" } });
    let reconnect = StatusCode::FAILED_DEPENDENCY;
    let retry = StatusCode::SERVICE_UNAVAILABLE;
    for (http, mut answer, expected) in [
        (400, json!({"error":"invalid_grant"}), reconnect),
        (401, json!({"code":"refresh_token_expired"}), reconnect),
        (
            403,
            json!({"error":{"code":"refresh_token_reused"}}),
            reconnect,
        ),
        (400, json!({"error":"temporarily_unavailable"}), retry),
        (401, json!({"error":"server_error"}), retry),
        (403, json!({"error":"gateway"}), retry),
        (429, json!({"error":"invalid_grant"}), retry),
        (502, json!({}), retry),
        (200, json!({}), retry),
    ] {
        answer["error_description"] = json!("private echo");
        let status = StatusCode::from_u16(http)?;
        let _chatgpt = renew_at(post(move || async move { (status, Json(answer)) })).await?;
        for forced in [false, true] {
            let (status, Json(body)) =
                maybe_refresh_codex_oauth_access_token(&state, &login, forced)
                    .await
                    .expect_err("no new access token");
            assert_eq!(status, expected, "login HTTP {http}, forced={forced}");
            assert!(!body.message.contains("private echo"));
        }
    }
    Ok(())
}

/// ChatGPT starts this answer at once, adds a space every second and never
/// finishes. The clock is paused: the wait passes instantly.
#[tokio::test(start_paused = true)]
async fn a_renewal_whose_answer_never_ends_is_given_up_on() -> anyhow::Result<()> {
    let (arrived_tx, arrived_rx) = std::sync::mpsc::channel();
    let _chatgpt = renew_at(post(move || async move {
        let _ = arrived_tx.send(());
        axum::body::Body::from_stream(futures_util::stream::unfold((), |()| async {
            tokio::time::sleep(Duration::from_secs(1)).await;
            Some((Ok::<_, std::convert::Infallible>(" "), ()))
        }))
    }))
    .await?;
    // Holds the paused clock until the request has arrived, for the reason
    // given at `SilentProvider`.
    let arrived = tokio::task::spawn_blocking(move || {
        arrived_rx.recv_timeout(Duration::from_secs(10)).is_ok()
    });
    let state = renewal_state()?;
    let renewal = timeout(
        Duration::from_secs(120),
        request_codex_oauth_refresh(&state, "first"),
    )
    .await
    .expect("the renewal outlived its limit");
    assert!(arrived.await?, "the renewal never reached ChatGPT");
    assert!(matches!(renewal, Err(CodexRenewalFailure::NoAnswer)));
    Ok(())
}
