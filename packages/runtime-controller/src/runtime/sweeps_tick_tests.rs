//! The idle sweep tick on the migrated database: how many pool checkouts a
//! tick with nothing to do takes, how many a project the activity tracker
//! holds adds, and that a tick on a pool of one still acts on every step that
//! finds work, so no step holds the tick's connection while its action waits
//! for another.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::http::StatusCode;
use axum::Json;
use bb8_postgres::PostgresConnectionManager;
use chrono::Utc;
use serde_json::json;
use tokio_postgres::types::Json as PgJson;
use uuid::Uuid;

use crate::config::{ClaudeCodeLaneUsers, DeviceGrantUsers, RuntimeProviderConfig};
use crate::tests::{
    build_app_config, build_test_state, pool_gets, require_origin_test_pool, spawn_aborting,
    test_origin_private_key, test_origin_public_key, with_empty_tables, with_shared_db_fixture,
    SharedDbFixture,
};

/// Long enough for any one checkout on an idle test database, short enough
/// that an action waiting on a connection the tick still holds fails fast.
const POOL_OF_ONE_CHECKOUT_TIMEOUT: Duration = Duration::from_secs(2);

/// A whole tick, every action included, on the pool of one.
const TICK_DEADLINE: Duration = Duration::from_secs(60);

/// A hosted provider id (by its `instafy_cloud_` prefix) that only these
/// tests configure.
const HOSTED_TEST_PROVIDER: &str = "instafy_cloud_sweep_tick_test";

/// A provider that is not hosted, for the launches the two launch-timeout
/// steps stop: the idle hosted stop passes over its runtimes, so only their
/// own step can stop them.
const MACHINE_TEST_PROVIDER: &str = "sweep_tick_test_machines";

/// Every step's candidate query starts from one of these tables, or finds a
/// deleted space only through a row in one, so a tick on empty copies of
/// them has nothing to do.
const SWEEP_TABLES: [&str; 6] = [
    "runtimes",
    "agent_jobs",
    "runtime_tunnel_grants",
    "runs",
    "conversation_send_queue",
    "automations",
];

/// A tick with nothing to do takes one pool checkout for all of its steps,
/// where each step used to take its own, whether local-engine turns are on
/// or not.
#[tokio::test]
async fn an_idle_sweep_tick_takes_one_pool_checkout() -> anyhow::Result<()> {
    with_empty_tables(&SWEEP_TABLES, |pool| async move {
        for lane in [DeviceGrantUsers::Nobody, DeviceGrantUsers::Everyone] {
            let mut config = build_app_config(
                test_origin_private_key(),
                test_origin_public_key(),
                "idle-sweep-tick-checkouts",
            );
            config.claude_code_lane = ClaudeCodeLaneUsers(lane.clone());
            let state = build_test_state(pool.clone(), config);
            for tick in 1..=2 {
                let before = pool_gets(&pool);
                crate::runtime::sweep_idle_activity(&state).await?;
                assert_eq!(
                    pool_gets(&pool) - before,
                    1,
                    "idle tick {tick} takes one checkout (lane {lane:?})"
                );
                let pool_state = pool.state();
                assert_eq!(
                    pool_state.idle_connections, pool_state.connections,
                    "tick {tick} gave its connection back (lane {lane:?})"
                );
            }
        }
        Ok(())
    })
    .await
}

/// A project the in-memory activity tracker holds comes up for a lease
/// release every idle TTL, and the sweep re-arms it when nothing was
/// released. Its release takes a checkout of its own and the rest of the
/// tick still shares one, so each such project costs one checkout, as it did
/// when every step took its own.
#[tokio::test]
async fn a_sweep_tick_with_a_tracked_project_takes_one_checkout_more() -> anyhow::Result<()> {
    with_empty_tables(&SWEEP_TABLES, |pool| async move {
        let state = build_test_state(
            pool.clone(),
            build_app_config(
                test_origin_private_key(),
                test_origin_public_key(),
                "idle-sweep-tick-tracked-project",
            ),
        );
        let project_id = Uuid::new_v4();
        state
            .runtime_activity
            .mark_active(
                project_id,
                Some(30),
                Some(Utc::now() - chrono::Duration::hours(1)),
            )
            .await;

        let before = pool_gets(&pool);
        crate::runtime::sweep_idle_activity(&state).await?;
        assert_eq!(
            pool_gets(&pool) - before,
            2,
            "the lease release takes one checkout and the rest of the tick one"
        );
        let pool_state = pool.state();
        assert_eq!(
            pool_state.idle_connections, pool_state.connections,
            "the tick gave its connection back"
        );
        assert!(
            state.runtime_activity.idle_candidates().await.is_empty(),
            "the sweep re-armed the project it found nothing to release for"
        );

        let before = pool_gets(&pool);
        crate::runtime::sweep_idle_activity(&state).await?;
        assert_eq!(
            pool_gets(&pool) - before,
            1,
            "a re-armed project costs nothing until its TTL runs out again"
        );
        Ok(())
    })
    .await
}

/// One project per step with work, so no step's candidate is another's.
struct Spaces {
    tracker: Uuid,
    orphan_requested: Uuid,
    stuck_requested: Uuid,
    stale: Uuid,
    idle_hosted: Uuid,
    requeued: Uuid,
    stuck_queued: Uuid,
    terminal: Uuid,
    stranded: Uuid,
    undeliverable: Uuid,
    stopped_turn: Uuid,
    stopped_browser_turn: Uuid,
    deleted: Uuid,
}

impl Spaces {
    fn new() -> Self {
        Self {
            tracker: Uuid::new_v4(),
            orphan_requested: Uuid::new_v4(),
            stuck_requested: Uuid::new_v4(),
            stale: Uuid::new_v4(),
            idle_hosted: Uuid::new_v4(),
            requeued: Uuid::new_v4(),
            stuck_queued: Uuid::new_v4(),
            terminal: Uuid::new_v4(),
            stranded: Uuid::new_v4(),
            undeliverable: Uuid::new_v4(),
            stopped_turn: Uuid::new_v4(),
            stopped_browser_turn: Uuid::new_v4(),
            deleted: Uuid::new_v4(),
        }
    }

