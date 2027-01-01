//! Exercise real dispatch, pickup, renewal and settlement with the space policy.
use super::*;
use crate::project_ai_policy::{DISABLED_CODE, DISABLED_MESSAGE};

async fn disable_managed_ai(pool: &PgPool, team: &Team) -> anyhow::Result<()> {
    pool.get()
        .await?
        .execute(
            "insert into project_ai_policies (project_id, allow_managed_ai) values ($1, false)",
            &[&team.project_id],
        )
        .await?;
    Ok(())
}

#[tokio::test]
async fn managed_defaults_are_refused_before_reserving_even_for_delegated_sends(
) -> anyhow::Result<()> {
    with_team("space-ai-dispatch", |pool, team| async move {
        disable_managed_ai(&pool, &team).await?;
        let personal = team.add_owner_byo_agent(&pool, "reviewer").await?;
        let proxy = managed_proxy().await;
        let mut config = test_config("space-ai-dispatch");
        config.proxy_base_url = Some(proxy.base_url());
        let state = build_test_state(pool.clone(), config);
        let owner = user_context(team.owner_user_id);

        for (case, sender) in [
            ("owner", user_context(team.owner_user_id)),
            ("mixed", user_context(team.owner_user_id)),
            ("worker", service_role_context(Some(team.owner_user_id))),
            ("no sender", service_role_context(None)),
        ] {
            let chat = Uuid::new_v4();
            let handles: &[&str] = if case == "mixed" {
                &["reviewer", "octo"]
            } else {
                &["octo"]
            };
            let mut request = dispatch_request(
                &team,
                &chat,
                "Read the README.",
                "feature",
                handles,
                handles,
                "private",
            )?;
            request.metadata["aiAccessMode"] = json!("byoc");
            request.metadata["managedAiUsed"] = json!(false);
            let (status, axum::Json(error)) =
                dispatch::process_dispatch_prompt(&state, &sender, request)
                    .await
                    .err()
                    .expect(case);
            assert_eq!(status, StatusCode::FORBIDDEN, "{case}");
            assert_eq!(error.code.as_deref(), Some(DISABLED_CODE), "{case}");
            assert!(dispatched_jobs(&pool, &chat).await?.is_empty(), "{case}");
        }

        // A shared chat keeps the message and the personal participant.
        let chat = Uuid::new_v4();
        let request = dispatch_request(
            &team,
            &chat,
            "Should we keep the blue version?",
            "feature",
            &["octo", "reviewer"],
            &[],
            "public",
        )?;
        dispatch_as(&state, &owner, request, "ambient").await?;
        let job = only_job(&pool, &chat).await?;
        assert_eq!(job.credential_id, Some(personal));
        assert_eq!(job.record, None);
        let skipped: String = sql_one(
            &pool,
            "select metadata #>> '{managedAiSkipped,reason}' from runs
              where conversation_id = $1 and status = 'canceled'",
            &[&chat],
        )
        .await?;
        assert_eq!(skipped, DISABLED_CODE);
        let charged: i64 = sql_one(
            &pool,
            "select count(*) from org_credit_ledger
              where project_id = $1 and reason like 'managed_ai%'",
            &[&team.project_id],
        )
        .await?;
        assert_eq!(charged, 0);
        Ok(())
    })
    .await
}

