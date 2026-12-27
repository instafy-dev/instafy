//! What a run of an automation that notifies only when there is something to
//! report leaves behind (docs/Automations.md). An agent works before it
//! answers: it says a few words and takes steps, and neither makes a result of
//! a run that ends on the decline word.
use super::*;

const PROMPT: &str = "Check whether dependency versions changed and report the changes.";

/// A leased run whose agent may end it with nothing to say.
pub(super) struct QuietRun {
    pub(super) pool: PgPool,
    pub(super) state: AppState,
    pub(super) token: String,
    pub(super) conversation_id: Uuid,
    pub(super) job_id: Uuid,
    pub(super) run_id: Uuid,
}

impl QuietRun {
    pub(super) async fn post(&self, path: &str, body: serde_json::Value) -> anyhow::Result<()> {
        let status = post_agent_endpoint(&self.state, &self.token, path, body).await?;
        anyhow::ensure!(status == StatusCode::OK, "{path} answered {status}");
        Ok(())
    }

    /// Words of the agent's as both engines post them, with their phase.
    pub(super) async fn says(&self, words: &str, phase: &str) -> anyhow::Result<()> {
        self.post(
            "/agent/message",
            json!({
                "job_id": self.job_id, "content": words, "message_type": "status",
                "metadata": { "kind": "agent_message", "event": {
                    "type": "item.completed",
                    "item": { "type": "agent_message", "phase": phase, "text": words }
                }}
            }),
        )
        .await
    }

    pub(super) async fn takes_a_step(&self, message_type: &str) -> anyhow::Result<()> {
        for status in ["in_progress", "completed"] {
            self.post(
                "/agent/message",
                json!({
                    "job_id": self.job_id, "content": format!("{message_type} {status}"),
                    "message_type": message_type,
                    "metadata": { "kind": "step", "itemId": "step-1", "status": status }
                }),
            )
            .await?;
        }
        Ok(())
    }

    pub(super) async fn ends_with(&self, summary: &str) -> anyhow::Result<()> {
        self.post(
            "/agent/complete",
            json!({ "job_id": self.job_id, "outcome": "succeeded", "summary": summary }),
        )
        .await
    }

    /// Octo's rows in the thread, oldest first.
    pub(super) async fn assistant_rows(&self) -> anyhow::Result<Vec<(String, serde_json::Value)>> {
        Ok(self
            .pool
            .get()
            .await?
            .query(
                "select content, metadata from conversation_messages
                 where conversation_id = $1 and role = 'assistant'
                   and coalesce(metadata ->> 'kind', '') <> 'runtime_alert'
                 order by created_at, id",
                &[&self.conversation_id],
            )
            .await?
            .iter()
            .map(|row| {
                (
                    row.get("content"),
                    row.get::<_, PgJson<serde_json::Value>>("metadata").0,
                )
            })
            .collect())
    }

    pub(super) async fn chat_preview(&self) -> anyhow::Result<Option<String>> {
        Ok(self
            .pool
            .get()
            .await?
            .query_one(
                "select last_message_preview from conversations where id = $1",
                &[&self.conversation_id],
            )
            .await?
            .get(0))
    }

    /// Home shows the run at work, as it does once a runtime has taken it.
    async fn shows_on_home(&self) -> anyhow::Result<()> {
        let mut connection = self.pool.get().await?;
        let transaction = connection.transaction().await?;
        let project_id: Uuid = transaction
            .query_one("select project_id from runs where id = $1", &[&self.run_id])
            .await?
            .get(0);
        crate::activity::record_run_started(
            &transaction,
            &project_id,
            &self.run_id,
            Some(self.conversation_id),
            None,
            &json!({}),
        )
        .await
        .expect("a started row");
        transaction.commit().await?;
        Ok(())
    }

    /// What Home's feed says of the run once it has started, oldest first.
    pub(super) async fn home_rows(&self) -> anyhow::Result<Vec<(String, Option<String>)>> {
        Ok(self
            .pool
            .get()
            .await?
            .query(
                "select kind, preview from activity_events
                 where run_id = $1 and kind <> 'run.started' order by id",
                &[&self.run_id],
            )
            .await?
            .iter()
            .map(|row| (row.get(0), row.get(1)))
            .collect())
    }
}