    fn all(&self) -> Vec<Uuid> {
        vec![
            self.tracker,
            self.orphan_requested,
            self.stuck_requested,
            self.stale,
            self.idle_hosted,
            self.requeued,
            self.stuck_queued,
            self.terminal,
            self.stranded,
            self.undeliverable,
            self.stopped_turn,
            self.stopped_browser_turn,
            self.deleted,
        ]
    }
}

/// What the tick should find, one row per step with work.
struct Seeded {
    tracker_job: Uuid,
    orphan_requested_runtime: Uuid,
    stuck_requested_runtime: Uuid,
    stale_runtime: Uuid,
    idle_hosted_runtime: Uuid,
    requeued_job: Uuid,
    requeued_run: Uuid,
    stuck_queued_runtime: Uuid,
    terminal_runtime: Uuid,
    stranded_job: Uuid,
    stranded_run: Uuid,
    undeliverable_job: Uuid,
    undeliverable_run: Uuid,
    stopped_turn_run: Uuid,
    stopped_browser_turn_run: Uuid,
    deleted_runtime: Uuid,
}

async fn insert_runtime(
    client: &tokio_postgres::Client,
    project_id: Uuid,
    provider: &str,
    status: &str,
    idle_ttl_seconds: i32,
    last_seen_age_seconds: Option<i64>,
    age_seconds: i64,
) -> anyhow::Result<Uuid> {
    let runtime_id = Uuid::new_v4();
    client
        .execute(
            "insert into runtimes (
                 id, project_id, provider, status, idle_ttl_seconds, last_seen_at,
                 created_at, updated_at
             ) values (
                 $1, $2, $3, $4, $5, now() - ($6::bigint * interval '1 second'),
                 now() - ($7::bigint * interval '1 second'),
                 now() - ($7::bigint * interval '1 second')
             )",
            &[
                &runtime_id,
                &project_id,
                &provider,
                &status,
                &idle_ttl_seconds,
                &last_seen_age_seconds,
                &age_seconds,
            ],
        )
        .await?;
    Ok(runtime_id)
}

/// Puts `runtime_id` on a new lease of `status`, requested (and, unless it is
/// still launching, launched) `age_seconds` ago.
async fn attach_lease(
    client: &tokio_postgres::Client,
    project_id: Uuid,
    runtime_id: Uuid,
    status: &str,
    age_seconds: i64,
) -> anyhow::Result<()> {
    let lease_id = Uuid::new_v4();
    client
        .execute(
            "insert into runtime_leases (
                 id, project_id, runtime_id, status, requested_at, launched_at
             ) values (
                 $1, $2, $3, $4, now() - ($5::bigint * interval '1 second'),
                 case when $4 = 'launching' then null
                      else now() - ($5::bigint * interval '1 second') end
             )",
            &[&lease_id, &project_id, &runtime_id, &status, &age_seconds],
        )
        .await?;
    client
        .execute(
            "update runtimes set active_lease_id = $2 where id = $1",
            &[&runtime_id, &lease_id],
        )
        .await?;
    Ok(())
}

async fn insert_run(client: &tokio_postgres::Client, project_id: Uuid) -> anyhow::Result<Uuid> {
    let run_id = Uuid::new_v4();
    client
        .execute(
            "insert into runs (id, project_id, run_type, status, progress, progress_stage)
             values ($1, $2, 'prompt', 'queued', 0, 'agent:queued')",
            &[&run_id, &project_id],
        )
        .await?;
    Ok(run_id)
}

#[allow(clippy::too_many_arguments)]
async fn insert_job(
    client: &tokio_postgres::Client,
    project_id: Uuid,
    status: &str,
    intent: &str,
    run_id: Option<Uuid>,
    target_runtime_id: Option<Uuid>,
    payload: serde_json::Value,
    age_seconds: i64,
) -> anyhow::Result<Uuid> {
    let job_id = Uuid::new_v4();
    client
        .execute(
            "insert into agent_jobs (
                 id, project_id, status, intent, run_id, target_runtime_id, payload,
                 created_at
             ) values ($1, $2, $3, $4, $5, $6, $7, now() - ($8::bigint * interval '1 second'))",
            &[
                &job_id,
                &project_id,
                &status,
                &intent,
                &run_id,
                &target_runtime_id,
                &PgJson(payload),
                &age_seconds,
            ],
        )
        .await?;
    Ok(job_id)
}

