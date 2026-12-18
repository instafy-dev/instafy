//! The agent lease route on the migrated database, for a runtime that has
//! nothing to lease: such a poll is answered by one read, without the leasing
//! transaction and its row lock, while every job the lease query can take,
//! every refusal and every `last_seen_at` write stay what they were.

use std::time::Duration;

use axum::body::{to_bytes, Body};
use axum::http::{Request, StatusCode};
use serde_json::{json, Value as JsonValue};
use tokio_postgres::types::Json as PgJson;
use tower::ServiceExt;
use uuid::Uuid;

use crate::config::{AppConfig, PgPool, RuntimeProviderConfig};
use crate::tests::{
    build_app_config, build_test_state, pool_gets, require_origin_test_pool,
    require_origin_test_pool_with_max_size, sql, sql_one, stay_back_for, test_origin_private_key,
    test_origin_public_key, with_shared_db_fixture, SharedDbFixture,
};
use crate::{agent, AppState};

const HOSTED_PROVIDER: &str = "instafy-cloud";

/// Longer than any lease the route answers on its own, far shorter than a
/// stop holding the runtime row.
const LEASE_ANSWER_TIMEOUT: Duration = Duration::from_secs(10);

fn hosted_config(key_id: &str) -> AppConfig {
    let mut config = build_app_config(test_origin_private_key(), test_origin_public_key(), key_id);
    config.strict_mode = false;
    config.runtime_providers = vec![RuntimeProviderConfig {
        id: HOSTED_PROVIDER.to_string(),
        display_name: "Instafy Cloud".to_string(),
        kind: "noop".to_string(),
        owner_org_id: None,
        allowed_org_ids: vec![],
        endpoint: None,
        auth_token: None,
        metadata: None,
    }];
    config
}

async fn seed_project(pool: &PgPool, project_id: &Uuid) -> anyhow::Result<()> {
    pool.get()
        .await?
        .execute(
            "insert into projects (id, project_type, status) values ($1, 'customer', 'active')",
            &[project_id],
        )
        .await?;
    Ok(())
}

/// A ready hosted runtime of `project_id` whose `last_seen_at` is
/// `last_seen_age_seconds` old, or unset.
async fn add_runtime(
    pool: &PgPool,
    project_id: &Uuid,
    last_seen_age_seconds: Option<i64>,
) -> anyhow::Result<Uuid> {
    let runtime_id = Uuid::new_v4();
    pool.get()
        .await?
        .execute(
            "insert into runtimes (
                 id, project_id, provider, status, endpoint_url, task_ref,
                 idle_ttl_seconds, last_seen_at, capabilities
             ) values (
                 $1, $2, $3, 'ready', 'http://runtime.invalid', $4, 600,
                 now() - ($5::bigint * interval '1 second'), '{\"agent\": true}'::jsonb
             )",
            &[
                &runtime_id,
                project_id,
                &HOSTED_PROVIDER,
                &format!("idle-lease-poll-{runtime_id}"),
                &last_seen_age_seconds,
            ],
        )
        .await?;
    Ok(runtime_id)
}

async fn queue_job(
    pool: &PgPool,
    project_id: &Uuid,
    target_runtime_id: Option<&Uuid>,
    payload: JsonValue,
) -> anyhow::Result<Uuid> {
    let job_id = Uuid::new_v4();
    pool.get()
        .await?
        .execute(
            "insert into agent_jobs (id, project_id, status, intent, payload, target_runtime_id)
             values ($1, $2, 'queued', 'terminal_command', $3, $4)",
            &[&job_id, project_id, &PgJson(payload), &target_runtime_id],
        )
        .await?;
    Ok(job_id)
}

async fn finish_job(pool: &PgPool, job_id: &Uuid) -> anyhow::Result<()> {
    pool.get()
        .await?
        .execute(
            "update agent_jobs set status = 'completed' where id = $1",
            &[job_id],
        )
        .await?;
    Ok(())
}

/// A ready computer of `owner`'s own, as its registration leaves its row,
/// last heard from `last_seen_age_seconds` ago.
async fn add_own_computer(
    pool: &PgPool,
    project_id: &Uuid,
    owner: Uuid,
    last_seen_age_seconds: i64,
) -> anyhow::Result<Uuid> {
    let runtime_id = add_runtime(pool, project_id, Some(last_seen_age_seconds)).await?;
    let mut capabilities = json!({
        "agent": true,
        "grantedTurns": true,
        "_instafyRuntimeTokenIds": [Uuid::new_v4()],
    });
    let keys = capabilities.as_object_mut().expect("capabilities");
    crate::runtime::set_self_hosted_access_attestation(keys, owner);
    sql(
        pool,
        "update runtimes set provider = 'self-hosted', capabilities = $2 where id = $1",
        &[&runtime_id, &capabilities],
    )
    .await?;
    Ok(runtime_id)
}

/// Queues a job of `owner`'s, sent `age_seconds` ago.
async fn queue_job_sent_ago(
    pool: &PgPool,
    project_id: &Uuid,
    target_runtime_id: Option<&Uuid>,
    owner: Uuid,
    age_seconds: i64,
) -> anyhow::Result<Uuid> {
    let payload = json!({ "user_id": owner });
    let job_id = queue_job(pool, project_id, target_runtime_id, payload).await?;
    sql(
        pool,
        "update agent_jobs set created_at = now() - $2::bigint * interval '1 second'
          where id = $1",
        &[&job_id, &age_seconds],
    )
    .await?;
    Ok(job_id)
}

/// The runtime row's `last_seen_at` and `updated_at`.
async fn runtime_stamps(
    pool: &PgPool,
    runtime_id: &Uuid,
) -> anyhow::Result<(
    Option<chrono::DateTime<chrono::Utc>>,
    chrono::DateTime<chrono::Utc>,
)> {
    let row = pool
        .get()
        .await?
        .query_one(
            "select last_seen_at, updated_at from runtimes where id = $1",
            &[runtime_id],
        )
        .await?;
    Ok((row.get("last_seen_at"), row.get("updated_at")))
}

/// One lease poll as `runtime_id`, signed for `lease_id`, answered within
/// [`LEASE_ANSWER_TIMEOUT`] or an error naming what it waited on.
async fn lease(
    state: &AppState,
    project_id: &Uuid,
    runtime_id: &Uuid,
    lease_id: Option<&Uuid>,
) -> anyhow::Result<(StatusCode, JsonValue)> {
    lease_with_body(
        state,
        project_id,
        runtime_id,
        lease_id,
        json!({ "max": 1, "lease_seconds": 120 }),
    )
    .await
}

async fn lease_with_body(
    state: &AppState,
    project_id: &Uuid,
    runtime_id: &Uuid,
    lease_id: Option<&Uuid>,
    body: JsonValue,
) -> anyhow::Result<(StatusCode, JsonValue)> {
    let bearer =
        crate::auth::issue_agent_token(&state.config, project_id, runtime_id, lease_id, None)
            .map_err(|(status, error)| {
                anyhow::anyhow!("issue the agent bearer: {status} {}", error.0.message)
            })?
            .token;
    let request = Request::builder()
        .method("POST")
        .uri("/agent/lease")
        .header(axum::http::header::CONTENT_TYPE, "application/json")
        .header(
            axum::http::header::AUTHORIZATION,
            format!("Bearer {bearer}"),
        )
        .body(Body::from(body.to_string()))?;
    let response = tokio::time::timeout(
        LEASE_ANSWER_TIMEOUT,
        agent::router().with_state(state.clone()).oneshot(request),
    )
    .await
    .map_err(|_| anyhow::anyhow!("the lease poll waited on the runtime row lock"))??;
    let status = response.status();
    let body: JsonValue =
        serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await?)?;
    Ok((status, body))
}

