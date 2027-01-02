use super::*;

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
