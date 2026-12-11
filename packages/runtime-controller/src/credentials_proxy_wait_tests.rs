//! While an inline completion, a chat title or a connection test waits for the
//! AI proxy, the proxy calls back into the controller for the credential. That
//! callback must find a free database connection, and a proxy that never
//! finishes its answer is given up on after `PROXY_ANSWER_TIMEOUT`.

use axum::routing::MethodRouter;

use super::*;
use crate::config::PgPool;
use crate::tests::{
    build_app_config, build_test_state, call_router, ensure_test_user,
    require_origin_test_pool_with_max_size, spawn_aborting, sql, test_origin_private_key,
    test_origin_public_key, with_shared_db_fixture, AbortingTask, SharedDbFixture,
};

/// Serves `answer` as the AI proxy, for as long as the returned task is kept,
/// and gives a state that sends its AI requests there.
async fn state_with_proxy(
    pool: PgPool,
    answer: MethodRouter,
) -> anyhow::Result<(AppState, AbortingTask<()>)> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let mut config = build_app_config(
        test_origin_private_key(),
        test_origin_public_key(),
        "proxy-wait",
    );
    config.proxy_base_url = Some(format!("http://{}", listener.local_addr()?));
    config.proxy_signing_secret = Some("proxy-wait-signing".to_string());
    let server = spawn_aborting(async move {
        axum::serve(listener, Router::new().route("/v1/responses", answer))
            .await
            .expect("serve the fake AI proxy");
    });
    Ok((build_test_state(pool, config), server))
}

/// The pool has one connection, as if every other one were busy. A request
/// that kept it while it waited would leave none for the callback.
#[tokio::test]
async fn the_proxys_callback_finds_the_only_connection_free() -> anyhow::Result<()> {
    let pool = require_origin_test_pool_with_max_size("AI proxy callback test", 1).await?;
    let user_id = Uuid::new_v4();
    let project_id = Uuid::new_v4();
    let credential_id = Uuid::new_v4();

    // Like the real proxy, this one cannot answer until a connection from the
    // controller's pool has served its callback.
    let callback_pool = pool.clone();
    let proxy = post(move || async move {
        match timeout(Duration::from_secs(5), callback_pool.get()).await {
            Ok(Ok(_connection)) => (
                StatusCode::OK,
                Json(json!({ "output_text": "Plan the launch" })),
            ),
            _ => (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "error": "no connection for the callback" })),
            ),
        }
    });
    let (state, _proxy) = state_with_proxy(pool.clone(), proxy).await?;
    let bearer = crate::auth::issue_controller_token(&state.config, &user_id)
        .map(|issued| format!("Bearer {}", issued.token))
        .map_err(|(status, error)| anyhow::anyhow!("{status}: {}", error.0.message))?;
    let app = router().with_state(state);

    let fixture = SharedDbFixture {
        projects: vec![project_id],
        ..Default::default()
    };
    let result = with_shared_db_fixture(fixture, async {
        ensure_test_user(&pool, &user_id).await?;
        sql(
            &pool,
            "insert into projects (id, owner_user_id, project_type, status)
             values ($1, $2, 'customer', 'active')",
            &[&project_id, &user_id],
        )
        .await?;
        sql(
            &pool,
            "insert into user_credentials (
                 id, user_id, kind, label, nonce_b64, ciphertext_b64, metadata, is_default
             ) values ($1, $2, 'openai_api_key', 'Own', 'fixture', 'fixture', '{}'::jsonb, true)",
            &[&credential_id, &user_id],
        )
        .await?;

        for (uri, body, field) in [
            (
                format!("/projects/{project_id}/editor/completions"),
                json!({ "path": "plan.md", "prefix": "Next: ", "suffix": "" }),
                "completion",
            ),
            (
                format!("/projects/{project_id}/conversation/title"),
                json!({ "message": "Help me plan the launch" }),
                "title",
            ),
            (
                format!("/me/credentials/{credential_id}/test"),
                json!({}),
                "output",
            ),
        ] {
            let (status, answer) =
                call_router(&app, Some(&bearer), "POST", uri.clone(), Some(body)).await?;
            anyhow::ensure!(
                status == StatusCode::OK && answer[field] == json!("Plan the launch"),
                "{uri}: {status} {answer}"
            );
        }
        Ok(())
    })
    .await;
    let user_cleanup = sql(&pool, "delete from auth.users where id = $1", &[&user_id]).await;
    result.and(user_cleanup.map(|_| ()))
}

/// This proxy starts its answer at once, adds a space every second and never
/// finishes, so a limit on the wait for the first byte, or on silence, would
/// not end the request. The clock is paused: the minute passes instantly.
#[tokio::test(start_paused = true)]
async fn an_answer_that_never_ends_is_given_up_on_after_the_limit() -> anyhow::Result<()> {
    // These calls never touch the database; an unconnected pool suffices.
    let manager = bb8_postgres::PostgresConnectionManager::new_from_stringlike(
        "postgres://postgres:postgres@127.0.0.1:1/postgres",
        crate::config::database_tls(),
    )?;
    let pool = bb8::Pool::builder().max_size(1).build_unchecked(manager);
    let (arrived_tx, arrived_rx) = std::sync::mpsc::channel();
    let proxy = post(move || async move {
        let _ = arrived_tx.send(());
        axum::body::Body::from_stream(futures_util::stream::unfold((), |()| async {
            tokio::time::sleep(Duration::from_secs(1)).await;
            Some((Ok::<_, std::convert::Infallible>(" "), ()))
        }))
    });
    let (state, _proxy) = state_with_proxy(pool, proxy).await?;
    // Holds the paused clock until the three requests have arrived, for the
    // reason given at `SilentProvider`.
    let arrived = tokio::task::spawn_blocking(move || {
        (0..3).all(|_| arrived_rx.recv_timeout(Duration::from_secs(10)).is_ok())
    });
    let project_id = Uuid::new_v4();
    let credential = EditorCompletionCredential {
        credential_id: Uuid::new_v4(),
        model: "fixture-model".to_string(),
        provider: PROVIDER_OPENAI.to_string(),
    };

    let started = tokio::time::Instant::now();
    let (completion, title, test) = timeout(2 * PROXY_ANSWER_TIMEOUT, async {
        tokio::join!(
            complete_editor_inline_via_proxy(
                &state,
                &project_id,
                &credential,
                "plan.md",
                None,
                "Next: ",
                "",
            ),
            generate_conversation_title_via_proxy(&state, &project_id, &credential, "Plan it"),
            probe_credential_via_proxy(&state, credential.credential_id, &credential.model),
        )
    })
    .await
    .expect("a request outlived its limit");
    let waited = started.elapsed();

    assert!(arrived.await?, "a request never reached the proxy");
    assert!(
        waited >= PROXY_ANSWER_TIMEOUT && waited < PROXY_ANSWER_TIMEOUT + Duration::from_secs(1),
        "the requests ended after {waited:?}"
    );
    assert!(completion.completion.is_none() && completion.error.is_some());
    assert!(title.title.is_none() && title.error.is_some());
    assert!(test.is_ok_and(|probe| !probe.ok && probe.output.is_some()));
    Ok(())
}
