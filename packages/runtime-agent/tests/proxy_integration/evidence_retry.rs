//! The command-evidence retry through the real proxy with an inert, localhost
//! provider: the first attempt runs a shell command and answers, and the retry
//! answers with an empty code block. Which answer the job returns depends on
//! whether the first attempt ran a program or only printed its claimed output.
//! A retry that runs an accepted command gives its own answer, and the chat shows
//! only that one while it is written: never the first, which the runtime did not accept.
//! An answer that asks the person with buttons owes no command, and there is no retry.

use super::*;
use std::sync::Mutex as StdMutex;

use runtime_agent::jobs::ReplyDraft;

const CHILD: &str = "INSTAFY_EVIDENCE_RETRY_TEST_CHILD";
const PROVIDER_KEY: &str = "inert-evidence-retry-provider-key";
const WITNESS: &str = "EVIDENCE_RETRY_WITNESS_LINE";
const EMPTY_ANSWER: &str = "```\n```";
const RETRY_ANSWER: &str = "Tails, this time.";

#[derive(Clone, Copy, PartialEq, Eq)]
enum Case {
    /// A real read in a shape the recognizer does not credit.
    UnsupportedRead,
    /// Only literal output of the answer it then gives.
    EchoOnly,
    /// A script in a shape the recognizer does not credit; the retry reads a file and says
    /// something else.
    CoinFlip,
    /// No command, but a question with buttons: what to run is the person's to say first.
    Question,
}

impl Case {
    fn test_name(self) -> &'static str {
        match self {
            Self::UnsupportedRead => {
                "evidence_retry::an_empty_evidence_retry_keeps_the_answer_of_a_command_that_ran_via_proxy"
            }
            Self::EchoOnly => {
                "evidence_retry::an_empty_evidence_retry_replaces_an_answer_that_only_echoed_via_proxy"
            }
            Self::CoinFlip => {
                "evidence_retry::an_answer_the_evidence_retry_changes_never_shows_via_proxy"
            }
            Self::Question => {
                "evidence_retry::a_question_with_buttons_ends_a_turn_that_owes_a_command_via_proxy"
            }
        }
    }

    fn command(self) -> String {
        match self {
            // awk is not a recognized formatting stage, so the read earns no
            // observation receipt and the retry runs.
            Self::UnsupportedRead => "cat reference.txt | awk '{print}'".to_string(),
            Self::EchoOnly => format!("echo {WITNESS}"),
            Self::CoinFlip => {
                format!("if [ -f reference.txt ]; then echo {WITNESS}; else echo Tails; fi")
            }
            Self::Question => unreachable!("it runs nothing"),
        }
    }

    fn first_answer() -> String {
        format!("```\n{WITNESS}\n```")
    }
}

#[test]
fn an_empty_evidence_retry_keeps_the_answer_of_a_command_that_ran_via_proxy() -> Result<()> {
    run_isolated(Case::UnsupportedRead)
}

#[test]
fn an_empty_evidence_retry_replaces_an_answer_that_only_echoed_via_proxy() -> Result<()> {
    run_isolated(Case::EchoOnly)
}

#[test]
fn an_answer_the_evidence_retry_changes_never_shows_via_proxy() -> Result<()> {
    run_isolated(Case::CoinFlip)
}

#[test]
fn a_question_with_buttons_ends_a_turn_that_owes_a_command_via_proxy() -> Result<()> {
    run_isolated(Case::Question)
}

fn run_isolated(case: Case) -> Result<()> {
    if std::env::var(CHILD).as_deref() != Ok("1") {
        return run_isolated_fixture(CHILD, case.test_name(), "evidence-retry");
    }

    const STACK: usize = 32 * 1024 * 1024;
    std::thread::Builder::new()
        .name("evidence-retry-proxy".to_string())
        .stack_size(STACK)
        .spawn(move || {
            tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .worker_threads(2)
                .thread_stack_size(STACK)
                .build()?
                .block_on(run_case(case))
        })?
        .join()
        .map_err(|_| anyhow::anyhow!("evidence-retry fixture panicked"))?
}

