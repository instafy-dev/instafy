//! Database-backed tests for the hosted runtime limit-wait retry.
//!
//! Each test builds one organization at its hosted runtime limit: a "blocker"
//! space owns the only slot and one or more "waiting" spaces have work queued
//! behind it. Time is moved by editing timestamps (the blocker's idleness, a
//! wait's `next_attempt_at`, a job's `created_at`), never by sleeping.

use super::*;

use std::sync::Arc;

use tokio::sync::Mutex;

use crate::runtime::ensure::{
    ensure_runtime_launch_recording_limit_wait, OriginEnsureOptions, ReusedLeaseMetadata,
    StalledLaunch,
};
use crate::state::ControllerEvent;

const PROVIDER_ID: &str = "instafy_cloud_limit_wait_test";
const HOSTED_DISPLAY_NAME: &str = "Hosted Runtime";

struct LimitWaitFixture {
    pool: crate::config::PgPool,
    state: AppState,
    org_id: Uuid,
    blocker_project_id: Uuid,
    blocker_runtime_id: Uuid,
    blocker_lease_id: Uuid,
    waiting_project_ids: Vec<Uuid>,
    provider_events: Arc<Mutex<Vec<&'static str>>>,
    /// While set, the stand-in provider fails every launch with a 500.
    ensure_fails: Arc<std::sync::atomic::AtomicBool>,
    _provider_handle: tokio::task::JoinHandle<()>,
}

impl LimitWaitFixture {
    fn shared_db_fixture(&self) -> crate::tests::SharedDbFixture {
        let mut projects = self.waiting_project_ids.clone();
        projects.push(self.blocker_project_id);
        crate::tests::SharedDbFixture {
            organizations: vec![self.org_id],
            projects,
        }
    }

    fn waiting(&self) -> Uuid {
        self.waiting_project_ids[0]
    }

    /// The studio's own ensure for a waiting space, as `useHostedRuntimeEnsure`
    /// sends it.
    async fn user_ensure(
        &self,
        project_id: Uuid,
    ) -> Result<crate::runtime::ensure::RuntimeEnsureResponse, (StatusCode, Json<ApiError>)> {
        ensure_runtime_launch_recording_limit_wait(
            &self.state,
            LimitWaitSource::User,
            project_id,
            None,
            PROVIDER_ID.to_string(),
            600,
            Some(HOSTED_DISPLAY_NAME.to_string()),
            Some(json!({ "source": "studio", "sizeId": "boost" })),
            RuntimeLeaseScope::Exclusive,
            OriginEnsureOptions::new(
                Some("hosted".to_string()),
                Some(vec!["http".to_string()]),
                None,
            ),
            ReusedLeaseMetadata::Requested,
            StalledLaunch::Reuse,
        )
        .await
    }

    /// Refuse a waiting space once through the real ensure path, so its wait
    /// row is exactly what production records.
    async fn refuse(&self, project_id: Uuid) -> anyhow::Result<()> {
        let error =
            self.user_ensure(project_id).await.err().ok_or_else(|| {
                anyhow::anyhow!("the organization limit should refuse this space")
            })?;
        assert!(
            is_runtime_limit_refusal(&error),
            "expected runtime_limit_reached, got {} {:?}",
            error.0,
            error.1 .0.code
        );
        Ok(())
    }

    async fn queue_job(&self, project_id: Uuid) -> anyhow::Result<Uuid> {
        let job_id = Uuid::new_v4();
        self.pool
            .get()
            .await?
            .execute(
                "insert into agent_jobs (id, project_id, status, payload)
                 values ($1, $2, 'queued', '{}'::jsonb)",
                &[&job_id, &project_id],
            )
            .await?;
        Ok(job_id)
    }

    /// A queued job with the run and conversation dispatch creates for it.
    async fn queue_conversation_job(&self, project_id: Uuid) -> anyhow::Result<(Uuid, Uuid, Uuid)> {
        let conversation_id = Uuid::new_v4();
        let run_id = Uuid::new_v4();
        let job_id = Uuid::new_v4();
        let connection = self.pool.get().await?;
        connection
            .execute(
                "insert into conversations (id, project_id, metadata, visibility)
                 values ($1, $2, '{}'::jsonb, 'public')",
                &[&conversation_id, &project_id],
            )
            .await?;
        connection
            .execute(
                "insert into runs (id, project_id, conversation_id, run_type, status)
                 values ($1, $2, $3, 'prompt', 'queued')",
                &[&run_id, &project_id, &conversation_id],
            )
            .await?;
        connection
            .execute(
                "insert into agent_jobs (id, project_id, run_id, conversation_id, status, payload)
                 values ($1, $2, $3, $4, 'queued', '{}'::jsonb)",
                &[&job_id, &project_id, &run_id, &conversation_id],
            )
            .await?;
        Ok((job_id, run_id, conversation_id))
    }

    /// Nobody has touched the blocker's space for `seconds`.
    async fn set_blocker_idle_for(&self, seconds: i64) -> anyhow::Result<()> {
        let connection = self.pool.get().await?;
        connection
            .execute(
                "update runtime_leases
                 set requested_at = now() - make_interval(secs => $2::double precision),
                     launched_at = now() - make_interval(secs => $2::double precision)
                 where id = $1",
                &[&self.blocker_lease_id, &(seconds as f64)],
            )
            .await?;
        connection
            .execute(
                "insert into project_user_activity (project_id, last_active_at)
                 values ($1, now() - make_interval(secs => $2::double precision))
                 on conflict (project_id) do update set last_active_at = excluded.last_active_at",
                &[&self.blocker_project_id, &(seconds as f64)],
            )
            .await?;
        Ok(())
    }

    /// Let the backoff elapse without sleeping.
    async fn make_due(&self, project_id: Uuid) -> anyhow::Result<()> {
        self.pool
            .get()
            .await?
            .execute(
                "update hosted_runtime_limit_waits
                 set next_attempt_at = now() - interval '1 second'
                 where project_id = $1",
                &[&project_id],
            )
            .await?;
        Ok(())
    }

    async fn wait_row(&self, project_id: Uuid) -> anyhow::Result<Option<WaitRow>> {
        let row = self
            .pool
            .get()
            .await?
            .query_opt(
                "select attempts,
                        extract(epoch from next_attempt_at - now())::double precision
                          as next_attempt_in,
                        claimed_until is not null and claimed_until > now() as claimed,
                        request_source,
                        ensure_request,
                        last_error_code,
                        updated_at
                 from hosted_runtime_limit_waits
                 where project_id = $1",
                &[&project_id],
            )
            .await?;
        Ok(row.map(|row| WaitRow {
            attempts: row.get("attempts"),
            next_attempt_in: row.get("next_attempt_in"),
            claimed: row.get("claimed"),
            request_source: row.get("request_source"),
            ensure_request: row.get::<_, PgJson<JsonValue>>("ensure_request").0,
            last_error_code: row.get("last_error_code"),
            updated_at: row.get("updated_at"),
        }))
    }

    async fn blocker_status(&self) -> anyhow::Result<String> {
        Ok(self
            .pool
            .get()
            .await?
            .query_one(
                "select status from runtimes where id = $1",
                &[&self.blocker_runtime_id],
            )
            .await?
            .get("status"))
    }

    /// Whether the space holds a hosted generation with an unreleased lease.
    async fn has_launched_runtime(&self, project_id: Uuid) -> anyhow::Result<bool> {
        Ok(self
            .pool
            .get()
            .await?
            .query_one(
                "select exists (
                   select 1 from runtimes r
                   join runtime_leases rl on rl.id = r.active_lease_id
                   where r.project_id = $1 and rl.released_at is null
                 ) as launched",
                &[&project_id],
            )
            .await?
            .get("launched"))
    }

    async fn job_state(
        &self,
        job_id: Uuid,
    ) -> anyhow::Result<(String, Option<String>, Option<String>)> {
        let row = self
            .pool
            .get()
            .await?
            .query_one(
                "select status, outcome, error_message from agent_jobs where id = $1",
                &[&job_id],
            )
            .await?;
        Ok((
            row.get("status"),
            row.get("outcome"),
            row.get("error_message"),
        ))
    }

    async fn provider_events(&self) -> Vec<&'static str> {
        self.provider_events.lock().await.clone()
    }
}

#[derive(Debug)]
struct WaitRow {
    attempts: i32,
    next_attempt_in: f64,
    claimed: bool,
    request_source: String,
    ensure_request: JsonValue,
    last_error_code: Option<String>,
    updated_at: DateTime<Utc>,
}

fn drain_events(
    receiver: &mut tokio::sync::broadcast::Receiver<ControllerEvent>,
) -> Vec<ControllerEvent> {
    let mut events = Vec::new();
    while let Ok(event) = receiver.try_recv() {
        events.push(event);
    }
    events
}

/// `blocker_idle_for_seconds` backdates the blocker's lease and its space's
/// activity. The reclaim window is the production default, 120 seconds.
async fn setup(
    test_name: &'static str,
    waiting_spaces: usize,
    blocker_idle_for_seconds: i64,
) -> anyhow::Result<LimitWaitFixture> {
    setup_with_release_gate(test_name, waiting_spaces, blocker_idle_for_seconds, None).await
}

async fn setup_with_release_gate(
    test_name: &'static str,
    waiting_spaces: usize,
    blocker_idle_for_seconds: i64,
    release_gate: Option<Arc<tokio::sync::Barrier>>,
) -> anyhow::Result<LimitWaitFixture> {
    // Never a silent pass: these tests exist to prove the retry works.
    let pool = crate::tests::require_origin_test_pool(test_name).await?;

    let provider_events: Arc<Mutex<Vec<&'static str>>> = Arc::new(Mutex::new(Vec::new()));
    let ensure_fails = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let provider_app = axum::Router::new()
        .route(
            "/runtime/ensure",
            axum::routing::post({
                let provider_events = provider_events.clone();
                let ensure_fails = ensure_fails.clone();
                move || {
                    let provider_events = provider_events.clone();
                    let ensure_fails = ensure_fails.clone();
                    async move {
                        if ensure_fails.load(std::sync::atomic::Ordering::SeqCst) {
                            provider_events.lock().await.push("launch_failed");
                            return Err((
                                StatusCode::INTERNAL_SERVER_ERROR,
                                "ensure failed: docker compose up failed after cleanup retry. \
                                 all predefined address pools have been fully subnetted",
                            ));
                        }
                        provider_events.lock().await.push("launch");
                        Ok(Json(json!({ "message": "runtime ensured" })))
                    }
                }
            }),
        )
        .route(
            "/runtime/release",
            axum::routing::post({
                let provider_events = provider_events.clone();
                move || {
                    let provider_events = provider_events.clone();
                    let release_gate = release_gate.clone();
                    async move {
                        provider_events.lock().await.push("release");
                        if let Some(gate) = release_gate {
                            gate.wait().await;
                            gate.wait().await;
                        }
                        StatusCode::NO_CONTENT
                    }
                }
            }),
        );
    let provider_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let provider_address = provider_listener.local_addr()?;
    let provider_handle = tokio::spawn(async move {
        axum::serve(provider_listener, provider_app)
            .await
            .expect("serve limit wait test provider");
    });

    let org_id = Uuid::new_v4();
    let blocker_project_id = Uuid::new_v4();
    let blocker_runtime_id = Uuid::new_v4();
    let blocker_lease_id = Uuid::new_v4();
    let waiting_project_ids: Vec<Uuid> = (0..waiting_spaces).map(|_| Uuid::new_v4()).collect();

    {
        let connection = pool.get().await?;
        connection
            .execute(
                "insert into organizations (id, slug, name) values ($1, $2, $3)",
                &[&org_id, &format!("limit-wait-{org_id}"), &"Limit wait test"],
            )
            .await?;
        let mut all_projects = waiting_project_ids.clone();
        all_projects.push(blocker_project_id);
        connection
            .execute(
                "insert into projects (id, org_id, project_type, status)
                 select id, $2, 'customer', 'active' from unnest($1::uuid[]) as id",
                &[&all_projects, &org_id],
            )
            .await?;
        connection
            .execute(
                "insert into runtimes
                    (id, project_id, provider, status, idle_ttl_seconds,
                     last_seen_at, endpoint_url, display_name)
                 values ($1, $2, $3, 'ready', 600, now(), 'http://runtime.test', $4)",
                &[
                    &blocker_runtime_id,
                    &blocker_project_id,
                    &PROVIDER_ID,
                    &HOSTED_DISPLAY_NAME,
                ],
            )
            .await?;
        connection
            .execute(
                "insert into runtime_leases (id, project_id, runtime_id, status)
                 values ($1, $2, $3, 'active')",
                &[&blocker_lease_id, &blocker_project_id, &blocker_runtime_id],
            )
            .await?;
        connection
            .execute(
                "update runtimes set active_lease_id = $2 where id = $1",
                &[&blocker_runtime_id, &blocker_lease_id],
            )
            .await?;
        // Dispatch leaves each refused space a `requested` row with no lease.
        // It must not read as a live runtime.
        for project_id in &waiting_project_ids {
            connection
                .execute(
                    "insert into runtimes
                        (id, project_id, provider, status, idle_ttl_seconds, display_name)
                     values ($1, $2, $3, 'requested', 600, $4)",
                    &[
                        &Uuid::new_v4(),
                        project_id,
                        &PROVIDER_ID,
                        &HOSTED_DISPLAY_NAME,
                    ],
                )
                .await?;
        }
    }

    let provider_config = crate::config::RuntimeProviderConfig {
        id: PROVIDER_ID.to_string(),
        display_name: "Limit wait test".to_string(),
        kind: "test".to_string(),
        owner_org_id: None,
        allowed_org_ids: vec![],
        endpoint: Some(format!("http://{provider_address}")),
        auth_token: None,
        metadata: None,
    };
    let mut config = crate::tests::build_app_config(
        crate::tests::test_origin_private_key(),
        crate::tests::test_origin_public_key(),
        test_name,
    );
    config.runtime_providers = vec![provider_config];
    config.runtime_limit_reclaim_idle_seconds = 120;
    let state = crate::tests::build_test_state(pool.clone(), config);

    let fixture = LimitWaitFixture {
        pool,
        state,
        org_id,
        blocker_project_id,
        blocker_runtime_id,
        blocker_lease_id,
        waiting_project_ids,
        provider_events,
        ensure_fails,
        _provider_handle: provider_handle,
    };
    fixture
        .set_blocker_idle_for(blocker_idle_for_seconds)
        .await?;
    Ok(fixture)
}

fn policy() -> LimitWaitPolicy {
    LimitWaitPolicy::default()
}

#[tokio::test]
async fn a_limit_refusal_records_the_refused_request_and_a_user_request_outranks_a_server_one(
) -> anyhow::Result<()> {
    let fixture = setup("limit-wait-record", 1, 10).await?;
    crate::tests::with_shared_db_fixture(fixture.shared_db_fixture(), async {
        let waiting = fixture.waiting();
        fixture.refuse(waiting).await?;

        let wait = fixture
            .wait_row(waiting)
            .await?
            .ok_or_else(|| anyhow::anyhow!("the refusal should have recorded a wait"))?;
        assert_eq!(wait.attempts, 0);
        assert_eq!(wait.request_source, "user");
        assert_eq!(
            wait.last_error_code.as_deref(),
            Some("runtime_limit_reached")
        );
        assert!(
            (25.0..=31.0).contains(&wait.next_attempt_in),
            "first retry comes one backoff step after the refusal: {wait:?}"
        );
        assert_eq!(wait.ensure_request["provider"], json!(PROVIDER_ID));
        assert_eq!(
            wait.ensure_request["displayName"],
            json!(HOSTED_DISPLAY_NAME)
        );
        assert_eq!(wait.ensure_request["metadata"]["sizeId"], json!("boost"));
        assert_eq!(wait.ensure_request["originMode"], json!("hosted"));

        // A server-initiated ensure for the same space (the dispatch
        // reconnect) is refused too; it must not replace the user's choices.
        let server_refusal = ensure_runtime_launch_recording_limit_wait(
            &fixture.state,
            LimitWaitSource::Server,
            waiting,
            None,
            PROVIDER_ID.to_string(),
            600,
            Some(HOSTED_DISPLAY_NAME.to_string()),
            Some(json!({ "source": "dispatch_runtime_alert" })),
            RuntimeLeaseScope::Exclusive,
            OriginEnsureOptions::new(None, None, None),
            ReusedLeaseMetadata::Requested,
            StalledLaunch::Reuse,
        )
        .await;
        assert!(server_refusal.as_ref().is_err_and(is_runtime_limit_refusal));
        let wait = fixture.wait_row(waiting).await?.expect("wait kept");
        assert_eq!(wait.request_source, "user");
        assert_eq!(wait.ensure_request["metadata"]["sizeId"], json!("boost"));
        Ok(())
    })
    .await
}

#[tokio::test]
async fn queued_work_behind_a_recently_active_blocker_starts_once_the_blocker_idles(
) -> anyhow::Result<()> {
    // Ten seconds of idleness against the two-minute reclaim window: the
    // blocker's owner is still around when the message is sent.
    let fixture = setup("limit-wait-eventual-launch", 1, 10).await?;
    crate::tests::with_shared_db_fixture(fixture.shared_db_fixture(), async {
        let waiting = fixture.waiting();
        fixture.refuse(waiting).await?;
        fixture.queue_job(waiting).await?;

        // Nothing is due yet: the first retry waits one backoff step.
        let report = sweep_hosted_runtime_limit_waits(&fixture.state, &policy()).await?;
        assert_eq!(report.attempted, 0, "{report:?}");

        fixture.make_due(waiting).await?;
        let report = sweep_hosted_runtime_limit_waits(&fixture.state, &policy()).await?;
        assert_eq!((report.attempted, report.launched), (1, 0), "{report:?}");
        assert_eq!(fixture.blocker_status().await?, "ready");
        assert!(!fixture.has_launched_runtime(waiting).await?);
        let wait = fixture.wait_row(waiting).await?.expect("still waiting");
        assert_eq!(wait.attempts, 1);
        assert!(!wait.claimed, "an attempt releases its claim");
        assert!((55.0..=61.0).contains(&wait.next_attempt_in), "{wait:?}");

        // The blocker's owner walks away. Once the backoff elapses, the retry
        // takes the idle slot through the ordinary ensure and reclaim.
        fixture.set_blocker_idle_for(3_600).await?;
        fixture.make_due(waiting).await?;
        let _blocker_watch = fixture
            .state
            .events
            .watch_project(fixture.blocker_project_id);
        let _waiting_watch = fixture.state.events.watch_project(waiting);
        let mut events = fixture.state.events.subscribe();

        let report = sweep_hosted_runtime_limit_waits(&fixture.state, &policy()).await?;
        assert_eq!((report.attempted, report.launched), (1, 1), "{report:?}");
        assert_eq!(fixture.blocker_status().await?, "stopped");
        assert!(fixture.has_launched_runtime(waiting).await?);
        assert!(
            fixture.wait_row(waiting).await?.is_none(),
            "a launched space stops waiting"
        );
        assert_eq!(
            fixture.provider_events().await,
            vec!["release", "launch"],
            "the waiting space launches only after the blocker was released"
        );

        // The reclaimed space learns why its machine stopped, durably and on
        // the event its studio listens to.
        let stop_reason: Option<String> = fixture
            .pool
            .get()
            .await?
            .query_one(
                "select data ->> 'reason' as reason from runtime_events
                 where runtime_id = $1 and kind = 'stopped'
                 order by id desc limit 1",
                &[&fixture.blocker_runtime_id],
            )
            .await?
            .get("reason");
        assert_eq!(stop_reason.as_deref(), Some("runtime_limit_reclaim"));
        let events = drain_events(&mut events);
        let stopped = events
            .iter()
            .find(|event| {
                event.kind == "runtime.stopped"
                    && event.project_id == Some(fixture.blocker_project_id)
            })
            .ok_or_else(|| anyhow::anyhow!("no runtime.stopped for the blocker: {events:?}"))?;
        assert_eq!(stopped.data["reason"], json!("runtime_limit_reclaim"));
        assert_eq!(stopped.data["source"], json!("runtime_limit_reclaim"));
        assert_eq!(stopped.data["queuedJobCount"], json!(0));
        assert!(
            events.iter().any(|event| event.kind == "runtime.requested"
                && event.project_id == Some(waiting)),
            "the waiting space's studio is told a machine was requested: {events:?}"
        );
        Ok(())
    })
    .await
}

