//! An agent with a machine of its own runs its turns there while that machine is
//! up or starting. While it is off, they go where those of the space's other
//! agents go, and the setting stays.

use super::*;

/// One on Instafy AI and one on the owner's own, in the order of their handles.
const BOTH: [&str; 2] = ["octo", OWN_AI];

impl Space {
    /// Make a new hosted machine the own one of both agents.
    async fn add_own_machine(&self) -> anyhow::Result<Uuid> {
        let own = Uuid::new_v4();
        insert_ready_runtime(
            &self.managed.pool,
            &self.managed.project_id,
            &own,
            &self.state.provider_registry.default_provider_id(),
            json!({ "agent": true, "origin": true }),
        )
        .await?;
        for handle in BOTH {
            self.pin(handle, own).await?;
        }
        Ok(own)
    }

    /// Bring `runtime_id` to `status`, with a new lease that has `lease`. It has
    /// been seen only where it is up.
    async fn bring_to(
        &self,
        runtime_id: Uuid,
        status: &str,
        lease: Option<&str>,
    ) -> anyhow::Result<()> {
        let pool = &self.managed.pool;
        let lease_id = lease.map(|_| Uuid::new_v4());
        if let Some(lease) = lease {
            sql(
                pool,
                "insert into runtime_leases (id, project_id, runtime_id, status)
                 values ($1, $2, $3, $4)",
                &[&lease_id, &self.managed.project_id, &runtime_id, &lease],
            )
            .await?;
        }
        sql(
            pool,
            "update runtimes
             set status = $2, active_lease_id = $3, last_seen_at = case when $4 then now() end
             where id = $1",
            &[&runtime_id, &status, &lease_id, &(status == "ready")],
        )
        .await?;
        Ok(())
    }

    /// The machine that `job_id` is queued for.
    async fn queued_for(&self, job_id: Uuid) -> anyhow::Result<Option<Uuid>> {
        sql_one(
            &self.managed.pool,
            "select target_runtime_id from agent_jobs where id = $1",
            &[&job_id],
        )
        .await
    }
}

/// A message goes to its agents' own machine in the states in which the machine
/// list says that the machine runs them, and to the space's machine otherwise.
#[tokio::test]
async fn agents_whose_own_machine_is_off_run_where_the_others_do() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping agents' own machine test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let space = Space::seed(pool, "agents-own-machine").await?;
    let test_result: anyhow::Result<()> = async {
        let own = space.add_own_machine().await?;
        space.select_hosted().await;
        // What the machine is called in a message, its status and its lease's.
        for (machine, status, lease, runs_its_agents) in [
            ("up", "ready", Some("active"), true),
            ("starting", "requested", Some("launching"), true),
            ("refused", "requested", None, false),
            ("failed to start", "requested", Some("failed"), false),
            ("being stopped", "requested", Some("cleanup_pending"), false),
            ("finishing its last work", "draining", Some("active"), false),
            ("stopped", "stopped", None, false),
            ("offline", "offline", None, false),
            ("removed", "removed", None, false),
            ("up again", "ready", Some("active"), true),
        ] {
            space.bring_to(own, status, lease).await?;
            space.update_last(space.hosted()).await?;
            for handle in BOTH {
                let sent = space
                    .send(space.turn(Uuid::new_v4(), &[handle], None))
                    .await
                    .map_err(|error| controller_error(machine, error))?;
                assert_eq!(
                    space.queued_for(sent.job_id.expect("a queued job")).await?,
                    Some(if runs_its_agents { own } else { space.hosted() }),
                    "{machine}: {handle}"
                );
            }
            let list = space
                .request(runtime::router(), "GET", "runtime/status", json!(null))
                .await?;
            let listed = list["runtimes"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|entry| entry["runtimeId"] == json!(own))
                .map(|entry| entry["runsItsAgents"].clone());
            assert_eq!(
                listed,
                (status != "removed").then(|| json!(runs_its_agents)),
                "{machine}: what the apps are told"
            );
        }
        Ok(())
    }
    .await;
    let cleanup = space.managed.cleanup().await;
    test_result?;
    cleanup
}

/// Each start of the Desktop app gives the computer a new machine id, and leaves
/// the agents that were set to run on the computer with the old one. A message to
/// that one, or Reconnect, asks for a start that never comes.
#[tokio::test]
async fn agents_of_a_computer_run_after_its_app_is_started_again() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping restarted app test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let space = Space::seed(pool, "restarted-app").await?;
    let test_result: anyhow::Result<()> = async {
        let before_the_restart = Uuid::new_v4();
        insert_private_runtime(
            &space.managed.pool,
            &space.managed.project_id,
            &before_the_restart,
            &space.managed.owner_user_id,
            &Uuid::new_v4(),
        )
        .await?;
        for handle in BOTH {
            space.pin(handle, before_the_restart).await?;
        }
        space.select_computer(Some("auto")).await;
        for (status, lease) in [
            ("offline", None),
            ("requested", Some("launching")),
            ("draining", None),
            ("removed", None),
        ] {
            space.bring_to(before_the_restart, status, lease).await?;
            let turn = space.turn(Uuid::new_v4(), &BOTH, None);
            assert_eq!(
                space.machines_of(turn, status).await?,
                [None, Some(space.computer())],
                "{status}: any hosted machine may take the turn on Instafy AI"
            );
        }
        Ok(())
    }
    .await;
    let cleanup = space.managed.cleanup().await;
    test_result?;
    cleanup
}

