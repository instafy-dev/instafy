use super::*;

const ASTRA: &str = "gpt-6.3-astra";
const PROJECT_ID: &str = "11111111-1111-4111-8111-111111111111";
const RUNTIME_ID: &str = "22222222-2222-4222-8222-222222222222";
const JOB_ID: &str = "33333333-3333-4333-8333-333333333333";

#[derive(Default)]
pub(super) struct Reservations {
    claims: Vec<Value>,
    decisions: VecDeque<(StatusCode, Value)>,
    proxy_endpoint: bool,
    pub(super) lease_overrides: VecDeque<Value>,
}

impl Reservations {
    pub(super) fn lease(&mut self, mut lease: Value) -> Value {
        if self.proxy_endpoint {
            lease["upstreamEndpoint"] = Value::Null;
        }
        if let Some(fields) = self.lease_overrides.pop_front() {
            for (key, value) in fields.as_object().unwrap() {
                lease[key] = value.clone();
            }
        }
        lease
    }

    fn allow(&mut self, count: usize) {
        self.decisions.extend(std::iter::repeat_n(
            (StatusCode::OK, json!({"granted":true})),
            count,
        ));
    }
}

async fn stack() -> Result<Stack> {
    let (addr, controller, upstream, mut env, guards) =
        spawn_managed_stack(Some(MANAGED_STUB_KEY), Some(PINNED_MODEL), false).await?;
    // Use the proxy's own OpenAI endpoint to avoid substituting a non-OpenAI
    // provider in an explicit lease endpoint.
    controller.persistent.lock().unwrap().proxy_endpoint = true;
    env.push(EnvGuard::set(
        "CODEX_OPENAI_ENDPOINT",
        Some(&format!(
            "{}{UPSTREAM_RESPONSES_PATH}",
            controller.upstream_base
        )),
    ));
    Ok((addr, controller, upstream, env, guards))
}

pub(super) async fn claim(
    State(stub): State<ControllerStub>,
    headers: HeaderMap,
    AxumJson(body): AxumJson<Value>,
) -> impl IntoResponse {
    if headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        != Some(&format!("Bearer {LEASE_BEARER}"))
    {
        return (StatusCode::UNAUTHORIZED, AxumJson(json!({})));
    }
    let mut log = stub.persistent.lock().unwrap();
    log.claims.push(body);
    let (status, decision) = log
        .decisions
        .pop_front()
        .unwrap_or_else(|| (StatusCode::OK, json!({"granted":false, "refused":"used"})));
    (status, AxumJson(decision))
}

fn job_token(credential: Option<&str>, attempt: Option<i32>) -> String {
    encode(
        &Header::new(Algorithm::HS256),
        &json!({
            "aud":"proxy-persistent", "iss":"runtime-controller", "project_id":PROJECT_ID,
            "runtime_id":RUNTIME_ID, "job_id":JOB_ID, "run_id":RUN_ID, "credential_id":credential,
            "lease_attempt":attempt, "exp":chrono::Utc::now().timestamp()+300,
        }),
        &EncodingKey::from_secret(SIGNING_SECRET.as_bytes()),
    )
    .unwrap()
}

fn persistent_request() -> Value {
    json!({"model":ASTRA, "input":CHAT_PROMPT,"stream":false,"reasoning":{"effort":"disabled"}})
}

#[tokio::test]
#[serial]
async fn each_model_send_consumes_a_grant_including_retry_and_renewal() -> Result<()> {
    let (addr, controller, upstream, _env, _guards) = stack().await?;
    let credential = BYO_CREDENTIAL_ID;
    let token = job_token(Some(credential), Some(2));
    controller.persistent.lock().unwrap().allow(3);
    answer_next(
        &upstream,
        [
            refused_tool_choice(),
            (
                StatusCode::UNAUTHORIZED,
                json!({"error":{"message":"Your authentication token has expired.","code":"token_expired"}}),
            ),
        ],
    );
    let mut request = with_require_tool_call(&luna_lite_request(), json!("1"));
    request["model"] = json!(ASTRA);
    request["reasoning"]["effort"] = json!("disabled");
    let (status, text) = post_through_proxy(addr, &token, "/v1/responses", request).await?;
    assert_eq!(status, StatusCode::OK, "{text}");
    assert_eq!(controller.leases.lock().unwrap().len(), 2);
    // An ordinary routing/helper call on the same job also needs a grant.
    let (status, text) =
        post_through_proxy(addr, &token, "/v1/responses", luna_lite_request()).await?;
    assert_eq!(status, StatusCode::FORBIDDEN, "{text}");
    assert!(text.contains("persistent_request_limit"), "{text}");
    // Studio's proxyError.ts recognizes this sentence when only the message is kept.
    assert!(
        text.contains("This Persistent job reached its limit of"),
        "{text}"
    );
    assert!(text.contains("50 model requests"), "{text}");
    assert!(text.contains("Start a new message"), "{text}");
    let sent = upstream_bodies_since(&upstream, 0);
    assert_eq!(sent.len(), 3);
    for body in sent {
        assert_eq!(body["model"], ASTRA);
        assert_eq!(body["reasoning"]["effort"], "disabled");
    }
    assert_eq!(
        controller.persistent.lock().unwrap().claims,
        vec![
            json!({
                "jobId":JOB_ID,"runtimeId":RUNTIME_ID,"projectId":PROJECT_ID,
                "runId":RUN_ID,"leaseAttempt":2,"credentialId":credential
            });
            4
        ]
    );
    Ok(())
}