/// Runs `body` on a leased run of such an automation, once per `variants`
/// entry, each in a thread of its own.
async fn with_quiet_runs<F, Fut>(label: &str, variants: &[&str], body: F) -> anyhow::Result<()>
where
    F: Fn(QuietRun, String) -> Fut,
    Fut: std::future::Future<Output = anyhow::Result<()>>,
{
    let pool = require_origin_test_pool(label).await?;
    let (owner, teammate) = (Uuid::new_v4(), Uuid::new_v4());
    let (org_id, project_id) = (Uuid::new_v4(), Uuid::new_v4());
    ensure_test_user(&pool, &owner).await?;
    ensure_test_user(&pool, &teammate).await?;
    let result = with_shared_db_fixture(
        SharedDbFixture {
            organizations: vec![org_id],
            projects: vec![project_id],
        },
        async {
            seed_group_participation_project(&pool, &org_id, &project_id, &owner, &teammate, label)
                .await?;
            pool.get()
                .await?
                .execute(
                    "insert into user_credentials (
                         id, user_id, kind, label, nonce_b64, ciphertext_b64, metadata, is_default
                     ) values ($1, $2, 'openai_api_key', 'Quiet automation',
                               'test-nonce', 'test-ciphertext', '{}'::jsonb, true)",
                    &[&Uuid::new_v4(), &owner],
                )
                .await?;
            let config = build_app_config(
                test_origin_private_key(),
                test_origin_public_key(),
                "quiet-automation",
            );
            let state = build_test_state(pool.clone(), config.clone());
            for variant in variants {
                let conversation_id = Uuid::new_v4();
                let connection = pool.get().await?;
                connection
                    .execute(
                        "insert into conversations (
                             id, project_id, created_by, metadata, visibility, thread_kind
                         ) values ($1, $2, $3, '{}'::jsonb, 'private', 'automation')",
                        &[&conversation_id, &project_id, &owner],
                    )
                    .await?;
                connection
                    .execute(
                        "insert into conversation_participants (
                             conversation_id, user_id, role, added_by
                         ) values ($1, $2, 'owner', $2)",
                        &[&conversation_id, &owner],
                    )
                    .await?;
                // Paused, so no scheduler tick of another test starts it.
                connection
                    .execute(
                        "insert into automations (
                             id, project_id, user_id, name, prompt_text, schedule_kind,
                             interval_hours, timezone, runtime_mode, conversation_id, status,
                             silent_when_nothing_to_report
                         ) values ($1, $2, $3, 'Dependency check', $4, 'hourly', 24, 'UTC',
                                   'existing', $5, 'paused', true)",
                        &[
                            &Uuid::new_v4(),
                            &project_id,
                            &owner,
                            &PROMPT,
                            &conversation_id,
                        ],
                    )
                    .await?;
                drop(connection);
                let mut request = ambient_group_dispatch_request(&project_id, &conversation_id)?;
                request.prompt_text = PROMPT.to_string();
                request.thread_kind = Some("automation".to_string());
                request.conversation_metadata = Some(json!({ "visibility": "private" }));
                request.allow_silent_automation_decline = true;
                let run_id = dispatch::process_dispatch_prompt(
                    &state,
                    &RequestContext {
                        user_id: Some(owner),
                        is_service_role: false,
                        scoped_claims: None,
                    },
                    request,
                )
                .await
                .map_err(|error| controller_error("dispatch a quiet automation", error))?
                .run_id
                .expect("a queued run");
                let job_id: Uuid = pool
                    .get()
                    .await?
                    .query_one("select id from agent_jobs where run_id = $1", &[&run_id])
                    .await?
                    .get(0);
                let token =
                    lease_job_to_space_runtime(&pool, &config, &project_id, &job_id).await?;
                body(
                    QuietRun {
                        pool: pool.clone(),
                        state: state.clone(),
                        token,
                        conversation_id,
                        job_id,
                        run_id,
                    },
                    variant.to_string(),
                )
                .await?;
            }
            Ok(())
        },
    )
    .await;
    let owner_cleanup = cleanup_test_user(&pool, &owner).await;
    let teammate_cleanup = cleanup_test_user(&pool, &teammate).await;
    result?;
    owner_cleanup?;
    teammate_cleanup
}

