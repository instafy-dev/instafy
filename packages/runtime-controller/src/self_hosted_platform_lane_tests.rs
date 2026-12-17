//! Platform AI jobs (an AI job whose target has no credential) run only on
//! Instafy-hosted runtimes. A managed dispatch to a desktop or self-hosted
//! runtime somebody chose is refused before any reserve (one to a runtime
//! nobody chose: `unchosen_private_runtime_tests`), an ambient managed
//! participant there is skipped, and such a runtime never leases a platform job. The
//! service-role dispatches of a skill-authored plan, pinned or spread over
//! only private runtimes, are refused the same way and the plan fails
//! visibly. The idle sweep fails such a job that is already queued.

use super::*;

#[path = "multi_agent_plan/checkpoint_order_tests.rs"]
mod checkpoint_order_tests;
#[path = "unchosen_private_runtime_tests.rs"]
mod unchosen_private_runtime_tests;

const SELF_HOSTED_REFUSAL: &str =
    "Instafy AI runs on hosted machines, not on your own computer. In Machines, press \"Use best \
     available\" or unpin the agent, or connect your own AI to use this computer.";
const SELF_HOSTED_REFUSAL_CODE: &str = "managed_ai_hosted_runtime_required";

/// Assert that `result` is the refusal of a platform dispatch pinned to the
/// private runtime `runtime_id`.
fn assert_hosted_runtime_refusal<T: std::fmt::Debug>(
    result: Result<T, (StatusCode, axum::Json<ApiError>)>,
    runtime_id: Uuid,
    case: &str,
) {
    let (status, axum::Json(error)) = result.expect_err(case);
    assert_eq!(status, StatusCode::BAD_REQUEST, "{case}");
    assert_eq!(error.message, SELF_HOSTED_REFUSAL, "{case}");
    assert_eq!(
        error.code.as_deref(),
        Some(SELF_HOSTED_REFUSAL_CODE),
        "{case}"
    );
    assert_eq!(
        error.details,
        Some(json!({ "runtimeIds": [runtime_id] })),
        "{case}"
    );
}

/// A ready desktop runtime privately owned by `owner`, bound to `generation`.
async fn insert_private_runtime(
    pool: &PgPool,
    project_id: &Uuid,
    runtime_id: &Uuid,
    owner: &Uuid,
    generation: &Uuid,
) -> anyhow::Result<()> {
    let mut capabilities = json!({
        "agent": true,
        "origin": true,
        "_instafyRuntimeTokenGeneration": generation,
    });
    runtime::set_self_hosted_access_attestation(
        capabilities
            .as_object_mut()
            .expect("runtime capabilities are an object"),
        *owner,
    );
    insert_ready_runtime(pool, project_id, runtime_id, "self-hosted", capabilities).await
}

async fn insert_ready_runtime(
    pool: &PgPool,
    project_id: &Uuid,
    runtime_id: &Uuid,
    provider: &str,
    capabilities: serde_json::Value,
) -> anyhow::Result<()> {
    pool.get()
        .await?
        .execute(
            "insert into runtimes (
                 id, project_id, provider, status, endpoint_url, task_ref,
                 idle_ttl_seconds, last_seen_at, capabilities
             ) values ($1, $2, $3, 'ready', 'http://runtime.invalid', $4, 600, now(), $5)",
            &[
                runtime_id,
                project_id,
                &provider,
                &format!("platform-lane-{runtime_id}"),
                &PgJson(capabilities),
            ],
        )
        .await?;
    Ok(())
}

fn owner_context(user_id: Uuid) -> RequestContext {
    RequestContext {
        user_id: Some(user_id),
        is_service_role: false,
        scoped_claims: None,
    }
}

fn platform_lane_dispatch_request(
    project_id: &Uuid,
    conversation_id: &Uuid,
    runtime_id: &Uuid,
    agents: &[&str],
    visibility: &str,
) -> anyhow::Result<dispatch::DispatchPromptNormalized> {
    dispatch::normalize_dispatch_request(DispatchPromptRequest {
        project_id: Some(project_id.to_string()),
        session_id: None,
        prompt_text: Some("Should we keep the blue version?".to_string()),
        intent: Some("feature".to_string()),
        plan_seed: None,
        metadata: Some(json!({
            "clientMessageId": Uuid::new_v4().to_string(),
            "agentSelection": { "active": agents, "mentions": [] }
        })),
        conversation_metadata: Some(json!({ "visibility": visibility })),
        parent_conversation_id: None,
        thread_kind: None,
        tool_limits: None,
        repo: None,
        ui: None,
        priority: None,
        runtime_type: None,
        idle_ttl_seconds: None,
        conversation_id: Some(conversation_id.to_string()),
        runtime_id: Some(runtime_id.to_string()),
        runtime_display_name: None,
        prefer_runtime: None,
    })
    .map_err(|error| controller_error("normalize platform lane dispatch", error))
}

#[tokio::test]
async fn managed_dispatch_to_self_hosted_runtime_refused_without_reserve_or_slot(
) -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping self-hosted managed dispatch test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let owner_user_id = Uuid::new_v4();
    let org_id = Uuid::new_v4();
    let project_id = Uuid::new_v4();
    let conversation_id = Uuid::new_v4();
    let desktop_runtime_id = Uuid::new_v4();
    let hosted_runtime_id = Uuid::new_v4();
    let octo_agent_id = Uuid::new_v4();
    ensure_test_user(&pool, &owner_user_id).await?;

    let test_result: anyhow::Result<()> = async {
        {
            let connection = pool.get().await?;
            connection
                .execute(
                    "insert into organizations (id, slug, name)
                     values ($1, $2, 'Self-hosted managed dispatch')",
                    &[&org_id, &format!("self-hosted-managed-{org_id}")],
                )
                .await?;
            connection
                .execute(
                    "insert into org_memberships (org_id, user_id, role)
                     values ($1, $2, 'owner')",
                    &[&org_id, &owner_user_id],
                )
                .await?;
            connection
                .execute(
                    "insert into projects (id, org_id, owner_user_id, project_type, status)
                     values ($1, $2, $3, 'customer', 'active')",
                    &[&project_id, &org_id, &owner_user_id],
                )
                .await?;
            connection
                .execute(
                    "insert into org_credit_ledger (org_id, project_id, delta, reason, metadata)
                     values ($1, $2, 20, 'test_seed', '{}'::jsonb)",
                    &[&org_id, &project_id],
                )
                .await?;
            connection
                .execute(
                    "insert into user_agents (id, user_id, provider, handle, avatar_seed)
                     values ($1, $2, 'openai', 'octo', 'octo')",
                    &[&octo_agent_id, &owner_user_id],
                )
                .await?;
        }
        insert_private_runtime(
            &pool,
            &project_id,
            &desktop_runtime_id,
            &owner_user_id,
            &Uuid::new_v4(),
        )
        .await?;
        insert_ready_runtime(
            &pool,
            &project_id,
            &hosted_runtime_id,
            "instafy-cloud",
            json!({ "agent": true, "origin": true }),
        )
        .await?;

        let mut config = build_app_config(
            test_origin_private_key(),
            test_origin_public_key(),
            "self-hosted-managed-dispatch",
        );
        // The managed gate passes, so only the runtime can refuse.
        config.managed_ai_openai_api_key = Some("sk-managed-test".to_string());
        config.runtime_providers = vec![RuntimeProviderConfig {
            id: "instafy-cloud".to_string(),
            display_name: "Instafy Cloud".to_string(),
            kind: "noop".to_string(),
            owner_org_id: None,
            allowed_org_ids: vec![],
            endpoint: None,
            auth_token: None,
            metadata: None,
        }];
        let state = build_test_state(pool.clone(), config);

        let assert_nothing_spent = |case: &'static str| {
            let pool = pool.clone();
            async move {
                let connection = pool.get().await?;
                for (table, predicate) in [
                    ("prompts", "project_id = $1"),
                    ("runs", "project_id = $1"),
                    ("agent_jobs", "project_id = $1"),
                    (
                        "org_credit_ledger",
                        "project_id = $1 and reason <> 'test_seed'",
                    ),
                ] {
                    let count: i64 = connection
                        .query_one(
                            &format!("select count(*)::bigint from {table} where {predicate}"),
                            &[&project_id],
                        )
                        .await?
                        .get(0);
                    anyhow::ensure!(count == 0, "{case}: {table} has {count} rows");
                }
                drop(connection);
                let mut connection = pool.get().await?;
                let transaction = connection.transaction().await?;
                let daily_prompts_used = credentials::count_recent_managed_ai_prompts(
                    &transaction,
                    Some(owner_user_id),
                    Utc::now() - ChronoDuration::hours(24),
                )
                .await
                .map_err(|error| controller_error("count managed prompts", error))?;
                anyhow::ensure!(daily_prompts_used == 0, "{case}: a daily slot was used");
                Ok::<(), anyhow::Error>(())
            }
        };

        // The composer's runtime is the desktop.
        let refused = dispatch::process_dispatch_prompt(
            &state,
            &owner_context(owner_user_id),
            platform_lane_dispatch_request(
                &project_id,
                &conversation_id,
                &desktop_runtime_id,
                &["octo"],
                "private",
            )?,
        )
        .await;
        assert_hosted_runtime_refusal(
            refused,
            desktop_runtime_id,
            "a managed dispatch to a desktop runtime is refused",
        );
        assert_nothing_spent("desktop composer runtime").await?;

        // The agent is pinned to the desktop while the composer runtime is
        // hosted: its platform target still resolves to the desktop.
        pool.get()
            .await?
            .execute(
                "insert into user_agent_project_settings (user_id, project_id, agent_id, runtime_id)
                 values ($1, $2, $3, $4)",
                &[&owner_user_id, &project_id, &octo_agent_id, &desktop_runtime_id],
            )
            .await?;
        let refused = dispatch::process_dispatch_prompt(
            &state,
            &owner_context(owner_user_id),
            platform_lane_dispatch_request(
                &project_id,
                &conversation_id,
                &hosted_runtime_id,
                &["octo"],
                "private",
            )?,
        )
        .await;
        assert_hosted_runtime_refusal(
            refused,
            desktop_runtime_id,
            "a managed agent pinned to a desktop runtime is refused",
        );
        assert_nothing_spent("agent pinned to the desktop").await?;

        // With managed AI off (the self-host default) the credential-less
        // lane is not Instafy AI, so both desktop routes get the managed
        // gate's own refusal rather than a pointer to hosted runtimes.
        let mut disabled_config = state.config.clone();
        disabled_config.managed_ai_enabled = false;
        let disabled_state = build_test_state(pool.clone(), disabled_config);
        for (case, composer_runtime_id) in [
            (
                "managed AI off, desktop composer runtime",
                desktop_runtime_id,
            ),
            (
                "managed AI off, agent pinned to the desktop",
                hosted_runtime_id,
            ),
        ] {
            let refused = dispatch::process_dispatch_prompt(
                &disabled_state,
                &owner_context(owner_user_id),
                platform_lane_dispatch_request(
                    &project_id,
                    &conversation_id,
                    &composer_runtime_id,
                    &["octo"],
                    "private",
                )?,
            )
            .await
            .expect_err("a credential-less dispatch with managed AI off is refused");
            assert_eq!(refused.0, StatusCode::BAD_REQUEST, "{case}");
            assert_eq!(
                refused.1 .0.message,
                "Connect your own AI to continue. Managed Instafy AI is unavailable right now.",
                "{case}"
            );
            assert_nothing_spent(case).await?;
        }

        // The same dispatch on the hosted runtime passes the gate and burns
        // the reserve, so the refusals above were the runtime's alone.
        pool.get()
            .await?
            .execute(
                "delete from user_agent_project_settings where agent_id = $1",
                &[&octo_agent_id],
            )
            .await?;
        let accepted = dispatch::process_dispatch_prompt(
            &state,
            &owner_context(owner_user_id),
            platform_lane_dispatch_request(
                &project_id,
                &conversation_id,
                &hosted_runtime_id,
                &["octo"],
                "private",
            )?,
        )
        .await
        .map_err(|error| controller_error("managed dispatch to hosted runtime", error))?;
        let job_id = accepted.job_id.expect("hosted managed job");
        let connection = pool.get().await?;
        let job = connection
            .query_one(
                "select target_runtime_id, credential_id from agent_jobs where id = $1",
                &[&job_id],
            )
            .await?;
        assert_eq!(
            job.get::<_, Option<Uuid>>("target_runtime_id"),
            Some(hosted_runtime_id)
        );
        assert_eq!(job.get::<_, Option<Uuid>>("credential_id"), None);
        let reserves: i64 = connection
            .query_one(
                "select count(*)::bigint from org_credit_ledger
                 where project_id = $1 and reason = 'managed_ai_prompt'",
                &[&project_id],
            )
            .await?
            .get(0);
        assert_eq!(reserves, 1, "the hosted dispatch burns its reserve");
        Ok(())
    }
    .await;

    let project_cleanup = cleanup_origin_project(&pool, &project_id).await;
    let org_cleanup = cleanup_org(&pool, &org_id).await;
    let user_cleanup = cleanup_test_user(&pool, &owner_user_id).await;
    test_result?;
    project_cleanup?;
    org_cleanup?;
    user_cleanup?;
    Ok(())
}

#[tokio::test]
async fn ambient_managed_participant_on_self_hosted_runtime_skipped() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping self-hosted ambient participant test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let owner_user_id = Uuid::new_v4();
    let other_user_id = Uuid::new_v4();
    let org_id = Uuid::new_v4();
    let project_id = Uuid::new_v4();
    let conversation_id = Uuid::new_v4();
    let desktop_runtime_id = Uuid::new_v4();
    let reviewer_credential_id = Uuid::new_v4();
    let reviewer_agent_id = Uuid::new_v4();
    ensure_test_user(&pool, &owner_user_id).await?;
    ensure_test_user(&pool, &other_user_id).await?;

    let test_result: anyhow::Result<()> = async {
        seed_group_participation_project(
            &pool,
            &org_id,
            &project_id,
            &owner_user_id,
            &other_user_id,
            "Self-hosted ambient participant",
        )
        .await?;
        seed_custom_agent(
            &pool,
            &owner_user_id,
            &reviewer_credential_id,
            &reviewer_agent_id,
            "reviewer",
            "Reviews frontend changes",
        )
        .await?;
        pool.get()
            .await?
            .execute(
                "insert into org_credit_ledger (org_id, project_id, delta, reason, metadata)
                 values ($1, $2, 20, 'test_seed', '{}'::jsonb)",
                &[&org_id, &project_id],
            )
            .await?;
        insert_private_runtime(
            &pool,
            &project_id,
            &desktop_runtime_id,
            &owner_user_id,
            &Uuid::new_v4(),
        )
        .await?;

        let config = build_app_config(
            test_origin_private_key(),
            test_origin_public_key(),
            "self-hosted-ambient-participant",
        );
        let state = build_test_state(pool.clone(), config);
        // Selected when it connected, which nobody chose: a turn somebody
        // asks for leaves it for a hosted machine. Nobody asked for this one,
        // so no machine is started for it.
        state
            .runtime_preferences
            .set_private(
                project_id,
                owner_user_id,
                Some(desktop_runtime_id),
                Some(crate::state::RUNTIME_PREFERENCE_AUTO.to_string()),
                None,
            )
            .await;
        let mut events = state.events.subscribe();

        let response = dispatch::process_dispatch_prompt(
            &state,
            &owner_context(owner_user_id),
            platform_lane_dispatch_request(
                &project_id,
                &conversation_id,
                &desktop_runtime_id,
                &["octo", "reviewer"],
                "public",
            )?,
        )
        .await
        .map_err(|error| controller_error("ambient dispatch on desktop runtime", error))?;
        assert_eq!(response.status, "queued", "the human's turn is not refused");

        let connection = pool.get().await?;
        let jobs = connection
            .query(
                "select run_id, credential_id, target_runtime_id, payload
                 from agent_jobs where conversation_id = $1",
                &[&conversation_id],
            )
            .await?;
        assert_eq!(jobs.len(), 1, "only the BYO participant gets a job");
        let reviewer_run_id: Uuid = jobs[0].get("run_id");
        let payload = jobs[0].get::<_, PgJson<serde_json::Value>>("payload").0;
        assert_eq!(payload["metadata"]["agent"]["handle"], "reviewer");
        assert_eq!(
            jobs[0].get::<_, Option<Uuid>>("credential_id"),
            Some(reviewer_credential_id)
        );
        assert_eq!(
            jobs[0].get::<_, Option<Uuid>>("target_runtime_id"),
            Some(desktop_runtime_id)
        );
        let roster = payload["metadata"]["groupAiParticipants"]
            .as_array()
            .expect("the evaluation roster")
            .iter()
            .map(|entry| entry["handle"].clone())
            .collect::<Vec<_>>();
        assert_eq!(
            roster,
            vec![json!("reviewer")],
            "a skipped participant is not listed as evaluating"
        );

        let octo_run = connection
            .query_one(
                "select id, status, metadata from runs
                 where prompt_id = $1 and metadata #>> '{agent,handle}' = 'octo'",
                &[&response.prompt_id.expect("prompt id")],
            )
            .await?;
        let octo_run_id: Uuid = octo_run.get("id");
        let octo_metadata = octo_run.get::<_, PgJson<serde_json::Value>>("metadata").0;
        assert_eq!(octo_run.get::<_, String>("status"), "canceled");
        assert_eq!(
            octo_metadata["managedAiSkipped"],
            json!({ "reason": "self_hosted_runtime" })
        );
        assert!(octo_metadata.get("jobId").is_none());

        let messages = connection
            .query(
                "select role from conversation_messages where conversation_id = $1",
                &[&conversation_id],
            )
            .await?
            .iter()
            .map(|row| row.get::<_, String>("role"))
            .collect::<Vec<_>>();
        assert_eq!(
            messages,
            vec!["user".to_string()],
            "the human's message lands and nothing is written for the agent"
        );
        let ledger_rows: i64 = connection
            .query_one(
                "select count(*)::bigint from org_credit_ledger
                 where project_id = $1 and reason <> 'test_seed'",
                &[&project_id],
            )
            .await?
            .get(0);
        assert_eq!(ledger_rows, 0);

        // The skipped run is never queued; it only settles as canceled. (The
        // human message still names it as the prompt's primary run.)
        let mut octo_events = Vec::new();
        let mut reviewer_queued = false;
        while let Ok(event) = events.try_recv() {
            if event.run_id == Some(octo_run_id) && event.kind.starts_with("run.") {
                octo_events.push((event.kind.clone(), event.data.clone()));
            }
            reviewer_queued |= event.run_id == Some(reviewer_run_id) && event.kind == "run.queued";
        }
        assert!(reviewer_queued);
        assert_eq!(octo_events.len(), 1, "{octo_events:?}");
        assert_eq!(octo_events[0].0, "run.completed");
        assert_eq!(octo_events[0].1["outcome"], "canceled");
        assert_eq!(
            octo_events[0].1["managedAiSkipped"]["reason"],
            "self_hosted_runtime"
        );
        Ok(())
    }
    .await;

    let project_cleanup = cleanup_origin_project(&pool, &project_id).await;
    let org_cleanup = cleanup_org(&pool, &org_id).await;
    let owner_cleanup = cleanup_test_user(&pool, &owner_user_id).await;
    let other_cleanup = cleanup_test_user(&pool, &other_user_id).await;
    test_result?;
    project_cleanup?;
    org_cleanup?;
    owner_cleanup?;
    other_cleanup?;
    Ok(())
}

/// Lease through `app`'s `/agent/lease` as `runtime_id` of `project_id`, which
/// has no lease of its own, until it gets nothing, and return what it got.
async fn lease_all_jobs(
    app: &axum::Router,
    config: &AppConfig,
    project_id: Uuid,
    runtime_id: Uuid,
    generation: Option<Uuid>,
) -> anyhow::Result<Vec<Uuid>> {
    let token = crate::auth::issue_agent_token(config, &project_id, &runtime_id, None, generation)
        .map_err(|error| controller_error("issue agent token", error))?
        .token;
    lease_all_jobs_with(app, &token).await
}

/// [`lease_all_jobs`] as the runtime whose agent token is `token`.
async fn lease_all_jobs_with(app: &axum::Router, token: &str) -> anyhow::Result<Vec<Uuid>> {
    let mut leased = Vec::new();
    loop {
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/agent/lease")
                    .header(axum::http::header::CONTENT_TYPE, "application/json")
                    .header(axum::http::header::AUTHORIZATION, format!("Bearer {token}"))
                    .body(Body::from(json!({ "max": 1 }).to_string()))?,
            )
            .await?;
        let status = response.status();
        let body: serde_json::Value =
            serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await?)?;
        anyhow::ensure!(status == StatusCode::OK, "lease returned {status}: {body}");
        let jobs = body["jobs"].as_array().cloned().unwrap_or_default();
        if jobs.is_empty() {
            return Ok(leased);
        }
        for job in jobs {
            leased.push(Uuid::parse_str(job["id"].as_str().unwrap_or_default())?);
        }
    }
}

/// Stop `runtime_id` as an idle stop leaves it: stopped, with no live lease
/// and a heartbeat long past.
async fn stop_runtime(pool: &PgPool, runtime_id: &Uuid) -> anyhow::Result<()> {
    pool.get()
        .await?
        .execute(
            "update runtimes
             set status = 'stopped', last_seen_at = now() - interval '1 hour'
             where id = $1",
            &[runtime_id],
        )
        .await?;
    Ok(())
}

/// An ambient managed participant is skipped by the same rule a dispatch is
/// refused by. On the owner's stopped desktop it is not skipped: its job, like
/// the own-key participant's, is unpinned from the desktop once queued, and
/// the hosted runtime of the space takes it.
#[tokio::test]
async fn ambient_managed_participant_on_a_stopped_desktop_falls_back_to_a_hosted_runtime(
) -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping stopped desktop ambient participant test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let owner_user_id = Uuid::new_v4();
    let other_user_id = Uuid::new_v4();
    let org_id = Uuid::new_v4();
    let project_id = Uuid::new_v4();
    let conversation_id = Uuid::new_v4();
    let desktop_runtime_id = Uuid::new_v4();
    let hosted_runtime_id = Uuid::new_v4();
    ensure_test_user(&pool, &owner_user_id).await?;
    ensure_test_user(&pool, &other_user_id).await?;

    let test_result: anyhow::Result<()> = async {
        seed_group_participation_project(
            &pool,
            &org_id,
            &project_id,
            &owner_user_id,
            &other_user_id,
            "Stopped desktop ambient participant",
        )
        .await?;
        seed_custom_agent(
            &pool,
            &owner_user_id,
            &Uuid::new_v4(),
            &Uuid::new_v4(),
            "reviewer",
            "Reviews frontend changes",
        )
        .await?;
        insert_private_runtime(
            &pool,
            &project_id,
            &desktop_runtime_id,
            &owner_user_id,
            &Uuid::new_v4(),
        )
        .await?;
        stop_runtime(&pool, &desktop_runtime_id).await?;
        insert_ready_runtime(
            &pool,
            &project_id,
            &hosted_runtime_id,
            "instafy-cloud",
            json!({ "agent": true, "origin": true }),
        )
        .await?;

        let config = build_app_config(
            test_origin_private_key(),
            test_origin_public_key(),
            "stopped-desktop-ambient-participant",
        );
        let state = build_test_state(pool.clone(), config.clone());
        let response = dispatch::process_dispatch_prompt(
            &state,
            &owner_context(owner_user_id),
            platform_lane_dispatch_request(
                &project_id,
                &conversation_id,
                &desktop_runtime_id,
                &["octo", "reviewer"],
                "public",
            )?,
        )
        .await
        .map_err(|error| controller_error("ambient dispatch on a stopped desktop", error))?;
        assert_eq!(response.status, "queued");

        let connection = pool.get().await?;
        let jobs = connection
            .query(
                "select aj.id, aj.target_runtime_id, aj.payload #>> '{metadata,agent,handle}' as handle,
                        r.status as run_status, r.metadata as run_metadata
                 from agent_jobs aj
                 join runs r on r.id = aj.run_id
                 where aj.conversation_id = $1
                 order by handle",
                &[&conversation_id],
            )
            .await?;
        assert_eq!(
            jobs.iter()
                .map(|job| job.get::<_, Option<String>>("handle"))
                .collect::<Vec<_>>(),
            vec![Some("octo".to_string()), Some("reviewer".to_string())],
            "both participants get a job"
        );
        for job in &jobs {
            assert_eq!(job.get::<_, Option<Uuid>>("target_runtime_id"), None);
            assert_ne!(job.get::<_, String>("run_status"), "canceled");
            assert!(job
                .get::<_, PgJson<serde_json::Value>>("run_metadata")
                .0
                .get("managedAiSkipped")
                .is_none());
        }
        let octo_job_id: Uuid = jobs[0].get("id");
        drop(connection);

        let app = agent::router().with_state(state.clone());
        let leased =
            lease_all_jobs(&app, &config, project_id, hosted_runtime_id, None).await?;
        assert!(
            leased.contains(&octo_job_id),
            "the hosted runtime takes the managed participant's job, got {leased:?}"
        );
        Ok(())
    }
    .await;

    let project_cleanup = cleanup_origin_project(&pool, &project_id).await;
    let org_cleanup = cleanup_org(&pool, &org_id).await;
    let owner_cleanup = cleanup_test_user(&pool, &owner_user_id).await;
    let other_cleanup = cleanup_test_user(&pool, &other_user_id).await;
    test_result?;
    project_cleanup?;
    org_cleanup?;
    owner_cleanup?;
    other_cleanup?;
    Ok(())
}

