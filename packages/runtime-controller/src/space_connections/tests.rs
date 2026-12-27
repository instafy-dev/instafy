use super::*;
use crate::{
    tests::{assert_controller_only, eventually, sql, sql_one},
    tests_provider_space::{person, with_space, Harness},
};
use serde_json::{json, Value};

struct Fixture {
    h: Harness,
    token: String,
    target: Uuid,
    path: String,
}

impl Fixture {
    async fn new(mut h: Harness) -> anyhow::Result<Self> {
        h.app = h.app.merge(
            router()
                .merge(crate::home::router())
                .with_state(h.state.clone()),
        );
        let target = Uuid::new_v4();
        sql(
            &h.pool,
            "insert into projects(id,org_id,owner_user_id,name) values($1,$2,$3,'Launch')",
            &[&target, &h.space.org_id, &h.space.owner],
        )
        .await?;
        Ok(Self {
            token: h.token(h.space.owner),
            target,
            path: format!("/projects/{}/connections", h.space.project_id),
            h,
        })
    }

    async fn call(
        &self,
        token: &str,
        method: &str,
        suffix: &str,
        body: Option<Value>,
        expected: StatusCode,
    ) -> anyhow::Result<Value> {
        let path = format!("{}{suffix}", self.path);
        let (status, body) = self.h.call(method, &path, Some(token), body).await?;
        assert_eq!(status, expected, "{method} {path}: {body}");
        Ok(body)
    }

    async fn connect(&self, reviews: bool) -> anyhow::Result<Value> {
        self.call(
            &self.token,
            "POST",
            "",
            Some(json!({
                "targetProjectId":self.target,"includeReviews":reviews
            })),
            StatusCode::OK,
        )
        .await
    }

    async fn spaces(&self, token: &str) -> anyhow::Result<Value> {
        let body = self
            .call(token, "GET", "/briefing", None, StatusCode::OK)
            .await?;
        Ok(body["spaces"].clone())
    }
}

#[tokio::test]
async fn grants_need_both_owners_and_cannot_reappear_after_a_transfer() -> anyhow::Result<()> {
    with_space("connection-ownership", false, |h| async move {
        let f = Fixture::new(h).await?;
        let pool = &f.h.pool;
        let s = &f.h.space;
        assert_controller_only(pool, &["space_connections"]).await?;
        let member = f.h.token(s.member);
        let grant = |id| Some(json!({"targetProjectId":id}));
        f.call(&member, "POST", "", grant(f.target), StatusCode::FORBIDDEN)
            .await?;
        f.call(
            &f.token,
            "POST",
            "",
            grant(s.project_id),
            StatusCode::BAD_REQUEST,
        )
        .await?;
        assert_eq!(f.spaces(&f.token).await?, json!([]));
        let first = f.connect(false).await?;
        assert_eq!(first, f.connect(false).await?);
        assert_eq!(first["targetName"], "Launch");
        let listed = f.call(&f.token, "GET", "", None, StatusCode::OK).await?;
        assert_eq!(listed["connections"], json!([first]));
        f.call(
            &f.token,
            "POST",
            "",
            Some(json!({"targetProjectId":f.target,"includeReviews":true})),
            StatusCode::CONFLICT,
        )
        .await?;
        f.call(&member, "GET", "/briefing", None, StatusCode::FORBIDDEN)
            .await?;
        let delete = format!("/{}", first["id"].as_str().unwrap());
        assert_eq!(
            f.call(&member, "DELETE", &delete, None, StatusCode::OK)
                .await?["revoked"],
            false
        );
        assert_eq!(f.spaces(&f.token).await?.as_array().unwrap().len(), 1);
        let (status, reverse) =
            f.h.call(
                "GET",
                format!("/projects/{}/connections/briefing", f.target),
                Some(&f.token),
                None,
            )
            .await?;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(reverse["spaces"], json!([]));

        let transfer = "update projects set owner_user_id=$2 where id=$1";
        sql(pool, transfer, &[&f.target, &s.member]).await?;
        // The original owner is still team owner and can open the target.
        f.call(&f.token, "POST", "", grant(f.target), StatusCode::FORBIDDEN)
            .await?;
        sql(pool, transfer, &[&f.target, &s.owner]).await?;
        assert_eq!(f.spaces(&f.token).await?, json!([]));
        assert_ne!(first["id"], f.connect(true).await?["id"]);
        assert_eq!(
            f.call(&f.token, "DELETE", &delete, None, StatusCode::OK)
                .await?["revoked"],
            false
        );
        assert_eq!(f.spaces(&f.token).await?.as_array().unwrap().len(), 1);
        sql(
            pool,
            "update projects set expires_at=now()-interval '1 second' where id=$1",
            &[&f.target],
        )
        .await?;
        assert_eq!(f.spaces(&f.token).await?, json!([]));
        f.call(&f.token, "POST", "", grant(f.target), StatusCode::FORBIDDEN)
            .await?;
        Ok(())
    })
    .await
}

