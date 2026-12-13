use super::*;
use crate::tests::{
    build_app_config, build_test_state, ensure_test_user, require_origin_test_pool,
    test_origin_private_key, test_origin_public_key, with_shared_db_fixture, SharedDbFixture,
};

fn claims() -> AccessTokenClaims {
    let origin = Uuid::new_v4();
    serde_json::from_value(json!({
        "aud": origin, "sub": Uuid::new_v4(), "origin_id": origin,
        "project_id": Uuid::new_v4(), "runtime_id": Uuid::new_v4(),
        "scopes": ["fs.write"], "lease_id": Uuid::new_v4(), "jti": Uuid::new_v4(),
        "iat": 0, "exp": 1,
    }))
    .unwrap()
}

fn request(id: Uuid, paths: &[&str]) -> Bytes {
    Bytes::from(
        json!({"chatSaveMessageId":id, "message":"Save from chat", "paths":paths}).to_string(),
    )
}

#[test]
fn only_complete_git_publishes_are_evidence() {
    let report =
        json!({"gitSyncStatus":"published", "baseRev":"a".repeat(40), "rev":"b".repeat(40)});
    assert!(published_range(&report).is_some());
    for (key, value) in [
        ("gitSyncStatus", json!("partial")),
        ("gitSyncStatus", json!("unpublished")),
        ("committed", json!(false)),
        ("conflictedPaths", json!(["a.js"])),
        ("rejectedPaths", json!(["a.js"])),
        ("failure", json!("not saved")),
        ("rev", json!("a".repeat(40))),
        ("rev", json!("not a revision")),
        ("baseRev", Value::Null),
    ] {
        let mut failed = report.clone();
        failed[key] = value;
        assert!(published_range(&failed).is_none());
    }
}

#[test]
fn the_request_cannot_supply_a_revision_or_omit_paths() {
    let mut claims = claims();
    let id = Uuid::new_v4();
    for paths in [&[][..], &["../a"], &["tmp/generated"], &[".git/config"]] {
        assert!(ChatSave::take_request(&claims, &mut request(id, paths)).is_none());
    }
    let mut good = request(id, &["a.js"]);
    assert!(ChatSave::take_request(&claims, &mut good).is_some());
    assert_eq!(
        serde_json::from_slice::<Value>(&good).unwrap(),
        json!({"message":"Save from chat", "paths":["a.js"]})
    );
    for service in [false, true] {
        let forged = json!({"chatSaveRetry":{"version":1,"head":"b".repeat(40)}});
        let clean =
            crate::conversations::sanitize_client_recorded_message_metadata(forged, service);
        assert!(clean.get("chatSaveRetry").is_none());
    }
    claims.run_id = Some(Uuid::new_v4().to_string());
    assert!(ChatSave::take_request(&claims, &mut request(id, &["a.js"])).is_none());
}

#[tokio::test]
async fn recorded_once_on_the_original_persons_turn_only() -> anyhow::Result<()> {
    let label = "chat-save-receipt";
    let pool = require_origin_test_pool(label).await?;
    let claims = claims();
    let project = Uuid::parse_str(&claims.project_id)?;
    let actor = Uuid::parse_str(&claims.sub)?;
    let org = Uuid::new_v4();
    let origin = Uuid::parse_str(&claims.aud)?;
    let grant = Uuid::parse_str(&claims.jti)?;
    let chat = Uuid::new_v4();
    let run = Uuid::new_v4();
    let job = Uuid::new_v4();
    let id = Uuid::new_v4();
    let fixture = SharedDbFixture {
        organizations: vec![org],
        projects: vec![project],
    };
    with_shared_db_fixture(fixture, async move {
        ensure_test_user(&pool, &actor).await?;
        let state = build_test_state(pool.clone(), build_app_config(test_origin_private_key(), test_origin_public_key(), label));
        let db = pool.get().await?;
        db.execute("insert into organizations(id,slug,name) values ($1,$2,'test')", &[&org,&format!("chat-save-{org}")]).await?;
        db.execute("insert into org_memberships(org_id,user_id,role) values ($1,$2,'owner')", &[&org,&actor]).await?;
        db.execute("insert into projects(id, org_id, name, owner_user_id, project_type, status) values ($1,$2,'test',$3,'customer','active')", &[&project,&org,&actor]).await?;
        db.execute("insert into conversations(id,project_id,created_by,visibility) values ($1,$2,$3,'private')", &[&chat,&project,&actor]).await?;
        db.execute("insert into runs(id,project_id,conversation_id,run_type,status) values ($1,$2,$3,'prompt','success')", &[&run,&project,&chat]).await?;
        db.execute("insert into agent_jobs(id,project_id,conversation_id,run_id,payload,status) values ($1,$2,$3,$4,$5,'completed')",
            &[&job,&project,&chat,&run,&Json(json!({"user_id":actor}))]).await?;
        db.execute("insert into workspace_origins(id,project_id,mode,endpoint) values ($1,$2,'desktop','http://localhost')", &[&origin,&project]).await?;
        db.execute("insert into origin_access_grants(jti,project_id,origin_id,user_id,issued_at,expires_at) values ($1,$2,$3,$4,now(),now()+interval '1 minute')",
            &[&grant,&project,&origin,&actor]).await?;
        db.execute("insert into conversation_messages(id,conversation_id,project_id,run_id,role,content,metadata) values ($1,$2,$3,$4,'assistant','Done',$5)",
            &[&id,&chat,&project,&run,&Json(json!({
                "source":"agent", "jobId":job, "leaseMetrics":{"leasedByRuntimeId":claims.runtime_id},
                "artifacts":[
                    {"kind":"apply/files","files":[{"path":"a.js"},{"path":"tmp/local"}]},
                    {"kind":"origin/apply","metadata":{"originId":origin,"gitSyncStatus":"failed"}}
                ]
            }))]).await?;
        drop(db);
        let save = ChatSave::take_request(&claims, &mut request(id,&["a.js"])).unwrap();
        let report = json!({"gitSyncStatus":"published","rev":"b".repeat(40),"baseRev":"a".repeat(40)});
        assert!(!save.record(&state,&report).await);
        pool.get().await?.execute("update origin_access_grants set metadata = $2 where jti=$1", &[&grant,&Json(json!({"personalWrite":true}))]).await?;
        let mut wrong = claims.clone();
        wrong.sub = Uuid::new_v4().to_string();
        let other = ChatSave::take_request(&wrong, &mut request(id,&["a.js"])).unwrap();
        assert!(!other.record(&state,&report).await);
        let other = ChatSave::take_request(&claims, &mut request(id,&["other.js"])).unwrap();
        assert!(!other.record(&state,&report).await);
        let (base, head) = published_range(&report).unwrap();
        assert!(save.store(&state, base, head).await?.is_some());
        assert!(!save.record(&state,&report).await);
        let saved: Value = pool.get().await?.query_one("select metadata from conversation_messages where id=$1",&[&id]).await?.get(0);
        assert_eq!(saved["chatSaveRetry"],json!({"version":1,"base":"a".repeat(40),"head":"b".repeat(40),"paths":["a.js"],"originId":origin}));
        assert_eq!(saved["artifacts"][1]["metadata"]["gitSyncStatus"],"failed");
        Ok(())
    }).await
}