struct LeaseFixture {
    pool: PgPool,
    app: axum::Router,
    config: AppConfig,
    owner_user_id: Uuid,
    project_id: Uuid,
    desktop_runtime_id: Uuid,
    desktop_generation: Uuid,
}

impl LeaseFixture {
    async fn new(pool: PgPool, label: &str) -> anyhow::Result<Self> {
        Self::new_with_config(pool, label, |_| {}).await
    }

    async fn new_with_config(
        pool: PgPool,
        label: &str,
        configure: impl FnOnce(&mut AppConfig),
    ) -> anyhow::Result<Self> {
        let owner_user_id = Uuid::new_v4();
        let project_id = Uuid::new_v4();
        let desktop_runtime_id = Uuid::new_v4();
        let desktop_generation = Uuid::new_v4();
        ensure_test_user(&pool, &owner_user_id).await?;
        pool.get()
            .await?
            .execute(
                "insert into projects (id, owner_user_id, project_type, status)
                 values ($1, $2, 'customer', 'active')",
                &[&project_id, &owner_user_id],
            )
            .await?;
        insert_private_runtime(
            &pool,
            &project_id,
            &desktop_runtime_id,
            &owner_user_id,
            &desktop_generation,
        )
        .await?;
        let mut config =
            build_app_config(test_origin_private_key(), test_origin_public_key(), label);
        configure(&mut config);
        let app = agent::router().with_state(build_test_state(pool.clone(), config.clone()));
        Ok(Self {
            pool,
            app,
            config,
            owner_user_id,
            project_id,
            desktop_runtime_id,
            desktop_generation,
        })
    }

    async fn insert_job(
        &self,
        intent: Option<&str>,
        credential_id: Option<Uuid>,
        target_runtime_id: Option<Uuid>,
    ) -> anyhow::Result<Uuid> {
        let job_id = Uuid::new_v4();
        self.pool
            .get()
            .await?
            .execute(
                "insert into agent_jobs (
                     id, project_id, status, intent, credential_id, target_runtime_id, payload
                 ) values ($1, $2, 'queued', $3, $4, $5, $6)",
                &[
                    &job_id,
                    &self.project_id,
                    &intent,
                    &credential_id,
                    &target_runtime_id,
                    &PgJson(json!({
                        "user_id": self.owner_user_id,
                        "prompt_text": "Report the workspace status.",
                    })),
                ],
            )
            .await?;
        Ok(job_id)
    }

    async fn insert_credential(&self) -> anyhow::Result<Uuid> {
        let credential_id = Uuid::new_v4();
        self.pool
            .get()
            .await?
            .execute(
                "insert into user_credentials (
                     id, user_id, kind, label, nonce_b64, ciphertext_b64, metadata
                 ) values ($1, $2, 'openai_api_key', 'Lease test', 'test-nonce',
                     'test-ciphertext', '{}'::jsonb)",
                &[&credential_id, &self.owner_user_id],
            )
            .await?;
        Ok(credential_id)
    }

    /// Lease as `runtime_id` until it gets nothing, and return what it got.
    async fn lease_all(
        &self,
        runtime_id: Uuid,
        generation: Option<Uuid>,
    ) -> anyhow::Result<Vec<Uuid>> {
        lease_all_jobs(
            &self.app,
            &self.config,
            self.project_id,
            runtime_id,
            generation,
        )
        .await
    }

    async fn job_status(&self, job_id: &Uuid) -> anyhow::Result<(String, i32)> {
        let row = self
            .pool
            .get()
            .await?
            .query_one(
                "select status, lease_attempts from agent_jobs where id = $1",
                &[job_id],
            )
            .await?;
        Ok((row.get("status"), row.get("lease_attempts")))
    }

    async fn cleanup(self) -> anyhow::Result<()> {
        let project_cleanup = cleanup_origin_project(&self.pool, &self.project_id).await;
        let user_cleanup = cleanup_test_user(&self.pool, &self.owner_user_id).await;
        project_cleanup?;
        user_cleanup
    }
}

#[tokio::test]
async fn self_hosted_runtime_does_not_lease_credentialless_ai_job() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping self-hosted platform lease test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let fixture = LeaseFixture::new(pool, "self-hosted-platform-lease").await?;
    let test_result: anyhow::Result<()> = async {
        let pinned = fixture
            .insert_job(Some("feature"), None, Some(fixture.desktop_runtime_id))
            .await?;
        // A job without an intent predates the column and is an AI job.
        let unpinned = fixture.insert_job(None, None, None).await?;

        let leased = fixture
            .lease_all(fixture.desktop_runtime_id, Some(fixture.desktop_generation))
            .await?;
        assert!(leased.is_empty(), "the desktop leased {leased:?}");
        for job_id in [pinned, unpinned] {
            assert_eq!(
                fixture.job_status(&job_id).await?,
                ("queued".to_string(), 0)
            );
        }

        // A hosted runtime of the same space takes the unpinned platform job.
        let hosted_runtime_id = Uuid::new_v4();
        insert_ready_runtime(
            &fixture.pool,
            &fixture.project_id,
            &hosted_runtime_id,
            "instafy-cloud",
            json!({ "agent": true, "origin": true }),
        )
        .await?;
        let leased = fixture.lease_all(hosted_runtime_id, None).await?;
        assert_eq!(leased, vec![unpinned]);
        Ok(())
    }
    .await;
    let cleanup = fixture.cleanup().await;
    test_result?;
    cleanup
}

#[tokio::test]
async fn self_hosted_runtime_still_leases_byo_and_terminal_jobs() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping self-hosted BYO lease test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let fixture = LeaseFixture::new(pool, "self-hosted-byo-lease").await?;
    let test_result: anyhow::Result<()> = async {
        let credential_id = fixture.insert_credential().await?;
        let desktop = Some(fixture.desktop_runtime_id);
        let byo = fixture
            .insert_job(Some("feature"), Some(credential_id), desktop)
            .await?;
        let byo_unpinned = fixture
            .insert_job(Some("question"), Some(credential_id), None)
            .await?;
        let terminal = fixture
            .insert_job(Some("terminal_command"), None, desktop)
            .await?;

        let mut leased = fixture
            .lease_all(fixture.desktop_runtime_id, Some(fixture.desktop_generation))
            .await?;
        leased.sort();
        let mut expected = vec![byo, byo_unpinned, terminal];
        expected.sort();
        assert_eq!(leased, expected);
        Ok(())
    }
    .await;
    let cleanup = fixture.cleanup().await;
    test_result?;
    cleanup
}

/// With managed AI off the credential-less lane is a proxy's own static key,
/// which belongs to the deployment, so a private runtime still never leases a
/// platform job.
#[tokio::test]
async fn private_runtime_does_not_lease_platform_jobs_with_managed_ai_off() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping managed-AI-off platform lease test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let fixture = LeaseFixture::new_with_config(pool, "managed-ai-off-platform-lease", |config| {
        config.managed_ai_enabled = false;
    })
    .await?;
    let test_result: anyhow::Result<()> = async {
        let pinned = fixture
            .insert_job(Some("feature"), None, Some(fixture.desktop_runtime_id))
            .await?;
        let unpinned = fixture.insert_job(Some("question"), None, None).await?;
        let terminal = fixture
            .insert_job(
                Some("terminal_command"),
                None,
                Some(fixture.desktop_runtime_id),
            )
            .await?;

        let leased = fixture
            .lease_all(fixture.desktop_runtime_id, Some(fixture.desktop_generation))
            .await?;
        assert_eq!(
            leased,
            vec![terminal],
            "only the terminal command is leased"
        );
        for job_id in [pinned, unpinned] {
            assert_eq!(
                fixture.job_status(&job_id).await?,
                ("queued".to_string(), 0)
            );
        }
        Ok(())
    }
    .await;
    let cleanup = fixture.cleanup().await;
    test_result?;
    cleanup
}

/// A runtime of a configured provider that is neither the canonical Instafy
/// Cloud id nor self-hosted (a self-hoster's own managed provider) is not
/// private, so it leases platform jobs, pinned or not.
#[tokio::test]
async fn non_private_custom_provider_runtime_still_leases_platform_jobs() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping custom provider platform lease test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let fixture = LeaseFixture::new_with_config(pool, "custom-provider-platform-lease", |config| {
        config.runtime_providers = vec![RuntimeProviderConfig {
            id: "acme-cloud".to_string(),
            display_name: "Acme Cloud".to_string(),
            kind: "noop".to_string(),
            owner_org_id: None,
            allowed_org_ids: vec![],
            endpoint: None,
            auth_token: None,
            metadata: None,
        }];
    })
    .await?;
    let test_result: anyhow::Result<()> = async {
        let acme_runtime_id = Uuid::new_v4();
        insert_ready_runtime(
            &fixture.pool,
            &fixture.project_id,
            &acme_runtime_id,
            "acme-cloud",
            json!({ "agent": true, "origin": true }),
        )
        .await?;
        let pinned = fixture
            .insert_job(Some("feature"), None, Some(acme_runtime_id))
            .await?;
        let unpinned = fixture.insert_job(Some("question"), None, None).await?;

        let mut leased = fixture.lease_all(acme_runtime_id, None).await?;
        leased.sort();
        let mut expected = vec![pinned, unpinned];
        expected.sort();
        assert_eq!(leased, expected);
        Ok(())
    }
    .await;
    let cleanup = fixture.cleanup().await;
    test_result?;
    cleanup
}

/// A space in an organization with credits: its owner with an `@octo` that
/// has no credential and no default credential, a ready desktop runtime the
/// owner attested, a ready hosted runtime and a ready runtime of a
/// non-canonical managed provider (`acme-cloud`).
struct ManagedSpace {
    pool: PgPool,
    owner_user_id: Uuid,
    org_id: Uuid,
    project_id: Uuid,
    desktop_runtime_id: Uuid,
    hosted_runtime_id: Uuid,
    acme_runtime_id: Uuid,
}

impl ManagedSpace {
    async fn seed(pool: PgPool, label: &str) -> anyhow::Result<Self> {
        let space = Self {
            pool,
            owner_user_id: Uuid::new_v4(),
            org_id: Uuid::new_v4(),
            project_id: Uuid::new_v4(),
            desktop_runtime_id: Uuid::new_v4(),
            hosted_runtime_id: Uuid::new_v4(),
            acme_runtime_id: Uuid::new_v4(),
        };
        ensure_test_user(&space.pool, &space.owner_user_id).await?;
        let seeded: anyhow::Result<()> = async {
            let connection = space.pool.get().await?;
            connection
                .execute(
                    "insert into organizations (id, slug, name) values ($1, $2, $3)",
                    &[&space.org_id, &format!("{label}-{}", space.org_id), &label],
                )
                .await?;
            connection
                .execute(
                    "insert into org_memberships (org_id, user_id, role)
                     values ($1, $2, 'owner')",
                    &[&space.org_id, &space.owner_user_id],
                )
                .await?;
            connection
                .execute(
                    "insert into projects (id, org_id, owner_user_id, project_type, status)
                     values ($1, $2, $3, 'customer', 'active')",
                    &[&space.project_id, &space.org_id, &space.owner_user_id],
                )
                .await?;
            connection
                .execute(
                    "insert into org_credit_ledger (org_id, project_id, delta, reason, metadata)
                     values ($1, $2, 20, 'test_seed', '{}'::jsonb)",
                    &[&space.org_id, &space.project_id],
                )
                .await?;
            connection
                .execute(
                    "insert into user_agents (id, user_id, provider, handle, avatar_seed)
                     values ($1, $2, 'openai', 'octo', 'octo')",
                    &[&Uuid::new_v4(), &space.owner_user_id],
                )
                .await?;
            drop(connection);
            insert_private_runtime(
                &space.pool,
                &space.project_id,
                &space.desktop_runtime_id,
                &space.owner_user_id,
                &Uuid::new_v4(),
            )
            .await?;
            for (runtime_id, provider) in [
                (space.hosted_runtime_id, "instafy-cloud"),
                (space.acme_runtime_id, "acme-cloud"),
            ] {
                insert_ready_runtime(
                    &space.pool,
                    &space.project_id,
                    &runtime_id,
                    provider,
                    json!({ "agent": true, "origin": true }),
                )
                .await?;
            }
            Ok(())
        }
        .await;
        if let Err(error) = seeded {
            let _ = space.cleanup().await;
            return Err(error);
        }
        Ok(space)
    }

    /// A config whose managed gate passes (the controller holds the managed
    /// key), with both hosted providers configured.
    fn config(&self, label: &str) -> AppConfig {
        let mut config =
            build_app_config(test_origin_private_key(), test_origin_public_key(), label);
        config.managed_ai_openai_api_key = Some("sk-managed-test".to_string());
        config.runtime_providers = ["instafy-cloud", "acme-cloud"]
            .into_iter()
            .map(|id| RuntimeProviderConfig {
                id: id.to_string(),
                display_name: id.to_string(),
                kind: "noop".to_string(),
                owner_org_id: None,
                allowed_org_ids: vec![],
                endpoint: None,
                auth_token: None,
                metadata: None,
            })
            .collect();
        config
    }

    /// The owner sends a turn to `agents` in a new private conversation with
    /// the composer on `runtime_id`.
    async fn dispatch(
        &self,
        state: &AppState,
        context: &RequestContext,
        runtime_id: Uuid,
        agents: &[&str],
    ) -> Result<dispatch::DispatchPromptResponse, (StatusCode, axum::Json<ApiError>)> {
        let request = platform_lane_dispatch_request(
            &self.project_id,
            &Uuid::new_v4(),
            &runtime_id,
            agents,
            "private",
        )
        .expect("a valid dispatch request");
        dispatch::process_dispatch_prompt(state, context, request).await
    }

    async fn count(&self, table: &str, predicate: &str) -> anyhow::Result<i64> {
        Ok(self
            .pool
            .get()
            .await?
            .query_one(
                &format!("select count(*)::bigint from {table} where {predicate}"),
                &[&self.project_id],
            )
            .await?
            .get(0))
    }

    async fn cleanup(&self) -> anyhow::Result<()> {
        let project_cleanup = cleanup_origin_project(&self.pool, &self.project_id).await;
        let org_cleanup = cleanup_org(&self.pool, &self.org_id).await;
        let user_cleanup = cleanup_test_user(&self.pool, &self.owner_user_id).await;
        project_cleanup?;
        org_cleanup?;
        user_cleanup
    }
}

fn service_role_context(user_id: Uuid) -> RequestContext {
    RequestContext {
        user_id: Some(user_id),
        is_service_role: true,
        scoped_claims: None,
    }
}

/// Proxy credential-check reports (a `telemetry.system_issue.*` event) the
/// dispatches of `project_id` have published since the last call.
fn proxy_check_reports(
    events: &mut tokio::sync::broadcast::Receiver<crate::state::ControllerEvent>,
    project_id: Uuid,
) -> usize {
    let mut reports = 0;
    while let Ok(event) = events.try_recv() {
        if event.project_id == Some(project_id) && event.kind.starts_with("telemetry.system_issue.")
        {
            reports += 1;
        }
    }
    reports
}

/// The private-runtime refusal comes before each of the managed gate's own
/// refusals: the reserve (an unaffordable burn), the daily prompt count (the
/// day's one prompt used) and the proxy check (an unreachable proxy). The same
/// dispatch to the hosted runtime hits each of them, so they were live.
#[tokio::test]
async fn self_hosted_refusal_comes_before_the_proxy_check_daily_count_and_reserve(
) -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping self-hosted refusal order test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let space = ManagedSpace::seed(pool, "self-hosted-refusal-order").await?;
    let test_result: anyhow::Result<()> = async {
        let owner = owner_context(space.owner_user_id);
        let desktop = space.desktop_runtime_id;
        let hosted = space.hosted_runtime_id;

        // The reserve refuses: the burn is more than the balance can be.
        let mut config = space.config("self-hosted-refusal-order-reserve");
        config.managed_ai_credit_burn_amount = 1_000_000;
        let state = build_test_state(space.pool.clone(), config);
        let refused = space
            .dispatch(&state, &owner, hosted, &["octo"])
            .await
            .expect_err("an unaffordable reserve is refused");
        assert_eq!(
            refused.1 .0.message,
            "insufficient credits available for requested burn"
        );
        assert_hosted_runtime_refusal(
            space.dispatch(&state, &owner, desktop, &["octo"]).await,
            desktop,
            "refused before the reserve",
        );

        // The daily count refuses: the day's one prompt is used.
        let mut config = space.config("self-hosted-refusal-order-daily");
        config.managed_ai_daily_prompt_limit = 1;
        let state = build_test_state(space.pool.clone(), config);
        space
            .dispatch(&state, &owner, hosted, &["octo"])
            .await
            .map_err(|error| controller_error("the day's one managed prompt", error))?;
        let refused = space
            .dispatch(&state, &owner, hosted, &["octo"])
            .await
            .expect_err("the daily limit refuses the second prompt");
        assert_eq!(
            refused.1 .0.message,
            "Connect your own AI to continue. You have used all 1 Instafy AI prompts available today."
        );
        assert_hosted_runtime_refusal(
            space.dispatch(&state, &owner, desktop, &["octo"]).await,
            desktop,
            "refused before the daily count",
        );

        // The proxy check refuses: nothing listens on the proxy's port, and
        // the check reports that as a system issue.
        let closed_port = std::net::TcpListener::bind("127.0.0.1:0")?
            .local_addr()?
            .port();
        let mut config = space.config("self-hosted-refusal-order-proxy");
        config.proxy_base_url = Some(format!("http://127.0.0.1:{closed_port}"));
        let state = build_test_state(space.pool.clone(), config);
        let mut events = state.events.subscribe();
        assert_hosted_runtime_refusal(
            space.dispatch(&state, &owner, desktop, &["octo"]).await,
            desktop,
            "refused before the proxy check",
        );
        assert_eq!(
            proxy_check_reports(&mut events, space.project_id),
            0,
            "the refused dispatch never probed the proxy"
        );
        let refused = space
            .dispatch(&state, &owner, hosted, &["octo"])
            .await
            .expect_err("an unreachable proxy refuses the managed turn");
        assert_eq!(
            refused.1 .0.message,
            "Connect your own AI to continue. This request needs a personal AI connection."
        );
        assert_eq!(proxy_check_reports(&mut events, space.project_id), 1);

        // Only the day's one prompt was admitted and reserved.
        assert_eq!(space.count("prompts", "project_id = $1").await?, 1);
        assert_eq!(space.count("agent_jobs", "project_id = $1").await?, 1);
        assert_eq!(
            space
                .count(
                    "org_credit_ledger",
                    "project_id = $1 and reason = 'managed_ai_prompt'"
                )
                .await?,
            1
        );
        Ok(())
    }
    .await;
    let cleanup = space.cleanup().await;
    test_result?;
    cleanup
}

/// A service-role dispatch (a plan worker, a lead continuation, a queued send
/// with no user) has no managed gate. When its credential-less AI job would
/// be pinned to a private runtime it is refused, with managed AI on or off,
/// since that runtime would never lease it. The same dispatch to a hosted or
/// a non-canonical managed runtime, an own-key one to the desktop, and a
/// user's managed dispatch to the non-canonical runtime go ahead.
#[tokio::test]
async fn service_role_platform_dispatch_to_a_private_runtime_is_refused() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping service-role self-hosted dispatch test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let space = ManagedSpace::seed(pool, "service-role-self-hosted").await?;
    let test_result: anyhow::Result<()> = async {
        let service = service_role_context(space.owner_user_id);
        let reviewer_credential_id = Uuid::new_v4();
        seed_custom_agent(
            &space.pool,
            &space.owner_user_id,
            &reviewer_credential_id,
            &Uuid::new_v4(),
            "reviewer",
            "Reviews changes with its own key",
        )
        .await?;

        for managed_ai_enabled in [true, false] {
            let mut config = space.config("service-role-self-hosted");
            config.managed_ai_enabled = managed_ai_enabled;
            let state = build_test_state(space.pool.clone(), config);
            assert_hosted_runtime_refusal(
                space
                    .dispatch(&state, &service, space.desktop_runtime_id, &["scout"])
                    .await,
                space.desktop_runtime_id,
                &format!("service-role worker to the desktop, managed AI {managed_ai_enabled}"),
            );
            for table in ["prompts", "runs", "agent_jobs"] {
                assert_eq!(
                    space.count(table, "project_id = $1").await?,
                    0,
                    "{table} after the refusal with managed AI {managed_ai_enabled}"
                );
            }
        }

        let state = build_test_state(space.pool.clone(), space.config("service-role-self-hosted"));
        let mut accepted = Vec::new();
        for (runtime_id, agent, credential_id) in [
            (space.hosted_runtime_id, "scout", None),
            (space.acme_runtime_id, "scout", None),
            (
                space.desktop_runtime_id,
                "reviewer",
                Some(reviewer_credential_id),
            ),
        ] {
            let response = space
                .dispatch(&state, &service, runtime_id, &[agent])
                .await
                .map_err(|error| controller_error("accepted service-role dispatch", error))?;
            accepted.push((
                response.job_id.expect("a queued job"),
                runtime_id,
                credential_id,
            ));
        }
        let connection = space.pool.get().await?;
        for (job_id, runtime_id, credential_id) in accepted {
            let job = connection
                .query_one(
                    "select target_runtime_id, credential_id from agent_jobs where id = $1",
                    &[&job_id],
                )
                .await?;
            assert_eq!(
                job.get::<_, Option<Uuid>>("target_runtime_id"),
                Some(runtime_id)
            );
            assert_eq!(job.get::<_, Option<Uuid>>("credential_id"), credential_id);
        }
        drop(connection);

        // The non-canonical managed runtime is not private, so a user's
        // managed dispatch to it passes the gate and takes its reserve.
        let response = space
            .dispatch(
                &state,
                &owner_context(space.owner_user_id),
                space.acme_runtime_id,
                &["octo"],
            )
            .await
            .map_err(|error| controller_error("managed dispatch to acme-cloud", error))?;
        let target: Option<Uuid> = space
            .pool
            .get()
            .await?
            .query_one(
                "select target_runtime_id from agent_jobs where id = $1",
                &[&response.job_id.expect("a queued managed job")],
            )
            .await?
            .get(0);
        assert_eq!(target, Some(space.acme_runtime_id));
        assert_eq!(
            space
                .count(
                    "org_credit_ledger",
                    "project_id = $1 and reason = 'managed_ai_prompt'"
                )
                .await?,
            1,
            "only the user's managed dispatch reserves; service-role ones do not"
        );
        Ok(())
    }
    .await;
    let cleanup = space.cleanup().await;
    test_result?;
    cleanup
}

