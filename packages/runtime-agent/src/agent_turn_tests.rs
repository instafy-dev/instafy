//! The job loop records how each job's turn ended, which decides whether a
//! stop sets that turn's local commits aside (`AgentExecutor::turn_interrupted`).
//! Driven end to end against a stand-in controller.

use super::*;
use axum::{Json, Router, extract::State, http::StatusCode as AxumStatusCode, routing::post};
use runtime_contracts::ProxyEnvelopePayload;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

#[derive(Clone, Default)]
struct StandIn {
    lease_lost: Arc<AtomicBool>,
    heartbeats: Arc<AtomicUsize>,
    completions: Arc<AtomicUsize>,
    handoff_rejected: Arc<AtomicBool>,
    /// The job was stopped: its completion is refused, as the controller
    /// refuses a cancelled job's.
    stopped: Arc<AtomicBool>,
    requests: Arc<Mutex<Vec<serde_json::Value>>>,
    runtime_settings: Arc<Mutex<AgentRuntimeSettings>>,
    job_env: Arc<Mutex<HashMap<String, String>>>,
    secrets_fetches: Arc<AtomicUsize>,
    unavailable_settings: Arc<AtomicBool>,
    /// The job is not leased any more: its secrets request is refused, as the controller
    /// refuses a cancelled job's.
    not_leased: Arc<AtomicBool>,
    /// A completion takes this long to answer once it is taken; the job's lease ends as it is
    /// taken, as the controller ends it.
    completion_delay: Arc<Mutex<Option<Duration>>>,
    /// Heartbeats that came after a completion was taken.
    heartbeats_after_completion: Arc<AtomicUsize>,
}

async fn heartbeat(State(stand_in): State<StandIn>) -> axum::response::Response {
    use axum::response::IntoResponse as _;
    stand_in.heartbeats.fetch_add(1, Ordering::SeqCst);
    if stand_in.completions.load(Ordering::SeqCst) > 0 {
        stand_in
            .heartbeats_after_completion
            .fetch_add(1, Ordering::SeqCst);
        return (
            AxumStatusCode::CONFLICT,
            Json(json!({"message": "agent job lease is no longer active"})),
        )
            .into_response();
    }
    if stand_in.lease_lost.load(Ordering::SeqCst) {
        (AxumStatusCode::CONFLICT, "job lease no longer held").into_response()
    } else {
        Json(json!({})).into_response()
    }
}

