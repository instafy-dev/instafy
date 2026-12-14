use super::*;

const ASTRA: &str = "gpt-6.3-astra";
const RESPONSES: &str = "/v1/responses";

fn token(overrides: Value) -> String {
    let now = chrono::Utc::now().timestamp();
    let mut claims = json!({
        "aud":"proxy-support-subscription", "iss":"runtime-controller",
        "project_id":"11111111-1111-4111-8111-111111111111",
        "runtime_id":"22222222-2222-4222-8222-222222222222",
        "job_id":"33333333-3333-4333-8333-333333333333",
        "run_id":RUN_ID, "credential_id":BYO_CHATGPT_CREDENTIAL_ID,
        "lease_attempt":1, "iat":now, "exp":now+300,
    });
    claims
        .as_object_mut()
        .unwrap()
        .extend(overrides.as_object().unwrap().clone());
    encode(
        &Header::new(Algorithm::HS256),
        &claims,
        &EncodingKey::from_secret(SIGNING_SECRET.as_bytes()),
    )
    .unwrap()
}

fn expire_login(upstream: &UpstreamStub) {
    answer_next(
        upstream,
        [(
            StatusCode::UNAUTHORIZED,
            json!({
                "error":{"message":"Your authentication token has expired.","code":"token_expired"}
            }),
        )],
    );
}

fn request() -> Value {
    json!({"model":ASTRA, "input":CHAT_PROMPT,"stream":false,"reasoning":{"effort":"xhigh"}})
}

#[tokio::test]
#[serial]
async fn requires_a_live_bound_controller_grant_before_leasing() -> Result<()> {
    let (addr, controller, upstream, _env, _guards) =
        spawn_static_stack(Some(PINNED_MODEL)).await?;
    let now = chrono::Utc::now().timestamp();
    for invalid in [
        json!({"iss":"other"}),
        json!({"native_web_search":true}),
        json!({"credential_id":null}),
        json!({"credential_id":MANAGED_AI_CREDENTIAL_ID.to_uppercase()}),
        json!({"credential_id":uuid::Uuid::nil()}),
        json!({"run_id":"not a uuid"}),
        json!({"runtime_id":null}),
        json!({"project_id":uuid::Uuid::nil()}),
        json!({"job_id":null}),
        json!({"lease_attempt":0}),
        json!({"lease_attempt":2147483648_i64}),
        json!({"iat":null}),
        json!({"iat":now+200}),
        json!({"exp":now-1,"iat":now-100}),
    ] {
        let (status, _) =
            post_through_proxy(addr, &token(invalid.clone()), RESPONSES, request()).await?;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{invalid}");
    }
    assert!(controller.leases.lock().unwrap().is_empty());
    assert!(upstream_bodies_since(&upstream, 0).is_empty());
    Ok(())
}

#[tokio::test]
#[serial]
async fn refuses_other_models_efforts_and_endpoints_before_any_lease() -> Result<()> {
    let (addr, controller, upstream, _env, _guards) =
        spawn_static_stack(Some(PINNED_MODEL)).await?;
    let token = token(json!({}));
    for changes in [
        json!({"model":"gpt-6-sol"}),
        json!({"model":null}),
        json!({"reasoning":null}),
        json!({"reasoning":{"effort":"disabled"}}),
        json!({"reasoning":{"effort":"max"}}),
        json!({"reasoning":{"effort":"high"}}),
        json!({"reasoning_effort":"low"}),
    ] {
        let mut body = request();
        body.as_object_mut()
            .unwrap()
            .extend(changes.as_object().unwrap().clone());
        let (status, _) = post_through_proxy(addr, &token, RESPONSES, body).await?;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{changes}");
    }
    for path in [
        "/v1/chat/completions",
        "/v1/audio/speech",
        "/v1/audio/transcriptions",
        "/v1/alpha/search",
    ] {
        let (status, _) = post_through_proxy(addr, &token, path, request()).await?;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{path}");
    }
    assert!(controller.leases.lock().unwrap().is_empty());
    assert!(upstream_bodies_since(&upstream, 0).is_empty());
    Ok(())
}

#[tokio::test]
#[serial]
async fn only_the_signed_chatgpt_credential_can_serve_astra_even_with_static_credentials()
-> Result<()> {
    let (addr, controller, upstream, _env, _guards) =
        spawn_static_stack(Some(PINNED_MODEL)).await?;
    for id in [BYO_CREDENTIAL_ID, "77777777-7777-4777-8777-777777777777"] {
        let (status, _) = post_through_proxy(
            addr,
            &token(json!({"credential_id":id})),
            RESPONSES,
            request(),
        )
        .await?;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }
    let signed = token(json!({}));
    controller
        .persistent
        .lock()
        .unwrap()
        .lease_overrides
        .extend([
            json!({"defaultModel":ASTRA,"provider":null}),
            json!({"defaultModel":ASTRA}),
        ]);
    expire_login(&upstream);
    let (client_tools, all_tools) = client_and_hosted_tools();
    let mut payload = request();
    payload["tools"] = all_tools;
    let (status, text) = post_through_proxy(addr, &signed, RESPONSES, payload).await?;
    assert_eq!(status, StatusCode::OK, "{text}");
    let sent = upstream_bodies_since(&upstream, 0);
    assert_eq!(sent.len(), 2);
    for body in sent {
        assert_eq!(body["model"], ASTRA);
        assert_eq!(body["tools"], client_tools);
        assert_eq!(body["reasoning"]["effort"], "xhigh");
    }
    // A cached login must not outlive the controller's decision.
    controller
        .persistent
        .lock()
        .unwrap()
        .lease_overrides
        .push_back(json!({"leaseExpiresInSeconds":0}));
    let (status, _) = post_through_proxy(addr, &signed, RESPONSES, request()).await?;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(upstream_bodies_since(&upstream, 0).len(), 2);
    let leases = controller.leases.lock().unwrap();
    assert_eq!(leases.len(), 5);
    assert!(leases.iter().all(|(id, _)| id != MANAGED_AI_CREDENTIAL_ID));
    Ok(())
}

#[tokio::test]
#[serial]
async fn checks_the_actual_credential_again_on_renewal() -> Result<()> {
    for changed in [
        json!({"credentialId":BYO_CREDENTIAL_ID}),
        json!({"credentialId":null}),
        json!({"pinnedModel":ASTRA}),
        json!({"provider":"deepseek"}),
        json!({"kind":"openai_api_key","openaiApiKey":BYO_STUB_KEY}),
        json!({"accountId":"other-account"}),
    ] {
        let (addr, controller, upstream, _env, _guards) =
            spawn_managed_stack(Some(MANAGED_STUB_KEY), Some(PINNED_MODEL), false).await?;
        controller
            .persistent
            .lock()
            .unwrap()
            .lease_overrides
            .extend([json!({"defaultModel":ASTRA}), changed.clone()]);
        expire_login(&upstream);
        let (status, _) = post_through_proxy(addr, &token(json!({})), RESPONSES, request()).await?;
        assert!(!status.is_success(), "{changed}");
        assert_eq!(controller.leases.lock().unwrap().len(), 2, "{changed}");
        assert_eq!(upstream_bodies_since(&upstream, 0).len(), 1, "{changed}");
    }
    Ok(())
}