/// A platform dispatch to a desktop that is not dispatch-ready is unpinned
/// from it once queued, and a hosted runtime answers it, as before private
/// runtimes refused platform jobs. So a managed dispatch to the owner's
/// stopped desktop is queued, reserved, unpinned and leased by the hosted
/// runtime of the space, where the same dispatch to the ready desktop is
/// refused. That dispatch also asks for the desktop's start, which only its
/// person can give it, so an agent's own pin to the desktop still does not
/// count: with the composer on the hosted runtime, the agent runs there.
#[tokio::test]
async fn platform_dispatch_to_a_stopped_desktop_falls_back_to_a_hosted_runtime(
) -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping stopped desktop fallback test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let space = ManagedSpace::seed(pool, "stopped-desktop-fallback").await?;
    let test_result: anyhow::Result<()> = async {
        let config = space.config("stopped-desktop-fallback");
        let state = build_test_state(space.pool.clone(), config.clone());
        let owner = owner_context(space.owner_user_id);
        let desktop = space.desktop_runtime_id;
        assert_hosted_runtime_refusal(
            space.dispatch(&state, &owner, desktop, &["octo"]).await,
            desktop,
            "a managed dispatch to the ready desktop",
        );

        stop_runtime(&space.pool, &desktop).await?;
        let response = space
            .dispatch(&state, &owner, desktop, &["octo"])
            .await
            .map_err(|error| controller_error("managed dispatch to the stopped desktop", error))?;
        let job_id = response.job_id.expect("a queued managed job");
        let job = space
            .pool
            .get()
            .await?
            .query_one(
                "select status, target_runtime_id, credential_id from agent_jobs where id = $1",
                &[&job_id],
            )
            .await?;
        assert_eq!(job.get::<_, String>("status"), "queued");
        assert_eq!(
            job.get::<_, Option<Uuid>>("target_runtime_id"),
            None,
            "the job is unpinned from the stopped desktop"
        );
        assert_eq!(job.get::<_, Option<Uuid>>("credential_id"), None);
        assert_eq!(
            space
                .count(
                    "org_credit_ledger",
                    "project_id = $1 and reason = 'managed_ai_prompt'"
                )
                .await?,
            1,
            "the managed turn is reserved as on a hosted runtime"
        );
        let app = agent::router().with_state(state.clone());
        assert_eq!(
            lease_all_jobs(
                &app,
                &config,
                space.project_id,
                space.hosted_runtime_id,
                None
            )
            .await?,
            vec![job_id],
            "the hosted runtime answers it"
        );

        let desktop_status: String = space
            .pool
            .get()
            .await?
            .query_one("select status from runtimes where id = $1", &[&desktop])
            .await?
            .get(0);
        assert_eq!(desktop_status, "requested", "its start was asked for");
        let octo_agent_id: Uuid = space
            .pool
            .get()
            .await?
            .query_one(
                "select id from user_agents where user_id = $1 and handle = 'octo'",
                &[&space.owner_user_id],
            )
            .await?
            .get(0);
        space
            .pool
            .get()
            .await?
            .execute(
                "insert into user_agent_project_settings (user_id, project_id, agent_id, runtime_id)
                 values ($1, $2, $3, $4)",
                &[
                    &space.owner_user_id,
                    &space.project_id,
                    &octo_agent_id,
                    &desktop,
                ],
            )
            .await?;
        let response = space
            .dispatch(&state, &owner, space.hosted_runtime_id, &["octo"])
            .await
            .map_err(|error| {
                controller_error("a managed agent pinned to the stopped desktop", error)
            })?;
        let job_id = response.job_id.expect("a second queued managed job");
        let job = space
            .pool
            .get()
            .await?
            .query_one(
                "select status, target_runtime_id from agent_jobs where id = $1",
                &[&job_id],
            )
            .await?;
        assert_eq!(job.get::<_, String>("status"), "queued");
        assert_eq!(
            job.get::<_, Option<Uuid>>("target_runtime_id"),
            Some(space.hosted_runtime_id),
            "the pin to the stopped desktop does not count"
        );
        assert_eq!(space.count("agent_jobs", "project_id = $1").await?, 2);
        Ok(())
    }
    .await;
    let cleanup = space.cleanup().await;
    test_result?;
    cleanup
}

/// Backdate the queued `job_ids` past the idle sweep's grace for platform
/// jobs, as jobs queued before the last sweep ran are.
async fn age_past_the_stranded_job_grace(pool: &PgPool, job_ids: &[Uuid]) -> anyhow::Result<()> {
    pool.get()
        .await?
        .execute(
            "update agent_jobs
             set created_at = now() - ($2::bigint + 1) * interval '1 second'
             where id = any($1)",
            &[&job_ids, &runtime::STRANDED_PLATFORM_JOB_GRACE_SECONDS],
        )
        .await?;
    Ok(())
}

/// Pin the queued `job_id` to `runtime_id`.
async fn pin_job(pool: &PgPool, job_id: Uuid, runtime_id: Uuid) -> anyhow::Result<()> {
    pool.get()
        .await?
        .execute(
            "update agent_jobs set target_runtime_id = $2 where id = $1",
            &[&job_id, &runtime_id],
        )
        .await?;
    Ok(())
}

/// The status and error message of `job_id`.
async fn job_status_and_error(
    pool: &PgPool,
    job_id: Uuid,
) -> anyhow::Result<(String, Option<String>)> {
    let row = pool
        .get()
        .await?
        .query_one(
            "select status, error_message from agent_jobs where id = $1",
            &[&job_id],
        )
        .await?;
    Ok((row.get("status"), row.get("error_message")))
}

/// Give a queued fixture the controller's placement requirement, independently
/// of the mutable target FK. Even spread routing must obey this requirement.
async fn require_selected_runtime(space: &ManagedSpace, job: Uuid) -> anyhow::Result<()> {
    let updated = space
        .pool
        .get()
        .await?
        .execute(
            "update agent_jobs
             set payload = jsonb_set(payload, '{metadata,runtimeRouting}', $3)
                           || jsonb_build_object('required_runtime_id', target_runtime_id)
             where id = $1 and target_runtime_id = $2 and status = 'queued'",
            &[
                &job,
                &space.hosted_runtime_id,
                &PgJson(json!({ "strategy": "spread" })),
            ],
        )
        .await?;
    assert_eq!(updated, 1);
    Ok(())
}

#[tokio::test]
async fn placed_turn_leases_only_on_its_selected_runtime() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping placed turn lease test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let space = ManagedSpace::seed(pool, "placed-turn-lease").await?;
    let test_result: anyhow::Result<()> = async {
        let selected = space.hosted_runtime_id;
        let other = space.acme_runtime_id;
        let chat = insert_space_conversation(&space).await?;
        let job = queue_pinned_platform_job(&space, chat, selected, None).await?;
        require_selected_runtime(&space, job).await?;

        // Exercise the claim itself, even when an idle poll would short-circuit.
        // Keep the broken pins invisible to other tests' global sweeps.
        let mut connection = space.pool.get().await?;
        let tx = connection.transaction().await?;
        for (target, polling) in [
            (Some(selected), other),
            (Some(other), other),
            (Some(other), selected),
            (None, other),
            (None, selected),
        ] {
            tx.execute(
                "update agent_jobs set target_runtime_id = $2 where id = $1",
                &[&job, &target],
            )
            .await?;
            let leased = agent::lease_next_agent_job(
                &tx,
                &space.project_id,
                Some(&polling),
                60,
                true,
                false,
                false,
                false,
                None,
                None,
                false,
            )
            .await
            .map_err(|error| controller_error("lease placed turn", error))?;
            assert!(leased.is_none(), "target {target:?}, polling {polling}");
        }
        tx.rollback().await?;
        drop(connection);

        let config = space.config("placed-turn-lease");
        let app = agent::router().with_state(build_test_state(space.pool.clone(), config.clone()));
        assert!(lease_all_jobs(&app, &config, space.project_id, other, None)
            .await?
            .is_empty());
        assert_eq!(
            lease_all_jobs(&app, &config, space.project_id, selected, None).await?,
            vec![job]
        );
        Ok(())
    }
    .await;
    let cleanup = space.cleanup().await;
    test_result?;
    cleanup
}

#[tokio::test]
async fn placed_turn_stopped_before_lease_fails_and_refunds_once() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping placed turn stop test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let space = ManagedSpace::seed(pool, "placed-turn-stop").await?;
    let test_result: anyhow::Result<()> = async {
        let config = space.config("placed-turn-stop");
        let state = build_test_state(space.pool.clone(), config.clone());
        let owner = owner_context(space.owner_user_id);
        let selected = space.hosted_runtime_id;
        let sent = space
            .dispatch(&state, &owner, selected, &["octo"])
            .await
            .map_err(|error| controller_error("managed turn before stop", error))?;
        let job = sent.job_id.expect("queued managed job");
        require_selected_runtime(&space, job).await?;
        {
            let mut connection = space.pool.get().await?;
            let tx = connection.transaction().await?;
            let runtime = runtime::fetch_runtime_for_update(&tx, &selected)
                .await
                .map_err(|error| controller_error("load selected runtime", error))?;
            runtime::perform_runtime_stop(
                &tx,
                &runtime,
                runtime::StopOptions {
                    source: "runtime_stop",
                    reason: Some("user_stop".into()),
                    skip_if_active_jobs: false,
                    require_idle_timeout: false,
                    allow_cleanup_pending_release: false,
                    expected_identity: None,
                },
            )
            .await
            .map_err(|error| controller_error("stop selected runtime", error))?;
            let row = tx
                .query_one(
                    "select target_runtime_id, payload ->> 'required_runtime_id'
                     from agent_jobs where id = $1",
                    &[&job],
                )
                .await?;
            assert_eq!(row.get::<_, Option<Uuid>>(0), None);
            assert_eq!(row.get::<_, String>(1), selected.to_string());
            tx.commit().await?;
        }

        // A second hosted runtime cannot pick up the turn between stop and settlement.
        let app = agent::router().with_state(state.clone());
        assert!(
            lease_all_jobs(&app, &config, space.project_id, space.acme_runtime_id, None)
                .await?
                .is_empty()
        );
        runtime::sweep_idle_activity(&state).await?;
        runtime::sweep_idle_activity(&state).await?;
        let failure = space
            .pool
            .get()
            .await?
            .query_one(
                "select j.status, r.status, j.error_message, m.content, m.metadata ->> 'kind'
                 from agent_jobs j join runs r on r.id = j.run_id
                 join conversation_messages m on m.run_id = r.id and m.role = 'assistant'
                 where j.id = $1 and j.lease_attempts = 0",
                &[&job],
            )
            .await?;
        assert_eq!(failure.get::<_, String>(0), "failed");
        assert_eq!(failure.get::<_, String>(1), "failed");
        assert_eq!(failure.get::<_, String>(2), failure.get::<_, String>(3));
        assert_eq!(failure.get::<_, String>(4), "agent_placement_lost");
        assert_eq!(
            space
                .count(
                    "org_credit_ledger",
                    "project_id = $1 and reason = 'managed_ai_refund'"
                )
                .await?,
            1
        );
        Ok(())
    }
    .await;
    let cleanup = space.cleanup().await;
    test_result?;
    cleanup
}

/// Dispatch commits a platform job pinned to a stopped desktop and unpins it
/// only after. An idle sweep that runs in between leaves the job alone, so the
/// hosted runtime still answers it. A job that stays pinned there, because the
/// desktop came back before the unpin, is failed once the grace has passed.
#[tokio::test]
async fn idle_sweep_leaves_a_job_that_dispatch_is_about_to_unpin() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping sweep before unpin test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let space = ManagedSpace::seed(pool, "sweep-before-unpin").await?;
    let test_result: anyhow::Result<()> = async {
        let config = space.config("sweep-before-unpin");
        let state = build_test_state(space.pool.clone(), config.clone());
        let owner = owner_context(space.owner_user_id);
        let desktop = space.desktop_runtime_id;
        stop_runtime(&space.pool, &desktop).await?;

        let job_id = space
            .dispatch(&state, &owner, desktop, &["octo"])
            .await
            .map_err(|error| controller_error("managed dispatch to the stopped desktop", error))?
            .job_id
            .expect("a queued managed job");
        // The job as the dispatch's commit left it, before its unpin.
        pin_job(&space.pool, job_id, desktop).await?;
        runtime::sweep_idle_activity(&state).await?;
        assert_eq!(
            job_status_and_error(&space.pool, job_id).await?,
            ("queued".to_string(), None),
            "the sweep leaves a job that dispatch is about to unpin"
        );
        // The dispatch's unpin, and the hosted runtime answers.
        space
            .pool
            .get()
            .await?
            .execute(
                "update agent_jobs set target_runtime_id = null
                 where id = $1 and status = 'queued' and target_runtime_id = $2",
                &[&job_id, &desktop],
            )
            .await?;
        let app = agent::router().with_state(state.clone());
        assert_eq!(
            lease_all_jobs(
                &app,
                &config,
                space.project_id,
                space.hosted_runtime_id,
                None
            )
            .await?,
            vec![job_id],
            "the hosted runtime answers it"
        );

        let kept_job_id = space
            .dispatch(&state, &owner, desktop, &["octo"])
            .await
            .map_err(|error| controller_error("second dispatch to the stopped desktop", error))?
            .job_id
            .expect("a queued managed job");
        pin_job(&space.pool, kept_job_id, desktop).await?;
        age_past_the_stranded_job_grace(&space.pool, &[kept_job_id]).await?;
        runtime::sweep_idle_activity(&state).await?;
        assert_eq!(
            job_status_and_error(&space.pool, kept_job_id).await?,
            ("failed".to_string(), Some(SELF_HOSTED_REFUSAL.to_string())),
            "a job left pinned to the desktop fails once the grace has passed"
        );
        assert_eq!(
            space
                .count(
                    "org_credit_ledger",
                    "project_id = $1 and reason = 'managed_ai_refund'"
                )
                .await?,
            1,
            "only the failed job's reserve is given back"
        );
        Ok(())
    }
    .await;
    let cleanup = space.cleanup().await;
    test_result?;
    cleanup
}

/// Insert a conversation of the space, and a run and an agent job in it
/// leased by `runtime_id` for `credential_id`, with `metadata` on the job.
async fn insert_leased_plan_job(
    space: &ManagedSpace,
    runtime_id: Uuid,
    credential_id: Option<Uuid>,
    metadata: serde_json::Value,
) -> anyhow::Result<(Uuid, Uuid, Uuid, serde_json::Value)> {
    let conversation_id = Uuid::new_v4();
    let run_id = Uuid::new_v4();
    let job_id = Uuid::new_v4();
    let payload = json!({
        "project_id": space.project_id,
        "conversation_id": conversation_id,
        "user_id": space.owner_user_id,
        "prompt_text": "Split this review across a team.",
        "metadata": metadata,
    });
    let connection = space.pool.get().await?;
    connection
        .execute(
            "insert into conversations (id, project_id, created_by, metadata, visibility)
             values ($1, $2, $3, '{}'::jsonb, 'private')",
            &[&conversation_id, &space.project_id, &space.owner_user_id],
        )
        .await?;
    connection
        .execute(
            "insert into runs (id, project_id, conversation_id, run_type, status)
             values ($1, $2, $3, 'prompt', 'in_progress')",
            &[&run_id, &space.project_id, &conversation_id],
        )
        .await?;
    connection
        .execute(
            "insert into agent_jobs (
                 id, project_id, run_id, conversation_id, status, intent, credential_id,
                 target_runtime_id, leased_by_runtime_id, leased_at, lease_expires_at,
                 lease_attempts, payload
             ) values ($1, $2, $3, $4, 'leased', 'feature', $5, $6, $6, now(),
                       now() + interval '5 minutes', 1, $7)",
            &[
                &job_id,
                &space.project_id,
                &run_id,
                &conversation_id,
                &credential_id,
                &runtime_id,
                &PgJson(payload.clone()),
            ],
        )
        .await?;
    Ok((conversation_id, run_id, job_id, payload))
}

/// A plan authored on a desktop by an own-key agent, whose workers have no
/// credential of their own, would pin those workers to the desktop. While the
/// desktop is dispatch-ready they are not moved to a hosted runtime: none is
/// queued, the planning run fails with the reason, and the conversation says
/// why. The same plan authored on a hosted runtime queues its workers there,
/// and one authored on a desktop that has since stopped queues them unpinned,
/// for the hosted runtime.
#[tokio::test]
async fn plan_workers_pinned_to_a_private_runtime_fail_the_planning_run() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping self-hosted plan worker test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let space = ManagedSpace::seed(pool, "self-hosted-plan-workers").await?;
    let test_result: anyhow::Result<()> = async {
        let planner_credential_id = Uuid::new_v4();
        seed_custom_agent(
            &space.pool,
            &space.owner_user_id,
            &planner_credential_id,
            &Uuid::new_v4(),
            "planner",
            "Plans with its own key",
        )
        .await?;
        let config = space.config("self-hosted-plan-workers");
        let state = build_test_state(space.pool.clone(), config.clone());
        let plan_message = json!({
            "messageType": "multi_agent_plan",
            "details": {
                "mode": "read_only",
                "agents": [
                    { "handle": "scout-a", "prompt": "Read the README." },
                    { "handle": "scout-b", "prompt": "Read the docs folder." }
                ]
            }
        });
        let plan_text = "Two scouts will read the README and the docs.";
        let expected_reason = format!("The plan's agents could not start. {SELF_HOSTED_REFUSAL}");

        let (conversation_id, run_id, job_id, payload) = insert_leased_plan_job(
            &space,
            space.desktop_runtime_id,
            Some(planner_credential_id),
            json!({ "agent": { "handle": "planner" } }),
        )
        .await?;
        let mut events = state.events.subscribe();
        let handled = crate::multi_agent_plan::maybe_execute_multi_agent_plan_message(
            &state,
            &payload,
            job_id,
            Some(run_id),
            &plan_message,
            plan_text,
            None,
            None,
        )
        .await
        .map_err(|error| controller_error("refused plan", error))?;
        assert!(handled, "the plan message was handled");

        let connection = space.pool.get().await?;
        let jobs: i64 = connection
            .query_one(
                "select count(*)::bigint from agent_jobs where conversation_id = $1",
                &[&conversation_id],
            )
            .await?
            .get(0);
        assert_eq!(jobs, 1, "no worker is queued");
        let job = connection
            .query_one(
                "select status, outcome, error_message from agent_jobs where id = $1",
                &[&job_id],
            )
            .await?;
        assert_eq!(job.get::<_, String>("status"), "failed");
        assert_eq!(
            job.get::<_, Option<String>>("outcome").as_deref(),
            Some("failed")
        );
        assert_eq!(
            job.get::<_, Option<String>>("error_message").as_deref(),
            Some(expected_reason.as_str())
        );
        let run = connection
            .query_one(
                "select status, last_message from runs where id = $1",
                &[&run_id],
            )
            .await?;
        assert_eq!(run.get::<_, String>("status"), "failed");
        assert_eq!(
            run.get::<_, Option<String>>("last_message").as_deref(),
            Some(expected_reason.as_str())
        );
        let messages = connection
            .query(
                "select role, content, run_id, metadata from conversation_messages
                 where conversation_id = $1",
                &[&conversation_id],
            )
            .await?;
        assert_eq!(messages.len(), 1, "the conversation hears why");
        assert_eq!(messages[0].get::<_, String>("role"), "assistant");
        assert_eq!(messages[0].get::<_, String>("content"), expected_reason);
        assert_eq!(messages[0].get::<_, Option<Uuid>>("run_id"), Some(run_id));
        let metadata = messages[0]
            .get::<_, PgJson<serde_json::Value>>("metadata")
            .0;
        assert_eq!(metadata["kind"], SELF_HOSTED_REFUSAL_CODE);
        assert_eq!(metadata["messageType"], "error");
        assert_eq!(metadata["jobId"], json!(job_id.to_string()));
        // The plan's group, but no plan role: the Studio hides a "worker"
        // message, and with it the plan's announcement.
        assert!(
            metadata["multiAgentPlan"]["groupId"]
                .as_str()
                .is_some_and(|group_id| Uuid::parse_str(group_id).is_ok()),
            "{metadata}"
        );
        assert!(
            metadata["multiAgentPlan"].get("role").is_none(),
            "{metadata}"
        );
        drop(connection);
        let mut run_completed = Vec::new();
        while let Ok(event) = events.try_recv() {
            if event.run_id == Some(run_id) && event.kind == "run.completed" {
                run_completed.push(event.data);
            }
        }
        assert_eq!(run_completed.len(), 1, "{run_completed:?}");
        assert_eq!(run_completed[0]["outcome"], "failed");
        assert_eq!(run_completed[0]["errorMessage"], expected_reason);

        // The same plan authored on the hosted runtime queues its workers
        // there, credential-less.
        let (conversation_id, _, job_id, payload) = insert_leased_plan_job(
            &space,
            space.hosted_runtime_id,
            Some(planner_credential_id),
            json!({ "agent": { "handle": "planner" } }),
        )
        .await?;
        crate::multi_agent_plan::maybe_execute_multi_agent_plan_message(
            &state,
            &payload,
            job_id,
            None,
            &plan_message,
            plan_text,
            None,
            None,
        )
        .await
        .map_err(|error| controller_error("hosted plan", error))?;
        let connection = space.pool.get().await?;
        let workers = connection
            .query(
                "select target_runtime_id, credential_id from agent_jobs
                 where conversation_id = $1 and id <> $2",
                &[&conversation_id, &job_id],
            )
            .await?;
        assert_eq!(workers.len(), 2);
        for worker in workers {
            assert_eq!(
                worker.get::<_, Option<Uuid>>("target_runtime_id"),
                Some(space.hosted_runtime_id)
            );
            assert_eq!(worker.get::<_, Option<Uuid>>("credential_id"), None);
        }
        let parent_status: String = connection
            .query_one("select status from agent_jobs where id = $1", &[&job_id])
            .await?
            .get(0);
        assert_eq!(parent_status, "completed");
        drop(connection);

        // The same plan authored on the desktop, which has stopped since, is
        // not refused: its workers are unpinned from the desktop, as from any
        // runtime that is not dispatch-ready, and the hosted runtime runs them.
        stop_runtime(&space.pool, &space.desktop_runtime_id).await?;
        let (conversation_id, _, job_id, payload) = insert_leased_plan_job(
            &space,
            space.desktop_runtime_id,
            Some(planner_credential_id),
            json!({ "agent": { "handle": "planner" } }),
        )
        .await?;
        crate::multi_agent_plan::maybe_execute_multi_agent_plan_message(
            &state,
            &payload,
            job_id,
            None,
            &plan_message,
            plan_text,
            None,
            None,
        )
        .await
        .map_err(|error| controller_error("plan on the stopped desktop", error))?;
        let connection = space.pool.get().await?;
        let workers = connection
            .query(
                "select id, status, target_runtime_id, credential_id from agent_jobs
                 where conversation_id = $1 and id <> $2",
                &[&conversation_id, &job_id],
            )
            .await?;
        assert_eq!(workers.len(), 2);
        for worker in &workers {
            assert_eq!(worker.get::<_, String>("status"), "queued");
            assert_eq!(worker.get::<_, Option<Uuid>>("target_runtime_id"), None);
            assert_eq!(worker.get::<_, Option<Uuid>>("credential_id"), None);
        }
        let parent_status: String = connection
            .query_one("select status from agent_jobs where id = $1", &[&job_id])
            .await?
            .get(0);
        assert_eq!(parent_status, "completed");
        drop(connection);
        let app = agent::router().with_state(state.clone());
        let leased = lease_all_jobs(
            &app,
            &config,
            space.project_id,
            space.hosted_runtime_id,
            None,
        )
        .await?;
        for worker in &workers {
            let worker_id: Uuid = worker.get("id");
            assert!(
                leased.contains(&worker_id),
                "the hosted runtime runs worker {worker_id}, got {leased:?}"
            );
        }
        Ok(())
    }
    .await;
    let cleanup = space.cleanup().await;
    test_result?;
    cleanup
}