#[tokio::test]
#[serial]
async fn chatgpt_login_forwards_disabled_and_fails_closed_on_uncertain_allowance() -> Result<()> {
    let (addr, controller, upstream, _env, _guards) = stack().await?;
    let token = job_token(Some(BYO_CHATGPT_CREDENTIAL_ID), Some(1));
    {
        let mut stub = controller.persistent.lock().unwrap();
        // Exercise model resolution on the lease, including an implicit ChatGPT provider.
        stub.lease_overrides
            .push_back(json!({"defaultModel":ASTRA,"provider":null}));
        stub.allow(1);
        stub.decisions.extend([
            (
                StatusCode::BAD_GATEWAY,
                json!({"granted":true,"error":"private controller details"}),
            ),
            (StatusCode::OK, json!({"granted":1})),
            (StatusCode::OK, json!({"granted":true,"refused":"used"})),
            (StatusCode::OK, json!({"granted":false,"refused":"ended"})),
            (StatusCode::OK, json!({"granted":false})),
        ]);
    }
    let mut request = persistent_request();
    request.as_object_mut().unwrap().remove("model");
    let (status, text) = post_through_proxy(addr, &token, "/v1/responses", request.clone()).await?;
    assert_eq!(status, StatusCode::OK, "{text}");
    for _ in 0..3 {
        let (status, text) =
            post_through_proxy(addr, &token, "/v1/responses", request.clone()).await?;
        assert_eq!(status, StatusCode::FAILED_DEPENDENCY, "{text}");
        assert!(text.contains("persistent_controller_unavailable"), "{text}");
        // Studio's proxyError.ts recognizes this sentence when only the message is kept.
        assert!(
            text.contains("could not confirm the Persistent job's request allowance"),
            "{text}"
        );
        assert!(!text.contains("private controller details"));
    }
    for code in ["persistent_job_ended", "persistent_request_refused"] {
        let (status, text) =
            post_through_proxy(addr, &token, "/v1/responses", request.clone()).await?;
        assert_eq!(status, StatusCode::FORBIDDEN, "{text}");
        assert!(text.contains(code), "{text}");
        assert!(!text.contains("50 model requests"));
    }
    assert_eq!(controller.persistent.lock().unwrap().claims.len(), 6);
    let sent = upstream_bodies_since(&upstream, 0);
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0]["model"], ASTRA);
    assert_eq!(sent[0]["reasoning"]["effort"], "disabled");
    Ok(())
}

#[tokio::test]
#[serial]
async fn disabled_requires_a_bound_job_and_responses_on_astra() -> Result<()> {
    let (addr, controller, upstream, _env, _guards) = stack().await?;
    let credential = Some(BYO_CREDENTIAL_ID);
    let token = job_token(credential, Some(1));
    let regular = proxy_token(Some(RUN_ID), credential);
    for bad in [
        regular.clone(),
        proxy_token(Some(RUN_ID), None),
        job_token(None, Some(1)),
        job_token(credential, None),
        job_token(credential, Some(0)),
    ] {
        let (status, text) =
            post_through_proxy(addr, &bad, "/v1/responses", persistent_request()).await?;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{text}");
        assert!(text.contains("persistent_not_allowed"), "{text}");
    }
    for (model, effort) in [
        (PINNED_MODEL, "disabled"),
        (ASTRA, "persistent"),
        (ASTRA, " DISABLED "),
    ] {
        let mut request = persistent_request();
        request["model"] = json!(model);
        request["reasoning"]["effort"] = json!(effort);
        let (status, text) = post_through_proxy(addr, &token, "/v1/responses", request).await?;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{text}");
        assert!(text.contains("persistent_not_allowed"), "{text}");
    }
    let chat = json!({"model":ASTRA,"messages":[{"role":"user","content":CHAT_PROMPT}],"reasoning_effort":"disabled"});
    for authorization in [&token, &regular] {
        let (status, text) =
            post_through_proxy(addr, authorization, "/v1/chat/completions", chat.clone()).await?;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{text}");
        assert!(text.contains("persistent_not_allowed"), "{text}");
    }
    assert!(upstream_bodies_since(&upstream, 0).is_empty());
    let (status, text) =
        post_through_proxy(addr, &regular, "/v1/responses", luna_lite_request()).await?;
    assert_eq!(status, StatusCode::OK, "{text}");
    assert!(controller.persistent.lock().unwrap().claims.is_empty());
    Ok(())
}

