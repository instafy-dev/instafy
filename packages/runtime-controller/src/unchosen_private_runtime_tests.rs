//! Instafy AI never runs on a person's own computer, and that computer is
//! selected for them the moment it connects. A turn that comes to it without
//! anyone choosing it goes to a hosted machine, from a chat and from an
//! automation. One whose computer somebody chose is still refused, and a turn
//! on the person's own AI stays on their computer either way.

use super::*;

/// The agent on the owner's own key. `octo` is on Instafy AI.
const OWN_AI: &str = "reviewer";

/// What Studio sends as the name of the computer.
const COMPUTER_NAME: &str = "Owner's Mac";

/// A space with its owner's computer and one hosted machine, both ready, and
/// the agents `octo` and [`OWN_AI`].
struct Space {
    managed: ManagedSpace,
    config: AppConfig,
    state: AppState,
}

impl Space {
    async fn seed(pool: PgPool, label: &str) -> anyhow::Result<Self> {
        let managed = ManagedSpace::seed(pool, label).await?;
        let mut config = managed.config(label);
        // One hosted provider: the machine started for a turn is its.
        config.runtime_providers.truncate(1);
        let state = build_test_state(managed.pool.clone(), config.clone());
        let added: anyhow::Result<()> = async {
            sql(
                &managed.pool,
                "delete from runtimes where id = $1",
                &[&managed.acme_runtime_id],
            )
            .await?;
            // A turn that names no machine looks the space's up by this name.
            sql(
                &managed.pool,
                "update runtimes set provider = $2 where id = $1",
                &[
                    &managed.hosted_runtime_id,
                    &state.provider_registry.default_provider_id(),
                ],
            )
            .await?;
            seed_custom_agent(
                &managed.pool,
                &managed.owner_user_id,
                &Uuid::new_v4(),
                &Uuid::new_v4(),
                OWN_AI,
                "Reviews changes with its own key",
            )
            .await
        }
        .await;
        if let Err(error) = added {
            let _ = managed.cleanup().await;
            return Err(error);
        }
        Ok(Self {
            managed,
            config,
            state,
        })
    }

    /// Run on `config` from here on, with nothing stored yet.
    fn reconfigure(&mut self, configure: impl FnOnce(&mut AppConfig)) {
        configure(&mut self.config);
        self.state = build_test_state(self.managed.pool.clone(), self.config.clone());
    }

    fn computer(&self) -> Uuid {
        self.managed.desktop_runtime_id
    }

    fn hosted(&self) -> Uuid {
        self.managed.hosted_runtime_id
    }

    /// Make the computer its owner's selected machine, as `source` does, or
    /// leave them with none.
    async fn select_computer(&self, source: Option<&str>) {
        let preferences = &self.state.runtime_preferences;
        let (project, owner) = (self.managed.project_id, self.managed.owner_user_id);
        preferences.clear_private(&project, &owner).await;
        if let Some(source) = source {
            preferences
                .set_private(
                    project,
                    owner,
                    Some(self.computer()),
                    Some(source.to_string()),
                    Some(COMPUTER_NAME.to_string()),
                )
                .await;
        }
    }

    /// The owner's turn to `agents` in `conversation`, which names their
    /// computer with the `preferRuntime` of `named`, or no machine.
    fn turn(
        &self,
        conversation: Uuid,
        agents: &[&str],
        named: Option<bool>,
    ) -> dispatch::DispatchPromptNormalized {
        let mut request = platform_lane_dispatch_request(
            &self.managed.project_id,
            &conversation,
            &self.computer(),
            agents,
            "private",
        )
        .expect("a valid dispatch request");
        if let Some(prefer_runtime) = named {
            request.prefer_runtime = prefer_runtime;
            request.runtime_display_name = Some(COMPUTER_NAME.to_string());
        } else {
            request.runtime_id = None;
            request.runtime_source = None;
            request.runtime_updated_at = None;
            request.prefer_runtime = false;
        }
        request
    }

    async fn send(
        &self,
        turn: dispatch::DispatchPromptNormalized,
    ) -> Result<dispatch::DispatchPromptResponse, (StatusCode, axum::Json<ApiError>)> {
        let owner = owner_context(self.managed.owner_user_id);
        dispatch::process_dispatch_prompt(&self.state, &owner, turn).await
    }