async fn secrets(State(stand_in): State<StandIn>) -> axum::response::Response {
    use axum::response::IntoResponse as _;
    stand_in.secrets_fetches.fetch_add(1, Ordering::SeqCst);
    if stand_in.unavailable_settings.load(Ordering::SeqCst) {
        return AxumStatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    if stand_in.not_leased.load(Ordering::SeqCst) {
        return (
            AxumStatusCode::BAD_REQUEST,
            Json(json!({"message": "job is not leased"})),
        )
            .into_response();
    }
    Json(
        json!({ "env": *stand_in.job_env.lock(), "inventory": [], "runtimeSettings": *stand_in.runtime_settings.lock() }),
    )
    .into_response()
}

/// The loopback proxy records the actual Responses request from embedded Codex.
async fn responses(
    State(stand_in): State<StandIn>,
    Json(body): Json<serde_json::Value>,
) -> impl axum::response::IntoResponse {
    let routing = body["input"]
        .to_string()
        .contains("Instafy routing preflight.");
    stand_in
        .requests
        .lock()
        .push(json!({"endpoint":"responses", "body":body}));
    let answer = if routing {
        json!({
            "summary":"A question.","route":"direct","reason":"No tools needed.",
            "selectedSkills":[],"confidence":100,"requiresContextLookup":false,
            "requiresCommandExecution":false,"workspaceFileChangeRequirement":"none",
            "observationCommands":[],"workerQuestionReply":null
        })
    } else {
        json!({"summary":"Four.","code":"","suggestions":[],"actions":[],"files":[]})
    };
    let item = json!({
        "id":"msg_test","type":"message","role":"assistant","status":"completed",
        "phase":"final_answer","content":[{"type":"output_text","text":answer.to_string()}]
    });
    let response = json!({
        "id":format!("resp_{}", Uuid::new_v4()),"status":"completed","object":"response",
        "model":crate::job_model::ASTRA_MODEL,"output":[item],
        "usage":{"input_tokens":42,"output_tokens":12,"total_tokens":54}
    });
    let done = json!({"type":"response.output_item.done","output_index":0,"item":item});
    let end = json!({"type":"response.completed","response":response});
    (
        [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
        format!("data: {done}\n\ndata: {end}\n\n"),
    )
}

async fn complete(
    State(stand_in): State<StandIn>,
    Json(body): Json<serde_json::Value>,
) -> (AxumStatusCode, Json<serde_json::Value>) {
    stand_in
        .requests
        .lock()
        .push(json!({"endpoint":"complete", "body":body}));
    if stand_in.stopped.load(Ordering::SeqCst) {
        return (
            AxumStatusCode::NOT_FOUND,
            Json(json!({"message":"agent job not found or already completed"})),
        );
    }
    stand_in.completions.fetch_add(1, Ordering::SeqCst);
    let delay = *stand_in.completion_delay.lock();
    if let Some(delay) = delay {
        tokio::time::sleep(delay).await;
    }
    (AxumStatusCode::OK, Json(json!({ "ok": true })))
}

async fn stopped_report(
    State(stand_in): State<StandIn>,
    Json(body): Json<serde_json::Value>,
) -> Json<serde_json::Value> {
    stand_in
        .requests
        .lock()
        .push(json!({"endpoint":"stopped", "body":body}));
    Json(json!({ "ok": true }))
}

async fn user_input_request(
    State(stand_in): State<StandIn>,
    Json(body): Json<serde_json::Value>,
) -> (AxumStatusCode, Json<serde_json::Value>) {
    stand_in
        .requests
        .lock()
        .push(json!({"endpoint":"input", "body":body}));
    if stand_in.handoff_rejected.load(Ordering::SeqCst) {
        return (
            AxumStatusCode::CONFLICT,
            Json(json!({"error":"lease no longer held"})),
        );
    }
    (
        AxumStatusCode::OK,
        Json(json!({"requestId":"ef235459-986c-43a3-8333-e005e2bd0390", "status":"pending"})),
    )
}

struct Harness {
    stand_in: StandIn,
    config: Arc<Config>,
    client: Arc<ControllerClient>,
    registration: Registration,
    server: JoinHandle<()>,
    _workspace: tempfile::TempDir,
}

impl Drop for Harness {
    fn drop(&mut self) {
        self.server.abort();
    }
}

impl Harness {
    async fn start() -> Self {
        let stand_in = StandIn::default();
        let app = Router::new()
            .route("/agent/heartbeat", post(heartbeat))
            .route("/agent/secrets", post(secrets))
            .route("/v1/responses", post(responses))
            .route("/agent/complete", post(complete))
            .route("/agent/stopped", post(stopped_report))
            .route(
                "/agent/jobs/:job_id/user-input-requests",
                post(user_input_request),
            )
            .with_state(stand_in.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url: reqwest::Url = format!("http://{}", listener.local_addr().unwrap())
            .parse()
            .unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let workspace = tempfile::tempdir().unwrap();
        let config = Config {
            controller_base_url: base_url.clone(),
            controller_jwks_url: base_url.join("/.well-known/jwks.json").unwrap(),
            project_id: Uuid::new_v4(),
            runtime_id: None,
            runtime_lease_id: None,
            provider: "test-runtime".into(),
            runtime_version: "0.0.1".into(),
            capabilities: json!({}),
            metadata: json!({}),
            lease_scope: None,
            workspace_manifest: None,
            tenant_projects: Vec::new(),
            parent_lease_id: None,
            poll_interval: Duration::from_millis(10),
            lease_wait: Duration::ZERO,
            lease_max_jobs: 1,
            lease_seconds: 120,
            heartbeat_seconds: 60,
            workspace_root: workspace.path().to_path_buf(),
            project_workspace_override: None,
            strict_mode: false,
            dev_isolation_mode: true,
            display_name: None,
            origin: None,
            codex_bin: None,
            require_codex_bin: false,
            runtime_access_token: Some("inert-test-runtime-token".into()),
            parent_dispositions_runtime_on_shutdown: false,
        };
        let registration = Registration {
            runtime_id: Uuid::new_v4(),
            agent_token: "inert-test-agent-token".into(),
            runtime_token: None,
            lease_url: base_url.join("/agent/lease").unwrap(),
            heartbeat_url: base_url.join("/agent/heartbeat").unwrap(),
            stop_url: None,
            lease_id: None,
            proxy: None,
            lease_scope: None,
            tenant_projects: Vec::new(),
            workspace_manifest: None,
            parent_lease_id: None,
            agent_token_scopes: Vec::new(),
            agent_token_issued_at: None,
            agent_token_expires_at: None,
            agent_token_ttl: None,
        };
        Self {
            stand_in,
            client: Arc::new(ControllerClient::new(&config).unwrap()),
            config: Arc::new(config),
            registration,
            server,
            _workspace: workspace,
        }
    }

    /// A job the runtime refuses at once (its execution mode is not
    /// implemented): it ends on its own, without running a turn. It carries
    /// its grant for the Instafy proxy, as the controller leases every job
    /// that can reach a model.
    fn job(&self) -> LeaseJob {
        let mut job = self.job_without_a_grant();
        job.proxy = Some(crate::job_proxy_auth::inert_grant_for_test(
            &job,
            self.registration.runtime_id,
            false,
        ));
        job
    }

    fn job_without_a_grant(&self) -> LeaseJob {
        LeaseJob {
            id: Uuid::new_v4(),
            intent: None,
            project_id: Some(self.config.project_id),
            run_id: None,
            conversation_id: None,
            session_id: None,
            credential_id: None,
            payload: json!({ "metadata": { "execution_mode": "plan_only" } }),
            proxy: None,
            controller_token: None,
            controller_token_scopes: None,
            controller_token_expires_at: None,
            workspace_token: None,
            workspace_token_scopes: None,
            workspace_token_expires_at: None,
            lease_attempts: 1,
            grants: Vec::new(),
            grant_token: None,
            engine: None,
            claude_code_login_id: None,
        }
    }
}

#[cfg(unix)]
#[path = "../tests/support/code_mode_host.rs"]
mod host_support;

/// Keep inferred settings, authorization, proxy traffic and Codex state in an isolated
/// process. Stage Astra's real code-mode host next to that process's binary.
#[cfg(unix)]
#[test]
fn persistent_is_scoped_to_the_main_request_of_an_authorized_astra_job() -> Result<()> {
    const CHILD: &str = "INSTAFY_PERSISTENT_TEST_CHILD";
    if std::env::var(CHILD).as_deref() != Ok("1") {
        let exe = std::env::current_exe()?;
        let deps = exe.parent().context("test executable directory")?;
        let dir = tempfile::tempdir_in(deps)?;
        let child = dir.path().join("test-agent");
        std::fs::hard_link(&exe, &child)?;
        let host = crate::code_mode_host::EXECUTABLE_NAME;
        let built = host_support::built_code_mode_host(deps, host)
            .context("build codex-code-mode-host as described in DEV_SETUP.md")?;
        std::fs::hard_link(built, dir.path().join(host))?;
        let home = tempfile::tempdir()?;
        let status = std::process::Command::new(child)
            .args([
                "--exact",
                std::thread::current().name().context("test name")?,
                "--nocapture",
            ])
            .env_clear()
            .env(CHILD, "1")
            .env("RUST_MIN_STACK", "33554432")
            .env("HOME", home.path())
            .env("CODEX_HOME", home.path().join("codex"))
            .env("TMPDIR", home.path())
            .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
            .env("SHELL", "/bin/sh")
            .env("CODEX_RUNTIME_REASONING_EFFORT", "high")
            .env("CODEX_RUN_TIMEOUT_SECONDS", "30")
            .current_dir(home.path())
            .status()?;
        anyhow::ensure!(status.success(), "isolated Persistent job failed");
        return Ok(());
    }

    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .worker_threads(2)
        .thread_stack_size(32 * 1024 * 1024)
        .build()?
        .block_on(run_persistent_job())
}

#[cfg(unix)]
async fn run_persistent_job() -> Result<()> {
    let harness = Harness::start().await;
    *harness.stand_in.job_env.lock() = persistent_settings();
    let mut job = harness.job_without_a_grant();
    job.intent = Some("feature".into());
    job.run_id = Some(Uuid::new_v4());
    job.conversation_id = Some(Uuid::new_v4());
    job.credential_id = Some(Uuid::new_v4());
    job.payload =
        json!({"prompt_text":"What is two plus two?", "metadata":{"execution_mode":"apply"}});
    let mut grant = crate::job_proxy_auth::inert_grant_with_audience(
        &job,
        harness.registration.runtime_id,
        false,
        "proxy-persistent",
    );
    grant.url = harness.config.controller_base_url.to_string();
    job.proxy = Some(grant);
    RuntimeAgent::handle_job(
        harness.client.clone(),
        Arc::new(AgentExecutor::new(harness.config.clone())),
        &harness.registration,
        job,
        0,
        Arc::new(Mutex::new(HashSet::new())),
    )
    .await?;
    let requests = harness.stand_in.requests.lock();
    let bodies: Vec<_> = requests
        .iter()
        .filter(|r| r["endpoint"] == "responses")
        .map(|r| &r["body"])
        .collect();
    let completion = requests
        .iter()
        .find(|r| r["endpoint"] == "complete")
        .context("completion")?;
    assert_eq!(
        completion["body"]["outcome"], "succeeded",
        "{}",
        completion["body"]["summary"]
    );
    let [routing, main] = bodies[..] else {
        anyhow::bail!(
            "expected a routing call and a main call, got {}",
            bodies.len()
        );
    };
    assert_eq!(routing["reasoning"]["effort"], "high");
    assert!(!routing["input"].to_string().contains("<persistent_mode>"));
    assert_eq!(main["model"], crate::job_model::ASTRA_MODEL);
    assert_eq!(main["reasoning"]["effort"], "disabled");
    let input = main["input"].to_string();
    assert!(input.contains("<persistent_mode>"));
    assert!(input.contains("The task deadline is "));
    assert!(input.contains("24-hour time budget"));
    assert!(input.contains("clock.curr_time"));
    assert!(input.contains("50 model requests in total"));
    assert!(input.contains("Never busy-poll"));
    let tools = main["tools"].to_string();
    assert!(!tools.contains("spawn_agent"));
    assert!(!tools.contains("clock.sleep"));
    Ok(())
}

fn support_settings() -> HashMap<String, String> {
    HashMap::from([
        ("CODEX_SUPPORT_SUBSCRIPTION_ONLY".into(), "1".into()),
        ("CODEX_MODEL".into(), "gpt-6.3-astra".into()),
        ("CODEX_MODEL_PROVIDER".into(), "openai".into()),
        ("CODEX_AGENT_REASONING_EFFORT".into(), "ultra".into()),
    ])
}

fn support_job(harness: &Harness) -> LeaseJob {
    let mut job = harness.job_without_a_grant();
    job.intent = Some("feature".into());
    job.run_id = Some(Uuid::new_v4());
    job.conversation_id = Some(Uuid::new_v4());
    job.credential_id = Some(Uuid::new_v4());
    job.payload = json!({"prompt_text":"What is two plus two?", "support_subscription_only":true});
    job
}

#[tokio::test]
async fn support_subscription_requires_its_own_audience_and_personal_job() {
    let harness = Harness::start().await;
    let allowed = |mut job: LeaseJob, audience: &str, search| {
        job.proxy = Some(crate::job_proxy_auth::inert_grant_with_audience(
            &job,
            harness.registration.runtime_id,
            search,
            audience,
        ));
        crate::job_proxy_auth::JobProxyAuth::new(
            harness.client.clone(),
            &harness.registration,
            &job,
            None,
        )
        .is_ok()
    };
    let audience = "proxy-support-subscription";
    let mut job = support_job(&harness);
    assert!(allowed(job.clone(), audience, false));
    assert!(!allowed(job.clone(), audience, true));
    for other in ["proxy", "proxy-persistent"] {
        assert!(!allowed(job.clone(), other, false));
    }
    let mut scoped = job.clone();
    scoped.payload["metadata"] = json!({"multiAgentPlan":{"role":"worker"}});
    assert!(!allowed(scoped, audience, false));
    let mut local = job.clone();
    local.engine = Some("claude-code".into());
    assert!(!allowed(local, audience, false));
    for id in [
        None,
        Some(Uuid::nil()),
        Some(Uuid::parse_str("4d414e41-4745-4441-8949-4e5354414659").unwrap()),
    ] {
        let mut managed = job.clone();
        managed.credential_id = id;
        assert!(!allowed(managed, audience, false));
    }
    for marker in [json!("true"), json!(false), json!(null)] {
        job.payload["support_subscription_only"] = marker;
        assert!(!allowed(job.clone(), audience, false));
        assert!(!allowed(job.clone(), "proxy", false));
    }
    job.payload = json!({"metadata":{"support_subscription_only":true}});
    assert!(!allowed(job.clone(), audience, false));
    assert!(allowed(job, "proxy", false));
}

#[test]
fn support_subscription_refuses_incomplete_controller_settings_before_sampling() {
    on_a_worker_stack(async {
        let harness = Harness::start().await;
        for key in support_settings().keys().map(Some).chain([None]) {
            let mut env = support_settings();
            if let Some(key) = key {
                env.remove(key);
            } else {
                harness
                    .stand_in
                    .unavailable_settings
                    .store(true, Ordering::SeqCst);
            }
            *harness.stand_in.job_env.lock() = env;
            let mut job = support_job(&harness);
            let mut grant = crate::job_proxy_auth::inert_grant_with_audience(
                &job,
                harness.registration.runtime_id,
                false,
                "proxy-support-subscription",
            );
            grant.url = harness.config.controller_base_url.to_string();
            job.proxy = Some(grant);
            RuntimeAgent::handle_job(
                harness.client.clone(),
                Arc::new(AgentExecutor::new(harness.config.clone())),
                &harness.registration,
                job,
                0,
                Arc::new(Mutex::new(HashSet::new())),
            )
            .await
            .unwrap();
            let mut requests = harness.stand_in.requests.lock();
            assert_eq!(requests.len(), 1);
            assert_eq!(requests[0]["endpoint"], "complete");
            assert_eq!(requests[0]["body"]["outcome"], "failed");
            assert!(
                requests[0]["body"]["error_message"]
                    .as_str()
                    .unwrap()
                    .contains("Support subscription")
            );
            requests.clear();
        }
    });
}

#[tokio::test]
async fn support_subscription_requires_unambiguous_scoped_settings() {
    let harness = Harness::start().await;
    let mut job = support_job(&harness);
    let mut secrets = JobSecrets {
        env: support_settings(),
        inventory: Vec::new(),
        inventory_complete: true,
        runtime_settings: Default::default(),
        research_budget: Default::default(),
    };
    let approved = initial_reasoning_grant(&job, Some(&secrets)).unwrap();
    assert!(matches!(approved, Some(ReasoningGrant::SupportSubscription(id)) if id == job.id));
    let env = process_job_environment(&secrets);
    assert!(!env.contains_key("CODEX_SUPPORT_SUBSCRIPTION_ONLY"));
    assert!(!env.contains_key("CODEX_AGENT_REASONING_EFFORT"));
    for key in support_settings().keys() {
        secrets.env.insert(key.clone(), "other".into());
        assert!(initial_reasoning_grant(&job, Some(&secrets)).is_err());
        secrets.env = support_settings();
        secrets.inventory = vec![AgentSecretInventoryItem {
            name: key.to_ascii_lowercase(),
            description: None,
        }];
        assert!(initial_reasoning_grant(&job, Some(&secrets)).is_err());
        secrets.inventory.clear();
    }
    secrets.research_budget = crate::research_budget::ResearchBudgetAccess::from_controller(
        true,
        "http://127.0.0.1:9",
        Some("inert".into()),
    );
    assert!(initial_reasoning_grant(&job, Some(&secrets)).is_err());
    secrets.research_budget = Default::default();
    secrets.inventory_complete = false;
    assert!(initial_reasoning_grant(&job, Some(&secrets)).is_err());
    secrets.inventory_complete = true;
    secrets
        .env
        .insert("CODEX_MANAGED_AI_REASONING_EFFORT".into(), "low".into());
    assert!(initial_reasoning_grant(&job, Some(&secrets)).is_err());
    job.payload = json!({"metadata":{"support_subscription_only":true}});
    assert!(initial_reasoning_grant(&job, Some(&secrets)).is_err());
    assert!(initial_reasoning_grant(&job, None).unwrap().is_none());
}

fn persistent_settings() -> HashMap<String, String> {
    HashMap::from([
        ("CODEX_MODEL".into(), crate::job_model::ASTRA_MODEL.into()),
        ("CODEX_AGENT_REASONING_EFFORT".into(), "persistent".into()),
        (crate::job_model::PERSISTENT_ALLOWED.into(), "1".into()),
    ])
}

#[tokio::test]
async fn persistent_requires_both_controller_settings_and_an_own_ai_chat() {
    let harness = Harness::start().await;
    let mut job = harness.job_without_a_grant();
    job.intent = Some("feature".into());
    job.run_id = Some(Uuid::new_v4());
    job.credential_id = Some(Uuid::new_v4());
    let mut secrets = JobSecrets {
        env: persistent_settings(),
        inventory: Vec::new(),
        inventory_complete: true,
        runtime_settings: Default::default(),
        research_budget: Default::default(),
    };
    assert!(persistent_authorized(&job, &secrets));
    for env in [
        process_job_environment(&secrets),
        resolved_worker_job_config(&secrets).unwrap().environment,
    ] {
        assert!(!env.contains_key(crate::job_model::PERSISTENT_ALLOWED));
        assert!(!env.contains_key("CODEX_AGENT_REASONING_EFFORT"));
    }
    for name in persistent_settings().keys() {
        secrets.env.remove(name);
        assert!(!persistent_authorized(&job, &secrets));
        secrets.env = persistent_settings();
        secrets.inventory = vec![AgentSecretInventoryItem {
            name: name.to_ascii_lowercase(),
            description: None,
        }];
        assert!(!persistent_authorized(&job, &secrets));
        secrets.inventory.clear();
    }
    secrets.inventory_complete = false;
    assert!(!persistent_authorized(&job, &secrets));
    secrets.inventory_complete = true;
    secrets
        .env
        .insert("CODEX_MODEL".into(), "gpt-6.1-sol".into());
    assert!(!persistent_authorized(&job, &secrets));
    secrets.env = persistent_settings();
    job.intent = Some("title".into());
    assert!(!persistent_authorized(&job, &secrets));
    job.intent = Some("feature".into());
    job.credential_id = None;
    assert!(!persistent_authorized(&job, &secrets));
}

/// Exercise the real leased-job entry point, including the trusted settings fetch
/// and executor scope, on the production worker-stack size. This local management
/// command completes without any model endpoint or credentials in the fixture.
#[test]
fn controller_settings_scope_runs_a_full_job_on_the_production_worker_stack() {
    const WORKER_STACK: usize = 16 * 1024 * 1024;
    std::thread::Builder::new()
        .stack_size(WORKER_STACK)
        .spawn(|| {
            tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .worker_threads(2)
                .thread_stack_size(WORKER_STACK)
                .build()
                .unwrap()
                .block_on(async {
                    let harness = Harness::start().await;
                    harness
                        .stand_in
                        .runtime_settings
                        .lock()
                        .max_native_subagents =
                        runtime_contracts::multi_agent::NativeSubagentLimit::try_from(10).unwrap();
                    let executor = Arc::new(AgentExecutor::new(harness.config.clone()));
                    let mut job = harness.job();
                    job.payload = json!({
                        "prompt_text": "/mcp list",
                        "metadata": {"execution_mode": "apply"}
                    });
                    let client = harness.client.clone();
                    let registration = harness.registration.clone();
                    tokio::spawn(async move {
                        RuntimeAgent::handle_job(
                            client,
                            executor,
                            &registration,
                            job,
                            0,
                            Arc::new(Mutex::new(HashSet::new())),
                        )
                        .await
                    })
                    .await
                    .unwrap()
                    .unwrap();
                    assert!(harness.stand_in.secrets_fetches.load(Ordering::SeqCst) >= 1);
                    let requests = harness.stand_in.requests.lock();
                    let completions: Vec<_> = requests
                        .iter()
                        .filter(|request| request["endpoint"] == "complete")
                        .collect();
                    assert_eq!(completions.len(), 1);
                    assert_eq!(completions[0]["body"]["outcome"], "succeeded");
                    assert!(
                        completions[0]["body"]["summary"]
                            .as_str()
                            .is_some_and(|text| !text.is_empty())
                    );
                    // The job's own steps, timed from when its handling began.
                    let timings = completions[0]["body"]["artifacts"]
                        .as_array()
                        .and_then(|artifacts| {
                            artifacts
                                .iter()
                                .find(|artifact| artifact["kind"] == "agent/phase-timings")
                        })
                        .expect("the completion says where the job's time went");
                    let phases: Vec<&str> = timings["phases"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|phase| phase["phase"].as_str().unwrap())
                        .collect();
                    assert!(phases.contains(&"secrets"), "{timings}");
                    assert!(phases.contains(&"message_drain"), "{timings}");
                    assert_eq!(crate::job_runtime_settings::current(), None);
                });
        })
        .unwrap()
        .join()
        .unwrap();
}

#[tokio::test]
async fn the_job_loop_records_whether_a_turn_was_interrupted() {
    let harness = Harness::start().await;

    // A job that ends on its own leaves nothing interrupted.
    let executor = Arc::new(AgentExecutor::new(harness.config.clone()));
    RuntimeAgent::handle_job(
        harness.client.clone(),
        executor.clone(),
        &harness.registration,
        harness.job(),
        0,
        Arc::new(Mutex::new(HashSet::new())),
    )
    .await
    .unwrap();
    assert_eq!(harness.stand_in.completions.load(Ordering::SeqCst), 1);
    assert!(!executor.turn_interrupted(), "a finished turn");

    // A job whose lease is lost before its turn runs (it waits for the
    // process environment another job holds, and its heartbeat says the
    // lease is gone) is interrupted, and is not completed.
    harness.stand_in.lease_lost.store(true, Ordering::SeqCst);
    let executor = Arc::new(AgentExecutor::new(harness.config.clone()));
    let held = JOB_PROCESS_ENV_LOCK.lock().await;
    let task = tokio::spawn({
        let client = harness.client.clone();
        let executor = executor.clone();
        let registration = harness.registration.clone();
        let job = harness.job();
        async move {
            RuntimeAgent::handle_job(
                client,
                executor,
                &registration,
                job,
                6,
                Arc::new(Mutex::new(HashSet::new())),
            )
            .await
        }
    });
    // The first heartbeat runs at once; the periodic one (every second)
    // cancels the job.
    let deadline = Instant::now() + Duration::from_secs(20);
    while harness.stand_in.heartbeats.load(Ordering::SeqCst) < 2 {
        assert!(Instant::now() < deadline, "no periodic heartbeat");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    // Let the heartbeat task act on the refusal before the job may go on.
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert!(executor.turn_interrupted(), "still running");
    drop(held);
    task.await.unwrap().unwrap();
    assert!(executor.turn_interrupted(), "a turn that lost its lease");
    assert_eq!(
        harness.stand_in.completions.load(Ordering::SeqCst),
        1,
        "the lost job is not completed"
    );
}

/// A job that can reach a model and came without its grant for the Instafy proxy fails before
/// heartbeats, secrets or its folder, with a reason the chat can show: the runtime has no key of
/// its own to fall back to. A runtime's session envelope is not a job's grant, and neither is a
/// grant without a token.
#[tokio::test]
async fn a_model_job_without_its_proxy_grant_fails_before_it_starts() {
    let harness = Harness::start().await;
    let mut with_a_session_envelope = harness.registration.clone();
    with_a_session_envelope.proxy = Some(ProxyEnvelopePayload {
        url: "https://proxy.example.invalid".into(),
        token: "inert-session-envelope".into(),
        expires_at: None,
    });
    let mut without_a_token = harness.job_without_a_grant();
    without_a_token.proxy = Some(ProxyEnvelopePayload {
        url: "https://proxy.example.invalid".into(),
        token: " ".into(),
        expires_at: None,
    });
    for (registration, mut job) in [
        (&harness.registration, harness.job_without_a_grant()),
        (&with_a_session_envelope, harness.job_without_a_grant()),
        (&harness.registration, without_a_token),
    ] {
        job.payload = json!({
            "prompt_text": "Write a short poem about the sea.",
            "metadata": {"execution_mode": "apply"}
        });
        let executor = Arc::new(AgentExecutor::new(harness.config.clone()));
        RuntimeAgent::handle_job(
            harness.client.clone(),
            executor.clone(),
            registration,
            job.clone(),
            60,
            Arc::new(Mutex::new(HashSet::new())),
        )
        .await
        .unwrap();
        assert!(!executor.turn_interrupted());
    }
    assert_eq!(harness.stand_in.heartbeats.load(Ordering::SeqCst), 0);
    assert_eq!(harness.stand_in.secrets_fetches.load(Ordering::SeqCst), 0);
    let requests = harness.stand_in.requests.lock();
    assert_eq!(requests.len(), 3, "{requests:#?}");
    for request in requests.iter() {
        assert_eq!(request["endpoint"], "complete");
        assert_eq!(request["body"]["outcome"], "failed");
        assert_eq!(
            request["body"]["error_message"],
            crate::job_proxy_auth::MISSING_GRANT
        );
    }
}

/// A job that finished sends no heartbeat while it reports its end. In a recorded local test
/// (Nov 6) a heartbeat went out while a completion was being taken, found the lease the
/// completion had just ended, and the runtime logged that the job lost its lease.
#[test]
fn a_finished_job_sends_no_heartbeat_while_it_reports() {
    on_a_worker_stack(async {
        let harness = Harness::start().await;
        *harness.stand_in.completion_delay.lock() = Some(Duration::from_millis(2500));
        let executor = Arc::new(AgentExecutor::new(harness.config.clone()));
        let mut job = harness.job();
        job.payload = json!({
            "prompt_text": "/mcp list",
            "metadata": {"execution_mode": "apply"}
        });
        let client = harness.client.clone();
        let registration = harness.registration.clone();
        let task_executor = executor.clone();
        tokio::spawn(async move {
            RuntimeAgent::handle_job(
                client,
                task_executor,
                &registration,
                job,
                60,
                Arc::new(Mutex::new(HashSet::new())),
            )
            .await
        })
        .await
        .unwrap()
        .unwrap();
        assert_eq!(harness.stand_in.completions.load(Ordering::SeqCst), 1);
        // Its heartbeats ran while it worked: the first at once.
        assert!(harness.stand_in.heartbeats.load(Ordering::SeqCst) >= 1);
        assert_eq!(
            harness
                .stand_in
                .heartbeats_after_completion
                .load(Ordering::SeqCst),
            0
        );
        assert!(!executor.turn_interrupted(), "a finished turn");
    });
}

/// Runs `work` on a thread with the production worker's stack, as a leased job runs.
fn on_a_worker_stack<F: std::future::Future<Output = ()> + Send + 'static>(work: F) {
    const WORKER_STACK: usize = 16 * 1024 * 1024;
    std::thread::Builder::new()
        .stack_size(WORKER_STACK)
        .spawn(move || {
            tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .worker_threads(2)
                .thread_stack_size(WORKER_STACK)
                .build()
                .unwrap()
                .block_on(work)
        })
        .unwrap()
        .join()
        .unwrap();
}

/// A job whose lease is gone when this runtime picks it up (the person pressed Stop as it was
/// leased) does nothing at all: no folder brought up to date, no thread restored, no prompt
/// written into one, no report. In a recorded local test (Nov 5), a hand-back stopped in the
/// gap after its browser turn heard so twice, from its first heartbeat ("agent job lease is no
/// longer active") and from its secrets request ("job is not leased"), went on past both, and
/// wrote the cancelled request into the chat's building thread before its next heartbeat
/// stopped it. Either answer alone ends it now. The job here is one that otherwise completes at
/// once.
#[test]
fn a_job_whose_lease_is_gone_when_it_starts_does_nothing() {
    on_a_worker_stack(async {
        for (heartbeat_refused, secrets_refused) in [(true, false), (false, true), (true, true)] {
            let harness = Harness::start().await;
            harness
                .stand_in
                .lease_lost
                .store(heartbeat_refused, Ordering::SeqCst);
            harness
                .stand_in
                .not_leased
                .store(secrets_refused, Ordering::SeqCst);
            let executor = Arc::new(AgentExecutor::new(harness.config.clone()));
            let mut job = harness.job();
            job.payload = json!({
                "prompt_text": "/mcp list",
                "metadata": {"execution_mode": "apply"}
            });
            let client = harness.client.clone();
            let registration = harness.registration.clone();
            let task_executor = executor.clone();
            tokio::spawn(async move {
                RuntimeAgent::handle_job(
                    client,
                    task_executor,
                    &registration,
                    job,
                    60,
                    Arc::new(Mutex::new(HashSet::new())),
                )
                .await
            })
            .await
            .unwrap()
            .unwrap();
            let case = format!(
                "heartbeat refused: {heartbeat_refused}, secrets refused: {secrets_refused}"
            );
            assert!(
                harness.stand_in.requests.lock().is_empty(),
                "{case}: {:?}",
                harness.stand_in.requests.lock()
            );
            assert_eq!(
                harness.stand_in.completions.load(Ordering::SeqCst),
                0,
                "{case}"
            );
            assert!(executor.turn_interrupted(), "{case}");
            // A heartbeat that says so ends it before its secrets are asked for.
            assert_eq!(
                harness.stand_in.secrets_fetches.load(Ordering::SeqCst),
                usize::from(!heartbeat_refused),
                "{case}"
            );
            assert_eq!(crate::job_runtime_settings::current(), None, "{case}");
        }
    });
}

/// Nor does a job its heartbeat finds gone while it gets ready: its turn ends before the folder
/// is brought up to date, and so before its thread or its prompt.
#[test]
fn a_job_whose_lease_is_lost_before_its_turn_ends_with_a_lost_lease() {
    on_a_worker_stack(async {
        let harness = Harness::start().await;
        let processor = JobProcessor::new(harness.config.clone());
        let mut job = harness.job();
        job.payload = json!({
            "prompt_text": "/mcp list",
            "metadata": {"execution_mode": "apply"}
        });
        let lost = JobCancelSignal::new();
        lost.cancel();
        let result = processor
            .run_apply_job(&harness.registration, &job, true, None, Some(lost), None)
            .await;
        let error = match result {
            Ok(execution) => panic!("the turn ran: {}", execution.summary),
            Err(error) => error,
        };
        assert!(crate::agent_executor::is_lease_lost(&error), "{error:#}");
        assert!(
            error
                .to_string()
                .contains("before the folder was brought up to date"),
            "{error:#}"
        );
        // A job whose lease holds runs as before.
        let execution = processor
            .run_apply_job(
                &harness.registration,
                &job,
                true,
                None,
                Some(JobCancelSignal::new()),
                None,
            )
            .await
            .expect("the turn runs");
        assert!(!execution.summary.is_empty());
    });
}

fn question_execution() -> JobExecution {
    JobExecution {
        summary: "Your choice is needed.".into(),
        suggested_replies: Vec::new(),
        provider: "test".into(),
        artifacts: vec![json!({"kind":"agent/user-input-request",
            "questions":[{"id":"tone", "header":"Tone", "question":"Which tone?"}],
            "continuationNote":"Write the owned poem after the decision."})],
        provider_conversation_state: None,
        messages: Vec::new(),
        messages_streamed: false,
        final_messages: Vec::new(),
    }
}

#[tokio::test]
async fn worker_question_registers_before_completion_and_keeps_controller_identity() {
    let harness = Harness::start().await;
    let mut job = harness.job();
    job.payload = json!({"metadata":{"multiAgentPlan":{"role":"worker", "groupId":"group"}}});
    RuntimeAgent::complete_job(
        &harness.client,
        &harness.registration,
        &job,
        question_execution(),
        &JobProcessor::new(harness.config.clone()),
    )
    .await;
    let requests = harness.stand_in.requests.lock();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0]["endpoint"], "input");
    assert_eq!(
        requests[0]["body"]["runtimeId"],
        harness.registration.runtime_id.to_string()
    );
    assert_eq!(requests[1]["endpoint"], "complete");
    assert_eq!(requests[1]["body"]["outcome"], "succeeded");
    assert_eq!(
        requests[1]["body"]["artifacts"][0]["requestId"],
        "ef235459-986c-43a3-8333-e005e2bd0390"
    );
}

#[tokio::test]
async fn rejected_worker_question_fails_once_without_reporting_completion() {
    let harness = Harness::start().await;
    harness
        .stand_in
        .handoff_rejected
        .store(true, Ordering::SeqCst);
    let mut job = harness.job();
    job.payload = json!({"metadata":{"multiAgentPlan":{"role":"worker", "groupId":"group"}}});
    RuntimeAgent::complete_job(
        &harness.client,
        &harness.registration,
        &job,
        question_execution(),
        &JobProcessor::new(harness.config.clone()),
    )
    .await;
    let requests = harness.stand_in.requests.lock();
    assert_eq!(
        requests.len(),
        2,
        "registration failure must not silently retry"
    );
    assert_eq!(requests[0]["endpoint"], "input");
    assert_eq!(requests[1]["body"]["outcome"], "failed");
    assert!(
        requests[1]["body"]["artifacts"][0]
            .get("requestId")
            .is_none()
    );
}

#[tokio::test]
async fn untracked_job_cannot_publish_a_worker_question() {
    let harness = Harness::start().await;
    RuntimeAgent::complete_job(
        &harness.client,
        &harness.registration,
        &harness.job(),
        question_execution(),
        &JobProcessor::new(harness.config.clone()),
    )
    .await;
    let requests = harness.stand_in.requests.lock();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0]["endpoint"], "complete");
    assert_eq!(requests[0]["body"]["outcome"], "failed");
}