#[tokio::test]
async fn limit_wait_retries_back_off_and_never_storm() -> anyhow::Result<()> {
    let fixture = setup("limit-wait-backoff", 1, 10).await?;
    crate::tests::with_shared_db_fixture(fixture.shared_db_fixture(), async {
        let waiting = fixture.waiting();
        fixture.refuse(waiting).await?;
        fixture.queue_job(waiting).await?;

        let mut delays = Vec::new();
        for _ in 0..5 {
            fixture.make_due(waiting).await?;
            let report = sweep_hosted_runtime_limit_waits(&fixture.state, &policy()).await?;
            assert_eq!(report.attempted, 1, "{report:?}");
            // Back-to-back ticks between retries do nothing.
            for _ in 0..3 {
                let idle = sweep_hosted_runtime_limit_waits(&fixture.state, &policy()).await?;
                assert_eq!(
                    idle.attempted, 0,
                    "a space is retried once per backoff: {idle:?}"
                );
            }
            let wait = fixture.wait_row(waiting).await?.expect("still waiting");
            delays.push(wait.next_attempt_in.round() as i64);
        }
        let wait = fixture.wait_row(waiting).await?.expect("still waiting");
        assert_eq!(wait.attempts, 5);
        // 60, 120, 240, then the five-minute cap (allow a second of rounding).
        let expected = [60, 120, 240, 300, 300];
        for (delay, expected) in delays.iter().zip(expected) {
            assert!(
                (expected - 1..=expected).contains(delay),
                "backoff {delays:?} should follow {expected:?}"
            );
        }
        assert!(
            fixture.provider_events().await.is_empty(),
            "a refused retry never reaches the provider"
        );
        assert_eq!(fixture.blocker_status().await?, "ready");
        Ok(())
    })
    .await
}

#[tokio::test]
async fn a_sweep_tick_handles_a_bounded_batch_of_waiting_spaces() -> anyhow::Result<()> {
    let fixture = setup("limit-wait-batch", 7, 10).await?;
    crate::tests::with_shared_db_fixture(fixture.shared_db_fixture(), async {
        for project_id in &fixture.waiting_project_ids {
            fixture.refuse(*project_id).await?;
            fixture.queue_job(*project_id).await?;
            fixture.make_due(*project_id).await?;
        }
        let batch = LimitWaitPolicy {
            batch_size: 5,
            ..policy()
        };

        let report = sweep_hosted_runtime_limit_waits(&fixture.state, &batch).await?;
        assert_eq!((report.claimed, report.attempted), (5, 5), "{report:?}");
        let mut attempts = Vec::new();
        for project_id in &fixture.waiting_project_ids {
            attempts.push(
                fixture
                    .wait_row(*project_id)
                    .await?
                    .expect("waiting")
                    .attempts,
            );
        }
        attempts.sort();
        assert_eq!(attempts, vec![0, 0, 1, 1, 1, 1, 1]);

        // The next tick picks up the two left over, not the five just retried.
        let report = sweep_hosted_runtime_limit_waits(&fixture.state, &batch).await?;
        assert_eq!(report.attempted, 2, "{report:?}");
        for project_id in &fixture.waiting_project_ids {
            assert_eq!(
                fixture
                    .wait_row(*project_id)
                    .await?
                    .expect("waiting")
                    .attempts,
                1
            );
        }
        Ok(())
    })
    .await
}

#[tokio::test]
async fn waits_without_queued_work_never_crowd_out_the_batch_and_lapse_when_quiet(
) -> anyhow::Result<()> {
    // Opening a space is enough to be refused (the studio auto-ensures), so
    // most recorded waits have nothing queued behind them.
    let fixture = setup("limit-wait-empty-waits", 7, 10).await?;
    crate::tests::with_shared_db_fixture(fixture.shared_db_fixture(), async {
        for project_id in &fixture.waiting_project_ids {
            fixture.refuse(*project_id).await?;
            fixture.make_due(*project_id).await?;
        }
        let with_work = *fixture.waiting_project_ids.last().expect("seven spaces");
        fixture.queue_job(with_work).await?;
        let batch = LimitWaitPolicy {
            batch_size: 5,
            ..policy()
        };

        let report = sweep_hosted_runtime_limit_waits(&fixture.state, &batch).await?;
        assert_eq!((report.claimed, report.attempted), (1, 1), "{report:?}");
        assert_eq!(
            fixture
                .wait_row(with_work)
                .await?
                .expect("waiting")
                .attempts,
            1
        );

        // An empty wait survives a refusal that races its message's dispatch,
        // then lapses once it has been quiet for the whole window.
        let empty = fixture.waiting_project_ids[0];
        assert!(fixture.wait_row(empty).await?.is_some());
        fixture
            .pool
            .get()
            .await?
            .execute(
                "update hosted_runtime_limit_waits
                 set last_refused_at = now() - interval '31 minutes'
                 where project_id = any($1)",
                &[&fixture.waiting_project_ids],
            )
            .await?;
        let report = sweep_hosted_runtime_limit_waits(&fixture.state, &batch).await?;
        assert_eq!(report.finished_waits, 6, "{report:?}");
        assert!(fixture.wait_row(empty).await?.is_none());
        assert!(
            fixture.wait_row(with_work).await?.is_some(),
            "a space with queued work keeps waiting however old its last refusal"
        );
        Ok(())
    })
    .await
}

#[tokio::test]
async fn a_space_claimed_by_another_controller_is_not_retried_twice() -> anyhow::Result<()> {
    let fixture = setup("limit-wait-replicas", 3, 10).await?;
    crate::tests::with_shared_db_fixture(fixture.shared_db_fixture(), async {
        for project_id in &fixture.waiting_project_ids {
            fixture.refuse(*project_id).await?;
            fixture.queue_job(*project_id).await?;
            fixture.make_due(*project_id).await?;
        }
        // Replica A has claimed every due space and is still working on them.
        let claimed_by_a = claim_due_waits(
            &mut TickConnection::new(&fixture.state.pool),
            &policy(),
            3,
            &[],
            &[],
        )
        .await?;
        assert_eq!(claimed_by_a.len(), 3);

        // Replica B, on its own pool, must leave them alone.
        let replica_b = crate::tests::build_test_state(
            crate::tests::require_origin_test_pool("limit-wait-replicas-b").await?,
            fixture.state.config.clone(),
        );
        let report = sweep_hosted_runtime_limit_waits(&replica_b, &policy()).await?;
        assert_eq!((report.claimed, report.attempted), (0, 0), "{report:?}");

        // Replica A died. Its claims expire and B takes the spaces over.
        fixture
            .pool
            .get()
            .await?
            .execute(
                "update hosted_runtime_limit_waits
                 set claimed_until = now() - interval '1 second'
                 where project_id = any($1)",
                &[&fixture.waiting_project_ids],
            )
            .await?;
        let report = sweep_hosted_runtime_limit_waits(&replica_b, &policy()).await?;
        assert_eq!(report.attempted, 3, "{report:?}");
        for project_id in &fixture.waiting_project_ids {
            let wait = fixture.wait_row(*project_id).await?.expect("waiting");
            assert_eq!(wait.attempts, 1);
            assert!(!wait.claimed);
        }
        Ok(())
    })
    .await
}

#[tokio::test]
async fn work_that_waits_out_the_window_fails_with_a_clear_reason() -> anyhow::Result<()> {
    let fixture = setup("limit-wait-give-up", 1, 10).await?;
    crate::tests::with_shared_db_fixture(fixture.shared_db_fixture(), async {
        let waiting = fixture.waiting();
        fixture.refuse(waiting).await?;
        let (old_job, old_run, conversation_id) = fixture.queue_conversation_job(waiting).await?;
        let young_job = fixture.queue_job(waiting).await?;
        fixture
            .pool
            .get()
            .await?
            .execute(
                "update agent_jobs set created_at = now() - interval '31 minutes' where id = $1",
                &[&old_job],
            )
            .await?;
        // The space has been waiting on the limit since then too.
        fixture
            .pool
            .get()
            .await?
            .execute(
                "update hosted_runtime_limit_waits
                 set first_refused_at = now() - interval '31 minutes'
                 where project_id = $1",
                &[&waiting],
            )
            .await?;
        let _watch = fixture.state.events.watch_project(waiting);
        let mut events = fixture.state.events.subscribe();

        // Not due for a retry, but the old job is past the window: the tick
        // claims the space for the give-up alone.
        let report = sweep_hosted_runtime_limit_waits(&fixture.state, &policy()).await?;
        assert_eq!(
            (report.expired_jobs, report.attempted),
            (1, 0),
            "{report:?}"
        );

        let (status, outcome, error_message) = fixture.job_state(old_job).await?;
        assert_eq!(status, "failed");
        assert_eq!(outcome.as_deref(), Some("expired"));
        assert_eq!(error_message.as_deref(), Some(LIMIT_WAIT_EXPIRED_MESSAGE));
        assert_eq!(fixture.job_state(young_job).await?.0, "queued");

        let connection = fixture.pool.get().await?;
        let run = connection
            .query_one(
                "select status, last_message from runs where id = $1",
                &[&old_run],
            )
            .await?;
        assert_eq!(run.get::<_, String>("status"), "failed");
        assert_eq!(
            run.get::<_, Option<String>>("last_message").as_deref(),
            Some(LIMIT_WAIT_EXPIRED_MESSAGE)
        );
        let message = connection
            .query_one(
                "select role, content, metadata from conversation_messages
                 where conversation_id = $1",
                &[&conversation_id],
            )
            .await?;
        assert_eq!(message.get::<_, String>("role"), "assistant");
        assert_eq!(
            message.get::<_, String>("content"),
            LIMIT_WAIT_EXPIRED_MESSAGE
        );
        let metadata = message.get::<_, PgJson<JsonValue>>("metadata").0;
        assert_eq!(metadata["outcome"], json!("failed"));
        assert_eq!(metadata["kind"], json!("runtime_limit_wait_expired"));
        assert_eq!(metadata["jobId"], json!(old_job));
        drop(connection);

        let events = drain_events(&mut events);
        let completed = events
            .iter()
            .find(|event| event.kind == "run.completed" && event.run_id == Some(old_run))
            .ok_or_else(|| anyhow::anyhow!("no run.completed for the expired run: {events:?}"))?;
        assert_eq!(completed.data["runStatus"], json!("failed"));
        assert_eq!(
            completed.data["errorMessage"],
            json!(LIMIT_WAIT_EXPIRED_MESSAGE)
        );
        assert_eq!(
            completed.data["failureCode"],
            json!("runtime_limit_wait_expired")
        );

        // The young job still waits, so the space keeps waiting too.
        let wait = fixture.wait_row(waiting).await?.expect("still waiting");
        assert!(!wait.claimed);
        assert_eq!(wait.attempts, 0);
        Ok(())
    })
    .await
}

#[tokio::test]
async fn only_work_a_hosted_machine_would_run_keeps_a_space_waiting() -> anyhow::Result<()> {
    let fixture = setup("limit-wait-eligibility", 2, 10).await?;
    crate::tests::with_shared_db_fixture(fixture.shared_db_fixture(), async {
        let pinned_elsewhere = fixture.waiting_project_ids[0];
        let already_served = fixture.waiting_project_ids[1];

        // A job pinned to the space's desktop machine waits for that machine.
        fixture.refuse(pinned_elsewhere).await?;
        let desktop_runtime_id = Uuid::new_v4();
        let connection = fixture.pool.get().await?;
        connection
            .execute(
                "insert into runtimes (id, project_id, provider, status, idle_ttl_seconds)
                 values ($1, $2, 'self_hosted', 'offline', 600)",
                &[&desktop_runtime_id, &pinned_elsewhere],
            )
            .await?;
        connection
            .execute(
                "insert into agent_jobs (project_id, status, payload, target_runtime_id)
                 values ($1, 'queued', '{}'::jsonb, $2)",
                &[&pinned_elsewhere, &desktop_runtime_id],
            )
            .await?;
        fixture.make_due(pinned_elsewhere).await?;

        // A space whose own machine is already launching needs no retry.
        fixture.refuse(already_served).await?;
        fixture.queue_job(already_served).await?;
        fixture.make_due(already_served).await?;
        let lease_id = Uuid::new_v4();
        connection
            .execute(
                "insert into runtime_leases (id, project_id, runtime_id, status)
                 select $1, project_id, id, 'launching' from runtimes
                 where project_id = $2 and provider = $3",
                &[&lease_id, &already_served, &PROVIDER_ID],
            )
            .await?;
        connection
            .execute(
                "update runtimes set active_lease_id = $2 where project_id = $1 and provider = $3",
                &[&already_served, &lease_id, &PROVIDER_ID],
            )
            .await?;
        drop(connection);

        // The blocker is idle now, so any retry would reclaim it: none may run.
        fixture.set_blocker_idle_for(3_600).await?;
        let report = sweep_hosted_runtime_limit_waits(&fixture.state, &policy()).await?;
        assert_eq!(report.attempted, 0, "{report:?}");
        assert_eq!(fixture.blocker_status().await?, "ready");
        assert!(fixture.provider_events().await.is_empty());
        assert!(
            fixture.wait_row(already_served).await?.is_none(),
            "a space with a live machine stops waiting"
        );
        let wait = fixture.wait_row(pinned_elsewhere).await?.expect("kept");
        assert!(!wait.claimed);
        Ok(())
    })
    .await
}

/// A refusal whose text is operator detail (here "provider '...' is not
/// configured on this controller") ends the wait and fails the work at once,
/// but the conversation, which everyone in the space reads, gets the plain
/// reason rather than that text.
#[tokio::test]
async fn a_launch_refused_for_another_reason_fails_the_waiting_work_with_a_plain_reason(
) -> anyhow::Result<()> {
    let fixture = setup("limit-wait-other-refusal", 1, 10).await?;
    crate::tests::with_shared_db_fixture(fixture.shared_db_fixture(), async {
        let waiting = fixture.waiting();
        fixture.refuse(waiting).await?;
        let (job_id, run_id, conversation_id) = fixture.queue_conversation_job(waiting).await?;
        // The provider was removed from this controller since the refusal.
        fixture
            .pool
            .get()
            .await?
            .execute(
                "update hosted_runtime_limit_waits
                 set ensure_request = jsonb_set(ensure_request, '{provider}', '\"instafy_cloud_gone\"')
                 where project_id = $1",
                &[&waiting],
            )
            .await?;
        fixture.make_due(waiting).await?;

        let report = sweep_hosted_runtime_limit_waits(&fixture.state, &policy()).await?;
        assert_eq!(
            (report.attempted, report.refused_jobs, report.launched),
            (1, 1, 0),
            "{report:?}"
        );
        assert!(fixture.wait_row(waiting).await?.is_none());
        // Waiting could not fix it, so the job fails now instead of staying
        // queued behind a wait that is over.
        let (status, outcome, error_message) = fixture.job_state(job_id).await?;
        assert_eq!(status, "failed");
        assert_eq!(outcome.as_deref(), Some("failed"));
        assert_eq!(
            error_message.as_deref(),
            Some(LIMIT_WAIT_REFUSED_FALLBACK_MESSAGE)
        );
        let connection = fixture.pool.get().await?;
        let run = connection
            .query_one(
                "select status, last_message from runs where id = $1",
                &[&run_id],
            )
            .await?;
        assert_eq!(run.get::<_, String>("status"), "failed");
        assert_eq!(
            run.get::<_, Option<String>>("last_message").as_deref(),
            Some(LIMIT_WAIT_REFUSED_FALLBACK_MESSAGE)
        );
        let message = connection
            .query_one(
                "select content, metadata from conversation_messages
                 where conversation_id = $1",
                &[&conversation_id],
            )
            .await?;
        assert_eq!(
            message.get::<_, String>("content"),
            LIMIT_WAIT_REFUSED_FALLBACK_MESSAGE
        );
        let metadata = message.get::<_, PgJson<JsonValue>>("metadata").0;
        assert_eq!(metadata["kind"], json!("runtime_limit_wait_refused"));
        assert!(
            !metadata.to_string().contains("instafy_cloud_gone"),
            "internal refusal text reached the conversation: {metadata}"
        );
        Ok(())
    })
    .await
}

/// A space whose machine the provider fails to start (here: the node is out
/// of network address space) must not keep its message pending: the failed
/// launch is recorded, retried with the wait's backoff, and after the last
/// failed retry the message fails with a plain reason, its run fails and the
/// conversation says so, well before the limit's half-hour window.
#[tokio::test]
async fn work_behind_a_launch_the_provider_keeps_failing_fails_with_a_plain_reason(
) -> anyhow::Result<()> {
    let fixture = setup("limit-wait-provider-failure", 1, 10).await?;
    crate::tests::with_shared_db_fixture(fixture.shared_db_fixture(), async {
        let waiting = fixture.waiting();
        // The organization has a free slot; only the node fails.
        let connection = fixture.pool.get().await?;
        connection
            .execute(
                "update runtime_leases set status = 'released', released_at = now()
                 where id = $1",
                &[&fixture.blocker_lease_id],
            )
            .await?;
        connection
            .execute(
                "update runtimes set status = 'stopped', active_lease_id = null where id = $1",
                &[&fixture.blocker_runtime_id],
            )
            .await?;
        drop(connection);
        fixture
            .ensure_fails
            .store(true, std::sync::atomic::Ordering::SeqCst);

        let error = fixture
            .user_ensure(waiting)
            .await
            .err()
            .expect("the provider fails the launch");
        assert!(is_provider_launch_failure(&error), "{error:?}");
        let (job_id, run_id, conversation_id) = fixture.queue_conversation_job(waiting).await?;
        let wait = fixture
            .wait_row(waiting)
            .await?
            .expect("the failed launch is recorded");
        assert_eq!(
            (wait.attempts, wait.last_error_code.as_deref()),
            (0, Some(PROVIDER_LAUNCH_FAILED_CODE))
        );

        let policy = policy();
        for attempt in 1..policy.provider_failure_attempts {
            fixture.make_due(waiting).await?;
            let report = sweep_hosted_runtime_limit_waits(&fixture.state, &policy).await?;
            assert_eq!(
                (report.attempted, report.refused_jobs),
                (1, 0),
                "{report:?}"
            );
            let wait = fixture.wait_row(waiting).await?.expect("still waiting");
            assert_eq!(wait.attempts, attempt);
            assert_eq!(fixture.job_state(job_id).await?.0, "queued");
        }

        fixture.make_due(waiting).await?;
        let report = sweep_hosted_runtime_limit_waits(&fixture.state, &policy).await?;
        assert_eq!(
            (report.attempted, report.refused_jobs, report.launched),
            (1, 1, 0),
            "{report:?}"
        );
        assert!(fixture.wait_row(waiting).await?.is_none());
        let (status, _, error_message) = fixture.job_state(job_id).await?;
        assert_eq!(status, "failed");
        assert_eq!(
            error_message.as_deref(),
            Some(LIMIT_WAIT_REFUSED_FALLBACK_MESSAGE)
        );
        let connection = fixture.pool.get().await?;
        let run = connection
            .query_one("select status from runs where id = $1", &[&run_id])
            .await?;
        assert_eq!(run.get::<_, String>("status"), "failed");
        let message = connection
            .query_one(
                "select content, metadata from conversation_messages
                 where conversation_id = $1",
                &[&conversation_id],
            )
            .await?;
        assert_eq!(
            message.get::<_, String>("content"),
            LIMIT_WAIT_REFUSED_FALLBACK_MESSAGE
        );
        let metadata = message.get::<_, PgJson<JsonValue>>("metadata").0;
        assert_eq!(metadata["outcome"], json!("failed"));
        assert!(
            !metadata.to_string().contains("address pools"),
            "the provider's text reached the conversation: {metadata}"
        );
        Ok(())
    })
    .await
}