    /// Send `turn` and return its jobs' machine: `None` when they are held to
    /// none. The person's message may name that one, as Studio did, and never
    /// another: the app reads from it the machine a chat is on.
    async fn machine_of(
        &self,
        turn: dispatch::DispatchPromptNormalized,
        case: &str,
    ) -> anyhow::Result<Option<Uuid>> {
        let sent = self
            .send(turn)
            .await
            .map_err(|error| controller_error(case, error))?;
        let rows = self
            .managed
            .pool
            .get()
            .await?
            .query(
                "select distinct job.target_runtime_id,
                        message.metadata #>> '{runtimePreference,runtimeId}'
                 from agent_jobs job
                 join runs run on run.id = job.run_id
                 join conversation_messages message on message.prompt_id = run.prompt_id
                 where run.prompt_id = $1 and message.role = 'user'",
                &[&sent.prompt_id],
            )
            .await?;
        anyhow::ensure!(rows.len() == 1, "{case}: {} machines", rows.len());
        let machine: Option<Uuid> = rows[0].get(0);
        let named: Option<String> = rows[0].get(1);
        assert!(
            named.is_none() || named == machine.map(|id| id.to_string()),
            "{case}: the message names {named:?}, and its jobs {machine:?}"
        );
        Ok(machine)
    }

    async fn pin_octo_to_the_computer(&self) -> anyhow::Result<()> {
        sql(
            &self.managed.pool,
            "insert into user_agent_project_settings (user_id, project_id, agent_id, runtime_id)
             select user_id, $2, id, $3 from user_agents where user_id = $1 and handle = 'octo'",
            &[
                &self.managed.owner_user_id,
                &self.managed.project_id,
                &self.computer(),
            ],
        )
        .await?;
        Ok(())
    }

    /// Make `runtime_id` the space's most recently updated machine, which
    /// "Any machine" takes.
    async fn update_last(&self, runtime_id: Uuid) -> anyhow::Result<()> {
        sql(
            &self.managed.pool,
            "update runtimes set last_seen_at = now() where id = $1",
            &[&runtime_id],
        )
        .await?;
        Ok(())
    }

    /// Run an automation of the owner's for `agents` that is due now, as the
    /// scheduler does. Returns the error it is left with, or its job's machine.
    async fn run_automation(
        &self,
        runtime_mode: &str,
        runtime_provider: Option<&str>,
        agents: &[&str],
    ) -> anyhow::Result<Result<Option<Uuid>, String>> {
        let automation_id = Uuid::new_v4();
        let conversation_id = Uuid::new_v4();
        sql(
            &self.managed.pool,
            "insert into conversations (
                 id, project_id, created_by, metadata, visibility, thread_kind
             ) values ($1, $2, $3, '{}'::jsonb, 'private', 'automation')",
            &[
                &conversation_id,
                &self.managed.project_id,
                &self.managed.owner_user_id,
            ],
        )
        .await?;
        sql(
            &self.managed.pool,
            "insert into automations (
                 id, project_id, user_id, conversation_id, name, prompt_text, metadata,
                 schedule_kind, interval_hours, runtime_mode, runtime_provider, next_run_at
             ) values (
                 $1, $2, $3, $4, 'Coin flip', 'Flip a coin.', $5, 'hourly', 24, $6, $7, now()
             )",
            &[
                &automation_id,
                &self.managed.project_id,
                &self.managed.owner_user_id,
                &conversation_id,
                &PgJson(json!({
                    "agentSelection": { "active": agents, "mentions": agents }
                })),
                &runtime_mode,
                &runtime_provider,
            ],
        )
        .await?;
        automations::automation_scheduler_tick(&self.state).await?;
        let row = self
            .managed
            .pool
            .get()
            .await?
            .query_one(
                "select automation.last_error, job.id, job.target_runtime_id
                 from automations automation
                 left join agent_jobs job on job.conversation_id = automation.conversation_id
                 where automation.id = $1",
                &[&automation_id],
            )
            .await?;
        if let Some(error) = row.get::<_, Option<String>>("last_error") {
            return Ok(Err(error));
        }
        anyhow::ensure!(
            row.get::<_, Option<Uuid>>("id").is_some(),
            "the automation has neither an error nor a job"
        );
        Ok(Ok(row.get("target_runtime_id")))
    }

    async fn rows_in(&self, table: &str) -> anyhow::Result<i64> {
        self.managed.count(table, "project_id = $1").await
    }
}

