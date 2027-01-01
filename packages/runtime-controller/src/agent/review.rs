//! A scheduled review may finish only after reading its eligible connections.
//! Reuse the job and run so the one-finding limit, reserve and schedule hold.
use super::{
    extract_turn_usage_from_artifacts, extract_web_search_usage_from_artifacts, workspace_backup,
    TurnUsage,
};
use crate::{internal_error, space_connections, ApiError};
use axum::{http::StatusCode, Json};
use serde_json::{json, Value};
use tokio_postgres::Transaction;
use uuid::Uuid;

pub(super) const ERROR: &str =
    "Review incomplete. The agent did not check all connected spaces enabled for this review.";
const RETRY: &str = "spaceReviewRetry";
const REASON: &str = "space_review_incomplete";

pub(super) enum Coverage {
    Covered,
    Requeued,
    Incomplete,
}

/// Called with the completed job locked, before any result is published.
pub(super) async fn check(
    tx: &Transaction<'_>,
    row: &tokio_postgres::Row,
    payload: &Value,
    artifacts: &Value,
) -> Result<Coverage, (StatusCode, Json<ApiError>)> {
    let owner = payload["user_id"]
        .as_str()
        .and_then(|s| s.parse::<Uuid>().ok())
        .ok_or_else(|| internal_error("Missing review owner"))?;
    let project: Uuid = row.get("project_id");
    let job: Uuid = row.get("id");
    let attempt = row.get("lease_attempts");
    if space_connections::review_covered(tx, owner, project, job, attempt).await? {
        return Ok(Coverage::Covered);
    }

    // Submission checked coverage under the active lease. A grant added
    // after delivery belongs to the next review. Never replay a delivery.
    let state = tx.query_one(
        "select exists(select from space_recommendations where delivered_run_id = j.run_id) as delivered,
                exists(select from automations a
                       where a.id::text = j.payload #>> '{metadata,spaceReview,automationId}'
                         and a.user_id = $2 and a.project_id = j.project_id
                         and a.conversation_id = j.conversation_id and a.mode = 'space_review'
                         and a.result_visibility = 'private' for share of a skip locked)
                and j.parent_job_id is null and j.grant_ids is null and j.engine is null
                and j.plan_group_id is null and j.run_id is not null
                and not exists(select from agent_jobs child where child.parent_job_id = j.id) as retryable
         from agent_jobs j where id = $1", &[&job, &owner]
    ).await.map_err(|e| internal_error(format!("check incomplete review: {e}")))?;
    if state.get::<_, bool>("delivered") {
        return Ok(Coverage::Covered);
    }
    tx.execute("update agent_jobs set status='failed', outcome='failed', summary=$2, error_message=$2 where id=$1",
        &[&job, &ERROR]).await.map_err(|e| internal_error(format!("mark review incomplete: {e}")))?;
    if payload.get(RETRY).is_some()
        || !state.get::<_, bool>("retryable")
        || crate::system_turns::artifacts_wrote_files(artifacts)
        || workspace_backup(artifacts).is_some()
        // A managed search can carry over on one machine but restart on
        // another. Settle that usage once instead of replaying the search.
        || extract_web_search_usage_from_artifacts(artifacts).is_some()
    {
        return Ok(Coverage::Incomplete);
    }

    // An incomplete turn can already have used tokens. Keep only the counters
    // for the single settlement, never tool results or source text.
    let prompt = payload["prompt_text"].as_str().unwrap_or_default();
    let changes = json!({
        (RETRY): {"usage": extract_turn_usage_from_artifacts(artifacts)},
        "prompt_text": format!("{prompt}\nThe previous attempt missed the connected spaces. Start with `instafy conversation list --connected --json` and review the results before deciding.")
    });
    let retried = crate::runtime::requeue_failed_job(
        tx,
        project,
        job,
        row.get("credential_id"),
        REASON,
        &changes,
    )
    .await
    .map_err(|e| internal_error(format!("retry incomplete review: {e}")))?;
    Ok(if retried {
        Coverage::Requeued
    } else {
        Coverage::Incomplete
    })
}

pub(super) fn total_usage(payload: &Value, current: Option<TurnUsage>) -> Option<TurnUsage> {
    if !space_connections::is_review(payload) {
        return current;
    }
    let Some(prior) = payload
        .get(RETRY)
        .and_then(|v| serde_json::from_value::<TurnUsage>(v["usage"].clone()).ok())
    else {
        return current;
    };
    Some(match current {
        None => prior,
        Some(now) => TurnUsage {
            input_tokens: prior.input_tokens.saturating_add(now.input_tokens),
            cached_input_tokens: prior
                .cached_input_tokens
                .saturating_add(now.cached_input_tokens),
            output_tokens: prior.output_tokens.saturating_add(now.output_tokens),
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_managed_review_carries_usage_into_its_retry() {
        let usage = TurnUsage {
            input_tokens: 80,
            cached_input_tokens: 20,
            output_tokens: 5,
        };
        let mut payload = json!({ (RETRY): { "usage": usage } });
        assert!(total_usage(&payload, None).is_none());
        payload["metadata"] = json!({"spaceReview":{"enforcedBy":"runtime-controller"}});
        assert_eq!(total_usage(&payload, None).unwrap().input_tokens, 80);
        let total = total_usage(&payload, Some(usage)).unwrap();
        assert_eq!(
            (
                total.input_tokens,
                total.cached_input_tokens,
                total.output_tokens
            ),
            (160, 40, 10)
        );
    }
}
