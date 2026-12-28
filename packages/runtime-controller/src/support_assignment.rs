//! Check the claim and saved workspace after a private Support job has ended.
//! A current observation confers no provider permission.
use crate::config::PgPool;
use serde::Deserialize;
use serde_json::Value;
use uuid::Uuid;

#[path = "support_delivery.rs"]
pub(crate) mod delivery;
#[path = "support_destination.rs"]
pub(crate) mod destination;
#[path = "support_proposal.rs"]
pub(crate) mod proposal;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Assignment {
    event_id: Uuid,
    report_id: Uuid,
    route_id: Uuid,
    reporter_id: Uuid,
    owner_id: Uuid,
    automation_id: Uuid,
    credential_id: Uuid,
    runtime_id: Uuid,
    binding: Binding,
    activity_at: String,
    claimed_version: String,
    checkpoint: String,
    enrollment: Value,
    private_base: String,
    saved_revision: String,
    proposal_path: String,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Binding {
    project_id: Uuid,
    conversation_id: Uuid,
    run_id: Uuid,
    job_id: Uuid,
    origin_id: Uuid,
    lease_id: Uuid,
}

fn lower_hex(value: &str, len: usize) -> bool {
    value.len() == len
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn instant(value: &str) -> Option<chrono::DateTime<chrono::Utc>> {
    let text = value
        .strip_suffix('Z')
        .or_else(|| value.strip_suffix("+00:00"))?;
    if text.len() != 19 && (!(21..=26).contains(&text.len()) || text.as_bytes()[19] != b'.') {
        return None;
    }
    let time = chrono::DateTime::parse_from_rfc3339(value).ok()?;
    (time.timestamp_subsec_nanos() < 1_000_000_000).then(|| time.to_utc())
}

fn valid_input(a: &Assignment) -> bool {
    let b = &a.binding;
    let ids = [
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
        b.lease_id,
        b.origin_id,
    ];
    !ids.iter().any(Uuid::is_nil)
        && a.reporter_id != a.owner_id
        && !crate::credentials::is_managed_ai_credential_id(&a.credential_id)
        && matches!(a.enrollment["schemaVersion"].as_u64(), Some(1 | 2))
        && lower_hex(&a.checkpoint, 64)
        && matches!(a.private_base.len(), 40 | 64)
        && lower_hex(&a.private_base, a.private_base.len())
        && lower_hex(&a.saved_revision, a.private_base.len())
        && a.private_base != a.saved_revision
        && !a.proposal_path.contains(['\\', ':'])
        && !a.proposal_path.chars().any(char::is_control)
        && a.proposal_path
            .split('/')
            .all(|c| !matches!(c, "" | "." | ".."))
}

/// An exact version 1 submission. Only the controller can resolve the stored
/// claim and leasing runtime. The caller still pins the run and its Git save.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SingleSubmission<B = Binding> {
    report_id: Uuid,
    route_id: Uuid,
    reporter_id: Uuid,
    owner_id: Uuid,
    automation_id: Uuid,
    credential_id: Uuid,
    one_submission_sha256: String,
    binding: B,
    checkpoint: String,
    private_base: String,
    saved_revision: String,
    proposal_path: String,
}

/// Only dispatch-time identifiers are accepted here. The runtime can acquire
/// its workspace lease and register a different writer after dispatch.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Dispatch {
    project_id: Uuid,
    conversation_id: Uuid,
    run_id: Uuid,
    job_id: Uuid,
}

pub(crate) async fn resolve_save(
    pool: &PgPool,
    input: SingleSubmission<Dispatch>,
) -> Option<(Uuid, Uuid)> {
    verified_save(pool, input).await.ok()
}