#[tokio::test]
#[serial]
async fn refused_on_an_ineligible_lease_including_renewal() -> Result<()> {
    for changed in [
        json!({"pinnedModel":ASTRA}),
        json!({"provider":"deepseek"}),
        json!({"credentialId":BYO_CHATGPT_CREDENTIAL_ID}),
        json!({"credentialId":null}),
        json!({"upstreamEndpoint":"http://127.0.0.1/api.openai.com/v1/responses"}),
        json!({"provider":null}),
        json!({"upstreamEndpoint":"http://127.0.0.1/api.openai.com/v1/chat/completions"}),
    ] {
        let (addr, controller, upstream, _env, _guards) = stack().await?;
        let token = job_token(Some(BYO_CREDENTIAL_ID), Some(1));
        {
            let mut stub = controller.persistent.lock().unwrap();
            stub.allow(2);
            stub.lease_overrides.extend([json!({}), changed.clone()]);
        }
        answer_next(
            &upstream,
            [(
                StatusCode::UNAUTHORIZED,
                json!({
                    "error":{"message":"Your authentication token has expired.","code":"token_expired"}
                }),
            )],
        );
        let (status, text) =
            post_through_proxy(addr, &token, "/v1/responses", persistent_request()).await?;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{changed}: {text}");
        assert!(text.contains("persistent_not_allowed"), "{text}");
        assert_eq!(controller.persistent.lock().unwrap().claims.len(), 1);
        assert_eq!(upstream_bodies_since(&upstream, 0).len(), 1);
    }
    Ok(())
}

#[tokio::test]
#[serial]
async fn retry_does_not_reuse_the_initial_grant() -> Result<()> {
    for refusal in [
        refused_tool_choice(),
        (
            StatusCode::UNAUTHORIZED,
            json!({"error":{"message":"Your authentication token has expired.","code":"token_expired"}}),
        ),
    ] {
        let (addr, controller, upstream, _env, _guards) = stack().await?;
        let token = job_token(Some(BYO_CREDENTIAL_ID), Some(1));
        controller.persistent.lock().unwrap().allow(1);
        answer_next(&upstream, [refusal]);
        let request = with_require_tool_call(&luna_lite_request(), json!("1"));
        let (status, text) = post_through_proxy(addr, &token, "/v1/responses", request).await?;
        assert_eq!(status, StatusCode::FORBIDDEN, "{text}");
        assert!(text.contains("persistent_request_limit"), "{text}");
        assert_eq!(controller.persistent.lock().unwrap().claims.len(), 2);
        let sent = upstream_bodies_since(&upstream, 0);
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0]["reasoning"]["effort"], "medium");
    }
    Ok(())
}

#[tokio::test]
#[serial]
async fn ordinary_calls_keep_their_provider_without_a_persistent_grant() -> Result<()> {
    for provider in [json!("another-provider"), Value::Null] {
        let (addr, controller, upstream, _env, _guards) = stack().await?;
        controller
            .persistent
            .lock()
            .unwrap()
            .lease_overrides
            .push_back(json!({
                "provider":provider, "credentialId":null
            }));
        let token = proxy_token(Some(RUN_ID), Some(BYO_CREDENTIAL_ID));
        let (status, text) =
            post_through_proxy(addr, &token, "/v1/responses", luna_lite_request()).await?;
        assert_eq!(status, StatusCode::OK, "{text}");
        assert_eq!(upstream_bodies_since(&upstream, 0).len(), 1);
        assert!(controller.persistent.lock().unwrap().claims.is_empty());
    }
    Ok(())
}

#[tokio::test]
#[serial]
async fn standalone_proxy_cannot_enable_persistent_with_a_bearer() -> Result<()> {
    let (addr, _, upstream, _env, _guards) = spawn_stack(
        None,
        None,
        false,
        StackProxy::Standalone { pinned_model: None },
    )
    .await?;
    let token = job_token(Some(BYO_CREDENTIAL_ID), Some(1));
    let (status, text) =
        post_through_proxy(addr, &token, "/v1/responses", persistent_request()).await?;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{text}");
    assert!(text.contains("persistent_not_allowed"), "{text}");
    assert!(upstream_bodies_since(&upstream, 0).is_empty());
    Ok(())
}