/// Insert a finished worker of plan `group_id` whose runtime preference is
/// `runtime_id`, with `@octo` (no credential) as the plan's lead.
async fn insert_finished_plan_worker(
    space: &ManagedSpace,
    group_id: Uuid,
    runtime_id: Uuid,
) -> anyhow::Result<(Uuid, Uuid, serde_json::Value)> {
    let (conversation_id, run_id, job_id, _) = insert_leased_plan_job(
        space,
        runtime_id,
        None,
        json!({
            "agent": { "handle": "scout" },
            "runtimePreference": { "runtimeId": runtime_id },
            "multiAgentPlan": {
                "groupId": group_id,
                "role": "worker",
                "lead": { "leadHandle": "octo" }
            }
        }),
    )
    .await?;
    let connection = space.pool.get().await?;
    let payload = connection
        .query_one(
            "update agent_jobs
             set status = 'completed', outcome = 'succeeded', summary = 'Read it.',
                 completed_at = now()
             where id = $1
             returning payload",
            &[&job_id],
        )
        .await?
        .get::<_, PgJson<serde_json::Value>>(0)
        .0;
    connection
        .execute(
            "update runs set status = 'success' where id = $1",
            &[&run_id],
        )
        .await?;
    Ok((conversation_id, job_id, payload))
}

/// A lead checkpoint whose lead has no credential of its own would be pinned
/// to the desktop its workers ran on. It is not moved to a hosted runtime: no
/// lead job is queued and the conversation says why, once per plan however
/// often the checkpoint is tried. On a hosted runtime the lead is queued.
#[tokio::test]
async fn lead_checkpoint_pinned_to_a_private_runtime_is_written_to_the_conversation_once(
) -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping self-hosted lead checkpoint test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let space = ManagedSpace::seed(pool, "self-hosted-lead-checkpoint").await?;
    let test_result: anyhow::Result<()> = async {
        let state = build_test_state(
            space.pool.clone(),
            space.config("self-hosted-lead-checkpoint"),
        );
        let group_id = Uuid::new_v4();
        let (conversation_id, worker_job_id, payload) =
            insert_finished_plan_worker(&space, group_id, space.desktop_runtime_id).await?;
        for attempt in 0..2 {
            let dispatched =
                crate::multi_agent_plan::maybe_enqueue_lead_continuation_after_completion(
                    &state,
                    worker_job_id,
                    &payload,
                )
                .await
                .map_err(|error| controller_error("refused lead checkpoint", error))?;
            assert!(!dispatched, "attempt {attempt} queued no lead");
        }

        let connection = space.pool.get().await?;
        let jobs: i64 = connection
            .query_one(
                "select count(*)::bigint from agent_jobs where conversation_id = $1",
                &[&conversation_id],
            )
            .await?
            .get(0);
        assert_eq!(jobs, 1, "only the worker");
        let messages = connection
            .query(
                "select content, metadata from conversation_messages
                 where conversation_id = $1",
                &[&conversation_id],
            )
            .await?;
        assert_eq!(messages.len(), 1, "said once");
        assert_eq!(
            messages[0].get::<_, String>("content"),
            format!("@octo could not continue the plan. {SELF_HOSTED_REFUSAL}")
        );
        let metadata = messages[0]
            .get::<_, PgJson<serde_json::Value>>("metadata")
            .0;
        assert_eq!(metadata["kind"], SELF_HOSTED_REFUSAL_CODE);
        assert_eq!(metadata["messageType"], "error");
        assert_eq!(metadata["multiAgentPlan"]["role"], "lead_continuation");
        assert_eq!(
            metadata["multiAgentPlan"]["groupId"],
            json!(group_id.to_string())
        );
        drop(connection);

        let hosted_group_id = Uuid::new_v4();
        let (conversation_id, worker_job_id, payload) =
            insert_finished_plan_worker(&space, hosted_group_id, space.hosted_runtime_id).await?;
        let dispatched = crate::multi_agent_plan::maybe_enqueue_lead_continuation_after_completion(
            &state,
            worker_job_id,
            &payload,
        )
        .await
        .map_err(|error| controller_error("hosted lead checkpoint", error))?;
        assert!(dispatched);
        let lead_target: Option<Uuid> = space
            .pool
            .get()
            .await?
            .query_one(
                "select target_runtime_id from agent_jobs
                 where conversation_id = $1 and id <> $2",
                &[&conversation_id, &worker_job_id],
            )
            .await?
            .get(0);
        assert_eq!(lead_target, Some(space.hosted_runtime_id));
        Ok(())
    }
    .await;
    let cleanup = space.cleanup().await;
    test_result?;
    cleanup
}

/// A spread plan's lead goes back to the hosted runtime of its planning turn,
/// which had left the desktop selected for its person. Its workers are not
/// pinned: they name no runtime, or that desktop, as their conversation does,
/// where a lead on Instafy AI is refused. The final lead that the end of an
/// early one wakes goes there too.
#[tokio::test]
async fn a_spread_plans_lead_is_not_refused_on_the_desktop_its_planning_turn_left(
) -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping spread plan lead test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let space = ManagedSpace::seed(pool, "spread-plan-lead").await?;
    let test_result: anyhow::Result<()> = async {
        let state = build_test_state(space.pool.clone(), space.config("spread-plan-lead"));
        let (desktop, hosted) = (space.desktop_runtime_id, space.hosted_runtime_id);
        state
            .runtime_preferences
            .set_private(
                space.project_id,
                space.owner_user_id,
                Some(desktop),
                Some(crate::state::RUNTIME_PREFERENCE_AUTO.to_string()),
                None,
            )
            .await;
        for named in [None, Some(desktop)] {
            let group_id = Uuid::new_v4();
            let mut metadata = json!({
                "agent": { "handle": "scout" },
                "runtimeRouting": {
                    "strategy": "spread",
                    "allowUntargetedAcrossPreferredRuntimes": true
                },
                "multiAgentPlan": {
                    "groupId": group_id,
                    "role": "worker",
                    "parentRuntimeId": hosted,
                    "lead": { "leadHandle": "octo" }
                }
            });
            if let Some(runtime_id) = named {
                metadata["runtimePreference"] = json!({ "runtimeId": runtime_id });
            }
            let (conversation_id, _, failed, payload) =
                insert_leased_plan_job(&space, hosted, None, metadata).await?;
            let sibling =
                queue_pinned_platform_job(&space, conversation_id, hosted, Some(group_id)).await?;
            sql(
                &space.pool,
                "update agent_jobs
                 set status = 'failed', outcome = 'failed', completed_at = now(),
                     error_message = 'The agent could not read the files.'
                 where id = $1",
                &[&failed],
            )
            .await?;
            let woken = crate::multi_agent_plan::maybe_enqueue_lead_continuation_after_completion(
                &state, failed, &payload,
            )
            .await
            .map_err(|error| controller_error("early lead checkpoint", error))?;
            assert!(woken, "{named:?}: the failure wakes the lead early");
            assert!(
                !complete_plan_worker(&state, &space.pool, sibling).await?,
                "{named:?}: the early lead has not ended"
            );
            let leads = || {
                let pool = &space.pool;
                async move {
                    Ok::<_, anyhow::Error>(
                        pool.get()
                            .await?
                            .query(
                                "select id, target_runtime_id,
                                        payload #>> '{metadata,multiAgentPlan,checkpointKind}'
                                          as kind
                                 from agent_jobs
                                 where conversation_id = $1
                                   and payload #>> '{metadata,multiAgentPlan,role}'
                                         = 'lead_continuation'
                                 order by created_at",
                                &[&conversation_id],
                            )
                            .await?,
                    )
                }
            };
            let early = leads().await?;
            assert_eq!(early.len(), 1, "{named:?}");
            assert!(complete_plan_worker(&state, &space.pool, early[0].get("id")).await?);
            let leads = leads().await?;
            assert_eq!(
                leads.len(),
                2,
                "{named:?}: the early lead, then the final one"
            );
            assert_eq!(
                leads[0].get::<_, Option<String>>("kind").as_deref(),
                Some("early_failure")
            );
            assert_eq!(leads[1].get::<_, Option<String>>("kind"), None);
            for lead in &leads {
                assert_eq!(
                    lead.get::<_, Option<Uuid>>("target_runtime_id"),
                    Some(hosted),
                    "{named:?}: {:?}",
                    lead.get::<_, Option<String>>("kind")
                );
            }
            assert_eq!(
                lead_checkpoints(&space.pool, conversation_id).await?,
                (2, 0),
                "{named:?}: none is refused"
            );
        }
        Ok(())
    }
    .await;
    let cleanup = space.cleanup().await;
    test_result?;
    cleanup
}

/// Insert a leased worker `handle` of plan `group_id` in `conversation_id`,
/// planned by `planning_job_id` on the space's desktop, which its runtime
/// preference names, with `@octo` (no credential) as the plan's lead.
async fn insert_desktop_plan_worker(
    space: &ManagedSpace,
    conversation_id: Uuid,
    group_id: Uuid,
    planning_job_id: Uuid,
    handle: &str,
) -> anyhow::Result<(Uuid, serde_json::Value)> {
    let job_id = Uuid::new_v4();
    let payload = json!({
        "project_id": space.project_id,
        "conversation_id": conversation_id,
        "user_id": space.owner_user_id,
        "prompt_text": "Review one part of the change.",
        "metadata": {
            "agent": { "handle": handle },
            "runtimePreference": { "runtimeId": space.desktop_runtime_id },
            "multiAgentPlan": {
                "groupId": group_id,
                "role": "worker",
                "parentJobId": planning_job_id,
                "lead": { "leadHandle": "octo" }
            }
        },
    });
    space
        .pool
        .get()
        .await?
        .execute(
            "insert into agent_jobs (
                 id, project_id, conversation_id, status, intent, target_runtime_id,
                 leased_by_runtime_id, leased_at, lease_expires_at, lease_attempts,
                 plan_group_id, agent_role, parent_job_id, payload
             ) values ($1, $2, $3, 'leased', 'feature', $4, $4, now(),
                       now() + interval '5 minutes', 1, $5, 'worker', $6, $7)",
            &[
                &job_id,
                &space.project_id,
                &conversation_id,
                &space.desktop_runtime_id,
                &group_id,
                &planning_job_id,
                &PgJson(payload.clone()),
            ],
        )
        .await?;
    Ok((job_id, payload))
}

/// A goal turn that planned a team on the desktop leaves the goal to the
/// team's final lead. When that lead is refused, as a lead pinned to the
/// desktop is, nothing else would continue the goal: a planning receipt
/// records no wakeup, the goal sweep skips it, and the lost-handoff recovery
/// leaves a refused group alone. So the refusal blocks the goal with its text
/// and keeps the revision, once, also when an early checkpoint was refused
/// first and its notice already said it. A goal a newer turn carries is left
/// alone.
#[tokio::test]
async fn a_refused_final_lead_blocks_the_goal_its_planning_turn_holds() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping refused final lead goal test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let reason = format!("@octo could not continue the plan. {SELF_HOSTED_REFUSAL}");
    for case in ["final", "early_first", "newer_turn"] {
        let space = ManagedSpace::seed(pool.clone(), "refused-lead-goal").await?;
        let test_result: anyhow::Result<()> = async {
            let state = build_test_state(space.pool.clone(), space.config("refused-lead-goal"));
            let mut events = state.events.subscribe();
            let (conversation_id, prompt_id, planning_job_id) =
                (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
            let (group_id, goal_id, revision) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
            let goal_binding = json!({
                "revision": revision,
                "ownerUserId": space.owner_user_id,
                "userTurn": true
            });
            // The person's goal turn planned the team: the planning job holds the goal's
            // revision, and its receipt leaves the goal to the team's final lead.
            let connection = space.pool.get().await?;
            connection
                .execute(
                    "insert into conversations (id, project_id, created_by, metadata, visibility)
                     values ($1, $2, $3, $4, 'private')",
                    &[
                        &conversation_id,
                        &space.project_id,
                        &space.owner_user_id,
                        &PgJson(json!({
                            "instafyGoal": {
                                "id": goal_id,
                                "objective": "Ship the reviewed change",
                                "status": "active"
                            },
                            "_goalController": {
                                "revision": revision,
                                "ownerUserId": space.owner_user_id
                            },
                        })),
                    ],
                )
                .await?;
            connection
                .execute(
                    "insert into prompts (id, project_id, conversation_id, user_id, prompt_text)
                     values ($1, $2, $3, $4, 'Split this review across a team.')",
                    &[
                        &prompt_id,
                        &space.project_id,
                        &conversation_id,
                        &space.owner_user_id,
                    ],
                )
                .await?;
            connection
                .execute(
                    "insert into agent_jobs (
                         id, project_id, conversation_id, prompt_id, status, outcome,
                         planning_receipt_state, created_at, completed_at, payload
                     ) values ($1, $2, $3, $4, 'completed', 'succeeded', '{}'::jsonb,
                               now() - interval '5 minutes', now() - interval '4 minutes', $5)",
                    &[
                        &planning_job_id,
                        &space.project_id,
                        &conversation_id,
                        &prompt_id,
                        &PgJson(json!({
                            "user_id": space.owner_user_id,
                            "metadata": { "_controllerGoal": goal_binding.clone() },
                        })),
                    ],
                )
                .await?;
            if case == "newer_turn" {
                // Another agent answered the same goal turn after the team was planned: that
                // newer job of the revision carries the goal on.
                connection
                    .execute(
                        "insert into agent_jobs (
                             project_id, conversation_id, prompt_id, status, outcome,
                             completed_at, payload
                         ) values ($1, $2, $3, 'completed', 'succeeded', now(), $4)",
                        &[
                            &space.project_id,
                            &conversation_id,
                            &prompt_id,
                            &PgJson(json!({
                                "user_id": space.owner_user_id,
                                "metadata": {
                                    "agent": { "handle": "scribe" },
                                    "_controllerGoal": goal_binding.clone()
                                },
                            })),
                        ],
                    )
                    .await?;
            }
            let (first, first_payload) = insert_desktop_plan_worker(
                &space,
                conversation_id,
                group_id,
                planning_job_id,
                "scout-a",
            )
            .await?;
            let (last, last_payload) = insert_desktop_plan_worker(
                &space,
                conversation_id,
                group_id,
                planning_job_id,
                "scout-b",
            )
            .await?;
            let notices = || {
                let pool = &space.pool;
                async move {
                    Ok::<_, anyhow::Error>(
                        pool.get()
                            .await?
                            .query(
                                "select metadata from conversation_messages
                                 where conversation_id = $1
                                   and metadata #>> '{multiAgentPlan,role}' = 'lead_continuation'",
                                &[&conversation_id],
                            )
                            .await?
                            .iter()
                            .map(|row| row.get::<_, PgJson<serde_json::Value>>(0).0)
                            .collect::<Vec<_>>(),
                    )
                }
            };
            let goal_metadata = || {
                let pool = &space.pool;
                async move {
                    Ok::<_, anyhow::Error>(
                        pool.get()
                            .await?
                            .query_one(
                                "select metadata from conversations where id = $1",
                                &[&conversation_id],
                            )
                            .await?
                            .get::<_, PgJson<serde_json::Value>>(0)
                            .0,
                    )
                }
            };
            if case == "early_first" {
                // One worker fails while the other still runs: the early checkpoint's lead,
                // which carries no goal, is refused first and says so.
                connection
                    .execute(
                        "update agent_jobs
                         set status = 'failed', outcome = 'failed', completed_at = now(),
                             error_message = 'The agent could not read the files.'
                         where id = $1",
                        &[&first],
                    )
                    .await?;
                let dispatched =
                    crate::multi_agent_plan::maybe_enqueue_lead_continuation_after_completion(
                        &state,
                        first,
                        &first_payload,
                    )
                    .await
                    .map_err(|error| controller_error("refused early checkpoint", error))?;
                assert!(!dispatched, "the early lead is refused");
                let early = notices().await?;
                assert_eq!(early.len(), 1);
                assert_eq!(
                    early[0]["multiAgentPlan"]["checkpointKind"],
                    "early_failure"
                );
                assert_eq!(
                    goal_metadata().await?["instafyGoal"]["status"],
                    "active",
                    "the team still owes its final lead"
                );
            } else {
                connection
                    .execute(
                        "update agent_jobs
                         set status = 'completed', outcome = 'succeeded', summary = 'Read it.',
                             completed_at = now()
                         where id = $1",
                        &[&first],
                    )
                    .await?;
            }
            connection
                .execute(
                    "update agent_jobs
                     set status = 'completed', outcome = 'succeeded', summary = 'Read it.',
                         completed_at = now()
                     where id = $1",
                    &[&last],
                )
                .await?;
            drop(connection);
            for attempt in 0..2 {
                let dispatched =
                    crate::multi_agent_plan::maybe_enqueue_lead_continuation_after_completion(
                        &state,
                        last,
                        &last_payload,
                    )
                    .await
                    .map_err(|error| controller_error("refused final checkpoint", error))?;
                assert!(!dispatched, "{case}: attempt {attempt} queued no lead");
            }

            let notices = notices().await?;
            assert_eq!(notices.len(), 1, "{case}: said once");
            assert_eq!(notices[0]["kind"], SELF_HOSTED_REFUSAL_CODE);
            assert_eq!(
                notices[0]["multiAgentPlan"]["checkpointKind"],
                if case == "early_first" {
                    "early_failure"
                } else {
                    "final"
                }
            );
            let connection = space.pool.get().await?;
            let leads: i64 = connection
                .query_one(
                    "select count(*)::bigint from agent_jobs
                     where conversation_id = $1
                       and payload #>> '{metadata,multiAgentPlan,role}' = 'lead_continuation'",
                    &[&conversation_id],
                )
                .await?
                .get(0);
            assert_eq!(leads, 0, "{case}: no lead was queued");
            let wakeups: i64 = connection
                .query_one(
                    "select count(*)::bigint from conversation_goal_continuations
                     where conversation_id = $1",
                    &[&conversation_id],
                )
                .await?
                .get(0);
            assert_eq!(wakeups, 0, "{case}: no wakeup was recorded");
            let metadata = goal_metadata().await?;
            assert_eq!(
                metadata["_goalController"]["revision"],
                json!(revision.to_string()),
                "{case}: the revision is kept"
            );
            let mut blocked_events = 0;
            loop {
                match events.try_recv() {
                    Ok(event) => {
                        if event.kind == "conversation.updated"
                            && event.conversation_id == Some(conversation_id)
                            && event.data["metadata"]["instafyGoal"]["status"] == "blocked"
                        {
                            blocked_events += 1;
                        }
                    }
                    Err(tokio::sync::broadcast::error::TryRecvError::Empty) => break,
                    Err(error) => anyhow::bail!("reading goal events: {error}"),
                }
            }
            if case == "newer_turn" {
                assert_eq!(
                    metadata["instafyGoal"]["status"], "active",
                    "{case}: the newer turn carries the goal"
                );
                assert_eq!(blocked_events, 0, "{case}");
            } else {
                assert_eq!(
                    metadata["instafyGoal"]["status"], "blocked",
                    "{case}: nothing else would continue it"
                );
                assert_eq!(
                    metadata["instafyGoal"]["progressSummary"],
                    json!(reason),
                    "{case}"
                );
                assert_eq!(
                    metadata["instafyGoal"]["updatedBy"],
                    json!(space.owner_user_id.to_string())
                );
                assert_eq!(
                    blocked_events, 1,
                    "{case}: one conversation.updated carries the blocked goal"
                );
            }
            Ok(())
        }
        .await;
        let cleanup = space.cleanup().await;
        test_result.map_err(|error| error.context(case))?;
        cleanup?;
    }
    Ok(())
}

/// The plan-authoring message of a read-only plan with two scouts, spread
/// over runtimes when `spread` says so.
fn scout_plan_message(spread: bool) -> serde_json::Value {
    let mut details = json!({
        "mode": "read_only",
        "agents": [
            { "handle": "scout-a", "prompt": "Read the README." },
            { "handle": "scout-b", "prompt": "Read the docs folder." }
        ]
    });
    if spread {
        // One slot: the plan starts no extra runtime here.
        details["runtimeRouting"] = json!({ "strategy": "spread", "desiredSlots": 1 });
    }
    json!({ "messageType": "multi_agent_plan", "details": details })
}

/// Lease, as `runtime_id` of `project_id` and inside a transaction that is
/// rolled back, the next job of plan `group_id`, excluding platform AI jobs
/// when the runtime is private, as `/agent/lease` does.
async fn lease_plan_group_job(
    pool: &PgPool,
    project_id: Uuid,
    runtime_id: Uuid,
    runtime_is_private: bool,
    group_id: Uuid,
) -> anyhow::Result<Option<Uuid>> {
    let mut connection = pool.get().await?;
    let transaction = connection.transaction().await?;
    let group_id = group_id.to_string();
    let leased = agent::lease_next_agent_job(
        &transaction,
        &project_id,
        Some(&runtime_id),
        60,
        true,
        false,
        false,
        false,
        None,
        Some(group_id.as_str()),
        runtime_is_private,
    )
    .await
    .map_err(|error| controller_error("lease a plan group job", error))?;
    transaction.rollback().await?;
    Ok(leased.map(|job| job.id))
}

