//! Instafy AI never runs on a person's own computer, and that computer is
//! selected for them the moment it connects. A turn that comes to it without
//! anyone choosing it goes to a hosted machine, from a chat and from an
//! automation. One whose computer somebody chose is still refused, and so is
//! one that no hosted machine could take. A turn on the person's own AI stays
//! on their computer either way, also in a message to both. An automation's run
//! goes to one machine as a whole.

use super::*;

#[path = "agents_own_runtime_tests.rs"]
mod agents_own_runtime_tests;
#[path = "picked_runtime_tests.rs"]
mod picked_runtime_tests;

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

    /// Select the hosted machine for everyone in the space.
    async fn select_hosted(&self) {
        self.state
            .runtime_preferences
            .set(
                self.managed.project_id,
                Some(self.hosted()),
                Some("user".to_string()),
                None,
            )
            .await;
    }

    /// The machine selected for the owner alone.
    async fn selected_computer(&self) -> Option<Uuid> {
        self.state
            .runtime_preferences
            .get_private(&self.managed.project_id, &self.managed.owner_user_id)
            .await
            .and_then(|entry| entry.runtime_id)
    }

    /// Make a request of the owner's app to `path` of their space.
    async fn request(
        &self,
        routes: axum::Router<AppState>,
        method: &str,
        path: &str,
        body: serde_json::Value,
    ) -> anyhow::Result<serde_json::Value> {
        let token = crate::auth::issue_controller_token(&self.config, &self.managed.owner_user_id)
            .map_err(|error| controller_error("the owner's token", error))?
            .token;
        let response = routes
            .with_state(self.state.clone())
            .oneshot(
                Request::builder()
                    .method(method)
                    .uri(format!("/projects/{}/{path}", self.managed.project_id))
                    .header("authorization", format!("Bearer {token}"))
                    .header("content-type", "application/json")
                    .body(Body::from(body.to_string()))?,
            )
            .await?;
        let status = response.status();
        let bytes = to_bytes(response.into_body(), usize::MAX).await?;
        anyhow::ensure!(
            status == StatusCode::OK,
            "{method} {path} returned {status}: {}",
            String::from_utf8_lossy(&bytes)
        );
        Ok(serde_json::from_slice(&bytes)?)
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

    /// Send `turn` and return the machine of each agent's job, in the order of
    /// their handles: `None` for one that is held to none. Only a job on the
    /// computer names it, as its agent's reply then does, and the person's
    /// message names a machine only when every job is on it. The app reads the
    /// machine a chat is on from both.
    async fn machines_of(
        &self,
        turn: dispatch::DispatchPromptNormalized,
        case: &str,
    ) -> anyhow::Result<Vec<Option<Uuid>>> {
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
                "select job.target_runtime_id,
                        job.payload #>> '{metadata,runtimePreference,runtimeId}' as named_by_job,
                        message.metadata #>> '{runtimePreference,runtimeId}' as named_by_message
                 from agent_jobs job
                 join runs run on run.id = job.run_id
                 join conversation_messages message on message.prompt_id = run.prompt_id
                 where run.prompt_id = $1 and message.role = 'user'
                 order by job.payload #>> '{metadata,agent,handle}'",
                &[&sent.prompt_id],
            )
            .await?;
        anyhow::ensure!(!rows.is_empty(), "{case}: no job was queued");
        Ok(rows
            .iter()
            .map(|row| {
                let machine: Option<Uuid> = row.get("target_runtime_id");
                let id = machine.map(|id| id.to_string());
                let named_by_job: Option<String> = row.get("named_by_job");
                assert!(
                    named_by_job != Some(self.computer().to_string()) || named_by_job == id,
                    "{case}: the job names the computer, and is on {id:?}"
                );
                let named_by_message: Option<String> = row.get("named_by_message");
                assert!(
                    named_by_message.is_none() || named_by_message == id,
                    "{case}: the message names {named_by_message:?}, and a job is on {id:?}"
                );
                machine
            })
            .collect())
    }

    /// [`Self::machines_of`] a turn of one agent.
    async fn machine_of(
        &self,
        turn: dispatch::DispatchPromptNormalized,
        case: &str,
    ) -> anyhow::Result<Option<Uuid>> {
        let machines = self.machines_of(turn, case).await?;
        anyhow::ensure!(machines.len() == 1, "{case}: {} jobs", machines.len());
        Ok(machines[0])
    }

    /// Make `runtime_id` the own machine of the owner's agent `handle`.
    async fn pin(&self, handle: &str, runtime_id: Uuid) -> anyhow::Result<()> {
        sql(
            &self.managed.pool,
            "insert into user_agent_project_settings (user_id, project_id, agent_id, runtime_id)
             select user_id, $2, id, $4 from user_agents where user_id = $1 and handle = $3",
            &[
                &self.managed.owner_user_id,
                &self.managed.project_id,
                &handle,
                &runtime_id,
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

    /// Add an automation of the owner's for `agents`, which is due.
    async fn add_automation(
        &self,
        runtime_mode: &str,
        runtime_provider: Option<&str>,
        agents: &[&str],
    ) -> anyhow::Result<Uuid> {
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
        Ok(automation_id)
    }

    /// Add an automation, as [`Self::add_automation`] does, and run it, as
    /// [`Self::run_due`] does.
    async fn run_automation(
        &self,
        runtime_mode: &str,
        runtime_provider: Option<&str>,
        agents: &[&str],
    ) -> anyhow::Result<Result<Vec<Option<Uuid>>, String>> {
        let automation_id = self
            .add_automation(runtime_mode, runtime_provider, agents)
            .await?;
        self.run_due(automation_id).await
    }

    /// Run `automation_id` now, as the scheduler does when it is due. Returns the
    /// error it is left with, or the machine of each agent's job, in the order
    /// of their handles.
    async fn run_due(
        &self,
        automation_id: Uuid,
    ) -> anyhow::Result<Result<Vec<Option<Uuid>>, String>> {
        sql(
            &self.managed.pool,
            "update automations set next_run_at = now() where id = $1",
            &[&automation_id],
        )
        .await?;
        automations::automation_scheduler_tick(&self.state).await?;
        let rows = self
            .managed
            .pool
            .get()
            .await?
            .query(
                "select automation.last_error, automation.next_run_at > now() as scheduled,
                        job.id, job.target_runtime_id
                 from automations automation
                 left join agent_jobs job on job.conversation_id = automation.conversation_id
                 where automation.id = $1
                 order by job.payload #>> '{metadata,agent,handle}'",
                &[&automation_id],
            )
            .await?;
        anyhow::ensure!(
            rows[0].get::<_, Option<bool>>("scheduled") == Some(true),
            "the automation is still due"
        );
        if let Some(error) = rows[0].get::<_, Option<String>>("last_error") {
            return Ok(Err(error));
        }
        anyhow::ensure!(
            rows[0].get::<_, Option<Uuid>>("id").is_some(),
            "the automation has neither an error nor a job"
        );
        Ok(Ok(rows
            .iter()
            .map(|row| row.get("target_runtime_id"))
            .collect()))
    }

    async fn rows_in(&self, table: &str) -> anyhow::Result<i64> {
        self.managed.count(table, "project_id = $1").await
    }

    /// How many prompts on Instafy AI the space was charged for.
    async fn charged_prompts(&self) -> anyhow::Result<i64> {
        self.managed
            .count(
                "org_credit_ledger",
                "project_id = $1 and reason = 'managed_ai_prompt'",
            )
            .await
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
            space.charged_prompts().await?,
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
                space.selected_computer().await,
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

        // A message sent again may name the computer in its metadata.
        space.select_computer(Some("auto")).await;
        let mut again = space.turn(Uuid::new_v4(), &["octo"], Some(true));
        again.metadata["runtimePreference"] = json!({ "runtimeId": space.computer() });
        assert_eq!(space.machine_of(again, "a message sent again").await?, None);
        // Only the turn on Instafy AI leaves.
        let both = space.turn(Uuid::new_v4(), &["octo", OWN_AI], Some(true));
        assert_eq!(
            space.machines_of(both, "a message to both").await?,
            [None, Some(space.computer())]
        );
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

        // The hosted machine selected for the space takes the turn, though
        // another is up too. Its owner's computer stood before it.
        insert_ready_runtime(
            &space.managed.pool,
            &space.managed.project_id,
            &Uuid::new_v4(),
            &space.state.provider_registry.default_provider_id(),
            json!({ "agent": true, "origin": true }),
        )
        .await?;
        space.select_hosted().await;
        let turn = space.turn(Uuid::new_v4(), &["octo"], None);
        assert_eq!(
            space.machine_of(turn, "the selected machine").await?,
            Some(space.hosted())
        );
        let both = space.turn(Uuid::new_v4(), &["octo", OWN_AI], Some(true));
        assert_eq!(
            space.machines_of(both, "both, with one selected").await?,
            [Some(space.hosted()), Some(space.computer())]
        );
        // A computer that went away keeps nobody.
        sql(
            &space.managed.pool,
            "update runtimes set last_seen_at = now() - interval '10 minutes' where id = $1",
            &[&space.computer()],
        )
        .await?;
        let both = space.turn(Uuid::new_v4(), &["octo", OWN_AI], Some(true));
        assert_eq!(
            space
                .machines_of(both, "both, with the computer gone")
                .await?,
            [Some(space.hosted()), Some(space.hosted())]
        );
        Ok(())
    }
    .await;
    let cleanup = space.managed.cleanup().await;
    test_result?;
    cleanup
}

/// With only its owner's computer up, a chat's turn on Instafy AI has a hosted
/// machine started for it: the space's first, or the selected one, which is
/// off. The owner's own AI answers the same message on their computer.
#[tokio::test]
async fn a_chat_starts_a_hosted_machine_when_only_the_computer_is_up() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping chat machine start test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    for (case, hosted, selected) in [
        (
            "no hosted machine yet",
            "delete from runtimes where id = $1",
            false,
        ),
        (
            "the selected one is off",
            "update runtimes set status = 'stopped' where id = $1",
            true,
        ),
    ] {
        let mut space = Space::seed(pool.clone(), "chat-machine-start").await?;
        let test_result: anyhow::Result<()> = async {
            sql(&space.managed.pool, hosted, &[&space.hosted()]).await?;
            let provider = spawn_recording_hosted_provider().await?;
            space.reconfigure(|config| {
                config.runtime_providers[0].endpoint = Some(provider.endpoint.clone());
            });
            space.select_computer(Some("auto")).await;
            if selected {
                space.select_hosted().await;
            }
            let both = space.turn(Uuid::new_v4(), &["octo", OWN_AI], Some(true));
            assert_eq!(
                space.machines_of(both, case).await?,
                [None, Some(space.computer())],
                "any hosted machine may take the turn on Instafy AI"
            );
            let calls = provider.calls.lock().await.clone();
            let kinds: Vec<&str> = calls.iter().map(|(kind, _)| *kind).collect();
            assert_eq!(kinds, ["launch"], "{calls:?}");
            assert_eq!(space.charged_prompts().await?, 1);
            assert_eq!(space.rows_in("runtimes").await?, 2);
            assert_eq!(space.selected_computer().await, Some(space.computer()));
            Ok(())
        }
        .await;
        let cleanup = space.managed.cleanup().await;
        test_result.map_err(|error| error.context(case))?;
        cleanup?;
    }
    Ok(())
}

/// What really selects a computer: Desktop when it connects, by naming its
/// runtime or by leaving the controller to find it, and its owner's pick in
/// Machines. Only the pick is a choice.
#[tokio::test]
async fn a_computer_is_chosen_in_machines_and_not_by_connecting() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping computer selection test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let space = Space::seed(pool, "computer-selection").await?;
    let test_result: anyhow::Result<()> = async {
        // Where a Desktop's runtime listens.
        sql(
            &space.managed.pool,
            "update runtimes set endpoint_url = 'http://127.0.0.1:8900' where id = $1",
            &[&space.computer()],
        )
        .await?;
        for (case, runtime_id) in [
            ("Desktop names its runtime", Some(space.computer())),
            ("the controller finds it", None),
        ] {
            space.select_computer(None).await;
            space
                .request(
                    crate::workspace::router(),
                    "PUT",
                    "workspaces/local",
                    json!({
                        "path": "/work/space",
                        "deviceId": "owners-mac",
                        "runtimeId": runtime_id,
                    }),
                )
                .await?;
            assert_eq!(
                space.selected_computer().await,
                Some(space.computer()),
                "{case}"
            );
            let turn = space.turn(Uuid::new_v4(), &["octo"], Some(true));
            assert_eq!(space.machine_of(turn, case).await?, None, "{case}");
        }

        space
            .request(
                runtime::router(),
                "POST",
                "runtime/preference",
                json!({ "runtimeId": space.computer() }),
            )
            .await?;
        assert_hosted_runtime_refusal(
            space
                .send(space.turn(Uuid::new_v4(), &["octo"], Some(true)))
                .await,
            space.computer(),
            "picked in Machines",
        );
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
        from_an_agents_job.delegating_job = Some(crate::active_job_auth::ActiveJobLease {
            job_id: Uuid::new_v4(),
            runtime_id: space.computer(),
            attempt: 1,
            runtime_lease_id: None,
            generation: None,
        });
        assert_hosted_runtime_refusal(
            space.send(from_an_agents_job).await,
            space.computer(),
            "a send an agent's job makes stays with that job's machine",
        );

        space.pin("octo", space.computer()).await?;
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

        // Nor is a computer nobody chose left when no hosted machine could take
        // the turn: none is up, and none can be started.
        sql(
            &space.managed.pool,
            "update runtimes set last_seen_at = now() - interval '10 minutes' where id = $1",
            &[&space.hosted()],
        )
        .await?;
        let providers: [(&str, fn(&mut RuntimeProviderConfig)); 3] = [
            ("the provider has no endpoint", |provider| {
                provider.endpoint = None;
            }),
            ("the provider is closed to this team", |provider| {
                provider.endpoint = Some("http://provider.invalid".to_string());
                provider.allowed_org_ids = vec![Uuid::new_v4()];
            }),
            ("the only provider is self-hosted", |provider| {
                provider.allowed_org_ids = vec![];
                provider.id = "self-hosted".to_string();
                provider.kind = "self-hosted".to_string();
            }),
        ];
        for (case, configure) in providers {
            space.reconfigure(|config| configure(&mut config.runtime_providers[0]));
            space.select_computer(Some("auto")).await;
            assert_hosted_runtime_refusal(
                space
                    .send(space.turn(Uuid::new_v4(), &["octo"], Some(true)))
                    .await,
                space.computer(),
                case,
            );
        }

        for table in ["prompts", "runs", "agent_jobs", "conversation_messages"] {
            assert_eq!(space.rows_in(table).await?, 0, "{table}");
        }
        assert_eq!(space.charged_prompts().await?, 0);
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
            Ok(vec![Some(space.hosted())])
        );
        assert_eq!(space.charged_prompts().await?, 1);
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
            Ok(vec![Some(space.computer())]),
            "the owner's own AI stays on their computer"
        );
        space.update_last(space.computer()).await?;
        assert_eq!(
            space
                .run_automation("auto", None, &["octo", OWN_AI])
                .await?,
            Ok(vec![Some(space.hosted()), Some(space.hosted())]),
            "a run with an agent on Instafy AI moves as a whole"
        );

        // A quiet review of the space, whose thread takes one run at a time.
        let review = space
            .request(
                automations::router(),
                "POST",
                "automations",
                json!({
                    "name": "Review",
                    "mode": "space_review",
                    "scheduleKind": "hourly",
                    "intervalHours": 24,
                    "runtimeMode": "auto",
                }),
            )
            .await?;
        let review = review["id"].as_str().expect("the review's id").parse()?;
        space.update_last(space.computer()).await?;
        assert_eq!(
            space.run_due(review).await?,
            Ok(vec![Some(space.hosted())]),
            "a quiet review"
        );

        // "Existing" names no machine, and the run comes to the selected one.
        space.select_computer(Some("auto")).await;
        assert_eq!(
            space.run_automation("existing", None, &["octo"]).await?,
            Ok(vec![None]),
            "any hosted machine may take it"
        );
        Ok(())
    }
    .await;
    let cleanup = space.managed.cleanup().await;
    test_result?;
    cleanup
}

