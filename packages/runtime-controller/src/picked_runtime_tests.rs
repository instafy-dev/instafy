//! The hosted machine a person picked is off. Their message asks for its start
//! and waits for it, while the space's other machines leave the message alone.
//! Once the start was refused, failed or timed out, or the person stopped the
//! machine, a machine that can takes the message, and the chat says which. The
//! pick stays, so the next message asks for that machine again.

use super::*;

/// No job.
const NOTHING: [Uuid; 0] = [];

const WAITING_FOR_A_FREE_MACHINE: &str = "Waiting for a free hosted machine. All of this team\u{2019}s hosted machines are in use; stop one in Machines and this request will send.";

/// A [`Space`] whose hosted machine its owner picked, and which is off. Their
/// team may run one hosted machine at a time.
struct PickedSpace {
    space: Space,
    provider: RecordingHostedProvider,
    /// Another space of the team.
    other_space: Uuid,
}

impl PickedSpace {
    async fn seed(pool: PgPool, label: &str) -> anyhow::Result<Self> {
        let provider = spawn_recording_hosted_provider().await?;
        let mut space = Space::seed(pool, label).await?;
        space.reconfigure(|config| {
            config.runtime_providers[0].endpoint = Some(provider.endpoint.clone());
            // A machine in use stays in use.
            config.runtime_limit_reclaim_idle_seconds = 0;
        });
        let picked = Self {
            space,
            provider,
            other_space: Uuid::new_v4(),
        };
        let added: anyhow::Result<()> = async {
            sql(
                &picked.space.managed.pool,
                "insert into projects (id, org_id, owner_user_id, project_type, status)
                 values ($1, $2, $3, 'customer', 'active')",
                &[
                    &picked.other_space,
                    &picked.space.managed.org_id,
                    &picked.space.managed.owner_user_id,
                ],
            )
            .await?;
            stop_runtime(&picked.space.managed.pool, &picked.space.hosted()).await
        }
        .await;
        if let Err(error) = added {
            let _ = picked.cleanup().await;
            return Err(error);
        }
        picked.space.select_hosted().await;
        Ok(picked)
    }

    async fn cleanup(&self) -> anyhow::Result<()> {
        let other_space = cleanup_origin_project(&self.space.managed.pool, &self.other_space).await;
        self.space.managed.cleanup().await?;
        other_space
    }

    /// Add a hosted machine to `project_id` that is up, which is the one the
    /// team may run.
    async fn run_the_teams_one_machine_in(&self, project_id: Uuid) -> anyhow::Result<Uuid> {
        let pool = &self.space.managed.pool;
        let runtime_id = Uuid::new_v4();
        insert_ready_runtime(
            pool,
            &project_id,
            &runtime_id,
            &self.space.state.provider_registry.default_provider_id(),
            json!({ "agent": true, "origin": true }),
        )
        .await?;
        self.lease_to(project_id, runtime_id).await?;
        Ok(runtime_id)
    }

    /// Give the machine `runtime_id` of `project_id` a lease, as its start does,
    /// with which it came up.
    async fn lease_to(&self, project_id: Uuid, runtime_id: Uuid) -> anyhow::Result<()> {
        let pool = &self.space.managed.pool;
        let lease_id = Uuid::new_v4();
        sql(
            pool,
            "insert into runtime_leases (id, project_id, runtime_id, status, launched_at)
             values ($1, $2, $3, 'active', now())",
            &[&lease_id, &project_id, &runtime_id],
        )
        .await?;
        sql(
            pool,
            "update runtimes set active_lease_id = $2 where id = $1",
            &[&runtime_id, &lease_id],
        )
        .await?;
        Ok(())
    }

    /// Add a hosted machine to the space that stopped a day ago.
    async fn add_a_stopped_machine(&self) -> anyhow::Result<Uuid> {
        let runtime_id = Uuid::new_v4();
        sql(
            &self.space.managed.pool,
            "insert into runtimes (id, project_id, provider, status, idle_ttl_seconds, updated_at)
             values ($1, $2, $3, 'stopped', 600, now() - interval '1 day')",
            &[
                &runtime_id,
                &self.space.managed.project_id,
                &self.space.state.provider_registry.default_provider_id(),
            ],
        )
        .await?;
        Ok(runtime_id)
    }

    /// Pick `runtime_id` for the space, as a person does in Machines.
    async fn pick(&self, runtime_id: Uuid) {
        self.space
            .state
            .runtime_preferences
            .set(
                self.space.managed.project_id,
                Some(runtime_id),
                Some("user".to_string()),
                None,
            )
            .await;
    }

    /// Send the owner's message to `agents`, which names no machine. Returns
    /// its run and its jobs.
    async fn send(&self, agents: &[&str]) -> anyhow::Result<dispatch::DispatchPromptResponse> {
        self.space
            .send(self.space.turn(Uuid::new_v4(), agents, None))
            .await
            .map_err(|error| controller_error("the owner's message", error))
    }

    /// The jobs `runtime_id` gets when it asks for work until there is none.
    async fn taken_by(&self, runtime_id: Uuid) -> anyhow::Result<Vec<Uuid>> {
        let managed = &self.space.managed;
        let row = managed
            .pool
            .get()
            .await?
            .query_one(
                "select active_lease_id,
                        capabilities ->> '_instafyRuntimeTokenGeneration' as generation
                 from runtimes where id = $1",
                &[&runtime_id],
            )
            .await?;
        let token = crate::auth::issue_agent_token(
            &self.space.config,
            &managed.project_id,
            &runtime_id,
            row.get::<_, Option<Uuid>>("active_lease_id").as_ref(),
            row.get::<_, Option<String>>("generation")
                .map(|id| Uuid::parse_str(&id))
                .transpose()?,
        )
        .map_err(|error| controller_error("issue agent token", error))?
        .token;
        lease_all_jobs_with(
            &agent::router().with_state(self.space.state.clone()),
            &token,
        )
        .await
    }

    /// Have `slow` start the space's machines from here on.
    async fn start_on(&mut self, slow: &SlowRelease) {
        self.space.reconfigure(|config| {
            config.runtime_providers[0].endpoint = Some(slow.endpoint.clone());
        });
        self.space.select_hosted().await;
    }

