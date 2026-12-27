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
        let receipt = case.shared_steps_receipt().await?;
        let report: Uuid = serde_json::from_value(receipt["id"].clone())?;
        case.tick().await?;
        assert_eq!(case.jobs().await?, 0);
        assert!(
            !inspect(case, &expected).await?,
            "never submit a second time"
        );
        expected["route"] = json!({"waiting":{
            "routeId":case.route_id, "reportId":report, "createdAt":receipt["createdAt"]
        }});
        assert!(inspect(case, &expected).await?);
        for (field, value) in [
            ("routeId", json!(Uuid::new_v4())),
            ("reportId", json!(prior)),
            ("createdAt", json!("2026-01-01T00:00:00Z")),
            ("createdAt", json!("2026-01-01T00:00:00.0000001Z")),
        ] {
            let mut other = expected.clone();
            other["route"]["waiting"][field] = value;
            assert!(!inspect(case, &other).await?);
        }
        let mut wrong_steps = expected.clone();
        wrong_steps["oneSubmissionSha256"] = json!("d".repeat(64));
        assert!(!inspect(case, &wrong_steps).await?);
        case.set_status("active").await?;
        assert!(!inspect(case, &expected).await?);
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

#[tokio::test]
async fn ambiguous_single_submission_never_selects_another_matching_report() -> anyhow::Result<()> {
    with_fixture("support-ambiguous", async |case| {
        let (_, mut expected) = setup(case).await?;
        sql(
            &case.pool,
            "update support_automation_routes set enabled=true where id=$1",
            &[&case.route_id],
        )
        .await?;
        let original = case.report_with_shared_steps().await?;
        case.elapse_report_cooldown(original).await?;
        let later = case.shared_steps_receipt().await?;
        case.set_status("active").await?;
        case.tick().await?;
        assert_eq!(
            case.jobs().await?,
            0,
            "the scheduler must not choose between matching submissions"
        );
        case.set_status("paused").await?;
        expected["route"] = json!({"waiting":{"routeId":case.route_id,
            "reportId":later["id"], "createdAt":later["createdAt"]}});
        assert!(!inspect(case, &expected).await?);
        assert_eq!(case.follow_up(original, Uuid::new_v4()).await?.0, StatusCode::CREATED);
        let superseded: bool = sql_one(
            &case.pool, "select superseded from support_automation_events where report_id=$1 and kind='submitted'",
            &[&original],
        ).await?;
        assert!(superseded);
        case.set_status("active").await?;
        case.tick().await?;
        assert_eq!(
            case.jobs().await?,
            0,
            "superseding the first event cannot transfer approval"
        );
        Ok(())
    })
    .await
}

#[tokio::test]
async fn later_route_activity_blocks_publication_without_authorizing_another_job(
) -> anyhow::Result<()> {
    with_fixture("support-late-activity", async |case| {
        let input = finish_support_assignment(case, false).await?;
        assert!(assignment_current(case, &input).await?);
        // Keep the original creation and claim timestamps intact.
        sql(&case.pool, "with other as (
            insert into bug_reports(id,user_id,message,customer_last_message_at,status)
            values ($1,$2,'another submission',statement_timestamp(),'open') returning id,customer_last_message_at
        ), event as (
            insert into support_automation_events(route_id,report_id,source_id,kind,activity_at)
            select $3,id,id,'submitted',customer_last_message_at from other returning id
        )
        insert into support_automation_reproductions(submission_id,steps) select id,$4 from event",
        &[&Uuid::new_v4(),&case.reporter_id,&case.route_id,&SHARED_STEPS]).await?;
        assert!(!assignment_current(case, &input).await?);
        case.tick().await?;
        assert_eq!(case.jobs().await?, 1);
        Ok(())
    }).await
}

async fn connected(
    case: &SupportAutomation,
    packet: &Value,
    verify: impl AsyncFnOnce(&crate::automation_github::GithubTarget) -> Result<(), ()>,
) -> bool {
    let Ok(input) = serde_json::from_value(packet.clone()) else {
        return false;
    };
    crate::automations::assignment::destination::check_connection(&case.pool, &input, verify).await
}

#[tokio::test]
async fn paused_connection_requires_live_metadata_and_the_original_grant() -> anyhow::Result<()> {
    use crate::automation_github::GithubTarget;
    async fn never(_: &GithubTarget) -> Result<(), ()> {
        panic!("called provider with stale consent or destination")
    }
    async fn verified(target: &GithubTarget) -> Result<(), ()> {
        assert_eq!(target.repository_id, 17);
        Ok(())
    }
    with_fixture("support-live", async |case| {
        let (_, expected) = setup(case).await?;
        let connection = accept_test_metadata_offer(case, case.automation_id, 17).await?;
        let permission = super::proposal::grant(case, connection).await?;
        let mut packet = json!({
            "destination":expected, "connectionId":connection, "permissionId":permission,
            "github":{"organization":"example","repository":"widgets","appId":11,
                      "installationId":12,"accountId":13,"repositoryId":17}
        });
        for (field, value) in [
            ("/github/installationId", json!(31)),
            ("/github/repositoryId", json!(27)),
            ("/github/organization", json!("../")),
            ("/connectionId", json!(Uuid::new_v4())),
            ("/permissionId", json!(Uuid::new_v4())),
            ("/destination/credentialId", json!(Uuid::new_v4())),
            ("/destination/route", json!("unbound")),
        ] {
            let mut other = packet.clone();
            *other.pointer_mut(field).unwrap() = value;
            assert!(!connected(case, &other, never).await, "{field}");
        }
        let mut extra = packet.clone();
        extra["token"] = json!("unexpected");
        assert!(!connected(case, &extra, never).await);
        assert!(connected(case, &packet, verified).await);
        assert!(inspect(case, &expected).await?);
        assert!(!connected(case, &packet, async |_| Err(())).await);

        sql(
            &case.pool,
            "update support_automation_routes set enabled=true where id=$1",
            &[&case.route_id],
        )
        .await?;
        assert!(!connected(case, &packet, never).await);
        packet["destination"]["route"] = json!({"enabled":case.route_id});
        assert!(connected(case, &packet, verified).await);
        let receipt = case.shared_steps_receipt().await?;
        assert!(!connected(case, &packet, never).await);
        packet["destination"]["route"] = json!({"waiting":{
            "routeId":case.route_id, "reportId":receipt["id"], "createdAt":receipt["createdAt"]
        }});
        assert!(connected(case, &packet, verified).await);
        // Revocation must be able to commit during the provider request.
        let withdraw = async |_: &GithubTarget| {
            sql(
                &case.pool,
                "update automation_proposal_permissions set revoked_at=now() where id=$1",
                &[&permission],
            )
            .await
            .unwrap();
            Ok(())
        };
        assert!(!connected(case, &packet, withdraw).await);
        assert!(!connected(case, &packet, never).await);
        sql(
            &case.pool,
            "update automation_connections set revoked_at=now() where id=$1",
            &[&connection],
        )
        .await?;
        let replacement = accept_test_metadata_offer(case, case.automation_id, 17).await?;
        let later = super::proposal::grant(case, replacement).await?;
        packet["connectionId"] = json!(replacement);
        packet["permissionId"] = json!(later);
        assert!(
            !connected(case, &packet, never).await,
            "grant after submission"
        );
        assert_eq!(case.jobs().await?, 0);
        Ok(())
    })
    .await
}