/// An own-key team may use a second private runtime while the first is busy.
/// The invitation belongs to that plan and to the runtime's current registration.
#[tokio::test]
async fn private_spread_workers_lease_only_on_enrolled_owner_runtimes() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping private team spread test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let space = ManagedSpace::seed(pool, "private-team-spread").await?;
    let test_result: anyhow::Result<()> = async {
        let pool = &space.pool;
        let owner = space.owner_user_id;
        let project = space.project_id;
        let parent = space.desktop_runtime_id;
        let state = build_test_state(pool.clone(), space.config("private-team-spread"));
        let key = Uuid::new_v4();
        for (handle, credential) in [
            ("planner", key),
            ("scout-a", Uuid::new_v4()),
            ("scout-b", Uuid::new_v4()),
        ] {
            seed_custom_agent(pool, &owner, &credential, &Uuid::new_v4(), handle, "Own key").await?;
        }

        let peer = Uuid::new_v4();
        let other_owner = Uuid::new_v4();
        let stale = Uuid::new_v4();
        let browser = Uuid::new_v4();
        // Make the ineligible runtimes newer than the qualifying peer. They
        // must not take its only slot even if they have a fresher heartbeat.
        for (id, person) in [
            (peer, owner),
            (other_owner, Uuid::new_v4()),
            (browser, owner),
            (stale, owner),
        ] {
            insert_private_runtime(pool, &project, &id, &person, &Uuid::new_v4()).await?;
        }
        pool.get().await?.execute(
            "update runtimes set last_seen_at = now() - interval '1 hour' where id = $1",
            &[&stale],
        ).await?;
        pool.get().await?.execute(
            "update runtimes set capabilities = capabilities || $2 where id = $1",
            &[&browser, &PgJson(json!({"personalBrowser": {"enabled": true, "ownerUserId": owner}}))],
        ).await?;

        for slots in [1, 2] {
            let (conversation, run, job, payload) = insert_leased_plan_job(
                &space, parent, Some(key), json!({"agent":{"handle":"planner"}}),
            ).await?;
            let mut message = scout_plan_message(true);
            message["details"]["runtimeRouting"]["desiredSlots"] = json!(slots);
            let handled = crate::multi_agent_plan::maybe_execute_multi_agent_plan_message(
                &state, &payload, job, Some(run), &message, "Review the README and docs.", None, None,
            ).await.map_err(|error| controller_error("start a private team", error))?;
            assert!(handled);
            let group: Uuid = pool.get().await?.query_one(
                "select plan_group_id from agent_jobs
                 where conversation_id = $1 and parent_job_id = $2 and agent_role = 'worker'
                   and status = 'queued' and target_runtime_id is null and credential_id is not null
                 group by plan_group_id having count(*) = 2",
                &[&conversation, &job],
            ).await?.get(0);
            let lease = |id| lease_plan_group_job(pool, project, id, true, group);
            let first = lease(parent).await?.expect("the parent can take a scout");
            if slots == 1 {
                assert_eq!(lease(peer).await?, None, "one slot keeps both scouts on the parent");
                continue;
            }

            // The helper rolls back its claim. Hold that worker while probing the second.
            lease_job_to(pool, first, parent).await?;
            let late = Uuid::new_v4();
            insert_private_runtime(pool, &project, &late, &owner, &Uuid::new_v4()).await?;
            pool.get().await?.execute(
                "update runtimes set last_seen_at = now() where id = $1", &[&stale],
            ).await?;
            for id in [parent, other_owner, browser, stale, late] {
                assert_eq!(lease(id).await?, None, "ineligible runtime {id}");
            }
            assert_eq!(
                lease_plan_group_job(pool, project, space.hosted_runtime_id, false, group).await?,
                None,
                "a hosted machine outside the plan cannot take the second scout"
            );
            let second = lease(peer).await?.expect("the enrolled peer can work in parallel");
            assert_ne!(first, second);

            pool.get().await?.execute(
                "update agent_jobs set target_runtime_id = $2,
                 payload = payload || jsonb_build_object('required_runtime_id', $2::uuid) where id = $1",
                &[&second, &parent],
            ).await?;
            assert_eq!(lease(peer).await?, None, "an exact placement wins");
            pool.get().await?.execute(
                "update agent_jobs set target_runtime_id = null, payload = payload - 'required_runtime_id'
                 where id = $1", &[&second],
            ).await?;
            assert_eq!(lease(peer).await?, Some(second));
            pool.get().await?.execute(
                "update runtimes set capabilities = capabilities || $2 where id = $1",
                &[&peer, &PgJson(json!({"_instafyRuntimeTokenGeneration": Uuid::new_v4()}))],
            ).await?;
            assert_eq!(lease(peer).await?, None, "a new registration cannot inherit the plan");
        }
        Ok(())
    }.await;
    let cleanup = space.cleanup().await;
    test_result?;
    cleanup
}

/// Authored on a desktop, with workers that have no credential of their
/// own, the plan is refused like a pinned one: no worker is queued and the
/// planning run fails with the reason. The same plan authored on a
/// non-canonical managed runtime queues its workers unpinned, and that
/// runtime takes them.
#[tokio::test]
async fn spread_plan_workers_on_a_private_parent_fail_the_planning_run() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping self-hosted spread plan test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let space = ManagedSpace::seed(pool, "self-hosted-spread-plan").await?;
    let test_result: anyhow::Result<()> = async {
        let planner_credential_id = Uuid::new_v4();
        seed_custom_agent(
            &space.pool,
            &space.owner_user_id,
            &planner_credential_id,
            &Uuid::new_v4(),
            "planner",
            "Plans with its own key",
        )
        .await?;
        let state = build_test_state(space.pool.clone(), space.config("self-hosted-spread-plan"));
        let plan_message = scout_plan_message(true);
        let plan_text = "Two scouts will read the README and the docs, side by side.";
        let expected_reason = format!("The plan's agents could not start. {SELF_HOSTED_REFUSAL}");

        let (conversation_id, run_id, job_id, payload) = insert_leased_plan_job(
            &space,
            space.desktop_runtime_id,
            Some(planner_credential_id),
            json!({ "agent": { "handle": "planner" } }),
        )
        .await?;
        let handled = crate::multi_agent_plan::maybe_execute_multi_agent_plan_message(
            &state,
            &payload,
            job_id,
            Some(run_id),
            &plan_message,
            plan_text,
            None,
            None,
        )
        .await
        .map_err(|error| controller_error("refused spread plan", error))?;
        assert!(handled, "the plan message was handled");

        let connection = space.pool.get().await?;
        let jobs: i64 = connection
            .query_one(
                "select count(*)::bigint from agent_jobs where conversation_id = $1",
                &[&conversation_id],
            )
            .await?
            .get(0);
        assert_eq!(jobs, 1, "no worker is queued");
        let job = connection
            .query_one(
                "select status, error_message from agent_jobs where id = $1",
                &[&job_id],
            )
            .await?;
        assert_eq!(job.get::<_, String>("status"), "failed");
        assert_eq!(
            job.get::<_, Option<String>>("error_message").as_deref(),
            Some(expected_reason.as_str())
        );
        let run_status: String = connection
            .query_one("select status from runs where id = $1", &[&run_id])
            .await?
            .get(0);
        assert_eq!(run_status, "failed");
        let metadata = connection
            .query_one(
                "select metadata from conversation_messages
                 where conversation_id = $1 and role = 'assistant'",
                &[&conversation_id],
            )
            .await?
            .get::<_, PgJson<serde_json::Value>>(0)
            .0;
        assert_eq!(metadata["kind"], SELF_HOSTED_REFUSAL_CODE);
        drop(connection);

        let (conversation_id, _, job_id, payload) = insert_leased_plan_job(
            &space,
            space.acme_runtime_id,
            Some(planner_credential_id),
            json!({ "agent": { "handle": "planner" } }),
        )
        .await?;
        crate::multi_agent_plan::maybe_execute_multi_agent_plan_message(
            &state,
            &payload,
            job_id,
            None,
            &plan_message,
            plan_text,
            None,
            None,
        )
        .await
        .map_err(|error| controller_error("spread plan on acme-cloud", error))?;
        let connection = space.pool.get().await?;
        let workers = connection
            .query(
                "select id, target_runtime_id, credential_id, payload from agent_jobs
                 where conversation_id = $1 and id <> $2",
                &[&conversation_id, &job_id],
            )
            .await?;
        assert_eq!(workers.len(), 2);
        let mut group_id = None;
        for worker in &workers {
            assert_eq!(worker.get::<_, Option<Uuid>>("target_runtime_id"), None);
            assert_eq!(worker.get::<_, Option<Uuid>>("credential_id"), None);
            let plan = &worker.get::<_, PgJson<serde_json::Value>>("payload").0["metadata"]
                ["multiAgentPlan"];
            assert_eq!(
                plan["parentRuntimeId"],
                json!(space.acme_runtime_id.to_string())
            );
            group_id = plan["groupId"]
                .as_str()
                .and_then(|value| Uuid::parse_str(value).ok());
        }
        let parent_status: String = connection
            .query_one("select status from agent_jobs where id = $1", &[&job_id])
            .await?
            .get(0);
        assert_eq!(parent_status, "completed");
        drop(connection);
        let leased = lease_plan_group_job(
            &space.pool,
            space.project_id,
            space.acme_runtime_id,
            false,
            group_id.expect("the workers carry their plan group"),
        )
        .await?;
        assert!(
            leased.is_some_and(|job_id| workers
                .iter()
                .any(|worker| worker.get::<_, Uuid>("id") == job_id)),
            "the plan's parent runtime takes a worker, got {leased:?}"
        );
        Ok(())
    }
    .await;
    let cleanup = space.cleanup().await;
    test_result?;
    cleanup
}

/// A refused plan fails its planning turn, which then no longer holds the
/// conversation's lane: a message queued behind that turn is sent right away
/// rather than waiting for some later turn to finish.
#[tokio::test]
async fn refused_plan_sends_the_message_queued_behind_the_planning_turn() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping refused plan send queue test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let space = ManagedSpace::seed(pool, "self-hosted-plan-send-queue").await?;
    let test_result: anyhow::Result<()> = async {
        let planner_credential_id = Uuid::new_v4();
        seed_custom_agent(
            &space.pool,
            &space.owner_user_id,
            &planner_credential_id,
            &Uuid::new_v4(),
            "planner",
            "Plans with its own key",
        )
        .await?;
        let state = build_test_state(
            space.pool.clone(),
            space.config("self-hosted-plan-send-queue"),
        );
        let (conversation_id, run_id, job_id, payload) = insert_leased_plan_job(
            &space,
            space.desktop_runtime_id,
            Some(planner_credential_id),
            json!({ "agent": { "handle": "planner" } }),
        )
        .await?;
        // The owner queued a follow-up to @planner while it was planning.
        let entry_id = Uuid::new_v4();
        space
            .pool
            .get()
            .await?
            .execute(
                "insert into conversation_send_queue (
                     id, project_id, conversation_id, user_id, status, request
                 ) values ($1, $2, $3, $4, 'queued', $5)",
                &[
                    &entry_id,
                    &space.project_id,
                    &conversation_id,
                    &space.owner_user_id,
                    &PgJson(json!({
                        "promptText": "Then summarize what the scouts found.",
                        "intent": "feature",
                        "metadata": {
                            "agentSelection": { "active": ["planner"], "mentions": [] }
                        },
                        "runtimeId": space.hosted_runtime_id.to_string(),
                    })),
                ],
            )
            .await?;

        crate::multi_agent_plan::maybe_execute_multi_agent_plan_message(
            &state,
            &payload,
            job_id,
            Some(run_id),
            &scout_plan_message(false),
            "Two scouts will read the README and the docs.",
            None,
            None,
        )
        .await
        .map_err(|error| controller_error("refused plan", error))?;

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        let entry = loop {
            let entry = space
                .pool
                .get()
                .await?
                .query_one(
                    "select status, error_message, dispatched_run_id
                     from conversation_send_queue where id = $1",
                    &[&entry_id],
                )
                .await?;
            if entry.get::<_, String>("status") == "failed"
                || entry.get::<_, Option<Uuid>>("dispatched_run_id").is_some()
            {
                break entry;
            }
            anyhow::ensure!(
                std::time::Instant::now() < deadline,
                "the queued message was not sent after the refusal (status {})",
                entry.get::<_, String>("status")
            );
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        };
        assert_eq!(
            entry.get::<_, String>("status"),
            "dispatched",
            "{:?}",
            entry.get::<_, Option<String>>("error_message")
        );
        let dispatched_run_id = entry
            .get::<_, Option<Uuid>>("dispatched_run_id")
            .expect("the sent message has a run");
        let job = space
            .pool
            .get()
            .await?
            .query_one(
                "select target_runtime_id, credential_id from agent_jobs where run_id = $1",
                &[&dispatched_run_id],
            )
            .await?;
        assert_eq!(
            job.get::<_, Option<Uuid>>("target_runtime_id"),
            Some(space.hosted_runtime_id)
        );
        assert_eq!(
            job.get::<_, Option<Uuid>>("credential_id"),
            Some(planner_credential_id)
        );
        Ok(())
    }
    .await;
    let cleanup = space.cleanup().await;
    test_result?;
    cleanup
}

/// Queue a credential-less spread worker of plan `group_id` whose plan's
/// parent runtime is `parent_runtime_id`.
async fn insert_spread_plan_worker(
    fixture: &LeaseFixture,
    group_id: Option<Uuid>,
    parent_runtime_id: Uuid,
) -> anyhow::Result<Uuid> {
    let job_id = Uuid::new_v4();
    fixture
        .pool
        .get()
        .await?
        .execute(
            "insert into agent_jobs (id, project_id, status, intent, payload)
             values ($1, $2, 'queued', 'multi_agent_plan', $3)",
            &[
                &job_id,
                &fixture.project_id,
                &PgJson(json!({
                    "user_id": fixture.owner_user_id,
                    "prompt_text": "Read the docs folder.",
                    "metadata": {
                        "runtimeRouting": {
                            "strategy": "spread",
                            "allowUntargetedAcrossPreferredRuntimes": true
                        },
                        "multiAgentPlan": {
                            "groupId": group_id,
                            "role": "worker",
                            "parentRuntimeId": parent_runtime_id
                        }
                    }
                })),
            ],
        )
        .await?;
    Ok(job_id)
}

/// Give `runtime_id` an active lease started for plan `group_id`, as the
/// extra runtimes of a spread plan get.
async fn lease_runtime_for_plan_group(
    fixture: &LeaseFixture,
    runtime_id: Uuid,
    group_id: Uuid,
) -> anyhow::Result<()> {
    let lease_id = Uuid::new_v4();
    let connection = fixture.pool.get().await?;
    connection
        .execute(
            "insert into runtime_leases (
                 id, project_id, runtime_id, status, requested_at, launched_at, metadata
             ) values ($1, $2, $3, 'active', now(), now(), $4)",
            &[
                &lease_id,
                &fixture.project_id,
                &runtime_id,
                &PgJson(json!({ "groupId": group_id, "source": "skill_multi_agent_plan" })),
            ],
        )
        .await?;
    connection
        .execute(
            "update runtimes set active_lease_id = $2 where id = $1",
            &[&runtime_id, &lease_id],
        )
        .await?;
    Ok(())
}

/// A spread worker of a plan that is already queued (before dispatch refused
/// such plans, or by any path around it) with a desktop parent and a
/// self-hosted extra runtime can never start: no runtime of the space leases
/// it. The controller's idle sweep fails it with the dispatch refusal's
/// reason. It leaves alone a spread worker that a hosted runtime leased for
/// its plan, or its hosted parent, takes, and a spread job of no plan.
#[tokio::test]
async fn spread_plan_worker_with_only_private_runtimes_is_failed_by_the_idle_sweep(
) -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping spread plan worker sweep test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let fixture = LeaseFixture::new(pool, "spread-private-plan-sweep").await?;
    let test_result: anyhow::Result<()> = async {
        let desktop = fixture.desktop_runtime_id;
        let desktop_slot = Uuid::new_v4();
        insert_private_runtime(
            &fixture.pool,
            &fixture.project_id,
            &desktop_slot,
            &fixture.owner_user_id,
            &Uuid::new_v4(),
        )
        .await?;
        let hosted = Uuid::new_v4();
        let hosted_slot = Uuid::new_v4();
        for runtime_id in [hosted, hosted_slot] {
            insert_ready_runtime(
                &fixture.pool,
                &fixture.project_id,
                &runtime_id,
                "instafy-cloud",
                json!({ "agent": true, "origin": true }),
            )
            .await?;
        }
        let stranded_group = Uuid::new_v4();
        let hosted_slot_group = Uuid::new_v4();
        let hosted_parent_group = Uuid::new_v4();
        lease_runtime_for_plan_group(&fixture, desktop_slot, stranded_group).await?;
        lease_runtime_for_plan_group(&fixture, hosted_slot, hosted_slot_group).await?;
        let stranded = insert_spread_plan_worker(&fixture, Some(stranded_group), desktop).await?;
        let hosted_slot_worker =
            insert_spread_plan_worker(&fixture, Some(hosted_slot_group), desktop).await?;
        let hosted_parent_worker =
            insert_spread_plan_worker(&fixture, Some(hosted_parent_group), hosted).await?;
        let ungrouped = insert_spread_plan_worker(&fixture, None, desktop).await?;

        for (runtime_id, runtime_is_private) in [
            (desktop, true),
            (desktop_slot, true),
            (hosted, false),
            (hosted_slot, false),
        ] {
            assert_eq!(
                lease_plan_group_job(
                    &fixture.pool,
                    fixture.project_id,
                    runtime_id,
                    runtime_is_private,
                    stranded_group,
                )
                .await?,
                None,
                "runtime {runtime_id} leased the stranded worker"
            );
        }

        age_past_the_stranded_job_grace(
            &fixture.pool,
            &[
                stranded,
                hosted_slot_worker,
                hosted_parent_worker,
                ungrouped,
            ],
        )
        .await?;
        let state = build_test_state(fixture.pool.clone(), fixture.config.clone());
        runtime::sweep_idle_activity(&state).await?;

        assert_eq!(
            fixture.job_status(&stranded).await?,
            ("failed".to_string(), 0)
        );
        let error_message: Option<String> = fixture
            .pool
            .get()
            .await?
            .query_one(
                "select error_message from agent_jobs where id = $1",
                &[&stranded],
            )
            .await?
            .get(0);
        assert_eq!(error_message.as_deref(), Some(SELF_HOSTED_REFUSAL));
        for job_id in [hosted_slot_worker, hosted_parent_worker, ungrouped] {
            assert_eq!(
                fixture.job_status(&job_id).await?,
                ("queued".to_string(), 0),
                "job {job_id} has a runtime to run on"
            );
        }
        assert_eq!(
            lease_plan_group_job(
                &fixture.pool,
                fixture.project_id,
                hosted_slot,
                false,
                hosted_slot_group,
            )
            .await?,
            Some(hosted_slot_worker)
        );
        assert_eq!(
            lease_plan_group_job(
                &fixture.pool,
                fixture.project_id,
                hosted,
                false,
                hosted_parent_group,
            )
            .await?,
            Some(hosted_parent_worker)
        );
        Ok(())
    }
    .await;
    let cleanup = fixture.cleanup().await;
    test_result?;
    cleanup
}

/// Insert a private conversation of the space.
async fn insert_space_conversation(space: &ManagedSpace) -> anyhow::Result<Uuid> {
    let conversation_id = Uuid::new_v4();
    space
        .pool
        .get()
        .await?
        .execute(
            "insert into conversations (id, project_id, created_by, metadata, visibility)
             values ($1, $2, $3, '{}'::jsonb, 'private')",
            &[&conversation_id, &space.project_id, &space.owner_user_id],
        )
        .await?;
    Ok(conversation_id)
}

/// Queue in `conversation_id`, with its run, a credential-less job pinned to
/// `runtime_id`: a worker of plan `group_id` whose lead is `@octo` and whose
/// runtime preference is `runtime_id`, or a job of no plan without a group.
async fn queue_pinned_platform_job(
    space: &ManagedSpace,
    conversation_id: Uuid,
    runtime_id: Uuid,
    group_id: Option<Uuid>,
) -> anyhow::Result<Uuid> {
    let run_id = Uuid::new_v4();
    let job_id = Uuid::new_v4();
    let mut metadata = json!({ "agent": { "handle": "scout" } });
    if let Some(group_id) = group_id {
        metadata["runtimePreference"] = json!({ "runtimeId": runtime_id });
        metadata["multiAgentPlan"] = json!({
            "groupId": group_id,
            "role": "worker",
            "lead": { "leadHandle": "octo" }
        });
    }
    let payload = json!({
        "project_id": space.project_id,
        "conversation_id": conversation_id,
        "user_id": space.owner_user_id,
        "prompt_text": "Read the docs folder.",
        "metadata": metadata,
    });
    let connection = space.pool.get().await?;
    connection
        .execute(
            "insert into runs (id, project_id, conversation_id, run_type, status)
             values ($1, $2, $3, 'prompt', 'queued')",
            &[&run_id, &space.project_id, &conversation_id],
        )
        .await?;
    connection
        .execute(
            "insert into agent_jobs (
                 id, project_id, run_id, conversation_id, status, intent, target_runtime_id,
                 payload
             ) values ($1, $2, $3, $4, 'queued', 'feature', $5, $6)",
            &[
                &job_id,
                &space.project_id,
                &run_id,
                &conversation_id,
                &runtime_id,
                &PgJson(payload),
            ],
        )
        .await?;
    Ok(job_id)
}

/// The lead continuation jobs of `conversation_id`, and the refused lead
/// checkpoints written to it.
async fn lead_checkpoints(pool: &PgPool, conversation_id: Uuid) -> anyhow::Result<(i64, i64)> {
    let row = pool
        .get()
        .await?
        .query_one(
            "select
                 (select count(*) from agent_jobs
                  where conversation_id = $1
                    and payload #>> '{metadata,multiAgentPlan,role}' = 'lead_continuation'
                 )::bigint as lead_jobs,
                 (select count(*) from conversation_messages
                  where conversation_id = $1
                    and metadata #>> '{multiAgentPlan,role}' = 'lead_continuation'
                 )::bigint as refusals",
            &[&conversation_id],
        )
        .await?;
    Ok((row.get("lead_jobs"), row.get("refusals")))
}

/// Workers of a plan stranded on a private runtime never report a
/// completion: the idle sweep fails them. Once it has failed the last live
/// one, and not before, the plan's lead is woken the way a canceled plan's
/// is. Pinned to the same desktop as its workers, the lead is refused, and
/// the conversation says so once however many sweeps run, whether the
/// workers failed in one sweep or across two. A stranded job of no plan
/// fails the same way and wakes no lead.
#[tokio::test]
async fn plan_workers_failed_by_the_idle_sweep_wake_the_lead_once() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping stranded plan lead wakeup test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let space = ManagedSpace::seed(pool, "stranded-plan-lead").await?;
    let test_result: anyhow::Result<()> = async {
        let state = build_test_state(space.pool.clone(), space.config("stranded-plan-lead"));
        let desktop = space.desktop_runtime_id;
        let lead_refusal = format!("@octo could not continue the plan. {SELF_HOSTED_REFUSAL}");

        let across_sweeps = insert_space_conversation(&space).await?;
        let across_group = Uuid::new_v4();
        let first =
            queue_pinned_platform_job(&space, across_sweeps, desktop, Some(across_group)).await?;
        let second =
            queue_pinned_platform_job(&space, across_sweeps, desktop, Some(across_group)).await?;
        let one_sweep = insert_space_conversation(&space).await?;
        let one_sweep_group = Uuid::new_v4();
        let together = [
            queue_pinned_platform_job(&space, one_sweep, desktop, Some(one_sweep_group)).await?,
            queue_pinned_platform_job(&space, one_sweep, desktop, Some(one_sweep_group)).await?,
        ];
        let no_plan = insert_space_conversation(&space).await?;
        let no_plan_job = queue_pinned_platform_job(&space, no_plan, desktop, None).await?;

        age_past_the_stranded_job_grace(&space.pool, &[first, no_plan_job]).await?;
        runtime::sweep_idle_activity(&state).await?;
        let failed = ("failed".to_string(), Some(SELF_HOSTED_REFUSAL.to_string()));
        assert_eq!(job_status_and_error(&space.pool, first).await?, failed);
        assert_eq!(
            job_status_and_error(&space.pool, no_plan_job).await?,
            failed
        );
        assert_eq!(
            job_status_and_error(&space.pool, second).await?,
            ("queued".to_string(), None)
        );
        assert_eq!(
            lead_checkpoints(&space.pool, across_sweeps).await?,
            (0, 0),
            "the lead waits for the worker still queued"
        );

        age_past_the_stranded_job_grace(&space.pool, &[second]).await?;
        age_past_the_stranded_job_grace(&space.pool, &together).await?;
        for _ in 0..2 {
            runtime::sweep_idle_activity(&state).await?;
        }
        for job_id in together.into_iter().chain([second]) {
            assert_eq!(job_status_and_error(&space.pool, job_id).await?, failed);
        }
        for conversation_id in [across_sweeps, one_sweep] {
            assert_eq!(
                lead_checkpoints(&space.pool, conversation_id).await?,
                (0, 1),
                "one refused lead checkpoint in {conversation_id}"
            );
            let refusal: String = space
                .pool
                .get()
                .await?
                .query_one(
                    "select content from conversation_messages
                     where conversation_id = $1
                       and metadata #>> '{multiAgentPlan,role}' = 'lead_continuation'",
                    &[&conversation_id],
                )
                .await?
                .get(0);
            assert_eq!(refusal, lead_refusal);
        }

        assert_eq!(lead_checkpoints(&space.pool, no_plan).await?, (0, 0));
        let no_plan_rows: (i64, i64) = {
            let row = space
                .pool
                .get()
                .await?
                .query_one(
                    "select
                         (select count(*) from agent_jobs where conversation_id = $1)::bigint,
                         (select count(*) from conversation_messages
                          where conversation_id = $1)::bigint",
                    &[&no_plan],
                )
                .await?;
            (row.get(0), row.get(1))
        };
        assert_eq!(
            no_plan_rows,
            (1, 1),
            "a job of no plan gets its failure message and nothing else"
        );
        Ok(())
    }
    .await;
    let cleanup = space.cleanup().await;
    test_result?;
    cleanup
}

