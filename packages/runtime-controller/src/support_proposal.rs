//! Observe one owner decision for a trusted publisher. This does not write
//! to GitHub or attest to Git contents. The publisher independently verifies
//! candidate bytes, its operation journal, remote state and branch policy.
use super::{instant, locked_assignment, lower_hex, prepare, Phase, SingleSubmission};
use crate::automation_github::{valid_repository, GithubTarget};
use crate::config::PgPool;
use serde::Deserialize;
use serde_json::Value;
use std::time::Duration;
use uuid::Uuid;

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Action {
    Push,
    Draft,
    Label,
    Ready,
    Arm,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Proposal {
    permission_id: Uuid,
    connection_id: Uuid,
    github: GithubTarget,
    repository: String,
    submission: SingleSubmission,
    base: String,
    red: String,
    head: String,
    action: Action,
    // Required even when no pull request number has been assigned.
    number: Value,
}

impl Proposal {
    fn valid(&self) -> bool {
        let g = &self.github;
        !self.permission_id.is_nil()
            && !self.connection_id.is_nil()
            && self.permission_id != self.connection_id
            && valid_repository(&g.organization, &g.repository)
            && self.repository == format!("{}/{}", g.organization, g.repository)
            && [&self.base, &self.red, &self.head]
                .iter()
                .all(|sha| lower_hex(sha, 40) && !sha.bytes().all(|v| v == b'0'))
            && self.base != self.head
            && self.base != self.red
            && self.red != self.head
            && match self.action {
                Action::Push | Action::Draft => self.number.is_null(),
                Action::Label | Action::Ready | Action::Arm => {
                    matches!(self.number.as_u64(), Some(1..=9_007_199_254_740_991))
                }
            }
    }

    async fn observe(&self, pool: &PgPool) -> anyhow::Result<(Uuid, Uuid, String, String)> {
        let mut client = pool.get().await?;
        let tx = client.transaction().await?;
        prepare(&tx).await?;
        let a = self.submission.resolve(&tx).await?;
        anyhow::ensure!(
            locked_assignment(&tx, &a, Phase::Paused).await?,
            "inactive assignment"
        );
        let activity =
            instant(&a.activity_at).ok_or_else(|| anyhow::anyhow!("invalid activity"))?;
        let g = &self.github;
        let current: bool = tx.query_one(
            "select public.automation_proposal_permission_current($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
            &[&self.permission_id, &self.connection_id, &a.owner_id, &a.binding.project_id,
              &a.automation_id, &g.app_id, &g.installation_id, &g.account_id,
              &g.repository_id, &activity],
        ).await?.try_get(0)?;
        tx.rollback().await?;
        anyhow::ensure!(current, "inactive permission");
        Ok((a.event_id, a.runtime_id, a.activity_at, a.claimed_version))
    }
}

pub(crate) async fn check(
    pool: &PgPool,
    input: &Proposal,
    verify: impl AsyncFnOnce(&GithubTarget) -> Result<(), ()>,
) -> bool {
    if !input.valid() {
        return false;
    }

    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    let Ok(first) = input.observe(pool).await else {
        return false;
    };
    // Never cancel provider cleanup to enforce freshness. The verifier
    // bounds each request, including revocation, with its own deadline.
    // No database lock or pool slot is held during the provider calls.
    tokio::time::Instant::now() < deadline
        && verify(&input.github).await.is_ok()
        && tokio::time::Instant::now() < deadline
        && input.observe(pool).await.is_ok_and(|last| first == last)
        && tokio::time::Instant::now() < deadline
}
