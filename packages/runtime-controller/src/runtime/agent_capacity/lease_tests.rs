use crate::tests_provider_space::{person_with, prompt_metadata, with_space};
use axum::http::StatusCode;
use serde_json::json;
use tokio::time::{sleep, timeout, Duration};

#[tokio::test]
async fn placed_send_cannot_follow_a_parent_into_a_new_lease() -> anyhow::Result<()> {
    with_space("placed-parent-released", false, |h| async move {
        let space = &h.space;
        let parent = h
            .send(
                space.owner,
                space.log,
                person_with(json!({"writeIntent": true})),
            )
            .await?;
        let mut lease = h.lease(space.runtime).await?;
        let path = format!("/conversations/{}/messages/placed", space.log);
        let body = |runtime: &str| {
            Some(json!({
                "promptText": "@helper Check the test suite",
                "metadata": prompt_metadata(json!({"writeIntent": true})),
                "placement": {"runtime": runtime},
            }))
        };

        for (next, affinity) in [
            (space.runtime, "current"),
            (space.other_machine, "separate"),
        ] {
            assert_eq!(lease["id"], json!(parent.id));
            let token = lease["controller_token"].as_str().expect("parent token");
            let mut connection = h.pool.get().await?;
            let gate = connection.transaction().await?;
            gate.query_one(
                "select pg_advisory_xact_lock(hashtextextended($1, 0))",
                &[&format!("agent-placement:{}", space.project_id)],
            )
            .await?;

            let send = h.call("POST", &path, Some(token), body(affinity));
            let resume = async {
                // The request has passed token authorization once it waits for placement.
                while !gate
                    .query_one(
                        "select exists(select 1 from pg_locks where locktype = 'advisory'
                       and not granted and pg_backend_pid() = any(pg_blocking_pids(pid)))",
                        &[],
                    )
                    .await?
                    .get::<_, bool>(0)
                {
                    sleep(Duration::from_millis(5)).await;
                }
                // Commit the state a resumed parent would have, atomically
                // with unlocking placement. Do not write to the locked chat.
                let updated = gate.execute(
                    "update agent_jobs set leased_by_runtime_id = $2, lease_attempts = lease_attempts + 1,
                     leased_at = statement_timestamp(), lease_expires_at = statement_timestamp() + interval '120 seconds'
                     where id = $1 and status = 'leased'",
                    &[&parent.id, &next],
                ).await?;
                assert_eq!(updated, 1);
                gate.commit().await?;
                Ok::<_, anyhow::Error>(())
            };
            let ((status, refusal), ()) = timeout(Duration::from_secs(10), async {
                tokio::try_join!(send, resume)
            })
            .await??;
            assert_eq!(status, StatusCode::FORBIDDEN, "{refusal}");
            let jobs: i64 = connection
                .query_one(
                    "select count(*) from agent_jobs where conversation_id = $1",
                    &[&space.log],
                )
                .await?
                .get(0);
            assert_eq!(jobs, 1, "only the parent should exist");
            // Issue a fresh token through normal lease admission.
            connection.execute(
                "update agent_jobs set status = 'queued', leased_by_runtime_id = null,
                 target_runtime_id = null, leased_at = null, lease_expires_at = null,
                 heartbeat_at = null where id = $1", &[&parent.id],
            ).await?;
            drop(connection);
            lease = h.lease(next).await?;
            assert_eq!(lease["id"], json!(parent.id));
        }

        let token = lease["controller_token"].as_str().expect("resumed token");
        // Progress messages lock the job before the conversation. A send
        // already holding the conversation must not wait for that job.
        let mut connection = h.pool.get().await?;
        let progress = connection.transaction().await?;
        progress
            .query_one(
                "select id from agent_jobs where id = $1 for update",
                &[&parent.id],
            )
            .await?;
        let (status, busy) = timeout(
            Duration::from_secs(2),
            h.call("POST", &path, Some(token), body("current")),
        )
        .await??;
        assert_eq!(status, StatusCode::CONFLICT, "{busy}");
        assert_eq!(busy["code"], "agent_placement_busy");
        progress.rollback().await?;
        drop(connection);

        let (status, sent) = h.call("POST", &path, Some(token), body("separate")).await?;
        assert_eq!(status, StatusCode::OK, "{sent}");
        assert_eq!(h.lease(space.runtime).await?["id"], sent["jobId"]);
        Ok(())
    })
    .await
}
