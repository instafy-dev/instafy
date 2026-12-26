use super::*;
use crate::automation_github::GithubTarget;
use crate::automations::assignment::proposal::{check, Proposal};

pub(super) async fn grant(case: &SupportAutomation, connection: Uuid) -> anyhow::Result<Uuid> {
    let (status, body) = automation_json_request(
        &case.app,
        "POST",
        &format!(
            "/automations/{}/connections/{connection}/proposal-permission",
            case.automation_id
        ),
        &case.owner_token,
        json!({"action":"github.pull_request.propose"}),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "{body}");
    Ok(serde_json::from_value(body["id"].clone())?)
}

async fn completed(case: &SupportAutomation, grant_first: bool) -> anyhow::Result<Value> {
    case.set_status("paused").await?;
    let connection = accept_test_metadata_offer(case, case.automation_id, 17).await?;
    let permission = if grant_first {
        grant(case, connection).await?
    } else {
        Uuid::new_v4()
    };
    case.set_status("active").await?;
    let assignment = finish_support_assignment(case, false).await?;
    Ok(json!({
        "connectionId":connection, "permissionId":permission,
        "github":{"organization":"example","repository":"widgets","appId":11,
                  "installationId":12,"accountId":13,"repositoryId":17},
        "repository":"example/widgets","action":"push","number":null,
        "base":"1".repeat(40),"red":"2".repeat(40),"head":"3".repeat(40),
        "submission":single_submission(&assignment)
    }))
}

async fn observe(
    case: &SupportAutomation,
    request: &Value,
    verify: impl AsyncFnOnce(&GithubTarget) -> Result<(), ()>,
) -> bool {
    let Ok(input) = serde_json::from_value::<Proposal>(request.clone()) else {
        return false;
    };
    check(&case.pool, &input, verify).await
}

async fn never(_: &GithubTarget) -> Result<(), ()> {
    panic!("provider called for ineligible proposal")
}

async fn verified(target: &GithubTarget) -> Result<(), ()> {
    assert_eq!(target.repository_id, 17);
    Ok(())
}

#[tokio::test]
async fn completed_proposal_requires_consent_before_the_original_event() -> anyhow::Result<()> {
    with_fixture("proposal-no-backfill", async |case| {
        let mut request = completed(case, false).await?;
        case.set_status("paused").await?;
        assert!(!observe(case, &request, never).await);
        let id = serde_json::from_value(request["connectionId"].clone())?;
        request["permissionId"] = json!(grant(case, id).await?);
        assert!(!observe(case, &request, never).await);
        Ok(())
    })
    .await
}

#[tokio::test]
async fn completed_proposal_rechecks_the_exact_paused_case_and_target() -> anyhow::Result<()> {
    with_fixture("proposal-authorization", async |case| {
        let request = completed(case, true).await?;
        assert!(!observe(case, &request, never).await);
        case.set_status("paused").await?;
        assert!(!observe(case, &request, async |_| Err(())).await);
        for action in ["push", "draft", "label", "ready", "arm"] {
            let mut item = request.clone();
            item["action"] = json!(action);
            let creates = matches!(action, "push" | "draft");
            if !creates {
                item["number"] = json!(7);
            }
            for _ in 0..2 {
                assert!(observe(case, &item, verified).await, "{action}");
            }
            item["number"] = if creates { json!(7) } else { Value::Null };
            assert!(!observe(case, &item, never).await);
        }
        for (field, value) in [
            ("permissionId", json!(Uuid::new_v4())),
            ("connectionId", json!(Uuid::new_v4())),
            ("repository", json!("example/other")),
            ("action", json!("merge")),
            ("number", json!(0)),
            ("base", request["head"].clone()),
            ("red", json!("a".repeat(39))),
            ("head", json!("0".repeat(40))),
            ("admin", json!(true)),
        ] {
            let mut bad = request.clone();
            bad[field] = value;
            assert!(!observe(case, &bad, never).await, "{field}");
        }
        for key in ["appId", "installationId", "accountId", "repositoryId"] {
            let mut bad = request.clone();
            bad["github"][key] = json!(18);
            assert!(!observe(case, &bad, never).await, "{key}");
        }
        let mut bad = request.clone();
        bad["submission"]["savedRevision"] = json!("f".repeat(40));
        assert!(!observe(case, &bad, never).await);
        let id: Uuid = serde_json::from_value(request["permissionId"].clone())?;
        let mut client = case.pool.get().await?;
        let tx = client.transaction().await?;
        tx.execute(
            "update automation_proposal_permissions set revoked_at=now() where id=$1",
            &[&id],
        )
        .await?;
        assert!(!observe(case, &request, never).await);
        tx.rollback().await?;
        assert!(observe(case, &request, verified).await);
        let withdraw = async |_: &GithubTarget| {
            sql(
                &case.pool,
                "update automation_proposal_permissions set revoked_at=now() where id=$1",
                &[&id],
            )
            .await
            .unwrap();
            Ok(())
        };
        assert!(!observe(case, &request, withdraw).await);
        assert!(!observe(case, &request, never).await);
        assert_eq!(case.jobs().await?, 1);
        Ok(())
    })
    .await
}

#[tokio::test]
async fn completed_proposal_stops_on_a_reply_or_revoked_installation_binding() -> anyhow::Result<()>
{
    for reply in [false, true] {
        with_fixture("proposal-recheck", async |case| {
            let request = completed(case, true).await?;
            case.set_status("paused").await?;
            let (statement, id) = if reply {
                (
                    "update bug_reports set customer_last_message_at=clock_timestamp() where id=$1",
                    &request["submission"]["reportId"],
                )
            } else {
                (
                    "update automation_connections set revoked_at=clock_timestamp() where id=$1",
                    &request["connectionId"],
                )
            };
            let id: Uuid = serde_json::from_value(id.clone())?;
            let change = async |_: &GithubTarget| {
                sql(&case.pool, statement, &[&id]).await.unwrap();
                Ok(())
            };
            assert!(!observe(case, &request, change).await);
            assert!(!observe(case, &request, never).await);
            Ok(())
        })
        .await?;
    }
    Ok(())
}

#[tokio::test]
async fn completed_proposal_never_cancels_provider_cleanup_to_meet_the_deadline(
) -> anyhow::Result<()> {
    with_fixture("proposal-cleanup", async |case| {
        let request = completed(case, true).await?;
        case.set_status("paused").await?;
        let mut cleaned = false;
        let current = observe(case, &request, async |_: &GithubTarget| {
            tokio::time::pause();
            tokio::time::sleep(std::time::Duration::from_secs(31)).await;
            cleaned = true;
            Ok(())
        })
        .await;
        tokio::time::resume();
        assert!(!current);
        assert!(cleaned);
        Ok(())
    })
    .await
}
