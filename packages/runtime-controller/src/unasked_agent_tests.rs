//! What an agent nobody asked shows of itself in a chat with teammates
//! (docs/Group-Conversation-Participation.md): nothing until it says
//! something, and from then on what any turn does.
use super::quiet_automation_tests::QuietRun;
use super::*;

/// What `ambient_group_dispatch_request` sends.
const QUESTION: &str = "Should we keep the blue version?";

/// A turn that nobody asked for, in a chat with a teammate who has it open.
struct UnaskedRun {
    run: QuietRun,
    project_id: Uuid,
    owner: Uuid,
    teammate: Uuid,
    /// The chat's row of the question.
    question_id: Uuid,
    events: tokio::sync::broadcast::Receiver<crate::state::ControllerEvent>,
}

impl std::ops::Deref for UnaskedRun {
    type Target = QuietRun;
    fn deref(&self) -> &QuietRun {
        &self.run
    }
}

impl UnaskedRun {
    /// The owner sends the question to the chat, with `metadata` of the
    /// press that sent it, and the space's runtime takes the turn it starts.
    async fn start(
        state: &AppState,
        project_id: Uuid,
        owner: Uuid,
        teammate: Uuid,
        conversation_id: Uuid,
        metadata: serde_json::Value,
    ) -> anyhow::Result<Self> {
        let pool = &state.pool;
        let mut request = ambient_group_dispatch_request(&project_id, &conversation_id)?;
        for (key, value) in metadata.as_object().unwrap() {
            request.metadata[key.as_str()] = value.clone();
        }
        let run_id = dispatch::process_dispatch_prompt(
            state,
            &RequestContext {
                user_id: Some(owner),
                is_service_role: false,
                scoped_claims: None,
            },
            request,
        )
        .await
        .map_err(|error| controller_error("dispatch an unasked turn", error))?
        .run_id
        .expect("a queued run");
        let row = pool
            .get()
            .await?
            .query_one(
                "select job.id, question.id
                   from agent_jobs job
                   join conversation_messages question
                     on question.run_id = job.run_id and question.role = 'user'
                  where job.run_id = $1",
                &[&run_id],
            )
            .await?;
        let (job_id, question_id) = (row.get(0), row.get(1));
        Ok(Self {
            run: QuietRun {
                pool: pool.clone(),
                state: state.clone(),
                token: lease_job_to_space_runtime(pool, &state.config, &project_id, &job_id)
                    .await?,
                conversation_id,
                job_id,
                run_id,
            },
            project_id,
            owner,
            teammate,
            question_id,
            events: state.events.subscribe(),
        })
    }

    /// The owner writes the same in the chat again, and the agent looks again.
    async fn next(&self) -> anyhow::Result<Self> {
        self.sent_again(json!({})).await
    }

    async fn sent_again(&self, metadata: serde_json::Value) -> anyhow::Result<Self> {
        Self::start(
            &self.state,
            self.project_id,
            self.owner,
            self.teammate,
            self.conversation_id,
            metadata,
        )
        .await
    }

    /// The turn's failure in the chat.
    async fn failure_id(&self) -> anyhow::Result<Uuid> {
        Ok(self
            .pool
            .get()
            .await?
            .query_one(
                "select id from conversation_messages
                  where run_id = $1 and metadata ->> 'outcome' = 'failed'",
                &[&self.run_id],
            )
            .await?
            .get(0))
    }

    /// Makes the turn one of an agent that was asked by name.
    async fn is_asked_for(&self) -> anyhow::Result<()> {
        self.pool
            .get()
            .await?
            .execute(
                "update agent_jobs set payload = payload #- '{metadata,groupParticipation}'
                  where id = $1",
                &[&self.job_id],
            )
            .await?;
        Ok(())
    }

    async fn fails(&self, why: &str) -> anyhow::Result<()> {
        self.completes(json!({ "outcome": "failed", "error_message": why }))
            .await
    }

    /// The words of the turn's rows that open pages were sent since the last
    /// call, in the order they were sent.
    fn sent_to_pages(&mut self) -> Vec<String> {
        let mut sent = Vec::new();
        while let Ok(event) = self.events.try_recv() {
            if event.kind == "conversation.message_created"
                && event.data["role"] == "assistant"
                && event.run_id == Some(self.run.run_id)
                && event.data["metadata"]["kind"] != "runtime_alert"
            {
                sent.push(event.data["content"].as_str().unwrap().to_string());
            }
        }
        sent
    }