    /// Send the owner's message, for which `slow` releases the picked machine.
    /// Returns it with the jobs that the owner's computer gets meanwhile.
    async fn send_during_the_release(
        &self,
        slow: &SlowRelease,
    ) -> anyhow::Result<(dispatch::DispatchPromptResponse, Vec<Uuid>)> {
        let (sent, taken_meanwhile) = tokio::time::timeout(
            std::time::Duration::from_secs(60),
            futures_util::future::join(self.send(&[OWN_AI]), async {
                slow.asked.notified().await;
                let taken = self.taken_by(self.space.computer()).await;
                slow.let_go.notify_one();
                taken
            }),
        )
        .await?;
        Ok((sent?, taken_meanwhile?))
    }

    /// Run the limit's retry as it is due `minutes` after the refusal. Returns
    /// how often it has asked for the picked machine since, and fails once the
    /// space does not wait for that one any more.
    async fn retry_after(&self, minutes: i32) -> anyhow::Result<i32> {
        let pool = &self.space.managed.pool;
        let project_id = self.space.managed.project_id;
        sql(
            pool,
            "update hosted_runtime_limit_waits
             set first_refused_at = now() - make_interval(mins => $2),
                 next_attempt_at = now()
             where project_id = $1",
            &[&project_id, &minutes],
        )
        .await?;
        runtime::sweep_hosted_runtime_limit_waits(
            &self.space.state,
            &runtime::LimitWaitPolicy::default(),
        )
        .await?;
        sql_one(
            pool,
            "select attempts from hosted_runtime_limit_waits where project_id = $1",
            &[&project_id],
        )
        .await
    }

    /// The machine picked for the space.
    async fn picked(&self) -> Option<Uuid> {
        self.space
            .state
            .runtime_preferences
            .get(&self.space.managed.project_id)
            .await
            .and_then(|entry| entry.runtime_id)
    }

    /// The notice in the chat of the message `sent`, and where it says the
    /// message runs instead. The message's run says the same.
    async fn notice(
        &self,
        sent: &dispatch::DispatchPromptResponse,
    ) -> anyhow::Result<(Option<String>, serde_json::Value)> {
        let row = self
            .space
            .managed
            .pool
            .get()
            .await?
            .query_one(
                "select notice.content,
                        notice.metadata #> '{details,runsOn}' as runs_on,
                        run.metadata #> '{runtimeAlert,runsOn}' as run_runs_on
                 from runs run
                 left join conversation_messages notice
                   on notice.conversation_id = run.conversation_id
                  and notice.metadata ->> 'kind' = 'runtime_alert'
                 where run.id = $1",
                &[&sent.run_id],
            )
            .await?;
        let content: Option<String> = row.get("content");
        let runs_on = row
            .get::<_, Option<serde_json::Value>>("runs_on")
            .unwrap_or_default();
        if content.is_some() {
            assert_eq!(
                row.get::<_, Option<serde_json::Value>>("run_runs_on")
                    .unwrap_or_default(),
                runs_on,
                "the run says the same as the chat"
            );
        }
        Ok((content, runs_on))
    }

    /// What the space's open apps were told since the last time.
    fn told(
        &self,
        events: &mut tokio::sync::broadcast::Receiver<crate::state::ControllerEvent>,
    ) -> Vec<crate::state::ControllerEvent> {
        std::iter::from_fn(|| events.try_recv().ok())
            .filter(|event| event.project_id == Some(self.space.managed.project_id))
            .collect()
    }

    /// How often the picked machine's start reached its provider.
    async fn launches(&self) -> usize {
        self.provider
            .calls
            .lock()
            .await
            .iter()
            .filter(|(call, _)| *call == "launch")
            .count()
    }

    fn on_the_owners_computer(&self) -> (Option<String>, serde_json::Value) {
        (
            Some(
                "The hosted machine couldn't start, so the sender's computer runs this while it's on."
                    .to_string(),
            ),
            json!({ "kind": "computer", "ownerUserId": self.space.managed.owner_user_id }),
        )
    }
}

/// The team's machine limit refuses the start: the owner's computer, which is
/// up, takes the message on their own AI. The next message asks for the picked
/// machine again, and waits for it once it starts.
#[tokio::test]
async fn a_refused_start_leaves_the_message_to_the_owners_computer() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping refused start test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let picked = PickedSpace::seed(pool, "refused-start").await?;
    let test_result: anyhow::Result<()> = async {
        let (hosted, computer) = (picked.space.hosted(), picked.space.computer());
        let blocker = picked
            .run_the_teams_one_machine_in(picked.other_space)
            .await?;
        let mut events = picked.space.state.events.subscribe();

        let sent = picked.send(&[OWN_AI]).await?;
        assert_eq!(picked.launches().await, 0, "the limit refuses the start");
        assert_eq!(picked.notice(&sent).await?, picked.on_the_owners_computer());
        let told = picked.told(&mut events);
        let unavailable = told
            .iter()
            .find(|event| event.kind == "runtime.unavailable")
            .expect("the app is told");
        assert_eq!(
            unavailable.data["runsOn"],
            picked.on_the_owners_computer().1
        );
        assert_eq!(unavailable.data["clearedRuntimePreference"], json!(null));
        for kind in ["runtime.preference_updated", "runtime.requested"] {
            assert!(
                !told.iter().any(|event| event.kind == kind),
                "nobody changed the pick, and nothing starts: {kind}"
            );
        }
        assert_eq!(picked.picked().await, Some(hosted));

        let job_id = sent.job_id.expect("a queued job");
        assert_eq!(picked.taken_by(computer).await?, [job_id]);
        let connection = picked.space.managed.pool.get().await?;
        assert_eq!(
            runtime::runs_instead_of(&*connection, &hosted, &[job_id]).await?,
            Some(runtime::RunsInstead::OnTheirComputer {
                owner_user_id: picked.space.managed.owner_user_id,
            }),
            "also once it has taken it"
        );
        drop(connection);

        stop_runtime(&picked.space.managed.pool, &blocker).await?;
        let sent = picked.send(&[OWN_AI]).await?;
        assert_eq!(picked.launches().await, 1, "the next message asks again");
        let requested: Vec<_> = picked
            .told(&mut events)
            .into_iter()
            .filter(|event| event.kind == "runtime.requested")
            .map(|event| {
                (
                    event.data["runtimeId"].clone(),
                    event.data["source"].clone(),
                )
            })
            .collect();
        assert_eq!(
            requested,
            [(json!(hosted), json!("dispatch_runtime_alert"))],
            "an open app reads its machines again at once"
        );
        assert_eq!(picked.notice(&sent).await?, (None, json!(null)));
        assert_eq!(picked.picked().await, Some(hosted));
        assert_eq!(
            picked.taken_by(computer).await?,
            NOTHING,
            "the message waits for the picked machine, which is starting"
        );
        Ok(())
    }
    .await;
    let cleanup = picked.cleanup().await;
    test_result?;
    cleanup
}

