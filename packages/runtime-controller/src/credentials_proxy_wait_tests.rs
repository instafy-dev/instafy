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
    state_with_routes(pool, Router::new().route("/v1/responses", answer)).await
}

async fn state_with_routes(
    pool: PgPool,
    routes: Router,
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
        axum::serve(listener, routes)
            .await
            .expect("serve the fake AI proxy");
    });
    Ok((build_test_state(pool, config), server))
}

#[test]
fn support_probe_details_are_opt_in_and_never_include_upstream_data() {
    let mut headers = HeaderMap::new();
    let name = "x-instafy-support-probe-details";
    let failure = || Err(SupportProbeFailure::ProxyUnavailable);
    for value in [None, Some("true"), Some("1,1")] {
        if let Some(value) = value {
            headers.insert(name, value.parse().unwrap());
        }
        assert_eq!(
            support_probe_reply(support_probe_details(&headers), failure()),
            json!({"ok":false})
        );
    }
    headers.insert(name, "1".parse().unwrap());
    let details = support_probe_details(&headers);
    assert_eq!(support_probe_reply(details, Ok(())), json!({"ok":true}));
    for (failure, reason) in [
        (SupportProbeFailure::ProxyUnavailable, "proxyUnavailable"),
        (SupportProbeFailure::ConnectionChanged, "connectionChanged"),
    ] {
        assert_eq!(
            support_probe_reply(details, Err(failure)),
            json!({"ok":false,"reason":reason})
        );
    }
    let completed = json!({
        "status":"completed", "model":"gpt-6.3-astra", "reasoning":{"effort":"xhigh"},
        "output":[{"type":"message","role":"assistant",
                   "content":[{"type":"output_text","text":"OK"}]}]
    });
    assert!(check_support_answer(&completed).is_ok());
    for (field, value, reason) in [
        ("/status", json!("failed"), "responseFailed"),
        ("/status", json!("incomplete"), "invalidResponse"),
        ("/model", json!("private provider model"), "modelMismatch"),
        ("/reasoning", JsonValue::Null, "effortMismatch"),
        ("/reasoning/effort", json!("high"), "effortMismatch"),
        (
            "/output/0/content/0/type",
            json!("refusal"),
            "responseMismatch",
        ),
        (
            "/output/0/content/0/text",
            json!("private reply"),
            "responseMismatch",
        ),
    ] {
        let mut answer = completed.clone();
        *answer.pointer_mut(field).unwrap() = value;
        assert_eq!(
            support_probe_reply(details, check_support_answer(&answer)),
            json!({"ok":false,"reason":reason})
        );
    }
    let mut error = completed;
    error["error"] = json!({"code":"upstream_credential_refresh_failed","message":"private reply"});
    assert_eq!(
        support_probe_reply(details, check_support_answer(&error)),
        json!({"ok":false,"reason":"responseFailed"})
    );
    headers.append(name, "1".parse().unwrap());
    assert_eq!(
        support_probe_reply(support_probe_details(&headers), failure()),
        json!({"ok":false})
    );
}

#[test]
fn support_errors_require_an_exact_status_and_allowlisted_code() {
    let check = |status, body: &[u8], reason| {
        assert_eq!(
            support_probe_reply(true, Err(support_request_failure(status, body))),
            json!({"ok":false,"reason":reason})
        );
        assert_eq!(
            support_probe_reply(false, Err(support_request_failure(status, body))),
            json!({"ok":false})
        );
    };
    for (status, code, reason) in [
        (308, "upstream_transport_error", "requestFailed"),
        (400, "upstream_http_error", "requestRejected"),
        (401, "unknown", "authorizationFailed"),
        (402, "upstream_insufficient_quota", "quotaUnavailable"),
        (403, "unknown", "authorizationFailed"),
        (404, "upstream_http_error", "endpointOrModelUnavailable"),
        (408, "unknown", "requestTimeout"),
        (
            424,
            "upstream_credential_refresh_failed",
            "credentialRenewalFailed",
        ),
        (424, "upstream_configuration_error", "dependencyFailed"),
        (424, "upstream_transport_error", "dependencyFailed"),
        (429, "unknown", "rateLimited"),
        (499, "upstream_transport_error", "requestRejected"),
        (500, "upstream_transport_error", "serviceFailed"),
        (502, "upstream_transport_error", "transportFailed"),
        (502, "upstream_stream_error", "providerFailed"),
        (502, "upstream_http_error", "providerFailed"),
        (502, "upstream_invalid_response", "invalidProviderResponse"),
        (
            502,
            "upstream_response_too_large",
            "invalidProviderResponse",
        ),
        (502, "upstream_credential_refresh_failed", "gatewayFailed"),
        (503, "upstream_http_error", "serviceUnavailable"),
        (504, "upstream_timeout", "requestTimeout"),
        (599, "upstream_transport_error", "serviceFailed"),
        (600, "upstream_transport_error", "requestFailed"),
        (0, "upstream_credential_refresh_failed", "requestFailed"),
    ] {
        let body = json!({"error":{
            "code":code,"message":"private provider detail","type":"upstream_error","retryable":false
        }})
        .to_string();
        check(status, body.as_bytes(), reason);
    }
    for bad in [
        "invalid JSON",
        r#"{"code":"upstream_transport_error"}"#,
        r#"{"error":{"code":true}}"#,
        r#"[{"code":"upstream_transport_error"}]"#,
        r#"{"error":["upstream_transport_error"]}"#,
        r#"{"error":{"message":"upstream_transport_error"}}"#,
        r#"{"error":{"code":"upstream_transport_error "}}"#,
        r#"{"error":{"code":"private","code":"upstream_transport_error"}}"#,
        r#"{"error":{"code":"private"},"error":{"code":"upstream_transport_error"}}"#,
    ] {
        check(502, bad.as_bytes(), "gatewayFailed");
        check(424, bad.as_bytes(), "dependencyFailed");
    }
}

