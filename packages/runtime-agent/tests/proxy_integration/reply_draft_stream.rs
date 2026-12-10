//! A chat turn's reply reaches its draft while the model still writes it:
//! the embedded Codex runtime reads a provider that streams the answer in
//! pieces over seconds, and the job's draft holds each piece's summary text
//! well before the next piece is sent. So does the answer of a turn that must
//! run a command, once the command has run. All traffic passes through the real
//! Instafy proxy to an inert localhost SSE provider; no external model is called.

use super::*;
use futures_util::StreamExt;
use std::sync::Mutex as StdMutex;
use tokio::sync::watch;

use runtime_agent::jobs::ReplyDraft;

const CHILD: &str = "INSTAFY_REPLY_DRAFT_STREAM_TEST_CHILD";
const PROVIDER_KEY: &str = "inert-reply-draft-provider-key";
const FIRST: &str = "{\"summary\":\"The deployment is ready.";
const SECOND: &str =
    " Nothing else changed.\",\"code\":\"\",\"suggestions\":[],\"files\":[],\"actions\":[]}";
const SUMMARY: &str = "The deployment is ready. Nothing else changed.";
const PAUSE: Duration = Duration::from_millis(1_500);

#[derive(Clone, Copy, PartialEq, Eq)]
enum Turn {
    Structured,
    Plain,
    /// Must run a command, and the runtime ran it before the model's first request.
    CommandRanBefore,
    /// Must run a command, which the model asks for before it answers.
    CommandRunsFirst,
}

#[test]
fn a_streamed_answer_reaches_the_reply_draft_piece_by_piece() -> Result<()> {
    run_fixture(
        Turn::Structured,
        "reply_draft_stream::a_streamed_answer_reaches_the_reply_draft_piece_by_piece",
    )
}

#[test]
fn a_plain_final_answer_reaches_the_reply_draft_piece_by_piece() -> Result<()> {
    run_fixture(
        Turn::Plain,
        "reply_draft_stream::a_plain_final_answer_reaches_the_reply_draft_piece_by_piece",
    )
}

#[test]
fn an_answer_streams_when_its_turns_command_ran_before_the_model() -> Result<()> {
    run_fixture(
        Turn::CommandRanBefore,
        "reply_draft_stream::an_answer_streams_when_its_turns_command_ran_before_the_model",
    )
}

#[test]
fn an_answer_streams_once_its_turn_has_run_the_command_it_must() -> Result<()> {
    run_fixture(
        Turn::CommandRunsFirst,
        "reply_draft_stream::an_answer_streams_once_its_turn_has_run_the_command_it_must",
    )
}

fn run_fixture(turn: Turn, test_name: &str) -> Result<()> {
    if std::env::var(CHILD).as_deref() != Ok("1") {
        return run_isolated_fixture(CHILD, test_name, "reply-draft-stream");
    }

    const STACK: usize = 32 * 1024 * 1024;
    std::thread::Builder::new()
        .name("reply-draft-stream".to_string())
        .stack_size(STACK)
        .spawn(move || {
            tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .worker_threads(2)
                .thread_stack_size(STACK)
                .build()?
                .block_on(run_turn(turn))
        })?
        .join()
        .map_err(|_| anyhow::anyhow!("reply-draft-stream fixture panicked"))?
}

struct Provider {
    turn: Turn,
    /// Whether the model asked for its command already.
    asked: AtomicBool,
    /// When each answer piece went out.
    sent: StdMutex<Vec<Instant>>,
}

fn sse(event: Value) -> Event {
    Event::default().data(event.to_string())
}