/// A computer never takes a message on Instafy AI: the space's other hosted
/// machine does, which is the one the team may run. A message whose turn on
/// Instafy AI no machine takes still waits for a free one.
#[tokio::test]
async fn a_refused_start_leaves_instafy_ai_to_another_hosted_machine() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping refused start on Instafy AI test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let picked = PickedSpace::seed(pool, "refused-start-instafy-ai").await?;
    let test_result: anyhow::Result<()> = async {
        let (hosted, computer) = (picked.space.hosted(), picked.space.computer());
        let another = picked
            .run_the_teams_one_machine_in(picked.space.managed.project_id)
            .await?;

        let sent = picked.send(&["octo"]).await?;
        assert_eq!(picked.launches().await, 0, "the limit refuses the start");
        assert_eq!(
            picked.notice(&sent).await?,
            (
                Some(
                    "The hosted machine couldn't start, so this runs on another machine."
                        .to_string()
                ),
                json!({ "kind": "machine" })
            )
        );
        assert_eq!(picked.picked().await, Some(hosted));
        assert_eq!(picked.taken_by(computer).await?, NOTHING);
        assert_eq!(
            picked.taken_by(another).await?,
            [sent.job_id.expect("a queued job")]
        );

        // The team's one machine is in another space now.
        stop_runtime(&picked.space.managed.pool, &another).await?;
        picked
            .run_the_teams_one_machine_in(picked.other_space)
            .await?;
        let sent = picked.send(&["octo", OWN_AI]).await?;
        assert_eq!(
            picked.notice(&sent).await?,
            (Some(WAITING_FOR_A_FREE_MACHINE.to_string()), json!(null)),
            "the turn on Instafy AI waits"
        );
        Ok(())
    }
    .await;
    let cleanup = picked.cleanup().await;
    test_result?;
    cleanup
}

/// With no other machine up, the refused start is asked for again, and the
/// message is given up on after 30 minutes.
#[tokio::test]
async fn a_refused_start_with_no_other_machine_up_still_waits() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping refused start wait test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let picked = PickedSpace::seed(pool, "refused-start-waits").await?;
    let test_result: anyhow::Result<()> = async {
        let pool = &picked.space.managed.pool;
        stop_runtime(pool, &picked.space.computer()).await?;
        picked
            .run_the_teams_one_machine_in(picked.other_space)
            .await?;

        let sent = picked.send(&[OWN_AI]).await?;
        let job_id = sent.job_id.expect("a queued job");
        assert_eq!(
            picked.notice(&sent).await?,
            (Some(WAITING_FOR_A_FREE_MACHINE.to_string()), json!(null))
        );
        assert_eq!(picked.picked().await, Some(picked.space.hosted()));

        for (minutes, status) in [(1, "queued"), (31, "failed")] {
            sql(
                pool,
                "update agent_jobs set created_at = now() - make_interval(mins => $2)
                 where id = $1",
                &[&job_id, &minutes],
            )
            .await?;
            let attempts = picked.retry_after(minutes).await?;
            assert_eq!(
                (
                    job_status_and_error(pool, job_id).await?.0.as_str(),
                    attempts
                ),
                (status, 1),
                "after {minutes} minutes"
            );
        }
        Ok(())
    }
    .await;
    let cleanup = picked.cleanup().await;
    test_result?;
    cleanup
}

/// A computer that only controls its Personal Browser takes no message, and
/// neither does one that is asleep, also while its last start is still open:
/// the message waits, and the picked machine is asked for again.
#[tokio::test]
async fn a_computer_that_takes_nothing_leaves_the_message_waiting() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping computer that takes nothing test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    for (case, computer) in [
        (
            "it only controls its Personal Browser",
            "update runtimes
             set capabilities = capabilities || '{\"personalBrowser\": {\"enabled\": true}}'
             where id = $1",
        ),
        (
            "it is asleep, with an open start",
            "with start as (
                 insert into runtime_leases (project_id, runtime_id, status)
                 select project_id, id, 'launching' from runtimes where id = $1
                 returning id
             )
             update runtimes set last_seen_at = null, active_lease_id = start.id
             from start where runtimes.id = $1",
        ),
    ] {
        let picked = PickedSpace::seed(pool.clone(), "computer-takes-nothing").await?;
        let test_result: anyhow::Result<()> = async {
            sql(
                &picked.space.managed.pool,
                computer,
                &[&picked.space.computer()],
            )
            .await?;
            picked
                .run_the_teams_one_machine_in(picked.other_space)
                .await?;
            let sent = picked.send(&[OWN_AI]).await?;
            assert_eq!(
                picked.notice(&sent).await?,
                (Some(WAITING_FOR_A_FREE_MACHINE.to_string()), json!(null))
            );
            assert_eq!(picked.retry_after(1).await?, 1);
            Ok(())
        }
        .await;
        let cleanup = picked.cleanup().await;
        test_result.map_err(|error| error.context(case))?;
        cleanup?;
    }
    Ok(())
}

