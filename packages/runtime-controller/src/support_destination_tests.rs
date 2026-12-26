use super::*;
use crate::automations::assignment::destination::{check, Destination};
use sha2::{Digest, Sha256};

async fn inspect(case: &SupportAutomation, request: &Value) -> anyhow::Result<bool> {
    let expected: Destination = serde_json::from_value(request.clone())?;
    Ok(check(&case.pool, &expected).await)
}

// The real owner can consent before a submission. No provider or live credentials.
async fn setup(case: &SupportAutomation) -> anyhow::Result<(Uuid, Value)> {
    case.set_status("paused").await?;
    sql(
        &case.pool,
        "update support_automation_routes set enabled=false where id=$1",
        &[&case.route_id],
    )
    .await?;
    case.set_all_sources(true).await?;
    sql(
        &case.pool,
        "update automations set schedule_kind='once', interval_hours=null,
        run_at=now()+interval '1 day' where id=$1",
        &[&case.automation_id],
    )
    .await?;
    let credential = case.pin_for_shared_steps().await?;
    let expected = json!({
        "ownerId":case.owner_id, "projectId":case.project_id, "conversationId":case.conversation_id,
        "automationId":case.automation_id, "reporterId":case.reporter_id, "credentialId":credential,
        "oneSubmissionSha256":hex::encode(Sha256::digest(SHARED_STEPS.as_bytes())),
        "promptSha256":hex::encode(Sha256::digest(b"Check for a new support event.")),
        "route":{"disabled":case.route_id}
    });
    assert!(!inspect(case, &expected).await?, "shared project");
    isolate_destination(case).await?;
    assert!(inspect(case, &expected).await?);
    Ok((credential, expected))
}

#[tokio::test]
async fn paused_destination_matches_only_its_original_subscription_and_route() -> anyhow::Result<()>
{
    with_fixture("support-preflight", async |case| {
        let (credential, expected) = setup(case).await?;
        for (field, value) in [
            ("ownerId", json!(case.reporter_id)),
            ("reporterId", json!(Uuid::new_v4())),
            ("projectId", json!(Uuid::new_v4())),
            ("automationId", json!(Uuid::new_v4())),
            ("conversationId", json!(Uuid::new_v4())),
            ("credentialId", json!(Uuid::new_v4())),
            ("oneSubmissionSha256", json!("a".repeat(64))),
            ("promptSha256", json!("b".repeat(64))),
            ("route", json!({"enabled":case.route_id})),
            ("route", json!({"disabled":Uuid::new_v4()})),
            ("route", json!("unbound")),
        ] {
            let mut other = expected.clone();
            other[field] = value;
            assert!(!inspect(case, &other).await?, "accepted changed {field}");
        }
        let mut unknown = expected.clone();
        unknown["url"] = json!("https://example.invalid");
        assert!(serde_json::from_value::<Destination>(unknown).is_err());
        case.set_all_sources(false).await?;
        assert!(!inspect(case, &expected).await?);
        case.set_all_sources(true).await?;
        sql(
            &case.pool,
            "update user_credentials set limit_resets_at=now()+interval '5 minutes' where id=$1",
            &[&credential],
        )
        .await?;
        assert!(!inspect(case, &expected).await?);
        sql(
            &case.pool,
            "update user_credentials set limit_resets_at=null where id=$1",
            &[&credential],
        )
        .await?;
        assert!(inspect(case, &expected).await?);
        sql(
            &case.pool,
            "delete from support_automation_routes where id=$1",
            &[&case.route_id],
        )
        .await?;
        let mut unbound = expected.clone();
        unbound["route"] = json!("unbound");
        assert!(!inspect(case, &unbound).await?, "old policy still present");
        sql(
            &case.pool,
            "update automations set metadata=metadata-'supportSubscription' where id=$1",
            &[&case.automation_id],
        )
        .await?;
        assert!(inspect(case, &unbound).await?);
        assert!(!inspect(case, &expected).await?);
        sql(
            &case.pool,
            "update user_credentials set revoked_at=now() where id=$1",
            &[&credential],
        )
        .await?;
        assert!(!inspect(case, &unbound).await?);
        assert_eq!(case.jobs().await?, 0);
        Ok(())
    })
    .await
}

#[tokio::test]
async fn paused_destination_hands_one_submission_to_a_connected_worker() -> anyhow::Result<()> {
    with_fixture("support-connected", async |case| {
        let (credential, mut expected) = setup(case).await?;
        let connection = accept_test_metadata_offer(case, case.automation_id, 17).await?;
        let path = format!(
            "/automations/{}/connections/{connection}/proposal-permission",
            case.automation_id
        );
        let grant = automation_json_request(
            &case.app,
            "POST",
            &path,
            &case.owner_token,
            json!({"action":"github.pull_request.propose"}),
        )
        .await?;
        assert_eq!(grant.0, StatusCode::OK);
        // Unrelated reporter history cannot start work or block this preflight.
        let prior = case.report().await?;
        case.elapse_report_cooldown(prior).await?;
        assert!(inspect(case, &expected).await?);
        sql(
            &case.pool,
            "update support_automation_routes set enabled=true where id=$1",
            &[&case.route_id],
        )
        .await?;
        assert!(!inspect(case, &expected).await?);
        expected["route"] = json!({"enabled":case.route_id});
        assert!(inspect(case, &expected).await?);
        let report = case.report_with_shared_steps().await?;
        case.tick().await?;
        assert_eq!(case.jobs().await?, 0);
        assert!(
            !inspect(case, &expected).await?,
            "never submit a second time"
        );
        case.set_status("active").await?;
        let input = finish_enrolled_report(case, credential, report).await?;
        assert_eq!(case.jobs().await?, 1);
        let selection = serde_json::from_value(single_submission(&input))?;
        assert!(pause_single_submission(&case.pool, &selection).await);
        assert!(!inspect(case, &expected).await?);
        assert_eq!(
            automation_json_request(&case.app, "GET", &path, &case.owner_token, Value::Null)
                .await?,
            grant
        );
        Ok(())
    })
    .await
}