/// Dec 24, on the author's own Claude Code: "I'll check the dependency versions
/// first.", a file read, NO_RESPONSE. The thread got "NO_RESPONSE" as Octo's
/// answer, Home a reply for each of the two, and the owner a notice that the
/// automation had completed, on every run of an automation set to notify only
/// when there is something to report.
#[tokio::test]
async fn a_quiet_run_stays_quiet_after_words_and_steps() -> anyhow::Result<()> {
    with_quiet_runs(
        "quiet-after-words",
        // Claude Code gives its answer with its completion alone; Codex also
        // streams it. A to-do list is a step like any other, and a run may
        // decline at once.
        &[
            "mcp_tool_call",
            "todo_list",
            "command_execution, streamed",
            "",
        ],
        |run, variant| async move {
            let step = variant.split(',').next().unwrap();
            run.shows_on_home().await?;
            let before = conversation_notification_rows(&run.pool, &run.conversation_id).await?;
            let preview = run.chat_preview().await?;
            let mut did = Vec::new();
            if !step.is_empty() {
                const WORDS: &str = "I'll check the dependency versions first.";
                run.says(WORDS, "commentary").await?;
                run.takes_a_step(step).await?;
                did = vec![
                    WORDS.to_string(),
                    format!("{step} in_progress"),
                    format!("{step} completed"),
                ];
            }
            assert_eq!(
                run.chat_preview().await?,
                preview,
                "{variant}: the chat keeps its place in the lists while the run may end quietly"
            );
            if variant.ends_with("streamed") {
                run.says("NO_RESPONSE", "final_answer").await?;
            }
            let _watch = run.state.events.watch_project(
                run.pool
                    .get()
                    .await?
                    .query_one("select project_id from runs where id = $1", &[&run.run_id])
                    .await?
                    .get(0),
            );
            let mut events = run.state.events.subscribe();
            run.ends_with("NO_RESPONSE").await?;

            // Its words and steps stay to be read in the thread, and a line
            // that is no message of its own ends the turn.
            let (mut contents, rows): (Vec<_>, Vec<_>) =
                run.assistant_rows().await?.into_iter().unzip();
            assert_eq!(
                contents.pop().as_deref(),
                Some(crate::group_participation::NOTHING_TO_REPORT),
                "{variant}"
            );
            assert_eq!(contents, did, "{variant}");
            let line = rows.last().unwrap();
            assert_eq!(line["presentation"], json!({ "hidden": true }), "{line}");
            assert_eq!(line["messageType"], json!("status"));
            assert_eq!(line["outcome"], json!("succeeded"));
            assert_eq!(line["jobId"], json!(run.job_id));
            assert_eq!(line["agent"]["handle"], json!("octo"));
            assert_eq!(
                line["details"],
                json!({ "kind": crate::group_participation::NOTHING_TO_REPORT_KIND })
            );
            assert_eq!(
                line["turnSteps"].is_object(),
                !["todo_list", ""].contains(&step),
                "{variant}: the steps go with the line, as with any reply: {line}"
            );
            let mut published = 0;
            while let Ok(event) = events.try_recv() {
                if event.kind == "conversation.message_created"
                    && event.data["role"] == "assistant"
                    && event.run_id == Some(run.run_id)
                {
                    published += 1;
                    assert_eq!(
                        event.data["content"],
                        json!(crate::group_participation::NOTHING_TO_REPORT)
                    );
                    assert_eq!(
                        event.data["metadata"]["presentation"],
                        json!({ "hidden": true })
                    );
                }
            }
            assert_eq!(published, 1, "{variant}: an open thread hears of the end");

            // Nobody is told of the run.
            assert_eq!(
                conversation_notification_rows(&run.pool, &run.conversation_id).await?,
                before,
                "{variant}"
            );
            // A Home that showed it at work hears only that it is over.
            assert_eq!(
                run.home_rows().await?,
                [("run.quiet".to_string(), None)],
                "{variant}"
            );
            assert_eq!(run.chat_preview().await?, preview, "{variant}");

            // The records say what happened, the run in words a person reads.
            let mut connection = run.pool.get().await?;
            let row = connection
                .query_one(
                    "select r.status, r.last_message, r.metadata -> 'groupParticipation' as run,
                            j.summary, j.payload #> '{metadata,groupParticipation}' as job
                     from runs r join agent_jobs j on j.run_id = r.id where r.id = $1",
                    &[&run.run_id],
                )
                .await?;
            let declined = crate::group_participation::agent_stayed_out_marker(
                crate::group_participation::AGENT_DECLINED_REASON,
                Some(crate::group_participation::AUTOMATION_NOTHING_TO_REPORT_REASON),
            );
            assert_eq!(row.get::<_, String>("status"), "success");
            assert_eq!(
                row.get::<_, Option<String>>("last_message").as_deref(),
                Some(crate::group_participation::NOTHING_TO_REPORT)
            );
            assert_eq!(
                row.get::<_, Option<String>>("summary").as_deref(),
                Some("NO_RESPONSE")
            );
            for marker in ["run", "job"] {
                assert_eq!(
                    row.get::<_, PgJson<serde_json::Value>>(marker).0,
                    declined,
                    "{variant}: {marker}"
                );
            }

            // The next run's agent does not read the line as an answer it gave.
            let transaction = connection.transaction().await?;
            let history = crate::agent::load_conversation_history_for_agent(
                &transaction,
                &run.conversation_id,
                None,
                Some("octo"),
                None,
                50,
            )
            .await
            .map_err(|error| controller_error("load the history", error))?;
            assert_eq!(
                history
                    .iter()
                    .map(|entry| (entry["role"].clone(), entry["content"].clone()))
                    .collect::<Vec<_>>(),
                [(json!("user"), json!(PROMPT))],
                "{variant}"
            );
            Ok(())
        },
    )
    .await
}