/// A recorded request nothing can replay (damaged, or written by a controller
/// this one cannot read) must not leave its work queued with nothing left to
/// start it: the work fails at once with the plain reason, through the
/// give-up's path, and the wait ends.
#[tokio::test]
async fn an_unreadable_recorded_request_fails_the_waiting_work_with_a_plain_reason(
) -> anyhow::Result<()> {
    let fixture = setup("limit-wait-unreadable-request", 1, 10).await?;
    crate::tests::with_shared_db_fixture(fixture.shared_db_fixture(), async {
        let waiting = fixture.waiting();
        fixture.refuse(waiting).await?;
        let (job_id, run_id, conversation_id) = fixture.queue_conversation_job(waiting).await?;
        fixture
            .pool
            .get()
            .await?
            .execute(
                "update hosted_runtime_limit_waits set ensure_request = '{}'::jsonb
                 where project_id = $1",
                &[&waiting],
            )
            .await?;
        fixture.make_due(waiting).await?;
        let _watch = fixture.state.events.watch_project(waiting);
        let mut events = fixture.state.events.subscribe();

        let report = sweep_hosted_runtime_limit_waits(&fixture.state, &policy()).await?;
        assert_eq!(
            (
                report.claimed,
                report.attempted,
                report.refused_jobs,
                report.finished_waits
            ),
            (1, 0, 1, 1),
            "{report:?}"
        );
        assert!(fixture.provider_events().await.is_empty());
        assert!(
            fixture.wait_row(waiting).await?.is_none(),
            "a wait nothing can replay ends"
        );

        let (status, outcome, error_message) = fixture.job_state(job_id).await?;
        assert_eq!(
            status, "failed",
            "the unreplayable wait's work stayed queued"
        );
        assert_eq!(outcome.as_deref(), Some("failed"));
        assert_eq!(
            error_message.as_deref(),
            Some(LIMIT_WAIT_REFUSED_FALLBACK_MESSAGE)
        );
        let connection = fixture.pool.get().await?;
        let run = connection
            .query_one("select status from runs where id = $1", &[&run_id])
            .await?;
        assert_eq!(run.get::<_, String>("status"), "failed");
        let message = connection
            .query_one(
                "select role, content, metadata from conversation_messages
                 where conversation_id = $1",
                &[&conversation_id],
            )
            .await?;
        assert_eq!(message.get::<_, String>("role"), "assistant");
        assert_eq!(
            message.get::<_, String>("content"),
            LIMIT_WAIT_REFUSED_FALLBACK_MESSAGE
        );
        let metadata = message.get::<_, PgJson<JsonValue>>("metadata").0;
        assert_eq!(metadata["kind"], json!("runtime_limit_wait_refused"));
        assert_eq!(metadata["outcome"], json!("failed"));
        assert_eq!(metadata["jobId"], json!(job_id));
        drop(connection);

        let events = drain_events(&mut events);
        let completed = events
            .iter()
            .find(|event| event.kind == "run.completed" && event.run_id == Some(run_id))
            .ok_or_else(|| anyhow::anyhow!("no run.completed for the failed run: {events:?}"))?;
        assert_eq!(completed.data["runStatus"], json!("failed"));
        assert_eq!(
            completed.data["errorMessage"],
            json!(LIMIT_WAIT_REFUSED_FALLBACK_MESSAGE)
        );
        assert_eq!(
            completed.data["failureCode"],
            json!("runtime_limit_wait_refused")
        );
        Ok(())
    })
    .await
}

async fn set_reclaim_balance(fixture: &LimitWaitFixture, balance: i32) -> anyhow::Result<()> {
    let db = fixture.pool.get().await?;
    crate::billing::service::ensure_default_org_subscription(&*db, &fixture.org_id)
        .await
        .map_err(anyhow::Error::msg)?;
    db.execute(
        "insert into org_credit_balances (org_id, balance, credit_limit)
             values ($1, $2, 0)
             on conflict (org_id) do update set balance = excluded.balance, credit_limit = 0",
        &[&fixture.org_id, &balance],
    )
    .await?;
    Ok(())
}

#[tokio::test]
async fn unaffordable_boost_leaves_the_other_spaces_idle_machine_running() -> anyhow::Result<()> {
    let mut f = setup("limit-wait-credit-reclaim", 1, 10).await?;
    let mut config = f.state.config.clone();
    config.hosted_runtime_credit_burn_amount = 2;
    f.state = crate::tests::build_test_state(f.pool.clone(), config);
    crate::tests::with_shared_db_fixture(f.shared_db_fixture(), async {
        let waiting = f.waiting();
        set_reclaim_balance(&f, 2).await?; // Enough for Standard, Boost needs four.

        // A busy blocker must still give the usual limit diagnosis and wait.
        let busy = f.user_ensure(waiting).await.err().expect("busy slot");
        assert!(is_runtime_limit_refusal(&busy));
        let (_, Json(limit)) = busy;
        assert_eq!(
            limit.details.unwrap()["blockerRuntimeId"],
            json!(f.blocker_runtime_id)
        );
        let job = f.queue_job(waiting).await?;
        f.set_blocker_idle_for(3_600).await?;
        f.make_due(waiting).await?;
        let report = sweep_hosted_runtime_limit_waits(&f.state, &policy()).await?;
        assert_eq!(
            (report.attempted, report.launched, report.refused_jobs),
            (1, 0, 1),
            "{report:?}"
        );
        let (status, _, reason) = f.job_state(job).await?;
        assert_eq!(status, "failed");
        assert!(f.wait_row(waiting).await?.is_none());

        // The studio's own start gets the same size-specific refusal.
        let (status, Json(error)) = f
            .user_ensure(waiting)
            .await
            .err()
            .expect("short of credits");
        assert_eq!(status, StatusCode::PAYMENT_REQUIRED);
        assert_eq!(error.code.as_deref(), Some("insufficient_credits"));
        assert_eq!(
            error.details,
            Some(json!({"balance": 2, "creditLimit": 0, "requiredCredits": 4}))
        );
        assert!(error.message.contains("Choose Standard"));
        assert_eq!(reason.as_deref(), Some(error.message.as_str()));
        assert!(f.wait_row(waiting).await?.is_none());
        let events = f.provider_events().await;
        assert!(
            events.is_empty(),
            "a refused start called the provider {events:?}"
        );
        assert_eq!(f.blocker_status().await?, "ready");
        assert!(f.has_launched_runtime(f.blocker_project_id).await?);
        assert!(!f.has_launched_runtime(waiting).await?);

        set_reclaim_balance(&f, 4).await?;
        f.user_ensure(waiting).await.expect("funded Boost");
        assert_eq!(f.provider_events().await, ["release", "launch"]);
        assert_eq!(f.blocker_status().await?, "stopped");
        assert!(f.has_launched_runtime(waiting).await?);
        Ok(())
    })
    .await
}

#[tokio::test]
async fn a_funded_reclaim_rechecks_credits_after_provider_release() -> anyhow::Result<()> {
    let gate = Arc::new(tokio::sync::Barrier::new(2));
    let mut f =
        setup_with_release_gate("limit-wait-credit-change", 1, 3_600, Some(gate.clone())).await?;
    let mut config = f.state.config.clone();
    config.hosted_runtime_credit_burn_amount = 2;
    f.state = crate::tests::build_test_state(f.pool.clone(), config);
    crate::tests::with_shared_db_fixture(f.shared_db_fixture(), async {
        set_reclaim_balance(&f, 4).await?;
        let spend = async {
            gate.wait().await;
            let spent = set_reclaim_balance(&f, 2).await;
            gate.wait().await;
            spent
        };
        let (response, spent) = tokio::time::timeout(Duration::from_secs(10), async {
            tokio::join!(f.user_ensure(f.waiting()), spend)
        })
        .await?;
        spent?;
        let (status, Json(error)) = response.err().expect("balance changed during release");
        assert_eq!(status, StatusCode::PAYMENT_REQUIRED);
        assert_eq!(error.code.as_deref(), Some("insufficient_credits"));
        assert_eq!(error.details.unwrap()["balance"], 2);
        assert_eq!(f.provider_events().await, ["release"]);
        assert_eq!(f.blocker_status().await?, "stopped");
        assert!(!f.has_launched_runtime(f.waiting()).await?);
        Ok(())
    })
    .await
}

/// A credits refusal is final for the retry: the work fails at once with the
/// credits reason, through the same path as the give-up (run, conversation,
/// run.completed), instead of staying queued with its reserve held while the
/// studio promises it will send.
#[tokio::test]
async fn a_credits_refusal_fails_the_waiting_work_with_the_credits_reason() -> anyhow::Result<()> {
    let fixture = setup("limit-wait-credits-refusal", 1, 10).await?;
    crate::tests::with_shared_db_fixture(fixture.shared_db_fixture(), async {
        let waiting = fixture.waiting();
        fixture.refuse(waiting).await?;
        let (job_id, run_id, conversation_id) = fixture.queue_conversation_job(waiting).await?;
        let young_job_id = fixture.queue_job(waiting).await?;

        // The slot frees up, but the team has run out of credits since.
        let connection = fixture.pool.get().await?;
        connection
            .execute(
                "update runtime_leases set released_at = now(), status = 'released'
                 where id = $1",
                &[&fixture.blocker_lease_id],
            )
            .await?;
        connection
            .execute(
                "update runtimes set status = 'stopped', active_lease_id = null where id = $1",
                &[&fixture.blocker_runtime_id],
            )
            .await?;
        connection
            .execute(
                "insert into org_credit_balances (org_id, balance, credit_limit)
                 values ($1, 0, 0)
                 on conflict (org_id) do update set balance = 0, credit_limit = 0",
                &[&fixture.org_id],
            )
            .await?;
        drop(connection);
        fixture.make_due(waiting).await?;

        // More than the team's whole daily allowance, so even today's refill
        // could not pay for the machine.
        let mut config = fixture.state.config.clone();
        config.hosted_runtime_credit_burn_amount = 100_000;
        let state = crate::tests::build_test_state(fixture.pool.clone(), config);
        let _watch = state.events.watch_project(waiting);
        let mut events = state.events.subscribe();

        let report = sweep_hosted_runtime_limit_waits(&state, &policy()).await?;
        assert_eq!(
            (report.attempted, report.launched, report.refused_jobs),
            (1, 0, 2),
            "{report:?}"
        );
        assert!(fixture.provider_events().await.is_empty());
        assert!(
            fixture.wait_row(waiting).await?.is_none(),
            "a refusal waiting cannot fix ends the wait"
        );

        for job in [job_id, young_job_id] {
            let (status, outcome, error_message) = fixture.job_state(job).await?;
            assert_eq!(status, "failed");
            assert_eq!(outcome.as_deref(), Some("failed"));
            let error_message = error_message.unwrap_or_default();
            assert!(
                error_message.starts_with("This team is out of credits"),
                "the credits refusal's own reason: {error_message}"
            );
        }
        let (_, _, reason) = fixture.job_state(job_id).await?;
        let reason = reason.unwrap_or_default();

        let connection = fixture.pool.get().await?;
        let run = connection
            .query_one(
                "select status, last_message from runs where id = $1",
                &[&run_id],
            )
            .await?;
        assert_eq!(run.get::<_, String>("status"), "failed");
        assert_eq!(
            run.get::<_, Option<String>>("last_message").as_deref(),
            Some(reason.as_str())
        );
        let message = connection
            .query_one(
                "select role, content, metadata from conversation_messages
                 where conversation_id = $1",
                &[&conversation_id],
            )
            .await?;
        assert_eq!(message.get::<_, String>("role"), "assistant");
        assert_eq!(message.get::<_, String>("content"), reason);
        let metadata = message.get::<_, PgJson<JsonValue>>("metadata").0;
        assert_eq!(metadata["kind"], json!("runtime_limit_wait_refused"));
        assert_eq!(metadata["outcome"], json!("failed"));
        assert_eq!(metadata["jobId"], json!(job_id));
        drop(connection);

        let events = drain_events(&mut events);
        let completed = events
            .iter()
            .find(|event| event.kind == "run.completed" && event.run_id == Some(run_id))
            .ok_or_else(|| anyhow::anyhow!("no run.completed for the refused run: {events:?}"))?;
        assert_eq!(completed.data["runStatus"], json!("failed"));
        assert_eq!(completed.data["outcome"], json!("failed"));
        assert_eq!(completed.data["errorMessage"], json!(reason));
        assert_eq!(
            completed.data["failureCode"],
            json!("runtime_limit_wait_refused")
        );
        Ok(())
    })
    .await
}

#[tokio::test]
async fn the_give_up_clock_starts_when_the_space_began_waiting_on_the_limit() -> anyhow::Result<()>
{
    let fixture = setup("limit-wait-give-up-clock", 1, 10).await?;
    crate::tests::with_shared_db_fixture(fixture.shared_db_fixture(), async {
        let waiting = fixture.waiting();
        // The message sat behind the space's own busy machine for most of an
        // hour; only now is the space refused a new machine.
        let job_id = fixture.queue_job(waiting).await?;
        fixture
            .pool
            .get()
            .await?
            .execute(
                "update agent_jobs set created_at = now() - interval '50 minutes' where id = $1",
                &[&job_id],
            )
            .await?;
        fixture.refuse(waiting).await?;

        let report = sweep_hosted_runtime_limit_waits(&fixture.state, &policy()).await?;
        assert_eq!(report.expired_jobs, 0, "{report:?}");
        assert_eq!(fixture.job_state(job_id).await?.0, "queued");

        // Retries that keep failing for another reason are still the same
        // wait: a later limit refusal must not restart the clock.
        fixture
            .pool
            .get()
            .await?
            .execute(
                "update hosted_runtime_limit_waits
                 set first_refused_at = now() - interval '31 minutes',
                     last_refused_at = now() - interval '31 minutes',
                     last_attempt_at = now() - interval '2 minutes',
                     attempts = 6
                 where project_id = $1",
                &[&waiting],
            )
            .await?;
        fixture.refuse(waiting).await?;
        let wait = fixture.wait_row(waiting).await?.expect("still waiting");
        assert_eq!(
            wait.attempts, 6,
            "an active wait keeps its backoff: {wait:?}"
        );

        let report = sweep_hosted_runtime_limit_waits(&fixture.state, &policy()).await?;
        assert_eq!(report.expired_jobs, 1, "{report:?}");
        let (status, outcome, error_message) = fixture.job_state(job_id).await?;
        assert_eq!(status, "failed");
        assert_eq!(outcome.as_deref(), Some("expired"));
        assert_eq!(error_message.as_deref(), Some(LIMIT_WAIT_EXPIRED_MESSAGE));
        Ok(())
    })
    .await
}

/// Only the planner can bind a managed slot to a group. The allocator
/// receives no binding and a later ensure cannot change the active group.
#[tokio::test]
async fn managed_spread_slots_keep_their_group_through_replay_and_reuse() -> anyhow::Result<()> {
    check_managed_worker_slots(2, &[(2, false), (1, false)], None).await
}

#[tokio::test]
async fn a_managed_worker_that_never_registered_can_retry_for_its_group() -> anyhow::Result<()> {
    check_managed_worker_slots(2, &[(2, false)], Some("launch_timeout")).await
}

#[tokio::test]
async fn a_managed_worker_requeued_after_a_lost_heartbeat_can_lease_its_group() -> anyhow::Result<()>
{
    check_managed_worker_slots(2, &[(2, false)], Some("heartbeat_timeout_recovery")).await
}

/// A stopped plan may have room for a second launch or only a capacity
/// wait. Neither should be requested once the first provider call returns.
#[tokio::test]
async fn a_stopped_parallel_plan_requests_no_more_worker_slots() -> anyhow::Result<()> {
    check_managed_worker_slots(3, &[(3, false), (3, true), (2, true)], None).await
}

