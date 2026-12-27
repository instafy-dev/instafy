//! Read-only preflight for an isolated, paused, single-submission automation.
//! Only the separate connection command checks the provider. Neither reserves a job.
use super::{instant, lower_hex, prepare};
use crate::automation_github::{valid_repository, GithubTarget};
use crate::{
    config::PgPool, credentials::is_managed_ai_credential_id, sign_in_room::credential_limit,
};
use serde::Deserialize;
use serde_json::Value;
use uuid::Uuid;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Destination {
    owner_id: Uuid,
    project_id: Uuid,
    conversation_id: Uuid,
    automation_id: Uuid,
    reporter_id: Uuid,
    credential_id: Uuid,
    prompt_sha256: String,
    one_submission_sha256: String,
    route: Route,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Route {
    Unbound,
    Disabled(Uuid),
    Enabled(Uuid),
    Waiting(Receipt),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Receipt {
    route_id: Uuid,
    report_id: Uuid,
    created_at: String,
}

pub(crate) async fn check(pool: &PgPool, expected: &Destination) -> bool {
    inspect(pool, expected, None).await.unwrap_or(false)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Connection {
    destination: Destination,
    permission_id: Uuid,
    connection_id: Uuid,
    github: GithubTarget,
}

pub(crate) async fn check_connection(
    pool: &PgPool,
    input: &Connection,
    verify: impl AsyncFnOnce(&GithubTarget) -> Result<(), ()>,
) -> bool {
    if matches!(input.destination.route, Route::Unbound)
        || input.permission_id.is_nil()
        || input.connection_id.is_nil()
        || input.permission_id == input.connection_id
        || !valid_repository(&input.github.organization, &input.github.repository)
    {
        return false;
    }
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(30);
    let current = || inspect(pool, &input.destination, Some(input));
    // Release the database connection before contacting the provider. Let
    // token revocation finish even when the observation has become stale.
    current().await.unwrap_or(false)
        && tokio::time::Instant::now() < deadline
        && verify(&input.github).await.is_ok()
        && tokio::time::Instant::now() < deadline
        && current().await.unwrap_or(false)
        && tokio::time::Instant::now() < deadline
}

async fn inspect(
    pool: &PgPool,
    d: &Destination,
    connection: Option<&Connection>,
) -> anyhow::Result<bool> {
    let (route, enabled, report, created) = match &d.route {
        Route::Unbound => (None, false, None, None),
        Route::Disabled(id) => (Some(*id), false, None, None),
        Route::Enabled(id) => (Some(*id), true, None, None),
        Route::Waiting(receipt) => {
            let Some(time) = instant(&receipt.created_at) else {
                return Ok(false);
            };
            (
                Some(receipt.route_id),
                true,
                Some(receipt.report_id),
                Some(time),
            )
        }
    };
    if d.owner_id == d.reporter_id
        || [
            d.owner_id,
            d.project_id,
            d.conversation_id,
            d.automation_id,
            d.reporter_id,
            d.credential_id,
        ]
        .iter()
        .any(Uuid::is_nil)
        || report.is_some_and(|id| id.is_nil())
        || route.is_some_and(|id| id.is_nil())
        || is_managed_ai_credential_id(&d.credential_id)
        || !lower_hex(&d.prompt_sha256, 64)
        || !lower_hex(&d.one_submission_sha256, 64)
    {
        return Ok(false);
    }
    let mut client = pool.get().await?;
    // The existing grant predicate takes short shared locks, which require
    // a writable transaction. No data changes and no locks survive this check.
    let tx = client
        .build_transaction()
        .read_only(connection.is_none())
        .start()
        .await?;
    prepare(&tx).await?;
    if let Some(binding) = connection {
        // Check the grant and route in one snapshot. Once a report exists,
        // a replacement grant issued after that report cannot authorize it.
        tx.batch_execute("set transaction isolation level repeatable read")
            .await?;
        let g = &binding.github;
        let granted: bool = tx
            .query_one(
                "select public.automation_proposal_permission_current(
                $1,$2,$3,$4,$5,$6,$7,$8,$9,coalesce($10::timestamptz,statement_timestamp()))",
                &[
                    &binding.permission_id,
                    &binding.connection_id,
                    &d.owner_id,
                    &d.project_id,
                    &d.automation_id,
                    &g.app_id,
                    &g.installation_id,
                    &g.account_id,
                    &g.repository_id,
                    &created,
                ],
            )
            .await?
            .try_get(0)?;
        if !granted {
            tx.rollback().await?;
            return Ok(false);
        }
    }
    let result = tx
        .query_opt(
            include_str!("support_destination.sql"),
            &[
                &d.owner_id,
                &d.project_id,
                &d.conversation_id,
                &d.automation_id,
                &d.reporter_id,
                &d.credential_id,
                &d.prompt_sha256,
                &route,
                &enabled,
                &d.one_submission_sha256,
                &report,
                &created,
            ],
        )
        .await?;
    tx.rollback().await?;
    let Some(row) = result else { return Ok(false) };
    let usage: Option<Value> = row.try_get(1)?;
    Ok(credential_limit(row.try_get(0)?, usage.as_ref(), row.try_get(2)?).is_none())
}