/// The hosted machine answers a chat with Instafy AI while the owner's
/// computer, which was selected when it connected and which Studio names, is
/// up too.
#[tokio::test]
async fn a_connected_computer_does_not_keep_instafy_ai_from_answering() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping connected computer test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let space = Space::seed(pool, "connected-computer").await?;
    let test_result: anyhow::Result<()> = async {
        space.select_computer(Some("auto")).await;
        let sent = space
            .send(space.turn(Uuid::new_v4(), &["octo"], Some(true)))
            .await
            .map_err(|error| controller_error("a turn on Instafy AI", error))?;
        assert_eq!(
            lease_all_jobs(
                &agent::router().with_state(space.state.clone()),
                &space.config,
                space.managed.project_id,
                space.hosted(),
                None,
            )
            .await?,
            vec![sent.job_id.expect("a queued job")]
        );
        assert_eq!(
            space
                .managed
                .count(
                    "org_credit_ledger",
                    "project_id = $1 and reason = 'managed_ai_prompt'"
                )
                .await?,
            1,
            "it is reserved as any turn on Instafy AI"
        );
        Ok(())
    }
    .await;
    let cleanup = space.managed.cleanup().await;
    test_result?;
    cleanup
}

/// Every way a turn comes to its owner's computer without anyone choosing it.
#[tokio::test]
async fn instafy_ai_leaves_a_computer_nobody_chose() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping unchosen computer test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let space = Space::seed(pool, "unchosen-computer").await?;
    let test_result: anyhow::Result<()> = async {
        // How the computer came to be selected, whether the turn names it and
        // with which `preferRuntime`, and whether its chat was on it before.
        for (case, selected, named, was_on_it) in [
            ("selected when it connected", Some("auto"), None, false),
            (
                "selected when it connected, and Studio names the selected machine",
                Some("auto"),
                Some(true),
                false,
            ),
            (
                "selected by naming itself when it connected",
                Some("workspace"),
                None,
                false,
            ),
            ("Studio found it ready", None, Some(false), false),
            (
                "Studio names the machine its chat was on",
                None,
                Some(true),
                true,
            ),
            ("the chat itself remembers it", None, None, true),
        ] {
            let conversation = Uuid::new_v4();
            if was_on_it {
                space.select_computer(None).await;
                let earlier = space.turn(conversation, &[OWN_AI], Some(true));
                assert_eq!(
                    space.machine_of(earlier, case).await?,
                    Some(space.computer()),
                    "{case}: the chat's earlier turn"
                );
            }
            space.select_computer(selected).await;

            let turn = space.turn(conversation, &["octo"], named);
            assert_eq!(space.machine_of(turn, case).await?, None, "{case}");
            assert_eq!(
                space
                    .state
                    .runtime_preferences
                    .get_private(&space.managed.project_id, &space.managed.owner_user_id)
                    .await
                    .and_then(|entry| entry.runtime_id),
                selected.map(|_| space.computer()),
                "{case}: what is selected stays selected"
            );

            let turn = space.turn(conversation, &[OWN_AI], named);
            assert_eq!(
                space.machine_of(turn, case).await?,
                Some(space.computer()),
                "{case}: the owner's own AI stays on their computer"
            );
        }

        // One turn on Instafy AI takes the whole message with it: no turn of
        // it is held to the computer.
        space.select_computer(Some("auto")).await;
        let both = space.turn(Uuid::new_v4(), &["octo", OWN_AI], Some(true));
        assert_eq!(space.machine_of(both, "a message to both").await?, None);
        // A terminal command runs no AI.
        let mut command = space.turn(Uuid::new_v4(), &["octo"], Some(true));
        command.intent = "terminal_command".to_string();
        assert_eq!(
            space.machine_of(command, "a terminal command").await?,
            Some(space.computer())
        );
        assert_eq!(
            space.rows_in("runtimes").await?,
            2,
            "no machine is made up for them, under the computer's name or any other"
        );

        // The hosted machine selected for the space takes the whole message,
        // though another is up too. Its owner's computer stood before it.
        insert_ready_runtime(
            &space.managed.pool,
            &space.managed.project_id,
            &Uuid::new_v4(),
            &space.state.provider_registry.default_provider_id(),
            json!({ "agent": true, "origin": true }),
        )
        .await?;
        space
            .state
            .runtime_preferences
            .set(
                space.managed.project_id,
                Some(space.hosted()),
                Some("user".to_string()),
                None,
            )
            .await;
        for (case, agents, named) in [
            ("the selected hosted machine", &["octo"][..], None),
            (
                "the selected hosted machine, for both",
                &["octo", OWN_AI],
                Some(true),
            ),
        ] {
            let turn = space.turn(Uuid::new_v4(), agents, named);
            assert_eq!(
                space.machine_of(turn, case).await?,
                Some(space.hosted()),
                "{case}"
            );
        }
        Ok(())
    }
    .await;
    let cleanup = space.managed.cleanup().await;
    test_result?;
    cleanup
}