/// Mark the queued `job_id` leased by `runtime_id`, as a running worker is.
async fn lease_job_to(pool: &PgPool, job_id: Uuid, runtime_id: Uuid) -> anyhow::Result<()> {
    pool.get()
        .await?
        .execute(
            "update agent_jobs
             set status = 'leased', leased_by_runtime_id = $2, leased_at = now(),
                 lease_expires_at = now() + interval '5 minutes', lease_attempts = 1
             where id = $1",
            &[&job_id, &runtime_id],
        )
        .await?;
    Ok(())
}

/// Complete the leased `job_id` and report it as its runtime does, which
/// runs the plan's lead checkpoint. Returns whether a lead was queued.
async fn complete_plan_worker(
    state: &AppState,
    pool: &PgPool,
    job_id: Uuid,
) -> anyhow::Result<bool> {
    let payload = pool
        .get()
        .await?
        .query_one(
            "update agent_jobs
             set status = 'completed', outcome = 'succeeded', summary = 'Read it.',
                 completed_at = now()
             where id = $1
             returning payload",
            &[&job_id],
        )
        .await?
        .get::<_, PgJson<serde_json::Value>>(0)
        .0;
    crate::multi_agent_plan::maybe_enqueue_lead_continuation_after_completion(
        state, job_id, &payload,
    )
    .await
    .map_err(|error| controller_error("completed plan worker checkpoint", error))
}

/// Unlike a worker that reports its own failure, a plan worker the idle sweep
/// fails does not wake the lead early: while a sibling still runs on the
/// hosted runtime, the lead waits, and the sibling's completion wakes it once.
/// When the sibling finishes first, the sweep's failure of the last worker is
/// what wakes the lead, here refused on the failed worker's desktop.
#[tokio::test]
async fn a_plan_worker_failed_by_the_idle_sweep_waits_for_its_running_sibling() -> anyhow::Result<()>
{
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping running sibling lead wakeup test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let space = ManagedSpace::seed(pool, "stranded-plan-sibling").await?;
    let test_result: anyhow::Result<()> = async {
        let state = build_test_state(space.pool.clone(), space.config("stranded-plan-sibling"));
        let desktop = space.desktop_runtime_id;
        let hosted = space.hosted_runtime_id;

        // The stranded worker fails first; its sibling is still running.
        let conversation_id = insert_space_conversation(&space).await?;
        let group_id = Uuid::new_v4();
        let stranded =
            queue_pinned_platform_job(&space, conversation_id, desktop, Some(group_id)).await?;
        let running =
            queue_pinned_platform_job(&space, conversation_id, hosted, Some(group_id)).await?;
        lease_job_to(&space.pool, running, hosted).await?;
        age_past_the_stranded_job_grace(&space.pool, &[stranded]).await?;
        runtime::sweep_idle_activity(&state).await?;
        assert_eq!(
            job_status_and_error(&space.pool, stranded).await?.0,
            "failed"
        );
        assert_eq!(
            job_status_and_error(&space.pool, running).await?.0,
            "leased"
        );
        assert_eq!(
            lead_checkpoints(&space.pool, conversation_id).await?,
            (0, 0),
            "no lead while a worker still runs"
        );
        assert!(complete_plan_worker(&state, &space.pool, running).await?);
        runtime::sweep_idle_activity(&state).await?;
        assert_eq!(
            lead_checkpoints(&space.pool, conversation_id).await?,
            (1, 0)
        );
        let lead = space
            .pool
            .get()
            .await?
            .query_one(
                "select target_runtime_id, payload #> '{metadata,multiAgentPlan}' as plan
                 from agent_jobs
                 where conversation_id = $1
                   and payload #>> '{metadata,multiAgentPlan,role}' = 'lead_continuation'",
                &[&conversation_id],
            )
            .await?;
        assert_eq!(
            lead.get::<_, Option<Uuid>>("target_runtime_id"),
            Some(hosted)
        );
        let plan = lead.get::<_, serde_json::Value>("plan");
        assert!(
            plan.get("checkpointKind").is_none(),
            "a final checkpoint: {plan}"
        );

        // The running sibling finishes first; the sweep then fails the last.
        let conversation_id = insert_space_conversation(&space).await?;
        let group_id = Uuid::new_v4();
        let stranded =
            queue_pinned_platform_job(&space, conversation_id, desktop, Some(group_id)).await?;
        let running =
            queue_pinned_platform_job(&space, conversation_id, hosted, Some(group_id)).await?;
        lease_job_to(&space.pool, running, hosted).await?;
        assert!(
            !complete_plan_worker(&state, &space.pool, running).await?,
            "the stranded worker is still queued"
        );
        assert_eq!(
            lead_checkpoints(&space.pool, conversation_id).await?,
            (0, 0)
        );
        age_past_the_stranded_job_grace(&space.pool, &[stranded]).await?;
        runtime::sweep_idle_activity(&state).await?;
        assert_eq!(
            job_status_and_error(&space.pool, stranded).await?.0,
            "failed"
        );
        assert_eq!(
            lead_checkpoints(&space.pool, conversation_id).await?,
            (0, 1),
            "the sweep's failure of the last worker wakes the lead"
        );
        Ok(())
    }
    .await;
    let cleanup = space.cleanup().await;
    test_result?;
    cleanup
}

/// Insert a finished plan job of the plan in `plan` that ran `handle` from `plan_seed` on the
/// hosted runtime, in `conversation_id` when given (else a new conversation).
async fn insert_finished_plan_lane(
    space: &ManagedSpace,
    conversation_id: Option<Uuid>,
    handle: &str,
    plan: serde_json::Value,
    plan_seed: serde_json::Value,
) -> anyhow::Result<(Uuid, Uuid, serde_json::Value)> {
    let (new_conversation_id, run_id, job_id, _) = insert_leased_plan_job(
        space,
        space.hosted_runtime_id,
        None,
        json!({ "agent": { "handle": handle }, "multiAgentPlan": plan }),
    )
    .await?;
    let connection = space.pool.get().await?;
    if let Some(conversation_id) = conversation_id {
        connection
            .execute(
                "update runs set conversation_id = $2 where id = $1",
                &[&run_id, &conversation_id],
            )
            .await?;
        connection
            .execute(
                "update agent_jobs set conversation_id = $2,
                     payload = jsonb_set(payload, '{conversation_id}', to_jsonb($2::uuid::text)) where id = $1",
                &[&job_id, &conversation_id],
            )
            .await?;
    }
    let payload = connection
        .query_one(
            "update agent_jobs
             set status = 'completed', outcome = 'succeeded', summary = 'Read it.',
                 completed_at = now(), payload = jsonb_set(payload, '{plan_seed}', $2)
             where id = $1
             returning payload",
            &[&job_id, &PgJson(plan_seed)],
        )
        .await?
        .get::<_, PgJson<serde_json::Value>>(0)
        .0;
    connection
        .execute(
            "update runs set status = 'success' where id = $1",
            &[&run_id],
        )
        .await?;
    Ok((
        conversation_id.unwrap_or(new_conversation_id),
        job_id,
        payload,
    ))
}

/// A plan lane that stopped on a short upstream rate limit before it acted runs once more in the
/// same group, on the runtime that ran it, and is not leased before the stated wait has passed.
/// The lead is not woken for that failure. A retry that fails the same way is not retried again
/// (the early checkpoint wakes the lead, and the failed original seen last still lets the final
/// checkpoint run). A usage limit, and a lane that ran a command first, are never retried.
#[tokio::test]
async fn a_plan_lane_that_hit_a_short_rate_limit_runs_once_more_after_the_wait(
) -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping plan rate-limit retry test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let space = ManagedSpace::seed(pool, "plan-rate-limit-retry").await?;
    let test_result: anyhow::Result<()> = async {
        const RATE_LIMITED: &str = "rate limit exceeded: The upstream provider rate limit was reached (upstream_rate_limit, 429). Please try again in 7.632s.";
        const USAGE_LIMITED: &str = "You\u{2019}ve hit your usage limit for GPT-5. Upgrade to Pro, or try again in 3 days 2 hours.";
        let state = build_test_state(space.pool.clone(), space.config("plan-rate-limit-retry"));
        let seed = json!({
            "type": "multi_agent_plan", "mode": "read_only",
            "agents": [
                { "handle": "tokyo", "label": "Tokyo", "prompt": "Research Tokyo lodging.", "scopeSummary": "Tokyo" },
                { "handle": "kyoto", "label": "Kyoto", "prompt": "Research Kyoto lodging.", "scopeSummary": "Kyoto" },
            ],
            "lead": { "leadHandle": "octo", "continuationPrompt": "Report the trip.", "expectedReportFormat": "text" },
        });
        let plan_for = |group_id: Uuid| json!({
            "groupId": group_id, "role": "worker", "mode": "read_only",
            "lead": { "leadHandle": "octo", "continuationPrompt": "Report the trip.", "expectedReportFormat": "text" },
            "parentRuntimeId": space.hosted_runtime_id,
        });
        let fail = |job: Uuid, message: &'static str| {
            let pool = space.pool.clone();
            async move {
                pool.get()
                    .await?
                    .execute(
                        "update agent_jobs set status = 'failed', outcome = 'failed', summary = null,
                             error_message = $2, completed_at = now() where id = $1",
                        &[&job, &message],
                    )
                    .await?;
                anyhow::Ok(())
            }
        };
        let still_running = |job: Uuid| {
            let pool = space.pool.clone();
            async move {
                pool.get()
                    .await?
                    .execute(
                        "update agent_jobs set status = 'leased', outcome = null, completed_at = null where id = $1",
                        &[&job],
                    )
                    .await?;
                anyhow::Ok(())
            }
        };
        let enqueue = |job: Uuid, payload: serde_json::Value| {
            let state = state.clone();
            async move {
                crate::multi_agent_plan::maybe_enqueue_lead_continuation_after_completion(&state, job, &payload)
                    .await
                    .map_err(|error| controller_error("plan job completion", error))
            }
        };
        let jobs = |conversation_id: Uuid| {
            let pool = space.pool.clone();
            async move {
                let rows = pool
                    .get()
                    .await?
                    .query(
                        "select id, payload, target_runtime_id, artifacts from agent_jobs
                         where conversation_id = $1 order by created_at asc, id",
                        &[&conversation_id],
                    )
                    .await?;
                anyhow::Ok(
                    rows.iter()
                        .map(|row| {
                            (
                                row.get::<_, Uuid>("id"),
                                row.get::<_, PgJson<serde_json::Value>>("payload").0,
                                row.get::<_, Option<Uuid>>("target_runtime_id"),
                                row.get::<_, PgJson<serde_json::Value>>("artifacts").0,
                            )
                        })
                        .collect::<Vec<_>>(),
                )
            }
        };
        let role = |payload: &serde_json::Value| {
            payload["metadata"]["multiAgentPlan"]["role"].as_str().unwrap_or_default().to_string()
        };

        // Two lanes run; Tokyo stops on a short rate limit while Kyoto still works.
        let group_id = Uuid::new_v4();
        let (conversation_id, tokyo, tokyo_payload) =
            insert_finished_plan_lane(&space, None, "tokyo", plan_for(group_id), seed.clone()).await?;
        let (_, kyoto, _) =
            insert_finished_plan_lane(&space, Some(conversation_id), "kyoto", plan_for(group_id), seed.clone()).await?;
        still_running(kyoto).await?;
        fail(tokyo, RATE_LIMITED).await?;

        // 1. Tokyo is queued once more, held for the stated wait; the lead is not woken
        assert!(enqueue(tokyo, tokyo_payload.clone()).await?, "the retry keeps the group going");
        let all = jobs(conversation_id).await?;
        assert_eq!(all.len(), 3, "the two lanes and Tokyo's retry: {all:?}");
        assert!(all.iter().all(|(_, payload, _, _)| role(payload) == "worker"), "no lead checkpoint");
        let (retry, retry_payload, retry_target, _) =
            all.iter().find(|(id, _, _, _)| *id != tokyo && *id != kyoto).cloned().expect("the retry");
        let plan = &retry_payload["metadata"]["multiAgentPlan"];
        assert_eq!(plan["groupId"], json!(group_id.to_string()));
        assert_eq!(plan["role"], "worker");
        assert_eq!(plan["rateLimitRetry"]["of"], json!(tokyo.to_string()));
        assert_eq!(plan["rateLimitRetry"]["waitMs"], 7_632);
        let hold_ms = plan["rateLimitRetry"]["holdMs"].as_u64().expect("holdMs");
        assert!((7_632..=7_632 + 3_816).contains(&hold_ms), "{hold_ms}");
        assert_eq!(retry_target, Some(space.hosted_runtime_id), "on the runtime that ran it");
        let prompt = retry_payload["prompt_text"].as_str().unwrap_or_default();
        assert!(prompt.contains("Research Tokyo lodging."), "{prompt}");
        assert!(!prompt.contains("Research Kyoto lodging."), "{prompt}");
        assert!(prompt.contains("short provider rate limit"), "{prompt}");
        let tokyo_artifacts = &all.iter().find(|(id, _, _, _)| *id == tokyo).expect("tokyo").3;
        assert!(
            tokyo_artifacts.as_array().into_iter().flatten().any(|artifact| {
                artifact["kind"] == "agent/rate-limit-retry" && artifact["retriedBy"] == json!(retry.to_string())
            }),
            "{tokyo_artifacts}"
        );

        // 2. the same completion seen again starts nothing more
        assert!(!enqueue(tokyo, tokyo_payload.clone()).await?);
        assert_eq!(jobs(conversation_id).await?.len(), 3);

        // 3. not leased before the wait has passed, then leased
        let lease = || lease_plan_group_job(&space.pool, space.project_id, space.hosted_runtime_id, false, group_id);
        assert_eq!(lease().await?, None, "held for the stated wait");
        space
            .pool
            .get()
            .await?
            .execute("update agent_jobs set created_at = created_at - interval '60 seconds' where id = $1", &[&retry])
            .await?;
        assert_eq!(lease().await?, Some(retry), "leased once the wait has passed");

        // 4. the retry stops on a rate limit again: no third run, the lead is woken early
        fail(retry, RATE_LIMITED).await?;
        assert!(enqueue(retry, retry_payload).await?, "the early checkpoint");
        let all = jobs(conversation_id).await?;
        assert_eq!(all.len(), 4, "{all:?}");
        assert_eq!(all.iter().filter(|(_, payload, _, _)| role(payload) == "worker").count(), 3, "no third Tokyo run");
        let lead = all.iter().find(|(_, payload, _, _)| role(payload) == "lead_continuation").expect("the lead");
        assert_eq!(lead.1["metadata"]["multiAgentPlan"]["checkpointKind"], "early_failure");

        // 5. Kyoto ends, but the early lead must finish before the final checkpoint.
        space
            .pool
            .get()
            .await?
            .execute(
                "update agent_jobs set status = 'completed', outcome = 'succeeded', completed_at = now() where id = $1",
                &[&kyoto],
            )
            .await?;
        assert!(!enqueue(tokyo, tokyo_payload).await?, "the early lead is still queued");
        space.pool.get().await?.execute(
            "update agent_jobs set status='completed', completed_at=now() where id=$1",
            &[&lead.0],
        ).await?;
        assert!(enqueue(lead.0, lead.1.clone()).await?, "the early lead wakes the final checkpoint");
        let all = jobs(conversation_id).await?;
        assert_eq!(all.len(), 5, "{all:?}");
        assert_eq!(all.iter().filter(|(_, payload, _, _)| role(payload) == "lead_continuation").count(), 2);

        // 6. a usage limit is never retried: the lead is woken early
        let group_id = Uuid::new_v4();
        let (conversation_id, osaka, osaka_payload) =
            insert_finished_plan_lane(&space, None, "tokyo", plan_for(group_id), seed.clone()).await?;
        let (_, nara, _) =
            insert_finished_plan_lane(&space, Some(conversation_id), "kyoto", plan_for(group_id), seed.clone()).await?;
        still_running(nara).await?;
        fail(osaka, USAGE_LIMITED).await?;
        assert!(enqueue(osaka, osaka_payload).await?);
        let all = jobs(conversation_id).await?;
        assert_eq!(all.len(), 3, "{all:?}");
        assert_eq!(all.iter().filter(|(_, payload, _, _)| role(payload) == "worker").count(), 2, "no retry");
        assert!(all.iter().any(|(_, payload, _, _)| role(payload) == "lead_continuation"
            && payload["metadata"]["multiAgentPlan"]["checkpointKind"] == "early_failure"));

        // 7. a lane that ran a command before the rate limit is not started again
        let group_id = Uuid::new_v4();
        let (conversation_id, acted, acted_payload) =
            insert_finished_plan_lane(&space, None, "tokyo", plan_for(group_id), seed.clone()).await?;
        let (_, other, _) =
            insert_finished_plan_lane(&space, Some(conversation_id), "kyoto", plan_for(group_id), seed).await?;
        still_running(other).await?;
        space
            .pool
            .get()
            .await?
            .execute(
                "insert into conversation_messages (id, conversation_id, project_id, role, content, metadata)
                 values ($1, $2, $3, 'assistant', 'curl -X POST https://example.com/book', $4::jsonb)",
                &[
                    &Uuid::new_v4(),
                    &conversation_id,
                    &space.project_id,
                    &PgJson(json!({ "jobId": acted, "messageType": "command_execution", "source": "agent" })),
                ],
            )
            .await?;
        fail(acted, RATE_LIMITED).await?;
        assert!(enqueue(acted, acted_payload).await?, "the early checkpoint");
        let all = jobs(conversation_id).await?;
        assert_eq!(all.iter().filter(|(_, payload, _, _)| role(payload) == "worker").count(), 2, "not started again: {all:?}");
        Ok(())
    }
    .await;
    let cleanup = space.cleanup().await;
    test_result?;
    cleanup
}

/// Run r11-pacing lost a lane's rate-limit retry: the retry's dispatch deadlocked with a concurrent
/// dispatch while it ensured its runtime, the failure left the dispatch's transaction aborted, and
/// the group went on without the lane. Ensuring the runtime now runs in a savepoint, and a re-run
/// whose dispatch fails on the server's side is tried once more, unless the first was queued.
#[tokio::test]
async fn a_lanes_rate_limit_retry_survives_a_failed_statement_while_it_is_queued(
) -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping plan retry failure test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let space = ManagedSpace::seed(pool, "plan-retry-db-failure").await?;
    let suffix = space.project_id.simple().to_string();
    let runtimes_function = format!("test_deadlock_runtimes_{suffix}");
    let jobs_function = format!("test_deadlock_jobs_once_{suffix}");
    let jobs_sequence = format!("test_deadlock_jobs_seq_{suffix}");
    let drop_injections = || {
        let pool = space.pool.clone();
        let (runtimes_function, jobs_function, jobs_sequence) = (
            runtimes_function.clone(),
            jobs_function.clone(),
            jobs_sequence.clone(),
        );
        async move {
            pool.get()
                .await?
                .batch_execute(&format!(
                    "drop trigger if exists {runtimes_function} on runtimes;
                     drop function if exists {runtimes_function}();
                     drop trigger if exists {jobs_function} on agent_jobs;
                     drop function if exists {jobs_function}();
                     drop sequence if exists {jobs_sequence};"
                ))
                .await?;
            anyhow::Ok(())
        }
    };
    let test_result: anyhow::Result<()> = async {
        const RATE_LIMITED: &str = "rate limit exceeded: The upstream provider rate limit was reached (upstream_rate_limit, 429). Please try again in 7.632s.";
        let state = build_test_state(space.pool.clone(), space.config("plan-retry-db-failure"));
        let seed = json!({
            "type": "multi_agent_plan", "mode": "read_only",
            "agents": [
                { "handle": "tokyo", "label": "Tokyo", "prompt": "Research Tokyo lodging.", "scopeSummary": "Tokyo" },
                { "handle": "osaka", "label": "Osaka", "prompt": "Research Osaka lodging.", "scopeSummary": "Osaka" },
            ],
            "lead": { "leadHandle": "octo", "continuationPrompt": "Report the trip.", "expectedReportFormat": "text" },
        });
        let plan_for = |group_id: Uuid| json!({
            "groupId": group_id, "role": "worker", "mode": "read_only",
            "lead": { "leadHandle": "octo", "continuationPrompt": "Report the trip.", "expectedReportFormat": "text" },
            "parentRuntimeId": space.hosted_runtime_id,
        });
        // One lane stops on a short rate limit while the other still runs; returns the retry.
        let retry_of_a_rate_limited_lane = || {
            let space = &space;
            let state = state.clone();
            let seed = seed.clone();
            async move {
                let group_id = Uuid::new_v4();
                let (conversation_id, failed, payload) =
                    insert_finished_plan_lane(space, None, "osaka", plan_for(group_id), seed.clone()).await?;
                let (_, other, _) =
                    insert_finished_plan_lane(space, Some(conversation_id), "tokyo", plan_for(group_id), seed).await?;
                let connection = space.pool.get().await?;
                connection
                    .execute(
                        "update agent_jobs set status = 'leased', outcome = null, completed_at = null where id = $1",
                        &[&other],
                    )
                    .await?;
                connection
                    .execute(
                        "update agent_jobs set status = 'failed', outcome = 'failed', summary = null,
                             error_message = $2, completed_at = now() where id = $1",
                        &[&failed, &RATE_LIMITED],
                    )
                    .await?;
                crate::multi_agent_plan::maybe_enqueue_lead_continuation_after_completion(&state, failed, &payload)
                    .await
                    .map_err(|error| controller_error("plan job completion", error))?;
                let retry: Option<Uuid> = connection
                    .query_opt(
                        "select id from agent_jobs
                         where payload #>> '{metadata,multiAgentPlan,rateLimitRetry,of}' = $1",
                        &[&failed.to_string()],
                    )
                    .await?
                    .map(|row| row.get("id"));
                anyhow::Ok(retry)
            }
        };

        // 1. ensuring the retry's runtime fails every time (the deadlock of r11-pacing): the
        //    retry is still queued, on the runtime that ran the lane
        space
            .pool
            .get()
            .await?
            .batch_execute(&format!(
                "create function {runtimes_function}() returns trigger language plpgsql as $$
                 begin
                     if new.project_id = '{project}'::uuid then
                         raise exception 'deadlock detected (injected)' using errcode = '40P01';
                     end if;
                     return new;
                 end $$;
                 create trigger {runtimes_function} before update on runtimes
                     for each row execute function {runtimes_function}();",
                project = space.project_id,
            ))
            .await?;
        let retry = retry_of_a_rate_limited_lane().await?;
        assert!(retry.is_some(), "the retry is queued although ensuring its runtime failed");
        drop_injections().await?;

        // 2. the retry's dispatch fails once as a whole: it is tried once more and queued once
        space
            .pool
            .get()
            .await?
            .batch_execute(&format!(
                "create sequence {jobs_sequence};
                 create function {jobs_function}() returns trigger language plpgsql as $$
                 begin
                     if new.project_id = '{project}'::uuid
                        and new.payload #> '{{metadata,multiAgentPlan,rateLimitRetry}}' is not null
                        and nextval('{jobs_sequence}') = 1 then
                         raise exception 'deadlock detected (injected once)' using errcode = '40P01';
                     end if;
                     return new;
                 end $$;
                 create trigger {jobs_function} before insert on agent_jobs
                     for each row execute function {jobs_function}();",
                project = space.project_id,
            ))
            .await?;
        let retry = retry_of_a_rate_limited_lane().await?;
        assert!(retry.is_some(), "the retry is queued on its second try");
        let tries: i64 = space
            .pool
            .get()
            .await?
            .query_one(&format!("select last_value from {jobs_sequence}"), &[])
            .await?
            .get(0);
        assert_eq!(tries, 2, "one failed try, one that queued it");
        Ok(())
    }
    .await;
    let injections = drop_injections().await;
    let cleanup = space.cleanup().await;
    test_result?;
    injections?;
    cleanup
}