/// The machine list says that the computer's old machine is off, also once a
/// message has asked for it, so that the apps go by its new one. And it says
/// whether the person picked the machine or their computer had only connected.
#[tokio::test]
async fn the_machine_list_says_a_computer_is_off_after_its_app_was_started_again(
) -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping restarted app's list test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let space = Space::seed(pool, "restarted-app-list").await?;
    let test_result: anyhow::Result<()> = async {
        let before_the_restart = Uuid::new_v4();
        insert_private_runtime(
            &space.managed.pool,
            &space.managed.project_id,
            &before_the_restart,
            &space.managed.owner_user_id,
            &Uuid::new_v4(),
        )
        .await?;
        for (source, picked) in [("auto", false), ("workspace", false), ("user", true)] {
            space
                .state
                .runtime_preferences
                .set_private(
                    space.managed.project_id,
                    space.managed.owner_user_id,
                    Some(before_the_restart),
                    Some(source.to_string()),
                    Some(COMPUTER_NAME.to_string()),
                )
                .await;
            for (status, lease, up) in [
                ("ready", Some("active"), true),
                ("stopped", None, false),
                ("requested", Some("pending"), false),
                ("requested", Some("launching"), false),
                ("requested", None, false),
            ] {
                space.bring_to(before_the_restart, status, lease).await?;
                let list = space
                    .request(runtime::router(), "GET", "runtime/status", json!(null))
                    .await?;
                let told = |runtime_id: Uuid| {
                    list["runtimes"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .find(|entry| entry["runtimeId"] == json!(runtime_id))
                        .map(|entry| {
                            ["isUpOrStarting", "isPreferred", "isPickedByPerson"]
                                .map(|field| entry[field].clone())
                        })
                };
                assert_eq!(
                    [told(before_the_restart), told(space.computer())],
                    [
                        Some([json!(up), json!(true), json!(picked)]),
                        Some([json!(true), json!(false), json!(false)]),
                    ],
                    "{status} with a lease that is {lease:?}, selected by {source}"
                );
            }
        }
        Ok(())
    }
    .await;
    let cleanup = space.managed.cleanup().await;
    test_result?;
    cleanup
}

/// While the hosted machine of a person's agents sleeps, the one on their own AI
/// may run on their computer, as their other agents do.
#[tokio::test]
async fn agents_of_a_sleeping_hosted_machine_may_run_on_their_persons_computer(
) -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping sleeping own machine test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let space = Space::seed(pool, "sleeping-own-machine").await?;
    let test_result: anyhow::Result<()> = async {
        let own = space.add_own_machine().await?;
        space.bring_to(own, "stopped", None).await?;
        space.select_computer(Some("auto")).await;
        let turn = space.turn(Uuid::new_v4(), &BOTH, None);
        assert_eq!(
            space.machines_of(turn, "their machine sleeps").await?,
            [None, Some(space.computer())],
            "any hosted machine may take the turn on Instafy AI"
        );
        Ok(())
    }
    .await;
    let cleanup = space.managed.cleanup().await;
    test_result?;
    cleanup
}

/// A message that comes while its agent's own machine is starting waits for it,
/// until that start times out.
#[tokio::test]
async fn a_message_waits_for_its_agents_own_machine_until_the_start_times_out() -> anyhow::Result<()>
{
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping agent's starting machine test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let mut space = Space::seed(pool, "agents-starting-machine").await?;
    let test_result: anyhow::Result<()> = async {
        let provider = spawn_recording_hosted_provider().await?;
        space.reconfigure(|config| {
            config.runtime_providers[0].endpoint = Some(provider.endpoint.clone());
        });
        let own = space.add_own_machine().await?;
        space.bring_to(own, "requested", Some("launching")).await?;
        space.select_computer(Some("auto")).await;
        let sent = space
            .send(space.turn(Uuid::new_v4(), &[OWN_AI], None))
            .await
            .map_err(|error| controller_error("the owner's message", error))?;
        let job_id = sent.job_id.expect("a queued job");
        runtime::sweep_idle_activity(&space.state).await?;
        assert_eq!(space.queued_for(job_id).await?, Some(own), "it is starting");

        sql(
            &space.managed.pool,
            "update runtime_leases set requested_at = now() - interval '16 minutes'
             where runtime_id = $1",
            &[&own],
        )
        .await?;
        runtime::sweep_idle_activity(&space.state).await?;
        assert_eq!(space.queued_for(job_id).await?, None, "the start timed out");
        Ok(())
    }
    .await;
    let cleanup = space.managed.cleanup().await;
    test_result?;
    cleanup
}