/// A completion says where the job's own time went, up to its report, while the job's clock
/// runs (crate::turn_phases), and adds nothing when no clock runs.
#[tokio::test]
async fn a_completion_reports_the_jobs_own_steps_while_its_clock_runs() {
    let harness = Harness::start().await;
    let processor = JobProcessor::new(harness.config.clone());
    let reply = || JobExecution {
        summary: "Hi! What can I help you with?".into(),
        suggested_replies: Vec::new(),
        provider: "test".into(),
        artifacts: vec![json!({"kind": "apply/files", "files": []})],
        provider_conversation_state: None,
        messages: Vec::new(),
        messages_streamed: false,
        final_messages: Vec::new(),
    };

    let timed = harness.job();
    let clock = crate::turn_phases::start(timed.id);
    drop(crate::turn_phases::span(
        timed.id,
        crate::turn_phases::Phase::Secrets,
    ));
    RuntimeAgent::complete_job(
        &harness.client,
        &harness.registration,
        &timed,
        reply(),
        &processor,
    )
    .await;
    drop(clock);
    let untimed = harness.job();
    RuntimeAgent::complete_job(
        &harness.client,
        &harness.registration,
        &untimed,
        reply(),
        &processor,
    )
    .await;

    let requests = harness.stand_in.requests.lock();
    let artifacts_of = |job: &LeaseJob| -> Vec<serde_json::Value> {
        requests
            .iter()
            .find(|request| {
                request["endpoint"] == "complete"
                    && request["body"]["job_id"] == json!(job.id.to_string())
            })
            .expect("the job's completion")["body"]["artifacts"]
            .as_array()
            .expect("artifacts")
            .clone()
    };
    let timed_artifacts = artifacts_of(&timed);
    let kinds: Vec<&str> = timed_artifacts
        .iter()
        .map(|artifact| artifact["kind"].as_str().unwrap())
        .collect();
    assert_eq!(kinds, ["apply/files", "agent/phase-timings"]);
    let timings = &timed_artifacts[1];
    assert_eq!(timings["phases"][0]["phase"], "secrets");
    assert!(timings["phases"][0]["ms"].is_u64(), "{timings}");
    assert!(timings["reportedMs"].is_u64(), "{timings}");
    assert_eq!(
        artifacts_of(&untimed),
        [json!({"kind": "apply/files", "files": []})]
    );
}