// Shared by discovery and the locked proof. Desktop can release a write
// lease while refreshing the workspace before the worker claims its event.
// Count every distinct writer that could still write at claim time or later.
// Two candidates are enough to reject ambiguity, including a locked writer.
const SAVE_WRITERS: &str = "
    select distinct candidate.id, grant_row.origin_id
      from workspace_leases candidate
      join origin_access_grants grant_row on grant_row.lease_id=candidate.id
        and grant_row.project_id=j.project_id and grant_row.user_id=candidate.user_id
     where candidate.project_id=j.project_id and candidate.runtime_id=j.leased_by_runtime_id
       and candidate.user_id=a.user_id and candidate.status='released'
       and candidate.acquired_at>=j.leased_at and candidate.released_at>=e.claimed_at
       and candidate.released_at between candidate.acquired_at and j.completed_at
       and candidate.released_at<=candidate.expires_at
       and candidate.metadata->>'source'='runtime-agent'
       and candidate.metadata->>'runtimeId'=candidate.runtime_id::text
       and candidate.metadata->>'jobId'=j.id::text and candidate.metadata->>'runId'=j.run_id::text
       and grant_row.token_type='http' and 'fs.write'=any(grant_row.scopes) and grant_row.jti is not null
       and not (coalesce(grant_row.metadata,'{}'::jsonb) ? 'personalWrite')
       and grant_row.issued_at<=candidate.released_at and grant_row.expires_at>candidate.acquired_at
     limit 2";

