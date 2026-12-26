//! Read-only preflight for an isolated, paused, single-submission automation.
//! A match neither reserves the destination nor attests a provider connection.
use super::{instant, lower_hex, prepare};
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
    inspect(pool, expected).await.unwrap_or(false)
}

async fn inspect(pool: &PgPool, d: &Destination) -> anyhow::Result<bool> {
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
    let tx = client.build_transaction().read_only(true).start().await?;
    prepare(&tx).await?;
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