#[tokio::test]
async fn briefing_is_bounded_to_visible_shared_roots_and_displayed_text() -> anyhow::Result<()> {
    with_space("connection-briefing", false, |h| async move {
        let f = Fixture::new(h).await?;
        let pool = &f.h.pool;
        let owner = f.h.space.owner;
        f.connect(false).await?;
        let [chat,private]: [Uuid;2] = std::array::from_fn(|_|Uuid::new_v4());
        let lifecycle = format!("instafy_conversation_lifecycle_v1_{owner}");
        sql(pool,
            "insert into conversations(id,project_id,created_by,visibility,metadata,thread_kind,parent_conversation_id)
             values($1,$2,$3,'public','{\"title\":\"Launch decision\"}',null,null),
                   ($4,$2,$3,'private','{\"title\":\"excluded\"}',null,null),
                   (gen_random_uuid(),$2,$3,'public','{\"title\":\"excluded\"}',null,$4),
                   (gen_random_uuid(),$2,$3,'public','{\"title\":\"excluded\"}','automation',null),
                   (gen_random_uuid(),$2,$3,'public',jsonb_build_object($5::text,'Archived'),null,null),
                   (gen_random_uuid(),$2,$3,'public',jsonb_build_object($5::text,jsonb_build_object('status',E'\\tDeLeTeD ')),null,null)",
            &[&chat,&f.target,&owner,&private,&lifecycle]).await?;
        sql(pool,
            "insert into runs(id,project_id,conversation_id,run_type,status) values(gen_random_uuid(),$1,$2,'prompt','failed')",
            &[&f.target,&chat]).await?;
        sql(pool,
            "insert into conversation_messages(id,project_id,conversation_id,role,content,created_at,metadata)
             select gen_random_uuid(),$1,$2,role,words,now()+seq*interval '1 second',meta::jsonb
             from (values
                (0,'user','excluded','{}'),
                (1,'user','excluded','{\"prompt_metadata\":{\"displayContent\":\"/goal launch\"}}'),
                (2,'assistant',repeat('ø',700),null),
                (3,'assistant','Waiting','{\"messageType\":\"status\",\"details\":{\"kind\":\"agent_message\"}}'),
                (4,'assistant','excluded','{\"details\":{\"presentation\":{\"hidden\":true}}}'),
                (5,'assistant','excluded','{\"messageType\":\"command_execution\"}'),
                (6,'assistant','excluded','{\"multi_agent_plan\":{\"role\":\"Worker\"}}'),
                (7,'assistant','excluded','{\"heldBack\":true}'),
                (8,'user','excluded','{\"prompt_metadata\":{\"goalContinuation\":{}}}'),
                (9,'assistant','excluded','{\"details\":{\"type\":\"reasoning\"}}'),
                (10,'user','excluded','{\"displayContent\":{\"key\":\"excluded\"}}'),
                (11,'user','excluded','{\"goal_continuation\":{}}')
             ) m(seq,role,words,meta)",
            &[&f.target,&chat]).await?;
        let spaces = f.spaces(&f.token).await?;
        assert!(!spaces.to_string().contains("excluded"));
        let chats = spaces[0]["chats"].as_array().unwrap();
        assert_eq!(chats.len(),1);
        let item = &chats[0];
        assert_eq!(item["conversationId"],chat.to_string());
        assert_eq!(item["lastRunStatus"],"failed");
        let texts = item["messages"].as_array().unwrap().iter().map(|m|m["content"].as_str().unwrap()).collect::<Vec<_>>();
        assert_eq!(texts,["/goal launch", &"ø".repeat(500),"Waiting"]);
        let link = |id| format!("/{}/chats/{id}",f.target);
        let checked = f.call(&f.token,"GET",&link(chat),None,StatusCode::OK).await?;
        assert_eq!(checked,json!({"projectId":f.target,"conversationId":chat}));
        f.call(&f.token,"GET",&link(private),None,StatusCode::NOT_FOUND).await?;
        sql(pool,"update conversations set metadata=jsonb_build_object($2::text,'hidden') where id=$1",&[&chat,&lifecycle]).await?;
        f.call(&f.token,"GET",&link(chat),None,StatusCode::NOT_FOUND).await?;
        assert_eq!(f.spaces(&f.token).await?[0]["chats"],json!([]));
        sql(pool,"insert into conversations(id,project_id,created_by) select gen_random_uuid(),$1,$2 from generate_series(1,10)",&[&f.target, &owner]).await?;
        assert_eq!(f.spaces(&f.token).await?[0]["chats"].as_array().unwrap().len(),4);
        Ok(())
    }).await
}