/// A computer somebody chose for the turn is theirs to choose again: it is
/// refused, which says why, and nothing is recorded.
#[tokio::test]
async fn instafy_ai_is_refused_on_a_computer_somebody_chose() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping chosen computer test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let mut space = Space::seed(pool, "chosen-computer").await?;
    let test_result: anyhow::Result<()> = async {
        for (case, selected, named) in [
            ("picked in Machines", Some("user"), None),
            (
                "picked in Machines, and Studio names the selected machine",
                Some("user"),
                Some(true),
            ),
            (
                "picked in Machines, and named without a preference",
                Some("user"),
                Some(false),
            ),
            ("asked for in a new chat", None, Some(true)),
        ] {
            space.select_computer(selected).await;
            assert_hosted_runtime_refusal(
                space
                    .send(space.turn(Uuid::new_v4(), &["octo"], named))
                    .await,
                space.computer(),
                case,
            );
        }

        space.select_computer(Some("auto")).await;
        let mut from_an_agents_job = space.turn(Uuid::new_v4(), &["octo"], Some(true));
        from_an_agents_job.delegating_job_id = Some(Uuid::new_v4());
        assert_hosted_runtime_refusal(
            space.send(from_an_agents_job).await,
            space.computer(),
            "a send an agent's job makes stays with that job's machine",
        );

        space.pin_octo_to_the_computer().await?;
        assert_hosted_runtime_refusal(
            space
                .send(space.turn(Uuid::new_v4(), &["octo"], Some(true)))
                .await,
            space.computer(),
            "the agent's own machine",
        );
        sql(
            &space.managed.pool,
            "delete from user_agent_project_settings where project_id = $1",
            &[&space.managed.project_id],
        )
        .await?;

        space.reconfigure(|config| {
            config.runtime_providers[0].id = "self-hosted".to_string();
            config.runtime_providers[0].kind = "self-hosted".to_string();
        });
        space.select_computer(Some("auto")).await;
        assert_hosted_runtime_refusal(
            space
                .send(space.turn(Uuid::new_v4(), &["octo"], Some(true)))
                .await,
            space.computer(),
            "no hosted provider would take it instead",
        );

        for table in ["prompts", "runs", "agent_jobs", "conversation_messages"] {
            assert_eq!(space.rows_in(table).await?, 0, "{table}");
        }
        Ok(())
    }
    .await;
    let cleanup = space.managed.cleanup().await;
    test_result?;
    cleanup
}

/// "Any machine" takes the most recently updated one, which is its owner's
/// computer here. A run on Instafy AI goes to the hosted machine that is up.
#[tokio::test]
async fn an_automation_for_any_machine_runs_instafy_ai_on_a_hosted_one() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping any machine automation test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let space = Space::seed(pool, "any-machine").await?;
    let test_result: anyhow::Result<()> = async {
        space.update_last(space.computer()).await?;
        assert_eq!(
            space.run_automation("auto", None, &["octo"]).await?,
            Ok(Some(space.hosted()))
        );
        for table in ["prompts", "runs", "agent_jobs"] {
            assert_eq!(
                space.rows_in(table).await?,
                1,
                "{table}: the try on the computer leaves nothing behind"
            );
        }

        space.update_last(space.computer()).await?;
        assert_eq!(
            space.run_automation("auto", None, &[OWN_AI]).await?,
            Ok(Some(space.computer())),
            "the owner's own AI stays on their computer"
        );

        // "Existing" names no machine, and the run comes to the selected one.
        space.select_computer(Some("auto")).await;
        assert_eq!(
            space.run_automation("existing", None, &["octo"]).await?,
            Ok(None),
            "any hosted machine may take it"
        );
        Ok(())
    }
    .await;
    let cleanup = space.managed.cleanup().await;
    test_result?;
    cleanup
}