async fn seed(client: &tokio_postgres::Client, spaces: &Spaces) -> anyhow::Result<Seeded> {
    for project_id in spaces.all() {
        // The deleted space was deleted five minutes ago, past the grace
        // that leaves it to its delete's own stop.
        client
            .execute(
                "insert into projects (id, project_type, status, updated_at)
                 values ($1, 'customer',
                         case when $2 then 'deleted' else 'active' end,
                         case when $2 then now() - interval '5 minutes' else now() end)",
                &[&project_id, &(project_id == spaces.deleted)],
            )
            .await?;
    }

    // In-memory idle candidate: a turn whose job lease ran out.
    let tracker_job = insert_job(
        client,
        spaces.tracker,
        "leased",
        "terminal_command",
        None,
        None,
        json!({}),
        600,
    )
    .await?;
    client
        .execute(
            "update agent_jobs set leased_at = now() - interval '10 minutes',
                                   lease_expires_at = now() - interval '1 minute'
             where id = $1",
            &[&tracker_job],
        )
        .await?;

    // A launch request that never got a lease or came up.
    let orphan_requested_runtime = insert_runtime(
        client,
        spaces.orphan_requested,
        MACHINE_TEST_PROVIDER,
        "requested",
        3600,
        None,
        2 * 60 * 60,
    )
    .await?;

    // A launch whose lease never registered within the launch timeout.
    let stuck_requested_runtime = insert_runtime(
        client,
        spaces.stuck_requested,
        MACHINE_TEST_PROVIDER,
        "requested",
        3600,
        None,
        2 * 60 * 60,
    )
    .await?;
    attach_lease(
        client,
        spaces.stuck_requested,
        stuck_requested_runtime,
        "launching",
        2 * 60 * 60,
    )
    .await?;

    // A runtime whose heartbeat stopped an hour ago.
    let stale_runtime = insert_runtime(
        client,
        spaces.stale,
        "self-hosted",
        "ready",
        60,
        Some(60 * 60),
        2 * 60 * 60,
    )
    .await?;

    // A healthy hosted runtime nobody has used since it launched two hours
    // ago.
    let idle_hosted_runtime = insert_runtime(
        client,
        spaces.idle_hosted,
        HOSTED_TEST_PROVIDER,
        "ready",
        600,
        Some(5),
        2 * 60 * 60,
    )
    .await?;
    attach_lease(
        client,
        spaces.idle_hosted,
        idle_hosted_runtime,
        "active",
        2 * 60 * 60,
    )
    .await?;

    // A job a stop requeued an hour ago, in a space with no runtime left.
    let requeued_run = insert_run(client, spaces.requeued).await?;
    let requeued_job = insert_job(
        client,
        spaces.requeued,
        "queued",
        "feature",
        Some(requeued_run),
        None,
        json!({
            "requeuedAt": (Utc::now() - chrono::Duration::hours(1)).to_rfc3339(),
            "requeuedReason": "heartbeat_timeout",
        }),
        2 * 60 * 60,
    )
    .await?;

    // A hosted runtime that went quiet with a job queued for it.
    let stuck_queued_runtime = insert_runtime(
        client,
        spaces.stuck_queued,
        HOSTED_TEST_PROVIDER,
        "ready",
        600,
        Some(2 * 60),
        60,
    )
    .await?;
    attach_lease(
        client,
        spaces.stuck_queued,
        stuck_queued_runtime,
        "active",
        60,
    )
    .await?;
    insert_job(
        client,
        spaces.stuck_queued,
        "queued",
        "terminal_command",
        None,
        Some(stuck_queued_runtime),
        json!({}),
        5 * 60,
    )
    .await?;

    // A runtime record that has been offline for 25 minutes.
    let terminal_runtime = insert_runtime(
        client,
        spaces.terminal,
        "self-hosted",
        "offline",
        600,
        Some(2 * 60 * 60),
        25 * 60,
    )
    .await?;

    // A platform AI job pinned to a stopped self-hosted machine.
    let stranded_runtime = insert_runtime(
        client,
        spaces.stranded,
        "self-hosted",
        "stopped",
        600,
        None,
        0,
    )
    .await?;
    let stranded_run = insert_run(client, spaces.stranded).await?;
    let stranded_job = insert_job(
        client,
        spaces.stranded,
        "queued",
        "feature",
        Some(stranded_run),
        Some(stranded_runtime),
        json!({}),
        crate::runtime::STRANDED_PLATFORM_JOB_GRACE_SECONDS + 60,
    )
    .await?;

    // A job holding device grants that a stop requeued after its lease.
    let undeliverable_run = insert_run(client, spaces.undeliverable).await?;
    let undeliverable_job = insert_job(
        client,
        spaces.undeliverable,
        "queued",
        "feature",
        Some(undeliverable_run),
        None,
        json!({}),
        60,
    )
    .await?;
    client
        .execute(
            "update agent_jobs
                set grant_ids = array[gen_random_uuid()], lease_attempts = 1,
                    trigger_received_at = now()
              where id = $1",
            &[&undeliverable_job],
        )
        .await?;

    // A local-engine turn a runtime stop failed two minutes ago, whose run's
    // end the stop's own write never wrote.
    let stopped_turn_conversation = Uuid::new_v4();
    client
        .execute(
            "insert into conversations (id, project_id, metadata, visibility)
             values ($1, $2, '{}'::jsonb, 'public')",
            &[&stopped_turn_conversation, &spaces.stopped_turn],
        )
        .await?;
    let stopped_turn_run = Uuid::new_v4();
    client
        .execute(
            "insert into runs (id, project_id, conversation_id, run_type, status, progress)
             values ($1, $2, $3, 'prompt', 'in_progress', 0)",
            &[
                &stopped_turn_run,
                &spaces.stopped_turn,
                &stopped_turn_conversation,
            ],
        )
        .await?;
    let stopped_turn_job = insert_job(
        client,
        spaces.stopped_turn,
        "failed",
        "feature",
        Some(stopped_turn_run),
        None,
        json!({ "metadata": { "agent": { "handle": "octo" } } }),
        5 * 60,
    )
    .await?;
    client
        .execute(
            "update agent_jobs
                set engine = $2, conversation_id = $3, outcome = 'failed',
                    error_message = $4, trigger_received_at = now() - interval '5 minutes',
                    completed_at = now() - interval '2 minutes'
              where id = $1",
            &[
                &stopped_turn_job,
                &crate::claude_code_lane::ENGINE,
                &stopped_turn_conversation,
                &crate::claude_code_lane::MACHINE_STOPPED_MESSAGE,
            ],
        )
        .await?;

    // A Shared Browser turn a runtime stop failed two minutes ago, whose
    // run's end the stop's own write never wrote.
    let stopped_browser_turn_conversation = Uuid::new_v4();
    client
        .execute(
            "insert into conversations (id, project_id, metadata, visibility)
             values ($1, $2, '{}'::jsonb, 'public')",
            &[
                &stopped_browser_turn_conversation,
                &spaces.stopped_browser_turn,
            ],
        )
        .await?;
    let stopped_browser_turn_run = Uuid::new_v4();
    client
        .execute(
            "insert into runs (id, project_id, conversation_id, run_type, status, progress)
             values ($1, $2, $3, 'prompt', 'in_progress', 40)",
            &[
                &stopped_browser_turn_run,
                &spaces.stopped_browser_turn,
                &stopped_browser_turn_conversation,
            ],
        )
        .await?;
    let stopped_browser_turn_job = insert_job(
        client,
        spaces.stopped_browser_turn,
        "failed",
        "feature",
        Some(stopped_browser_turn_run),
        None,
        json!({ "metadata": { "browserTransport": "shared" } }),
        5 * 60,
    )
    .await?;
    client
        .execute(
            "update agent_jobs
                set conversation_id = $2, outcome = 'failed', error_message = $3,
                    completed_at = now() - interval '2 minutes'
              where id = $1",
            &[
                &stopped_browser_turn_job,
                &stopped_browser_turn_conversation,
                &crate::runtime::SHARED_BROWSER_DISCONNECTED_ERROR,
            ],
        )
        .await?;

    // A hosted runtime still up in a space deleted five minutes ago.
    let deleted_runtime = insert_runtime(
        client,
        spaces.deleted,
        HOSTED_TEST_PROVIDER,
        "ready",
        600,
        Some(5),
        2 * 60 * 60,
    )
    .await?;
    attach_lease(
        client,
        spaces.deleted,
        deleted_runtime,
        "active",
        2 * 60 * 60,
    )
    .await?;

    Ok(Seeded {
        tracker_job,
        orphan_requested_runtime,
        stuck_requested_runtime,
        stale_runtime,
        idle_hosted_runtime,
        requeued_job,
        requeued_run,
        stuck_queued_runtime,
        terminal_runtime,
        stranded_job,
        stranded_run,
        undeliverable_job,
        undeliverable_run,
        stopped_turn_run,
        stopped_browser_turn_run,
        deleted_runtime,
    })
}