/// "Any machine" never takes its owner's computer, the most recently updated
/// machine here, while that sleeps or has been back for less than four
/// minutes, also not for the owner's own AI: the hosted machine that is up
/// takes the run. The owner's machine list says when the computer came back.
#[tokio::test]
async fn an_automation_for_any_machine_leaves_a_sleeping_computer() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping sleeping computer automation test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let space = Space::seed(pool, "any-machine-asleep").await?;
    let test_result: anyhow::Result<()> = async {
        // Its registration marks it as a person's own computer.
        sql(
            &space.managed.pool,
            "update runtimes
                set capabilities = capabilities || jsonb_build_object(
                      '_instafyRuntimeTokenIds', jsonb_build_array(gen_random_uuid()))
              where id = $1",
            &[&space.computer()],
        )
        .await?;
        let back_since = |seconds_ago: i64| {
            format!(
                "update runtimes
                    set last_seen_at = now(),
                        capabilities = jsonb_set(capabilities, '{{_instafyBackSinceMs}}',
                            to_jsonb(floor(extract(epoch from now()) * 1000)::bigint
                                     - {seconds_ago} * 1000))
                  where id = $1"
            )
        };
        for (case, change, machine) in [
            (
                "asleep",
                "update runtimes set last_seen_at = now() - interval '91 seconds' where id = $1"
                    .to_string(),
                space.hosted(),
            ),
            ("just back", back_since(60), space.hosted()),
            ("back for four minutes", back_since(241), space.computer()),
        ] {
            sql(&space.managed.pool, &change, &[&space.computer()]).await?;
            assert_eq!(
                space.run_automation("auto", None, &[OWN_AI]).await?,
                Ok(vec![Some(machine)]),
                "{case}"
            );
            // Its owner's machine list says when it came back, once it has.
            let list = space
                .request(runtime::router(), "GET", "runtime/status", json!(null))
                .await?;
            let came_back = list["runtimes"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|entry| entry["runtimeId"] == json!(space.computer()))
                .map(|entry| entry["backSince"].is_string());
            assert_eq!(came_back, Some(case != "asleep"), "{case}: its list");
        }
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
        space.pin("octo", space.computer()).await?;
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
/// on Instafy AI, also when one went quiet without saying so. When that fails,
/// the automation says so and nothing is queued behind it.
#[tokio::test]
async fn an_automation_starts_a_hosted_machine_when_only_the_computer_is_up() -> anyhow::Result<()>
{
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping automation machine start test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    for (case, hosted) in [
        (
            "no hosted machine yet",
            "delete from runtimes where id = $1",
        ),
        (
            "one that went quiet",
            "update runtimes set last_seen_at = now() - interval '10 minutes' where id = $1",
        ),
    ] {
        let mut space = Space::seed(pool.clone(), "automation-machine-start").await?;
        let test_result: anyhow::Result<()> = async {
            sql(&space.managed.pool, hosted, &[&space.hosted()]).await?;
            let provider = spawn_recording_hosted_provider().await?;

            space.reconfigure(|config| {
                config.runtime_providers[0].endpoint = Some(provider.endpoint.clone());
                config.runtime_providers[0].allowed_org_ids = vec![Uuid::new_v4()];
            });
            space.update_last(space.computer()).await?;
            assert_eq!(
                space.run_automation("auto", None, &["octo"]).await?,
                Err("provider is not available for this organization".to_string())
            );
            assert_eq!(space.rows_in("prompts").await?, 0);
            assert_eq!(space.charged_prompts().await?, 0);
            assert!(provider.calls.lock().await.is_empty());

            space.reconfigure(|config| config.runtime_providers[0].allowed_org_ids = vec![]);
            space.update_last(space.computer()).await?;
            assert_eq!(
                space.run_automation("auto", None, &["octo"]).await?,
                Ok(vec![None]),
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
        test_result.map_err(|error| error.context(case))?;
        cleanup?;
    }
    Ok(())
}

/// An automation deleted while the hosted machine of its run starts gets no
/// run, and its owner is not charged for one.
#[tokio::test]
async fn an_automation_deleted_while_its_hosted_machine_starts_gets_no_run() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping deleted automation test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let mut space = Space::seed(pool, "deleted-automation").await?;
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
        });
        space.update_last(space.computer()).await?;
        let automation_id = space.add_automation("auto", None, &["octo"]).await?;

        // The provider records a start before it answers, so it waits for this.
        let hold = provider.calls.lock().await;
        let delete = async {
            tokio::time::timeout(std::time::Duration::from_secs(10), async {
                while space.rows_in("runtimes").await? < 2 {
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
                anyhow::Ok(())
            })
            .await??;
            sql(
                &space.managed.pool,
                "delete from automations where id = $1",
                &[&automation_id],
            )
            .await?;
            drop(hold);
            anyhow::Ok(())
        };
        let (run, deleted) =
            tokio::join!(automations::automation_scheduler_tick(&space.state), delete);
        deleted?;
        run?;
        let calls = provider.calls.lock().await.clone();
        let kinds: Vec<&str> = calls.iter().map(|(kind, _)| *kind).collect();
        assert_eq!(kinds, ["launch"], "{calls:?}");
        for table in ["prompts", "runs", "agent_jobs"] {
            assert_eq!(space.rows_in(table).await?, 0, "{table}");
        }
        assert_eq!(space.charged_prompts().await?, 0);
        Ok(())
    }
    .await;
    let cleanup = space.managed.cleanup().await;
    test_result?;
    cleanup
}