/// A finished building turn's execution: it changed a page, read another,
/// saved, and used the model.
fn saved_edit_execution() -> JobExecution {
    JobExecution {
        summary: "I put the hours on the page.".into(),
        suggested_replies: Vec::new(),
        provider: "codex-embedded".into(),
        artifacts: vec![
            json!({"kind":"apply/files", "files":[
                {"path":"sites/porto/app.js", "workspacePath":"sites/porto/app.js",
                 "change":{"type":"changed"}, "changeType":"changed", "source":"workspace"},
                {"path":"sites/porto/README.md", "workspacePath":"sites/porto/README.md",
                 "change":{"type":"read"}, "changeType":"read", "source":"workspace"},
            ], "metadata":{"provider":"codex-embedded"}}),
            json!({"kind":"origin/apply", "metadata":{
                "gitSyncStatus":"synced", "gitRev":"abc1234", "gitBaseRev":"def5678",
                "paths":["sites/porto/app.js"],
            }}),
            json!({"kind":"ai/task-usage", "usage":{"inputTokens":42, "outputTokens":12}}),
        ],
        provider_conversation_state: None,
        messages: Vec::new(),
        messages_streamed: true,
        final_messages: Vec::new(),
    }
}

/// A Stop that reached the job after its model was done, while it saved its
/// changes: the controller refuses the completion, and what the turn changed
/// goes in the stopped turn's one end report instead, with its save and
/// without its usage. Not when the completion is taken.
#[tokio::test]
async fn a_stop_while_the_turn_saves_reports_what_it_changed_once() {
    let harness = Harness::start().await;
    harness.stand_in.stopped.store(true, Ordering::SeqCst);
    let job = harness.job();
    let processor = JobProcessor::new(harness.config.clone());
    RuntimeAgent::complete_job(
        &harness.client,
        &harness.registration,
        &job,
        saved_edit_execution(),
        &processor,
    )
    .await;
    let requests = harness.stand_in.requests.lock().clone();
    let reports: Vec<_> = requests
        .iter()
        .filter(|request| request["endpoint"] == "stopped")
        .collect();
    assert_eq!(reports.len(), 1, "{requests:?}");
    let report = &reports[0]["body"];
    assert_eq!(report["job_id"], json!(job.id.to_string()));
    assert_eq!(report["message_type"], "file_change");
    let page = harness
        .config
        .project_workspace_dir(&harness.config.project_id)
        .join("sites/porto/app.js")
        .display()
        .to_string();
    assert_eq!(report["metadata"]["paths"], json!([page]));
    let artifacts = report["artifacts"].as_array().unwrap();
    let kinds: Vec<&str> = artifacts
        .iter()
        .map(|artifact| artifact["kind"].as_str().unwrap())
        .collect();
    assert_eq!(kinds, ["apply/files", "origin/apply"]);
    assert_eq!(
        artifacts[0]["files"],
        json!([{"path":"sites/porto/app.js", "workspacePath":"sites/porto/app.js",
                "change":{"type":"changed"}, "changeType":"changed", "source":"workspace"}])
    );
    assert!(artifacts[0]["metadata"].get("stoppedBeforeSave").is_none());
    assert_eq!(artifacts[1]["metadata"]["gitRev"], "abc1234");
    drop(requests);

    // A completion the controller takes sends no report.
    let harness = Harness::start().await;
    RuntimeAgent::complete_job(
        &harness.client,
        &harness.registration,
        &harness.job(),
        saved_edit_execution(),
        &JobProcessor::new(harness.config.clone()),
    )
    .await;
    assert_eq!(harness.stand_in.completions.load(Ordering::SeqCst), 1);
    assert!(
        !harness
            .stand_in
            .requests
            .lock()
            .iter()
            .any(|request| request["endpoint"] == "stopped")
    );

    // Nor does a stopped turn that changed no file.
    let harness = Harness::start().await;
    harness.stand_in.stopped.store(true, Ordering::SeqCst);
    let mut execution = saved_edit_execution();
    execution.artifacts.truncate(0);
    RuntimeAgent::complete_job(
        &harness.client,
        &harness.registration,
        &harness.job(),
        execution,
        &JobProcessor::new(harness.config.clone()),
    )
    .await;
    assert!(
        !harness
            .stand_in
            .requests
            .lock()
            .iter()
            .any(|request| request["endpoint"] == "stopped")
    );
}