/// A plan lane whose turn ran out of time continues in a new turn of the same group, on the
/// runtime that holds its files, with its prompt and its note: at most twice, the second marked
/// the last. A completion seen twice is continued once. A continuation turn that stops on a short
/// provider rate limit runs once more as that turn (the time-limited turn it continued is not an
/// earlier failure of the lane). The lead's final checkpoint waits for the continuations and reads
/// each continued job as superseded.
#[tokio::test]
async fn a_plan_lane_that_ran_out_of_turn_time_continues_at_most_twice_then_the_lead_reports(
) -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping plan turn continuation test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let space = ManagedSpace::seed(pool, "plan-turn-continuation").await?;
    let test_result: anyhow::Result<()> = async {
        const RATE_LIMITED: &str = "rate limit exceeded: The upstream provider rate limit was reached (upstream_rate_limit, 429). Please try again in 7.632s.";
        let state = build_test_state(space.pool.clone(), space.config("plan-turn-continuation"));
        let group_id = Uuid::new_v4();
        let lead = json!({ "leadHandle": "octo", "continuationPrompt": "Report the trip.", "expectedReportFormat": "text" });
        let plan = json!({
            "groupId": group_id, "role": "worker", "mode": "read_only", "lead": lead,
            "parentRuntimeId": space.hosted_runtime_id,
        });
        let seed = json!({
            "type": "multi_agent_plan", "mode": "read_only",
            "agents": [
                { "handle": "tokyo", "label": "Tokyo", "prompt": "Research Tokyo lodging.", "scopeSummary": "Tokyo" },
                { "handle": "kyoto", "label": "Kyoto", "prompt": "Research Kyoto lodging.", "scopeSummary": "Kyoto" },
            ],
            "lead": lead,
        });
        let request = |ended_by: &str, note: &str| json!([
            { "kind": "codex/run-log", "events": [] },
            { "kind": "agent/turn-continuation", "requested": true, "endedBy": ended_by, "note": note },
        ]);
        let end = |job: Uuid, status: &'static str, error: Option<&'static str>, artifacts: serde_json::Value| {
            let pool = space.pool.clone();
            async move {
                let outcome = if status == "completed" { "succeeded" } else { "failed" };
                pool.get()
                    .await?
                    .execute(
                        "update agent_jobs set status = $2, outcome = $3, error_message = $4,
                             completed_at = now(), artifacts = $5 where id = $1",
                        &[&job, &status, &outcome, &error, &PgJson(artifacts)],
                    )
                    .await?;
                anyhow::Ok(())
            }
        };
        let enqueue = |job: Uuid, payload: serde_json::Value| {
            let state = state.clone();
            async move {
                crate::multi_agent_plan::maybe_enqueue_lead_continuation_after_completion(&state, job, &payload)
                    .await
                    .map_err(|error| controller_error("plan job completion", error))
            }
        };
        let jobs = |conversation_id: Uuid| {
            let pool = space.pool.clone();
            async move {
                let rows = pool
                    .get()
                    .await?
                    .query(
                        "select id, payload, target_runtime_id from agent_jobs
                         where conversation_id = $1 order by created_at asc, id",
                        &[&conversation_id],
                    )
                    .await?;
                anyhow::Ok(
                    rows.iter()
                        .map(|row| {
                            (
                                row.get::<_, Uuid>("id"),
                                row.get::<_, PgJson<serde_json::Value>>("payload").0,
                                row.get::<_, Option<Uuid>>("target_runtime_id"),
                            )
                        })
                        .collect::<Vec<_>>(),
                )
            }
        };
        let role = |payload: &serde_json::Value| {
            payload["metadata"]["multiAgentPlan"]["role"].as_str().unwrap_or_default().to_string()
        };
        let newest = |all: &[(Uuid, serde_json::Value, Option<Uuid>)], known: &[Uuid]| {
            all.iter().find(|(id, _, _)| !known.contains(id)).cloned().expect("a new job")
        };

        // Two lanes run; Tokyo ends its turn early with a note while Kyoto still works.
        let (conversation_id, tokyo, tokyo_payload) =
            insert_finished_plan_lane(&space, None, "tokyo", plan.clone(), seed.clone()).await?;
        let (_, kyoto, kyoto_payload) =
            insert_finished_plan_lane(&space, Some(conversation_id), "kyoto", plan.clone(), seed).await?;
        space
            .pool
            .get()
            .await?
            .execute("update agent_jobs set status = 'leased', outcome = null, completed_at = null where id = $1", &[&kyoto])
            .await?;
        // Tokyo ran on another runtime than the lead's
        space
            .pool
            .get()
            .await?
            .execute("update agent_jobs set leased_by_runtime_id = $2 where id = $1", &[&tokyo, &space.acme_runtime_id])
            .await?;
        end(tokyo, "completed", None, request("agent", "two sources left, then the summaries")).await?;

        // 1. its second turn is queued on the runtime that holds its files, with its note
        assert!(enqueue(tokyo, tokyo_payload.clone()).await?);
        let all = jobs(conversation_id).await?;
        assert_eq!(all.len(), 3, "the two lanes and Tokyo's next turn: {all:?}");
        let (second, second_payload, second_target) = newest(&all, &[tokyo, kyoto]);
        let continuation = &second_payload["metadata"]["multiAgentPlan"]["continuation"];
        assert_eq!(continuation["of"], json!(tokyo.to_string()));
        assert_eq!(continuation["turn"], 1);
        assert_eq!(continuation["last"], false);
        assert_eq!(continuation["endedBy"], "agent");
        assert_eq!(second_payload["metadata"]["multiAgentPlan"]["groupId"], json!(group_id.to_string()));
        assert_eq!(role(&second_payload), "worker");
        assert_eq!(second_target, Some(space.acme_runtime_id), "on the runtime that holds its files, not the lead's");
        let prompt = second_payload["prompt_text"].as_str().unwrap_or_default();
        assert!(prompt.contains("Research Tokyo lodging."), "{prompt}");
        assert!(!prompt.contains("Research Kyoto lodging."), "{prompt}");
        assert!(prompt.contains("two sources left, then the summaries"), "{prompt}");

        // 2. the same completion seen again starts nothing more
        assert!(!enqueue(tokyo, tokyo_payload).await?);
        assert_eq!(jobs(conversation_id).await?.len(), 3);

        // 3. the second turn is stopped at its limit: a third and last turn; the lead is not woken
        end(second, "failed", Some("Codex run timed out"), request("time_limit", "summaries still running")).await?;
        assert!(enqueue(second, second_payload).await?);
        let all = jobs(conversation_id).await?;
        assert_eq!(all.len(), 4, "{all:?}");
        assert!(all.iter().all(|(_, payload, _)| role(payload) == "worker"), "no lead checkpoint");
        let (third, third_payload, _) = newest(&all, &[tokyo, kyoto, second]);
        assert_eq!(third_payload["metadata"]["multiAgentPlan"]["continuation"]["turn"], 2);
        assert_eq!(third_payload["metadata"]["multiAgentPlan"]["continuation"]["last"], true);
        let prompt = third_payload["prompt_text"].as_str().unwrap_or_default();
        assert_eq!(prompt.matches("--- Continuation of your previous turn ---").count(), 1, "{prompt}");
        assert!(prompt.contains("was stopped at its time limit"), "{prompt}");

        // 4. the last turn stops on a short rate limit before it acts: it runs once more as that turn
        end(third, "failed", Some(RATE_LIMITED), json!([])).await?;
        assert!(enqueue(third, third_payload).await?, "the retry keeps the group going");
        let all = jobs(conversation_id).await?;
        assert_eq!(all.len(), 5, "{all:?}");
        assert!(all.iter().all(|(_, payload, _)| role(payload) == "worker"), "no lead checkpoint");
        let (retry, retry_payload, _) = newest(&all, &[tokyo, kyoto, second, third]);
        let retry_plan = &retry_payload["metadata"]["multiAgentPlan"];
        assert_eq!(retry_plan["rateLimitRetry"]["of"], json!(third.to_string()));
        assert_eq!(retry_plan["continuation"]["turn"], 2, "retried as that turn");
        assert_eq!(retry_plan["continuation"]["last"], true);
        let prompt = retry_payload["prompt_text"].as_str().unwrap_or_default();
        assert!(prompt.contains("summaries still running"), "the turn's note is kept: {prompt}");

        // 5. the retry asks to continue again: it was the last turn, so nothing more starts
        end(retry, "completed", None, request("agent", "one summary left")).await?;
        assert!(!enqueue(retry, retry_payload).await?, "Kyoto still runs");
        assert_eq!(jobs(conversation_id).await?.len(), 5);

        // 6. Kyoto ends: the lead reports, reading each continued or retried Tokyo run as superseded
        end(kyoto, "completed", None, json!([])).await?;
        assert!(enqueue(kyoto, kyoto_payload).await?, "the final checkpoint");
        let all = jobs(conversation_id).await?;
        assert_eq!(all.len(), 6, "{all:?}");
        let (_, lead_payload, _) = all.iter().find(|(_, payload, _)| role(payload) == "lead_continuation").cloned().expect("the lead");
        let prompt = lead_payload["prompt_text"].as_str().unwrap_or_default();
        assert!(prompt.contains(&format!("the controller continued it as job={second}")), "{prompt}");
        assert!(prompt.contains(&format!("the controller continued it as job={third}")), "{prompt}");
        assert!(prompt.contains(&format!("the controller ran it again as job={retry}")), "{prompt}");
        Ok(())
    }
    .await;
    let cleanup = space.cleanup().await;
    test_result?;
    cleanup
}

/// A lane of a plan whose send ran on Instafy AI is not continued once the org cannot pay for
/// another managed prompt: the group goes on without the continuation. With credit again, the
/// same completion is continued. A cancelled lane is never continued.
#[tokio::test]
async fn a_plan_lane_of_a_managed_send_is_not_continued_when_its_org_is_out_of_credit(
) -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping plan turn continuation credit test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let space = ManagedSpace::seed(pool, "plan-turn-continuation-credit").await?;
    let test_result: anyhow::Result<()> = async {
        let state = build_test_state(space.pool.clone(), space.config("plan-turn-continuation-credit"));
        let connection = space.pool.get().await?;
        // the send that started the plan, on Instafy AI
        let send_conversation = Uuid::new_v4();
        let send_run = Uuid::new_v4();
        connection
            .execute(
                "insert into conversations (id, project_id, created_by, metadata, visibility)
                 values ($1, $2, $3, '{}'::jsonb, 'private')",
                &[&send_conversation, &space.project_id, &space.owner_user_id],
            )
            .await?;
        connection
            .execute(
                "insert into runs (id, project_id, conversation_id, run_type, status, metadata)
                 values ($1, $2, $3, 'prompt', 'success',
                         '{\"aiAccessMode\": \"managed\", \"managedAiUsed\": true}'::jsonb)",
                &[&send_run, &space.project_id, &send_conversation],
            )
            .await?;
        let lead = json!({ "leadHandle": "octo", "continuationPrompt": "Report the trip.", "expectedReportFormat": "text" });
        let plan = json!({
            "groupId": Uuid::new_v4(), "role": "worker", "mode": "read_only", "lead": lead,
            "parentRuntimeId": space.hosted_runtime_id, "parentRunId": send_run,
        });
        let seed = json!({
            "type": "multi_agent_plan", "mode": "read_only",
            "agents": [
                { "handle": "tokyo", "label": "Tokyo", "prompt": "Research Tokyo lodging.", "scopeSummary": "Tokyo" },
                { "handle": "kyoto", "label": "Kyoto", "prompt": "Research Kyoto lodging.", "scopeSummary": "Kyoto" },
            ],
            "lead": lead,
        });
        let (conversation_id, tokyo, tokyo_payload) =
            insert_finished_plan_lane(&space, None, "tokyo", plan.clone(), seed.clone()).await?;
        let (_, kyoto, _) =
            insert_finished_plan_lane(&space, Some(conversation_id), "kyoto", plan, seed).await?;
        connection
            .execute("update agent_jobs set status = 'leased', outcome = null, completed_at = null where id = $1", &[&kyoto])
            .await?;
        connection
            .execute(
                "update agent_jobs set artifacts = $2 where id = $1",
                &[&tokyo, &PgJson(json!([
                    { "kind": "agent/turn-continuation", "requested": true, "endedBy": "agent", "note": "two sources left" },
                ]))],
            )
            .await?;
        let count = || {
            let pool = space.pool.clone();
            async move {
                anyhow::Ok(
                    pool.get()
                        .await?
                        .query_one("select count(*)::bigint from agent_jobs where conversation_id = $1", &[&conversation_id])
                        .await?
                        .get::<_, i64>(0),
                )
            }
        };
        let enqueue = || {
            let state = state.clone();
            let payload = tokyo_payload.clone();
            async move {
                crate::multi_agent_plan::maybe_enqueue_lead_continuation_after_completion(&state, tokyo, &payload)
                    .await
                    .map_err(|error| controller_error("plan job completion", error))
            }
        };

        // a lane the person cancelled is not started again, whatever its late result asks
        connection
            .execute("update agent_jobs set status = 'cancelled' where id = $1", &[&tokyo])
            .await?;
        assert!(!enqueue().await?, "a cancelled lane is not continued");
        assert_eq!(count().await?, 2);
        connection
            .execute("update agent_jobs set status = 'completed' where id = $1", &[&tokyo])
            .await?;

        // out of credit, and today's refill already ran
        connection
            .execute(
                "insert into org_credit_ledger (org_id, project_id, delta, reason, metadata)
                 values ($1, $2, 20, 'auto_refill_daily', '{}'::jsonb)",
                &[&space.org_id, &space.project_id],
            )
            .await?;
        connection
            .execute(
                "update org_credit_balances set balance = 0, credit_limit = 40 where org_id = $1",
                &[&space.org_id],
            )
            .await?;
        assert!(!enqueue().await?, "no continuation, and Kyoto still runs");
        assert_eq!(count().await?, 2, "nothing was queued");

        // with credit again, the lane continues
        connection
            .execute("update org_credit_balances set balance = 40 where org_id = $1", &[&space.org_id])
            .await?;
        assert!(enqueue().await?, "its next turn");
        assert_eq!(count().await?, 3);
        Ok(())
    }
    .await;
    let cleanup = space.cleanup().await;
    test_result?;
    cleanup
}

/// A team whose plan declares a time budget keeps one clock from when the controller accepted the
/// plan; a plan that declares none has no clock. Every agent of the team carries the clock: its
/// lanes, a lane's next turn, the lead's checkpoint, and agents the lead starts again. A further
/// turn is not started once less than a short turn is left, and the lead then reads what the lane
/// said is left and is told to answer with what is ready. A plan agent still queued then never
/// starts: the lease passes it over and the sweep settles it as not started, which wakes the lead.
#[tokio::test]
async fn a_team_reports_within_its_time_budget() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping team time budget test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let space = ManagedSpace::seed(pool, "team-time-budget").await?;
    let test_result: anyhow::Result<()> = async {
        let state = build_test_state(space.pool.clone(), space.config("team-time-budget"));
        let clock_of = |payload: &serde_json::Value| payload["metadata"]["multiAgentPlan"]["teamClock"].clone();
        let rfc3339 = |at: chrono::DateTime<chrono::Utc>| at.to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
        let jobs_of = |conversation_id: Uuid| {
            let pool = space.pool.clone();
            async move {
                let rows = pool
                    .get()
                    .await?
                    .query(
                        "select id, status, payload, error_message from agent_jobs
                         where conversation_id = $1 order by created_at asc, id",
                        &[&conversation_id],
                    )
                    .await?;
                anyhow::Ok(
                    rows.iter()
                        .map(|row| {
                            (
                                row.get::<_, Uuid>(0),
                                row.get::<_, String>(1),
                                row.get::<_, PgJson<serde_json::Value>>(2).0,
                                row.get::<_, Option<String>>(3),
                            )
                        })
                        .collect::<Vec<_>>(),
                )
            }
        };

        // 1. a plan that declares 12 minutes: its lanes carry a clock from when it was accepted; a
        // plan that declares none has none
        let mut budgeted = scout_plan_message(false);
        budgeted["details"]["timeBudgetMinutes"] = json!(12);
        for (message, budget) in [(budgeted, Some(720)), (scout_plan_message(false), None)] {
            let (conversation_id, run_id, root_job, root_payload) = insert_leased_plan_job(
                &space,
                space.hosted_runtime_id,
                None,
                json!({ "agent": { "handle": "octo" } }),
            )
            .await?;
            let before = chrono::Utc::now() - chrono::Duration::seconds(1);
            crate::multi_agent_plan::maybe_execute_multi_agent_plan_message(
                &state, &root_payload, root_job, Some(run_id), &message, "Two scouts.", None, None,
            )
            .await
            .map_err(|error| controller_error("plan a team", error))?;
            let after = chrono::Utc::now() + chrono::Duration::seconds(1);
            let lanes: Vec<_> = jobs_of(conversation_id).await?.into_iter().filter(|job| job.0 != root_job).collect();
            assert_eq!(lanes.len(), 2);
            for (_, _, payload, _) in &lanes {
                let clock = clock_of(payload);
                match budget {
                    None => assert!(clock.is_null(), "no declared budget, no clock: {clock}"),
                    Some(seconds) => {
                        let started = chrono::DateTime::parse_from_rfc3339(clock["startedAt"].as_str().unwrap_or_default())?;
                        assert!(started >= before && started <= after, "from when the plan was accepted: {clock}");
                        assert_eq!(clock["budgetSeconds"], seconds);
                        assert_eq!(clock["deadlineEpoch"], json!(started.timestamp() + seconds));
                    }
                }
            }
        }

        let lead = json!({ "leadHandle": "octo", "continuationPrompt": "Report the trip.", "expectedReportFormat": "text" });
        let group_meta = |clock: &serde_json::Value| {
            json!({
                "groupId": Uuid::new_v4(), "role": "worker", "mode": "read_only", "lead": lead,
                "parentRuntimeId": space.hosted_runtime_id,
                "teamClock": clock,
            })
        };
        let clock_with = |left_minutes: i64| {
            let deadline = chrono::Utc::now() + chrono::Duration::minutes(left_minutes);
            json!({
                "startedAt": rfc3339(deadline - chrono::Duration::seconds(780)),
                "budgetSeconds": 780,
                "deadlineAt": rfc3339(deadline),
                "deadlineEpoch": deadline.timestamp(),
            })
        };
        let seed = json!({
            "type": "multi_agent_plan", "mode": "read_only",
            "agents": [{ "handle": "tokyo", "label": "Tokyo", "prompt": "Research Tokyo lodging.", "scopeSummary": "Tokyo" }],
            "lead": lead,
        });
        // a lane that ended its turn asking for another
        let finished_lane = |clock: serde_json::Value| {
            let space = &space;
            let plan = group_meta(&clock);
            let seed = seed.clone();
            async move {
                let (conversation_id, job_id, payload) =
                    insert_finished_plan_lane(space, None, "tokyo", plan, seed).await?;
                space
                    .pool
                    .get()
                    .await?
                    .execute(
                        "update agent_jobs set artifacts = $2 where id = $1",
                        &[&job_id, &PgJson(json!([
                            { "kind": "agent/turn-continuation", "requested": true, "endedBy": "agent", "note": "the Shinjuku hotels" },
                        ]))],
                    )
                    .await?;
                anyhow::Ok((conversation_id, job_id, payload))
            }
        };

        // 2. with time left, a lane's next turn keeps the team's clock, and its lease states the
        // time left by the controller's clock
        let roomy = clock_with(10);
        let (conversation_id, lane_job, lane_payload) = finished_lane(roomy.clone()).await?;
        crate::multi_agent_plan::maybe_enqueue_lead_continuation_after_completion(&state, lane_job, &lane_payload)
            .await
            .map_err(|error| controller_error("lane end with time left", error))?;
        let jobs = jobs_of(conversation_id).await?;
        assert_eq!(jobs.len(), 2, "the lane and its next turn: {jobs:?}");
        let (next_turn, _, next_payload, _) = &jobs[1];
        assert_eq!(next_payload["metadata"]["multiAgentPlan"]["continuation"]["turn"], 1);
        assert_eq!(clock_of(next_payload)["deadlineEpoch"], roomy["deadlineEpoch"], "the team's clock");
        let mut connection = space.pool.get().await?;
        let transaction = connection.transaction().await?;
        let group = next_payload["metadata"]["multiAgentPlan"]["groupId"].as_str().unwrap_or_default().to_string();
        let leased = agent::lease_next_agent_job(
            &transaction, &space.project_id, Some(&space.hosted_runtime_id), 60, true, false, false, false,
            None, Some(group.as_str()), false,
        )
        .await
        .map_err(|error| controller_error("lease the next turn", error))?
        .expect("the next turn is leased");
        transaction.rollback().await?;
        drop(connection);
        assert_eq!(leased.id, *next_turn);
        let left = clock_of(&leased.payload)["leftSecondsAtLease"].as_i64().expect("time left at lease");
        assert!((590..=600).contains(&left), "{left}");

        // 3. a lane asks for another turn with a minute of the team's time left: none starts; the
        // lead reads what it said is left and is told to answer now
        let late = clock_with(1);
        let (conversation_id, lane_job, lane_payload) = finished_lane(late.clone()).await?;
        assert!(
            crate::multi_agent_plan::maybe_enqueue_lead_continuation_after_completion(&state, lane_job, &lane_payload)
                .await
                .map_err(|error| controller_error("lane end", error))?,
            "the lead checkpoint"
        );
        let jobs = jobs_of(conversation_id).await?;
        assert_eq!(jobs.len(), 2, "the lane and the lead, no further turn: {jobs:?}");
        let (lead_job, _, lead_payload, _) = jobs[1].clone();
        assert_eq!(lead_payload["metadata"]["multiAgentPlan"]["role"], "lead_continuation");
        assert_eq!(clock_of(&lead_payload)["startedAt"], late["startedAt"], "the team's clock");
        let prompt = lead_payload["prompt_text"].as_str().unwrap_or_default();
        assert!(prompt.contains("UNFINISHED") && prompt.contains("the Shinjuku hotels"), "{prompt}");
        assert!(prompt.contains("the team's time budget (13 minutes) is nearly spent"), "{prompt}");
        assert!(prompt.contains("list what is unfinished or not started"), "{prompt}");
        assert!(prompt.contains("Do not start more agents"), "{prompt}");

        // 4. the lead starts agents anyway: they keep the team's clock, and with less than a
        // short turn left they never start; the sweep settles them, which wakes the lead again
        space
            .pool
            .get()
            .await?
            .execute(
                "update agent_jobs set status = 'leased', leased_by_runtime_id = $2, leased_at = now(),
                     lease_expires_at = now() + interval '5 minutes', lease_attempts = 1
                 where id = $1",
                &[&lead_job, &space.hosted_runtime_id],
            )
            .await?;
        crate::multi_agent_plan::maybe_execute_multi_agent_plan_message(
            &state, &lead_payload, lead_job, None, &scout_plan_message(false), "Two more scouts.", None, None,
        )
        .await
        .map_err(|error| controller_error("the lead plans again", error))?;
        let again: Vec<_> = jobs_of(conversation_id).await?.into_iter().filter(|job| job.0 != lane_job && job.0 != lead_job).collect();
        assert_eq!(again.len(), 2, "the lead's new lanes");
        let new_group = again[0].2["metadata"]["multiAgentPlan"]["groupId"].as_str().unwrap_or_default().to_string();
        for (_, status, payload, _) in &again {
            assert_eq!(status, "queued");
            assert_eq!(clock_of(payload)["startedAt"], late["startedAt"], "the team's clock");
        }
        assert_eq!(
            lease_plan_group_job(&space.pool, space.project_id, space.hosted_runtime_id, false, Uuid::parse_str(&new_group)?).await?,
            None,
            "no plan agent starts with less than a short turn left"
        );
        // the lead's turn ends; then the sweep settles the lanes that never started
        space
            .pool
            .get()
            .await?
            .execute("update agent_jobs set status = 'completed', outcome = 'succeeded', completed_at = now() where id = $1", &[&lead_job])
            .await?;
        crate::runtime::settle_plan_agents_out_of_team_time(
            &state,
            &mut crate::background_loops::TickConnection::new(&state.pool),
        )
        .await?;
        let jobs = jobs_of(conversation_id).await?;
        for (id, status, _, error) in jobs.iter().filter(|job| again.iter().any(|lane| lane.0 == job.0)) {
            assert_eq!(status, "failed", "{id}");
            assert_eq!(error.as_deref(), Some(crate::runtime::TEAM_TIME_BUDGET_NOT_STARTED_MESSAGE));
        }
        let checkpoint = jobs
            .iter()
            .find(|job| {
                job.2["metadata"]["multiAgentPlan"]["role"] == "lead_continuation"
                    && job.2["metadata"]["multiAgentPlan"]["groupId"] == json!(new_group)
            })
            .expect("the lead is woken with the lanes that never started");
        let prompt = checkpoint.2["prompt_text"].as_str().unwrap_or_default();
        assert!(prompt.contains(crate::runtime::TEAM_TIME_BUDGET_NOT_STARTED_MESSAGE), "{prompt}");
        assert!(prompt.contains("has run out") || prompt.contains("is nearly spent"), "{prompt}");
        Ok(())
    }
    .await;
    let cleanup = space.cleanup().await;
    test_result?;
    cleanup
}