/// A start that was accepted holds the message for the picked machine until it
/// times out, and one that a person stopped runs nothing: the owner's computer
/// takes the message then.
#[tokio::test]
async fn a_picked_machine_that_timed_out_or_was_stopped_holds_nothing_back() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping timed out start test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let picked = PickedSpace::seed(pool, "timed-out-start").await?;
    let test_result: anyhow::Result<()> = async {
        let pool = &picked.space.managed.pool;
        let project_id = picked.space.managed.project_id;
        let (hosted, computer) = (picked.space.hosted(), picked.space.computer());

        let sent = picked.send(&[OWN_AI]).await?;
        let job_id = sent.job_id.expect("a queued job");
        assert_eq!(picked.launches().await, 1);
        assert_eq!(picked.taken_by(computer).await?, NOTHING, "while it starts");
        sql(
            pool,
            "update runtime_leases set requested_at = now() - interval '16 minutes'
             where id = (select active_lease_id from runtimes where id = $1)",
            &[&hosted],
        )
        .await?;
        runtime::sweep_idle_activity(&picked.space.state).await?;
        assert_eq!(picked.taken_by(computer).await?, [job_id], "timed out");
        assert_eq!(picked.picked().await, Some(hosted));

        // The machine is up, and a message is queued for it.
        sql(
            pool,
            "update runtimes
             set status = 'ready', last_seen_at = now(),
                 capabilities = '{\"agent\": true, \"origin\": true}'
             where id = $1",
            &[&hosted],
        )
        .await?;
        picked.lease_to(project_id, hosted).await?;
        let sent = picked.send(&[OWN_AI]).await?;
        let job_id = sent.job_id.expect("a queued job");
        assert_eq!(picked.notice(&sent).await?, (None, json!(null)));
        assert_eq!(picked.taken_by(computer).await?, NOTHING, "while it is up");
        runtime::stop_runtime_for_project(
            &picked.space.state,
            &project_id,
            &hosted,
            Some("user_stop".to_string()),
            "runtime_stop",
        )
        .await
        .map_err(|error| controller_error("the owner's Stop", error))?;
        assert_eq!(picked.taken_by(computer).await?, [job_id], "stopped");
        assert_eq!(picked.picked().await, Some(hosted));
        Ok(())
    }
    .await;
    let cleanup = picked.cleanup().await;
    test_result?;
    cleanup
}

/// The space's jobs wait for its picked machine in the same states in which
/// the machine list says that a machine is up or starting. They also wait while
/// a message is asking for its start, until the provider fails that one.
#[tokio::test]
async fn the_machine_list_says_up_or_starting_while_jobs_wait_for_the_picked_machine(
) -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping up or starting test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let picked = PickedSpace::seed(pool, "up-or-starting").await?;
    let test_result: anyhow::Result<()> = async {
        let pool = &picked.space.managed.pool;
        let state = &picked.space.state;
        let (project_id, hosted) = (picked.space.managed.project_id, picked.space.hosted());
        // What the machine is called in a message, its status, its lease's and
        // the seconds since its last heartbeat.
        for (machine, status, lease, heartbeat, up_or_starting) in [
            ("up", "ready", Some("active"), Some(5.0), true),
            ("up but quiet", "ready", Some("active"), Some(600.0), true),
            ("up on its own", "ready", None, Some(5.0), true),
            ("quiet on its own", "ready", None, Some(600.0), false),
            ("asked for", "requested", Some("pending"), None, true),
            ("starting", "requested", Some("launching"), None, true),
            ("refused", "requested", None, None, false),
            ("failed to start", "requested", Some("failed"), None, false),
            (
                "being stopped",
                "requested",
                Some("cleanup_pending"),
                None,
                false,
            ),
            ("let go", "requested", Some("released"), None, false),
            ("just stopped", "stopped", None, Some(5.0), false),
            ("off", "offline", Some("active"), Some(5.0), false),
        ] {
            // Whether it has been up since that lease's start, and whether a
            // message is asking for its start now.
            for (came_up, asked_for) in [(true, false), (true, true), (false, false), (false, true)]
            {
                let lease_id = lease.map(|_| Uuid::new_v4());
                if let Some(lease) = lease {
                    sql(
                        pool,
                        "insert into runtime_leases
                             (id, project_id, runtime_id, status, launched_at, released_at)
                         values ($1, $2, $3, $4, case when $5 then now() end,
                                 case when $6 then now() end)",
                        &[
                            &lease_id,
                            &project_id,
                            &hosted,
                            &lease,
                            &came_up,
                            &(lease == "released"),
                        ],
                    )
                    .await?;
                }
                sql(
                    pool,
                    "update runtimes
                     set status = $2, active_lease_id = $3,
                         last_seen_at = now() - make_interval(secs => $4)
                     where id = $1",
                    &[&hosted, &status, &lease_id, &heartbeat],
                )
                .await?;
                let _asking =
                    asked_for.then(|| state.runtime_preferences.hold_while_starting(hosted));
                let connection = pool.get().await?;
                let jobs_wait = runtime::picked_runtime_holds_unpinned_jobs(
                    state,
                    &*connection,
                    &project_id,
                    &hosted,
                )
                .await
                .map_err(|error| controller_error("the lease poll's rule", error))?;
                drop(connection);
                let list = picked
                    .space
                    .request(runtime::router(), "GET", "runtime/status", json!(null))
                    .await?;
                let listed = list["runtimes"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .find(|entry| entry["runtimeId"] == json!(hosted))
                    .map(|entry| entry["isUpOrStarting"].clone());
                // The provider failed the start of a lease that never came up.
                let start_failed = lease == Some("cleanup_pending") && !came_up;
                assert_eq!(
                    (jobs_wait, listed),
                    (
                        up_or_starting || (asked_for && !start_failed),
                        Some(json!(up_or_starting))
                    ),
                    "{machine}, came up: {came_up}, asked for: {asked_for}"
                );
            }
        }
        Ok(())
    }
    .await;
    let cleanup = picked.cleanup().await;
    test_result?;
    cleanup
}

/// A hosted provider that fails every start, and whose release says that it was
/// asked, and then waits to be let go.
struct SlowRelease {
    endpoint: String,
    asked: Arc<tokio::sync::Notify>,
    let_go: Arc<tokio::sync::Notify>,
    _server: AbortingTask<()>,
}