    /// What the teammate's page gets when it opens the chat, oldest first.
    async fn page(&self) -> anyhow::Result<Vec<serde_json::Value>> {
        self.rows_of(&format!("/conversations/{}/messages", self.conversation_id))
            .await
    }

    /// The same, opened at the question from a search.
    async fn page_around_the_question(&self) -> anyhow::Result<Vec<serde_json::Value>> {
        self.rows_of(&format!(
            "/conversations/{}/messages/context?messageId={}&before=50&after=50",
            self.conversation_id, self.question_id
        ))
        .await
    }

    async fn rows_of(&self, uri: &str) -> anyhow::Result<Vec<serde_json::Value>> {
        let page = self.teammate_reads(uri).await?;
        let mut rows = page["messages"].as_array().unwrap().clone();
        rows.retain(|row| row["metadata"]["kind"] != "runtime_alert");
        rows.reverse();
        Ok(rows)
    }

    /// Whether the teammate's Home shows the turn's agent at work.
    async fn is_at_work_on_home(&self) -> anyhow::Result<bool> {
        let feed = self.teammate_reads("/me/activity").await?;
        Ok(feed["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["live"] == json!(true) && item["run"]["id"] == json!(self.run.run_id)))
    }

    async fn teammate_reads(&self, uri: &str) -> anyhow::Result<serde_json::Value> {
        let token = crate::auth::issue_controller_token(&self.state.config, &self.teammate)
            .map_err(|error| controller_error("the teammate's token", error))?
            .token;
        let response = conversations::router()
            .merge(crate::message_search::router())
            .merge(crate::activity::router())
            .with_state(self.state.clone())
            .oneshot(
                Request::builder()
                    .uri(uri)
                    .header(axum::http::header::AUTHORIZATION, format!("Bearer {token}"))
                    .body(Body::empty())?,
            )
            .await?;
        let status = response.status();
        let body = to_bytes(response.into_body(), usize::MAX).await?;
        anyhow::ensure!(
            status == StatusCode::OK,
            "{uri} answered {status}: {}",
            String::from_utf8_lossy(&body)
        );
        Ok(serde_json::from_slice(&body)?)
    }

    /// The space's runtime takes the turn from the queue, as it does any.
    async fn is_taken_up(&self) -> anyhow::Result<()> {
        let mut connection = self.pool.get().await?;
        let transaction = connection.transaction().await?;
        let row = transaction
            .query_one(
                "update agent_jobs set status = 'queued' where id = $1
                 returning project_id, leased_by_runtime_id",
                &[&self.job_id],
            )
            .await?;
        let (project_id, runtime_id): (Uuid, Uuid) = (row.get(0), row.get(1));
        let job = agent::lease_next_agent_job(
            &transaction,
            &project_id,
            Some(&runtime_id),
            120,
            true,
            false,
            false,
            false,
            None,
            None,
            false,
        )
        .await
        .map_err(|error| controller_error("lease the turn", error))?;
        anyhow::ensure!(job.is_some_and(|job| job.id == self.job_id));
        transaction.commit().await?;
        Ok(())
    }

    /// The teammate writes `words` while the agent is at work.
    async fn teammate_writes(&self, words: &str) -> anyhow::Result<()> {
        self.pool
            .get()
            .await?
            .execute(
                "insert into conversation_messages (
                     id, conversation_id, project_id, role, content, metadata, created_by
                 ) select $1, id, project_id, 'user', $3, '{}'::jsonb, $4
                     from conversations where id = $2",
                &[
                    &Uuid::new_v4(),
                    &self.conversation_id,
                    &words,
                    &self.teammate,
                ],
            )
            .await?;
        Ok(())
    }

    async fn completes(&self, body: serde_json::Value) -> anyhow::Result<()> {
        let mut body = body;
        body["job_id"] = json!(self.job_id);
        self.post("/agent/complete", body).await
    }

    /// The run's last words and its job's, as the records keep them.
    async fn records(&self) -> anyhow::Result<(Option<String>, Option<String>)> {
        let row = self
            .pool
            .get()
            .await?
            .query_one(
                "select r.last_message, j.summary
                   from runs r join agent_jobs j on j.run_id = r.id where r.id = $1",
                &[&self.run_id],
            )
            .await?;
        Ok((row.get(0), row.get(1)))
    }
}

fn words(rows: &[serde_json::Value]) -> Vec<&str> {
    rows.iter()
        .map(|row| row["content"].as_str().unwrap())
        .collect()
}

/// Runs `body` on such a turn, once per `variants` entry, each in a chat of
/// its own.
async fn with_unasked_runs<F, Fut>(label: &str, variants: &[&str], body: F) -> anyhow::Result<()>
where
    F: Fn(UnaskedRun, String) -> Fut,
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
            let config = build_app_config(
                test_origin_private_key(),
                test_origin_public_key(),
                "unasked-agent",
            );
            let state = build_test_state(pool.clone(), config);
            for variant in variants {
                let run = UnaskedRun::start(
                    &state,
                    project_id,
                    owner,
                    teammate,
                    Uuid::new_v4(),
                    json!({}),
                )
                .await?;
                let _open_page = state.events.watch_project(project_id);
                body(run, variant.to_string()).await?;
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

/// Dec 24: Octo read a file over an ordinary message between two people, then
/// declined. The step stayed in the chat as "Octo · Thinking…", and for good as
/// "Status unavailable", for everyone.
#[tokio::test]
async fn an_unasked_agent_that_declines_leaves_no_trace() -> anyhow::Result<()> {
    with_unasked_runs(
        "unasked-declines",
        // Claude Code gives its answer with its completion alone; Codex also
        // streams it.
        &["mcp_tool_call", "command_execution, streamed", "todo_list"],
        |mut run, variant| async move {
            let told = conversation_notification_rows(&run.pool, &run.conversation_id).await?;
            let preview = run.chat_preview().await?;
            run.takes_a_step(variant.split(',').next().unwrap()).await?;
            if variant.ends_with("streamed") {
                run.says("NO_RESPONSE", "final_answer").await?;
            }
            run.ends_with("NO_RESPONSE").await?;

            assert_eq!(run.sent_to_pages(), [""; 0], "{variant}");
            assert_eq!(words(&run.page().await?), [QUESTION], "{variant}");
            assert_eq!(
                words(&run.page_around_the_question().await?),
                [QUESTION],
                "{variant}"
            );
            assert_eq!(run.chat_preview().await?, preview, "{variant}");
            assert_eq!(run.home_rows().await?, [], "{variant}");
            assert_eq!(
                conversation_notification_rows(&run.pool, &run.conversation_id).await?,
                told,
                "{variant}"
            );
            // The run keeps what its agent did.
            let kept = run.assistant_rows().await?;
            assert_eq!(kept.len(), 2, "{variant}: {kept:?}");
            for (_, metadata) in &kept {
                assert_eq!(metadata["heldBack"], json!(true), "{variant}: {metadata}");
                assert_eq!(metadata["presentation"], json!({ "hidden": true }));
            }
            assert_eq!(
                run.records().await?,
                (None, Some("NO_RESPONSE".to_string())),
                "{variant}"
            );
            Ok(())
        },
    )
    .await
}

/// An answer brings out the steps it took, right above it and below what
/// people wrote meanwhile. So does a failure, which the chat is told of.
#[tokio::test]
async fn an_unasked_agents_answer_brings_out_its_steps() -> anyhow::Result<()> {
    with_unasked_runs(
        "unasked-answers",
        &["answers", "answers, streamed", "fails"],
        |mut run, variant| async move {
            const MEANWHILE: &str = "Lunch at noon?";
            run.takes_a_step("mcp_tool_call").await?;
            run.teammate_writes(MEANWHILE).await?;
            assert_eq!(run.sent_to_pages(), [""; 0], "{variant}");
            assert_eq!(
                words(&run.page().await?),
                [QUESTION, MEANWHILE],
                "{variant}"
            );

            let end = if variant == "fails" {
                run.fails("The disk is full.").await?;
                "The disk is full."
            } else {
                const ANSWER: &str = "The blue one: it has the newer map.";
                if variant.ends_with("streamed") {
                    run.says(ANSWER, "final_answer").await?;
                }
                run.ends_with(ANSWER).await?;
                ANSWER
            };

            let mut shown = vec!["mcp_tool_call in_progress", "mcp_tool_call completed", end];
            if variant.ends_with("streamed") {
                shown.push(end);
            }
            assert_eq!(run.sent_to_pages(), shown, "{variant}");
            let page = run.page().await?;
            assert_eq!(
                words(&page),
                [&[QUESTION, MEANWHILE], &shown[..]].concat(),
                "{variant}"
            );
            let time = |value: &serde_json::Value| {
                chrono::DateTime::parse_from_rfc3339(value.as_str().unwrap()).unwrap()
            };
            for step in &page[2..4] {
                let metadata = &step["metadata"];
                assert_eq!(metadata.get("heldBack"), None, "{metadata}");
                assert_eq!(metadata.get("presentation"), None, "{metadata}");
                assert!(
                    time(&metadata["takenAt"]) < time(&page[1]["createdAt"]),
                    "{variant}: the step keeps when it was taken: {step}"
                );
            }
            // As far apart as Studio tells messages by, so they keep their
            // order there too.
            for pair in page[1..5].windows(2) {
                assert!(
                    time(&pair[0]["createdAt"]).timestamp_millis()
                        < time(&pair[1]["createdAt"]).timestamp_millis(),
                    "{variant}: {pair:?}"
                );
            }
            Ok(())
        },
    )
    .await
}

/// One that says it will look into something is seen at work from then on. If
/// it stays out after all, or has changed files, its turn ends with a line and
/// not with a decline nobody is shown.
#[tokio::test]
async fn an_unasked_agent_that_was_seen_ends_with_a_line() -> anyhow::Result<()> {
    with_unasked_runs(
        "unasked-seen",
        &["says so", "changes files"],
        |mut run, variant| async move {
            const WORDS: &str = "I'll check the versions first.";
            let line = crate::group_participation::NOTHING_TO_ADD;
            let told = conversation_notification_rows(&run.pool, &run.conversation_id).await?;
            let mut shown = vec!["web_search in_progress", "web_search completed"];
            run.takes_a_step("web_search").await?;
            assert_eq!(run.sent_to_pages(), [""; 0], "{variant}");
            let mut sent = Vec::new();
            if variant == "says so" {
                run.says(WORDS, "commentary").await?;
                shown.push(WORDS);
                assert_eq!(run.sent_to_pages(), shown);
                run.takes_a_step("mcp_tool_call").await?;
                sent = vec!["mcp_tool_call in_progress", "mcp_tool_call completed"];
                assert_eq!(run.sent_to_pages(), sent, "each step as it is taken");
                shown.append(&mut sent);
                run.ends_with("NO_RESPONSE").await?;
            } else {
                run.completes(json!({
                    "outcome": "succeeded", "summary": "NO_RESPONSE",
                    "artifacts": [{ "kind": "apply/files", "files": [
                        { "path": "notes.md", "workspacePath": "notes.md", "changeType": "changed" }
                    ] }]
                }))
                .await?;
                sent.append(&mut shown.clone());
            }
            shown.push(line);
            sent.push(line);
            assert_eq!(run.sent_to_pages(), sent, "{variant}");
            let page = run.page().await?;
            assert_eq!(
                words(&page),
                [&[QUESTION], &shown[..]].concat(),
                "{variant}"
            );
            let end = &page.last().unwrap()["metadata"];
            assert_eq!(end["presentation"], json!({ "hidden": true }), "{end}");
            assert_eq!(
                end["details"],
                json!({ "kind": crate::group_participation::NOTHING_TO_REPORT_KIND })
            );
            assert_eq!(end["outcome"], json!("succeeded"));
            assert!(end["turnSteps"].is_object(), "{variant}: {end}");
            // It is no answer: nobody is told, and the records say both. A
            // Home that showed the agent at work hears only that it is not.
            let ended = (variant == "says so").then(|| ("run.quiet".to_string(), None));
            assert_eq!(run.home_rows().await?, Vec::from_iter(ended), "{variant}");
            assert_eq!(
                conversation_notification_rows(&run.pool, &run.conversation_id).await?,
                told,
                "{variant}"
            );
            assert_eq!(
                run.records().await?,
                (Some(line.to_string()), Some("NO_RESPONSE".to_string())),
                "{variant}"
            );
            Ok(())
        },
    )
    .await
}

/// Dec 24: with its AI signed out, an agent answered every message two people
/// wrote to each other with the same failure, and told both of each. The chat
/// is told once. What an agent that was seen, that was asked, that changed
/// files or that has worked since ends on is always told.
#[tokio::test]
async fn an_unasked_agent_says_once_that_it_cannot_work() -> anyhow::Result<()> {
    const WHY: &str = "Sign in to your AI again.";
    with_unasked_runs(
        "unasked-fails-again",
        &[
            "still can't work",
            "stopped with its computer",
            "says so",
            "changes files",
            "was asked",
            "worked since",
            "told yesterday",
            "another agent",
        ],
        |first, variant| async move {
            first.fails(WHY).await?;
            assert_eq!(words(&first.page().await?), [QUESTION, WHY], "{variant}");
            let update = |sql: &'static str| {
                let (pool, run_id) = (first.pool.clone(), first.run_id);
                async move { anyhow::Ok(pool.get().await?.execute(sql, &[&run_id]).await?) }
            };
            match variant.as_str() {
                "worked since" => first.next().await?.ends_with("NO_RESPONSE").await?,
                "told yesterday" => {
                    update(
                        "update conversation_messages set created_at = now() - interval '25 hours'
                          where run_id = $1 and role = 'assistant'",
                    )
                    .await?;
                }
                "another agent" => {
                    update(
                        "update conversation_messages
                            set metadata = jsonb_set(metadata, '{agent,id}', '\"another\"')
                          where run_id = $1 and role = 'assistant'",
                    )
                    .await?;
                }
                _ => {}
            }
            let mut again = first.next().await?;
            let before = again.page().await?.len();
            let told = conversation_notification_rows(&again.pool, &again.conversation_id).await?;
            let preview = again.chat_preview().await?;
            again.takes_a_step("mcp_tool_call").await?;
            match variant.as_str() {
                "stopped with its computer" => {
                    // Its lease ran out while the computer slept.
                    again
                        .pool
                        .get()
                        .await?
                        .execute(
                            "update agent_jobs set engine = 'claude-code',
                                    lease_expires_at = now() - interval '1 second'
                              where id = $1",
                            &[&again.job_id],
                        )
                        .await?;
                    crate::runtime::sweep_idle_activity(&again.state).await?;
                }
                "changes files" => {
                    again
                        .completes(json!({
                            "outcome": "failed", "error_message": WHY,
                            "artifacts": [{ "kind": "apply/files", "files": [{
                                "path": "notes.md", "workspacePath": "notes.md",
                                "changeType": "changed"
                            }] }]
                        }))
                        .await?;
                }
                _ => {
                    match variant.as_str() {
                        "says so" => again.says("I'll look.", "commentary").await?,
                        "was asked" => again.is_asked_for().await?,
                        _ => {}
                    }
                    again.fails(WHY).await?;
                }
            }

            let page = again.page().await?;
            let now_told =
                conversation_notification_rows(&again.pool, &again.conversation_id).await?;
            let record = again
                .pool
                .get()
                .await?
                .query_one(
                    "select r.status, r.metadata #> '{groupParticipation}', j.error_message
                       from runs r join agent_jobs j on j.run_id = r.id where r.id = $1",
                    &[&again.run_id],
                )
                .await?;
            assert_eq!(record.get::<_, &str>(0), "failed", "{variant}");
            if !["still can't work", "stopped with its computer"].contains(&variant.as_str()) {
                assert_eq!(page.last().unwrap()["content"], json!(WHY), "{variant}");
                assert!(page.len() > before, "{variant}: {page:?}");
                assert!(now_told.len() > told.len(), "{variant}: {now_told:?}");
                assert!(!again.home_rows().await?.is_empty(), "{variant}");
                return Ok(());
            }
            assert_eq!(page.len(), before, "{variant}: {page:?}");
            assert_eq!(again.sent_to_pages(), [""; 0], "{variant}");
            assert_eq!(again.chat_preview().await?, preview, "{variant}");
            assert_eq!(now_told, told, "{variant}");
            assert_eq!(again.home_rows().await?, [], "{variant}");
            // The run keeps why it ended, and that nobody was shown.
            assert!(record.get::<_, Option<&str>>(2).is_some(), "{variant}");
            assert_eq!(
                record
                    .get::<_, Option<PgJson<serde_json::Value>>>(1)
                    .map(|marker| marker.0),
                Some(json!({
                    "decision": "silent", "reason": "agent_failed",
                    "evaluationReason": "skill_mode_ambient",
                    "enforcedBy": "runtime-controller"
                })),
                "{variant}"
            );
            // Asked by name, the agent says it again.
            let asked = again.next().await?;
            asked.is_asked_for().await?;
            asked.fails(WHY).await?;
            assert_eq!(
                asked.page().await?.last().unwrap()["content"],
                json!(WHY),
                "{variant}"
            );
            Ok(())
        },
    )
    .await
}

/// Dec 25: an agent nobody asked had failed, its owner pressed "Retry @octo",
/// and it then had nothing to add. The card said "Trying again…" for good, to
/// everyone in the chat.
#[tokio::test]
async fn a_failure_tried_again_always_ends_in_the_chat() -> anyhow::Result<()> {
    const WHY: &str = "The model is busy.";
    with_unasked_runs(
        "unasked-tried-again",
        &["and declines", "and fails", "by the owner"],
        |first, variant| async move {
            first.fails(WHY).await?;
            let by_the_owner = variant == "by the owner";
            if by_the_owner {
                // Who asks an agent needs an AI of their own.
                first
                    .pool
                    .get()
                    .await?
                    .execute(
                        "insert into user_credentials (
                             id, user_id, kind, label, nonce_b64, ciphertext_b64, metadata, is_default
                         ) values ($1, $2, 'openai_api_key', 'Retry test',
                             'test-nonce', 'test-ciphertext', '{}'::jsonb, true)",
                        &[&Uuid::new_v4(), &first.owner],
                    )
                    .await?;
            }
            let mut again = first
                .sent_again(json!({
                    "retryOfMessageId": first.failure_id().await?.to_string(),
                    "retryAutomatic": !by_the_owner,
                }))
                .await?;
            again.takes_a_step("mcp_tool_call").await?;
            let step = ["mcp_tool_call in_progress", "mcp_tool_call completed"];
            if by_the_owner {
                // The press asked the agent: its turn is shown from the start.
                assert_eq!(again.sent_to_pages(), step);
                return Ok(());
            }
            // Instafy tried again by itself, which asked nobody.
            assert_eq!(again.sent_to_pages(), [""; 0], "{variant}");
            let end = if variant == "and declines" {
                again.ends_with("NO_RESPONSE").await?;
                crate::group_participation::NOTHING_TO_ADD
            } else {
                again.fails(WHY).await?;
                WHY
            };
            assert_eq!(again.sent_to_pages(), [step[0], step[1], end], "{variant}");
            Ok(())
        },
    )
    .await
}