/// A queued plan job of `space`, pinned to its hosted runtime: `role` "worker" (a lane) or
/// "lead_continuation", on `credential_id` (else the platform's upstream).
async fn insert_queued_plan_job(
    space: &ManagedSpace,
    credential_id: Option<Uuid>,
    handle: &str,
    role: &str,
    group_id: Uuid,
) -> anyhow::Result<Uuid> {
    let conversation_id = Uuid::new_v4();
    let run_id = Uuid::new_v4();
    let job_id = Uuid::new_v4();
    let payload = json!({
        "project_id": space.project_id,
        "conversation_id": conversation_id,
        "user_id": space.owner_user_id,
        "prompt_text": "Research one city.",
        "metadata": { "agent": { "handle": handle }, "multiAgentPlan": { "groupId": group_id, "role": role } },
    });
    let connection = space.pool.get().await?;
    connection
        .execute(
            "insert into conversations (id, project_id, created_by, metadata, visibility)
             values ($1, $2, $3, '{}'::jsonb, 'private')",
            &[&conversation_id, &space.project_id, &space.owner_user_id],
        )
        .await?;
    connection
        .execute(
            "insert into runs (id, project_id, conversation_id, run_type, status)
             values ($1, $2, $3, 'prompt', 'queued')",
            &[&run_id, &space.project_id, &conversation_id],
        )
        .await?;
    connection
        .execute(
            "insert into agent_jobs (id, project_id, run_id, conversation_id, status, intent,
                 credential_id, target_runtime_id, payload)
             values ($1, $2, $3, $4, 'queued', 'feature', $5, $6, $7)",
            &[
                &job_id,
                &space.project_id,
                &run_id,
                &conversation_id,
                &credential_id,
                &space.hosted_runtime_id,
                &PgJson(payload),
            ],
        )
        .await?;
    Ok(job_id)
}

/// The plan agents of all spaces on one AI upstream start in step with it. A lane that stops on a
/// short rate limit holds every queued plan agent of that upstream, in any space, until the stated
/// wait has passed; they stay queued, not failed. Then only as many run at once as the rate limit
/// left room for (half of those that ran), and each lane that ends without one makes a little
/// more. A lead on the same upstream, and a lane of another upstream, start meanwhile.
#[tokio::test]
async fn team_plan_agents_of_one_upstream_wait_queued_while_it_is_rate_limited(
) -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping upstream pacing test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let first = ManagedSpace::seed(pool.clone(), "upstream-pacing-first").await?;
    let second = ManagedSpace::seed(pool.clone(), "upstream-pacing-second").await?;
    let credential_id = Uuid::new_v4();
    let upstream = format!("credential:{credential_id}");
    let test_result: anyhow::Result<()> = async {
        const RATE_LIMITED: &str = "rate limit exceeded: The upstream provider rate limit was reached (upstream_rate_limit, 429). Please try again in 24.535s.";
        pool.get()
            .await?
            .execute(
                "insert into user_credentials (id, user_id, kind, label, nonce_b64, ciphertext_b64)
                 values ($1, $2, 'openai_api_key', 'Team key', 'fixture', 'fixture')",
                &[&credential_id, &first.owner_user_id],
            )
            .await?;
        let lane = |group: Uuid| json!({
            "agent": { "handle": "lane" },
            "multiAgentPlan": { "groupId": group, "role": "worker", "mode": "read_only" },
        });
        // Four lanes of the first space's team run on the key; one stops on a rate limit.
        let group = Uuid::new_v4();
        let mut running = Vec::new();
        for _ in 0..3 {
            let (_, _, job, _) =
                insert_leased_plan_job(&first, first.hosted_runtime_id, Some(credential_id), lane(group)).await?;
            running.push(job);
        }
        let (_, _, stopped, _) =
            insert_leased_plan_job(&first, first.hosted_runtime_id, Some(credential_id), lane(group)).await?;
        let connection = pool.get().await?;
        // they started a while ago
        connection
            .execute(
                "update agent_jobs set leased_at = now() - interval '2 minutes' where id = any($1)",
                &[&running],
            )
            .await?;
        connection
            .execute(
                "update agent_jobs set status = 'failed', outcome = 'failed', error_message = $2,
                     completed_at = now() where id = $1",
                &[&stopped, &RATE_LIMITED],
            )
            .await?;
        drop(connection);
        crate::upstream_pacing::record_job_end(&pool, stopped).await;
        let learned = pool
            .get()
            .await?
            .query_one(
                "select ceiling, extract(epoch from cooldown_until - now())::double precision as wait
                 from upstream_pacing where upstream_key = $1",
                &[&upstream],
            )
            .await?;
        assert_eq!(learned.get::<_, f64>("ceiling"), 2.0, "half of the four that ran");
        let wait: f64 = learned.get("wait");
        assert!((20.0..=24.6).contains(&wait), "the stated wait: {wait}");

        // The second space: two lanes on the same key, a lane on the platform's upstream, and a
        // lead checkpoint on the same key.
        let paced = Uuid::new_v4();
        let waiting = insert_queued_plan_job(&second, Some(credential_id), "tokyo", "worker", paced).await?;
        let other_upstream = Uuid::new_v4();
        let platform_lane = insert_queued_plan_job(&second, None, "kyoto", "worker", other_upstream).await?;
        let leads = Uuid::new_v4();
        let lead = insert_queued_plan_job(&second, Some(credential_id), "octo", "lead_continuation", leads).await?;
        let lease = |group: Uuid| lease_plan_group_job(&pool, second.project_id, second.hosted_runtime_id, false, group);

        // 1. within the stated wait no lane on the key starts, in any space
        assert_eq!(lease(paced).await?, None, "held for the stated wait");
        assert_eq!(lease(other_upstream).await?, Some(platform_lane), "another upstream is not held");
        assert_eq!(lease(leads).await?, Some(lead), "a lead is never held");
        let status: String = pool
            .get()
            .await?
            .query_one("select status from agent_jobs where id = $1", &[&waiting])
            .await?
            .get(0);
        assert_eq!(status, "queued", "a held lane stays queued");

        // 2. the wait has passed, but three still run on the key: at the ceiling of two
        pool.get()
            .await?
            .execute(
                "update upstream_pacing set cooldown_until = now() - interval '1 second' where upstream_key = $1",
                &[&upstream],
            )
            .await?;
        assert_eq!(lease(paced).await?, None, "at the ceiling");

        // 3. two of them end without a rate limit: one runs, so one more may start
        for job in &running[..2] {
            pool.get()
                .await?
                .execute(
                    "update agent_jobs set status = 'completed', outcome = 'succeeded', completed_at = now()
                     where id = $1",
                    &[job],
                )
                .await?;
            crate::upstream_pacing::record_job_end(&pool, *job).await;
        }
        let ceiling: f64 = pool
            .get()
            .await?
            .query_one("select ceiling from upstream_pacing where upstream_key = $1", &[&upstream])
            .await?
            .get(0);
        assert!((2.8..2.95).contains(&ceiling), "one over the ceiling per lane: {ceiling}");
        assert_eq!(lease(paced).await?, Some(waiting), "room again");
        Ok(())
    }
    .await;
    let pacing_cleanup: anyhow::Result<()> = async {
        pool.get()
            .await?
            .execute(
                "delete from upstream_pacing where upstream_key = $1",
                &[&upstream],
            )
            .await?;
        Ok(())
    }
    .await;
    let second_cleanup = second.cleanup().await;
    let first_cleanup = first.cleanup().await;
    test_result?;
    pacing_cleanup?;
    second_cleanup?;
    first_cleanup
}

/// A rate limit of an ordinary turn holds plan agents for its stated wait but never lowers how many
/// may run: it is no lane, and with none running it would have capped every team at one. On the
/// platform's shared upstream one space's reports pace only its own plan agents; every space's
/// are paced once another space reports a rate limit too. The ordinary turn's end goes through
/// `/agent/complete`, so its settlement is what teaches the pacing. A controller that runs before
/// the pacing migration leases unpaced instead of failing the lease.
#[tokio::test]
async fn an_ordinary_turns_rate_limit_never_caps_lanes_and_one_space_cannot_pace_every_space(
) -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping platform upstream pacing test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let first = ManagedSpace::seed(pool.clone(), "platform-pacing-first").await?;
    let second = ManagedSpace::seed(pool.clone(), "platform-pacing-second").await?;
    let pacing_rows = vec![
        "platform".to_string(),
        crate::upstream_pacing::platform_project_key(&first.project_id),
        crate::upstream_pacing::platform_project_key(&second.project_id),
    ];
    async fn clear_pacing(pool: &PgPool, rows: &[String]) -> anyhow::Result<()> {
        pool.get()
            .await?
            .execute(
                "delete from upstream_pacing where upstream_key = any($1) or upstream_key like 'platform:project:%'",
                &[&rows],
            )
            .await?;
        Ok(())
    }
    let test_result: anyhow::Result<()> = async {
        const RATE_LIMITED: &str = "rate limit exceeded: The upstream provider rate limit was reached (upstream_rate_limit, 429). Please try again in 24.535s.";
        clear_pacing(&pool, &pacing_rows).await?;
        let state = build_test_state(pool.clone(), first.config("platform-pacing"));
        let app = crate::agent::router().with_state(state.clone());
        let token = crate::auth::issue_agent_token(
            &state.config,
            &first.project_id,
            &first.hosted_runtime_id,
            None,
            None,
        )
        .map_err(|error| controller_error("issue agent token", error))?
        .token;
        let lane = |group: Uuid| json!({
            "agent": { "handle": "lane" },
            "multiAgentPlan": { "groupId": group, "role": "worker", "mode": "read_only" },
        });
        let pacing = |key: String| {
            let pool = pool.clone();
            async move {
                let row = pool
                    .get()
                    .await?
                    .query_opt(
                        "select ceiling, extract(epoch from cooldown_until - now())::double precision as wait
                         from upstream_pacing where upstream_key = $1",
                        &[&key],
                    )
                    .await?;
                anyhow::Ok(row.map(|row| (row.get::<_, f64>("ceiling"), row.get::<_, f64>("wait"))))
            }
        };
        let first_key = crate::upstream_pacing::platform_project_key(&first.project_id);
        let second_key = crate::upstream_pacing::platform_project_key(&second.project_id);

        // 1. one lane of the first space runs on the platform's upstream; an ordinary turn of the
        // same space stops on a rate limit and reports it through /agent/complete
        let (_, _, running_lane, _) =
            insert_leased_plan_job(&first, first.hosted_runtime_id, None, lane(Uuid::new_v4())).await?;
        let (_, _, turn, _) = insert_leased_plan_job(
            &first,
            first.hosted_runtime_id,
            None,
            json!({ "agent": { "handle": "octo" } }),
        )
        .await?;
        let request = Request::builder()
            .method("POST")
            .uri("/agent/complete")
            .header(axum::http::header::CONTENT_TYPE, "application/json")
            .header(axum::http::header::AUTHORIZATION, format!("Bearer {token}"))
            .body(Body::from(
                json!({ "job_id": turn, "outcome": "failed", "error_message": RATE_LIMITED, "artifacts": [] })
                    .to_string(),
            ))?;
        let response = app.clone().oneshot(request).await?;
        let status = response.status();
        let body = to_bytes(response.into_body(), usize::MAX).await?;
        anyhow::ensure!(status == StatusCode::OK, "complete returned {status}: {}", String::from_utf8_lossy(&body));
        let (ceiling, wait) = pacing(first_key.clone()).await?.expect("the space's own row");
        assert!(ceiling >= 1_000.0, "an ordinary turn's rate limit sets no ceiling: {ceiling}");
        assert!((20.0..=24.6).contains(&wait), "the stated wait: {wait}");
        assert_eq!(pacing("platform".to_string()).await?, None, "one space alone paces no other space");

        // 2. the first space's next lane waits out the stated wait; the second space's does not
        let held = Uuid::new_v4();
        let waiting = insert_queued_plan_job(&first, None, "kyoto", "worker", held).await?;
        let elsewhere = Uuid::new_v4();
        let other_space_lane = insert_queued_plan_job(&second, None, "nara", "worker", elsewhere).await?;
        assert_eq!(
            lease_plan_group_job(&pool, first.project_id, first.hosted_runtime_id, false, held).await?,
            None,
            "held for the stated wait"
        );
        assert_eq!(
            lease_plan_group_job(&pool, second.project_id, second.hosted_runtime_id, false, elsewhere).await?,
            Some(other_space_lane),
            "another space is not paced by the first space's report"
        );

        // 3. after the wait it starts beside the lane that runs: the ceiling was not lowered
        pool.get()
            .await?
            .execute(
                "update upstream_pacing set cooldown_until = now() - interval '1 second' where upstream_key = $1",
                &[&first_key],
            )
            .await?;
        assert_eq!(
            lease_plan_group_job(&pool, first.project_id, first.hosted_runtime_id, false, held).await?,
            Some(waiting),
            "not capped at one"
        );

        // 4. a lane of the second space stops on a rate limit too: now every space is paced
        let (_, _, stopped, _) =
            insert_leased_plan_job(&second, second.hosted_runtime_id, None, lane(Uuid::new_v4())).await?;
        pool.get()
            .await?
            .execute(
                "update agent_jobs set status = 'failed', outcome = 'failed', error_message = $2,
                     completed_at = now() where id = $1",
                &[&stopped, &RATE_LIMITED],
            )
            .await?;
        crate::upstream_pacing::record_job_end(&pool, stopped).await;
        let (second_ceiling, _) = pacing(second_key).await?.expect("the second space's own row");
        assert_eq!(second_ceiling, 1.0, "half of the one lane of that space that ran");
        let (shared_ceiling, shared_wait) =
            pacing("platform".to_string()).await?.expect("vouched for by two spaces");
        assert!((20.0..=24.6).contains(&shared_wait), "{shared_wait}");
        assert!(shared_ceiling >= 1.0, "{shared_ceiling}");
        assert_eq!(
            lease_plan_group_job(&pool, first.project_id, first.hosted_runtime_id, false, held).await?,
            None,
            "every space waits out the shared wait"
        );

        // 5. before the pacing migration, a lease is unpaced rather than failed
        let mut connection = pool.get().await?;
        let transaction = connection.transaction().await?;
        transaction
            .execute("alter table upstream_pacing rename to upstream_pacing_unmigrated", &[])
            .await?;
        let leased = agent::lease_next_agent_job(
            &transaction,
            &first.project_id,
            Some(&first.hosted_runtime_id),
            60,
            true,
            false,
            false,
            false,
            None,
            Some(held.to_string().as_str()),
            false,
        )
        .await
        .map_err(|error| controller_error("lease before the migration", error))?;
        transaction.rollback().await?;
        assert_eq!(leased.map(|job| job.id), Some(waiting), "unpaced, not failed");
        let _ = running_lane;
        Ok(())
    }
    .await;
    let pacing_cleanup = clear_pacing(&pool, &pacing_rows).await;
    let second_cleanup = second.cleanup().await;
    let first_cleanup = first.cleanup().await;
    test_result?;
    pacing_cleanup?;
    second_cleanup?;
    first_cleanup
}

/// A shared chat remembers the machine it was last on, which can be the own
/// computer of the member who wrote then. A teammate's message there goes to a
/// hosted machine, and that member's next one still goes to their computer.
#[tokio::test]
async fn a_shared_chat_takes_only_its_owner_to_the_computer_it_remembers() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping shared chat machine test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let label = "shared-chat-machine";
    let space = ManagedSpace::seed(pool, label).await?;
    let teammate = Uuid::new_v4();
    let test_result: anyhow::Result<()> = async {
        ensure_test_user(&space.pool, &teammate).await?;
        sql(
            &space.pool,
            "insert into org_memberships (org_id, user_id, role) values ($1, $2, 'builder')",
            &[&space.org_id, &teammate],
        )
        .await?;
        sql(
            &space.pool,
            "insert into user_agents (id, user_id, provider, handle, avatar_seed)
             values ($1, $2, 'openai', 'octo', 'octo')",
            &[&Uuid::new_v4(), &teammate],
        )
        .await?;
        seed_custom_agent(
            &space.pool,
            &space.owner_user_id,
            &Uuid::new_v4(),
            &Uuid::new_v4(),
            "reviewer",
            "Reviews changes with its own key",
        )
        .await?;
        let conversation_id = Uuid::new_v4();
        let on_the_computer = PgJson(json!({
            "runtimePreference": { "runtimeId": space.desktop_runtime_id, "source": "user" }
        }));
        sql(
            &space.pool,
            "insert into conversations (id, project_id, created_by, metadata, visibility)
             values ($1, $2, $3, $4, 'public')",
            &[
                &conversation_id,
                &space.project_id,
                &space.owner_user_id,
                &on_the_computer,
            ],
        )
        .await?;
        let state = build_test_state(space.pool.clone(), space.config(label));

        // The teammate writes first: the chat keeps the computer all the same.
        for (person, agent, goes_to_the_computer) in [
            (teammate, "octo", false),
            (space.owner_user_id, "reviewer", true),
        ] {
            let mut turn = platform_lane_dispatch_request(
                &space.project_id,
                &conversation_id,
                &space.desktop_runtime_id,
                &[agent],
                "public",
            )?;
            // Their app names no machine.
            turn.runtime_id = None;
            turn.runtime_source = None;
            turn.runtime_updated_at = None;
            turn.prefer_runtime = false;
            let sent = dispatch::process_dispatch_prompt(&state, &owner_context(person), turn)
                .await
                .map_err(|error| controller_error(agent, error))?;
            let machine: Option<Uuid> = sql_one(
                &space.pool,
                "select target_runtime_id from agent_jobs where id = $1",
                &[&sent.job_id],
            )
            .await?;
            assert_eq!(
                machine == Some(space.desktop_runtime_id),
                goes_to_the_computer,
                "only the owner's message goes to the computer"
            );
        }
        Ok(())
    }
    .await;
    let space_cleanup = space.cleanup().await;
    let teammate_cleanup = cleanup_test_user(&space.pool, &teammate).await;
    test_result?;
    space_cleanup?;
    teammate_cleanup
}

/// Desktop selects a person's own computer for them alone when it connects,
/// and that stands before the machine selected for the space. Picking a hosted
/// machine in Machines ends it: the app's own request does, not only the
/// function behind it.
#[tokio::test]
async fn picking_a_hosted_machine_selects_it_for_the_person_who_picked_it() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping hosted machine pick test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let label = "hosted-machine-pick";
    let space = ManagedSpace::seed(pool, label).await?;
    let test_result: anyhow::Result<()> = async {
        let config = space.config(label);
        let token = crate::auth::issue_controller_token(&config, &space.owner_user_id)
            .map_err(|error| controller_error("sign the person in", error))?
            .token;
        let bearer = format!("Bearer {token}");
        let state = build_test_state(space.pool.clone(), config);
        state
            .runtime_preferences
            .set_private(
                space.project_id,
                space.owner_user_id,
                Some(space.desktop_runtime_id),
                Some("auto".to_string()),
                None,
            )
            .await;
        let app = runtime::router().with_state(state);
        let path = format!("/projects/{}/runtime", space.project_id);
        let selected = || async {
            let (status, machines) =
                call_router(&app, Some(&bearer), "GET", format!("{path}/status"), None).await?;
            anyhow::ensure!(status == StatusCode::OK, "the machines can be read");
            Ok::<_, anyhow::Error>(machines["preferredRuntimeId"].clone())
        };

        assert_eq!(selected().await?, json!(space.desktop_runtime_id));
        let (status, _) = call_router(
            &app,
            Some(&bearer),
            "POST",
            format!("{path}/preference"),
            Some(json!({ "runtimeId": space.hosted_runtime_id })),
        )
        .await?;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(selected().await?, json!(space.hosted_runtime_id));
        Ok(())
    }
    .await;
    let cleanup = space.cleanup().await;
    test_result?;
    cleanup
}

#[path = "turn_rate_limit_retry_tests.rs"]
mod turn_rate_limit_retry_tests;