#[tokio::test]
async fn leased_home_turn_reads_only_while_private_and_cannot_manage_grants() -> anyhow::Result<()>
{
    with_space("connection-home", false, |h| async move {
        let f = Fixture::new(h).await?;
        let h = &f.h;
        let s = &h.space;
        let (status, home) = h
            .call(
                "POST",
                "/me/home",
                Some(&f.token),
                Some(json!({
                    "userId":s.owner,"projectId":s.project_id
                })),
            )
            .await?;
        assert_eq!(status, StatusCode::OK, "{home}");
        let chat = Uuid::parse_str(home["conversationId"].as_str().unwrap())?;
        let grant = f.connect(false).await?;
        let sent = h.send(s.owner, chat, person()).await?;
        let lease = h.lease(s.runtime).await?;
        let token = lease["controller_token"].as_str().expect("leased turn");
        assert_eq!(
            f.spaces(token).await?,
            json!([{"projectId":f.target,"name":"Launch","chats":[]}])
        );
        let delete = format!("/{}", grant["id"].as_str().unwrap());
        f.call(token, "DELETE", &delete, None, StatusCode::UNAUTHORIZED)
            .await?;
        f.call(
            token,
            "POST",
            "",
            Some(json!({"targetProjectId":f.target})),
            StatusCode::UNAUTHORIZED,
        )
        .await?;
        f.call(token, "GET", "", None, StatusCode::UNAUTHORIZED)
            .await?;
        let (status, _) = h
            .call(
                "GET",
                format!("/projects/{}/connections/briefing", f.target),
                Some(token),
                None,
            )
            .await?;
        assert_eq!(status, StatusCode::FORBIDDEN);
        sql(
            &h.pool,
            "insert into conversation_participants(conversation_id,user_id) values($1,$2)",
            &[&chat, &s.member],
        )
        .await?;
        f.call(token, "GET", "/briefing", None, StatusCode::FORBIDDEN)
            .await?;
        sql(
            &h.pool,
            "delete from conversation_participants where conversation_id=$1 and user_id=$2",
            &[&chat, &s.member],
        )
        .await?;
        sql(
            &h.pool,
            "update conversations set visibility='public' where id=$1",
            &[&chat],
        )
        .await?;
        f.call(token, "GET", "/briefing", None, StatusCode::FORBIDDEN)
            .await?;
        sql(
            &h.pool,
            "update conversations set visibility='private' where id=$1",
            &[&chat],
        )
        .await?;
        f.call(&f.token, "DELETE", &delete, None, StatusCode::OK)
            .await?;
        assert_eq!(f.spaces(token).await?, json!([]));
        // An ordinary private chat alone is insufficient. A goal wakeup has
        // the same owner but no authenticated user turn.
        sql(
            &h.pool,
            "update agent_jobs set payload = payload #- '{metadata,_controllerGoal,userTurn}' where id=$1",
            &[&sent.id],
        )
        .await?;
        f.call(token, "GET", "/briefing", None, StatusCode::FORBIDDEN)
            .await?;
        sql(
            &h.pool,
            "update agent_jobs set lease_expires_at = now() - interval '1 minute' where id=$1",
            &[&sent.id],
        )
        .await?;
        f.call(token, "GET", "/briefing", None, StatusCode::UNAUTHORIZED)
            .await?;
        Ok(())
    })
    .await
}

#[tokio::test]
async fn leased_managed_review_reads_only_grants_with_explicit_review_consent() -> anyhow::Result<()>
{
    with_space("connection-review", false, |h| async move {
        let f = Fixture::new(h).await?;
        let h = &f.h;
        let s = &h.space;
        f.connect(false).await?;
        let second = Uuid::new_v4();
        sql(&h.pool,"insert into projects(id,org_id,owner_user_id,name) values($1,$2,$3,'Reviewable')",&[&second,&s.org_id,&s.owner]).await?;
        f.call(&f.token,"POST","",Some(json!({"targetProjectId":second,"includeReviews":true})),StatusCode::OK).await?;
        let path = format!("/projects/{}/automations",s.project_id);
        let (status, review) = h.call("POST",path,Some(&f.token),Some(json!({
            "name":"Check in", "mode":"space_review", "scheduleKind":"hourly",
            "intervalHours":24,"timezone":"UTC","runtimeMode":"existing","status":"paused"
        }))).await?;
        assert_eq!(status,StatusCode::OK,"{review}");
        let id = Uuid::parse_str(review["id"].as_str().unwrap())?;
        let (status, body) = h.call("POST",format!("/automations/{id}/run"),Some(&f.token),None).await?;
        assert_eq!(status,StatusCode::OK,"{body}");
        eventually("the manual review launch",||async {
            let ready:bool = sql_one(&h.pool,"select locked_until is null and last_run_at is not null from automations where id=$1",&[&id]).await?;
            Ok(ready.then_some(()))
        }).await?;
        let error:Option<String> = sql_one(&h.pool,"select last_error from automations where id=$1",&[&id]).await?;
        assert_eq!(error,None);
        let leased = h.lease(s.runtime).await?;
        let token = leased["controller_token"].as_str().expect("review token");
        assert_eq!(f.spaces(token).await?,json!([{"projectId":second,"name":"Reviewable","chats":[]}]));
        sql(&h.pool,"update agent_jobs set payload=payload #- '{metadata,spaceReview}' where project_id=$1",&[&s.project_id]).await?;
        f.call(token,"GET","/briefing",None,StatusCode::FORBIDDEN).await?;
        Ok(())
    }).await
}
