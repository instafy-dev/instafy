use super::*;

#[tokio::test]
async fn home_is_one_private_root_per_user_and_never_grants_access() -> anyhow::Result<()> {
    let f = Fixture::new().await?;
    let token = &f.tokens[0];
    let input = json!({"userId":f.users[0],"projectId":f.project});
    let get = |token| f.request(token, "GET", "/me/home", Value::Null);
    let open = |token, body| f.request(token, "POST", "/me/home", body);
    assert_eq!(
        get(token).await?,
        (StatusCode::OK, json!({"home":null, "personalSpace":true}))
    );
    for (actor, body) in [
        (1, input.clone()),
        (1, json!({"userId":f.users[1],"projectId":f.project})),
        (0, json!({"userId":f.users[0],"projectId":f.other_project})),
    ] {
        assert_eq!(open(&f.tokens[actor], body).await?.0, StatusCode::FORBIDDEN);
    }
    let (a, b) = tokio::join!(open(token, input.clone()), open(token, input.clone()));
    let (status, home) = a?;
    assert_eq!(status, StatusCode::OK, "{home}");
    assert_eq!(b?, (status, home.clone()));
    assert_eq!(home["userId"], json!(f.users[0]));
    assert_eq!(home["projectId"], json!(f.project));
    assert_eq!(get(token).await?.1["home"], home);
    assert_eq!(
        get(&f.tokens[1]).await?.1,
        json!({"home":null, "personalSpace":true})
    );
    let id = Uuid::parse_str(home["conversationId"].as_str().context("Home chat")?)?;
    let db = f.state.pool.get().await?;
    assert_eq!(
        db.query_one(
            "select metadata->>'title' from conversations where id=$1",
            &[&id]
        )
        .await?
        .get::<_, &str>(0),
        "Home"
    );
    let count: i64 = db
        .query_one(
            "select count(*) from conversations where project_id=$1 and created_by=$2
         and visibility='private' and root_conversation_id=id and parent_conversation_id is null",
            &[&f.project, &f.users[0]],
        )
        .await?
        .get(0);
    assert_eq!(count, 1);
    let (job, job_id) = f
        .job(
            id,
            vec![
                "prompt.execute".into(),
                "job.token.workspace-separated".into(),
            ],
        )
        .await?;
    db.execute(
        "update agent_jobs set payload=payload || $2 where id=$1",
        &[
            &job_id,
            &PgJson(
                json!({"metadata":{"_controllerGoal":{"userTurn":true,"ownerUserId":f.users[0]}}}),
            ),
        ],
    )
    .await?;
    assert!(!get(&job).await?.0.is_success());
    assert!(!open(&job, input.clone()).await?.0.is_success());
    let path = format!("/projects/{}/connections/briefing", f.project);
    assert_eq!(
        f.request(&job, "GET", &path, Value::Null).await?,
        (StatusCode::OK, json!({"spaces":[]}))
    );
    db.execute(
        "update projects set owner_user_id=$2 where id=$1",
        &[&f.other_project, &f.users[0]],
    )
    .await?;
    assert_eq!(
        open(
            token,
            json!({"userId":f.users[0],"projectId":f.other_project})
        )
        .await?
        .0,
        StatusCode::CONFLICT
    );
    let connections = format!("/projects/{}/connections", f.project);
    let (status, grant) = f
        .request(
            token,
            "POST",
            &connections,
            json!({"targetProjectId":f.other_project}),
        )
        .await?;
    assert!(status.is_success(), "{grant}");
    let (status, briefing) = f.request(&job, "GET", &path, Value::Null).await?;
    assert_eq!(status, StatusCode::OK, "{briefing}");
    assert_eq!(
        briefing["spaces"][0]["chats"][0]["conversationId"],
        json!(f.other)
    );
    // A changed audience must not inherit the owner's briefing rights.
    db.execute("insert into conversation_participants(conversation_id,user_id,role,added_by) values($1,$2,'member',$3)", &[&id,&f.users[1],&f.users[0]]).await?;
    assert_eq!(
        get(token).await?.1,
        json!({"home":null, "personalSpace":true})
    );
    assert_eq!(
        f.request(&job, "GET", &path, Value::Null).await?.0,
        StatusCode::FORBIDDEN
    );
    let (status, replacement) = open(token, input.clone()).await?;
    assert_eq!(status, StatusCode::OK);
    assert_ne!(replacement["conversationId"], home["conversationId"]);
    let next = Uuid::parse_str(
        replacement["conversationId"]
            .as_str()
            .context("replacement")?,
    )?;
    let key = format!("instafy_conversation_lifecycle_v1_{}", f.users[0]);
    db.execute("update conversations set metadata=metadata || jsonb_build_object($2::text,'deleted') where id=$1", &[&next,&key]).await?;
    assert_eq!(
        get(token).await?.1,
        json!({"home":null, "personalSpace":true})
    );
    let (status, fresh) = open(token, input).await?;
    assert_eq!(status, StatusCode::OK);
    assert_ne!(fresh["conversationId"], replacement["conversationId"]);
    assert_eq!(
        db.query_one(
            "select metadata ->> $2::text from conversations where id=$1",
            &[&next, &key]
        )
        .await?
        .get::<_, String>(0),
        "deleted"
    );
    drop(db);
    f.cleanup().await
}