/// The same run with something to say: only its answer is told, once.
#[tokio::test]
async fn a_quiet_automation_still_reports_what_it_finds() -> anyhow::Result<()> {
    with_quiet_runs(
        "quiet-with-a-finding",
        &["mcp_tool_call"],
        |run, step| async move {
            const FINDING: &str = "Two dependencies changed: left-pad and lodash.";
            let before = conversation_notification_rows(&run.pool, &run.conversation_id).await?;
            run.says("I'll check the dependency versions first.", "commentary")
                .await?;
            run.takes_a_step(&step).await?;
            run.ends_with(FINDING).await?;

            let rows = run.assistant_rows().await?;
            assert_eq!(rows.len(), 4, "{rows:?}");
            let (content, metadata) = &rows[3];
            assert_eq!(content, FINDING);
            assert_eq!(metadata["presentation"], serde_json::Value::Null);
            assert_eq!(metadata["messageType"], serde_json::Value::Null);
            assert_eq!(run.chat_preview().await?.as_deref(), Some(FINDING));
            let told: Vec<String> = conversation_notification_rows(&run.pool, &run.conversation_id)
                .await?
                .difference(&before)
                .map(|(_, event_name, _)| event_name.clone())
                .collect();
            assert_eq!(told, ["automation.completed"]);
            assert_eq!(
                run.home_rows().await?,
                ["run.finished", "conversation.reply"]
                    .map(|kind| (kind.to_string(), Some(FINDING.to_string())))
            );
            let last_message: Option<String> = run
                .pool
                .get()
                .await?
                .query_one(
                    "select last_message from runs where id = $1",
                    &[&run.run_id],
                )
                .await?
                .get(0);
            assert_eq!(last_message.as_deref(), Some(FINDING));
            Ok(())
        },
    )
    .await
}