/// Home tells everyone who can open a chat which agents are at work in it. One
/// nobody asked is among them from its first words on, and not once its turn
/// has ended. One that was asked is from the start.
#[tokio::test]
async fn home_shows_an_unasked_agent_at_work_once_it_speaks() -> anyhow::Result<()> {
    with_unasked_runs(
        "unasked-home",
        &["nobody asked", "asked"],
        |run, variant| async move {
            let asked = variant == "asked";
            if asked {
                run.is_asked_for().await?;
            }
            run.is_taken_up().await?;
            run.takes_a_step("mcp_tool_call").await?;
            assert_eq!(run.is_at_work_on_home().await?, asked, "{variant}");
            run.says("I'll check the versions first.", "commentary")
                .await?;
            assert!(run.is_at_work_on_home().await?, "{variant}");
            run.says("Both are current.", "commentary").await?;
            let started: i64 = run
                .pool
                .get()
                .await?
                .query_one(
                    "select count(*) from activity_events
                      where run_id = $1 and kind = 'run.started'",
                    &[&run.run_id],
                )
                .await?
                .get(0);
            assert_eq!(started, 1, "{variant}");
            run.ends_with("Keep the blue one.").await?;
            assert!(!run.is_at_work_on_home().await?, "{variant}");
            Ok(())
        },
    )
    .await
}