/// The model's first answer in a turn that runs its command itself: the command.
fn command_call() -> axum::response::Response {
    let id = format!("resp_{}", Uuid::new_v4());
    let call = json!({
        "id": "tool_status", "type": "function_call", "name": "exec_command",
        "call_id": "call_status", "status": "completed",
        "arguments": json!({ "cmd": "cat status.txt", "max_output_tokens": 64 }).to_string(),
    });
    let events = [
        json!({ "type": "response.created", "response": { "id": id, "status": "in_progress", "output": [] } }),
        json!({ "type": "response.output_item.done", "output_index": 0, "item": call }),
        json!({ "type": "response.completed", "response": {
            "id": id, "object": "response", "status": "completed", "model": "gpt-5.5", "output": [call],
            "usage": { "input_tokens": 40, "output_tokens": 12, "total_tokens": 52 },
        } }),
    ];
    Sse::new(stream::iter(
        events.map(|event| Ok::<Event, Infallible>(sse(event))),
    ))
    .into_response()
}

async fn provider_request(
    State(state): State<Arc<Provider>>,
    headers: HeaderMap,
    Json(_body): Json<Value>,
) -> axum::response::Response {
    assert_eq!(
        headers.get("authorization").and_then(|v| v.to_str().ok()),
        Some(format!("Bearer {PROVIDER_KEY}").as_str())
    );
    if state.turn == Turn::CommandRunsFirst && !state.asked.swap(true, Ordering::SeqCst) {
        return command_call();
    }
    let plain = state.turn == Turn::Plain;
    let first_text = if plain {
        "The deployment is ready."
    } else {
        FIRST
    };
    let second_text = if plain {
        " Nothing else changed."
    } else {
        SECOND
    };
    let full_text = format!("{first_text}{second_text}");
    let response_id = format!("resp_{}", Uuid::new_v4());
    let item_id = format!("msg_{}", Uuid::new_v4());
    let item = |text: &str| {
        json!({
            "id": item_id, "type": "message", "role": "assistant", "status": "completed",
            "phase": "final_answer",
            "content": [{ "type": "output_text", "text": text }],
        })
    };
    let response = |status: &str| {
        json!({
            "id": response_id, "object": "response", "status": status, "model": "gpt-5.5",
            "output": if status == "completed" { json!([item(&full_text)]) } else { json!([]) },
            "usage": { "input_tokens": 40, "output_tokens": 12, "total_tokens": 52 },
        })
    };
    let opening = vec![
        sse(json!({ "type": "response.created", "response": response("in_progress") })),
        sse(json!({
            "type": "response.output_item.added",
            "output_index": 0,
            "item": { "id": item_id, "type": "message", "role": "assistant", "status": "in_progress", "phase": "final_answer", "content": [] },
        })),
    ];
    let delta = |text: &str| {
        sse(json!({
            "type": "response.output_text.delta",
            "item_id": item_id, "output_index": 0, "content_index": 0, "delta": text,
        }))
    };
    let first = delta(first_text);
    let second = delta(second_text);
    let closing = vec![
        sse(
            json!({ "type": "response.output_item.done", "output_index": 0, "item": item(&full_text) }),
        ),
        sse(json!({ "type": "response.completed", "response": response("completed") })),
    ];
    let events = stream::iter(opening.into_iter().map(Ok::<Event, Infallible>))
        .chain(stream::once({
            let state = state.clone();
            async move {
                state.sent.lock().unwrap().push(Instant::now());
                Ok(first)
            }
        }))
        .chain(stream::once({
            let state = state.clone();
            async move {
                sleep(PAUSE).await;
                state.sent.lock().unwrap().push(Instant::now());
                Ok(second)
            }
        }))
        .chain(stream::iter(closing.into_iter().map(Ok)));
    Sse::new(events).into_response()
}