async fn spawn_slow_release() -> anyhow::Result<SlowRelease> {
    let asked = Arc::new(tokio::sync::Notify::new());
    let let_go = Arc::new(tokio::sync::Notify::new());
    let app = axum::Router::new()
        .route(
            "/runtime/ensure",
            axum::routing::post(|| async { StatusCode::INTERNAL_SERVER_ERROR }),
        )
        .route(
            "/runtime/release",
            axum::routing::post({
                let (asked, let_go) = (asked.clone(), let_go.clone());
                move || {
                    let (asked, let_go) = (asked.clone(), let_go.clone());
                    async move {
                        asked.notify_one();
                        let_go.notified().await;
                        StatusCode::NO_CONTENT
                    }
                }
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let address = listener.local_addr()?;
    Ok(SlowRelease {
        endpoint: format!("http://{address}"),
        asked,
        let_go,
        _server: spawn_aborting(async move {
            axum::serve(listener, app)
                .await
                .expect("serve the slow provider");
        }),
    })
}

/// A picked machine that went quiet is stopped before it starts again, which
/// takes as long as its provider needs. It is off all that time, and the
/// message still waits for it: until that start is refused.
#[tokio::test]
async fn a_message_waits_while_its_picked_machine_is_being_restarted() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping restarted machine test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let mut picked = PickedSpace::seed(pool, "restarted-machine").await?;
    let test_result: anyhow::Result<()> = async {
        let (hosted, computer) = (picked.space.hosted(), picked.space.computer());
        let slow = spawn_slow_release().await?;
        picked.start_on(&slow).await;
        sql(
            &picked.space.managed.pool,
            "update runtimes
             set status = 'ready', last_seen_at = now() - interval '10 minutes'
             where id = $1",
            &[&hosted],
        )
        .await?;
        picked
            .lease_to(picked.space.managed.project_id, hosted)
            .await?;
        picked
            .run_the_teams_one_machine_in(picked.other_space)
            .await?;

        let (sent, taken_meanwhile) = picked.send_during_the_release(&slow).await?;
        assert_eq!(
            taken_meanwhile, NOTHING,
            "the message waits for its machine"
        );
        assert_eq!(picked.notice(&sent).await?, picked.on_the_owners_computer());
        assert_eq!(
            picked.taken_by(computer).await?,
            [sent.job_id.expect("a queued job")]
        );
        assert_eq!(picked.picked().await, Some(hosted));
        Ok(())
    }
    .await;
    let cleanup = picked.cleanup().await;
    test_result?;
    cleanup
}

/// The provider fails the start, and takes its time to release what that may
/// have left: the owner's computer gets the message at once.
#[tokio::test]
async fn a_failed_start_holds_nothing_back_while_it_is_released() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping failed start test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let mut picked = PickedSpace::seed(pool, "failed-start").await?;
    let test_result: anyhow::Result<()> = async {
        let slow = spawn_slow_release().await?;
        picked.start_on(&slow).await;
        let (sent, taken_meanwhile) = picked.send_during_the_release(&slow).await?;
        assert_eq!(taken_meanwhile, [sent.job_id.expect("a queued job")]);
        assert_eq!(picked.notice(&sent).await?, picked.on_the_owners_computer());
        assert_eq!(picked.picked().await, Some(picked.space.hosted()));
        Ok(())
    }
    .await;
    let cleanup = picked.cleanup().await;
    test_result?;
    cleanup
}

/// A start can fail inside the controller, here on the signing key that a
/// self-hosted one never set, and leave its lease as that of a start. The pick
/// would hold the message for it until it times out, so the pick ends.
#[tokio::test]
async fn a_failed_start_whose_lease_still_reads_as_one_ends_the_pick() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping stranded start test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let mut picked = PickedSpace::seed(pool, "stranded-start").await?;
    let test_result: anyhow::Result<()> = async {
        let signing_key = picked.space.config.origin_token_private_key.clone();
        picked
            .space
            .reconfigure(|config| config.origin_token_private_key = None);
        // The computer's own token is signed with it.
        picked.space.config.origin_token_private_key = signing_key;
        picked.space.select_hosted().await;
        let mut events = picked.space.state.events.subscribe();

        let sent = picked.send(&[OWN_AI]).await?;
        assert_eq!(picked.launches().await, 0);
        let lease: String = sql_one(
            &picked.space.managed.pool,
            "select rl.status
             from runtimes r
             join runtime_leases rl on rl.id = r.active_lease_id
             where r.id = $1 and rl.released_at is null",
            &[&picked.space.hosted()],
        )
        .await?;
        assert_eq!(lease, "launching");
        assert_eq!(picked.picked().await, None);
        assert_eq!(picked.notice(&sent).await?, picked.on_the_owners_computer());
        let unavailable = picked
            .told(&mut events)
            .into_iter()
            .find(|event| event.kind == "runtime.unavailable")
            .expect("the app is told");
        assert_eq!(unavailable.data["clearedRuntimePreference"], json!(true));
        assert_eq!(
            picked.taken_by(picked.space.computer()).await?,
            [sent.job_id.expect("a queued job")]
        );
        Ok(())
    }
    .await;
    let cleanup = picked.cleanup().await;
    test_result?;
    cleanup
}

/// Only a pick that a person made, of a machine that a message can start,
/// outlives a message that found it off.
#[tokio::test]
async fn a_pick_nobody_made_or_nothing_can_start_still_ends() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping ended pick test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let mut picked = PickedSpace::seed(pool, "ended-pick").await?;
    let test_result: anyhow::Result<()> = async {
        let project_id = picked.space.managed.project_id;
        let (hosted, computer) = (picked.space.hosted(), picked.space.computer());
        picked
            .run_the_teams_one_machine_in(picked.other_space)
            .await?;

        picked
            .space
            .state
            .runtime_preferences
            .set(project_id, Some(hosted), Some("auto".to_string()), None)
            .await;
        let sent = picked.send(&[OWN_AI]).await?;
        assert_eq!(picked.notice(&sent).await?, picked.on_the_owners_computer());
        assert_eq!(picked.picked().await, None, "nobody made it");
        assert_eq!(picked.taken_by(computer).await?.len(), 1);

        picked
            .space
            .reconfigure(|config| config.runtime_providers[0].endpoint = None);
        picked.space.select_hosted().await;
        stop_runtime(&picked.space.managed.pool, &hosted).await?;
        let sent = picked.send(&[OWN_AI]).await?;
        assert_eq!(picked.notice(&sent).await?, picked.on_the_owners_computer());
        assert_eq!(picked.picked().await, None, "nothing can start it");
        assert_eq!(picked.taken_by(computer).await?.len(), 1);

        // Their own computer is theirs to start.
        picked.space.select_computer(Some("user")).await;
        stop_runtime(&picked.space.managed.pool, &computer).await?;
        let sent = picked.send(&[OWN_AI]).await?;
        assert_eq!(picked.notice(&sent).await?.1, json!(null));
        assert_eq!(picked.space.selected_computer().await, None);
        Ok(())
    }
    .await;
    let cleanup = picked.cleanup().await;
    test_result?;
    cleanup
}