async fn open_personal(f: &Fixture, idx: usize) -> anyhow::Result<Value> {
    let (status, home) = f
        .request(
            &f.tokens[idx],
            "POST",
            "/me/home",
            json!({"userId":f.users[idx]}),
        )
        .await?;
    assert_eq!(status, StatusCode::OK, "{home}");
    assert_eq!(home["isPersonalHome"], true);
    assert_eq!(home["userId"], json!(f.users[idx]));
    Ok(home)
}

async fn cleanup_personal(f: Fixture) -> anyhow::Result<()> {
    f.state.pool.get().await?.execute(
        "delete from organizations where id in (select org_id from home_spaces where user_id=any($1))",
        &[&f.users.to_vec()],
    ).await?;
    f.cleanup().await
}

#[tokio::test]
async fn personal_home_is_private_and_idempotent_across_tabs() -> anyhow::Result<()> {
    let mut f = Fixture::new().await?;
    f.app = f.app.merge(
        crate::projects::router()
            .merge(crate::activity::router())
            .merge(crate::conversations::router())
            .with_state(f.state.clone()),
    );
    crate::tests::assert_controller_only(&f.state.pool, &["home_spaces", "home_chats"]).await?;
    let token = &f.tokens[0];
    let actor = &f.tokens[1];
    let get = |token, path| f.request(token, "GET", path, Value::Null);
    assert_eq!(
        get(token, "/me/home").await?.1,
        json!({"personalSpace":true,"home":null})
    );
    let db = f.state.pool.get().await?;
    let count = || async {
        db.query_one(
            "select count(*) from home_spaces where user_id=any($1)",
            &[&f.users.to_vec()],
        )
        .await
        .map(|row| row.get::<_, i64>(0))
    };
    assert_eq!(
        f.request(actor, "POST", "/me/home", json!({"userId":f.users[0]}))
            .await?
            .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(count().await?, 0);
    // A space or team called Home is never a selector.
    db.execute("update projects set name='Home' where id=$1", &[&f.project])
        .await?;
    let (first, other_tab, other_user) = tokio::join!(
        open_personal(&f, 0),
        open_personal(&f, 0),
        open_personal(&f, 1)
    );
    let home = first?;
    assert_eq!(other_tab?, home);
    assert_ne!(other_user?["projectId"], home["projectId"]);
    assert_eq!(count().await?, 2);
    assert_eq!(get(token, "/me/home").await?.1["home"], home);
    let id: Uuid = serde_json::from_value(home["projectId"].clone())?;
    assert_ne!(id, f.project);
    let path = format!("/projects/{id}");
    let (status, summary) = f.request(token, "GET", &path, Value::Null).await?;
    assert_eq!(status, StatusCode::OK, "{summary}");
    assert_eq!(summary["isPersonalHome"], true);
    assert_eq!(summary["ownerUserId"], json!(f.users[0]));
    assert_eq!(summary["projectType"], "customer");
    assert_eq!(summary["canShare"], false);
    assert_eq!(summary["canWrite"], true);
    let org: Uuid = serde_json::from_value(summary["orgId"].clone())?;
    assert_eq!(get(token, "/orgs").await?.1["orgs"], json!([]));
    let inbox = get(token, "/me/activity").await?;
    assert_eq!(inbox.0, StatusCode::OK, "{}", inbox.1);
    let list = get(token, "/projects").await?.1;
    let projects = list["projects"].as_array().context("project list")?;
    assert_eq!(
        projects
            .iter()
            .filter(|p| p["isPersonalHome"] == true)
            .count(),
        1
    );
    assert!(projects
        .iter()
        .any(|p| p["projectId"] == json!(id) && p["isPersonalHome"] == true));
    let recents = get(token, "/me/recent-chats").await?.1;
    assert!(recents["items"]
        .as_array()
        .context("recents")?
        .iter()
        .any(|c| c["conversationId"] == home["conversationId"]
            && c["title"] == "General"
            && c["projectName"] == "Home"
            && c["isPersonalHome"] == true
            && c["orgId"].is_null()));
    let chat: Uuid = serde_json::from_value(home["conversationId"].clone())?;
    let (status, renamed) = f
        .request(
            token,
            "PATCH",
            &format!("/conversations/{chat}"),
            json!({"metadata":{"title":"Daily plans"}}),
        )
        .await?;
    assert_eq!(status, StatusCode::OK, "{renamed}");
    assert_eq!(open_personal(&f, 0).await?, home);
    let recents = get(token, "/me/recent-chats").await?.1;
    assert!(recents["items"]
        .as_array()
        .context("recents")?
        .iter()
        .any(|c| c["conversationId"] == home["conversationId"] && c["title"] == "Daily plans"));
    assert!(!get(actor, "/projects").await?.1["projects"]
        .as_array()
        .context("member list")?
        .iter()
        .any(|p| p["projectId"] == json!(id)));
    assert_eq!(
        f.request(actor, "GET", &path, Value::Null).await?.0,
        StatusCode::FORBIDDEN
    );
    let (_, denied) = f
        .request(
            actor,
            "POST",
            &format!("/orgs/{org}/members"),
            json!({"userId":f.users[1],"role":"builder"}),
        )
        .await?;
    assert_eq!(
        denied["message"],
        "You do not have access to this organization"
    );
    for (endpoint, body) in [
        ("members", json!({"userId":f.users[1],"role":"builder"})),
        ("invite-links", json!({"projectId":id})),
        ("invite-links", json!({})),
        ("projects", json!({"projectName":"Unrelated"})),
    ] {
        let (status, body) = f
            .request(token, "POST", &format!("/orgs/{org}/{endpoint}"), body)
            .await?;
        assert_eq!(status, StatusCode::FORBIDDEN, "{endpoint}: {body}");
    }
    for (table, key, value) in [
        ("org_memberships", "org_id", org),
        ("project_memberships", "project_id", id),
    ] {
        let sql = format!("insert into {table}({key}, user_id, role) values ($1,$2,'builder')");
        let err = db.execute(&sql, &[&value, &f.users[1]]).await.unwrap_err();
        assert_eq!(
            err.code(),
            Some(&tokio_postgres::error::SqlState::INSUFFICIENT_PRIVILEGE)
        );
    }
    let key = format!("instafy_conversation_lifecycle_v1_{}", f.users[0]);
    db.execute("update conversations set metadata=metadata || jsonb_build_object($2::text,'archived') where id=$1", &[&chat,&key]).await?;
    assert!(get(token, "/me/home").await?.1["home"].is_null());
    // An older tab cannot downgrade a personal Home to a team conversation.
    assert_eq!(
        f.request(
            token,
            "POST",
            "/me/home",
            json!({"userId":f.users[0],"projectId":f.project})
        )
        .await?
        .0,
        StatusCode::CONFLICT
    );
    let replacement = open_personal(&f, 0).await?;
    assert_ne!(replacement["conversationId"], home["conversationId"]);
    assert_eq!(replacement["projectId"], home["projectId"]);
    db.execute("update projects set status='deleted' where id=$1", &[&id])
        .await?;
    let restored = open_personal(&f, 0).await?;
    assert_ne!(restored["projectId"], home["projectId"]);
    let restored_id: Uuid = serde_json::from_value(restored["projectId"].clone())?;
    assert_eq!(
        db.query_one(
            "select org_id from home_spaces where project_id=$1",
            &[&restored_id]
        )
        .await?
        .get::<_, Uuid>(0),
        org
    );
    drop(db);
    cleanup_personal(f).await
}

#[tokio::test]
async fn personal_home_respects_capacity_and_preserves_the_previous_chat() -> anyhow::Result<()> {
    let mut f = Fixture::new().await?;
    let token = &f.tokens[0];
    let user = f.users[0];
    let (_, old) = f
        .request(
            token,
            "POST",
            "/me/home",
            json!({"userId":user, "projectId":f.project}),
        )
        .await?;
    let mut db = f.state.pool.get().await?;
    let tx = db.transaction().await?;
    let crate::projects::OrgUpsertOutcome::Created(org, _) =
        crate::projects::upsert_org(&tx, &format!("team-{user}"), "Existing team", Some(user))
            .await
            .unwrap()
    else {
        anyhow::bail!("Expected a new team");
    };
    tx.commit().await?;
    f.state.config.max_orgs_per_user = 1;
    f.app = crate::home::router().with_state(f.state.clone());
    let (status, error) = f
        .request(token, "POST", "/me/home", json!({"userId":user}))
        .await?;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(error["code"], "organization_limit_reached");
    assert_eq!(
        f.request(token, "GET", "/me/home", Value::Null).await?.1["home"],
        old
    );
    assert!(db
        .query_opt("select 1 from home_spaces where user_id=$1", &[&user])
        .await?
        .is_none());
    db.execute("delete from organizations where id=$1", &[&org])
        .await?;
    let (status, error) = f
        .request(token, "POST", "/me/home", json!({"userId":user}))
        .await?;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(error["code"], "home_last_organization_slot");
    assert_eq!(
        f.request(token, "GET", "/me/home", Value::Null).await?.1["home"],
        old
    );
    let (status, created) = f
        .request(
            token,
            "POST",
            "/me/home",
            json!({"userId":user, "confirmLastSlot":true}),
        )
        .await?;
    assert_eq!(status, StatusCode::OK, "{created}");
    assert_eq!(open_personal(&f, 0).await?, created);
    drop(db);
    cleanup_personal(f).await
}

#[tokio::test]
async fn personal_home_preserves_legacy_data_and_uses_scoped_connections() -> anyhow::Result<()> {
    let f = Fixture::new().await?;
    let token = &f.tokens[0];
    let body = json!({"userId":f.users[0],"projectId":f.project});
    let (_, old) = f.request(token, "POST", "/me/home", body.clone()).await?;
    assert_eq!(old["isPersonalHome"], false);
    let old_chat: Uuid = serde_json::from_value(old["conversationId"].clone())?;
    let db = f.state.pool.get().await?;
    db.execute(
        "update projects set owner_user_id=$2 where id=$1",
        &[&f.other_project, &f.users[0]],
    )
    .await?;
    let old_path = format!("/projects/{}/connections", f.project);
    let (status, grant) = f
        .request(
            token,
            "POST",
            &old_path,
            json!({"targetProjectId":f.other_project,"includeReviews":true}),
        )
        .await?;
    assert!(status.is_success(), "{grant}");
    let home = open_personal(&f, 0).await?;
    let id: Uuid = serde_json::from_value(home["projectId"].clone())?;
    let chat: Uuid = serde_json::from_value(home["conversationId"].clone())?;
    assert_ne!(old_chat, chat);
    assert_eq!(
        db.query_one(
            "select project_id from conversations where id=$1 and visibility='private'",
            &[&old_chat]
        )
        .await?
        .get::<_, Uuid>(0),
        f.project
    );
    assert_eq!(
        f.request(token, "POST", "/me/home", body).await?.0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        f.request(token, "GET", &old_path, Value::Null).await?.1["connections"][0]["id"],
        grant["id"]
    );
    let path = format!("/projects/{id}/connections");
    assert_eq!(
        f.request(token, "GET", &path, Value::Null).await?.1["connections"],
        json!([])
    );
    let (job, job_id) = f
        .job_in(
            id,
            chat,
            vec![
                "prompt.execute".into(),
                "job.token.workspace-separated".into(),
            ],
        )
        .await?;
    db.execute(
        "update agent_jobs set payload=payload || $2 where id=$1",
        &[
            &job_id,
            &PgJson(
                json!({"metadata":{"_controllerGoal":{"userTurn":true,"ownerUserId":f.users[0]}}}),
            ),
        ],
    )
    .await?;
    for target in [f.project, f.other_project] {
        let (status, link) = f
            .request(
                token,
                "POST",
                &path,
                json!({"targetProjectId":target,"includeReviews":false}),
            )
            .await?;
        assert!(status.is_success(), "{link}");
        assert_eq!(link["includeReviews"], false);
    }
    let (status, page) = f
        .request(&job, "GET", &format!("{path}/conversations"), Value::Null)
        .await?;
    assert_eq!(status, StatusCode::OK, "{page}");
    let spaces = page["spaces"].as_array().context("connected spaces")?;
    assert_eq!(spaces.len(), 2);
    for source in [f.public, f.other] {
        assert!(spaces
            .iter()
            .any(|space| space["chats"][0]["conversationId"] == json!(source)));
    }
    assert!(!page.to_string().contains(&old_chat.to_string()));
    assert!(!f
        .request(&job, "POST", "/me/home", json!({"userId":f.users[0]}))
        .await?
        .0
        .is_success());
    drop(db);
    cleanup_personal(f).await
}