#[tokio::test]
async fn support_subscription_probe_is_private_and_never_uses_another_login() -> anyhow::Result<()>
{
    use jsonwebtoken::{decode, Algorithm, DecodingKey, Validation};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};

    let pool = require_origin_test_pool_with_max_size("Support subscription probe", 1).await?;
    let owner = Uuid::new_v4();
    let login = Uuid::new_v4();
    let active = json!({
        "status": "ok", "backend": "remote_dynamic", "requiresCredential": true,
        "controllerIntegration": true, "authenticationRequired": true
    });
    let integrated = Arc::new(Mutex::new(active.clone()));
    let health = integrated.clone();
    let answer = Arc::new(Mutex::new((StatusCode::OK, JsonValue::Null)));
    let reply = answer.clone();
    let change_default = Arc::new(AtomicBool::new(false));
    let during_probe = change_default.clone();
    let (sent, received) = std::sync::mpsc::channel();
    let callback_pool = pool.clone();
    let routes = Router::new()
        .route(
            "/healthz",
            get(move || async move { Json(health.lock().unwrap().clone()) }),
        )
        .route(
            "/v1/responses",
            post(
                move |headers: HeaderMap, Json(body): Json<JsonValue>| async move {
                    assert!(!headers.contains_key("x-instafy-support-probe-details"));
                    let mut validation = Validation::new(Algorithm::HS256);
                    validation.set_audience(&["proxy"]);
                    let claims = decode::<JsonValue>(
                        headers["authorization"]
                            .to_str()
                            .unwrap()
                            .strip_prefix("Bearer ")
                            .unwrap(),
                        &DecodingKey::from_secret(b"proxy-wait-signing"),
                        &validation,
                    )
                    .unwrap()
                    .claims;
                    sent.send((claims, body)).unwrap();
                    // The real proxy leases the credential from the controller.
                    let slot = timeout(Duration::from_secs(5), callback_pool.get())
                        .await
                        .unwrap()
                        .unwrap();
                    if during_probe.swap(false, Ordering::SeqCst) {
                        slot.execute(
                            "update user_credentials set is_default=false where id=$1",
                            &[&login],
                        )
                        .await
                        .unwrap();
                    }
                    let (status, payload) = reply.lock().unwrap().clone();
                    (status, Json(payload))
                },
            ),
        );
    let (state, _server) = state_with_routes(pool.clone(), routes).await?;
    let bearer = |id| {
        crate::auth::issue_controller_token(&state.config, &id)
            .map(|issued| format!("Bearer {}", issued.token))
            .map_err(|(_, error)| anyhow::anyhow!(error.0.message))
    };
    let mine = bearer(owner)?;
    let other = bearer(Uuid::new_v4())?;
    let app = router().with_state(state);
    let uri = |id| format!("/me/credentials/{id}/test-support-subscription");
    let probe = || call_router(&app, Some(&mine), "POST", uri(login), None);
    let detailed = app.clone().layer(axum::middleware::map_request(
        |mut req: axum::extract::Request| async move {
            req.headers_mut()
                .insert("x-instafy-support-probe-details", "1".parse().unwrap());
            req
        },
    ));
    ensure_test_user(&pool, &owner).await?;
    let outcome = async {
        sql(
            &pool,
            "insert into user_credentials (id,user_id,kind,nonce_b64,ciphertext_b64,is_default)
             values ($1,$2,'codex_auth_json','fixture','fixture',true)",
            &[&login, &owner],
        ).await?;
        let success = json!({
            "status": "completed", "error": null, "model": "gpt-6.3-astra",
            "reasoning": {"effort": "xhigh"},
            "output": [{"type": "message", "role": "assistant",
                        "content": [{"type": "output_text", "text": "OK"}]}]
        });
        *answer.lock().unwrap() = (StatusCode::OK, success.clone());
        anyhow::ensure!(
            probe().await? == (StatusCode::OK, json!({"ok": true})),
            "Support probe must verify access"
        );
        let (claims, body) = received.try_recv()?;
        anyhow::ensure!(
            claims["credential_id"] == json!(login) && claims.get("run_id").is_none()
                && claims.get("job_id").is_none() && claims["native_web_search"] == false
        );
        anyhow::ensure!(body == json!({
            "model": "gpt-6.3-astra", "reasoning": {"effort": "xhigh"},
            "stream": false, "tool_choice": "none",
            "input": [{"type": "message", "role": "user",
                       "content": [{"type": "input_text", "text": CREDENTIAL_PROBE_PROMPT}]}]
        }));

        for (status, pointer, value) in [
            (StatusCode::FORBIDDEN, "/status", json!("completed")),
            (StatusCode::OK, "/status", json!("failed")),
            (StatusCode::OK, "/error", json!({"message": "provider error"})),
            (StatusCode::OK, "/model", json!("different-model")),
            (StatusCode::OK, "/reasoning", JsonValue::Null),
            (StatusCode::OK, "/reasoning/effort", json!("low")),
            (StatusCode::OK, "/output/0/content/0/type", json!("refusal")),
            (StatusCode::OK, "/output/0/content/0/text", json!("private provider detail")),
        ] {
            let mut payload = success.clone();
            *payload.pointer_mut(pointer).unwrap() = value;
            *answer.lock().unwrap() = (status, payload);
            anyhow::ensure!(probe().await? == (StatusCode::OK, json!({"ok": false})));
            received.try_recv()?;
        }
        for field in ["controllerIntegration", "authenticationRequired", "requiresCredential", "backend"] {
            let mut invalid = active.clone();
            invalid[field] = if field == "backend" { json!("remote_static") } else { json!(false) };
            *integrated.lock().unwrap() = invalid;
            anyhow::ensure!(probe().await? == (StatusCode::OK, json!({"ok": false})));
        }
        anyhow::ensure!(
            call_router(&detailed, Some(&mine), "POST", uri(login), None).await?
                == (StatusCode::OK, json!({"ok":false,"reason":"proxyUnavailable"}))
        );
        anyhow::ensure!(received.try_recv().is_err());
        // A proxy can be configured with a static key yet refuse every
        // platform request. A personal credential claim must still be leased.
        let strict = json!({
            "status":"ok","backend":"remote_static","requiresCredential":false,
            "controllerIntegration":true,"authenticationRequired":true,
            "credentialClaimRequired":true,"credentialLeaseProtocol":1,
            "platformLane":{"servedBy":"refused","sessionTokensRefused":true,
                "staticCredentialKind":null,"pinnedModel":null}
        });
        *answer.lock().unwrap() = (StatusCode::OK, success.clone());
        *integrated.lock().unwrap() = strict.clone();
        anyhow::ensure!(
            probe().await? == (StatusCode::OK, json!({"ok": true})),
            "an authenticated proxy refusing platform credentials must probe the personal login"
        );
        let (strict_claims, strict_body) = received.try_recv()?;
        anyhow::ensure!(strict_claims["credential_id"] == json!(login)
            && strict_claims.get("run_id").is_none() && strict_body == body);
        for (pointer, value) in [
            ("/backend", json!("unknown")),
            ("/controllerIntegration", json!(false)),
            ("/authenticationRequired", json!(false)),
            ("/requiresCredential", json!(true)),
            ("/credentialClaimRequired", json!(false)),
            ("/credentialLeaseProtocol", json!(2)),
            ("/platformLane/servedBy", json!("static")),
            ("/platformLane/servedBy", json!("controller_lease")),
            ("/platformLane/sessionTokensRefused", json!(false)),
            ("/platformLane/staticCredentialKind", json!("api_key")),
            ("/platformLane/pinnedModel", json!("another-model")),
            ("/platformLane", json!({"servedBy":"refused","sessionTokensRefused":true})),
        ] {
            let mut invalid = strict.clone();
            *invalid.pointer_mut(pointer).unwrap() = value;
            *integrated.lock().unwrap() = invalid;
            anyhow::ensure!(probe().await? == (StatusCode::OK, json!({"ok": false})));
            anyhow::ensure!(received.try_recv().is_err(), "unexpected inference for {pointer}");
        }
        *integrated.lock().unwrap() = active;
        *answer.lock().unwrap() = (StatusCode::FORBIDDEN, json!({"error":"private detail"}));
        anyhow::ensure!(
            call_router(&detailed, Some(&mine), "POST", uri(login), None).await?
                == (StatusCode::OK, json!({"ok":false,"reason":"authorizationFailed"}))
        );
        let (detail_claims, detail_body) = received.try_recv()?;
        anyhow::ensure!(detail_claims["credential_id"] == json!(login) && detail_body == body);
        for (status, code, padding, reason) in [
            (StatusCode::FAILED_DEPENDENCY, "upstream_credential_refresh_failed", 0, "credentialRenewalFailed"),
            (StatusCode::BAD_GATEWAY, "upstream_transport_error", 0, "transportFailed"),
            (StatusCode::BAD_GATEWAY, "upstream_transport_error", 4096, "gatewayFailed"),
        ] {
            *answer.lock().unwrap() = (status, json!({"error":{"code":code,"message":"x".repeat(padding)}}));
            anyhow::ensure!(call_router(&detailed, Some(&mine), "POST", uri(login), None).await?
                == (StatusCode::OK, json!({"ok":false,"reason":reason})));
            received.try_recv()?;
            anyhow::ensure!(probe().await? == (StatusCode::OK, json!({"ok":false})));
            received.try_recv()?;
            anyhow::ensure!(received.try_recv().is_err(), "unexpected retry");
        }
        for auth in [None, Some(other.as_str()), Some("Bearer service-role-token")] {
            let (status, error) = call_router(&app, auth, "POST", uri(login), None).await?;
            anyhow::ensure!(status.is_client_error());
            anyhow::ensure!(call_router(&detailed, auth, "POST", uri(login), None).await? == (status, error));
        }
        for id in [Uuid::nil(), crate::config::managed_ai_credential_id()] {
            let (status, _) = call_router(&app, Some(&mine), "POST", uri(id), None).await?;
            anyhow::ensure!(status.is_client_error());
        }
        let custom = json!({"input": "arbitrary", "model": "other"});
        let (status, _) = call_router(&detailed, Some(&mine), "POST", uri(login), Some(custom.clone())).await?;
        anyhow::ensure!(status == StatusCode::BAD_REQUEST);
        let (status, _) = call_router(&app, Some(&mine), "POST", uri(login), Some(custom)).await?;
        anyhow::ensure!(status == StatusCode::BAD_REQUEST);
        *answer.lock().unwrap() = (StatusCode::OK, success);
        change_default.store(true, Ordering::SeqCst);
        anyhow::ensure!(
            call_router(&detailed, Some(&mine), "POST", uri(login), None).await?
                == (StatusCode::OK, json!({"ok":false,"reason":"connectionChanged"}))
        );
        received.try_recv()?;
        sql(&pool, "update user_credentials set is_default=true where id=$1", &[&login]).await?;
        for change in [
            "kind='openai_api_key'",
            "kind='codex_auth_json',is_default=false",
            "is_default=true,limit_resets_at=now()+interval '1 hour'",
            "limit_resets_at=null,subscription_usage=jsonb_build_object('windows',
                jsonb_build_array(jsonb_build_object('usedPercent',100,'resetAt',extract(epoch from now())+3600)))",
            "subscription_usage=null,revoked_at=now()",
        ] {
            let update = format!("update user_credentials set {change} where id=$1");
            sql(&pool, &update, &[&login]).await?;
            let rejected = probe().await?;
            anyhow::ensure!(rejected.0.is_client_error());
            anyhow::ensure!(call_router(&detailed, Some(&mine), "POST", uri(login), None).await? == rejected);
        }
        anyhow::ensure!(received.try_recv().is_err(), "unexpected proxy request");
        Ok(())
    }.await;
    sql(&pool, "delete from auth.users where id=$1", &[&owner]).await?;
    outcome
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
