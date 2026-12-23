//! Check the claim and saved workspace after a private Support job has ended.
//! A current observation confers no provider permission.
use crate::config::PgPool;
use serde::Deserialize;
use serde_json::Value;
use uuid::Uuid;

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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Binding {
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

// This observes only the assignment. Never turn its response into a grant
// or a reusable authorization for an external action. A user reply, role
// change or revocation can invalidate the observation immediately.
pub(crate) async fn check_completed_assignment(pool: &PgPool, input: &Assignment) -> bool {
    observe(pool, input).await.unwrap_or(false)
}

async fn observe(pool: &PgPool, a: &Assignment) -> anyhow::Result<bool> {
    let (Some(activity), Some(version)) = (instant(&a.activity_at), instant(&a.claimed_version))
    else {
        return Ok(false);
    };
    if !valid_input(a) {
        return Ok(false);
    }
    let mut client = pool.get().await?;
    let tx = client.transaction().await?;
    tx.batch_execute(
        "set transaction isolation level read committed;
         set local row_security = off;
         set local search_path = pg_catalog, public, pg_temp;
         set local statement_timeout = '4s';
         set local lock_timeout = '500ms'",
    )
    .await?;
    let b = &a.binding;
    // Serialize with the report writer and with inserts referencing these
    // parents. Take a new snapshot for the membership checks after locking.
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
                ],
            )
            .await?;
        if let Some(record) = row {
            current = valid_save(a, &record.try_get::<_, Value>(0)?);
        }
    }
    tx.rollback().await?;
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