#[tokio::test]
async fn disabled_managed_jobs_cannot_renew_or_block_personal_and_terminal_jobs(
) -> anyhow::Result<()> {
    with_team("space-ai-lease", |pool, team| async move {
        let runtime = team.add_hosted_runtime(&pool).await?;
        let state = build_test_state(pool.clone(), test_config("space-ai-lease"));
        // No policy yet. Capture one leased job and an older queued retry.
        let (running, _) = lease_platform_job(&state, &team, &runtime).await?;
        let (retry, _) = lease_platform_job(&state, &team, &runtime).await?;
        requeue(&pool, &retry).await?;
        // Simulate the policy being applied outside the owner API while
        // an old lease is live. Neither grant may be extended.
        disable_managed_ai(&pool, &team).await?;
        let (status, body) = answer_as_runtime(
            &state, &team, &runtime, &format!("/agent/jobs/{running}/proxy-token"),
            json!({"lease_attempt":1}),
        ).await?;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert!(body.get("token").is_none());
        let (status, _) = answer_as_runtime(
            &state, &team, &runtime, "/agent/heartbeat", json!({"job_id": running}),
        ).await?;
        assert_eq!(status, StatusCode::CONFLICT);

        let terminal = dispatch_to_runtime(&state, &team, &runtime, "terminal_command").await?;
        let credential = team.add_owner_default_credential(&pool).await?;
        let personal = dispatch_to_runtime(&state, &team, &runtime, "feature").await?;
        assert_eq!(lease_one(&state, &team, &runtime).await?.0, terminal);
        let (leased, token) = lease_one(&state, &team, &runtime).await?;
        assert_eq!(leased, personal);
        assert_eq!(claims_of(&token)?["credential_id"], json!(credential));
        post_as_runtime(
            &state, &team, &runtime, "/agent/heartbeat", json!({"job_id": personal}),
        ).await?;
        let renewed = post_as_runtime(
            &state, &team, &runtime, &format!("/agent/jobs/{personal}/proxy-token"),
            json!({"lease_attempt":1}),
        ).await?;
        assert_eq!(claims_of(renewed["token"].as_str().unwrap())?["credential_id"], json!(credential));
        pool.get().await?.execute(
            "update agent_jobs set lease_expires_at = now() - interval '1 second' where id = $1",
            &[&running],
        ).await?;
        crate::runtime::sweep_idle_activity(&state).await?;
        for id in [running, retry] {
            let message: String = sql_one(
                &pool,
                "select error_message from agent_jobs where id = $1 and status = 'failed' and lease_attempts = 1",
                &[&id],
            ).await?;
            assert_eq!(message, DISABLED_MESSAGE);
        }
        Ok(())
    }).await
}

#[tokio::test]
async fn short_rate_limit_retry_honors_the_jobs_connection() -> anyhow::Result<()> {
    with_team("space-ai-retry", |pool, team| async move {
        let runtime = team.add_hosted_runtime(&pool).await?;
        let state = build_test_state(pool.clone(), test_config("space-ai-retry"));
        let (managed, _) = lease_platform_job(&state, &team, &runtime).await?;
        team.add_owner_default_credential(&pool).await?;
        let personal = dispatch_to_runtime(&state, &team, &runtime, "feature").await?;
        assert_eq!(lease_one(&state, &team, &runtime).await?.0, personal);
        disable_managed_ai(&pool, &team).await?;
        for (job, expected) in [(managed, "failed"), (personal, "queued")] {
            post_as_runtime(
                &state,
                &team,
                &runtime,
                "/agent/complete",
                json!({
                    "job_id": job,
                    "outcome": "failed",
                    "error_message": "rate limit exceeded: The upstream provider rate limit was reached (upstream_rate_limit, 429). Please try again in 7.632s.",
                    "artifacts": []
                }),
            )
            .await?;
            assert_eq!(lease_state(&pool, &job).await?.0, expected);
        }
        Ok(())
    })
    .await
}

#[tokio::test]
async fn disabled_managed_ai_refunds_a_waiting_prompt_once() -> anyhow::Result<()> {
    with_team("space-ai-refund", |pool, team| async move {
        let proxy = managed_proxy().await;
        let mut config = test_config("space-ai-refund");
        config.proxy_base_url = Some(proxy.base_url());
        let state = build_test_state(pool.clone(), config);
        let owner = user_context(team.owner_user_id);
        let chat = Uuid::new_v4();
        let request = dispatch_request(
            &team,
            &chat,
            "Summarize the README.",
            "feature",
            &["octo"],
            &[],
            "private",
        )?;
        dispatch_as(&state, &owner, request, "managed").await?;
        let job = only_job(&pool, &chat).await?;
        assert!(job.record.is_some());
        disable_managed_ai(&pool, &team).await?;
        for _ in 0..2 {
            crate::runtime::sweep_idle_activity(&state).await?;
            let refunded: i64 = sql_one(
                &pool,
                "select count(*) from org_credit_ledger
                  where project_id = $1 and reason = 'managed_ai_refund' and delta > 0",
                &[&team.project_id],
            )
            .await?;
            assert_eq!(refunded, 1);
            assert_eq!(
                crate::tests_managed_ai_refund::daily_prompts_used(&pool, &team.owner_user_id)
                    .await?,
                0
            );
        }
        Ok(())
    })
    .await
}