async fn runtime_status(
    client: &tokio_postgres::Client,
    runtime_id: Uuid,
) -> anyhow::Result<String> {
    Ok(client
        .query_one("select status from runtimes where id = $1", &[&runtime_id])
        .await?
        .get("status"))
}

async fn job_status(
    client: &tokio_postgres::Client,
    job_id: Uuid,
) -> anyhow::Result<(String, Option<String>)> {
    let row = client
        .query_one(
            "select status, outcome from agent_jobs where id = $1",
            &[&job_id],
        )
        .await?;
    Ok((row.get("status"), row.get("outcome")))
}

/// A tick on a pool of one acts on every step that has work: the tick's
/// connection is back in the pool before each action takes its own. Were it
/// held, each action would wait out the checkout timeout and fail: the stops
/// and the lease release would not happen, and a failed run would be
/// published without the run it read.
#[tokio::test]
async fn a_sweep_tick_on_a_pool_of_one_acts_on_every_step_with_work() -> anyhow::Result<()> {
    let setup = require_origin_test_pool("a_sweep_tick_on_a_pool_of_one_acts").await?;
    let spaces = Spaces::new();
    let fixture = SharedDbFixture {
        projects: spaces.all(),
        ..SharedDbFixture::default()
    };
    with_shared_db_fixture(fixture, async {
        // The runtime of each release, so the assertions below count only
        // this test's own: a step may also release what an earlier, aborted
        // run left in a long-lived test database.
        let released: Arc<Mutex<Vec<Option<Uuid>>>> = Arc::default();
        let provider_app = axum::Router::new()
            .route(
                "/runtime/release",
                axum::routing::post({
                    let released = released.clone();
                    move |body: axum::body::Bytes| {
                        let released = released.clone();
                        async move {
                            let runtime_id = serde_json::from_slice::<serde_json::Value>(&body)
                                .ok()
                                .and_then(|body| {
                                    body["runtime_id"]
                                        .as_str()
                                        .and_then(|value| Uuid::parse_str(value).ok())
                                });
                            released.lock().unwrap().push(runtime_id);
                            StatusCode::NO_CONTENT
                        }
                    }
                }),
            )
            .route(
                "/runtime/inspect",
                axum::routing::post(|| async { Json(json!({ "oom_killed": false })) }),
            );
        let provider_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let provider_address = provider_listener.local_addr()?;
        let _provider = spawn_aborting(async move {
            axum::serve(provider_listener, provider_app)
                .await
                .expect("serve sweep tick test provider");
        });

        let seeded = seed(&*setup.get().await?, &spaces).await?;

        let manager = PostgresConnectionManager::new_from_stringlike(
            std::env::var("TEST_DATABASE_URL")?,
            crate::config::database_tls(),
        )?;
        let pool = bb8::Pool::builder()
            .max_size(1)
            .connection_timeout(POOL_OF_ONE_CHECKOUT_TIMEOUT)
            .build(manager)
            .await?;
        let mut config = build_app_config(
            test_origin_private_key(),
            test_origin_public_key(),
            "sweep-tick-pool-of-one",
        );
        // The stopped turn's repair runs only while local-engine turns are on.
        config.claude_code_lane = ClaudeCodeLaneUsers(DeviceGrantUsers::Everyone);
        for provider_id in [HOSTED_TEST_PROVIDER, MACHINE_TEST_PROVIDER] {
            config.runtime_providers.push(RuntimeProviderConfig {
                id: provider_id.to_string(),
                display_name: "Sweep tick test".to_string(),
                kind: "test".to_string(),
                owner_org_id: None,
                allowed_org_ids: vec![],
                endpoint: Some(format!("http://{provider_address}")),
                auth_token: None,
                metadata: None,
            });
        }
        let state = build_test_state(pool.clone(), config);
        state
            .runtime_activity
            .mark_active(
                spaces.tracker,
                Some(60),
                Some(Utc::now() - chrono::Duration::hours(1)),
            )
            .await;
        let mut events = state.events.subscribe();

        tokio::time::timeout(TICK_DEADLINE, crate::runtime::sweep_idle_activity(&state))
            .await
            .expect("the sweep tick finished")?;

        let client = setup.get().await?;
        let (status, _) = job_status(&client, seeded.tracker_job).await?;
        assert_eq!(
            status, "queued",
            "the idle release requeued the expired lease"
        );
        for (step, runtime_id, expected) in [
            ("orphan launch", seeded.orphan_requested_runtime, "stopped"),
            ("launch timeout", seeded.stuck_requested_runtime, "stopped"),
            ("heartbeat timeout", seeded.stale_runtime, "stopped"),
            ("idle hosted stop", seeded.idle_hosted_runtime, "stopped"),
            (
                "queued stall recovery",
                seeded.stuck_queued_runtime,
                "stopped",
            ),
            ("terminal cleanup", seeded.terminal_runtime, "removed"),
            ("deleted space stop", seeded.deleted_runtime, "stopped"),
        ] {
            assert_eq!(
                runtime_status(&client, runtime_id).await?,
                expected,
                "{step} did not act"
            );
        }
        let deleted_stop_reason: Option<String> = client
            .query_one(
                "select data ->> 'reason' from runtime_events
                 where runtime_id = $1 and kind = 'stopped'",
                &[&seeded.deleted_runtime],
            )
            .await?
            .get(0);
        assert_eq!(
            deleted_stop_reason.as_deref(),
            Some("space_deleted"),
            "another step took the deleted space's runtime"
        );
        let deleted_releases = released
            .lock()
            .unwrap()
            .iter()
            .filter(|runtime_id| **runtime_id == Some(seeded.deleted_runtime))
            .count();
        assert_eq!(
            deleted_releases, 1,
            "the deleted space's machine was released once"
        );
        assert_eq!(
            job_status(&client, seeded.requeued_job).await?,
            ("failed".to_string(), Some("expired".to_string())),
            "the requeued job expiry did not act"
        );
        assert_eq!(
            job_status(&client, seeded.stranded_job).await?,
            ("failed".to_string(), Some("failed".to_string())),
            "the stranded platform job did not fail"
        );
        assert_eq!(
            job_status(&client, seeded.undeliverable_job).await?,
            ("failed".to_string(), Some("failed".to_string())),
            "the job that can no longer start did not fail"
        );
        let stopped_turn = client
            .query_one(
                "select status,
                        (select count(*) from conversation_messages
                          where run_id = runs.id and metadata ->> 'kind' = $2)
                   from runs where id = $1",
                &[
                    &seeded.stopped_turn_run,
                    &crate::claude_code_lane::MACHINE_STOPPED,
                ],
            )
            .await?;
        assert_eq!(
            (
                stopped_turn.get::<_, String>(0),
                stopped_turn.get::<_, i64>(1)
            ),
            ("failed".to_string(), 1),
            "the stopped turn's repair did not write its end"
        );
        let stopped_browser_turn: String = client
            .query_one(
                "select status from runs where id = $1",
                &[&seeded.stopped_browser_turn_run],
            )
            .await?
            .get(0);
        assert_eq!(
            stopped_browser_turn, "failed",
            "the stopped browser turn's repair did not end its run"
        );

        // Each failed run is published with the run it read on a connection
        // of its own.
        let mut published = HashMap::new();
        while let Ok(event) = events.try_recv() {
            if event.kind == "run.completed" {
                if let Some(run_id) = event.run_id {
                    published.insert(run_id, event.data["run"]["id"].clone());
                }
            }
        }
        for run_id in [
            seeded.requeued_run,
            seeded.stranded_run,
            seeded.undeliverable_run,
            seeded.stopped_turn_run,
            seeded.stopped_browser_turn_run,
        ] {
            assert_eq!(
                published.get(&run_id),
                Some(&json!(run_id)),
                "run {run_id} was published without its snapshot: {published:?}"
            );
        }
        Ok(())
    })
    .await
}