/// An automation whose settings ask for the owner's computer, or whose agent
/// has it as its own machine, says why the run could not start there.
#[tokio::test]
async fn an_automation_for_a_chosen_computer_says_why_instafy_ai_did_not_run() -> anyhow::Result<()>
{
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping chosen computer automation test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let space = Space::seed(pool, "chosen-automation-machine").await?;
    let test_result: anyhow::Result<()> = async {
        let refused = Err(SELF_HOSTED_REFUSAL.to_string());
        assert_eq!(
            space
                .run_automation("auto", Some("self-hosted"), &["octo"])
                .await?,
            refused,
            "its settings ask for a self-hosted machine"
        );
        space.pin_octo_to_the_computer().await?;
        space.update_last(space.computer()).await?;
        assert_eq!(
            space.run_automation("auto", None, &["octo"]).await?,
            refused,
            "the agent's own machine"
        );

        // Nor is a machine started for another agent of the run, which could
        // use it: the run would be refused all the same.
        sql(
            &space.managed.pool,
            "delete from runtimes where id = $1",
            &[&space.hosted()],
        )
        .await?;
        sql(
            &space.managed.pool,
            "insert into user_agents (id, user_id, provider, handle, avatar_seed)
             values ($1, $2, 'openai', 'scout', 'scout')",
            &[&Uuid::new_v4(), &space.managed.owner_user_id],
        )
        .await?;
        assert_eq!(
            space
                .run_automation("auto", None, &["octo", "scout"])
                .await?,
            refused,
            "one of its agents has a machine of its own"
        );
        assert_eq!(space.rows_in("prompts").await?, 0);
        assert_eq!(space.rows_in("runtimes").await?, 1, "nothing is started");
        Ok(())
    }
    .await;
    let cleanup = space.managed.cleanup().await;
    test_result?;
    cleanup
}

/// With only the owner's computer up, a hosted machine is started for a run
/// on Instafy AI. When that fails, the automation says so and nothing is
/// queued behind it.
#[tokio::test]
async fn an_automation_starts_a_hosted_machine_when_only_the_computer_is_up() -> anyhow::Result<()>
{
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping automation machine start test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let mut space = Space::seed(pool, "automation-machine-start").await?;
    let test_result: anyhow::Result<()> = async {
        sql(
            &space.managed.pool,
            "delete from runtimes where id = $1",
            &[&space.hosted()],
        )
        .await?;
        let provider = spawn_recording_hosted_provider().await?;

        space.reconfigure(|config| {
            config.runtime_providers[0].endpoint = Some(provider.endpoint.clone());
            config.runtime_providers[0].allowed_org_ids = vec![Uuid::new_v4()];
        });
        assert_eq!(
            space.run_automation("auto", None, &["octo"]).await?,
            Err("provider is not available for this organization".to_string())
        );
        assert_eq!(space.rows_in("prompts").await?, 0);
        assert!(provider.calls.lock().await.is_empty());

        space.reconfigure(|config| config.runtime_providers[0].allowed_org_ids = vec![]);
        assert_eq!(
            space.run_automation("auto", None, &["octo"]).await?,
            Ok(None),
            "its job waits for the machine that is starting"
        );
        assert!(
            provider
                .calls
                .lock()
                .await
                .iter()
                .any(|(call, _)| *call == "launch"),
            "a hosted machine is started"
        );
        assert_eq!(space.rows_in("runtimes").await?, 2);
        Ok(())
    }
    .await;
    let cleanup = space.managed.cleanup().await;
    test_result?;
    cleanup
}
