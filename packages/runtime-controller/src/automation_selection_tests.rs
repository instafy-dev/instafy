use super::*;

#[tokio::test]
async fn local_engine_checks_cannot_opt_in_but_can_revoke_automatic_pausing() -> anyhow::Result<()>
{
    let f = Fixture::new().await?;
    let db = f.state.pool.get().await?;
    let agent = Uuid::new_v4();
    db.execute(
        "insert into user_agents(id,user_id,handle,avatar_seed) values($1,$2,'scout','seed')",
        &[&agent, &f.user],
    )
    .await?;
    let path = format!("/projects/{}/automations", f.project);
    let body = json!({"name":"Check","promptText":"Report once confirmed.","scheduleKind":"hourly",
        "silentWhenNothingToReport":true,"stopWhenResolved":true,
        "metadata":{"agentSelection":{"active":["scout"]}}});
    let (status, saved) = f.request(&f.token, "POST", &path, body.clone()).await?;
    assert_eq!(status, StatusCode::OK, "{saved}");
    let edit = format!("/automations/{}", saved["id"].as_str().unwrap());
    db.execute(
        "update user_agents set provider=$2, credential_id=null where id=$1",
        &[&agent, &crate::claude_code_lane::PROVIDER],
    )
    .await?;
    assert_eq!(
        f.request(&f.token, "POST", &path, body).await?.0,
        StatusCode::BAD_REQUEST
    );
    let id = Uuid::parse_str(saved["id"].as_str().unwrap())?;
    execute_automation_once(&f.state, &f.record(id).await?, Launch::Scheduled).await?;
    assert_eq!(
        f.record(id).await?.last_error.as_deref(),
        Some(selection::UNSUPPORTED_RESOLUTION)
    );
    for (change, expected) in [
        (json!({"status":"paused"}), StatusCode::OK),
        (json!({"status":"active"}), StatusCode::BAD_REQUEST),
        (
            json!({"stopWhenResolved":false,"status":"active"}),
            StatusCode::OK,
        ),
        (json!({"stopWhenResolved":true}), StatusCode::BAD_REQUEST),
    ] {
        let (code, result) = f.request(&f.token, "PATCH", &edit, change).await?;
        assert_eq!(code, expected, "{result}");
    }
    drop(db);
    f.cleanup().await
}

#[tokio::test]
async fn selected_agent_is_the_owners_profile_even_when_a_handle_is_reused() -> anyhow::Result<()> {
    let f = Fixture::new().await?;
    let other = Uuid::new_v4();
    ensure_test_user(&f.state.pool, &other).await?;
    let db = f.state.pool.get().await?;
    let insert =
        "insert into user_agents(id,user_id,handle,avatar_seed) values($1,$2,'scout','seed')";
    let foreign = Uuid::new_v4();
    db.execute(insert, &[&foreign, &other]).await?;
    let path = format!("/projects/{}/automations", f.project);
    let schedule = |handle: &str| {
        json!({
            "name":"Handoffs", "promptText":"Report changes", "scheduleKind":"hourly",
            "intervalHours":24, "status":"paused", "metadata":{
                "agentSelection":{"active":[handle]}, (selection::PIN):foreign
            }
        })
    };
    for handle in ["@Scout", "not a handle"] {
        let (status, _) = f.request(&f.token, "POST", &path, schedule(handle)).await?;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }

    let original = Uuid::new_v4();
    db.execute(insert, &[&original, &f.user]).await?;
    let (status, saved) = f
        .request(&f.token, "POST", &path, schedule("@Scout"))
        .await?;
    assert_eq!(status, StatusCode::OK, "{saved}");
    assert!(saved["metadata"].get(selection::PIN).is_none());
    let id = Uuid::parse_str(saved["id"].as_str().unwrap())?;
    let record = f.record(id).await?;
    assert_eq!(selection::pinned_agent(&record.metadata), Some(original));
    api(authorize_automation_execution(&f.state, &record).await)?;

    db.execute(
        "update user_agents set handle='former' where id=$1",
        &[&original],
    )
    .await?;
    assert!(authorize_automation_execution(&f.state, &record)
        .await
        .is_err());
    db.execute(
        "update user_agents set deleted_at=now() where id=$1",
        &[&original],
    )
    .await?;
    db.execute(insert, &[&Uuid::new_v4(), &f.user]).await?;
    assert!(authorize_automation_execution(&f.state, &record)
        .await
        .is_err());
    let edit = format!("/automations/{id}");
    let (status, _) = f
        .request(
            &f.token,
            "PATCH",
            &edit,
            json!({"metadata":saved["metadata"]}),
        )
        .await?;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        selection::pinned_agent(&f.record(id).await?.metadata),
        Some(original)
    );
    let (status, _) = f
        .request(
            &f.token,
            "PATCH",
            &edit,
            json!({"metadata":{"agentSelection":{"active":["octo"]}}}),
        )
        .await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(selection::pinned_agent(&f.record(id).await?.metadata), None);
    db.execute("delete from auth.users where id=$1", &[&other])
        .await?;
    drop(db);
    f.cleanup().await
}

#[tokio::test]
async fn private_checks_default_to_the_agent_that_accepted_the_request() -> anyhow::Result<()> {
    let f = Fixture::new().await?;
    let (job, token) = f.job().await?;
    let agent = Uuid::new_v4();
    let db = f.state.pool.get().await?;
    db.execute(
        "insert into user_agents(id,user_id,handle,avatar_seed) values($1,$2,'scout','seed')",
        &[&agent, &f.user],
    )
    .await?;
    let metadata = json!({"_controllerGoal":{"userTurn":true,"ownerUserId":f.user},
        "agent":{"id":agent, "handle":"scout"}});
    db.execute(
        "update agent_jobs set payload=jsonb_set(payload,'{metadata}',$2) where id=$1",
        &[&job, &PgJson(metadata)],
    )
    .await?;
    let list = format!("/projects/{}/automations", f.project);
    let mut body = json!({"name":"Watch", "promptText":"Report changes", "scheduleKind":"hourly",
        "silentWhenNothingToReport":true, "stopWhenResolved":true});
    for finite in [true, false] {
        body["stopWhenResolved"] = json!(finite);
        let (status, result) = f.request(&token, "POST", &list, body.clone()).await?;
        assert_eq!(status, StatusCode::OK, "{result}");
        assert_eq!(
            result["metadata"]["agentSelection"]["active"],
            json!(["scout"])
        );
        let id = Uuid::parse_str(result["id"].as_str().unwrap())?;
        assert_eq!(
            selection::pinned_agent(&f.record(id).await?.metadata),
            Some(agent)
        );
    }
    db.execute(
        "update user_agents set handle='former' where id=$1",
        &[&agent],
    )
    .await?;
    db.execute(
        "insert into user_agents(id,user_id,handle,avatar_seed) values($1,$2,'scout','seed')",
        &[&Uuid::new_v4(), &f.user],
    )
    .await?;
    assert_eq!(
        f.request(&token, "POST", &list, body.clone()).await?.0,
        StatusCode::BAD_REQUEST
    );
    body["metadata"] = json!({"agentSelection":{"active":["octo"]}});
    let (status, explicit) = f.request(&token, "POST", &list, body).await?;
    assert_eq!(status, StatusCode::OK, "{explicit}");
    assert_eq!(
        explicit["metadata"]["agentSelection"]["active"],
        json!(["octo"])
    );
    drop(db);
    f.cleanup().await
}