/// The release of an earlier candidate can outlive a new launch or activity
/// on a later one. Exercise the exact selected rows, without sweeping other
/// projects on a shared test database.
#[tokio::test]
async fn idle_stops_recheck_the_selected_generation_and_its_users() -> anyhow::Result<()> {
    let pool = crate::tests::require_origin_test_pool_with_max_size("idle selection", 1).await?;
    let projects = (0..10).map(|_| Uuid::new_v4()).collect::<Vec<_>>();
    let fixture = SharedDbFixture {
        projects: projects.clone(),
        ..Default::default()
    };
    with_shared_db_fixture(fixture, async {
        let released = Arc::new(Mutex::new(Vec::new()));
        let calls = released.clone();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let address = listener.local_addr()?;
        let app = axum::Router::new().route("/runtime/release", axum::routing::post(
            move |Json(body): Json<serde_json::Value>| {
                let calls = calls.clone();
                async move {
                    calls.lock().unwrap().push(body["runtime_id"].clone());
                    StatusCode::NO_CONTENT
                }
            },
        ));
        let _provider = spawn_aborting(async move { axum::serve(listener, app).await.unwrap() });
        let mut config = build_app_config(test_origin_private_key(), test_origin_public_key(), "idle-selection");
        config.runtime_providers.push(RuntimeProviderConfig {
            id: HOSTED_TEST_PROVIDER.to_string(),
            display_name: "Test provider".to_string(),
            kind: "test".to_string(),
            owner_org_id: None,
            allowed_org_ids: vec![],
            endpoint: Some(format!("http://{address}")),
            auth_token: None,
            metadata: None,
        });
        let state = build_test_state(pool.clone(), config);
        let conn = pool.get().await?;
        let db = &*conn;
        let mut ids = Vec::new();
        for (index, &project) in projects.iter().enumerate() {
            db.execute(
                "insert into projects(id, project_type, status) values ($1,'customer','active')",
                &[&project],
            ).await?;
            if index < 8 {
                let id = insert_runtime(db, project, HOSTED_TEST_PROVIDER, "ready", 600, Some(5), 7200).await?;
                ids.push(id);
                if index != 2 {
                    attach_lease(db, project, id, "active", 7200).await?;
                }
            }
        }
        // Both parents are idle. Only one tenant is active.
        for (owner, child) in [(6, 8), (7, 9)] {
            db.execute(
                "with parent as (
                 update runtime_leases set scope='shared' where runtime_id=$1 returning id
              ) insert into runtime_leases(project_id, runtime_id, scope, status, parent_lease_id, requested_at, launched_at)
                select $2, $1, 'tenant', 'active', id, now()-interval '2 hours', now()-interval '2 hours' from parent",
                &[&ids[owner], &projects[child]],
            ).await?;
        }
        db.execute(
            "insert into project_user_activity(project_id, last_active_at) values ($1, now())",
            &[&projects[8]],
        ).await?;
        let rows = db.query(
            &format!("select * from ({}) c where id = any($2)", super::IDLE_STOP_CANDIDATES),
            &[&1800.0_f64, &ids],
        ).await?;
        assert_eq!(rows.len(), ids.len());
        // A replacement, an initially unleased runtime that acquired a
        // lease, an editor, new work, and an in-flight provider release.
        db.execute(
            "update runtime_leases set status='released', released_at=now() where runtime_id=$1",
            &[&ids[1]],
        ).await?;
        for index in [1, 2] {
            attach_lease(db, projects[index], ids[index], "active", 0).await?;
        }
        db.execute(
            "insert into project_user_activity(project_id, last_active_at) values ($1, now())",
            &[&projects[3]],
        ).await?;
        let queued = insert_job(
            db, projects[4], "queued", "terminal_command", None, Some(ids[4]), json!({}), 0,
        ).await?;
        db.execute(
            "update runtime_leases set status='cleanup_pending' where runtime_id=$1",
            &[&ids[5]],
        ).await?;
        db.execute(
            "update runtimes set status='requested' where id=$1",
            &[&ids[5]],
        ).await?;
        drop(conn);
        // The active tenant rules its host out before the stop plans
        // a workspace flush. Only the tenant check borrows the pool.
        let (active, rest): (Vec<_>, Vec<_>) = rows.into_iter()
            .partition(|row| row.get::<_, Uuid>("id") == ids[6]);
        assert_eq!(active.len(), 1);
        let before = pool_gets(&pool);
        super::stop_idle_candidates(&state, &mut super::TickConnection::new(&pool), active).await?;
        assert_eq!(pool_gets(&pool) - before, 1);
        super::stop_idle_candidates(&state, &mut super::TickConnection::new(&pool), rest).await?;
        let conn = pool.get().await?;
        let mut statuses = Vec::new();
        for id in &ids {
            statuses.push(runtime_status(&conn, *id).await?);
        }
        assert_eq!(statuses, ["stopped", "ready", "ready", "ready", "ready", "requested", "ready", "stopped"]);
        assert_eq!(job_status(&conn, queued).await?.0, "queued");
        let calls = released.lock().unwrap();
        assert_eq!(calls.len(), 2);
        assert!(calls.contains(&json!(ids[0])) && calls.contains(&json!(ids[7])));
        Ok(())
    }).await
}