/// The streams of a controller share one channel. A long turn's steps come out
/// at once, and only as many as a page loads are sent out; the rest are there
/// for the page to load.
#[tokio::test]
async fn a_long_turns_steps_do_not_flood_open_pages() -> anyhow::Result<()> {
    with_unasked_runs("unasked-long", &[""], |mut run, _| async move {
        run.takes_a_step("mcp_tool_call").await?;
        run.pool
            .get()
            .await?
            .execute(
                "insert into conversation_messages (
                     id, conversation_id, project_id, run_id, role, content, metadata, created_at
                 ) select gen_random_uuid(), conversation_id, project_id, run_id, role,
                          'step ' || n, metadata, created_at + n * interval '1 microsecond'
                     from conversation_messages, generate_series(1, 60) n
                    where run_id = $1 and content = 'mcp_tool_call completed'",
                &[&run.run_id],
            )
            .await?;
        run.ends_with("Yes.").await?;
        let mut newest: Vec<String> = (11..=60).map(|n| format!("step {n}")).collect();
        newest.push("Yes.".to_string());
        assert_eq!(run.sent_to_pages(), newest);
        let rows = run.assistant_rows().await?;
        assert_eq!(rows.len(), 63);
        assert!(rows
            .iter()
            .all(|(_, metadata)| metadata.get("heldBack").is_none()));
        Ok(())
    })
    .await
}