async fn check_managed_worker_slots(
    slots: usize,
    cases: &[(i64, bool)],
    recovery: Option<&str>,
) -> anyhow::Result<()> {
    use crate::tests::{sql, sql_one, with_empty_keyed_tables};
    let route = crate::provider_identifiers::PROVIDER_ID_INSTAFY_CLOUD;
    for &(cap, stop) in cases {
        let replay = cap == 1;
        let mut f = setup("managed-spread", 1, 10).await?;
        crate::tests::with_shared_db_fixture(f.shared_db_fixture(), with_empty_keyed_tables(
            &["runtime_providers", "hosted_runtime_limit_waits"],
            |pool| async move {
                // Capture only the assertions about worker routing on the wire.
                f.pool = pool;
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
                let mut config = f.state.config.clone();
                config.runtime_providers[0].id = route.to_owned();
                config.runtime_providers[0].endpoint = Some(format!("http://{}", listener.local_addr()?));
                f.state = crate::tests::build_test_state(f.pool.clone(), config);
                let (p, parent, group) = (f.blocker_project_id, f.blocker_runtime_id, Uuid::new_v4());
                let db = f.pool.clone();
                let events = f.provider_events.clone();
                let launch = axum::routing::post(move |Json(body): Json<JsonValue>| {
                    let db = db.clone();
                    let events = events.clone();
                    async move {
                        let first = {
                            let mut events = events.lock().await;
                            events.push("launch");
                            events.len() == 1
                        };
                        let meta = &body["metadata"];
                        assert_eq!(meta["source"], "skill_multi_agent_plan");
                        assert!(meta.get("groupId").is_none() && meta.get("workerGroupId").is_none());
                        // Commit the last worker's cancellation before returning to the planner.
                        if first && stop {
                            sql(&db, "update agent_jobs set status='canceled', completed_at=now()
                                      where project_id=$1 and plan_group_id=$2 and status='queued'",
                                &[&p, &group]).await.unwrap();
                        }
                        Json(json!({"message":"runtime ensured"}))
                    }
                });
                let app = axum::Router::new().route("/runtime/ensure", launch);
                let _server = crate::tests::spawn_aborting(async move { axum::serve(listener, app).await });
                set_reclaim_balance(&f, 100_000).await?;
                sql(&f.pool, "update runtimes set provider=$2 where id=$1", &[&parent, &route]).await?;
                if !replay {
                    sql(&f.pool, "insert into org_resource_limits(org_id, max_active_hosted_runtimes)
                                  values ($1, $2)", &[&f.org_id, &cap]).await?;
                }
                if slots == 3 {
                    f.queue_job(p).await?; // Unrelated demand cannot keep this plan alive.
                }
                let request = crate::multi_agent_plan::request_test_worker_slot(&f.state, p, parent, group, slots, None);
                let job = tokio::time::timeout(std::time::Duration::from_secs(8), request).await??;
                if slots == 3 {
                    let status: String = sql_one(&f.pool, "select status from agent_jobs where id=$1", &[&job]).await?;
                    assert_eq!(status, if stop { "canceled" } else { "queued" });
                    assert_eq!(f.provider_events().await.len(), if stop { 1 } else { 2 });
                    assert!(f.wait_row(p).await?.is_none());
                    return Ok(());
                }
                if replay {
                    let wait = f.wait_row(p).await?.expect("second slot refused");
                    assert_eq!(wait.request_source, "server");
                    assert_eq!(wait.ensure_request["workerGroupId"], json!(group));
                    let meta = &wait.ensure_request["metadata"];
                    assert!(meta.get("groupId").is_none() && meta.get("workerGroupId").is_none());
                    // The parent left before the first sweep.
                    sql(&f.pool, "update runtime_leases set status='released', released_at=now()
                                  where id=$1", &[&f.blocker_lease_id]).await?;
                    sql(&f.pool, "update runtimes set status='stopped', active_lease_id=null,
                                  last_seen_at=null where id=$1", &[&parent]).await?;
                    // Another group's unpinned worker cannot use this slot.
                    let move_group = "update agent_jobs set plan_group_id=$2,
                        payload=jsonb_set(payload,'{metadata,multiAgentPlan,groupId}',to_jsonb($2::uuid))
                        where id=$1";
                    sql(&f.pool, move_group, &[&job, &Uuid::new_v4()]).await?;
                    f.make_due(p).await?;
                    assert_eq!(sweep_hosted_runtime_limit_waits(&f.state, &policy()).await?.launched, 0);
                    assert!(f.provider_events().await.is_empty());
                    assert!(!f.wait_row(p).await?.unwrap().claimed);
                    sql(&f.pool, move_group, &[&job, &group]).await?;
                    f.make_due(p).await?;
                    assert_eq!(sweep_hosted_runtime_limit_waits(&f.state, &policy()).await?.launched, 1);
                }
                assert!(f.wait_row(p).await?.is_none());
                let child: Uuid = sql_one(&f.pool,
                    "select id from runtimes where project_id=$1 and id<>$2 and active_lease_id is not null",
                    &[&p, &parent]).await?;
                if let Some(source) = recovery {
                    // The stop returns the old generation even after clearing its
                    // lease. The parent has also left, so only this slot can help.
                    let timed_out = {
                        let mut db = f.pool.get().await?;
                        let tx = db.transaction().await?;
                        let slot = crate::runtime::db::fetch_runtime_for_update(&tx, &child)
                            .await.map_err(|(status, _)| anyhow::anyhow!("slot: {status}"))?;
                        tx.rollback().await?;
                        slot
                    };
                    let prior = timed_out.active_lease_id.expect("accepted launch");
                    sql(&f.pool, "update runtime_leases set status='released', released_at=now()
                                  where id in ($1,$2)", &[&prior, &f.blocker_lease_id]).await?;
                    sql(&f.pool, "update runtimes set status='stopped', active_lease_id=null,
                                  last_seen_at=null where id in ($1,$2)", &[&child, &parent]).await?;
                    if source == "launch_timeout" {
                        let retry = crate::runtime::ensure::start_again_after_a_stop(
                            &f.state, &timed_out, source,
                        ).await;
                        wait_again_after_a_start_that_never_came_up(&f.state, p, &retry).await;
                        f.make_due(p).await?;
                        assert_eq!(sweep_hosted_runtime_limit_waits(&f.state, &policy()).await?.launched, 1);
                    } else {
                        crate::runtime::ensure::ensure_runtime_for_requeued_jobs(
                            &f.state, &timed_out, source,
                        ).await.map_err(|(status, _)| anyhow::anyhow!("requeue: {status}"))?;
                    }
                    assert_eq!(f.provider_events().await.len(), 2);
                    assert!(f.wait_row(p).await?.is_none());
                    let live: Uuid = sql_one(&f.pool, "select active_lease_id from runtimes where id=$1",
                        &[&child]).await?;
                    assert_ne!(live, prior);
                }
                let lease: Uuid = sql_one(&f.pool, "select active_lease_id from runtimes where id=$1",
                    &[&child]).await?;
                sql(&f.pool, "update runtime_leases set status='active', launched_at=now()
                              where id=$1", &[&lease]).await?;
                sql(&f.pool, "update runtimes set status='ready', last_seen_at=now() where id=$1",
                    &[&child]).await?;

                let other = Uuid::new_v4();
                let supplied = Some(json!({
                    "source":"skill_multi_agent_plan", "groupId":other, "workerGroupId":other
                }));
                let filtered = crate::runtime::managed::sanitize_managed_runtime_request_metadata(
                    route, supplied.clone(),
                ).unwrap().unwrap();
                assert!(filtered.get("groupId").is_none() && filtered.get("workerGroupId").is_none());
                for reuse in [false, true] {
                    if reuse {
                        let live = crate::runtime::ensure_runtime_for_automation(
                            &f.state, p, Some(route.to_string()), Some(child), None, None, supplied.clone(),
                        ).await.map_err(|(status, _)| anyhow::anyhow!("reuse: {status}"))?;
                        assert_eq!(live.lease_id, lease.to_string());
                    }
                    let recorded: Option<String> = sql_one(&f.pool,
                        "select metadata->>'groupId' from runtime_leases where id=$1", &[&lease]).await?;
                    assert_eq!(recorded, Some(group.to_string()));
                    let mut db = f.pool.get().await?;
                    let tx = db.transaction().await?;
                    let picked = crate::agent::lease_next_agent_job(
                        &tx, &p, Some(&child), 120, false, false, false, false, None, None, false,
                    ).await.map_err(|(status, _)| anyhow::anyhow!("selector: {status}"))?;
                    assert_eq!(picked.map(|j| j.id), Some(job));
                    tx.rollback().await?;
                }
                Ok(())
            },
        )).await?;
    }
    Ok(())
}

/// A continuation usually returns to its last machine. Another worker
/// allowed to spread can still justify asking for the same extra slot.
#[tokio::test]
async fn a_worker_pinned_to_its_parent_cannot_request_another_slot() -> anyhow::Result<()> {
    use crate::tests::sql;
    let f = setup("spread-pin", 1, 10).await?;
    crate::tests::with_shared_db_fixture(f.shared_db_fixture(), async {
        let p = f.blocker_project_id;
        let group = Uuid::new_v4();
        set_reclaim_balance(&f, 100_000).await?;
        for case in ["reuse", "placed", "spread"] {
            let job = f.queue_job(p).await?;
            let strategy = if case == "reuse" { "reuse" } else { "spread" };
            let mut payload = json!({"metadata":{
                "multiAgentPlan":{"groupId":group, "parentRuntimeId":f.blocker_runtime_id},
                "runtimeRouting":{"strategy":strategy}
            }});
            if case == "placed" {
                payload["required_runtime_id"] = json!(f.blocker_runtime_id);
            }
            sql(
                &f.pool,
                "update agent_jobs set target_runtime_id=$1, plan_group_id=$2,
                 agent_role='worker', payload=$3 where id=$4",
                &[&f.blocker_runtime_id, &group, &PgJson(payload), &job],
            )
            .await?;
            let result = crate::runtime::ensure_runtime_for_plan_worker(
                &f.state,
                p,
                PROVIDER_ID.to_owned(),
                Uuid::new_v4(),
                group,
                "Team worker 2".to_owned(),
                json!({"source":"skill_multi_agent_plan"}),
            )
            .await;
            if case != "spread" {
                assert!(matches!(result, Ok(None)), "{case}");
                assert!(f.wait_row(p).await?.is_none());
            } else {
                assert!(result.is_err());
                assert_eq!(
                    f.wait_row(p).await?.unwrap().ensure_request["workerGroupId"],
                    json!(group)
                );
            }
            assert_eq!(f.job_state(job).await?.0, "queued");
            assert!(f.provider_events().await.is_empty());
        }
        Ok(())
    })
    .await
}

/// A short team budget permanently excludes workers. The idle sweep
/// settles them. Their lead can still run or receive its own refusal.
#[tokio::test]
async fn workers_out_of_team_time_cannot_start_a_machine() -> anyhow::Result<()> {
    use crate::multi_agent_plan::request_test_worker_slot;
    use crate::tests::sql;
    let mut f = setup("spread-clock", 1, 10).await?;
    let mut config = f.state.config.clone();
    config.hosted_runtime_credit_burn_amount = 2;
    f.state = crate::tests::build_test_state(f.pool.clone(), config);
    crate::tests::with_shared_db_fixture(f.shared_db_fixture(), async {
        let p = f.blocker_project_id;
        let parent = f.blocker_runtime_id;
        let group = Uuid::new_v4();
        set_reclaim_balance(&f, 20).await?;
        // At capacity, only a worker with time left may create a wait.
        let short = request_test_worker_slot(&f.state, p, parent, group, 2, Some(120)).await?;
        assert!(f.wait_row(p).await?.is_none());
        let job = request_test_worker_slot(&f.state, p, parent, group, 2, Some(600)).await?;
        assert!(f.wait_row(p).await?.is_some());

        sql(&f.pool, "update runtime_leases set status='released',released_at=now() where id=$1",
            &[&f.blocker_lease_id]).await?;
        sql(&f.pool, "update runtimes set status='stopped',active_lease_id=null,last_seen_at=null where id=$1",
            &[&parent]).await?;
        sql(&f.pool, "update agent_jobs set payload=(select payload from agent_jobs where id=$2)
                      where id=$1", &[&job, &short]).await?;
        f.make_due(p).await?;
        let report = sweep_hosted_runtime_limit_waits(&f.state, &policy()).await?;
        assert_eq!(report.claimed, 0);
        assert!(f.provider_events().await.is_empty());

        // The column takes precedence over the original worker role in
        // the payload, exactly as in the lease selector.
        sql(&f.pool, "update agent_jobs set agent_role='lead_continuation' where id=$1",
            &[&job]).await?;
        set_reclaim_balance(&f, 1).await?;
        let report = sweep_hosted_runtime_limit_waits(&f.state, &policy()).await?;
        assert_eq!(report.refused_jobs, 1);
        assert_eq!(f.job_state(job).await?.0, "failed");
        assert_eq!(f.job_state(short).await?.0, "queued");
        assert!(f.provider_events().await.is_empty());
        Ok(())
    }).await
}

#[tokio::test]
async fn a_quarantined_generation_does_not_end_the_wait() -> anyhow::Result<()> {
    let fixture = setup("limit-wait-quarantined", 1, 10).await?;
    crate::tests::with_shared_db_fixture(fixture.shared_db_fixture(), async {
        let waiting = fixture.waiting();
        fixture.refuse(waiting).await?;
        let job_id = fixture.queue_job(waiting).await?;
        fixture.make_due(waiting).await?;
        // The space's own generation is stuck behind a failed provider
        // release: it holds a lease, but it will never run the job.
        let lease_id = Uuid::new_v4();
        let connection = fixture.pool.get().await?;
        connection
            .execute(
                "insert into runtime_leases (id, project_id, runtime_id, status)
                 select $1, project_id, id, 'cleanup_pending' from runtimes
                 where project_id = $2 and provider = $3",
                &[&lease_id, &waiting, &PROVIDER_ID],
            )
            .await?;
        connection
            .execute(
                "update runtimes set active_lease_id = $2 where project_id = $1 and provider = $3",
                &[&waiting, &lease_id, &PROVIDER_ID],
            )
            .await?;
        drop(connection);

        let report = sweep_hosted_runtime_limit_waits(&fixture.state, &policy()).await?;
        assert_eq!((report.attempted, report.launched), (1, 0), "{report:?}");
        let wait = fixture
            .wait_row(waiting)
            .await?
            .ok_or_else(|| anyhow::anyhow!("a quarantined generation is not a live runtime"))?;
        assert_eq!(wait.attempts, 1);
        assert!(!wait.claimed);
        assert_eq!(fixture.job_state(job_id).await?.0, "queued");
        Ok(())
    })
    .await
}

/// A message that never ran must not cost anything: giving up on it hands the
/// managed-AI reserve dispatch took for it back, exactly once.
#[tokio::test]
async fn giving_up_refunds_the_managed_ai_reserve_of_a_message_that_never_ran() -> anyhow::Result<()>
{
    use crate::tests_managed_ai_refund::{
        credit_balance, ledger_rows, prompt_metadata, run_row, seed_reserved_managed_ai_prompt,
    };
    use futures_util::FutureExt;

    let fixture = seed_reserved_managed_ai_prompt("limit-wait-refund")
        .await?
        .ok_or_else(|| {
            anyhow::anyhow!(
                "limit-wait-refund requires TEST_DATABASE_URL; run it through `pnpm test:controller`"
            )
        })?;
    let body = async {
        let connection = fixture.pool.get().await?;
        // The space waited out the window on the limit.
        connection
            .execute(
                "insert into hosted_runtime_limit_waits
                    (project_id, ensure_request, first_refused_at, last_refused_at,
                     next_attempt_at, last_error_code)
                 values ($1, '{}'::jsonb, now() - interval '31 minutes', now(),
                         now() + interval '1 hour', 'runtime_limit_reached')",
                &[&fixture.project_id],
            )
            .await?;
        connection
            .execute(
                "update agent_jobs set created_at = now() - interval '31 minutes' where id = $1",
                &[&fixture.job_id],
            )
            .await?;
        drop(connection);

        let _watch = fixture.state.events.watch_project(fixture.project_id);
        let mut events = fixture.state.events.subscribe();
        let report = sweep_hosted_runtime_limit_waits(&fixture.state, &policy()).await?;
        assert_eq!(
            (report.expired_jobs, report.attempted),
            (1, 0),
            "{report:?}"
        );
        assert_eq!(
            crate::tests::queued_credit_signals(&mut events, fixture.project_id),
            1,
            "the refund is signalled once the give-up commits"
        );

        let refund_key = format!("managed-ai-refund:{}", fixture.prompt_id);
        let refunds = ledger_rows(&fixture.pool, &fixture.project_id)
            .await?
            .into_iter()
            .filter(|(reason, delta, key)| {
                reason == "managed_ai_refund"
                    && *delta == fixture.burn_amount
                    && key.as_deref() == Some(refund_key.as_str())
            })
            .count();
        assert_eq!(refunds, 1);
        let restored = fixture.reserved_balance + fixture.burn_amount;
        assert_eq!(
            credit_balance(&fixture.pool, &fixture.org_id).await?,
            restored
        );
        assert_eq!(
            prompt_metadata(&fixture.pool, &fixture.prompt_id).await?["managedAiUsed"],
            json!(false)
        );
        let (run_status, _) = run_row(&fixture.pool, &fixture.run_id).await?;
        assert_eq!(run_status, "failed");

        // Nothing is left to give up on, and nothing is refunded twice.
        let report = sweep_hosted_runtime_limit_waits(&fixture.state, &policy()).await?;
        assert_eq!(report.expired_jobs, 0, "{report:?}");
        assert_eq!(
            credit_balance(&fixture.pool, &fixture.org_id).await?,
            restored
        );
        Ok(())
    };
    let outcome = std::panic::AssertUnwindSafe(body).catch_unwind().await;
    let cleanup = fixture.cleanup().await;
    match outcome {
        Ok(result) => result.and(cleanup),
        Err(panic) => std::panic::resume_unwind(panic),
    }
}

/// Count the idle tick's statements on the same connection that owns the
/// temporary table. Other tests may have live waits in the shared table.
#[tokio::test]
async fn an_idle_limit_wait_tick_needs_no_separate_prepares() -> anyhow::Result<()> {
    use crate::tests_round_trips::{counting_hop, pool_through, test_database_address, Tally};

    drop(crate::tests::require_origin_test_pool("limit wait round trips").await?);
    let tally = Arc::new(Tally::default());
    let hop = counting_hop(test_database_address().await?, tally.clone()).await?;
    let pool = pool_through(hop).await?;
    let mut tick = TickConnection::new(&pool);
    tick.client("limit wait test connection")
        .await?
        .batch_execute(
            "create temporary table hosted_runtime_limit_waits
             (like public.hosted_runtime_limit_waits including defaults)",
        )
        .await?;

    let policy = policy();
    tally.reset();
    assert_eq!(prune_finished_waits(&mut tick, &policy).await?, 0);
    assert!(claim_due_waits(&mut tick, &policy, 1, &[], &[])
        .await?
        .is_empty());
    assert_eq!(tally.named_parses(), 0, "idle tick prepared separately");
    Ok(())
}

/// A tick with no wait to prune or claim runs the prune and the claim on one
/// pool checkout, where each took its own.
#[tokio::test]
async fn an_idle_limit_wait_tick_takes_one_pool_checkout() -> anyhow::Result<()> {
    crate::tests::with_empty_tables(&["hosted_runtime_limit_waits"], |pool| async move {
        let state = crate::tests::build_test_state(
            pool.clone(),
            crate::tests::build_app_config(
                crate::tests::test_origin_private_key(),
                crate::tests::test_origin_public_key(),
                "limit-wait-idle-tick",
            ),
        );
        for tick in 1..=2 {
            let before = crate::tests::pool_gets(&pool);
            let report = sweep_hosted_runtime_limit_waits(&state, &policy()).await?;
            assert_eq!(report, LimitWaitSweepReport::default());
            assert_eq!(
                crate::tests::pool_gets(&pool) - before,
                1,
                "idle tick {tick} takes one checkout"
            );
        }
        Ok(())
    })
    .await
}

/// The retry must not hold a pool slot while the launch it replays waits on
/// the provider. The launch itself pins exactly one (its row guard across
/// `/runtime/ensure`, see `slow_provider_ensure_pins_at_most_one_pool_connection`),
/// so with two slots the rest of the controller must still get one.
#[tokio::test]
async fn a_retry_holds_no_pool_connection_while_the_provider_launches() -> anyhow::Result<()> {
    use tokio::sync::Notify;

    let fixture = setup("limit-wait-connection-hygiene", 1, 10).await?;
    crate::tests::with_shared_db_fixture(fixture.shared_db_fixture(), async {
        let waiting = fixture.waiting();
        fixture.refuse(waiting).await?;
        fixture.queue_job(waiting).await?;
        fixture.make_due(waiting).await?;
        fixture.set_blocker_idle_for(3_600).await?;

        let ensure_reached = Arc::new(Notify::new());
        let ensure_respond = Arc::new(Notify::new());
        let provider_app = axum::Router::new()
            .route(
                "/runtime/ensure",
                axum::routing::post({
                    let ensure_reached = ensure_reached.clone();
                    let ensure_respond = ensure_respond.clone();
                    move || {
                        let ensure_reached = ensure_reached.clone();
                        let ensure_respond = ensure_respond.clone();
                        async move {
                            ensure_reached.notify_one();
                            ensure_respond.notified().await;
                            Json(json!({ "message": "runtime ensured" }))
                        }
                    }
                }),
            )
            .route(
                "/runtime/release",
                axum::routing::post(|| async { StatusCode::NO_CONTENT }),
            );
        let provider_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let provider_address = provider_listener.local_addr()?;
        let _provider_server = crate::tests::spawn_aborting(async move {
            axum::serve(provider_listener, provider_app)
                .await
                .expect("serve slow limit wait provider");
        });

        let mut config = fixture.state.config.clone();
        for provider in &mut config.runtime_providers {
            provider.endpoint = Some(format!("http://{provider_address}"));
        }
        let pool = crate::tests::require_origin_test_pool_with_max_size(
            "limit wait connection hygiene test",
            2,
        )
        .await?;
        let state = crate::tests::build_test_state(pool.clone(), config);

        let sweep = crate::tests::spawn_aborting({
            let state = state.clone();
            async move { sweep_hosted_runtime_limit_waits(&state, &policy()).await }
        });
        tokio::time::timeout(Duration::from_secs(10), ensure_reached.notified())
            .await
            .expect("the retry never reached the provider");

        let probe = tokio::time::timeout(Duration::from_secs(2), pool.get())
            .await
            .expect("the retry kept a pool connection checked out across the provider launch")?;
        probe.query_one("select 1", &[]).await?;
        drop(probe);

        ensure_respond.notify_one();
        let report = tokio::time::timeout(Duration::from_secs(10), sweep)
            .await
            .expect("the retry did not finish after the provider answered")??;
        assert_eq!((report.attempted, report.launched), (1, 1), "{report:?}");
        assert!(fixture.has_launched_runtime(waiting).await?);
        Ok(())
    })
    .await
}

/// A private connection outside every pool, for a test that plays another
/// replica holding a lock mid-transaction. Dropping the client rolls back.
async fn raw_client() -> anyhow::Result<(tokio_postgres::Client, tokio::task::JoinHandle<()>)> {
    let url = std::env::var("TEST_DATABASE_URL")
        .context("this test requires TEST_DATABASE_URL; run it through `pnpm test:controller`")?;
    let (client, connection) = tokio_postgres::connect(&url, tokio_postgres::NoTls).await?;
    let driver = tokio::spawn(async move {
        let _ = connection.await;
    });
    Ok((client, driver))
}

async fn hosted_runtime_id(pool: &crate::config::PgPool, project_id: Uuid) -> anyhow::Result<Uuid> {
    Ok(pool
        .get()
        .await?
        .query_one(
            "select id from runtimes where project_id = $1 and provider = $2",
            &[&project_id, &PROVIDER_ID],
        )
        .await?
        .get("id"))
}

/// A heartbeating desktop in the space, private to `owner`.
async fn add_heartbeating_desktop(
    pool: &crate::config::PgPool,
    project_id: Uuid,
    owner: Uuid,
) -> anyhow::Result<Uuid> {
    let runtime_id = Uuid::new_v4();
    pool.get()
        .await?
        .execute(
            "insert into runtimes
                (id, project_id, provider, status, idle_ttl_seconds, last_seen_at, capabilities)
             values ($1, $2, 'self_hosted', 'ready', 600, now(), $3)",
            &[
                &runtime_id,
                &project_id,
                &json!({
                    "_instafySelfHostedAccess": {
                        "mode": "private",
                        "ownerUserId": owner.to_string(),
                    }
                }),
            ],
        )
        .await?;
    Ok(runtime_id)
}

/// A private machine never leases a platform AI job (an AI job whose target
/// has no credential), so it is not the live runner of one pinned to it. It
/// is for work it does lease there, such as its owner's terminal command.
#[tokio::test]
async fn a_desktop_is_not_the_live_runner_of_a_platform_job_pinned_to_it() -> anyhow::Result<()> {
    if std::env::var("TEST_DATABASE_URL").is_err() {
        eprintln!("skipping pinned platform live runner test: TEST_DATABASE_URL not set");
        return Ok(());
    }
    let (mut client, driver) = raw_client().await?;
    let transaction = client.transaction().await?;
    let project_id = Uuid::new_v4();
    let owner = Uuid::new_v4();
    let desktop = Uuid::new_v4();
    transaction
        .execute(
            "insert into projects (id, project_type, status) values ($1, 'customer', 'active')",
            &[&project_id],
        )
        .await?;
    transaction
        .execute(
            "insert into runtimes
                (id, project_id, provider, status, idle_ttl_seconds, last_seen_at, capabilities)
             values ($1, $2, 'self_hosted', 'ready', 600, now(), $3)",
            &[
                &desktop,
                &project_id,
                &json!({
                    "_instafySelfHostedAccess": {
                        "mode": "private",
                        "ownerUserId": owner.to_string(),
                    }
                }),
            ],
        )
        .await?;
    let platform_job = Uuid::new_v4();
    let terminal_job = Uuid::new_v4();
    for (job_id, intent) in [
        (platform_job, "feature"),
        (terminal_job, "terminal_command"),
    ] {
        transaction
            .execute(
                "insert into agent_jobs (id, project_id, status, intent, target_runtime_id, payload)
                 values ($1, $2, 'queued', $3, $4, jsonb_build_object('user_id', $5::text))",
                &[&job_id, &project_id, &intent, &desktop, &owner.to_string()],
            )
            .await?;
    }
    let live_runner_query = format!(
        "select {} as live from agent_jobs j where j.id = $1",
        job_has_live_runner("j")
    );
    let platform_live: bool = transaction
        .query_one(&live_runner_query, &[&platform_job])
        .await?
        .get("live");
    let terminal_live: bool = transaction
        .query_one(&live_runner_query, &[&terminal_job])
        .await?
        .get("live");
    transaction.rollback().await?;
    drop(client);
    let _ = driver.await;
    assert!(!platform_live, "the desktop never leases the platform job");
    assert!(
        terminal_live,
        "the desktop runs its owner's terminal command"
    );
    Ok(())
}

/// A local-engine turn (crate::claude_code_lane) has no credential either,
/// but it is no platform AI job: the person's own computer it is pinned to
/// leases it, so the limit wait never takes that computer for one that would
/// never run it.
#[tokio::test]
async fn a_desktop_is_the_live_runner_of_a_lane_turn_pinned_to_it() -> anyhow::Result<()> {
    if std::env::var("TEST_DATABASE_URL").is_err() {
        eprintln!("skipping pinned lane turn live runner test: TEST_DATABASE_URL not set");
        return Ok(());
    }
    let (mut client, driver) = raw_client().await?;
    let transaction = client.transaction().await?;
    let project_id = Uuid::new_v4();
    let owner = Uuid::new_v4();
    let desktop = Uuid::new_v4();
    transaction
        .execute(
            "insert into projects (id, project_type, status) values ($1, 'customer', 'active')",
            &[&project_id],
        )
        .await?;
    transaction
        .execute(
            "insert into runtimes
                (id, project_id, provider, status, idle_ttl_seconds, last_seen_at, capabilities)
             values ($1, $2, 'self_hosted', 'ready', 600, now(), $3)",
            &[
                &desktop,
                &project_id,
                &json!({
                    "_instafySelfHostedAccess": {
                        "mode": "private",
                        "ownerUserId": owner.to_string(),
                    },
                    "claudeCode": {
                        "version": 2,
                        "ready": true,
                        "logins": { Uuid::new_v4().to_string(): { "ready": true } },
                    },
                }),
            ],
        )
        .await?;
    let lane_turn = Uuid::new_v4();
    let platform_job = Uuid::new_v4();
    transaction
        .execute(
            "insert into agent_jobs (id, project_id, status, intent, target_runtime_id, payload,
                                     engine, trigger_received_at)
             values ($1, $2, 'queued', 'feature', $3, jsonb_build_object('user_id', $4::text),
                     'claude-code', now()),
                    ($5, $2, 'queued', 'feature', $3, jsonb_build_object('user_id', $4::text),
                     null, now())",
            &[
                &lane_turn,
                &project_id,
                &desktop,
                &owner.to_string(),
                &platform_job,
            ],
        )
        .await?;
    let live_runner_query = format!(
        "select {} as live from agent_jobs j where j.id = $1",
        job_has_live_runner("j")
    );
    let lane_live: bool = transaction
        .query_one(&live_runner_query, &[&lane_turn])
        .await?
        .get("live");
    let platform_live: bool = transaction
        .query_one(&live_runner_query, &[&platform_job])
        .await?
        .get("live");
    transaction.rollback().await?;
    drop(client);
    let _ = driver.await;
    assert!(lane_live, "the desktop leases its owner's lane turn");
    assert!(
        !platform_live,
        "the desktop still never leases a platform job"
    );
    Ok(())
}

/// A local-engine turn that waits, unpinned, for its person's own computer
/// (crate::claude_code_lane, docs/Local-Engine-Turns.md 11.7) is no work a
/// hosted machine would pick up: no limit wait counts it, claims its space for
/// it or fails it, however long it waits. An unpinned platform job beside it
/// still is such work.
#[tokio::test]
async fn a_waiting_lane_turn_is_no_work_a_limit_wait_covers() -> anyhow::Result<()> {
    if std::env::var("TEST_DATABASE_URL").is_err() {
        eprintln!("skipping waiting lane turn limit wait test: TEST_DATABASE_URL not set");
        return Ok(());
    }
    let (mut client, driver) = raw_client().await?;
    let transaction = client.transaction().await?;
    let project_id = Uuid::new_v4();
    transaction
        .execute(
            "insert into projects (id, project_type, status) values ($1, 'customer', 'active')",
            &[&project_id],
        )
        .await?;
    let lane_turn = Uuid::new_v4();
    let platform_job = Uuid::new_v4();
    transaction
        .execute(
            "insert into agent_jobs (id, project_id, status, intent, payload, engine,
                                     trigger_received_at, created_at)
             values ($1, $2, 'queued', 'feature', jsonb_build_object('user_id', $3::text),
                     'claude-code', now() - interval '3 days', now() - interval '3 days'),
                    ($4, $2, 'queued', 'feature', jsonb_build_object('user_id', $3::text),
                     null, now(), now())",
            &[
                &lane_turn,
                &project_id,
                &Uuid::new_v4().to_string(),
                &platform_job,
            ],
        )
        .await?;
    let waiting_query = format!(
        "select {} as waiting from agent_jobs j where j.id = $1",
        waiting_job_predicate("j", "j.project_id")
    );
    let lane_waiting: bool = transaction
        .query_one(&waiting_query, &[&lane_turn])
        .await?
        .get("waiting");
    let platform_waiting: bool = transaction
        .query_one(&waiting_query, &[&platform_job])
        .await?
        .get("waiting");
    transaction.rollback().await?;
    drop(client);
    let _ = driver.await;
    assert!(!lane_waiting, "a waiting lane turn is no hosted work");
    assert!(platform_waiting, "an unpinned platform job still is");
    Ok(())
}

/// A desktop that is up does not hold up a wait for work it would never run: a
/// job pinned to the space's hosted runtime, unpinned work of another user, or
/// its owner's platform AI job (no credential), which runs only on
/// Instafy-hosted runtimes. The retry and the give-up go on for those. Work
/// the desktop does run (unpinned, its owner's terminal command) holds both up
/// for as long as the desktop looks up. The wait is kept for when it goes to
/// sleep before it takes the work, and starts over then.
#[tokio::test]
async fn a_heartbeating_desktop_only_holds_up_a_wait_for_work_it_would_run() -> anyhow::Result<()> {
    let fixture = setup("limit-wait-desktop", 4, 10).await?;
    crate::tests::with_shared_db_fixture(fixture.shared_db_fixture(), async {
        let pinned_to_hosted = fixture.waiting_project_ids[0];
        let another_users_work = fixture.waiting_project_ids[1];
        let owners_work = fixture.waiting_project_ids[2];
        let owners_platform_work = fixture.waiting_project_ids[3];
        let owner = Uuid::new_v4();
        let someone_else = Uuid::new_v4();

        for project_id in &fixture.waiting_project_ids {
            fixture.refuse(*project_id).await?;
            add_heartbeating_desktop(&fixture.pool, *project_id, owner).await?;
        }
        let connection = fixture.pool.get().await?;
        let pinned_job = Uuid::new_v4();
        connection
            .execute(
                "insert into agent_jobs (id, project_id, status, payload, target_runtime_id)
                 values ($1, $2, 'queued', jsonb_build_object('user_id', $3::text), $4)",
                &[
                    &pinned_job,
                    &pinned_to_hosted,
                    &owner.to_string(),
                    &hosted_runtime_id(&fixture.pool, pinned_to_hosted).await?,
                ],
            )
            .await?;
        let others_job = Uuid::new_v4();
        let owners_job = Uuid::new_v4();
        let owners_platform_job = Uuid::new_v4();
        for (job_id, project_id, user_id, intent) in [
            (
                others_job,
                another_users_work,
                someone_else,
                "terminal_command",
            ),
            (owners_job, owners_work, owner, "terminal_command"),
            (owners_platform_job, owners_platform_work, owner, "feature"),
        ] {
            connection
                .execute(
                    "insert into agent_jobs (id, project_id, status, intent, payload)
                     values ($1, $2, 'queued', $4, jsonb_build_object('user_id', $3::text))",
                    &[&job_id, &project_id, &user_id.to_string(), &intent],
                )
                .await?;
        }
        drop(connection);
        for project_id in &fixture.waiting_project_ids {
            fixture.make_due(*project_id).await?;
        }
        // Asked for twice before the owner's desktop came up, so the next time
        // would be a while off.
        crate::tests::sql(
            &fixture.pool,
            "update hosted_runtime_limit_waits
             set attempts = 2, next_attempt_at = now() + interval '2 minutes'
             where project_id = $1",
            &[&owners_work],
        )
        .await?;

        let report = sweep_hosted_runtime_limit_waits(&fixture.state, &policy()).await?;
        assert_eq!(report.attempted, 3, "{report:?}");
        for project_id in [pinned_to_hosted, another_users_work, owners_platform_work] {
            let wait = fixture
                .wait_row(project_id)
                .await?
                .ok_or_else(|| anyhow::anyhow!("a desktop must not end this wait"))?;
            assert_eq!(wait.attempts, 1, "{wait:?}");
        }
        let wait = fixture
            .wait_row(owners_work)
            .await?
            .ok_or_else(|| anyhow::anyhow!("the desktop can go to sleep before it takes this"))?;
        assert_eq!(
            wait.attempts, 0,
            "the owner's desktop takes the owner's unpinned work: {wait:?}"
        );
        assert!(
            wait.next_attempt_in <= 0.0,
            "a hosted machine is asked for as soon as the desktop is asleep: {wait:?}"
        );
        sweep_hosted_runtime_limit_waits(&fixture.state, &policy()).await?;
        assert_eq!(
            fixture
                .wait_row(owners_work)
                .await?
                .map(|again| again.updated_at),
            Some(wait.updated_at),
            "a wait that has just started over is left as it is"
        );

        // Past the window, the give-up does not count the desktop either. The
        // owner has just sent work to one of these spaces as well.
        let connection = fixture.pool.get().await?;
        let owners_new_job = Uuid::new_v4();
        connection
            .execute(
                "insert into agent_jobs (id, project_id, status, intent, payload)
                 values ($1, $2, 'queued', 'terminal_command',
                         jsonb_build_object('user_id', $3::text))",
                &[&owners_new_job, &another_users_work, &owner.to_string()],
            )
            .await?;
        connection
            .execute(
                "update agent_jobs set created_at = now() - interval '31 minutes'
                 where id = any($1)",
                &[&vec![
                    pinned_job,
                    others_job,
                    owners_job,
                    owners_platform_job,
                ]],
            )
            .await?;
        connection
            .execute(
                "update hosted_runtime_limit_waits
                 set first_refused_at = now() - interval '31 minutes'
                 where project_id = any($1)",
                &[&fixture.waiting_project_ids],
            )
            .await?;
        drop(connection);
        let report = sweep_hosted_runtime_limit_waits(&fixture.state, &policy()).await?;
        assert_eq!(report.expired_jobs, 3, "{report:?}");
        assert_eq!(fixture.job_state(pinned_job).await?.0, "failed");
        assert_eq!(fixture.job_state(others_job).await?.0, "failed");
        assert_eq!(fixture.job_state(owners_platform_job).await?.0, "failed");
        for job_id in [owners_job, owners_new_job] {
            assert_eq!(
                fixture.job_state(job_id).await?.0,
                "queued",
                "work a live desktop runs is not given up on"
            );
        }
        assert!(
            fixture.wait_row(another_users_work).await?.is_some(),
            "giving up on the other user's work leaves the wait for the owner's"
        );

        // The desktop went to sleep before it took the work: a hosted machine
        // is asked for at once, and the work has the whole window for it.
        fixture
            .pool
            .get()
            .await?
            .execute(
                "update runtimes set last_seen_at = now() - interval '2 minutes'
                 where project_id = $1 and provider = 'self_hosted'",
                &[&owners_work],
            )
            .await?;
        let report = sweep_hosted_runtime_limit_waits(&fixture.state, &policy()).await?;
        assert_eq!(
            (report.attempted, report.expired_jobs),
            (1, 0),
            "{report:?}"
        );
        assert_eq!(fixture.job_state(owners_job).await?.0, "queued");
        let wait = fixture
            .wait_row(owners_work)
            .await?
            .ok_or_else(|| anyhow::anyhow!("the work waits for a hosted machine"))?;
        assert_eq!(wait.attempts, 1, "{wait:?}");
        Ok(())
    })
    .await
}

/// Work an idle-slot reclaim requeued waits on the limit like any other: the
/// older 15-minute requeued-job expiry leaves it to the limit wait, whose
/// give-up fails it after its own window and refunds the reserve of a job that
/// never ran.
#[tokio::test]
async fn requeued_work_in_a_waiting_space_is_given_up_by_the_limit_wait_and_refunded(
) -> anyhow::Result<()> {
    use crate::tests_managed_ai_refund::{
        credit_balance, ledger_rows, seed_reserved_managed_ai_prompt,
    };
    use futures_util::FutureExt;

    let fixture = seed_reserved_managed_ai_prompt("limit-wait-requeued-expiry")
        .await?
        .ok_or_else(|| {
            anyhow::anyhow!(
                "limit-wait-requeued-expiry requires TEST_DATABASE_URL; run it through `pnpm test:controller`"
            )
        })?;
    let body = async {
        let connection = fixture.pool.get().await?;
        // The reclaim stopped the space's machine and requeued the job 20
        // minutes ago; the space has waited on the limit since.
        connection
            .execute(
                "update runtimes set status = 'stopped' where project_id = $1",
                &[&fixture.project_id],
            )
            .await?;
        connection
            .execute(
                "update agent_jobs
                 set payload = payload || jsonb_build_object(
                       'requeuedAt', (now() - interval '20 minutes')::text,
                       'requeuedReason', 'runtime_limit_reclaim')
                 where id = $1",
                &[&fixture.job_id],
            )
            .await?;
        connection
            .execute(
                "insert into hosted_runtime_limit_waits
                    (project_id, ensure_request, first_refused_at, last_refused_at,
                     next_attempt_at, last_error_code)
                 values ($1, '{}'::jsonb, now() - interval '20 minutes', now(),
                         now() + interval '1 hour', 'runtime_limit_reached')",
                &[&fixture.project_id],
            )
            .await?;
        drop(connection);

        crate::runtime::sweeps::expire_stale_requeued_jobs(
            &fixture.state,
            &mut crate::background_loops::TickConnection::new(&fixture.state.pool),
        )
        .await?;
        let job_status: String = fixture
            .pool
            .get()
            .await?
            .query_one(
                "select status from agent_jobs where id = $1",
                &[&fixture.job_id],
            )
            .await?
            .get("status");
        assert_eq!(
            job_status, "queued",
            "the requeued-job expiry leaves a space waiting on the limit alone"
        );

        let connection = fixture.pool.get().await?;
        connection
            .execute(
                "update agent_jobs
                 set payload = payload || jsonb_build_object(
                       'requeuedAt', (now() - interval '31 minutes')::text)
                 where id = $1",
                &[&fixture.job_id],
            )
            .await?;
        connection
            .execute(
                "update hosted_runtime_limit_waits
                 set first_refused_at = now() - interval '31 minutes'
                 where project_id = $1",
                &[&fixture.project_id],
            )
            .await?;
        drop(connection);
        let report = sweep_hosted_runtime_limit_waits(&fixture.state, &policy()).await?;
        assert_eq!(report.expired_jobs, 1, "{report:?}");
        let row = fixture
            .pool
            .get()
            .await?
            .query_one(
                "select status, error_message from agent_jobs where id = $1",
                &[&fixture.job_id],
            )
            .await?;
        assert_eq!(row.get::<_, String>("status"), "failed");
        assert_eq!(
            row.get::<_, Option<String>>("error_message").as_deref(),
            Some(LIMIT_WAIT_EXPIRED_MESSAGE)
        );
        let refund_key = format!("managed-ai-refund:{}", fixture.prompt_id);
        let refunds = ledger_rows(&fixture.pool, &fixture.project_id)
            .await?
            .into_iter()
            .filter(|(reason, delta, key)| {
                reason == "managed_ai_refund"
                    && *delta == fixture.burn_amount
                    && key.as_deref() == Some(refund_key.as_str())
            })
            .count();
        assert_eq!(refunds, 1, "a job that never ran gets its reserve back");
        assert_eq!(
            credit_balance(&fixture.pool, &fixture.org_id).await?,
            fixture.reserved_balance + fixture.burn_amount
        );
        Ok(())
    };
    let outcome = std::panic::AssertUnwindSafe(body).catch_unwind().await;
    let cleanup = fixture.cleanup().await;
    match outcome {
        Ok(result) => result.and(cleanup),
        Err(panic) => std::panic::resume_unwind(panic),
    }
}

/// The requeued-job expiry leaves to a space's limit wait only the work that
/// wait covers. Requeued work pinned to the space's desktop, which the wait
/// never retries or gives up on, still expires after 15 minutes while the
/// space waits on the limit for its hosted work.
#[tokio::test]
async fn requeued_work_the_limit_wait_does_not_cover_still_expires() -> anyhow::Result<()> {
    let fixture = setup("limit-wait-requeued-pinned-elsewhere", 1, 10).await?;
    crate::tests::with_shared_db_fixture(fixture.shared_db_fixture(), async {
        let waiting = fixture.waiting();
        fixture.refuse(waiting).await?;
        let hosted_runtime = hosted_runtime_id(&fixture.pool, waiting).await?;
        let desktop_runtime = Uuid::new_v4();
        let connection = fixture.pool.get().await?;
        // Every machine of the space is down: the hosted one was reclaimed
        // and the desktop is offline.
        connection
            .execute(
                "update runtimes set status = 'stopped' where project_id = $1",
                &[&waiting],
            )
            .await?;
        connection
            .execute(
                "insert into runtimes (id, project_id, provider, status, idle_ttl_seconds)
                 values ($1, $2, 'self_hosted', 'offline', 600)",
                &[&desktop_runtime, &waiting],
            )
            .await?;
        let (unpinned, pinned_to_hosted, pinned_to_desktop) =
            (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        for (job_id, target) in [
            (unpinned, None),
            (pinned_to_hosted, Some(hosted_runtime)),
            (pinned_to_desktop, Some(desktop_runtime)),
        ] {
            connection
                .execute(
                    "insert into agent_jobs (id, project_id, status, payload, target_runtime_id)
                     values ($1, $2, 'queued',
                             jsonb_build_object(
                               'requeuedAt', (now() - interval '20 minutes')::text,
                               'requeuedReason', 'runtime_limit_reclaim'),
                             $3)",
                    &[&job_id, &waiting, &target],
                )
                .await?;
        }
        drop(connection);

        crate::runtime::sweeps::expire_stale_requeued_jobs(
            &fixture.state,
            &mut crate::background_loops::TickConnection::new(&fixture.state.pool),
        )
        .await?;
        let (status, outcome, error_message) = fixture.job_state(pinned_to_desktop).await?;
        assert_eq!(
            status, "failed",
            "work the limit wait never settles must not wait on it"
        );
        assert_eq!(outcome.as_deref(), Some("expired"));
        let error_message = error_message.unwrap_or_default();
        assert!(
            error_message.starts_with("This run was interrupted"),
            "{error_message}"
        );
        for job_id in [unpinned, pinned_to_hosted] {
            assert_eq!(
                fixture.job_state(job_id).await?.0,
                "queued",
                "work the limit wait covers is left to its give-up"
            );
        }
        Ok(())
    })
    .await
}

/// Two replicas launching for two spaces of one organization at once must not
/// both take its last hosted slot. Replica A has counted a free slot and
/// inserted its lease but not committed; replica B's ensure has to wait for
/// that decision and then sees the slot taken.
#[tokio::test]
async fn the_organization_limit_admits_one_launch_at_a_time_across_replicas() -> anyhow::Result<()>
{
    let fixture = setup("limit-wait-admission-lock", 2, 10).await?;
    crate::tests::with_shared_db_fixture(fixture.shared_db_fixture(), async {
        let (first, second) = (
            fixture.waiting_project_ids[0],
            fixture.waiting_project_ids[1],
        );
        // The blocker's machine is gone: one slot is free.
        let connection = fixture.pool.get().await?;
        connection
            .execute(
                "update runtime_leases set released_at = now(), status = 'released'
                 where id = $1",
                &[&fixture.blocker_lease_id],
            )
            .await?;
        connection
            .execute(
                "update runtimes set status = 'stopped', active_lease_id = null where id = $1",
                &[&fixture.blocker_runtime_id],
            )
            .await?;
        drop(connection);

        let first_runtime = hosted_runtime_id(&fixture.pool, first).await?;
        let (replica_a, _driver) = raw_client().await?;
        replica_a.batch_execute("begin").await?;
        replica_a
            .query_one(
                "select pg_advisory_xact_lock(hashtextextended($1, 0))",
                &[&crate::runtime::ensure::hosted_runtime_admission_lock_key(
                    &fixture.org_id,
                )],
            )
            .await?;
        let lease_id = Uuid::new_v4();
        replica_a
            .execute(
                "insert into runtime_leases (id, project_id, runtime_id, status, launched_at)
                 values ($1, $2, $3, 'active', now())",
                &[&lease_id, &first, &first_runtime],
            )
            .await?;
        replica_a
            .execute(
                "update runtimes set status = 'ready', active_lease_id = $2 where id = $1",
                &[&first_runtime, &lease_id],
            )
            .await?;

        let replica_b = crate::tests::spawn_aborting({
            let state = fixture.state.clone();
            async move {
                ensure_runtime_launch_recording_limit_wait(
                    &state,
                    LimitWaitSource::User,
                    second,
                    None,
                    PROVIDER_ID.to_string(),
                    600,
                    Some(HOSTED_DISPLAY_NAME.to_string()),
                    None,
                    RuntimeLeaseScope::Exclusive,
                    OriginEnsureOptions::new(None, None, None),
                    ReusedLeaseMetadata::Requested,
                    StalledLaunch::Reuse,
                )
                .await
            }
        });
        tokio::time::sleep(Duration::from_millis(1_500)).await;
        assert!(
            !replica_b.is_finished(),
            "replica B decided on the organization limit while replica A's admission was open"
        );

        replica_a.batch_execute("commit").await?;
        let result = tokio::time::timeout(Duration::from_secs(20), replica_b)
            .await
            .expect("replica B never finished after replica A committed")?;
        let error = result
            .err()
            .ok_or_else(|| anyhow::anyhow!("replica B launched past the organization limit"))?;
        assert!(
            is_runtime_limit_refusal(&error),
            "expected runtime_limit_reached, got {} {:?}",
            error.0,
            error.1 .0.code
        );
        assert!(fixture.provider_events().await.is_empty());
        assert!(!fixture.has_launched_runtime(second).await?);
        Ok(())
    })
    .await
}

/// Whether another connection could take `org_id`'s admission lock now.
async fn admission_lock_is_free(org_id: Uuid) -> anyhow::Result<bool> {
    let (client, driver) = raw_client().await?;
    client.batch_execute("begin").await?;
    let free: bool = client
        .query_one(
            "select pg_try_advisory_xact_lock(hashtextextended($1, 0)) as free",
            &[&crate::runtime::ensure::hosted_runtime_admission_lock_key(
                &org_id,
            )],
        )
        .await?
        .get("free");
    client.batch_execute("rollback").await?;
    drop(client);
    driver.abort();
    Ok(free)
}

/// The organization's admission lock covers database work only. While the
/// provider stops the machine a reclaim takes the slot from, and while it
/// launches the waiting space's machine, any other replica can take it: held
/// across either call, one slow provider would stall every launch in the
/// organization.
#[tokio::test]
async fn the_admission_lock_is_free_while_the_provider_releases_and_launches() -> anyhow::Result<()>
{
    use tokio::sync::Notify;

    // The blocker has been idle for an hour, so the ensure reclaims its slot.
    let fixture = setup("limit-wait-admission-lock-scope", 1, 3_600).await?;
    crate::tests::with_shared_db_fixture(fixture.shared_db_fixture(), async {
        let waiting = fixture.waiting();
        let (entered_tx, mut entered_rx) = tokio::sync::mpsc::unbounded_channel::<&'static str>();
        let release_gate = Arc::new(Notify::new());
        let launch_gate = Arc::new(Notify::new());
        let provider_app = axum::Router::new()
            .route(
                "/runtime/ensure",
                axum::routing::post({
                    let entered = entered_tx.clone();
                    let gate = launch_gate.clone();
                    move || {
                        let entered = entered.clone();
                        let gate = gate.clone();
                        async move {
                            let _ = entered.send("launch");
                            gate.notified().await;
                            Json(json!({ "message": "runtime ensured" }))
                        }
                    }
                }),
            )
            .route(
                "/runtime/release",
                axum::routing::post({
                    let entered = entered_tx.clone();
                    let gate = release_gate.clone();
                    move || {
                        let entered = entered.clone();
                        let gate = gate.clone();
                        async move {
                            let _ = entered.send("release");
                            gate.notified().await;
                            StatusCode::NO_CONTENT
                        }
                    }
                }),
            );
        let provider_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let provider_address = provider_listener.local_addr()?;
        let _provider_server = crate::tests::spawn_aborting(async move {
            axum::serve(provider_listener, provider_app)
                .await
                .expect("serve gated limit wait provider");
        });
        let mut config = fixture.state.config.clone();
        for provider in &mut config.runtime_providers {
            provider.endpoint = Some(format!("http://{provider_address}"));
        }
        let state = crate::tests::build_test_state(fixture.pool.clone(), config);
        assert!(admission_lock_is_free(fixture.org_id).await?);

        let ensure = crate::tests::spawn_aborting({
            let state = state.clone();
            async move {
                ensure_runtime_launch_recording_limit_wait(
                    &state,
                    LimitWaitSource::User,
                    waiting,
                    None,
                    PROVIDER_ID.to_string(),
                    600,
                    Some(HOSTED_DISPLAY_NAME.to_string()),
                    None,
                    RuntimeLeaseScope::Exclusive,
                    OriginEnsureOptions::new(None, None, None),
                    ReusedLeaseMetadata::Requested,
                    StalledLaunch::Reuse,
                )
                .await
            }
        });
        for (call, gate) in [("release", &release_gate), ("launch", &launch_gate)] {
            let entered = tokio::time::timeout(Duration::from_secs(20), entered_rx.recv())
                .await
                .map_err(|_| anyhow::anyhow!("the ensure never reached the provider {call}"))?;
            assert_eq!(entered, Some(call));
            assert!(
                admission_lock_is_free(fixture.org_id).await?,
                "the admission lock was held across the provider {call}"
            );
            gate.notify_one();
        }
        tokio::time::timeout(Duration::from_secs(20), ensure)
            .await
            .map_err(|_| anyhow::anyhow!("the ensure never finished after the provider answered"))??
            .map_err(|(status, Json(error))| anyhow::anyhow!("{status}: {}", error.message))?;
        assert_eq!(fixture.blocker_status().await?, "stopped");
        assert!(fixture.has_launched_runtime(waiting).await?);
        assert!(admission_lock_is_free(fixture.org_id).await?);
        Ok(())
    })
    .await
}

/// A row another replica is in the middle of claiming is skipped, not
/// waited on: the claim takes every other due space at once.
#[tokio::test]
async fn a_claim_skips_a_row_another_replica_is_claiming() -> anyhow::Result<()> {
    let fixture = setup("limit-wait-skip-locked", 8, 10).await?;
    crate::tests::with_shared_db_fixture(fixture.shared_db_fixture(), async {
        for project_id in &fixture.waiting_project_ids {
            fixture.refuse(*project_id).await?;
            fixture.queue_job(*project_id).await?;
            fixture.make_due(*project_id).await?;
        }
        let (other_replica, _driver) = raw_client().await?;
        other_replica.batch_execute("begin").await?;
        other_replica
            .query_one(
                "select project_id from hosted_runtime_limit_waits
                 where project_id = $1 for update",
                &[&fixture.waiting_project_ids[0]],
            )
            .await?;
        let claimed = tokio::time::timeout(
            Duration::from_secs(5),
            claim_due_waits(
                &mut TickConnection::new(&fixture.state.pool),
                &policy(),
                8,
                &[],
                &[],
            ),
        )
        .await
        .expect("a claim waited on a row another replica was claiming")?;
        let claimed: std::collections::BTreeSet<Uuid> =
            claimed.iter().map(|claim| claim.project_id).collect();
        assert_eq!(claimed.len(), 7);
        assert!(!claimed.contains(&fixture.waiting_project_ids[0]));
        other_replica.batch_execute("rollback").await?;
        Ok(())
    })
    .await
}

/// Several replicas claiming at the same moment, each on its own pool, never
/// share a space: every due wait goes to exactly one of them.
#[tokio::test]
async fn concurrent_claims_from_several_replicas_never_share_a_space() -> anyhow::Result<()> {
    const REPLICAS: usize = 4;
    const ROUNDS: usize = 12;
    let fixture = setup("limit-wait-concurrent-claims", 8, 10).await?;
    crate::tests::with_shared_db_fixture(fixture.shared_db_fixture(), async {
        for project_id in &fixture.waiting_project_ids {
            fixture.refuse(*project_id).await?;
            fixture.queue_job(*project_id).await?;
            fixture.make_due(*project_id).await?;
        }
        let expected: std::collections::BTreeSet<Uuid> =
            fixture.waiting_project_ids.iter().copied().collect();

        let mut replicas = Vec::new();
        for index in 0..REPLICAS {
            replicas.push(crate::tests::build_test_state(
                crate::tests::require_origin_test_pool(&format!("limit-wait-replica-{index}"))
                    .await?,
                fixture.state.config.clone(),
            ));
        }
        for round in 0..ROUNDS {
            fixture
                .pool
                .get()
                .await?
                .execute(
                    "update hosted_runtime_limit_waits set claimed_until = null
                     where project_id = any($1)",
                    &[&fixture.waiting_project_ids],
                )
                .await?;
            let barrier = Arc::new(tokio::sync::Barrier::new(REPLICAS));
            let mut tasks = Vec::new();
            for replica in &replicas {
                let replica = replica.clone();
                let barrier = barrier.clone();
                tasks.push(crate::tests::spawn_aborting(async move {
                    barrier.wait().await;
                    claim_due_waits(
                        &mut TickConnection::new(&replica.pool),
                        &policy(),
                        8,
                        &[],
                        &[],
                    )
                    .await
                }));
            }
            let mut all = Vec::new();
            for task in tasks {
                all.extend(task.await??.into_iter().map(|claim| claim.project_id));
            }
            let unique: std::collections::BTreeSet<Uuid> = all.iter().copied().collect();
            assert_eq!(
                unique.len(),
                all.len(),
                "round {round}: a space was claimed by two replicas: {all:?}"
            );
            assert_eq!(
                unique, expected,
                "round {round}: every due space is claimed once"
            );
        }
        Ok(())
    })
    .await
}

/// The give-up and a launch can race: a machine for the space lands after the
/// sweep claimed it for the give-up. Work that machine now runs is not failed.
#[tokio::test]
async fn a_give_up_leaves_work_a_launch_just_took_over() -> anyhow::Result<()> {
    let fixture = setup("limit-wait-give-up-race", 1, 10).await?;
    crate::tests::with_shared_db_fixture(fixture.shared_db_fixture(), async {
        let waiting = fixture.waiting();
        fixture.refuse(waiting).await?;
        let job_id = fixture.queue_job(waiting).await?;
        let connection = fixture.pool.get().await?;
        connection
            .execute(
                "update agent_jobs set created_at = now() - interval '31 minutes' where id = $1",
                &[&job_id],
            )
            .await?;
        connection
            .execute(
                "update hosted_runtime_limit_waits
                 set first_refused_at = now() - interval '31 minutes'
                 where project_id = $1",
                &[&waiting],
            )
            .await?;
        drop(connection);

        let claim = claim_due_waits(
            &mut TickConnection::new(&fixture.state.pool),
            &policy(),
            1,
            &[],
            &[],
        )
        .await?
        .into_iter()
        .next()
        .ok_or_else(|| anyhow::anyhow!("the overdue space should be claimed"))?;

        // The user's own ensure got a machine for the space in the meantime.
        let runtime_id = hosted_runtime_id(&fixture.pool, waiting).await?;
        let lease_id = Uuid::new_v4();
        let connection = fixture.pool.get().await?;
        connection
            .execute(
                "insert into runtime_leases (id, project_id, runtime_id, status)
                 values ($1, $2, $3, 'launching')",
                &[&lease_id, &waiting, &runtime_id],
            )
            .await?;
        connection
            .execute(
                "update runtimes set active_lease_id = $2 where id = $1",
                &[&runtime_id, &lease_id],
            )
            .await?;
        drop(connection);

        let mut report = LimitWaitSweepReport::default();
        process_claimed_wait(&fixture.state, &policy(), claim, &mut report).await?;
        assert_eq!(
            (report.expired_jobs, report.attempted, report.finished_waits),
            (0, 0, 1),
            "{report:?}"
        );
        assert_eq!(fixture.job_state(job_id).await?.0, "queued");
        assert!(fixture.wait_row(waiting).await?.is_none());
        Ok(())
    })
    .await
}

/// A tick that gives up on a space's only job must not then launch a machine
/// for it, even when a retry was due: with nothing left to run, a launch (and
/// the reclaim of someone else's idle machine it would bring) is waste.
#[tokio::test]
async fn a_give_up_and_a_due_retry_in_one_tick_launch_nothing() -> anyhow::Result<()> {
    let fixture = setup("limit-wait-give-up-and-retry", 1, 10).await?;
    crate::tests::with_shared_db_fixture(fixture.shared_db_fixture(), async {
        let waiting = fixture.waiting();
        fixture.refuse(waiting).await?;
        let job_id = fixture.queue_job(waiting).await?;
        // The blocker's owner has walked away since, so any ensure now would
        // reclaim it.
        fixture.set_blocker_idle_for(3_600).await?;
        let connection = fixture.pool.get().await?;
        connection
            .execute(
                "update agent_jobs set created_at = now() - interval '31 minutes' where id = $1",
                &[&job_id],
            )
            .await?;
        connection
            .execute(
                "update hosted_runtime_limit_waits
                 set first_refused_at = now() - interval '31 minutes'
                 where project_id = $1",
                &[&waiting],
            )
            .await?;
        drop(connection);
        fixture.make_due(waiting).await?;

        let report = sweep_hosted_runtime_limit_waits(&fixture.state, &policy()).await?;
        assert_eq!(
            (report.claimed, report.expired_jobs, report.attempted),
            (1, 1, 0),
            "{report:?}"
        );
        assert_eq!(fixture.job_state(job_id).await?.0, "failed");
        assert_eq!(fixture.blocker_status().await?, "ready");
        assert!(fixture.provider_events().await.is_empty());
        assert!(!fixture.has_launched_runtime(waiting).await?);
        Ok(())
    })
    .await
}

/// The studio's own ensure, over HTTP with a user session, is recorded as the
/// user's request, so a later server-initiated refusal never replaces it.
#[tokio::test]
async fn a_user_session_ensure_over_http_records_the_users_request() -> anyhow::Result<()> {
    use axum::body::{to_bytes, Body};
    use axum::http::Request;
    use futures_util::FutureExt;
    use tower::ServiceExt;

    let fixture = setup("limit-wait-http-user", 1, 10).await?;
    let user_id = Uuid::new_v4();
    crate::tests::ensure_test_user(&fixture.pool, &user_id).await?;
    let body = crate::tests::with_shared_db_fixture(fixture.shared_db_fixture(), async {
        let waiting = fixture.waiting();
        fixture
            .pool
            .get()
            .await?
            .execute(
                "insert into org_memberships (org_id, user_id, role) values ($1, $2, 'owner')",
                &[&fixture.org_id, &user_id],
            )
            .await?;
        let token = crate::auth::issue_controller_token(&fixture.state.config, &user_id)
            .map_err(|(status, Json(error))| anyhow::anyhow!("{status}: {}", error.message))?
            .token;
        let app = crate::runtime::router().with_state(fixture.state.clone());
        let response = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/runtime/ensure")
                    .header("authorization", format!("Bearer {token}"))
                    .header("content-type", "application/json")
                    .body(Body::from(
                        json!({
                            "project_id": waiting.to_string(),
                            "provider": PROVIDER_ID,
                            "displayName": HOSTED_DISPLAY_NAME,
                            "metadata": { "source": "studio", "sizeId": "boost" },
                            "scope": "exclusive",
                            "originMode": "hosted",
                            "originProtocols": ["http"],
                        })
                        .to_string(),
                    ))?,
            )
            .await?;
        let status = response.status();
        let body: JsonValue =
            serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await?)?;
        assert_eq!(status, StatusCode::PAYMENT_REQUIRED, "{body}");
        assert_eq!(body["code"], json!(RUNTIME_LIMIT_REACHED_CODE), "{body}");

        let wait = fixture
            .wait_row(waiting)
            .await?
            .ok_or_else(|| anyhow::anyhow!("the refusal should have recorded a wait"))?;
        assert_eq!(wait.request_source, "user");
        assert_eq!(wait.ensure_request["metadata"]["sizeId"], json!("boost"));
        Ok(())
    });
    let outcome = std::panic::AssertUnwindSafe(body).catch_unwind().await;
    let cleanup = async {
        fixture
            .pool
            .get()
            .await?
            .execute("delete from auth.users where id = $1", &[&user_id])
            .await?;
        anyhow::Ok(())
    }
    .await;
    match outcome {
        Ok(result) => result.and(cleanup),
        Err(panic) => std::panic::resume_unwind(panic),
    }
}

/// Spaces holding a job past the give-up window are claimed before plain
/// retries, and within a tick an organization that was just served goes after
/// the others, however early its next space is due.
#[tokio::test]
async fn give_ups_come_first_and_organizations_take_turns() -> anyhow::Result<()> {
    let fixture = setup("limit-wait-fairness", 3, 10).await?;
    let other_org = Uuid::new_v4();
    let other_space = Uuid::new_v4();
    let mut cleanup = fixture.shared_db_fixture();
    cleanup.organizations.push(other_org);
    cleanup.projects.push(other_space);
    crate::tests::with_shared_db_fixture(cleanup, async {
        let connection = fixture.pool.get().await?;
        connection
            .execute(
                "insert into organizations (id, slug, name) values ($1, $2, 'Limit wait other')",
                &[&other_org, &format!("limit-wait-other-{other_org}")],
            )
            .await?;
        connection
            .execute(
                "insert into projects (id, org_id, project_type, status)
                 values ($1, $2, 'customer', 'active')",
                &[&other_space, &other_org],
            )
            .await?;
        drop(connection);
        let [early, later, overdue] = [
            fixture.waiting_project_ids[0],
            fixture.waiting_project_ids[1],
            fixture.waiting_project_ids[2],
        ];
        for project_id in [early, later, overdue] {
            fixture.refuse(project_id).await?;
        }
        let overdue_job = fixture.queue_job(overdue).await?;
        for project_id in [early, later, other_space] {
            fixture.queue_job(project_id).await?;
        }
        let connection = fixture.pool.get().await?;
        connection
            .execute(
                "insert into hosted_runtime_limit_waits
                    (project_id, ensure_request, first_refused_at, last_refused_at,
                     next_attempt_at, last_error_code)
                 values ($1, '{}'::jsonb, now(), now(), now() - interval '1 minute',
                         'runtime_limit_reached')",
                &[&other_space],
            )
            .await?;
        // `early` and `later` are due long before the other organization's
        // space; `overdue` is not due for a retry at all, but its job has
        // waited out the window.
        connection
            .execute(
                "update hosted_runtime_limit_waits
                 set next_attempt_at = now() - interval '10 minutes'
                 where project_id = any($1)",
                &[&vec![early, later]],
            )
            .await?;
        connection
            .execute(
                "update agent_jobs set created_at = now() - interval '31 minutes' where id = $1",
                &[&overdue_job],
            )
            .await?;
        connection
            .execute(
                "update hosted_runtime_limit_waits
                 set first_refused_at = now() - interval '31 minutes',
                     next_attempt_at = now() + interval '1 hour'
                 where project_id = $1",
                &[&overdue],
            )
            .await?;
        drop(connection);

        let order = [
            claim_due_waits(
                &mut TickConnection::new(&fixture.state.pool),
                &policy(),
                1,
                &[],
                &[],
            )
            .await?,
            claim_due_waits(
                &mut TickConnection::new(&fixture.state.pool),
                &policy(),
                1,
                &[overdue],
                &[fixture.org_id],
            )
            .await?,
        ];
        let order: Vec<Uuid> = order
            .iter()
            .map(|claims| claims.first().map(|claim| claim.project_id))
            .collect::<Option<_>>()
            .ok_or_else(|| anyhow::anyhow!("every pick should claim a space"))?;
        assert_eq!(
            order,
            vec![overdue, other_space],
            "the give-up first, then the organization not yet served"
        );
        Ok(())
    })
    .await
}

/// A controller whose claim lapsed mid-attempt cannot release, back off or
/// finish the claim another controller has taken since.
#[tokio::test]
async fn a_lapsed_claim_cannot_touch_the_claim_that_replaced_it() -> anyhow::Result<()> {
    let fixture = setup("limit-wait-claim-token", 1, 10).await?;
    crate::tests::with_shared_db_fixture(fixture.shared_db_fixture(), async {
        let waiting = fixture.waiting();
        fixture.refuse(waiting).await?;
        let job = fixture.queue_job(waiting).await?;
        fixture.make_due(waiting).await?;

        let mut lapsed = claim_due_waits(
            &mut TickConnection::new(&fixture.state.pool),
            &policy(),
            1,
            &[],
            &[],
        )
        .await?
        .into_iter()
        .next()
        .ok_or_else(|| anyhow::anyhow!("the due space should be claimed"))?;
        fixture
            .pool
            .get()
            .await?
            .execute(
                "update hosted_runtime_limit_waits
                 set claimed_until = claimed_until - interval '1 hour'
                 where project_id = $1",
                &[&waiting],
            )
            .await?;
        let lapsed_token: DateTime<Utc> = fixture
            .pool
            .get()
            .await?
            .query_one(
                "select claimed_until from hosted_runtime_limit_waits where project_id = $1",
                &[&waiting],
            )
            .await?
            .get("claimed_until");
        let current = claim_due_waits(
            &mut TickConnection::new(&fixture.state.pool),
            &policy(),
            1,
            &[],
            &[],
        )
        .await?
        .into_iter()
        .next()
        .ok_or_else(|| anyhow::anyhow!("a lapsed claim is claimable again"))?;
        assert!(current.claim_token > lapsed_token);

        // Moving the lease back an hour stood in for an hour passing.
        // Neither a final refusal nor a retry from the old controller can
        // settle this work or back off the new controller's claim.
        lapsed.claim_token = lapsed_token;
        let mut report = LimitWaitSweepReport::default();
        refuse_waiting_jobs(
            &fixture.state,
            &policy(),
            &lapsed,
            LIMIT_WAIT_REFUSED_FALLBACK_MESSAGE,
            &mut report,
        )
        .await?;
        assert_eq!((report.refused_jobs, report.finished_waits), (0, 0));
        assert_eq!(fixture.job_state(job).await?.0, "queued");
        process_claimed_wait(&fixture.state, &policy(), lapsed, &mut report).await?;
        assert_eq!((report.attempted, report.launched), (1, 0), "{report:?}");
        assert!(fixture.provider_events().await.is_empty());
        let wait = fixture
            .wait_row(waiting)
            .await?
            .ok_or_else(|| anyhow::anyhow!("a lapsed claim's backoff dropped the wait"))?;
        assert_eq!(
            wait.attempts, 0,
            "a lapsed claim backed off the current one: {wait:?}"
        );
        assert!(
            wait.next_attempt_in <= 0.0,
            "a lapsed claim moved the current claim's next attempt: {wait:?}"
        );
        let claimed_until: Option<DateTime<Utc>> = fixture
            .pool
            .get()
            .await?
            .query_one(
                "select claimed_until from hosted_runtime_limit_waits where project_id = $1",
                &[&waiting],
            )
            .await?
            .get("claimed_until");
        assert_eq!(
            claimed_until,
            Some(current.claim_token),
            "a lapsed claim's backoff cleared the current claim"
        );

        release_claim(&fixture.state, waiting, lapsed_token).await?;
        finish_wait(&fixture.state, waiting, lapsed_token).await?;
        let wait = fixture
            .wait_row(waiting)
            .await?
            .ok_or_else(|| anyhow::anyhow!("a lapsed claim finished the current one"))?;
        assert!(wait.claimed, "a lapsed claim released the current one");

        release_claim(&fixture.state, waiting, current.claim_token).await?;
        assert!(!fixture.wait_row(waiting).await?.expect("kept").claimed);
        Ok(())
    })
    .await
}

/// The lead continuation jobs queued in `conversation_id`.
async fn lead_jobs(pool: &crate::config::PgPool, conversation_id: Uuid) -> anyhow::Result<i64> {
    Ok(pool
        .get()
        .await?
        .query_one(
            "select count(*)::bigint from agent_jobs
             where conversation_id = $1
               and payload #>> '{metadata,multiAgentPlan,role}' = 'lead_continuation'",
            &[&conversation_id],
        )
        .await?
        .get(0))
}

/// Queue two waiting workers of one multi-agent plan in a new conversation of
/// `user_id` in `project_id`, each with the run dispatch creates for it.
/// Returns the conversation and the workers.
async fn queue_plan_workers(
    pool: &crate::config::PgPool,
    project_id: Uuid,
    user_id: Uuid,
) -> anyhow::Result<(Uuid, Vec<Uuid>)> {
    let conversation_id = Uuid::new_v4();
    let group_id = Uuid::new_v4();
    let connection = pool.get().await?;
    connection
        .execute(
            "insert into conversations (id, project_id, created_by, metadata, visibility)
             values ($1, $2, $3, '{}'::jsonb, 'private')",
            &[&conversation_id, &project_id, &user_id],
        )
        .await?;
    let mut workers = Vec::new();
    for handle in ["scout-a", "scout-b"] {
        let job_id = Uuid::new_v4();
        let run_id = Uuid::new_v4();
        connection
            .execute(
                "insert into runs (id, project_id, conversation_id, run_type, status)
                 values ($1, $2, $3, 'prompt', 'queued')",
                &[&run_id, &project_id, &conversation_id],
            )
            .await?;
        connection
            .execute(
                "insert into agent_jobs
                    (id, project_id, run_id, conversation_id, status, intent, payload)
                 values ($1, $2, $3, $4, 'queued', 'feature', $5)",
                &[
                    &job_id,
                    &project_id,
                    &run_id,
                    &conversation_id,
                    &PgJson(json!({
                        "project_id": project_id,
                        "conversation_id": conversation_id,
                        "user_id": user_id,
                        "prompt_text": "Read the docs folder.",
                        "metadata": {
                            "agent": { "handle": handle },
                            "multiAgentPlan": {
                                "groupId": group_id,
                                "role": "worker",
                                "lead": { "leadHandle": "octo" }
                            }
                        }
                    })),
                ],
            )
            .await?;
        workers.push(job_id);
    }
    Ok((conversation_id, workers))
}

/// Giving up on a plan's workers ends them without a completion report, so it
/// runs the lead checkpoint a canceled plan gets: not while another worker
/// still waits within the window, and once the last one is given up on. The
/// lead is queued in the space, where it waits on the limit like any work,
/// and a later tick queues no second one.
#[tokio::test]
async fn giving_up_on_a_plans_last_waiting_worker_wakes_its_lead() -> anyhow::Result<()> {
    use futures_util::FutureExt;

    let fixture = setup("limit-wait-plan-lead", 1, 10).await?;
    let user_id = Uuid::new_v4();
    crate::tests::ensure_test_user(&fixture.pool, &user_id).await?;
    let body = crate::tests::with_shared_db_fixture(fixture.shared_db_fixture(), async {
        let waiting = fixture.waiting();
        fixture.refuse(waiting).await?;
        let (conversation_id, workers) =
            queue_plan_workers(&fixture.pool, waiting, user_id).await?;
        let connection = fixture.pool.get().await?;
        // The first worker has waited out the window; the second is younger.
        connection
            .execute(
                "update agent_jobs set created_at = now() - interval '31 minutes' where id = $1",
                &[&workers[0]],
            )
            .await?;
        connection
            .execute(
                "update hosted_runtime_limit_waits
                 set first_refused_at = now() - interval '31 minutes'
                 where project_id = $1",
                &[&waiting],
            )
            .await?;
        drop(connection);

        let report = sweep_hosted_runtime_limit_waits(&fixture.state, &policy()).await?;
        assert_eq!(report.expired_jobs, 1, "{report:?}");
        assert_eq!(fixture.job_state(workers[0]).await?.0, "failed");
        assert_eq!(fixture.job_state(workers[1]).await?.0, "queued");
        assert_eq!(
            lead_jobs(&fixture.pool, conversation_id).await?,
            0,
            "the lead waits for the worker still waiting"
        );

        fixture
            .pool
            .get()
            .await?
            .execute(
                "update agent_jobs set created_at = now() - interval '31 minutes' where id = $1",
                &[&workers[1]],
            )
            .await?;
        for _ in 0..2 {
            sweep_hosted_runtime_limit_waits(&fixture.state, &policy()).await?;
        }
        assert_eq!(fixture.job_state(workers[1]).await?.0, "failed");
        assert_eq!(
            lead_jobs(&fixture.pool, conversation_id).await?,
            1,
            "one lead for the plan"
        );
        // The lead is the space's only waiting work now, so the space keeps
        // waiting on the limit for it.
        assert_eq!(count_waiting_jobs(&fixture.state, &waiting).await?, 1);
        assert!(fixture.wait_row(waiting).await?.is_some());
        Ok(())
    });
    let outcome = std::panic::AssertUnwindSafe(body).catch_unwind().await;
    let cleanup = async {
        fixture
            .pool
            .get()
            .await?
            .execute("delete from auth.users where id = $1", &[&user_id])
            .await?;
        anyhow::Ok(())
    }
    .await;
    match outcome {
        Ok(result) => result.and(cleanup),
        Err(panic) => std::panic::resume_unwind(panic),
    }
}

/// The status and error of each lead continuation job in `conversation_id`.
async fn lead_job_states(
    pool: &crate::config::PgPool,
    conversation_id: Uuid,
) -> anyhow::Result<Vec<(String, Option<String>)>> {
    Ok(pool
        .get()
        .await?
        .query(
            "select status, error_message from agent_jobs
             where conversation_id = $1
               and payload #>> '{metadata,multiAgentPlan,role}' = 'lead_continuation'",
            &[&conversation_id],
        )
        .await?
        .into_iter()
        .map(|row| (row.get("status"), row.get("error_message")))
        .collect())
}

/// A launch refused for good fails every waiting job, and failing a plan's
/// last waiting workers runs its lead checkpoint, which queues the lead. The
/// refusal ends the wait, so nothing would start that lead or give up on it:
/// it fails with the same reason in the same tick instead of staying queued
/// with its reserve held. Both refused branches: a recorded request nothing
/// can replay, and a replay refused for a reason waiting cannot fix.
#[tokio::test]
async fn a_refused_launch_also_fails_the_lead_its_plan_workers_woke() -> anyhow::Result<()> {
    use futures_util::FutureExt;

    let fixture = setup("limit-wait-plan-lead-refused", 2, 10).await?;
    let user_id = Uuid::new_v4();
    crate::tests::ensure_test_user(&fixture.pool, &user_id).await?;
    let body = crate::tests::with_shared_db_fixture(fixture.shared_db_fixture(), async {
        let unreadable = fixture.waiting_project_ids[0];
        let provider_gone = fixture.waiting_project_ids[1];
        let mut plans = Vec::new();
        for project_id in [unreadable, provider_gone] {
            fixture.refuse(project_id).await?;
            let (conversation_id, workers) =
                queue_plan_workers(&fixture.pool, project_id, user_id).await?;
            plans.push((project_id, conversation_id, workers));
            fixture.make_due(project_id).await?;
        }
        let connection = fixture.pool.get().await?;
        connection
            .execute(
                "update hosted_runtime_limit_waits set ensure_request = '{}'::jsonb
                 where project_id = $1",
                &[&unreadable],
            )
            .await?;
        connection
            .execute(
                "update hosted_runtime_limit_waits
                 set ensure_request = jsonb_set(ensure_request, '{provider}', '\"instafy_cloud_gone\"')
                 where project_id = $1",
                &[&provider_gone],
            )
            .await?;
        drop(connection);

        let report = sweep_hosted_runtime_limit_waits(&fixture.state, &policy()).await?;
        for (project_id, conversation_id, workers) in &plans {
            for worker in workers {
                assert_eq!(fixture.job_state(*worker).await?.0, "failed");
            }
            assert_eq!(
                lead_job_states(&fixture.pool, *conversation_id).await?,
                vec![(
                    "failed".to_string(),
                    Some(LIMIT_WAIT_REFUSED_FALLBACK_MESSAGE.to_string())
                )],
                "the plan's one lead fails with the refusal"
            );
            assert!(fixture.wait_row(*project_id).await?.is_none());
            assert_eq!(
                count_waiting_jobs(&fixture.state, project_id).await?,
                0,
                "work left queued behind a wait that is over"
            );
        }
        // Per space: its two workers, then the lead their failure woke.
        assert_eq!(
            (
                report.claimed,
                report.attempted,
                report.refused_jobs,
                report.finished_waits
            ),
            (2, 1, 6, 2),
            "{report:?}"
        );

        // Nothing is left for a later tick, and no second lead is queued.
        for _ in 0..2 {
            let report = sweep_hosted_runtime_limit_waits(&fixture.state, &policy()).await?;
            assert_eq!(report, LimitWaitSweepReport::default());
        }
        for (_, conversation_id, _) in &plans {
            assert_eq!(lead_jobs(&fixture.pool, *conversation_id).await?, 1);
        }
        Ok(())
    });
    let outcome = std::panic::AssertUnwindSafe(body).catch_unwind().await;
    let cleanup = async {
        fixture
            .pool
            .get()
            .await?
            .execute("delete from auth.users where id = $1", &[&user_id])
            .await?;
        anyhow::Ok(())
    }
    .await;
    match outcome {
        Ok(result) => result.and(cleanup),
        Err(panic) => std::panic::resume_unwind(panic),
    }
}

/// A retry relinquishes its database transaction while another space's
/// machine is being released. Losing the work or claim during that interval
/// must not allocate a new lease or advance someone else's retry.
#[tokio::test]
async fn a_limit_wait_rechecks_work_and_claim_after_provider_release() -> anyhow::Result<()> {
    for case in ["cancel", "new_request", "new_claim", "replacement_job"] {
        let gate = Arc::new(tokio::sync::Barrier::new(2));
        let fixture =
            setup_with_release_gate("limit-wait-release-change", 1, 10, Some(gate.clone())).await?;
        crate::tests::with_shared_db_fixture(fixture.shared_db_fixture(), async {
            let waiting = fixture.waiting();
            let job = fixture.queue_job(waiting).await?;
            fixture.refuse(waiting).await?;
            fixture.set_blocker_idle_for(3_600).await?;
            fixture.make_due(waiting).await?;
            let update = async {
                gate.wait().await;
                let db = fixture.pool.get().await?;
                let changed = match case {
                    "cancel" | "replacement_job" => {
                        db.execute(
                            "update agent_jobs set status = 'cancelled' where id = $1",
                            &[&job],
                        )
                        .await?
                    }
                    "new_request" => {
                        db.execute(
                            "update hosted_runtime_limit_waits
                         set ensure_request = ensure_request || $2::jsonb, updated_at = now()
                         where project_id = $1",
                            &[&waiting, &PgJson(json!({"displayName": "Changed"}))],
                        )
                        .await?
                    }
                    "new_claim" => {
                        db.execute(
                            "update hosted_runtime_limit_waits
                         set claimed_until = now() + interval '30 minutes'
                         where project_id = $1",
                            &[&waiting],
                        )
                        .await?
                    }
                    _ => unreachable!(),
                };
                assert_eq!(changed, 1);
                drop(db);
                if case == "replacement_job" {
                    fixture.queue_job(waiting).await?;
                }
                gate.wait().await;
                Ok::<_, anyhow::Error>(())
            };
            let policy = policy();
            let (report, ()) = tokio::time::timeout(std::time::Duration::from_secs(10), async {
                tokio::try_join!(
                    sweep_hosted_runtime_limit_waits(&fixture.state, &policy),
                    update
                )
            })
            .await??;
            assert_eq!(report.attempted, 1, "{case}");
            assert_eq!(fixture.blocker_status().await?, "stopped", "{case}");
            let should_launch = case == "replacement_job";
            assert_eq!(report.launched, usize::from(should_launch), "{case}");
            assert_eq!(
                fixture.has_launched_runtime(waiting).await?,
                should_launch,
                "{case}"
            );
            if !should_launch {
                assert_eq!(fixture.provider_events().await, ["release"]);
                let wait = fixture.wait_row(waiting).await?.expect("wait retained");
                assert_eq!(wait.attempts, 0, "{case}");
                assert_eq!(wait.claimed, case == "new_claim", "{case}");
                if case == "new_request" {
                    assert_eq!(wait.ensure_request["displayName"], json!("Changed"));
                    let next = sweep_hosted_runtime_limit_waits(&fixture.state, &policy).await?;
                    assert_eq!(next.launched, 1);
                }
            }
            Ok(())
        })
        .await?;
    }
    Ok(())
}

/// The idle sweep settles these jobs with the reason they can no longer
/// start. In the meantime they must not cost another space its machine.
#[tokio::test]
async fn a_limit_wait_needs_work_that_can_still_start() -> anyhow::Result<()> {
    for case in [
        "expired",
        "interrupted",
        "removed",
        "during_release",
        "mixed_credit",
    ] {
        let during = case == "during_release";
        let gate = Arc::new(tokio::sync::Barrier::new(2));
        let mut f =
            setup_with_release_gate("limit-wait-expiry", 1, 10, during.then(|| gate.clone()))
                .await?;
        let mut config = f.state.config.clone();
        config.hosted_runtime_credit_burn_amount = 2;
        f.state = crate::tests::build_test_state(f.pool.clone(), config);
        crate::tests::with_shared_db_fixture(f.shared_db_fixture(), async {
            let w = f.waiting();
            let short = case == "mixed_credit";
            set_reclaim_balance(&f, if short { 2 } else { 4 }).await?;
            f.refuse(w).await?;
            let job = f.queue_job(w).await?;
            if case == "removed" {
                // A deleted connection clears credential_id, leaving the
                // dispatch stamp. A platform turn has no such stamp.
                f.pool
                    .get()
                    .await?
                    .execute(
                        "update agent_jobs set payload = $2 where id = $1",
                        &[
                            &job,
                            &PgJson(json!({
                                "metadata": {"aiSignIn": {"credentialId": Uuid::new_v4()}}
                            })),
                        ],
                    )
                    .await?;
            } else {
                let attempts = i32::from(case == "interrupted");
                let age = if during || attempts > 0 {
                    0.0_f64
                } else {
                    61.0
                };
                f.pool
                    .get()
                    .await?
                    .execute(
                        "update agent_jobs set grant_ids = array[$2::uuid], lease_attempts = $3,
                         trigger_received_at = now() - $4::double precision * interval '1 second'
                     where id = $1",
                        &[&job, &Uuid::new_v4(), &attempts, &age],
                    )
                    .await?;
            }
            let valid = if short {
                Some(f.queue_job(w).await?)
            } else {
                None
            };
            f.set_blocker_idle_for(3_600).await?;
            f.make_due(w).await?;
            let expire = async {
                if during {
                    gate.wait().await;
                    f.pool.get().await?.execute(
                        "update agent_jobs set trigger_received_at = now() - interval '61 seconds'
                         where id = $1", &[&job],
                    ).await?;
                    gate.wait().await;
                }
                anyhow::Ok(())
            };
            let policy = policy();
            let (report, ()) = tokio::time::timeout(Duration::from_secs(10), async {
                tokio::try_join!(sweep_hosted_runtime_limit_waits(&f.state, &policy), expire)
            })
            .await??;
            assert_eq!(report.launched, 0, "{case}");
            assert_eq!(report.refused_jobs, usize::from(short), "{case}");
            assert_eq!(f.job_state(job).await?.0, "queued", "{case}");
            assert!(!f.has_launched_runtime(w).await?);
            if during {
                assert_eq!(f.provider_events().await, ["release"]);
            } else {
                assert!(f.provider_events().await.is_empty(), "{case}");
                assert_eq!(f.blocker_status().await?, "ready");
            }
            if let Some(valid) = valid {
                assert_eq!(f.job_state(valid).await?.0, "failed");
            } else {
                let wait = f.wait_row(w).await?.expect("fresh refusal");
                assert!(!wait.claimed);
                assert_eq!(wait.attempts, 0);
                // New ordinary demand still gets the slot.
                f.queue_job(w).await?;
                f.make_due(w).await?;
                assert_eq!(
                    sweep_hosted_runtime_limit_waits(&f.state, &policy)
                        .await?
                        .launched,
                    1
                );
                assert_eq!(f.provider_events().await, ["release", "launch"]);
            }
            Ok(())
        })
        .await?;
    }
    Ok(())
}

/// A turn may still be pinned to another hosted machine after its launch
/// failed. Only matching work can justify reclaiming another space's slot.
#[tokio::test]
async fn a_limit_wait_leaves_work_pinned_to_a_peer_alone() -> anyhow::Result<()> {
    for case in ["credit", "locked", "browser", "spread", "grant"] {
        let mut f = setup("limit-wait-peer-pin", 1, 10).await?;
        let mut config = f.state.config.clone();
        config.hosted_runtime_credit_burn_amount = 2;
        f.state = crate::tests::build_test_state(f.pool.clone(), config);
        crate::tests::with_shared_db_fixture(f.shared_db_fixture(), async {
            let w = f.waiting();
            set_reclaim_balance(&f, if case == "credit" { 2 } else { 4 }).await?;
            f.refuse(w).await?;
            let peer = Uuid::new_v4();
            let job = f.queue_job(w).await?;
            let payload = match case {
                "browser" => json!({"metadata":{"browserTransport":"shared", "runtimeRouting":{"strategy":"spread"}}}),
                "spread" => json!({"metadata":{"runtime_routing":{"allow_runtime_spread":true}}}),
                _ => json!({}),
            };
            let mut db = f.pool.get().await?;
            db.execute(
                "insert into runtimes (id, project_id, provider, display_name, status, idle_ttl_seconds)
                 values ($1, $2, $3, 'Other machine', 'stopped', 600)",
                &[&peer, &w, &PROVIDER_ID],
            ).await?;
            db.execute(
                "update agent_jobs set target_runtime_id = $1, payload = $2 where id = $3",
                &[&peer, &PgJson(payload), &job],
            ).await?;
            f.set_blocker_idle_for(3_600).await?;
            f.make_due(w).await?;
            let policy = policy();
            if case == "spread" {
                assert_eq!(sweep_hosted_runtime_limit_waits(&f.state, &policy).await?.launched, 1);
                assert_eq!(f.provider_events().await, ["release", "launch"]);
                return Ok(());
            }

            if case == "grant" {
                db.execute(
                    "update agent_jobs set trigger_received_at = now() - interval '35 seconds',
                       grant_ids = array[$2::uuid] where id = $1", &[&job, &Uuid::new_v4()],
                ).await?;
            }
            let lock = db.transaction().await?;
            if case == "locked" {
                let matching = f.queue_job(w).await?;
                lock.query_one("select id from agent_jobs where id = $1 for update", &[&matching]).await?;
            }
            let first = tokio::time::timeout(
                Duration::from_secs(10), sweep_hosted_runtime_limit_waits(&f.state, &policy),
            ).await??;
            lock.rollback().await?;
            drop(db);
            assert_eq!((first.launched, first.refused_jobs), (0, 0), "{case}");
            assert!(f.provider_events().await.is_empty());
            assert_eq!(f.blocker_status().await?, "ready");
            assert_eq!(f.job_state(job).await?.0, "queued");
            let wait = f.wait_row(w).await?.expect("waiting on peer");
            assert_eq!(wait.attempts, 0);
            assert!(!wait.claimed);
            assert_eq!(wait.last_error_code.as_deref(), Some(RUNTIME_LIMIT_REACHED_CODE));
            if case == "grant" {
                // A stop frees the pin with less than one retry delay left
                // for this turn to start. It must still be due next tick.
                f.pool.get().await?.execute(
                    "update agent_jobs set target_runtime_id=null where id=$1", &[&job],
                ).await?;
            }
            let next = sweep_hosted_runtime_limit_waits(&f.state, &policy).await?;
            if matches!(case, "locked" | "grant") {
                assert_eq!(next.launched, 1);
                assert_eq!(f.provider_events().await, ["release", "launch"]);
                return Ok(());
            }
            assert!(wait.next_attempt_in > 0.0);
            assert_eq!(next.claimed, 0);
            if case == "credit" {
                // A mixed queue can start a retry. The Boost credit refusal
                // only settles the job which could run on that machine.
                let matching = f.queue_job(w).await?;
                f.make_due(w).await?;
                let mixed = sweep_hosted_runtime_limit_waits(&f.state, &policy).await?;
                assert_eq!(mixed.refused_jobs, 1);
                assert_eq!(f.job_state(matching).await?.0, "failed");
                assert_eq!(f.job_state(job).await?.0, "queued");
                assert!(f.provider_events().await.is_empty());
                let waiting = f.wait_row(w).await?.expect("peer still waiting");
                assert!(!waiting.claimed && waiting.next_attempt_in > 0.0);
            }
            Ok(())
        }).await?;
    }
    Ok(())
}

#[tokio::test]
async fn a_limit_wait_skips_busy_jobs_before_reclaiming_a_slot() -> anyhow::Result<()> {
    let fixture = setup("limit-wait-busy-job", 1, 10).await?;
    crate::tests::with_shared_db_fixture(fixture.shared_db_fixture(), async {
        let waiting = fixture.waiting();
        let job = fixture.queue_job(waiting).await?;
        fixture.refuse(waiting).await?;
        fixture.set_blocker_idle_for(3_600).await?;
        fixture.make_due(waiting).await?;
        let mut db = fixture.pool.get().await?;
        let busy = db.transaction().await?;
        busy.query_one(
            "select id from agent_jobs where id = $1 for update",
            &[&job],
        )
        .await?;
        let first = tokio::time::timeout(
            std::time::Duration::from_secs(10),
            sweep_hosted_runtime_limit_waits(&fixture.state, &policy()),
        )
        .await??;
        assert_eq!(first.attempted, 1);
        assert!(fixture.provider_events().await.is_empty());
        let wait = fixture.wait_row(waiting).await?.expect("retry retained");
        assert!(!wait.claimed);
        assert_eq!(wait.attempts, 0);
        fixture.queue_job(waiting).await?;
        let next = tokio::time::timeout(
            std::time::Duration::from_secs(10),
            sweep_hosted_runtime_limit_waits(&fixture.state, &policy()),
        )
        .await??;
        busy.rollback().await?;
        assert_eq!(next.launched, 1);
        assert_eq!(fixture.provider_events().await, ["release", "launch"]);
        Ok(())
    })
    .await
}

/// A user can replace the machine request while the provider finishes
/// cleaning up the previous attempt. Only the current request can settle
/// the queued prompt and the reserve dispatch took for it.
#[tokio::test]
async fn a_superseded_refusal_leaves_the_prompt_and_its_reserve_alone() -> anyhow::Result<()> {
    use crate::tests_managed_ai_refund::{
        credit_balance, daily_prompts_used, run_row, seed_reserved_managed_ai_prompt,
    };
    use futures_util::FutureExt;
    let f = seed_reserved_managed_ai_prompt("limit-wait-superseded")
        .await?
        .ok_or_else(|| anyhow::anyhow!("requires TEST_DATABASE_URL"))?;
    let body = async {
        let db = f.pool.get().await?;
        db.execute(
            "insert into hosted_runtime_limit_waits
                (project_id, ensure_request, first_refused_at, last_refused_at, next_attempt_at)
             values ($1, '{}', now(), now(), now())",
            &[&f.project_id],
        )
        .await?;
        let claim = claim_due_waits(&mut TickConnection::new(&f.pool), &policy(), 1, &[], &[])
            .await?
            .pop()
            .expect("prompt due");
        assert_eq!(claim.project_id, f.project_id);
        let replacement = LimitWaitEnsureRequest {
            worker_group_id: None,
            provider: "instafy_cloud_gone".into(),
            runtime_id: None,
            idle_ttl_seconds: 600,
            display_name: Some("Replacement".into()),
            metadata: None,
            scope: None,
            origin_mode: None,
            origin_protocols: vec![],
        };
        record_hosted_runtime_limit_refusal(
            &f.state,
            f.project_id,
            &replacement,
            LimitWaitSource::User,
            RUNTIME_LIMIT_REACHED_CODE,
        )
        .await;

        let mut report = LimitWaitSweepReport::default();
        refuse_waiting_jobs(
            &f.state,
            &policy(),
            &claim,
            LIMIT_WAIT_REFUSED_FALLBACK_MESSAGE,
            &mut report,
        )
        .await?;
        assert_eq!((report.refused_jobs, report.finished_waits), (0, 0));
        assert_eq!(
            credit_balance(&f.pool, &f.org_id).await?,
            f.reserved_balance
        );
        assert_eq!(daily_prompts_used(&f.pool, &f.owner_user_id).await?, 1);
        assert_ne!(run_row(&f.pool, &f.run_id).await?.0, "failed");
        let row = db
            .query_one(
                "select ensure_request, claimed_until is null, next_attempt_at > now()
                 from hosted_runtime_limit_waits where project_id = $1",
                &[&f.project_id],
            )
            .await?;
        assert_eq!(row.get::<_, JsonValue>(0), replacement.to_stored_json());
        assert!(row.get::<_, bool>(1) && row.get::<_, bool>(2));

        // The replacement itself cannot launch. Its own refusal refunds once.
        db.execute(
            "update hosted_runtime_limit_waits set next_attempt_at = now()
             where project_id = $1",
            &[&f.project_id],
        )
        .await?;
        drop(db);
        let report = sweep_hosted_runtime_limit_waits(&f.state, &policy()).await?;
        assert_eq!((report.refused_jobs, report.finished_waits), (1, 1));
        assert_eq!(run_row(&f.pool, &f.run_id).await?.0, "failed");
        assert_eq!(
            credit_balance(&f.pool, &f.org_id).await?,
            f.reserved_balance + f.burn_amount
        );
        assert_eq!(daily_prompts_used(&f.pool, &f.owner_user_id).await?, 0);
        Ok(())
    };
    let outcome = std::panic::AssertUnwindSafe(body).catch_unwind().await;
    let cleanup = f.cleanup().await;
    match outcome {
        Ok(result) => result.and(cleanup),
        Err(panic) => std::panic::resume_unwind(panic),
    }
}

/// A desktop may sleep before taking its owner's queued command. Refusing
/// other work in the space must leave that command a way to get a machine.
#[tokio::test]
async fn a_refusal_keeps_the_wait_for_work_only_a_desktop_could_take() -> anyhow::Result<()> {
    let f = setup("limit-wait-refused-desktop", 1, 10).await?;
    crate::tests::with_shared_db_fixture(f.shared_db_fixture(), async {
        let project = f.waiting();
        f.refuse(project).await?;
        let platform = f.queue_job(project).await?;
        let owner = Uuid::new_v4();
        add_heartbeating_desktop(&f.pool, project, owner).await?;
        let command = f.queue_job(project).await?;
        let db = f.pool.get().await?;
        db.execute(
            "update agent_jobs set intent = 'terminal_command',
                 payload = jsonb_build_object('user_id', $2::text) where id = $1",
            &[&command, &owner.to_string()],
        )
        .await?;
        f.make_due(project).await?;
        let claim = claim_due_waits(&mut TickConnection::new(&f.pool), &policy(), 1, &[], &[])
            .await?
            .pop()
            .expect("platform work due");
        assert_eq!(claim.project_id, project);
        let mut report = LimitWaitSweepReport::default();
        refuse_waiting_jobs(
            &f.state,
            &policy(),
            &claim,
            LIMIT_WAIT_REFUSED_FALLBACK_MESSAGE,
            &mut report,
        )
        .await?;
        assert_eq!(f.job_state(platform).await?.0, "failed");
        assert_eq!(f.job_state(command).await?.0, "queued");
        assert_eq!((report.refused_jobs, report.finished_waits), (1, 0));
        assert!(
            !f.wait_row(project)
                .await?
                .expect("desktop could sleep")
                .claimed
        );

        db.execute(
            "update runtimes set last_seen_at = now() - interval '2 minutes'
             where project_id = $1 and provider = 'self_hosted'",
            &[&project],
        )
        .await?;
        drop(db);
        f.set_blocker_idle_for(3600).await?;
        let next = sweep_hosted_runtime_limit_waits(&f.state, &policy()).await?;
        assert_eq!((next.launched, next.expired_jobs), (1, 0));
        assert!(f.wait_row(project).await?.is_none());
        Ok(())
    })
    .await
}

/// A foreground start and a replay both inspected the unleased machine.
/// Queue them, in that order, behind the same real find-or-create lock.
/// The foreground start's accepted launch owns this generation's settings.
#[tokio::test]
async fn a_limit_wait_does_not_rewrite_a_concurrent_users_launch() -> anyhow::Result<()> {
    let f = setup("limit-wait-users-launch", 1, 10).await?;
    crate::tests::with_shared_db_fixture(f.shared_db_fixture(), async {
        let project = f.waiting();
        f.refuse(project).await?;
        f.queue_job(project).await?;
        f.make_due(project).await?;
        let (mut client, _driver) = raw_client().await?;
        crate::billing::service::ensure_default_org_subscription(&client, &f.org_id)
            .await
            .map_err(anyhow::Error::msg)?;
        client
            .execute(
                "update runtime_leases set released_at = now(), status = 'released' where id = $1",
                &[&f.blocker_lease_id],
            )
            .await?;
        client
            .execute(
                "update runtimes set status = 'stopped', active_lease_id = null where id = $1",
                &[&f.blocker_runtime_id],
            )
            .await?;
        let gate = client.transaction().await?;
        gate.query_one(
            "select pg_advisory_xact_lock(hashtextextended($1, 0))",
            &[&crate::runtime::db::space_runtime_record_lock_key(&project)],
        )
        .await?;
        let behind = |n: i64| {
            let tx = &gate;
            async move {
                loop {
                    let count: i64 = tx
                        .query_one(
                            "select count(*) from pg_locks waiter
                         join pg_locks holder using (locktype, database, classid, objid, objsubid)
                         where holder.locktype = 'advisory' and holder.pid = pg_backend_pid()
                           and holder.granted and not waiter.granted",
                            &[],
                        )
                        .await?
                        .get(0);
                    if count >= n {
                        return anyhow::Ok(());
                    }
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            }
        };
        let mut start = Box::pin(ensure_runtime_launch_recording_limit_wait(
            &f.state,
            LimitWaitSource::User,
            project,
            None,
            PROVIDER_ID.to_string(),
            1_800,
            Some(HOSTED_DISPLAY_NAME.to_string()),
            Some(json!({
                "source": "studio", "sizeId": "standard",
                "env": {"INSTAFY_BROWSER_RENDER_SCALE": "0.8"}
            })),
            RuntimeLeaseScope::Exclusive,
            OriginEnsureOptions::new(
                Some("hosted".to_string()),
                Some(vec!["http".to_string(), "ws".to_string()]),
                Some(json!({"label": "new"})),
            ),
            ReusedLeaseMetadata::Requested,
            StalledLaunch::Reuse,
        ));
        let limit = Duration::from_secs(10);
        tokio::select! {
            queued = tokio::time::timeout(limit, behind(1)) => { queued??; }
            _ = &mut start => panic!("foreground ensure bypassed the record lock"),
        }
        let policy = policy();
        let mut retry = Box::pin(sweep_hosted_runtime_limit_waits(&f.state, &policy));
        tokio::select! {
            queued = tokio::time::timeout(limit, behind(2)) => { queued??; }
            _ = &mut retry => panic!("the wait was not replayed"),
        }
        gate.rollback().await?;
        let (started, report) =
            tokio::time::timeout(limit, async { tokio::join!(&mut start, &mut retry) }).await?;
        let launch = started.expect("new user start");
        let report = report?;
        let row = client
            .query_one(
                "select r.idle_ttl_seconds, l.metadata ->> 'sizeId',
                    l.metadata #>> '{env,INSTAFY_BROWSER_RENDER_SCALE}',
                    o.protocols, o.metadata ->> 'label'
             from runtimes r join runtime_leases l on l.id = r.active_lease_id
             join origin_instances o on o.lease_id = l.id
             where r.project_id = $1 and l.id = $2",
                &[&project, &Uuid::parse_str(&launch.lease_id)?],
            )
            .await?;
        let observed = (
            row.get::<_, i32>(0),
            row.get::<_, String>(1),
            row.get::<_, Option<String>>(2),
            row.get::<_, Vec<String>>(3),
            row.get::<_, Option<String>>(4),
        );
        assert_eq!(f.provider_events().await, ["launch"]);
        assert_eq!(
            observed,
            (
                1_800,
                "standard".to_string(),
                Some("0.8".to_string()),
                vec!["http".to_string(), "ws".to_string()],
                Some("new".to_string())
            ),
            "stale wait changed the foreground start {report:?}"
        );
        assert_eq!(report.launched, 0);
        let next = sweep_hosted_runtime_limit_waits(&f.state, &policy).await?;
        assert_eq!(next.launched, 0);
        assert!(f.wait_row(project).await?.is_none());
        assert_eq!(f.provider_events().await, ["launch"]);

        // An ordinary foreground reuse still updates the requested lease
        // settings without resizing or making another provider call.
        let reused = f.user_ensure(project).await.expect("foreground reuse");
        assert_eq!(reused.lease_id, launch.lease_id);
        let ttl: i32 = client
            .query_one(
                "select idle_ttl_seconds from runtimes where project_id = $1",
                &[&project],
            )
            .await?
            .get(0);
        assert_eq!(ttl, 600);
        assert_eq!(f.provider_events().await, ["launch"]);
        Ok(())
    })
    .await
}