async fn verified_save(
    pool: &PgPool,
    input: SingleSubmission<Dispatch>,
) -> anyhow::Result<(Uuid, Uuid)> {
    let mut client = pool.get().await?;
    let tx = client.transaction().await?;
    prepare(&tx).await?;
    tx.batch_execute("set transaction isolation level serializable")
        .await?;
    let b = input.binding;
    // The artifact never selects its writer. query_one refuses missing or
    // ambiguous pairs. Renewals for the same pair count only once.
    let row = tx.query_one(
        &format!("select writer.id, writer.origin_id, a.status
           from agent_jobs j
           join support_automation_events e on e.job_id=j.id and e.run_id=j.run_id
                and e.route_id=$7 and e.report_id=$8 and e.kind='submitted' and e.claim_action='investigate'
           join automations a on a.user_id=$5 and a.project_id=j.project_id and a.conversation_id=j.conversation_id
           cross join lateral ({SAVE_WRITERS}) writer
          where j.id=$1 and j.run_id=$2 and j.project_id=$3 and j.conversation_id=$4 and a.id=$6"),
        &[&b.job_id,&b.run_id,&b.project_id,&b.conversation_id,&input.owner_id,&input.automation_id,
          &input.route_id,&input.report_id],
    ).await?;
    let lease_id = row.try_get("id")?;
    let origin_id = row.try_get("origin_id")?;
    let phase = match row.try_get::<_, &str>("status")? {
        "active" => Phase::Active,
        "paused" => Phase::Paused,
        _ => anyhow::bail!("inactive submission"),
    };
    let submission = SingleSubmission {
        report_id: input.report_id,
        route_id: input.route_id,
        reporter_id: input.reporter_id,
        owner_id: input.owner_id,
        automation_id: input.automation_id,
        credential_id: input.credential_id,
        one_submission_sha256: input.one_submission_sha256,
        binding: Binding {
            project_id: b.project_id,
            conversation_id: b.conversation_id,
            job_id: b.job_id,
            run_id: b.run_id,
            lease_id,
            origin_id,
        },
        checkpoint: input.checkpoint,
        private_base: input.private_base,
        saved_revision: input.saved_revision,
        proposal_path: input.proposal_path,
    };
    let assignment = submission.resolve(&tx).await?;
    let current = locked_assignment(&tx, &assignment, phase).await?;
    tx.rollback().await?;
    anyhow::ensure!(current, "unverified save");
    Ok((lease_id, origin_id))
}

impl SingleSubmission {
    async fn resolve(&self, tx: &tokio_postgres::Transaction<'_>) -> anyhow::Result<Assignment> {
        // This read is only a locator. The locked observation below must
        // independently match every field, including the original checkpoint.
        let b = &self.binding;
        let row = tx
            .query_one(
                "select e.id, e.activity_at, e.claimed_version, j.leased_by_runtime_id
               from support_automation_events e
               join agent_jobs j on j.id=e.job_id and j.run_id=e.run_id
              where e.route_id=$1 and e.report_id=$2 and e.source_id=e.report_id
                and e.kind='submitted' and e.claim_action='investigate'
                and j.project_id=$3 and j.conversation_id=$4 and j.run_id=$5 and j.id=$6",
                &[
                    &self.route_id,
                    &self.report_id,
                    &b.project_id,
                    &b.conversation_id,
                    &b.run_id,
                    &b.job_id,
                ],
            )
            .await?;
        // Match the exact UTC spelling used by the job's JSON receipt.
        let timestamp = |key: &str| -> Result<_, tokio_postgres::Error> {
            Ok(row
                .try_get::<_, chrono::DateTime<chrono::Utc>>(key)?
                .to_rfc3339_opts(chrono::SecondsFormat::AutoSi, true))
        };
        Ok(Assignment {
            event_id: row.try_get("id")?,
            activity_at: timestamp("activity_at")?,
            claimed_version: timestamp("claimed_version")?,
            runtime_id: row.try_get("leased_by_runtime_id")?,
            report_id: self.report_id,
            route_id: self.route_id,
            reporter_id: self.reporter_id,
            owner_id: self.owner_id,
            automation_id: self.automation_id,
            credential_id: self.credential_id,
            binding: self.binding.clone(),
            enrollment: serde_json::json!({
                "schemaVersion": 1,
                "credentialId": self.credential_id,
                "reporterId": self.reporter_id,
                "oneSubmissionSha256": self.one_submission_sha256,
            }),
            checkpoint: self.checkpoint.clone(),
            private_base: self.private_base.clone(),
            saved_revision: self.saved_revision.clone(),
            proposal_path: self.proposal_path.clone(),
        })
    }
}

enum Evidence<'a> {
    Full(&'a Assignment),
    Single(&'a SingleSubmission),
}

pub(crate) async fn check_single_submission(pool: &PgPool, input: &SingleSubmission) -> bool {
    observe(pool, Evidence::Single(input), Phase::Active)
        .await
        .unwrap_or(false)
}

// Only an acknowledged commit counts. Never retry a failed or uncertain
// transition, even if an independent paused observation is now positive.
pub(crate) async fn pause_single_submission(pool: &PgPool, input: &SingleSubmission) -> bool {
    pause_if_current(pool, input).await.unwrap_or(false)
}

async fn pause_if_current(pool: &PgPool, input: &SingleSubmission) -> anyhow::Result<bool> {
    let mut client = pool.get().await?;
    let tx = client.transaction().await?;
    prepare(&tx).await?;
    tx.batch_execute("set transaction isolation level serializable")
        .await?;
    let a = input.resolve(&tx).await?;
    if !locked_assignment(&tx, &a, Phase::Active).await? {
        tx.rollback().await?;
        return Ok(false);
    }
    // Support dispatch sets both timestamps to the same transaction time.
    // Any later owner edit, including a resume, advances only updated_at.
    let changed = tx
        .execute(
            "update automations set status='paused'
             where id=$1 and user_id=$2 and project_id=$3 and conversation_id=$4
               and metadata->'supportSubscription'=$5::jsonb and status='active'
               and locked_until is null and next_run_at is null and updated_at=last_run_at",
            &[
                &a.automation_id,
                &a.owner_id,
                &a.binding.project_id,
                &a.binding.conversation_id,
                &a.enrollment,
            ],
        )
        .await?;
    if changed != 1 || !locked_assignment(&tx, &a, Phase::Paused).await? {
        tx.rollback().await?;
        return Ok(false);
    }
    tx.commit().await?;
    Ok(true)
}

// This observes only the assignment. Never turn its response into a grant
// or a reusable authorization for an external action. A user reply, role
// change or revocation can invalidate the observation immediately.
pub(crate) async fn check_completed_assignment(pool: &PgPool, input: &Assignment) -> bool {
    observe(pool, Evidence::Full(input), Phase::Active)
        .await
        .unwrap_or(false)
}

// A registrar needs the original claim after the owner has paused the job.
// This separate operation cannot treat an active job as paused or vice versa.
pub(crate) async fn check_paused_submission(pool: &PgPool, input: &SingleSubmission) -> bool {
    observe(pool, Evidence::Single(input), Phase::Paused)
        .await
        .unwrap_or(false)
}

async fn observe(pool: &PgPool, input: Evidence<'_>, phase: Phase) -> anyhow::Result<bool> {
    let mut client = pool.get().await?;
    let tx = client.transaction().await?;
    prepare(&tx).await?;
    let resolved;
    let a = match input {
        Evidence::Full(assignment) => assignment,
        Evidence::Single(case) => {
            resolved = case.resolve(&tx).await?;
            &resolved
        }
    };
    let current = locked_assignment(&tx, a, phase).await?;
    tx.rollback().await?;
    Ok(current)
}

async fn prepare(tx: &tokio_postgres::Transaction<'_>) -> anyhow::Result<()> {
    tx.batch_execute(
        "set transaction isolation level read committed;
         set local row_security = off;
         set local search_path = pg_catalog, public, pg_temp;
         set local statement_timeout = '4s';
         set local lock_timeout = '500ms'",
    )
    .await?;
    Ok(())
}

enum Phase {
    Active,
    Paused,
    // Only issued after locking a matching sealed delivery and report.
    Linked(chrono::DateTime<chrono::Utc>),
}

async fn locked_assignment(
    tx: &tokio_postgres::Transaction<'_>,
    a: &Assignment,
    phase: Phase,
) -> anyhow::Result<bool> {
    let (paused, linked) = match phase {
        Phase::Active => (false, None),
        Phase::Paused => (true, None),
        Phase::Linked(version) => (true, Some(version)),
    };
    let (Some(activity), Some(version)) = (instant(&a.activity_at), instant(&a.claimed_version))
    else {
        return Ok(false);
    };
    if !valid_input(a) {
        return Ok(false);
    }
    let b = &a.binding;
    // Serialize with the report writer and with inserts referencing these
    // parents. Read-committed observers take a fresh snapshot after locking.
    // The serializable registrar requires a separate post-commit observation.
    // NO KEY UPDATE on the route keeps ordinary report submissions unblocked.
    let parents = tx
        .query_opt(
            "select true from projects p
         join organizations org on org.id=p.org_id
         join conversations c on c.project_id=p.id
         join runs run on run.project_id=p.id and run.conversation_id=c.id
         join bug_reports b on b.id=$4 and b.user_id=$6
         join support_automation_routes r on r.id=$7 and r.automation_id=$8
              and r.owner_id=$5 and r.reporter_id=$6 and r.project_id=p.id
              and r.conversation_id=c.id and r.enabled and r.retired_at is null
         where p.id=$1 and c.id=$2 and run.id=$3 and p.owner_user_id=$5 and c.created_by=$5
           and not pg_is_in_recovery()
         for update of p,org,c,run,b skip locked for no key update of r skip locked",
            &[
                &b.project_id,
                &b.conversation_id,
                &b.run_id,
                &a.report_id,
                &a.owner_id,
                &a.reporter_id,
                &a.route_id,
                &a.automation_id,
            ],
        )
        .await?;

    let mut current = false;
    if parents.is_some() {
        let sql = format!(
            include_str!("support_assignment.sql"),
            writers = SAVE_WRITERS,
            pin = super::subscription::PIN_MATCH,
            enrollment = super::subscription::ENROLLMENT
        );
        let row = tx
            .query_opt(
                &sql,
                &[
                    &a.event_id,
                    &a.report_id,
                    &a.route_id,
                    &a.reporter_id,
                    &a.owner_id,
                    &a.automation_id,
                    &b.project_id,
                    &b.conversation_id,
                    &b.run_id,
                    &b.job_id,
                    &a.credential_id,
                    &a.runtime_id,
                    &b.lease_id,
                    &b.origin_id,
                    &activity,
                    &version,
                    &a.enrollment,
                    &a.activity_at,
                    &a.checkpoint,
                    &paused,
                    &linked,
                ],
            )
            .await?;
        if let Some(record) = row {
            current = valid_save(a, &record.try_get::<_, Value>(0)?);
        }
    }
    Ok(current)
}

fn valid_save(expected: &Assignment, artifacts: &Value) -> bool {
    let Some(list) = artifacts.as_array() else {
        return false;
    };
    let mut saves = list.iter().filter(|item| {
        item["kind"]
            .as_str()
            .is_some_and(|k| k.starts_with("origin/apply"))
    });
    let Some(save) = saves.next() else {
        return false;
    };
    let m = &save["metadata"];
    saves.next().is_none()
        && save["kind"] == "origin/apply"
        && m.get("lane").is_none()
        && m["originId"] == expected.binding.origin_id.to_string()
        && m["leaseId"] == expected.binding.lease_id.to_string()
        && m["gitSyncStatus"] == "synced"
        && m["gitSyncAttempted"] == true
        && m.get("gitSyncError") == Some(&Value::Null)
        && m.get("recoveryRef") == Some(&Value::Null)
        && m["gitBaseRev"] == expected.private_base
        && m["gitRev"] == expected.saved_revision
        && m["paths"]
            .as_array()
            .is_some_and(|paths| paths.len() == 1 && paths[0] == expected.proposal_path)
        && ["conflictedPaths", "rejectedPaths"]
            .iter()
            .all(|field| m[*field].as_array().is_some_and(Vec::is_empty))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn assignment_timestamps_cannot_silently_lose_precision() {
        let exact = instant("2026-03-10T09:10:11.123456Z").unwrap();
        assert_eq!(instant("2026-03-10T09:10:11.123456+00:00"), Some(exact));
        for value in [
            "2026-03-10T09:10:11.1234567Z",
            "2026-03-10T09:10:11",
            "2026-03-10T10:10:11.123456+01:00",
            "2026-03-10T09:10:60Z",
        ] {
            assert!(instant(value).is_none());
        }
    }

    #[test]
    fn only_a_single_complete_save_of_the_selected_proposal_matches() {
        let binding = Binding {
            project_id: Uuid::new_v4(),
            conversation_id: Uuid::new_v4(),
            run_id: Uuid::new_v4(),
            job_id: Uuid::new_v4(),
            origin_id: Uuid::new_v4(),
            lease_id: Uuid::new_v4(),
        };
        let request = Assignment {
            event_id: Uuid::new_v4(),
            report_id: Uuid::new_v4(),
            route_id: Uuid::new_v4(),
            reporter_id: Uuid::new_v4(),
            owner_id: Uuid::new_v4(),
            automation_id: Uuid::new_v4(),
            credential_id: Uuid::new_v4(),
            runtime_id: Uuid::new_v4(),
            binding,
            activity_at: "2026-03-10T09:10:11.123456Z".into(),
            claimed_version: "2026-03-10T09:10:12Z".into(),
            checkpoint: "a".repeat(64),
            enrollment: Value::Null,
            private_base: "a".repeat(40),
            saved_revision: "b".repeat(40),
            proposal_path: "out/change.json".into(),
        };
        let save = json!({"kind":"origin/apply","metadata":{
            "originId":request.binding.origin_id, "leaseId":request.binding.lease_id,
            "gitSyncStatus":"synced", "gitSyncAttempted":true, "gitSyncError":null, "recoveryRef":null,
            "gitBaseRev":request.private_base, "gitRev":request.saved_revision,
            "paths":[request.proposal_path], "conflictedPaths":[], "rejectedPaths":[]
        }});
        assert!(valid_save(&request, &json!([{"kind":"turn/phases"},save])));
        for invalid in [
            json!([]),
            json!([save, save]),
            json!([save,{"kind":"origin/apply-skipped"}]),
        ] {
            assert!(!valid_save(&request, &invalid));
        }
        for (key, value) in [
            ("lane", Value::Null),
            ("originId", json!(Uuid::new_v4())),
            ("leaseId", json!(Uuid::new_v4())),
            ("gitSyncStatus", json!("failed")),
            ("gitSyncAttempted", json!(false)),
            ("gitSyncError", json!("failed")),
            ("recoveryRef", json!("another")),
            ("gitBaseRev", json!("c".repeat(40))),
            ("gitRev", json!("c".repeat(40))),
            ("paths", json!(["other"])),
            ("paths", json!([request.proposal_path, "extra"])),
            ("conflictedPaths", json!(["conflict"])),
            ("rejectedPaths", json!(["rejected"])),
        ] {
            let mut item = save.clone();
            item["metadata"][key] = value;
            assert!(!valid_save(&request, &json!([item])), "{key}");
        }
        for key in [
            "gitSyncError",
            "recoveryRef",
            "conflictedPaths",
            "rejectedPaths",
        ] {
            let mut item = save.clone();
            item["metadata"].as_object_mut().unwrap().remove(key);
            assert!(!valid_save(&request, &json!([item])), "{key}");
        }
    }
}