struct Provider {
    case: Case,
    requests: StdMutex<Vec<Value>>,
    /// The reply being written, as the person's chat shows it, and what it showed as each
    /// request reached the model.
    draft: tokio::sync::watch::Receiver<ReplyDraft>,
    drafts_as_asked: StdMutex<Vec<ReplyDraft>>,
}

fn response(item: Value) -> axum::response::Response {
    Json(json!({
        "id":format!("resp_{}", Uuid::new_v4()),"object":"response","status":"completed",
        "model":"gpt-5.5","output":[item],
        "usage":{"input_tokens":42,"output_tokens":12,"total_tokens":54}
    }))
    .into_response()
}

fn final_answer(summary: &str) -> Value {
    final_answer_with(summary, json!([]))
}

fn final_answer_with(summary: &str, actions: Value) -> Value {
    json!({
        "id":format!("msg_{}", Uuid::new_v4()),"type":"message","role":"assistant",
        "status":"completed","phase":"final_answer",
        "content":[{"type":"output_text","text":json!({
            "summary":summary,"code":"","suggestions":[],"actions":actions,"files":[]
        }).to_string()}]
    })
}

async fn provider_request(
    State(state): State<Arc<Provider>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> axum::response::Response {
    assert_eq!(
        headers.get("authorization").and_then(|v| v.to_str().ok()),
        Some(format!("Bearer {PROVIDER_KEY}").as_str())
    );
    // The API-key proxy leg requests a complete JSON response.
    assert_eq!(body["stream"], false);
    let index = {
        let mut requests = state.requests.lock().unwrap();
        requests.push(body);
        requests.len() - 1
    };
    let shown = state.draft.borrow().clone();
    state.drafts_as_asked.lock().unwrap().push(shown);
    let run = |id: &str, command: &str| {
        response(json!({
            "id":format!("tool_{id}"),"type":"function_call","name":"exec_command",
            "call_id":format!("call_{id}"),"status":"completed",
            "arguments":json!({"cmd":command,"max_output_tokens":64}).to_string()
        }))
    };
    match (state.case, index) {
        (Case::Question, 0) => response(final_answer_with(
            "Every hour is the fastest repeat.",
            json!([{"type":"request_choice","question":"What would you like?","options":[
                {"label":"Every hour","recommended":true},
                {"label":"Just once, now","recommended":null}
            ]}]),
        )),
        (case, 0) => run("first_attempt", &case.command()),
        (_, 1) => response(final_answer(&Case::first_answer())),
        (Case::CoinFlip, 2) => run("retry", "cat reference.txt"),
        (Case::CoinFlip, 3) => response(final_answer(RETRY_ANSWER)),
        // The evidence retry answers with an empty block and runs nothing.
        (_, 2) => response(final_answer(EMPTY_ANSWER)),
        _ => panic!("unexpected extra provider request {index}"),
    }
}

async fn run_case(case: Case) -> Result<()> {
    let _env = env_guard().await;
    let workspace_root = TempDir::new()?;
    let runtime_home = TempDir::new()?;
    let project_id = Uuid::new_v4();
    let workspace = workspace_root.path().join(project_id.to_string());
    fs::create_dir_all(&workspace)?;
    fs::write(workspace.join("reference.txt"), format!("{WITNESS}\n"))?;
    let auth_path = runtime_home.path().join("auth.json");
    fs::write(
        &auth_path,
        json!({"OPENAI_API_KEY":"inert-evidence-retry-runtime-key"}).to_string(),
    )?;
    let mut settings = Vec::new();
    for (key, value) in [
        ("PROXY_REQUIRE_CONTROLLER_AUTH", "false"),
        ("PROXY_REQUIRE_CREDENTIAL_CLAIM", "false"),
        ("OPENAI_API_KEY", "inert-evidence-retry-runtime-key"),
        ("CODEX_API_KEY", "inert-evidence-retry-runtime-key"),
        ("CODEX_MODEL", "gpt-5.5"),
        ("CODEX_MODEL_PROVIDER", "openai"),
        ("CODEX_DISABLED", "false"),
        ("CODEX_SANDBOX_MODE", "workspace-write"),
        ("CODEX_ENABLE_WEB_SEARCH", "false"),
        ("CODEX_RUNTIME_REASONING_EFFORT", "low"),
        ("CODEX_RUN_TIMEOUT_SECONDS", "45"),
    ] {
        settings.push(EnvGuard::set(key, value));
    }
    settings.push(EnvGuard::set(
        "CODEX_HOME",
        runtime_home.path().to_string_lossy(),
    ));
    settings.push(EnvGuard::set(
        "CODEX_AUTH_PATH",
        auth_path.to_string_lossy(),
    ));

    let (draft_sender, draft) = tokio::sync::watch::channel(ReplyDraft::default());
    let state = Arc::new(Provider {
        case,
        requests: StdMutex::new(Vec::new()),
        draft,
        drafts_as_asked: StdMutex::new(Vec::new()),
    });
    let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
    let upstream = listener.local_addr()?;
    let app = Router::new()
        .route("/backend-api/codex/responses", post(provider_request))
        .with_state(state.clone());
    let (stub_shutdown, stub_rx) = oneshot::channel();
    let stub_task = tokio::spawn(async move {
        axum::serve(listener, app)
            .with_graceful_shutdown(async {
                let _ = stub_rx.await;
            })
            .await
    });
    let stub_guard = ChildGuard::new(stub_shutdown);
    let port = reserve_port()?;
    let proxy_address = SocketAddr::from(([127, 0, 0, 1], port));
    let credentials = auth::Credentials::ApiKey {
        key: PROVIDER_KEY.to_string(),
        endpoint: Some(format!("http://{upstream}/backend-api/codex/responses")),
        default_model: Some("gpt-5.5".to_string()),
    };
    let (proxy_shutdown, proxy_rx) = oneshot::channel();
    let proxy_task = tokio::spawn(proxy::run_proxy_with_shutdown(
        proxy_address,
        Some(credentials),
        async {
            let _ = proxy_rx.await;
        },
    ));
    let proxy_guard = ChildGuard::new(proxy_shutdown);
    wait_for_port(port).await?;
    settings.push(EnvGuard::set(
        "OPENAI_BASE_URL",
        format!("http://{proxy_address}/v1"),
    ));

    let processor = JobProcessor::new(Arc::new(Config {
        controller_base_url: Url::parse("http://127.0.0.1:9")?,
        controller_jwks_url: Url::parse("http://127.0.0.1:9/.well-known/jwks.json")?,
        project_id,
        runtime_id: None,
        runtime_lease_id: None,
        provider: "test-runtime".to_string(),
        runtime_version: "test".to_string(),
        capabilities: json!({}),
        metadata: json!({}),
        lease_scope: None,
        workspace_manifest: None,
        tenant_projects: Vec::new(),
        parent_lease_id: None,
        poll_interval: Duration::from_millis(10),
        lease_wait: Duration::ZERO,
        lease_max_jobs: 1,
        lease_seconds: 30,
        heartbeat_seconds: 30,
        workspace_root: workspace_root.path().to_path_buf(),
        project_workspace_override: None,
        strict_mode: false,
        dev_isolation_mode: false,
        display_name: None,
        origin: None,
        codex_bin: None,
        require_codex_bin: false,
        runtime_access_token: None,
        parent_dispositions_runtime_on_shutdown: false,
    }));
    let job = LeaseJob {
        id: Uuid::new_v4(),
        intent: Some("feature".to_string()),
        project_id: Some(project_id),
        run_id: Some(Uuid::new_v4()),
        conversation_id: None,
        session_id: None,
        credential_id: None,
        payload: json!({
            "prompt_text":"Run one read-only shell command and paste its raw output in a code block.",
            "metadata":{"execution_mode":"apply","agentRoutingPreflight":{},"runtimeExpectations":{
                "workspaceFileChanges":false,"commandExecution":true,"genericMcpToolExecution":false
            }}
        }),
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
    };
    let (sender, mut messages) = tokio::sync::mpsc::unbounded_channel();
    let execution = tokio::time::timeout(
        Duration::from_secs(90),
        processor.run_apply_job(
            &registration_for_live(Uuid::new_v4()),
            &job,
            true,
            Some(JobProgress {
                sender,
                status: Arc::new(AtomicBool::new(true)),
                reply_draft: Some(draft_sender),
            }),
            None,
            None,
        ),
    )
    .await
    .context("evidence-retry job timed out")?
    .context("evidence-retry job failed")?;

    let mut retry_reasons = Vec::new();
    let mut retry_lines = Vec::new();
    while let Ok(message) = messages.try_recv() {
        if let Some(metadata) = message.metadata
            && metadata.get("kind").and_then(Value::as_str) == Some("codex_retry")
        {
            retry_reasons.push(metadata["reason"].clone());
            retry_lines.push((
                metadata["activity"]["key"].clone(),
                metadata["activity"]["live"].clone(),
            ));
        }
    }
    if case == Case::Question {
        assert_eq!(retry_reasons, Vec::<Value>::new());
        let requests = state.requests.lock().unwrap().clone();
        assert_eq!(requests.len(), 1, "the question is the turn's answer");
        // The model was told how to ask, and its reply's grammar has room for it.
        assert!(requests[0]["input"].to_string().contains("request_choice"));
        assert!(
            requests[0]["text"]["format"]["schema"]
                .to_string()
                .contains("\"recommended\""),
            "{}",
            requests[0]["text"]
        );
        assert_eq!(
            execution.summary,
            "Every hour is the fastest repeat.\n\nWhat would you like?\n\n\
             1. Every hour (recommended)\n2. Just once, now"
        );
        assert!(
            execution.artifacts.contains(&json!({
                "kind":"agent/choice-question",
                "question":"What would you like?",
                "options":[{"label":"Every hour","recommended":true},{"label":"Just once, now"}]
            })),
            "{:?}",
            execution.artifacts
        );
        drop(settings);
        drop(proxy_guard);
        drop(stub_guard);
        proxy_task.await??;
        stub_task.await??;
        return Ok(());
    }
    assert_eq!(retry_reasons, vec![json!("missing_command_observation")]);
    // Nothing failed that the person saw: the line reads "Working…", not "Trying again…".
    assert_eq!(
        retry_lines,
        vec![(json!("runtime/evidence-retry"), json!("Working"))]
    );
    let requests = state.requests.lock().unwrap().clone();
    if case == Case::CoinFlip {
        assert_eq!(requests.len(), 4, "a command and an answer, twice");
    } else {
        assert_eq!(requests.len(), 3, "command, first answer, retry answer");
    }
    // The first answer was written before the retry's first request, and the chat never showed
    // it: the runtime had not accepted what it rests on.
    let shown = state.drafts_as_asked.lock().unwrap().clone();
    assert_eq!(shown, vec![ReplyDraft::default(); requests.len()]);
    // The command really ran: its output went back to the model.
    let tool_output = requests[1]["input"]
        .as_array()
        .context("provider input items")?
        .iter()
        .filter(|item| item["type"] == "function_call_output")
        .map(|item| item["output"].to_string())
        .collect::<String>();
    assert!(tool_output.contains(WITNESS), "tool output: {tool_output}");

    let artifact = |kind: &str| {
        execution
            .artifacts
            .iter()
            .any(|artifact| artifact.get("kind").and_then(Value::as_str) == Some(kind))
    };
    match case {
        Case::UnsupportedRead => {
            assert_eq!(execution.summary, Case::first_answer());
            assert!(artifact("codex/final-message-kept-from-attempt"));
        }
        Case::EchoOnly => {
            assert!(
                !execution.summary.contains(WITNESS),
                "summary: {}",
                execution.summary
            );
            assert!(!artifact("codex/final-message-kept-from-attempt"));
        }
        Case::CoinFlip => {
            assert_eq!(execution.summary, RETRY_ANSWER);
            // Its words are the first the chat shows, as they are written.
            assert_eq!(
                *state.draft.borrow(),
                ReplyDraft {
                    progress_note: None,
                    segment: 1,
                    text: RETRY_ANSWER.to_string(),
                }
            );
        }
        Case::Question => unreachable!("checked above"),
    }
    // An empty retry ran without accepted evidence either way.
    assert_eq!(
        artifact("codex/command-observation-missing-after-retry"),
        case != Case::CoinFlip
    );

    drop(settings);
    drop(proxy_guard);
    drop(stub_guard);
    proxy_task.await??;
    stub_task.await??;
    Ok(())
}

/// The retry after a browser card refused for what its task says, whose line reads as this
/// retry's does ("Working…").
#[path = "refused_card.rs"]
mod refused_card;