/// A run its owner's daily limit refuses starts no hosted machine, and the
/// automation says what it was refused for.
#[tokio::test]
async fn an_automation_over_the_daily_limit_starts_no_machine() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping automation daily limit test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let mut space = Space::seed(pool, "automation-daily-limit").await?;
    let test_result: anyhow::Result<()> = async {
        let provider = spawn_recording_hosted_provider().await?;
        space.reconfigure(|config| {
            config.managed_ai_daily_prompt_limit = 1;
            config.runtime_providers[0].endpoint = Some(provider.endpoint.clone());
        });
        // The day's one prompt, which the hosted machine takes before it stops.
        let turn = space.turn(Uuid::new_v4(), &["octo"], None);
        space.machine_of(turn, "the day's prompt").await?;
        sql(
            &space.managed.pool,
            "update runtimes set status = 'stopped' where id = $1",
            &[&space.hosted()],
        )
        .await?;

        space.update_last(space.computer()).await?;
        let refused = space
            .run_automation("auto", None, &["octo"])
            .await?
            .expect_err("a run over the limit");
        assert!(
            refused.contains("You have used all 1 Instafy AI prompts available today"),
            "{refused}"
        );
        assert!(
            provider.calls.lock().await.is_empty(),
            "no machine is started for it"
        );
        for table in ["prompts", "runs", "agent_jobs"] {
            assert_eq!(space.rows_in(table).await?, 1, "{table}: the chat's alone");
        }
        assert_eq!(space.charged_prompts().await?, 1);
        Ok(())
    }
    .await;
    let cleanup = space.managed.cleanup().await;
    test_result?;
    cleanup
}