async fn run_turn(turn: Turn) -> Result<()> {
    let _env = env_guard().await;
    let workspace_root = TempDir::new()?;
    let runtime_home = TempDir::new()?;
    let project_id = Uuid::new_v4();
    let workspace = workspace_root.path().join(project_id.to_string());
    fs::create_dir_all(&workspace)?;
    fs::write(workspace.join("status.txt"), "ready\n")?;
    let auth_path = runtime_home.path().join("auth.json");
    fs::write(
        &auth_path,
        json!({ "OPENAI_API_KEY": PROVIDER_KEY }).to_string(),
    )?;
    let mut settings = Vec::new();
    for (key, value) in [
        ("PROXY_REQUIRE_CONTROLLER_AUTH", "false"),
        ("PROXY_REQUIRE_CREDENTIAL_CLAIM", "false"),
        ("PROXY_STREAM_PASSTHROUGH", "true"),
        ("OPENAI_API_KEY", PROVIDER_KEY),
        ("CODEX_API_KEY", PROVIDER_KEY),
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

    let state = Arc::new(Provider {
        turn,
        asked: AtomicBool::new(false),
        sent: StdMutex::new(Vec::new()),
    });
    let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
    let upstream = listener.local_addr()?;
    let app = Router::new()
        .route("/v1/responses", post(provider_request))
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
    settings.push(EnvGuard::set(
        "CODEX_OPENAI_ENDPOINT",
        format!("http://{upstream}/v1/responses"),
    ));
    let port = reserve_port()?;
    let proxy_address = SocketAddr::from(([127, 0, 0, 1], port));
    let (proxy_shutdown, proxy_rx) = oneshot::channel();
    let proxy_task = tokio::spawn(proxy::run_proxy_with_shutdown(
        proxy_address,
        Some(auth::Credentials::ApiKey {
            key: PROVIDER_KEY.to_string(),
            endpoint: None,
            default_model: Some("gpt-5.5".to_string()),
        }),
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

    let config = Arc::new(Config {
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
    });
    let job = LeaseJob {
        id: Uuid::new_v4(),
        intent: Some("feature".to_string()),
        project_id: Some(project_id),
        run_id: Some(Uuid::new_v4()),
        conversation_id: Some(Uuid::new_v4()),
        session_id: None,
        credential_id: None,
        payload: json!({
            "prompt_text": "Is the deployment ready? Don't change any files.",
            "metadata": {
                "execution_mode": "apply",
                "replyContext": if turn == Turn::Plain { json!({"kind":"message_selection","action":"summarize"}) } else { Value::Null },
                "agentRoutingPreflight": if turn == Turn::CommandRanBefore { json!({"observationCommands":["pwd"]}) } else { json!({}) },
                "runtimeExpectations": {
                    "workspaceFileChanges": false,
                    "commandExecution": matches!(turn, Turn::CommandRanBefore | Turn::CommandRunsFirst),
                    "genericMcpToolExecution": false,
                },
            },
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

    // Every draft the job writes, and when.
    let (draft_sender, mut drafts) = watch::channel(ReplyDraft::default());
    let observed = Arc::new(StdMutex::new(Vec::<(Instant, String)>::new()));
    let watcher = tokio::spawn({
        let observed = observed.clone();
        async move {
            while drafts.changed().await.is_ok() {
                let text = drafts.borrow_and_update().text.clone();
                observed.lock().unwrap().push((Instant::now(), text));
            }
        }
    });
    let (sender, _messages) = tokio::sync::mpsc::unbounded_channel();
    let execution = JobProcessor::new(config)
        .run_apply_job(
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
        )
        .await
        .context("streamed chat job")?;
    watcher.await?;
    assert_eq!(execution.summary, SUMMARY);

    let sent = state.sent.lock().unwrap().clone();
    assert_eq!(
        sent.len(),
        2,
        "the provider sent one answer, in two pieces: nothing made the runtime ask again"
    );
    let observed = observed.lock().unwrap().clone();
    let first_piece = observed
        .iter()
        .find(|(_, text)| text == "The deployment is ready.")
        .context("a draft of the first piece alone")?;
    println!(
        "[reply-draft] first piece drafted {:?} after the provider sent it",
        first_piece.0.duration_since(sent[0])
    );
    assert!(
        first_piece.0 < sent[1],
        "the first piece was drafted before the second was sent: {observed:?}"
    );
    assert!(
        first_piece.0.duration_since(sent[0]) < Duration::from_secs(1),
        "the first piece was drafted within a second of being sent"
    );
    assert_eq!(
        observed.last().map(|(_, text)| text.as_str()),
        Some(SUMMARY)
    );

    drop(proxy_guard);
    proxy_task.await??;
    drop(stub_guard);
    stub_task.await??;
    drop(settings);
    Ok(())
}