/// Machines can pick a hosted machine that is off: the next message starts it.
/// Nothing starts a computer that is off, or a machine whose provider cannot
/// be called.
#[tokio::test]
async fn a_machine_that_is_off_can_be_picked_when_a_message_starts_it() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping picked machine that is off test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let mut picked = PickedSpace::seed(pool, "pick-one-that-is-off").await?;
    let test_result: anyhow::Result<()> = async {
        let project_id = picked.space.managed.project_id;
        let (hosted, computer) = (picked.space.hosted(), picked.space.computer());
        stop_runtime(&picked.space.managed.pool, &computer).await?;
        for (case, runtime_id, can_be_called, accepted) in [
            ("a hosted machine", hosted, true, true),
            ("the owner's computer", computer, true, false),
            ("one nothing can start", hosted, false, false),
        ] {
            if !can_be_called {
                picked
                    .space
                    .reconfigure(|config| config.runtime_providers[0].endpoint = None);
            }
            picked
                .space
                .state
                .runtime_preferences
                .clear(&project_id)
                .await;
            let answer = picked
                .space
                .request(
                    runtime::router(),
                    "POST",
                    "runtime/preference",
                    json!({ "runtimeId": runtime_id }),
                )
                .await;
            assert_eq!(
                picked.picked().await,
                accepted.then_some(runtime_id),
                "{case}"
            );
            match answer {
                Ok(answer) => {
                    assert!(accepted, "{case}: {answer}");
                    assert_eq!(answer["runtimeId"], json!(runtime_id), "{case}");
                }
                Err(error) => {
                    let error = error.to_string();
                    assert!(
                        !accepted && error.contains("runtimeId is not ready for leases"),
                        "{case}: {error}"
                    );
                }
            }
        }
        Ok(())
    }
    .await;
    let cleanup = picked.cleanup().await;
    test_result?;
    cleanup
}

/// A machine that has been off for ten minutes goes off the machine list. The
/// one picked for the space stays on it, as the next message starts it, until
/// another one is picked.
#[tokio::test]
async fn the_machine_list_keeps_the_picked_machine_while_it_is_off() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping listed pick test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let picked = PickedSpace::seed(pool, "listed-pick").await?;
    let test_result: anyhow::Result<()> = async {
        let one = picked.add_a_stopped_machine().await?;
        let another = picked.add_a_stopped_machine().await?;
        // The picked machine, and for each of the two whether it is listed as
        // the picked one, or not listed.
        for (pick, listed) in [
            (one, [Some(json!(true)), None]),
            (picked.space.hosted(), [None, None]),
        ] {
            picked.pick(pick).await;
            runtime::sweep_idle_activity(&picked.space.state).await?;
            let list = picked
                .space
                .request(runtime::router(), "GET", "runtime/status", json!(null))
                .await?;
            let machines = list["runtimes"].as_array().expect("a list of machines");
            assert_eq!(
                [one, another].map(|runtime_id| {
                    machines
                        .iter()
                        .find(|entry| entry["runtimeId"] == json!(runtime_id))
                        .map(|entry| entry["isPreferred"].clone())
                }),
                listed
            );
        }
        Ok(())
    }
    .await;
    let cleanup = picked.cleanup().await;
    test_result?;
    cleanup
}

/// Work that is pinned to the picked machine stays with it at first, as its own
/// message may be about to start the machine. When that has been off for a
/// while, the clean-up lets go of the work, and leaves the machine on the list.
/// Other spaces' picked machines, which have been off for longer, do not hold
/// that up.
#[tokio::test]
async fn work_pinned_to_the_picked_machine_is_let_go_once_it_is_off() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping work pinned to the pick test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let picked = PickedSpace::seed(pool, "pinned-to-pick").await?;
    let test_result: anyhow::Result<()> = async {
        let state = &picked.space.state;
        let pool = &picked.space.managed.pool;
        // As many as one clean-up takes, and off for longer.
        let others: Vec<Uuid> = sql_one(
            pool,
            "with added as (
                 insert into runtimes (project_id, provider, status, idle_ttl_seconds, updated_at)
                 select $1, $2, 'stopped', 600, now() - interval '2 days'
                 from generate_series(1, 50)
                 returning id
             )
             select array_agg(id) from added",
            &[
                &picked.other_space,
                &state.provider_registry.default_provider_id(),
            ],
        )
        .await?;
        for other in others {
            state
                .runtime_preferences
                .set(Uuid::new_v4(), Some(other), Some("user".to_string()), None)
                .await;
        }
        let pick = picked.add_a_stopped_machine().await?;
        picked.pick(pick).await;

        let job_id = Uuid::new_v4();
        sql(
            pool,
            "insert into agent_jobs (id, project_id, status, payload, target_runtime_id)
             values ($1, $2, 'queued', '{}'::jsonb, $3)",
            &[&job_id, &picked.space.managed.project_id, &pick],
        )
        .await?;
        for (queued_for, pinned_to) in [("0 seconds", Some(pick)), ("31 seconds", None)] {
            sql(
                pool,
                "update agent_jobs set created_at = now() - $2::text::interval where id = $1",
                &[&job_id, &queued_for],
            )
            .await?;
            runtime::sweep_idle_activity(state).await?;
            assert_eq!(
                sql_one::<Option<Uuid>>(
                    pool,
                    "select target_runtime_id from agent_jobs where id = $1 and status = 'queued'",
                    &[&job_id],
                )
                .await?,
                pinned_to,
                "queued for {queued_for}"
            );
            assert_eq!(
                sql_one::<String>(pool, "select status from runtimes where id = $1", &[&pick],)
                    .await?,
                "stopped"
            );
        }
        Ok(())
    }
    .await;
    let cleanup = picked.cleanup().await;
    test_result?;
    cleanup
}