/// A provider post-mortem can outlive a launch or a different stop.
/// Only the observation that still matches may release its machine.
#[tokio::test]
async fn stale_heartbeat_rechecks_the_observed_runtime_after_inspection() -> anyhow::Result<()> {
    use tokio::sync::Notify;
    let pool = crate::tests::require_origin_test_pool_with_max_size("stale inspection", 1).await?;
    let project = Uuid::new_v4();
    let fixture = SharedDbFixture {
        projects: vec![project],
        ..Default::default()
    };
    with_shared_db_fixture(fixture, async {
        let entered = Arc::new(Notify::new());
        let resume = Arc::new(Notify::new());
        let calls = Arc::new(Mutex::new(Vec::new()));
        let app = axum::Router::new()
            .route(
                "/runtime/inspect",
                axum::routing::post({
                    let entered = entered.clone();
                    let resume = resume.clone();
                    move |Json(body): Json<serde_json::Value>| {
                        let entered = entered.clone();
                        let resume = resume.clone();
                        async move {
                            entered.notify_one();
                            resume.notified().await;
                            Json(json!({"oom_killed": true, "lease_id": body["lease_id"]}))
                        }
                    }
                }),
            )
            .route(
                "/runtime/release",
                axum::routing::post({
                    let calls = calls.clone();
                    move |Json(body): Json<serde_json::Value>| {
                        let calls = calls.clone();
                        async move {
                            calls.lock().unwrap().push(body["runtime_id"].clone());
                            StatusCode::NO_CONTENT
                        }
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let address = listener.local_addr()?;
        let _server = spawn_aborting(async move { axum::serve(listener, app).await.unwrap() });
        let mut config = build_app_config(
            test_origin_private_key(),
            test_origin_public_key(),
            "stale-inspection",
        );
        config.runtime_providers.push(RuntimeProviderConfig {
            id: HOSTED_TEST_PROVIDER.to_string(),
            display_name: "Test provider".to_string(),
            kind: "test".to_string(),
            owner_org_id: None,
            allowed_org_ids: vec![],
            endpoint: Some(format!("http://{address}")),
            auth_token: None,
            metadata: None,
        });
        let state = build_test_state(pool.clone(), config);
        pool.get()
            .await?
            .execute(
                "insert into projects(id, project_type, status) values ($1, 'customer', 'active')",
                &[&project],
            )
            .await?;

        for case in [
            "unchanged",
            "new_lease",
            "first_lease",
            "later_beat",
            "launching",
            "pending",
        ] {
            let db = pool.get().await?;
            let id = insert_runtime(
                &db,
                project,
                HOSTED_TEST_PROVIDER,
                "ready",
                60,
                Some(3600),
                7200,
            )
            .await?;
            if case != "first_lease" {
                attach_lease(&db, project, id, "active", 7200).await?;
            }
            let select = format!(
                "select * from ({}) c where id = $1",
                super::AUTO_STOP_STALE_RUNTIMES_QUERY,
            );
            let rows = db.query(&select, &[&id]).await?;
            assert_eq!(rows.len(), 1);
            drop(db);
            let change = async {
                tokio::time::timeout(Duration::from_secs(3), entered.notified()).await?;
                // This is the only pool slot. Inspection cannot hold it.
                let db = tokio::time::timeout(Duration::from_secs(2), pool.get()).await??;
                match case {
                    "first_lease" | "new_lease" => {
                        db.execute(
                            "update runtime_leases set status = 'released', released_at = now()
                             where runtime_id = $1",
                            &[&id],
                        )
                        .await?;
                        attach_lease(&db, project, id, "active", 0).await?;
                    }
                    "later_beat" => {
                        // A newer heartbeat could itself already be stale.
                        db.execute(
                            "update runtimes set last_seen_at = now() - interval '2 minutes'
                             where id = $1",
                            &[&id],
                        )
                        .await?;
                    }
                    "pending" | "launching" => {
                        let status = if case == "pending" {
                            "cleanup_pending"
                        } else {
                            "launching"
                        };
                        db.execute(
                            "update runtime_leases set status = $2 where runtime_id = $1",
                            &[&id, &status],
                        )
                        .await?;
                        assert!(db.query(&select, &[&id]).await?.is_empty());
                    }
                    _ => {}
                }
                resume.notify_one();
                anyhow::Ok(())
            };
            tokio::try_join!(super::stop_stale_candidates(&state, rows), change)?;
            let db = pool.get().await?;
            let expected = if case == "unchanged" {
                "stopped"
            } else {
                "ready"
            };
            assert_eq!(runtime_status(&db, id).await?, expected, "{case}");
            let oom: i64 = db
                .query_one(
                    "select count(*) from runtime_events where runtime_id = $1
                   and kind = 'stopped' and data->>'reason' = 'oom_killed'",
                    &[&id],
                )
                .await?
                .get(0);
            assert_eq!(oom, i64::from(case == "unchanged"), "{case}");
            let releases = std::mem::take(&mut *calls.lock().unwrap());
            let expected_calls = if case == "unchanged" {
                vec![json!(id)]
            } else {
                vec![]
            };
            assert_eq!(releases, expected_calls, "{case}");
        }
        Ok(())
    })
    .await
}

/// Registration and quarantine can both keep the lease the selector saw.
/// An orphan can also acquire its first lease while we wait for its lock.
#[tokio::test]
async fn launch_timeout_only_stops_the_unseen_request_it_selected() -> anyhow::Result<()> {
    use super::{RuntimeIdentityExpectation, StopObservation, StopOptions};

    let pool = require_origin_test_pool("launch timeout selection").await?;
    let project = Uuid::new_v4();
    let fixture = SharedDbFixture {
        projects: vec![project],
        ..Default::default()
    };
    with_shared_db_fixture(fixture, async {
        let state = build_test_state(
            pool.clone(),
            build_app_config(
                test_origin_private_key(),
                test_origin_public_key(),
                "launch timeout selection",
            ),
        );
        let db = pool.get().await?;
        db.execute(
            "insert into projects(id,project_type,status) values($1,'customer','active')",
            &[&project],
        )
        .await?;

        for case in ["registered", "releasing", "first_lease", "renewed"] {
            let orphan = matches!(case, "first_lease" | "renewed");
            let id = insert_runtime(
                &db,
                project,
                MACHINE_TEST_PROVIDER,
                "requested",
                600,
                None,
                7200,
            )
            .await?;
            if !orphan {
                attach_lease(&db, project, id, "launching", 7200).await?;
            }
            let selected = db
                .query_one(
                    "select active_lease_id, updated_at from runtimes where id = $1",
                    &[&id],
                )
                .await?;
            let lease_id: Option<Uuid> = selected.get(0);
            let observed = if orphan {
                StopObservation::Orphan {
                    updated_at: selected.get(1),
                }
            } else {
                StopObservation::LaunchTimeout {
                    cleanup: false,
                    updated_at: selected.get(1),
                }
            };
            match case {
                "registered" => {
                    db.execute(
                        "update runtime_leases set status='active' where id=$1",
                        &[&lease_id],
                    )
                    .await?;
                    db.execute(
                        "update runtimes set status='ready', last_seen_at=now() where id=$1",
                        &[&id],
                    )
                    .await?;
                }
                "releasing" => {
                    db.execute(
                        "update runtime_leases set status='cleanup_pending' where id=$1",
                        &[&lease_id],
                    )
                    .await?;
                }
                "first_lease" => attach_lease(&db, project, id, "launching", 0).await?,
                "renewed" => {
                    db.execute("update runtimes set updated_at=now() where id=$1", &[&id])
                        .await?;
                }
                _ => unreachable!(),
            }
            let options = StopOptions {
                source: if orphan {
                    "launch_timeout_orphan"
                } else {
                    "launch_timeout"
                },
                reason: Some("launch_timeout".to_string()),
                skip_if_active_jobs: true,
                require_idle_timeout: false,
                allow_cleanup_pending_release: false,
                expected_identity: Some(RuntimeIdentityExpectation {
                    project_id: Some(project),
                    provider: Some(MACHINE_TEST_PROVIDER.to_string()),
                    display_name: None,
                    lease_id,
                }),
            };
            let stop = super::stop_if_unchanged(&state, &id, options, observed)
                .await
                .map_err(|(status, _)| anyhow::anyhow!("{case}: {status}"))?;
            assert_eq!(
                stop.outcome.skip_reason.as_deref(),
                Some("launch_changed"),
                "{case}"
            );
            assert_ne!(runtime_status(&db, id).await?, "stopped");
        }
        Ok(())
    })
    .await
}

/// A job can move or be cancelled while the sweep is saving the workspace.
/// A row locked by an in-flight cancellation also waits for a new sweep.
#[tokio::test]
async fn stalled_queue_needs_the_same_unclaimed_job_and_heartbeat() -> anyhow::Result<()> {
    use super::{StopObservation, StopOptions};
    let pool = require_origin_test_pool("stalled queue check").await?;
    let project = Uuid::new_v4();
    let fixture = SharedDbFixture {
        projects: vec![project],
        ..Default::default()
    };
    with_shared_db_fixture(fixture, async {
        let state = build_test_state(
            pool.clone(),
            build_app_config(
                test_origin_private_key(),
                test_origin_public_key(),
                "stalled queue check",
            ),
        );
        let mut db = pool.get().await?;
        db.execute(
            "insert into projects(id,project_type,status) values($1,'customer','active')",
            &[&project],
        )
        .await?;
        for case in ["fresh", "cancelled", "moved", "locked", "placed"] {
            let id = insert_runtime(
                &db,
                project,
                HOSTED_TEST_PROVIDER,
                "ready",
                600,
                Some(120),
                3600,
            )
            .await?;
            attach_lease(&db, project, id, "active", 3600).await?;
            let job = insert_job(
                &db,
                project,
                "queued",
                "terminal_command",
                None,
                Some(id),
                json!({}),
                300,
            )
            .await?;
            let row = db
                .query_one(
                    "select active_lease_id, last_seen_at from runtimes where id=$1",
                    &[&id],
                )
                .await?;
            let observed = StopObservation::StalledQueue {
                selected: super::super::stop::StaleHeartbeat {
                    project_id: project,
                    provider: HOSTED_TEST_PROVIDER.to_string(),
                    lease_id: row.get(0),
                    last_seen_at: row.get(1),
                    status: "ready".to_string(),
                    idle_ttl_seconds: 600,
                },
                job_id: job,
            };
            let tx = db.transaction().await?;
            let action = match case {
                "fresh" => "update runtimes set last_seen_at=now() where id=$1",
                "cancelled" => "update agent_jobs set status='canceled' where id=$1",
                "moved" => "update agent_jobs set target_runtime_id=null where id=$1",
                "locked" => "select id from agent_jobs where id=$1 for update",
                "placed" => {
                    "update agent_jobs set payload = jsonb_build_object(
                    'required_runtime_id', target_runtime_id) where id=$1"
                }
                _ => unreachable!(),
            };
            tx.execute(action, &[if case == "fresh" { &id } else { &job }])
                .await?;
            // Scope discovery to this fixture. A locked ordinary job may still
            // be selected, but a placed job cannot recover on another runtime.
            if matches!(case, "locked" | "placed") {
                let query = format!(
                    "with runtimes as (select * from runtimes where id=$4) {}",
                    super::STALLED_QUEUE_QUERY
                );
                let selected = tx
                    .query_opt(
                        &query,
                        &[
                            &super::STUCK_QUEUED_JOB_MAX_AGE_SECONDS,
                            &super::STUCK_REGISTERED_LOOP_WINDOW_SECONDS,
                            &super::STUCK_QUEUED_RECOVERY_BATCH_SIZE,
                            &id,
                        ],
                    )
                    .await?;
                assert_eq!(selected.is_some(), case == "locked", "{case}");
            }
            let lock = if case == "locked" {
                Some(tx)
            } else {
                tx.commit().await?;
                None
            };
            let options = StopOptions {
                source: "queued_stall_recovery",
                reason: Some("queued_stall_recovery".to_string()),
                skip_if_active_jobs: true,
                require_idle_timeout: false,
                allow_cleanup_pending_release: false,
                expected_identity: None,
            };
            let stop = tokio::time::timeout(
                Duration::from_secs(5),
                super::stop_if_unchanged(&state, &id, options, observed),
            )
            .await?
            .map_err(|(status, _)| anyhow::anyhow!("{case}: {status}"))?;
            assert_eq!(
                stop.outcome.skip_reason.as_deref(),
                Some("queue_changed"),
                "{case}"
            );
            drop(lock);
            assert_eq!(runtime_status(&db, id).await?, "ready");
        }
        Ok(())
    })
    .await
}

/// Once a reclaim release is acknowledged, the space only waits for a slot
/// if it still has hosted work. An older prompt was never a failed launch.
#[tokio::test]
async fn a_retried_reclaim_counts_current_work_without_expiring_a_prompt() -> anyhow::Result<()> {
    use crate::runtime::ensure::RUNTIME_LIMIT_RECLAIM_STOP_REASON as RECLAIM;
    use crate::runtime::limit_waits::RUNTIME_LIMIT_REACHED_CODE;

    let pool = require_origin_test_pool("reclaim release retry").await?;
    let app = axum::Router::new().route(
        "/runtime/release",
        axum::routing::post(|| async { StatusCode::NO_CONTENT }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let mut config = build_app_config(
        test_origin_private_key(),
        test_origin_public_key(),
        "reclaim release retry",
    );
    config.runtime_providers = vec![RuntimeProviderConfig {
        id: HOSTED_TEST_PROVIDER.to_string(),
        display_name: "Hosted".into(),
        kind: "test".into(),
        owner_org_id: None,
        allowed_org_ids: vec![],
        endpoint: Some(format!("http://{}", listener.local_addr()?)),
        auth_token: None,
        metadata: None,
    }];
    let _server = spawn_aborting(async move { axum::serve(listener, app).await.unwrap() });
    let state = build_test_state(pool.clone(), config);
    for case in ["empty", "queued", "desktop", "other_stop"] {
        let project = Uuid::new_v4();
        let fixture = SharedDbFixture {
            projects: vec![project],
            ..Default::default()
        };
        with_shared_db_fixture(fixture, async {
            let db = pool.get().await?;
            db.execute(
                "insert into projects(id, project_type, status) values ($1, 'customer', 'active')",
                &[&project],
            )
            .await?;
            let runtime = insert_runtime(
                &db, project, HOSTED_TEST_PROVIDER, "requested", 600, None, 3600,
            )
            .await?;
            let lease = Uuid::new_v4();
            db.execute(
                "insert into runtime_leases
                 (id, runtime_id, project_id, status, requested_at, updated_at)
                 values ($1, $2, $3, 'cleanup_pending', now() - interval '1 hour',
                         now() - interval '5 minutes')",
                &[&lease, &runtime, &project],
            )
            .await?;
            db.execute(
                "update runtimes set active_lease_id = $1 where id = $2",
                &[&lease, &runtime],
            )
            .await?;
            // A user-supplied reason alone cannot establish a capacity handoff.
            let source = if case == "other_stop" { "runtime_stop" } else { RECLAIM };
            let event = PgJson(json!({
                "runtimeLeaseId": lease,
                "reason": RECLAIM,
                "source": source,
                "provider": HOSTED_TEST_PROVIDER,
            }));
            db.execute(
                "insert into runtime_events (runtime_id, project_id, kind, data, created_at)
                 values ($1, $2, 'provider_release_cleanup_pending', $3, now() - interval '5 minutes')",
                &[&runtime, &project, &event],
            )
            .await?;
            let job = if matches!(case, "queued" | "desktop") {
                let target = if case == "desktop" {
                    Some(insert_runtime(&db, project, "self_hosted", "stopped", 600, None, 60).await?)
                } else {
                    None
                };
                Some(insert_job(&db, project, "queued", "feature", None, target, json!({}), 1900).await?)
            } else {
                None
            };
            drop(db);
            let _watch = state.events.watch_project(project);
            let mut events = state.events.subscribe();
            for _ in 0..2 {
                super::auto_stop_stuck_requested_runtimes(
                    &state, &mut super::TickConnection::new(&pool),
                )
                .await?;
            }
            let db = pool.get().await?;
            assert_eq!(runtime_status(&db, runtime).await?, "stopped", "{case}");
            let stopped = crate::runtime::run_interruptions::db_tests::drain(&mut events)
                .into_iter()
                .filter(|e| e.project_id == Some(project) && e.kind == "runtime.stopped")
                .collect::<Vec<_>>();
            assert_eq!(stopped.len(), 1, "{case}");
            if case == "other_stop" {
                assert_ne!(stopped[0].data["reason"], json!(RECLAIM));
            } else {
                assert_eq!(stopped[0].data["reason"], json!(RECLAIM), "{case}");
                assert_eq!(stopped[0].data["queuedJobCount"], json!(i64::from(case == "queued")));
            }
            if let Some(job) = job {
                assert_eq!(job_status(&db, job).await?.0, "queued", "{case}");
            }
            let wait = db
                .query_opt(
                    "select last_error_code, request_source, ensure_request ->> 'runtimeId'
                     from hosted_runtime_limit_waits where project_id = $1",
                    &[&project],
                )
                .await?;
            if case == "queued" {
                let wait = wait.expect("queued work should wait for a hosted slot");
                assert_eq!(wait.get::<_, String>(0), RUNTIME_LIMIT_REACHED_CODE);
                assert_eq!(wait.get::<_, String>(1), "server");
                assert_eq!(wait.get::<_, String>(2), runtime.to_string());
            } else {
                assert!(wait.is_none(), "{case}");
            }
            Ok(())
        })
        .await?;
    }
    Ok(())
}
