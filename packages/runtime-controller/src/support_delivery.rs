//! Trusted registrar only. The caller verifies the repository, journal,
//! protected merge and Git objects independently. Never accept this input
//! from a worker, a report or a public endpoint.
use super::{instant, locked_assignment, lower_hex, prepare, Assignment, Phase, SingleSubmission};
use crate::config::PgPool;
use chrono::{DateTime, SecondsFormat, Utc};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tokio_postgres::Transaction;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MergedChange {
    submission: SingleSubmission,
    repository: String,
    number: u64,
    head: String,
    merge_commit: String,
}

impl MergedChange {
    fn valid(&self) -> bool {
        let Some((owner, repo)) = self.repository.split_once('/') else {
            return false;
        };
        crate::automation_github::valid_repository(owner, repo)
            && (1..=9_007_199_254_740_991).contains(&self.number)
            && self.head != self.merge_commit
            && [&self.head, &self.merge_commit]
                .iter()
                .all(|sha| lower_hex(sha, 40) && !sha.bytes().all(|c| c == b'0'))
    }

    fn url(&self) -> String {
        format!(
            "https://github.com/{}/pull/{}",
            self.repository, self.number
        )
    }

    // Keep this v1 encoding stable. Neither raw claim details nor the
    // private workspace selection need to be persisted a second time.
    fn proof(&self, a: &Assignment, linked: DateTime<Utc>) -> Vec<u8> {
        let b = &a.binding;
        let fields = serde_json::json!([
            "support-delivery-v1",
            a.event_id,
            a.report_id,
            a.route_id,
            a.reporter_id,
            a.owner_id,
            a.automation_id,
            a.credential_id,
            a.runtime_id,
            b.project_id,
            b.conversation_id,
            b.run_id,
            b.job_id,
            b.origin_id,
            b.lease_id,
            a.activity_at,
            a.claimed_version,
            a.checkpoint,
            self.submission.one_submission_sha256,
            a.private_base,
            a.saved_revision,
            a.proposal_path,
            self.repository,
            self.number,
            self.head,
            self.merge_commit,
            linked.timestamp_micros()
        ]);
        Sha256::digest(fields.to_string().as_bytes()).to_vec()
    }
}

async fn read_link(
    tx: &Transaction<'_>,
    a: &Assignment,
    change: &MergedChange,
) -> anyhow::Result<Option<String>> {
    let Some(row) = tx
        .query_opt(
            "select d.linked_version, d.proof
         from support_automation_deliveries d
         join support_automation_events e on e.id=d.submission_id
         join bug_reports b on b.id=e.report_id
         where d.submission_id=$1 and b.id=$2 and b.updated_at=d.linked_version
           and d.linked_version>e.claimed_version and b.assignee is null
           and b.github_issue_url=$3
           and (select count(*)=3 and bool_or(label='autofix:pending-release')
                and bool_or(label='autofix:pr') and bool_or(label='autofix:head:'||$4::text)
                from jsonb_array_elements_text(b.labels) labels(label)
                where label ~ '^[[:space:]]*autofix:')
         for share of d,e,b skip locked",
            &[&a.event_id, &a.report_id, &change.url(), &change.head],
        )
        .await?
    else {
        return Ok(None);
    };
    let version: DateTime<Utc> = row.try_get(0)?;
    if row.try_get::<_, Vec<u8>>(1)? != change.proof(a, version)
        || !locked_assignment(tx, a, Phase::Linked(version)).await?
    {
        return Ok(None);
    }
    Ok(Some(version.to_rfc3339_opts(SecondsFormat::Micros, true)))
}

pub(crate) async fn check_delivery(
    pool: &PgPool,
    change: &MergedChange,
) -> anyhow::Result<Option<String>> {
    if !change.valid() {
        return Ok(None);
    }
    let mut connection = pool.get().await?;
    let tx = connection.transaction().await?;
    prepare(&tx).await?;
    let a = change.submission.resolve(&tx).await?;
    let observed = read_link(&tx, &a, change).await?;
    tx.rollback().await?;
    Ok(observed)
}

pub(crate) async fn record_merge(
    pool: &PgPool,
    change: &MergedChange,
) -> anyhow::Result<Option<String>> {
    if !change.valid() {
        return Ok(None);
    }
    let mut connection = pool.get().await?;
    let tx = connection.transaction().await?;
    prepare(&tx).await?;
    tx.batch_execute("set transaction isolation level serializable")
        .await?;
    let a = change.submission.resolve(&tx).await?;
    let observed = link(&tx, &a, change).await?;
    if observed.is_some() {
        tx.commit().await?;
    } else {
        tx.rollback().await?;
    }
    Ok(observed)
}

async fn link(
    tx: &Transaction<'_>,
    a: &Assignment,
    change: &MergedChange,
) -> anyhow::Result<Option<String>> {
    if !locked_assignment(tx, a, Phase::Paused).await? {
        return Ok(None);
    }
    let Some(row) = tx
        .query_opt(
            "update bug_reports b
         set assignee=null, updated_at=clock_timestamp(), github_issue_url=$3,
             labels=(select coalesce(jsonb_agg(label order by pos),'[]'::jsonb)
                     from jsonb_array_elements(b.labels) with ordinality as labels(label,pos)
                     where coalesce(label #>> '{}','') !~ '^[[:space:]]*autofix:')
                    || jsonb_build_array('autofix:pending-release','autofix:pr','autofix:head:'||$4::text)
         where b.id=$1 and b.updated_at=$2 and b.updated_at<clock_timestamp()
         returning updated_at",
            &[&a.report_id, &instant(&a.claimed_version), &change.url(), &change.head],
        )
        .await?
    else {
        return Ok(None);
    };
    let version: DateTime<Utc> = row.try_get(0)?;
    let count = tx
        .execute(
            "insert into support_automation_deliveries(submission_id,proof,linked_version)
         values($1,$2,$3) on conflict (submission_id) do nothing",
            &[&a.event_id, &change.proof(a, version), &version],
        )
        .await?;
    if count != 1 {
        return Ok(None);
    }
    read_link(tx, a, change).await
}