/// An automation set to the hosted machine has that one started for its run,
/// which waits for it though the owner's computer is up. When the machine
/// cannot start after all, the computer takes the run.
#[tokio::test]
async fn an_automations_run_waits_for_the_hosted_machine_it_started() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping hosted machine automation test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let picked = PickedSpace::seed(pool, "hosted-automation").await?;
    let test_result: anyhow::Result<()> = async {
        let (hosted, computer) = (picked.space.hosted(), picked.space.computer());
        // Only the automation asks for the machine.
        picked
            .space
            .state
            .runtime_preferences
            .clear(&picked.space.managed.project_id)
            .await;

        // The run's message, with the machine stopped again since its start and
        // the team's limit reached.
        let blocker = picked
            .run_the_teams_one_machine_in(picked.other_space)
            .await?;
        let mut run = picked.space.turn(Uuid::new_v4(), &[OWN_AI], None);
        run.runtime_id = Some(hosted);
        run.runtime_source = Some(dispatch::AUTOMATION_RUNTIME_SOURCE.to_string());
        run.prefer_runtime = true;
        let sent = picked
            .space
            .send(run)
            .await
            .map_err(|error| controller_error("the run's message", error))?;
        assert_eq!(picked.launches().await, 0, "the limit refuses the start");
        assert_eq!(picked.notice(&sent).await?, picked.on_the_owners_computer());
        assert_eq!(
            picked.taken_by(computer).await?,
            [sent.job_id.expect("a queued job")]
        );

        stop_runtime(&picked.space.managed.pool, &blocker).await?;
        assert_eq!(
            picked
                .space
                .run_automation("hosted", None, &[OWN_AI])
                .await?,
            Ok(vec![Some(hosted)])
        );
        assert_eq!(picked.launches().await, 1);
        assert_eq!(
            picked.taken_by(computer).await?,
            NOTHING,
            "the run waits for the hosted machine, which is starting"
        );
        Ok(())
    }
    .await;
    let cleanup = picked.cleanup().await;
    test_result?;
    cleanup
}

/// The picked machine is off and gets started for an automation's run, not the
/// space's own one, which stopped more recently.
#[tokio::test]
async fn an_automation_starts_the_picked_machine_rather_than_the_newest_one() -> anyhow::Result<()>
{
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping picked machine automation test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let picked = PickedSpace::seed(pool, "picked-not-newest").await?;
    let test_result: anyhow::Result<()> = async {
        let pick = picked.add_a_stopped_machine().await?;
        picked.pick(pick).await;
        assert_eq!(
            picked
                .space
                .run_automation("hosted", None, &[OWN_AI])
                .await?,
            Ok(vec![Some(pick)])
        );
        assert_eq!(picked.launches().await, 1);
        Ok(())
    }
    .await;
    let cleanup = picked.cleanup().await;
    test_result?;
    cleanup
}

/// The picked machine is off, and another hosted machine of the space is up,
/// the one the team may run. An automation's run goes to that one, as a
/// message's turn on Instafy AI does, where it asked for the picked one's
/// start, which the team's limit refused, and ended there. One that is only
/// starting takes an `auto` run the same way, with the owner's computer off.
#[tokio::test]
async fn an_automation_takes_a_machine_that_is_up_before_it_starts_the_picked_one(
) -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping machine that is up automation test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    for (runtime_mode, starting) in [("hosted", false), ("auto", true)] {
        let picked = PickedSpace::seed(pool.clone(), "up-before-picked").await?;
        let test_result: anyhow::Result<()> = async {
            let space_pool = &picked.space.managed.pool;
            let another = picked
                .run_the_teams_one_machine_in(picked.space.managed.project_id)
                .await?;
            if starting {
                // An `auto` run takes a machine that is up by itself.
                stop_runtime(space_pool, &picked.space.computer()).await?;
                sql(
                    space_pool,
                    "update runtimes set status = 'requested', last_seen_at = null
                     where id = $1",
                    &[&another],
                )
                .await?;
                sql(
                    space_pool,
                    "update runtime_leases set status = 'launching', launched_at = null
                     where id = (select active_lease_id from runtimes where id = $1)",
                    &[&another],
                )
                .await?;
            }
            assert_eq!(
                picked
                    .space
                    .run_automation(runtime_mode, None, &[OWN_AI])
                    .await?,
                Ok(vec![Some(another)])
            );
            assert_eq!(picked.launches().await, 0);
            Ok(())
        }
        .await;
        let cleanup = picked.cleanup().await;
        test_result.map_err(|error| error.context(runtime_mode))?;
        cleanup?;
    }
    Ok(())
}

/// The clean-up took the space's only hosted machine off the list a moment ago,
/// which stamps it as seen just then. An automation's run starts it again,
/// where that start was refused once.
#[tokio::test]
async fn an_automation_starts_a_machine_that_just_left_the_list() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping just removed machine test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let picked = PickedSpace::seed(pool, "just-removed").await?;
    let test_result: anyhow::Result<()> = async {
        let hosted = picked.space.hosted();
        sql(
            &picked.space.managed.pool,
            "update runtimes
             set status = 'removed', active_lease_id = null, last_seen_at = now()
             where id = $1",
            &[&hosted],
        )
        .await?;
        assert_eq!(
            picked
                .space
                .run_automation("hosted", None, &[OWN_AI])
                .await?,
            Ok(vec![Some(hosted)])
        );
        assert_eq!(picked.launches().await, 1);
        Ok(())
    }
    .await;
    let cleanup = picked.cleanup().await;
    test_result?;
    cleanup
}

