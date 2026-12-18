//! A coordinator supplies the entire input for a read-only research step.
//! Keep workspace files, thread history, tools and action parsing out of it.

use super::*;
use crate::task_usage::{UsageCounts, UsageOutcome};

/// Missing marker means an ordinary turn. An inconsistent marker must fail
/// closed, even if an older caller also provided a different engine or scope.
pub(crate) fn prompt(job: &LeaseJob) -> Result<Option<&str>> {
    let payload = &job.payload;
    let meta = &payload["metadata"];
    let Some(id) = meta.get("researchAgentId") else {
        return Ok(None);
    };
    if job.engine.is_some()
        || job.intent.as_deref() != Some("feature")
        || job.credential_id.is_none()
        || is_bounded_job(job)
        || is_multi_agent_worker_job(job)
        || id.as_str().and_then(|s| Uuid::parse_str(s).ok()).is_none()
        || id != &meta["agent"]["id"]
        || meta["writeScope"]["mode"] != "read_only"
        || meta["agent"]["writeScope"]["mode"] != "read_only"
        || meta["execution_mode"] != "plan_only"
        || meta["executionMode"] != "shared_read"
        || meta["workspaceMode"] != "shared_read"
        || payload["executionMode"] != "shared_read"
        || meta["writeIntent"] != false
        || payload["writeIntent"] != false
    {
        bail!("Research requires the assigned read-only agent and its proxy connection.");
    }
    let text = payload["prompt_text"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .context("Missing research input")?;
    Ok(Some(text))
}

pub(super) async fn run(
    job: &LeaseJob,
    text: &str,
    task: &TaskUsage,
    files: &turn_continuation::TurnFiles,
    cancel: Option<&JobCancelSignal>,
) -> Result<JobExecution> {
    // Model and route overrides are process-wide. Only the leased job's own
    // envelope can authorize a request. No registration fallback.
    let _guard = JOB_PROCESS_ENV_LOCK.lock().await;
    let envelope = crate::job_proxy_auth::require_grant(job.proxy.as_ref())?;
    let _proxy_env = ProxyEnvGuard::new(envelope);
    let mut config = direct_worker_proxy_config(
        Some(envelope),
        crate::job_model::resolve_for_installed_job("research").id,
        sequential_job_reasoning_effort(
            job,
            text,
            false,
            runtime_job_expectations_for_execution(&job.payload, false),
        ),
    )?;
    confirm_lease_held(cancel, "before the research request").await?;
    config.run_timeout = files.limit();
    if config.run_timeout.is_some_and(|limit| limit.is_zero()) {
        bail!("Research request timed out.");
    }
    let result = complete(&config, text, task);
    match cancel {
        Some(signal) => tokio::select! {
            biased;
            _ = signal.cancelled() => bail!("job lease lost during the research request"),
            result = result => result,
        },
        None => result.await,
    }
}

async fn complete(
    config: &DirectWorkerProxyConfig,
    text: &str,
    task: &TaskUsage,
) -> Result<JobExecution> {
    let request = json!({
        "model": config.model,
        "reasoning_effort": config.reasoning_effort,
        "stream": false,
        "instructions": "Use only the supplied material. Return the requested answer without taking any actions.",
        "tool_choice": "none",
        "tools": [],
        "metadata": {"instafyPlainTextCompletion":true},
        "messages": [{"role":"user","content":text}],
    });
    let client = crate::model_http::client()?;
    let attempt = task.call(UsagePhase::Main).start_attempt(1);
    attempt.requested_model(&config.model);
    let send = post_scoped_worker_json(
        &client,
        &config.chat_completions_endpoint,
        &config.api_key,
        &request,
    );
    let response = match crate::codex::optional_timeout(config.run_timeout, send).await {
        Err(_) => {
            attempt.finish(UsageOutcome::Timeout);
            bail!("Research request timed out.");
        }
        Ok(Err(error)) => {
            attempt.finish(UsageOutcome::Error);
            return Err(error);
        }
        Ok(Ok(response)) => response,
    };
    attempt.observe_response(
        response["id"].as_str().unwrap_or_default(),
        counts(&response["usage"]),
    );
    let choice = &response["choices"][0];
    let Some(summary) = extract_direct_worker_summary(&response)
        .filter(|s| !s.trim().is_empty())
        .filter(|_| choice["finish_reason"].as_str().is_none_or(|r| r == "stop"))
        .filter(|_| {
            choice["message"]["tool_calls"]
                .as_array()
                .is_none_or(Vec::is_empty)
        })
    else {
        attempt.finish(UsageOutcome::Error);
        bail!("Research returned no complete text answer.");
    };
    attempt.completed();
    attempt.finish(UsageOutcome::Success);
    Ok(JobExecution {
        summary,
        suggested_replies: Vec::new(),
        provider: "openai-proxy-chat".to_string(),
        artifacts: Vec::new(),
        provider_conversation_state: None,
        messages: Vec::new(),
        messages_streamed: false,
        final_messages: Vec::new(),
    })
}

/// Chat Completions names the input and output counters differently from
/// Responses. Leave absent or invalid totals unknown in the task receipt.
fn counts(usage: &JsonValue) -> Option<UsageCounts> {
    let detail = |path| match usage.pointer(path) {
        None => Some(0),
        Some(count) => count.as_i64(),
    };
    Some(UsageCounts {
        input_tokens: usage["prompt_tokens"].as_i64()?,
        output_tokens: usage["completion_tokens"].as_i64()?,
        total_tokens: usage["total_tokens"].as_i64()?,
        cached_input_tokens: detail("/prompt_tokens_details/cached_tokens")?,
        cache_write_input_tokens: detail("/prompt_tokens_details/cache_write_tokens")?,
        reasoning_output_tokens: detail("/completion_tokens_details/reasoning_tokens")?,
    })
}

#[cfg(test)]
mod tests {
    use super::super::tests::test_lease_job;
    use super::*;

    fn step() -> LeaseJob {
        let id = Uuid::new_v4();
        let mut job = test_lease_job(
            Some("feature"),
            json!({
                "prompt_text": "Just this input",
                "executionMode": "shared_read", "writeIntent": false,
                "metadata": {
                    "researchAgentId": id, "agent": {"id": id, "writeScope":{"mode":"read_only"}},
                    "execution_mode": "plan_only", "workspaceMode": "shared_read",
                    "executionMode": "shared_read", "writeIntent": false,
                    "writeScope": {"mode":"read_only"}
                }
            }),
        );
        job.credential_id = Some(Uuid::new_v4());
        job
    }

    #[test]
    fn research_is_only_for_marked_matching_read_only_proxy_steps() {
        let mut job = step();
        assert_eq!(prompt(&job).unwrap(), Some("Just this input"));
        job.payload["metadata"]
            .as_object_mut()
            .unwrap()
            .remove("researchAgentId");
        assert_eq!(prompt(&job).unwrap(), None);
        for (path, value) in [
            ("/executionMode", json!("shared_write")),
            ("/writeIntent", json!(true)),
            ("/metadata/agent/id", json!(Uuid::new_v4())),
            ("/metadata/agent/writeScope/mode", json!("owned")),
            ("/metadata/writeScope", JsonValue::Null),
            ("/metadata/writeIntent", json!(true)),
            ("/metadata/execution_mode", json!("apply")),
            ("/metadata/workspaceMode", json!("isolated_write")),
            ("/prompt_text", json!(" ")),
        ] {
            let mut job = step();
            *job.payload.pointer_mut(path).unwrap() = value;
            assert!(prompt(&job).is_err(), "{path}");
        }
        let mut local = step();
        local.engine = Some(crate::claude_code::job::ENGINE.into());
        assert!(prompt(&local).is_err());
        let mut managed = step();
        managed.credential_id = None;
        assert!(prompt(&managed).is_err());
    }

    #[tokio::test]
    async fn research_preserves_plain_json_and_usage_without_tools_or_retry() {
        use axum::{extract::State, routing::post};
        const TEXT: &str =
            r#"{"summary":"Keep this JSON","actions":[{"type":"multi_agent_plan"}]}"#;
        type Requests = Arc<Mutex<Vec<JsonValue>>>;
        async fn respond(
            State(sent): State<Requests>,
            axum::Json(body): axum::Json<JsonValue>,
        ) -> axum::Json<JsonValue> {
            let mut requests = sent.lock();
            requests.push(body);
            let reason = if requests.len() == 1 {
                "stop"
            } else {
                "length"
            };
            axum::Json(json!({
                "id":"completion",
                "choices":[{"message":{"content":TEXT}, "finish_reason":reason}],
                "usage":{
                    "prompt_tokens":12, "completion_tokens":9,"total_tokens":21,
                    "prompt_tokens_details":{"cached_tokens":3,"cache_write_tokens":1},
                    "completion_tokens_details":{"reasoning_tokens":2}
                }
            }))
        }
        let requests = Requests::default();
        let router = axum::Router::new()
            .route("/v1/chat/completions", post(respond))
            .with_state(requests.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let config = DirectWorkerProxyConfig {
            run_timeout: None,
            chat_completions_endpoint: format!("http://{url}/v1/chat/completions"),
            api_key: "inert-test-token".into(),
            model: "saved-agent-model".into(),
            reasoning_effort: ReasoningEffort::Low,
        };
        let task = TaskUsage::default();
        let execution = complete(&config, "Only this prompt", &task).await.unwrap();
        assert_eq!(execution.summary, TEXT);
        assert!(execution.final_messages.is_empty() && execution.artifacts.is_empty());
        assert!(complete(&config, "Second prompt", &task).await.is_err());
        server.abort();
        let requests = requests.lock();
        assert_eq!(requests.len(), 2);
        assert_eq!(
            requests[0]["messages"],
            json!([{"role":"user","content":"Only this prompt"}])
        );
        assert_eq!(requests[0]["model"], "saved-agent-model");
        assert_eq!(requests[0]["reasoning_effort"], "low");
        assert_eq!(requests[0]["tools"], json!([]));
        assert_eq!(requests[0]["tool_choice"], "none");
        let receipt = task.artifact().unwrap();
        let calls = &receipt["calls"];
        assert_eq!(calls[0]["usageStatus"], "reported");
        assert_eq!(
            calls[0]["usage"],
            json!({
                "input_tokens":12,"output_tokens":9,"total_tokens":21,
                "cached_input_tokens":3,"cache_write_input_tokens":1,"reasoning_output_tokens":2
            })
        );
        assert_eq!(calls[1]["outcome"], "error");
        assert_eq!(calls[1]["usageStatus"], "partial");
        assert!(counts(&json!({"prompt_tokens":0})).is_none());
    }
}
