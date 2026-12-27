use super::*;

#[tokio::test]
async fn home_is_one_private_root_per_user_and_never_grants_access() -> anyhow::Result<()> {
    let f = Fixture::new().await?;
    let token = &f.tokens[0];
    let input = json!({"userId":f.users[0],"projectId":f.project});
    let get = |token| f.request(token, "GET", "/me/home", Value::Null);
    let open = |token, body| f.request(token, "POST", "/me/home", body);
    assert_eq!(get(token).await?, (StatusCode::OK, json!({"home":null})));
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
    assert_eq!(get(&f.tokens[1]).await?.1, json!({"home":null}));
    let id = Uuid::parse_str(home["conversationId"].as_str().context("Home chat")?)?;
    let db = f.state.pool.get().await?;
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
    assert_eq!(get(token).await?.1, json!({"home":null}));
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
    assert_eq!(get(token).await?.1, json!({"home":null}));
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
