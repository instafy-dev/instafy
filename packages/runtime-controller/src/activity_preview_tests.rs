//! What a run's row in the activity feed previews. The feed is read by
//! everyone who can open the conversation (Home, the Team panel), so a failed
//! run's row keeps no preview: its error is a diagnostic, which the
//! conversation keeps in the failed message, behind its row's Details. A
//! finished run's row keeps its summary.

use super::{KIND_RUN_FAILED, KIND_RUN_FINISHED};
use crate::agent;
use crate::tests_managed_ai_refund::{agent_complete_request, seed_reserved_managed_ai_prompt};
use axum::http::StatusCode;
use serde_json::json;
use tower::ServiceExt;

/// What the runtime reported for a turn whose first model request the AI
/// proxy refused, since it could not renew its sign-in: a status line and
/// the proxy's address inside the machine.
const PROXY_REFUSAL: &str = "unexpected status 424 Failed Dependency: Upstream credentials could not be refreshed., url: http://proxy:8789/v1/responses";
const SUMMARY: &str = "The blue version reads better on a phone.";

#[tokio::test]
async fn a_failed_runs_feed_row_keeps_no_preview_and_a_finished_runs_keeps_its_summary(
) -> anyhow::Result<()> {
    for (label, completion, kind, preview) in [
        (
            "feed-row-of-a-failed-run",
            json!({ "outcome": "failed", "error_message": PROXY_REFUSAL, "artifacts": [] }),
            KIND_RUN_FAILED,
            None,
        ),
        (
            "feed-row-of-a-finished-run",
            json!({ "outcome": "succeeded", "summary": SUMMARY, "artifacts": [] }),
            KIND_RUN_FINISHED,
            Some(SUMMARY.to_string()),
        ),
    ] {
        let Some(fixture) = seed_reserved_managed_ai_prompt(label).await? else {
            eprintln!("skipping activity preview test: TEST_DATABASE_URL not set");
            return Ok(());
        };
        let mut completion = completion;
        completion["job_id"] = json!(fixture.job_id);
        let request = agent_complete_request(&fixture, completion).await?;
        let response = agent::router()
            .with_state(fixture.state.clone())
            .oneshot(request)
            .await?;
        assert_eq!(response.status(), StatusCode::OK, "{label}");

        let connection = fixture.pool.get().await?;
        let ends: Vec<(String, Option<String>)> = connection
            .query(
                "select kind, preview from activity_events
                 where run_id = $1 and kind in ($2, $3) order by id",
                &[&fixture.run_id, &KIND_RUN_FINISHED, &KIND_RUN_FAILED],
            )
            .await?
            .iter()
            .map(|row| (row.get("kind"), row.get("preview")))
            .collect();
        assert_eq!(ends, vec![(kind.to_string(), preview)], "{label}");
        // No row of the space's feed carries the diagnostic, while the failed
        // message still does, for its Details.
        let feed_rows_with_it: i64 = connection
            .query_one(
                "select count(*) from activity_events
                 where project_id = $1 and (preview like '%proxy:8789%' or title like '%proxy:8789%')",
                &[&fixture.project_id],
            )
            .await?
            .get(0);
        assert_eq!(feed_rows_with_it, 0, "{label}");
        let messages_with_it: i64 = connection
            .query_one(
                "select count(*) from conversation_messages
                 where project_id = $1 and metadata ->> 'errorMessage' = $2",
                &[&fixture.project_id, &PROXY_REFUSAL],
            )
            .await?
            .get(0);
        assert_eq!(
            messages_with_it,
            i64::from(kind == KIND_RUN_FAILED),
            "{label}"
        );
        drop(connection);
        fixture.cleanup().await?;
    }
    Ok(())
}