/// A start of the picked machine that was accepted and never came up left the
/// message on Instafy AI, which the owner's computer never takes, queued without
/// a word: nothing asked for a hosted machine for it again. Now it waits as
/// after a failed start, and the wait asks for the machine again. Each start
/// that never comes up begins that wait anew, so a message queued for the whole
/// window by then fails.
#[tokio::test]
async fn a_start_that_never_came_up_is_asked_for_again() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping start that never came up test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let picked = PickedSpace::seed(pool, "never-came-up").await?;
    let test_result: anyhow::Result<()> = async {
        let pool = &picked.space.managed.pool;
        let project_id = picked.space.managed.project_id;
        let hosted = picked.space.hosted();

        let older = picked.send(&["octo"]).await?.job_id.expect("a queued job");
        let newer = picked.send(&["octo"]).await?.job_id.expect("a queued job");
        assert_eq!(picked.launches().await, 1);
        sql(
            pool,
            "update agent_jobs set created_at = now() - interval '31 minutes' where id = $1",
            &[&older],
        )
        .await?;
        sql(
            pool,
            "update runtime_leases set requested_at = now() - interval '16 minutes'
             where id = (select active_lease_id from runtimes where id = $1)",
            &[&hosted],
        )
        .await?;
        runtime::sweep_idle_activity(&picked.space.state).await?;

        assert_eq!(
            job_status_and_error(pool, older).await?,
            (
                "failed".to_string(),
                Some(
                    "This message didn't start: Instafy couldn't start a hosted machine for this space within 30 minutes. Send it again to retry."
                        .to_string()
                )
            )
        );
        assert_eq!(job_status_and_error(pool, newer).await?.0, "queued");
        let wait = pool
            .get()
            .await?
            .query_one(
                "select ensure_request ->> 'runtimeId' as runtime_id, last_error_code
                 from hosted_runtime_limit_waits where project_id = $1",
                &[&project_id],
            )
            .await?;
        assert_eq!(
            (
                wait.get::<_, Option<String>>("runtime_id"),
                wait.get::<_, Option<String>>("last_error_code")
            ),
            (
                Some(hosted.to_string()),
                Some("provider_launch_failed".to_string())
            )
        );

        sql(
            pool,
            "update hosted_runtime_limit_waits set next_attempt_at = now() where project_id = $1",
            &[&project_id],
        )
        .await?;
        runtime::sweep_hosted_runtime_limit_waits(
            &picked.space.state,
            &runtime::LimitWaitPolicy::default(),
        )
        .await?;
        assert_eq!(picked.launches().await, 2, "the wait asks for it again");
        assert_eq!(job_status_and_error(pool, newer).await?.0, "queued");
        Ok(())
    }
    .await;
    let cleanup = picked.cleanup().await;
    test_result?;
    cleanup
}

/// A turn that ran until its machine stopped, and then waited for a start that
/// never came up, has the whole window from when it was put back, where it
/// failed at once when it was sent more than 30 minutes before. Once that
/// window is over, it fails as interrupted, not as a message that didn't start.
#[tokio::test]
async fn a_turn_put_back_before_a_start_that_never_came_up_fails_as_interrupted(
) -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping interrupted turn never came up test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let picked = PickedSpace::seed(pool, "interrupted-never-came-up").await?;
    let test_result: anyhow::Result<()> = async {
        let pool = &picked.space.managed.pool;
        let hosted = picked.space.hosted();

        let long_ago = picked.send(&["octo"]).await?.job_id.expect("a queued job");
        let lately = picked.send(&["octo"]).await?.job_id.expect("a queued job");
        assert_eq!(picked.launches().await, 1);
        // Sent an hour ago, they ran until their machine stopped, 31 and 16
        // minutes ago, and its stop put them back unpinned.
        for (job_id, put_back) in [(long_ago, 31), (lately, 16)] {
            sql(
                pool,
                "update agent_jobs
                 set created_at = now() - interval '1 hour',
                     lease_attempts = 1,
                     target_runtime_id = null,
                     payload = payload || jsonb_build_object(
                         'requeuedAt', (now() - make_interval(mins => $2))::text,
                         'requeuedReason', 'heartbeat_timeout')
                 where id = $1",
                &[&job_id, &put_back],
            )
            .await?;
        }
        sql(
            pool,
            "update runtime_leases set requested_at = now() - interval '16 minutes'
             where id = (select active_lease_id from runtimes where id = $1)",
            &[&hosted],
        )
        .await?;
        runtime::sweep_idle_activity(&picked.space.state).await?;

        assert_eq!(
            job_status_and_error(pool, long_ago).await?,
            (
                "failed".to_string(),
                Some(
                    "This run was interrupted when its machine stopped, and Instafy couldn't start a hosted machine for this space again within 30 minutes. Send it again if you still need it."
                        .to_string()
                )
            )
        );
        assert_eq!(
            sql_one::<Option<String>>(
                pool,
                "select metadata ->> 'kind' from conversation_messages
                 where metadata ->> 'jobId' = $1 and metadata ->> 'messageType' = 'error'",
                &[&long_ago.to_string()],
            )
            .await?,
            Some("interrupted_run_expired".to_string())
        );
        assert_eq!(
            job_status_and_error(pool, lately).await?.0,
            "queued",
            "it waits 30 minutes from when it was put back"
        );
        Ok(())
    }
    .await;
    let cleanup = picked.cleanup().await;
    test_result?;
    cleanup
}

/// The picked machine is off and gets started for an automation's run, not one
/// that left the list since, whose removal is the newest change to any of the
/// space's machines. A lease that its last stop left behind is released first.
#[tokio::test]
async fn an_automation_starts_the_picked_machine_rather_than_a_removed_one() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping removed machine automation test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let picked = PickedSpace::seed(pool, "removed-machine").await?;
    let test_result: anyhow::Result<()> = async {
        let pool = &picked.space.managed.pool;
        let pick = picked.add_a_stopped_machine().await?;
        picked.pick(pick).await;
        for launches in [1, 2] {
            sql(
                pool,
                "update runtimes set status = 'removed' where id = $1",
                &[&picked.space.hosted()],
            )
            .await?;
            assert_eq!(
                picked
                    .space
                    .run_automation("hosted", None, &[OWN_AI])
                    .await?,
                Ok(vec![Some(pick)])
            );
            assert_eq!(picked.launches().await, launches);
            stop_runtime(pool, &pick).await?;
        }
        Ok(())
    }
    .await;
    let cleanup = picked.cleanup().await;
    test_result?;
    cleanup
}