fn leased_job_ids(body: &JsonValue) -> Vec<String> {
    body["jobs"]
        .as_array()
        .map(|jobs| {
            jobs.iter()
                .filter_map(|job| job["id"].as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

/// A stop holds the runtime row `for update` while it decides the runtime's
/// jobs. A poll with nothing to lease does not queue behind it on a pooled
/// connection: it answers from one read and takes one checkout, and it writes
/// nothing to the row.
#[tokio::test]
async fn an_idle_lease_poll_answers_without_waiting_on_the_runtime_row() -> anyhow::Result<()> {
    let pool = require_origin_test_pool("an_idle_lease_poll_answers_without_waiting").await?;
    let project_id = Uuid::new_v4();
    let fixture = SharedDbFixture {
        projects: vec![project_id],
        ..SharedDbFixture::default()
    };
    with_shared_db_fixture(fixture, async {
        seed_project(&pool, &project_id).await?;
        let runtime_id = add_runtime(&pool, &project_id, Some(5)).await?;
        // Another runtime's queued job is none of this one's business.
        let other_runtime_id = add_runtime(&pool, &project_id, Some(5)).await?;
        queue_job(&pool, &project_id, Some(&other_runtime_id), json!({})).await?;
        let state = build_test_state(pool.clone(), hosted_config("idle-lease-poll-lock"));
        let stamps_before = runtime_stamps(&pool, &runtime_id).await?;

        let mut stop_connection = pool.get().await?;
        let stop = stop_connection.transaction().await?;
        stop.query_one(
            "select id from runtimes where id = $1 for update",
            &[&runtime_id],
        )
        .await?;

        let gets_before = pool_gets(&pool);
        let (status, body) = lease(&state, &project_id, &runtime_id, None).await?;
        let gets = pool_gets(&pool) - gets_before;
        stop.rollback().await?;
        drop(stop_connection);

        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body, json!({ "jobs": [] }));
        assert_eq!(gets, 1, "an idle poll takes one pool checkout");
        assert_eq!(runtime_stamps(&pool, &runtime_id).await?, stamps_before);
        Ok(())
    })
    .await
}

/// A poll with a due heartbeat runs the leasing transaction even with an
/// empty queue. It and the idle rechecks send their parameters with each
/// query, without a separate prepare round trip.
#[tokio::test]
async fn an_idle_lease_poll_prepares_no_statement_on_its_own() -> anyhow::Result<()> {
    use crate::tests_round_trips::{counting_hop, pool_through, test_database_address, Tally};
    use std::sync::Arc;

    let pool = require_origin_test_pool("idle-lease-round-trips").await?;
    let project_id = Uuid::new_v4();
    let fixture = SharedDbFixture {
        projects: vec![project_id],
        ..SharedDbFixture::default()
    };
    with_shared_db_fixture(fixture, async {
        seed_project(&pool, &project_id).await?;
        let runtime_id = add_runtime(&pool, &project_id, None).await?;
        let tally = Arc::new(Tally::default());
        let hop = counting_hop(test_database_address().await?, tally.clone()).await?;
        let state = build_test_state(pool_through(hop).await?, hosted_config("idle-lease"));

        let (status, body) = lease(&state, &project_id, &runtime_id, None).await?;
        assert_eq!((status, body), (StatusCode::OK, json!({ "jobs": [] })));
        assert!(runtime_stamps(&pool, &runtime_id).await?.0.is_some());
        assert_eq!(tally.named_parses(), 0, "a lease query prepared separately");
        assert_eq!(tally.runtime_checks(), (0, 1), "one locked check when due");
        assert_eq!(
            tally.runtime_updates(),
            1,
            "an unset timestamp needs a touch"
        );

        let job = queue_job(&pool, &project_id, Some(&runtime_id), json!({})).await?;
        tally.reset();
        let (status, body) = lease(&state, &project_id, &runtime_id, None).await?;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(leased_job_ids(&body), vec![job.to_string()]);
        assert_eq!(
            tally.runtime_checks(),
            (1, 0),
            "a fresh lease shares its lock"
        );
        assert_eq!(
            tally.runtime_updates(),
            0,
            "a fresh lease need not touch the runtime"
        );
        finish_job(&pool, &job).await?;

        tally.reset();
        let before = pool_gets(&state.pool);
        let (status, body) = lease_with_body(
            &state,
            &project_id,
            &runtime_id,
            None,
            json!({ "wait_ms": 1_000, "poll_interval_ms": 250 }),
        )
        .await?;
        assert_eq!(
            (status, body),
            (StatusCode::OK, json!({ "jobs": [], "waited": true }))
        );
        assert!(pool_gets(&state.pool) - before > 1, "expected a recheck");
        assert_eq!(tally.named_parses(), 0, "an idle read prepared separately");
        assert_eq!(tally.runtime_checks(), (0, 0), "idle rechecks need no lock");

        // A shorter hold than the recheck interval only needs the initial
        // queue search. The deadline must still check for a deleted space.
        tally.reset();
        let before = pool_gets(&state.pool);
        let answer = lease_with_body(
            &state,
            &project_id,
            &runtime_id,
            None,
            json!({ "wait_ms": 500 }),
        )
        .await?;
        assert_eq!(
            answer,
            (StatusCode::OK, json!({ "jobs": [], "waited": true }))
        );
        assert_eq!(pool_gets(&state.pool) - before, 2);
        assert_eq!(tally.queue_checks(), 1, "deadline searched the queue again");
        assert_eq!(tally.named_parses(), 0);

        // The preflight still sees a fresh timestamp. Commit an overdue
        // one after the shared check starts. The lease must reopen once
        // and validate under the writer lock instead of upgrading in place.
        let next = queue_job(&pool, &project_id, Some(&runtime_id), json!({})).await?;
        let mut holder = pool.get().await?;
        let change = holder.transaction().await?;
        change
            .execute(
                "update runtimes set last_seen_at = null where id = $1",
                &[&runtime_id],
            )
            .await?;
        tally.reset();
        let ((status, body), ()) =
            tokio::try_join!(lease(&state, &project_id, &runtime_id, None), async {
                tokio::time::timeout(LEASE_ANSWER_TIMEOUT, async {
                    while tally.runtime_checks() == (0, 0) {
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }
                })
                .await?;
                change.commit().await?;
                Ok::<_, anyhow::Error>(())
            })?;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(leased_job_ids(&body), vec![next.to_string()]);
        assert_eq!(tally.runtime_checks(), (1, 1));
        assert_eq!(tally.runtime_updates(), 1);
        assert!(runtime_stamps(&pool, &runtime_id).await?.0.is_some());
        finish_job(&pool, &next).await?;
        Ok(())
    })
    .await
}

/// `last_seen_at` is written when it is unset or older than the touch
/// interval, as the leasing transaction always did, and left alone otherwise.
#[tokio::test]
async fn an_idle_lease_poll_writes_last_seen_exactly_when_it_is_due() -> anyhow::Result<()> {
    let pool = require_origin_test_pool("an_idle_lease_poll_writes_last_seen").await?;
    let project_id = Uuid::new_v4();
    let fixture = SharedDbFixture {
        projects: vec![project_id],
        ..SharedDbFixture::default()
    };
    with_shared_db_fixture(fixture, async {
        seed_project(&pool, &project_id).await?;
        let state = build_test_state(pool.clone(), hosted_config("idle-lease-poll-last-seen"));
        let interval = crate::runtime::RUNTIME_LAST_SEEN_TOUCH_INTERVAL_SECONDS;

        let fresh = add_runtime(&pool, &project_id, Some(interval - 10)).await?;
        let fresh_before = runtime_stamps(&pool, &fresh).await?;
        let (status, body) = lease(&state, &project_id, &fresh, None).await?;
        assert_eq!((status, body), (StatusCode::OK, json!({ "jobs": [] })));
        assert_eq!(runtime_stamps(&pool, &fresh).await?, fresh_before);

        for last_seen_age in [Some(interval + 1), None] {
            let due = add_runtime(&pool, &project_id, last_seen_age).await?;
            let (_, updated_before) = runtime_stamps(&pool, &due).await?;
            let (status, body) = lease(&state, &project_id, &due, None).await?;
            assert_eq!((status, body), (StatusCode::OK, json!({ "jobs": [] })));
            let (last_seen, updated) = runtime_stamps(&pool, &due).await?;
            let age = chrono::Utc::now() - last_seen.expect("the poll writes last_seen_at");
            assert!(
                age.num_seconds() < 5,
                "last_seen_at {last_seen_age:?}s old was not touched"
            );
            assert!(updated > updated_before);
        }
        Ok(())
    })
    .await
}

/// Every queued job the lease query may hand this runtime still reaches it:
/// one with no target, one targeting it, and spread jobs that target another
/// runtime, under either spelling of their routing metadata.
#[tokio::test]
async fn an_idle_lease_poll_still_leases_every_job_the_runtime_may_take() -> anyhow::Result<()> {
    let pool = require_origin_test_pool("an_idle_lease_poll_still_leases").await?;
    let project_id = Uuid::new_v4();
    let fixture = SharedDbFixture {
        projects: vec![project_id],
        ..SharedDbFixture::default()
    };
    with_shared_db_fixture(fixture, async {
        seed_project(&pool, &project_id).await?;
        let runtime_id = add_runtime(&pool, &project_id, Some(5)).await?;
        let other_runtime_id = add_runtime(&pool, &project_id, Some(5)).await?;
        let state = build_test_state(pool.clone(), hosted_config("idle-lease-poll-jobs"));

        let cases = [
            ("untargeted", None, json!({})),
            ("targeted at this runtime", Some(&runtime_id), json!({})),
            (
                "spread, targeted elsewhere",
                Some(&other_runtime_id),
                json!({ "metadata": { "runtimeRouting": { "strategy": "spread" } } }),
            ),
            (
                "spread by snake-case flag, targeted elsewhere",
                Some(&other_runtime_id),
                json!({ "metadata": { "runtime_routing": { "allow_runtime_spread": "true" } } }),
            ),
        ];
        for (case, target, payload) in cases {
            let job_id = queue_job(&pool, &project_id, target, payload).await?;
            let (status, body) = lease(&state, &project_id, &runtime_id, None).await?;
            assert_eq!(status, StatusCode::OK, "{case}: {body}");
            assert_eq!(
                leased_job_ids(&body),
                vec![job_id.to_string()],
                "{case} was not leased"
            );
            finish_job(&pool, &job_id).await?;
        }

        // Without routing metadata, a job targeting another runtime is that
        // runtime's alone.
        let elsewhere = queue_job(&pool, &project_id, Some(&other_runtime_id), json!({})).await?;
        let (status, body) = lease(&state, &project_id, &runtime_id, None).await?;
        assert_eq!((status, body), (StatusCode::OK, json!({ "jobs": [] })));
        let (status, body) = lease(&state, &project_id, &other_runtime_id, None).await?;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(leased_job_ids(&body), vec![elsewhere.to_string()]);
        Ok(())
    })
    .await
}

/// Explicitly reusing a different runtime must not make an otherwise
/// idle poll compete for the runtime row or wake just to try a lease.
#[tokio::test]
async fn foreign_routing_only_wakes_a_runtime_that_may_take_the_job() -> anyhow::Result<()> {
    let pool = require_origin_test_pool("foreign_routing_wake").await?;
    let project = Uuid::new_v4();
    let fixture = SharedDbFixture {
        projects: vec![project],
        ..SharedDbFixture::default()
    };
    with_shared_db_fixture(fixture, async {
        seed_project(&pool, &project).await?;
        let here = add_runtime(&pool, &project, Some(1)).await?;
        let other = add_runtime(&pool, &project, Some(1)).await?;
        let state = build_test_state(pool.clone(), hosted_config("foreign-routing-wake"));
        let mut pinned = std::collections::HashSet::new();
        for metadata in [
            json!({"runtimeRouting":{"strategy":"reuse"}}),
            json!({"runtimeRouting":{"strategy":"exact","allowUntargetedAcrossPreferredRuntimes":false}}),
            // The first non-null strategy and flag take precedence.
            json!({"runtimeRouting":{"strategy":"reuse","allowRuntimeSpread":false},
                   "runtime_routing":{"strategy":"spread","allow_runtime_spread":"true"}}),
            json!({"runtime_routing": null}),
        ] {
            pinned.insert(queue_job(&pool, &project, Some(&other), json!({"metadata":metadata})).await?);
        }

        // A stop holding this runtime row would block the lease transaction.
        let mut connection = pool.get().await?;
        let stop = connection.transaction().await?;
        stop.query_one("select id from runtimes where id=$1 for update", &[&here]).await?;
        let result = tokio::time::timeout(
            Duration::from_secs(2), lease(&state, &project, &here, None),
        ).await;
        stop.rollback().await?;
        drop(connection);
        assert_eq!(result??, (StatusCode::OK, json!({"jobs":[]})));

        // Keep legacy mode aliases, both flag spellings and a positive
        // spread flag alongside an independently non-spread strategy.
        for metadata in [
            json!({"runtime_routing":{"mode":"Scale-Out"}}),
            json!({"runtimeRouting":{"mode":"parallel"}}),
            json!({"runtimeRouting":{"strategy":"reuse","allowRuntimeSpread":"YES"}}),
            json!({"runtimeRouting":{"allowUntargetedAcrossPreferredRuntimes":true}}),
            json!({"runtime_routing":{"allow_runtime_spread":1}}),
        ] {
            let job = queue_job(&pool, &project, Some(&other), json!({"metadata":metadata})).await?;
            let (code, body) = lease(&state, &project, &here, None).await?;
            assert_eq!(code, StatusCode::OK);
            assert_eq!(leased_job_ids(&body), vec![job.to_string()]);
            finish_job(&pool, &job).await?;
        }
        while !pinned.is_empty() {
            let (code, body) = lease(&state, &project, &other, None).await?;
            assert_eq!(code, StatusCode::OK);
            let jobs = leased_job_ids(&body);
            assert_eq!(jobs.len(), 1);
            let id = Uuid::parse_str(&jobs[0])?;
            assert!(pinned.remove(&id));
            finish_job(&pool, &id).await?;
        }
        Ok(())
    })
    .await
}

/// A provider retry cannot run yet. A matching job arriving behind it
/// still needs the full lease check, even when both jobs target us.
#[tokio::test]
async fn a_provider_hold_does_not_make_an_idle_poll_take_the_runtime_lock() -> anyhow::Result<()> {
    let pool = require_origin_test_pool("provider_hold_idle_poll").await?;
    let project = Uuid::new_v4();
    let fixture = SharedDbFixture {
        projects: vec![project],
        ..SharedDbFixture::default()
    };
    with_shared_db_fixture(fixture, async {
        seed_project(&pool, &project).await?;
        let here = add_runtime(&pool, &project, Some(1)).await?;
        let state = build_test_state(pool.clone(), hosted_config("provider-hold"));
        let turn = queue_job(&pool, &project, Some(&here), json!({})).await?;
        let worker = queue_job(&pool, &project, Some(&here), json!({})).await?;
        sql(
            &pool,
            "update agent_jobs set intent='feature', lease_attempts=1,
                    payload=jsonb_build_object('rateLimitRetry', jsonb_build_object(
                        'heldUntilMs', extract(epoch from now())*1000 + 30000))
             where id=$1",
            &[&turn],
        )
        .await?;
        sql(
            &pool,
            "update agent_jobs set intent='feature', agent_role='worker',
                    payload='{\"metadata\":{\"multiAgentPlan\":{\"role\":\"worker\",\"rateLimitRetry\":{\"holdMs\":30000}}}}'
             where id=$1",
            &[&worker],
        )
        .await?;

        let mut connection = pool.get().await?;
        let stop = connection.transaction().await?;
        stop.query_one("select id from runtimes where id=$1 for update", &[&here]).await?;
        let result = tokio::time::timeout(
            Duration::from_secs(2), lease(&state, &project, &here, None),
        ).await;
        stop.rollback().await?;
        drop(connection);
        assert_eq!(result??, (StatusCode::OK, json!({"jobs":[]})));

        let ready = queue_job(&pool, &project, Some(&here), json!({})).await?;
        for id in [ready, worker, turn] {
            if id == worker {
                sql(&pool, "update agent_jobs set created_at=now()-interval '1 minute' where id=$1", &[&id]).await?;
            } else if id == turn {
                sql(&pool, "update agent_jobs set payload='{\"rateLimitRetry\":{\"heldUntilMs\":1}}' where id=$1", &[&id]).await?;
            }
            let (status, body) = lease(&state, &project, &here, None).await?;
            assert_eq!(status, StatusCode::OK, "{body}");
            assert_eq!(leased_job_ids(&body), vec![id.to_string()]);
            finish_job(&pool, &id).await?;
        }
        Ok(())
    })
    .await
}

/// An event for another job just before a retry is due cannot make
/// the runtime repoll twice in quick succession and sleep through it.
#[tokio::test]
async fn a_held_retry_waits_through_unrelated_progress_and_only_a_fresh_poll_leases(
) -> anyhow::Result<()> {
    let pool = require_origin_test_pool("provider_hold_progress").await?;
    let project = Uuid::new_v4();
    let fixture = SharedDbFixture {
        projects: vec![project],
        ..SharedDbFixture::default()
    };
    with_shared_db_fixture(fixture, async {
        seed_project(&pool, &project).await?;
        let here = add_runtime(&pool, &project, Some(1)).await?;
        let state = build_test_state(pool.clone(), hosted_config("provider-hold-progress"));
        let id = queue_job(&pool, &project, Some(&here), json!({})).await?;
        sql(
            &pool,
            "update agent_jobs set intent='feature', lease_attempts=1,
                    payload=jsonb_build_object('rateLimitRetry', jsonb_build_object(
                        'heldUntilMs', extract(epoch from now())*1000 + 500))
             where id=$1",
            &[&id],
        )
        .await?;
        let poll = spawn_waiting_lease(&state, project, here, 8000);
        tokio::time::sleep(Duration::from_millis(150)).await;
        crate::publish_controller_event(
            &state.events,
            "run.progress",
            Some(project),
            None,
            None,
            Some(Uuid::new_v4()),
            json!({}),
        );
        let (status, body, elapsed) = poll.await??;
        assert_eq!(
            (status, body),
            (StatusCode::OK, json!({"jobs":[], "waited":true}))
        );
        assert!(
            elapsed >= Duration::from_secs(2),
            "second early repoll after {elapsed:?}"
        );
        assert!(
            elapsed < Duration::from_secs(6),
            "missed retry, {elapsed:?}"
        );
        let (status, body) = lease(&state, &project, &here, None).await?;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(leased_job_ids(&body), vec![id.to_string()]);
        Ok(())
    })
    .await
}

/// A queued job that can no longer start is no work: one holding device grants
/// a lease of which ended, one past its minute to start, and one whose
/// person's own AI connection is gone. The poll still answers from one read,
/// without waiting on the runtime row, and leases nothing.
#[tokio::test]
async fn an_idle_lease_poll_counts_no_job_that_can_no_longer_start() -> anyhow::Result<()> {
    let pool = require_origin_test_pool("an_idle_lease_poll_counts_no_undeliverable_job").await?;
    let project_id = Uuid::new_v4();
    let fixture = SharedDbFixture {
        projects: vec![project_id],
        ..SharedDbFixture::default()
    };
    with_shared_db_fixture(fixture, async {
        seed_project(&pool, &project_id).await?;
        let runtime_id = add_runtime(&pool, &project_id, Some(5)).await?;
        let state = build_test_state(pool.clone(), hosted_config("idle-lease-poll-delivery"));

        for (lease_attempts, waited_s) in [(1, 0), (0, 61)] {
            let job = queue_job(&pool, &project_id, None, json!({})).await?;
            pool.get()
                .await?
                .execute(
                    "update agent_jobs
                        set grant_ids = array[gen_random_uuid()], lease_attempts = $2,
                            trigger_received_at = now() - $3::int * interval '1 second'
                      where id = $1",
                    &[&job, &lease_attempts, &waited_s],
                )
                .await?;
        }
        let names_a_connection =
            json!({ "metadata": { "aiSignIn": { "credentialId": Uuid::new_v4() } } });
        queue_job(&pool, &project_id, None, names_a_connection).await?;

        let mut stop_connection = pool.get().await?;
        let stop = stop_connection.transaction().await?;
        stop.query_one(
            "select id from runtimes where id = $1 for update",
            &[&runtime_id],
        )
        .await?;
        let (status, body) = lease(&state, &project_id, &runtime_id, None).await?;
        stop.rollback().await?;
        drop(stop_connection);
        assert_eq!((status, body), (StatusCode::OK, json!({ "jobs": [] })));
        Ok(())
    })
    .await
}

/// Work that waited while a person's own computer was away starts once that
/// has been back for four minutes, and work sent since its return at once. The
/// poll that notices the return writes when it was, and one after another
/// short sleep keeps it. Until the four minutes are over the poll is idle, as
/// without the work that waits: it answers from one read, without waiting on
/// the runtime row.
#[tokio::test]
async fn work_that_waited_for_a_persons_computer_starts_four_minutes_after_its_return(
) -> anyhow::Result<()> {
    let pool = require_origin_test_pool("work_that_waited_for_a_persons_computer").await?;
    let project_id = Uuid::new_v4();
    let fixture = SharedDbFixture {
        projects: vec![project_id],
        ..SharedDbFixture::default()
    };
    with_shared_db_fixture(fixture, async {
        seed_project(&pool, &project_id).await?;
        let owner = Uuid::new_v4();
        // It slept for ten minutes and was sent two jobs meanwhile, one for it
        // alone and one for whichever machine comes.
        let computer = add_own_computer(&pool, &project_id, owner, 600).await?;
        let state = build_test_state(pool.clone(), hosted_config("idle-lease-poll-return"));
        let mut waited = Vec::new();
        for target in [Some(&computer), None] {
            let job = queue_job_sent_ago(&pool, &project_id, target, owner, 300).await?;
            waited.push(job.to_string());
        }
        let poll = || async {
            let (status, body) = lease(&state, &project_id, &computer, None).await?;
            anyhow::ensure!(status == StatusCode::OK, "{status}: {body}");
            anyhow::Ok(leased_job_ids(&body))
        };
        let nothing = Vec::<String>::new();

        assert_eq!(poll().await?, nothing, "the poll that notices the return");
        let back_for_ms: i64 = sql_one(
            &pool,
            "select floor(extract(epoch from now()) * 1000)::bigint
                    - (capabilities ->> '_instafyBackSinceMs')::bigint
               from runtimes where id = $1",
            &[&computer],
        )
        .await?;
        assert!((0..30_000).contains(&back_for_ms), "{back_for_ms}");

        let mut stop_connection = pool.get().await?;
        let stop = stop_connection.transaction().await?;
        stop.query_one(
            "select id from runtimes where id = $1 for update",
            &[&computer],
        )
        .await?;
        let idle = poll().await;
        stop.rollback().await?;
        drop(stop_connection);
        assert_eq!(idle?, nothing, "an idle poll");

        // The send queue hands on only now what its person sent before the
        // computer went away, behind a turn that has ended since.
        let queued = queue_job_sent_ago(&pool, &project_id, Some(&computer), owner, 0).await?;
        sql(
            &pool,
            "update agent_jobs set trigger_received_at = now() - interval '5 minutes'
              where id = $1",
            &[&queued],
        )
        .await?;
        waited.push(queued.to_string());
        let since = queue_job_sent_ago(&pool, &project_id, Some(&computer), owner, 0).await?;
        assert_eq!(poll().await?, vec![since.to_string()], "sent since");

        // Later it wakes from a minute's sleep: still the same return.
        stay_back_for(&pool, &computer, 200).await?;
        sql(
            &pool,
            "update runtimes set last_seen_at = now() - interval '60 seconds' where id = $1",
            &[&computer],
        )
        .await?;
        assert_eq!(poll().await?, nothing, "back for over three minutes");
        stay_back_for(&pool, &computer, 41).await?;
        let mut started = [poll().await?, poll().await?, poll().await?].concat();
        started.sort();
        waited.sort();
        assert_eq!(started, waited, "back for four minutes");
        Ok(())
    })
    .await
}

/// Nothing else is held back by that: the work of a machine that is nobody's
/// own computer or was not away, what its person sent in the half minute
/// before the controller heard from the computer, which may have had its lid
/// open by then, a job that holds device grants, which has a minute to start,
/// and any job by a time that is wrong or still to come.
#[tokio::test]
async fn work_starts_at_once_unless_it_waited_for_a_persons_computer() -> anyhow::Result<()> {
    let pool = require_origin_test_pool("work_starts_at_once_unless_it_waited").await?;
    let project_id = Uuid::new_v4();
    let fixture = SharedDbFixture {
        projects: vec![project_id],
        ..SharedDbFixture::default()
    };
    with_shared_db_fixture(fixture, async {
        seed_project(&pool, &project_id).await?;
        let owner = Uuid::new_v4();
        let state = build_test_state(pool.clone(), hosted_config("idle-lease-poll-at-once"));
        let hosted = add_runtime(&pool, &project_id, Some(600)).await?;
        let awake = add_own_computer(&pool, &project_id, owner, 70).await?;
        let leased = add_own_computer(&pool, &project_id, owner, 600).await?;
        let lease_id = Uuid::new_v4();
        sql(
            &pool,
            "insert into runtime_leases (id, project_id, runtime_id, status)
             values ($1, $2, $3, 'active')",
            &[&lease_id, &project_id, &leased],
        )
        .await?;
        sql(
            &pool,
            "update runtimes set active_lease_id = $2 where id = $1",
            &[&leased, &lease_id],
        )
        .await?;
        let opened = add_own_computer(&pool, &project_id, owner, 100).await?;
        let granted = add_own_computer(&pool, &project_id, owner, 600).await?;
        let mut cases = vec![
            ("a hosted machine that was silent", hosted, 300),
            ("a computer that was awake", awake, 300),
            ("a leased machine that was silent", leased, 300),
            ("sent as the lid opened", opened, 35),
            ("holds device grants", granted, 50),
        ];
        let an_hour_on = chrono::Utc::now().timestamp_millis() + 3_600_000;
        for wrong in [
            json!(an_hour_on),
            json!(1e300),
            json!(an_hour_on.to_string()),
            json!([0]),
            json!(null),
        ] {
            let computer = add_own_computer(&pool, &project_id, owner, 5).await?;
            sql(
                &pool,
                "update runtimes
                    set capabilities = jsonb_set(capabilities, '{_instafyBackSinceMs}', $2)
                  where id = $1",
                &[&computer, &wrong],
            )
            .await?;
            cases.push(("a wrong time", computer, 300));
        }

        for (case, runtime, sent_seconds_ago) in cases {
            let job =
                queue_job_sent_ago(&pool, &project_id, Some(&runtime), owner, sent_seconds_ago)
                    .await?;
            if runtime == granted {
                sql(
                    &pool,
                    "update agent_jobs
                        set grant_ids = array[gen_random_uuid()], trigger_received_at = created_at
                      where id = $1",
                    &[&job],
                )
                .await?;
            }
            let token_lease_id = (runtime == leased).then_some(&lease_id);
            let (status, body) = lease(&state, &project_id, &runtime, token_lease_id).await?;
            assert_eq!(status, StatusCode::OK, "{case}: {body}");
            assert_eq!(leased_job_ids(&body), vec![job.to_string()], "{case}");
        }
        let came_back: Vec<Uuid> = sql_one(
            &pool,
            "select array_agg(id) from runtimes
              where id = any($1) and capabilities ? '_instafyBackSinceMs'",
            &[&vec![hosted, awake, leased, opened]],
        )
        .await?;
        assert_eq!(came_back, vec![opened]);
        Ok(())
    })
    .await
}

/// Stops `runtime_id` for `reason` as the heartbeat sweep does: once its idle
/// time is over, and never while it is at work.
async fn stop_after_its_silence(
    pool: &PgPool,
    runtime_id: &Uuid,
    reason: &str,
) -> anyhow::Result<()> {
    let mut connection = pool.get().await?;
    let transaction = connection.transaction().await?;
    let runtime = crate::runtime::fetch_runtime_for_update(&transaction, runtime_id)
        .await
        .map_err(|(status, error)| anyhow::anyhow!("runtime: {status} {}", error.message))?;
    let outcome = crate::runtime::perform_runtime_stop(
        &transaction,
        &runtime,
        crate::runtime::StopOptions {
            source: "heartbeat_timeout",
            reason: Some(reason.to_string()),
            skip_if_active_jobs: true,
            require_idle_timeout: true,
            allow_cleanup_pending_release: false,
            expected_identity: None,
        },
    )
    .await
    .map_err(|(status, error)| anyhow::anyhow!("stop: {status} {}", error.message))?;
    anyhow::ensure!(outcome.skip_reason.is_none(), "{:?}", outcome.skip_reason);
    transaction.commit().await?;
    Ok(())
}

/// A person's own computer that fell asleep a minute after a message was sent
/// to it is stopped for its silence. That message never started, so it waits
/// for the computer however long it sleeps, with nothing that would fail it 15
/// minutes later, and starts four minutes after the computer is back. Work the
/// computer had started, a hosted machine's work and what another stop finds
/// are put back to resume as before.
#[tokio::test]
async fn a_message_to_a_sleeping_computer_waits_for_it() -> anyhow::Result<()> {
    let pool = require_origin_test_pool("a_message_to_a_sleeping_computer_waits").await?;
    let project_id = Uuid::new_v4();
    let fixture = SharedDbFixture {
        projects: vec![project_id],
        ..SharedDbFixture::default()
    };
    with_shared_db_fixture(fixture, async {
        seed_project(&pool, &project_id).await?;
        let owner = Uuid::new_v4();
        let state = build_test_state(pool.clone(), hosted_config("idle-lease-poll-asleep"));
        // Each was last heard from just over its idle time ago.
        let computer = add_own_computer(&pool, &project_id, owner, 601).await?;
        let other_computer = add_own_computer(&pool, &project_id, owner, 601).await?;
        let hosted = add_runtime(&pool, &project_id, Some(601)).await?;
        let sent = queue_job_sent_ago(&pool, &project_id, Some(&computer), owner, 660).await?;
        let started = queue_job_sent_ago(&pool, &project_id, Some(&computer), owner, 700).await?;
        sql(
            &pool,
            "update agent_jobs
                set status = 'leased', leased_by_runtime_id = $2, lease_attempts = 1,
                    lease_expires_at = now() - interval '9 minutes'
              where id = $1",
            &[&started, &computer],
        )
        .await?;
        let on_hosted = queue_job_sent_ago(&pool, &project_id, Some(&hosted), owner, 660).await?;
        let other_stop =
            queue_job_sent_ago(&pool, &project_id, Some(&other_computer), owner, 660).await?;
        stop_after_its_silence(&pool, &computer, "heartbeat_timeout").await?;
        stop_after_its_silence(&pool, &hosted, "heartbeat_timeout").await?;
        stop_after_its_silence(&pool, &other_computer, "queued_stall_recovery").await?;

        let state_of = |job: Uuid| {
            let pool = pool.clone();
            async move {
                let row = pool
                    .get()
                    .await?
                    .query_one(
                        "select status, target_runtime_id, payload ->> 'requeuedReason' as reason
                           from agent_jobs where id = $1",
                        &[&job],
                    )
                    .await?;
                let target: Option<Uuid> = row.get("target_runtime_id");
                let reason: Option<String> = row.get("reason");
                anyhow::Ok((row.get::<_, String>("status"), target, reason))
            }
        };
        let queued = |reason: Option<&str>| -> (String, Option<Uuid>, Option<String>) {
            ("queued".to_string(), None, reason.map(str::to_string))
        };
        assert_eq!(state_of(sent).await?, queued(None), "never started");
        for (case, job, reason) in [
            ("started", started, "heartbeat_timeout"),
            ("on a hosted machine", on_hosted, "heartbeat_timeout"),
            ("another stop", other_stop, "queued_stall_recovery"),
        ] {
            assert_eq!(state_of(job).await?, queued(Some(reason)), "{case}");
        }

        // Sixteen minutes on, nothing has come up.
        sql(
            &pool,
            "update agent_jobs
                set payload = payload || jsonb_build_object(
                      'requeuedAt', (now() - interval '16 minutes')::text)
              where project_id = $1 and payload ? 'requeuedAt'",
            &[&project_id],
        )
        .await?;
        crate::runtime::expire_stale_requeued_jobs(
            &state,
            &mut crate::background_loops::TickConnection::new(&state.pool),
        )
        .await?;
        assert_eq!(state_of(sent).await?, queued(None), "it still waits");
        for job in [started, on_hosted, other_stop] {
            assert_eq!(state_of(job).await?.0, "failed");
        }

        // The computer comes back, as its registration records it.
        sql(
            &pool,
            "update runtimes
                set status = 'ready', last_seen_at = now(),
                    capabilities = jsonb_set(capabilities, '{_instafyBackSinceMs}',
                        to_jsonb(floor(extract(epoch from now()) * 1000)::bigint))
              where id = $1",
            &[&computer],
        )
        .await?;
        let poll = || async {
            let (status, body) = lease(&state, &project_id, &computer, None).await?;
            anyhow::ensure!(status == StatusCode::OK, "{status}: {body}");
            anyhow::Ok(leased_job_ids(&body))
        };
        assert_eq!(poll().await?, Vec::<String>::new(), "just back");
        stay_back_for(&pool, &computer, 241).await?;
        assert_eq!(
            poll().await?,
            vec![sent.to_string()],
            "back for four minutes"
        );
        Ok(())
    })
    .await
}

/// A runtime that may not lease is refused with the leasing transaction's own
/// answer, idle or not.
#[tokio::test]
async fn an_idle_lease_poll_keeps_every_refusal() -> anyhow::Result<()> {
    let pool = require_origin_test_pool("an_idle_lease_poll_keeps_every_refusal").await?;
    let project_id = Uuid::new_v4();
    let fixture = SharedDbFixture {
        projects: vec![project_id],
        ..SharedDbFixture::default()
    };
    with_shared_db_fixture(fixture, async {
        seed_project(&pool, &project_id).await?;
        let state = build_test_state(pool.clone(), hosted_config("idle-lease-poll-refusals"));

        let unregistered = Uuid::new_v4();
        let (status, body) = lease(&state, &project_id, &unregistered, None).await?;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
        assert_eq!(
            body["message"],
            "agent token runtime is not registered for project"
        );

        let draining = add_runtime(&pool, &project_id, Some(5)).await?;
        pool.get()
            .await?
            .execute(
                "update runtimes set status = 'draining' where id = $1",
                &[&draining],
            )
            .await?;
        let (status, body) = lease(&state, &project_id, &draining, None).await?;
        assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
        assert_eq!(body["message"], "runtime is not eligible to lease jobs");

        // A previous lease must not overwrite the limits the idle runtime
        // just reported, even though its token names the same runtime.
        let rotated = add_runtime(&pool, &project_id, Some(5)).await?;
        let report = |cores: u32| json!({"resources": {"cpuLimitCores": cores}});
        let (status, body) =
            lease_with_body(&state, &project_id, &rotated, None, report(2)).await?;
        assert_eq!((status, body), (StatusCode::OK, json!({"jobs": []})));
        let stale_lease_id = Uuid::new_v4();
        let (status, body) = lease_with_body(
            &state,
            &project_id,
            &rotated,
            Some(&stale_lease_id),
            report(64),
        )
        .await?;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
        assert_eq!(
            body["message"],
            "agent token runtime lease scope is no longer active"
        );
        let current = state.runtime_resource_usage.get(&rotated).await.unwrap();
        assert_eq!(current.payload.cpu_limit_cores, Some(2.0));

        // A valid poll taking the transactional path can still update it.
        let job = queue_job(&pool, &project_id, Some(&rotated), json!({})).await?;
        let (status, body) =
            lease_with_body(&state, &project_id, &rotated, None, report(4)).await?;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(leased_job_ids(&body), vec![job.to_string()]);
        let current = state.runtime_resource_usage.get(&rotated).await.unwrap();
        assert_eq!(current.payload.cpu_limit_cores, Some(4.0));
        Ok(())
    })
    .await
}

/// A project with a pinned runtime checks the pin on the poll's own
/// connection: an idle poll from another runtime still takes one checkout,
/// and that runtime's leases stay restricted to jobs that target it.
#[tokio::test]
async fn a_pinned_runtime_preference_is_checked_on_the_poll_connection() -> anyhow::Result<()> {
    let pool = require_origin_test_pool("a_pinned_runtime_preference_is_checked").await?;
    let project_id = Uuid::new_v4();
    let fixture = SharedDbFixture {
        projects: vec![project_id],
        ..SharedDbFixture::default()
    };
    with_shared_db_fixture(fixture, async {
        seed_project(&pool, &project_id).await?;
        let preferred = add_runtime(&pool, &project_id, Some(5)).await?;
        let other = add_runtime(&pool, &project_id, Some(5)).await?;
        let state = build_test_state(pool.clone(), hosted_config("idle-lease-poll-preference"));
        state
            .runtime_preferences
            .set(project_id, Some(preferred), Some("test".to_string()), None)
            .await;

        let gets_before = pool_gets(&pool);
        let (status, body) = lease(&state, &project_id, &other, None).await?;
        assert_eq!((status, body), (StatusCode::OK, json!({ "jobs": [] })));
        assert_eq!(pool_gets(&pool) - gets_before, 1);

        let job_id = queue_job(&pool, &project_id, None, json!({})).await?;
        let (status, body) = lease(&state, &project_id, &other, None).await?;
        assert_eq!((status, body), (StatusCode::OK, json!({ "jobs": [] })));
        let (status, body) = lease(&state, &project_id, &preferred, None).await?;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(leased_job_ids(&body), vec![job_id.to_string()]);
        Ok(())
    })
    .await
}

/// A poll that may wait for `wait_ms`, spawned, answering with how long it took.
fn spawn_waiting_lease(
    state: &AppState,
    project_id: Uuid,
    runtime_id: Uuid,
    wait_ms: u64,
) -> tokio::task::JoinHandle<anyhow::Result<(StatusCode, JsonValue, Duration)>> {
    spawn_lease_with_body(
        state,
        project_id,
        runtime_id,
        json!({ "max": 1, "lease_seconds": 120, "wait_ms": wait_ms }),
    )
}

fn spawn_lease_with_body(
    state: &AppState,
    project_id: Uuid,
    runtime_id: Uuid,
    body: JsonValue,
) -> tokio::task::JoinHandle<anyhow::Result<(StatusCode, JsonValue, Duration)>> {
    let state = state.clone();
    tokio::spawn(async move {
        let started = std::time::Instant::now();
        let (status, body) = lease_with_body(&state, &project_id, &runtime_id, None, body).await?;
        Ok((status, body, started.elapsed()))
    })
}

/// A held poll answers as soon as a run event shows there may be work, and
/// leaves the job queued: the runtime leases it in the next, fresh poll, so a
/// runtime that gave up on a long request can never be leased a job.
#[tokio::test]
async fn a_held_lease_poll_answers_at_once_when_work_is_queued() -> anyhow::Result<()> {
    let pool = require_origin_test_pool("a_held_lease_poll_answers_at_once").await?;
    let project_id = Uuid::new_v4();
    let fixture = SharedDbFixture {
        projects: vec![project_id],
        ..SharedDbFixture::default()
    };
    with_shared_db_fixture(fixture, async {
        seed_project(&pool, &project_id).await?;
        let runtime_id = add_runtime(&pool, &project_id, Some(5)).await?;
        let state = build_test_state(pool.clone(), hosted_config("lease-wait-wake"));

        let poll = spawn_waiting_lease(&state, project_id, runtime_id, 8_000);
        tokio::time::sleep(Duration::from_millis(300)).await;
        let job_id = queue_job(&pool, &project_id, Some(&runtime_id), json!({})).await?;
        crate::publish_controller_event(
            &state.events,
            "run.queued",
            Some(project_id),
            None,
            None,
            Some(job_id),
            json!({ "status": "queued" }),
        );

        let (status, body, elapsed) = poll.await??;
        assert_eq!(
            (status, body),
            (StatusCode::OK, json!({ "jobs": [], "waited": true }))
        );
        // Woken by the event, well before the two-second re-check.
        assert!(elapsed < Duration::from_millis(1_500), "took {elapsed:?}");
        let job_status: String = pool
            .get()
            .await?
            .query_one("select status from agent_jobs where id = $1", &[&job_id])
            .await?
            .get(0);
        assert_eq!(job_status, "queued", "a held poll never leases");

        let (status, body, _) =
            spawn_waiting_lease(&state, project_id, runtime_id, 8_000).await??;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(leased_job_ids(&body), vec![job_id.to_string()]);
        Ok(())
    })
    .await
}

/// Dispatch can clear an unavailable target after publishing run.queued.
/// A peer that already checked the pinned job must recheck the change.
#[tokio::test]
async fn a_held_lease_poll_rechecks_a_job_unpinned_after_queueing() -> anyhow::Result<()> {
    let pool = require_origin_test_pool_with_max_size("lease-unpin", 1).await?;
    let project = Uuid::new_v4();
    let fixture = SharedDbFixture {
        projects: vec![project],
        ..SharedDbFixture::default()
    };
    with_shared_db_fixture(fixture, async {
        seed_project(&pool, &project).await?;
        let here = add_runtime(&pool, &project, Some(1)).await?;
        let other = add_runtime(&pool, &project, Some(1)).await?;
        let state = build_test_state(pool.clone(), hosted_config("lease-unpin"));
        let job = queue_job(
            &pool,
            &project,
            Some(&other),
            json!({"metadata":{"runtimeRouting":{"strategy":"reuse"}}}),
        )
        .await?;

        // Take the only connection after the held poll's initial read.
        let before = pool_gets(&pool);
        let poll = spawn_waiting_lease(&state, project, here, 8_000);
        let db = tokio::time::timeout(Duration::from_secs(2), async {
            while pool_gets(&pool) == before {
                tokio::task::yield_now().await;
            }
            pool.get().await
        })
        .await??;
        assert!(!poll.is_finished());
        let changed = db
            .execute(
                "update agent_jobs set target_runtime_id = null, updated_at = now()
                 where id = $1 and status = 'queued' and target_runtime_id = $2",
                &[&job, &other],
            )
            .await?;
        assert_eq!(changed, 1);
        drop(db);
        crate::publish_controller_event(
            &state.events,
            "runtime.unavailable",
            Some(project),
            None,
            None,
            Some(job),
            json!({"retargetedJobIds":[job]}),
        );
        let (status, body, elapsed) = poll.await??;
        assert_eq!(
            (status, body),
            (StatusCode::OK, json!({"jobs": [], "waited": true}))
        );
        assert!(elapsed < Duration::from_millis(1_500), "took {elapsed:?}");
        let (status, body) = lease(&state, &project, &here, None).await?;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(leased_job_ids(&body), vec![job.to_string()]);
        Ok(())
    })
    .await
}

/// While it waits a poll holds no pool connection, other projects' runs do
/// not end its wait, and it then answers empty and says it waited.
#[tokio::test]
async fn a_waiting_lease_poll_frees_its_connection_and_answers_empty_after_its_wait(
) -> anyhow::Result<()> {
    let pool =
        require_origin_test_pool_with_max_size("a_waiting_lease_poll_frees_its_connection", 1)
            .await?;
    let project_id = Uuid::new_v4();
    let fixture = SharedDbFixture {
        projects: vec![project_id],
        ..SharedDbFixture::default()
    };
    with_shared_db_fixture(fixture, async {
        seed_project(&pool, &project_id).await?;
        let runtime_id = add_runtime(&pool, &project_id, Some(5)).await?;
        let state = build_test_state(pool.clone(), hosted_config("lease-wait-empty"));

        let poll = spawn_waiting_lease(&state, project_id, runtime_id, 700);
        tokio::time::sleep(Duration::from_millis(250)).await;
        let connection = tokio::time::timeout(Duration::from_millis(300), pool.get())
            .await
            .map_err(|_| anyhow::anyhow!("the waiting poll held the only pool connection"))??;
        drop(connection);
        crate::publish_controller_event(
            &state.events,
            "run.queued",
            Some(Uuid::new_v4()),
            None,
            None,
            None,
            json!({ "status": "queued" }),
        );

        let (status, body, elapsed) = poll.await??;
        assert_eq!(
            (status, body),
            (StatusCode::OK, json!({ "jobs": [], "waited": true }))
        );
        assert!(elapsed >= Duration::from_millis(700), "took {elapsed:?}");
        Ok(())
    })
    .await
}

/// Queued work this runtime may not take yet still holds a poll that asked to
/// wait, instead of sending the runtime back to polling blind. Here another
/// runtime is pinned, so the untargeted job is counted but not leased; a run
/// event of the project ends the hold early.
#[tokio::test]
async fn a_poll_that_leases_nothing_is_still_held() -> anyhow::Result<()> {
    let pool = require_origin_test_pool("a_poll_that_leases_nothing_is_still_held").await?;
    let project_id = Uuid::new_v4();
    let fixture = SharedDbFixture {
        projects: vec![project_id],
        ..SharedDbFixture::default()
    };
    with_shared_db_fixture(fixture, async {
        seed_project(&pool, &project_id).await?;
        let preferred = add_runtime(&pool, &project_id, Some(5)).await?;
        let other = add_runtime(&pool, &project_id, Some(5)).await?;
        let state = build_test_state(pool.clone(), hosted_config("lease-wait-unleasable"));
        state
            .runtime_preferences
            .set(project_id, Some(preferred), Some("test".to_string()), None)
            .await;
        queue_job(&pool, &project_id, None, json!({})).await?;

        let poll = spawn_waiting_lease(&state, project_id, other, 8_000);
        tokio::time::sleep(Duration::from_millis(400)).await;
        crate::publish_controller_event(
            &state.events,
            "run.completed",
            Some(project_id),
            None,
            None,
            None,
            json!({}),
        );

        let (status, body, elapsed) = poll.await??;
        assert_eq!(
            (status, body),
            (StatusCode::OK, json!({ "jobs": [], "waited": true }))
        );
        assert!(
            elapsed >= Duration::from_millis(350) && elapsed < Duration::from_millis(1_500),
            "held until the run event, took {elapsed:?}"
        );
        Ok(())
    })
    .await
}

/// A runtime that polls faster than the default re-check has its held poll
/// re-checked at its own interval, so work queued without a run event is
/// still found no later than its own polling would have found it.
#[tokio::test]
async fn a_held_poll_rechecks_at_the_runtimes_own_poll_interval() -> anyhow::Result<()> {
    let pool = require_origin_test_pool("a_held_poll_rechecks_at_the_runtimes_own").await?;
    let project_id = Uuid::new_v4();
    let fixture = SharedDbFixture {
        projects: vec![project_id],
        ..SharedDbFixture::default()
    };
    with_shared_db_fixture(fixture, async {
        seed_project(&pool, &project_id).await?;
        let runtime_id = add_runtime(&pool, &project_id, Some(5)).await?;
        let state = build_test_state(pool.clone(), hosted_config("lease-wait-recheck"));

        let poll = spawn_lease_with_body(
            &state,
            project_id,
            runtime_id,
            json!({ "max": 1, "lease_seconds": 120, "wait_ms": 8_000, "poll_interval_ms": 300 }),
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
        // Queued without a run event: only a re-check can find it.
        queue_job(&pool, &project_id, Some(&runtime_id), json!({})).await?;

        let (status, body, elapsed) = poll.await??;
        assert_eq!(
            (status, body),
            (StatusCode::OK, json!({ "jobs": [], "waited": true }))
        );
        assert!(elapsed < Duration::from_millis(1_200), "took {elapsed:?}");
        Ok(())
    })
    .await
}

/// Deletion while a request waits still reaches the waiting agent at its
/// deadline even if there is no event or intermediate queue recheck.
/// Only a token that still matches its runtime should receive that signal.
#[tokio::test]
async fn a_held_lease_poll_reports_deletion_at_the_deadline() -> anyhow::Result<()> {
    let pool = require_origin_test_pool_with_max_size("held_poll_deletion", 1).await?;
    let project_id = Uuid::new_v4();
    let fixture = SharedDbFixture {
        projects: vec![project_id],
        ..SharedDbFixture::default()
    };
    with_shared_db_fixture(fixture, async {
        seed_project(&pool, &project_id).await?;
        let runtime_id = add_runtime(&pool, &project_id, Some(1)).await?;
        let reused = add_runtime(&pool, &project_id, Some(1)).await?;
        let state = build_test_state(pool.clone(), hosted_config("held-poll-deletion"));
        let before = pool_gets(&pool);
        let poll = spawn_waiting_lease(&state, project_id, runtime_id, 1_000);
        let stale_poll = spawn_waiting_lease(&state, project_id, reused, 1_000);
        // Wait for both initial checks to take the only connection. The
        // change cannot acquire it until the controller releases it.
        tokio::time::timeout(Duration::from_millis(700), async {
            while pool_gets(&pool) < before + 2 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await?;
        sql(
            &pool,
            "with replacement as (
                 insert into runtime_leases (id, project_id, runtime_id, status)
                 values ($1, $2, $3, 'active') returning id
             )
             update runtimes set active_lease_id = replacement.id
             from replacement where runtimes.id = $3",
            &[&Uuid::new_v4(), &project_id, &reused],
        )
        .await?;
        pool.get()
            .await?
            .execute(
                "update projects set status = 'deleted' where id = $1",
                &[&project_id],
            )
            .await?;
        let (status, body, elapsed) = poll.await??;
        assert!(elapsed >= Duration::from_secs(1), "took {elapsed:?}");
        assert_eq!(status, StatusCode::GONE, "{body}");
        assert_eq!(body["code"], "space_deleted");
        let (status, body, elapsed) = stale_poll.await??;
        assert!(elapsed >= Duration::from_secs(1), "took {elapsed:?}");
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body, json!({ "jobs": [], "waited": true }));
        Ok(())
    })
    .await
}
