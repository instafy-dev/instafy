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
                .merge(crate::recommendations::router())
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

    async fn read(&self, token: &str, suffix: &str) -> anyhow::Result<Value> {
        self.call(token, "GET", suffix, None, StatusCode::OK).await
    }

    async fn spaces(&self, token: &str) -> anyhow::Result<Value> {
        let body = self.read(token, "/briefing").await?;
        Ok(body["spaces"].clone())
    }

    async fn home_chat(&self) -> anyhow::Result<Uuid> {
        let s = &self.h.space;
        let (status, home) = self
            .h
            .call(
                "POST",
                "/me/home",
                Some(&self.token),
                Some(json!({"userId":s.owner,"projectId":s.project_id})),
            )
            .await?;
        assert_eq!(status, StatusCode::OK, "{home}");
        Ok(Uuid::parse_str(home["conversationId"].as_str().unwrap())?)
    }

    async fn lookup(
        &self,
        job: Uuid,
        runtime: Uuid,
        chats: &[Uuid],
    ) -> Result<HashMap<Uuid, (Uuid, String)>, StatusCode> {
        let mut db = self.h.pool.get().await.expect("test connection");
        let tx = db.transaction().await.expect("test transaction");
        reply_sources(&tx, job, self.h.space.project_id, runtime, chats)
            .await
            .map_err(|(status, _)| status)
    }

    async fn lease_review(&self) -> anyhow::Result<Value> {
        let h = &self.h;
        let path = format!("/projects/{}/automations", h.space.project_id);
        let (status, review) = h
            .call(
                "POST",
                path,
                Some(&self.token),
                Some(json!({
                    "name":"Check in", "mode":"space_review", "scheduleKind":"hourly",
                    "intervalHours":24,"timezone":"Asia/Kathmandu","runtimeMode":"existing","status":"paused",
                    "metadata":{"client":{"timezone":"UTC","localDateTime":"2025-01-02T10:00:00Z","locale":"en-GB"}}
                })),
            )
            .await?;
        assert_eq!(status, StatusCode::OK, "{review}");
        let id = Uuid::parse_str(review["id"].as_str().unwrap())?;
        let (status, body) = h
            .call(
                "POST",
                format!("/automations/{id}/run"),
                Some(&self.token),
                None,
            )
            .await?;
        assert_eq!(status, StatusCode::OK, "{body}");
        eventually("the manual review launch", || async {
            let ready: bool = sql_one(&h.pool,
                "select locked_until is null and last_run_at is not null from automations where id=$1",
                &[&id]).await?;
            Ok(ready.then_some(()))
        }).await?;
        let error: Option<String> = sql_one(
            &h.pool,
            "select last_error from automations where id=$1",
            &[&id],
        )
        .await?;
        assert_eq!(error, None);
        let leased = h.lease(h.space.runtime).await?;
        assert_eq!(leased["conversation_id"], review["conversationId"]);
        assert!(leased["payload"].get("homeChat").is_none());
        assert!(leased["payload"].get("spaceAccessRequests").is_none());
        assert!(leased["payload"].get("spaceConnectionsEmpty").is_none());
        let client = &leased["payload"]["metadata"]["client"];
        assert_eq!(client["timezone"], "Asia/Kathmandu");
        assert_eq!(client["locale"], "en-GB");
        assert!(client.get("localDateTime").is_none());
        Ok(leased)
    }

    async fn finish_quietly(&self, lease: &Value) -> anyhow::Result<Value> {
        let id = Uuid::parse_str(lease["id"].as_str().unwrap())?;
        self.h
            .complete(
                self.h.space.runtime,
                id,
                json!({
                    "outcome":"succeeded","summary":"NO_RESPONSE","artifacts":[]
                }),
            )
            .await?;
        sql_one(
            &self.h.pool,
            "select jsonb_build_object(
                'job', j.status, 'run', r.status, 'error', j.error_message,
                'released', j.leased_by_runtime_id is null and j.lease_expires_at is null,
                'retry', j.payload ? 'spaceReviewRetry', 'reason', j.payload->>'requeuedReason')
             from agent_jobs j join runs r on r.id = j.run_id where j.id=$1",
            &[&id],
        )
        .await
    }

    async fn deliver(&self, lease: &Value) -> anyhow::Result<(StatusCode, Value)> {
        self.deliver_with(lease, json!([{"conversationId": self.h.space.log}]))
            .await
    }

    async fn deliver_with(
        &self,
        lease: &Value,
        evidence: Value,
    ) -> anyhow::Result<(StatusCode, Value)> {
        self.h.call("POST",
            format!("/projects/{}/recommendations", self.h.space.project_id),
            lease["controller_token"].as_str(),
            Some(json!({
                "key":"release-date", "title":"Release date", "reason":"The release needs a date.",
                "prompt":"Choose the release date.", "message":"When should the release go out?",
                "evidence":evidence
            }))).await
    }

    async fn assert_no_delivery(&self) -> anyhow::Result<()> {
        let empty: bool = sql_one(
            &self.h.pool,
            "select not exists(select from space_recommendations where project_id=$1)
                and not exists(select from conversations where project_id=$1
                               and visibility='private' and internal_purpose is null)
                and not exists(select from notification_events where project_id=$1)",
            &[&self.h.space.project_id],
        )
        .await?;
        assert!(
            empty,
            "a quiet or incomplete review reached a delivery surface"
        );
        Ok(())
    }
}

#[tokio::test]
async fn grants_need_both_owners_and_cannot_reappear_after_a_transfer() -> anyhow::Result<()> {
    with_space("connection-ownership", false, |h| async move {
        let f = Fixture::new(h).await?;
        let pool = &f.h.pool;
        let s = &f.h.space;
        assert_controller_only(pool, &["space_connections", "space_review_briefings"]).await?;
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
        assert_eq!(item["messages"][0]["speaker"], "unknown");
        assert!(item["messages"][1].get("speaker").is_none());
        let texts = item["messages"].as_array().unwrap().iter().map(|m|m["content"].as_str().unwrap()).collect::<Vec<_>>();
        assert_eq!(texts,["/goal launch", &"ø".repeat(500),"Waiting"]);
        assert!(item.get("messagesTruncated").is_none());
        assert!(item["messages"][1].get("truncated").is_none());
        let link = |id| format!("/{}/chats/{id}",f.target);
        let detail = |id| format!("{}/messages?limit=3", link(id));
        let page = f.read(&f.token, &detail(chat)).await?;
        assert_eq!(page["messagesTruncated"], true);
        assert_eq!(page["messages"][1]["truncated"], true);
        assert_eq!(page["messages"][1]["content"], "ø".repeat(500));
        assert!(!page.to_string().contains("excluded"));
        f.call(&f.token, "GET", &detail(private), None, StatusCode::NOT_FOUND).await?;
        let checked = f.call(&f.token,"GET",&link(chat),None,StatusCode::OK).await?;
        assert_eq!(checked,json!({"projectId":f.target,"conversationId":chat}));
        f.call(&f.token,"GET",&link(private),None,StatusCode::NOT_FOUND).await?;
        sql(pool,"update conversations set metadata=jsonb_build_object($2::text,'hidden') where id=$1",&[&chat,&lifecycle]).await?;
        f.call(&f.token,"GET",&link(chat),None,StatusCode::NOT_FOUND).await?;
        f.call(&f.token, "GET", &detail(chat), None, StatusCode::NOT_FOUND).await?;
        assert_eq!(f.spaces(&f.token).await?[0]["chats"],json!([]));
        sql(pool,"insert into conversations(id,project_id,created_by) select gen_random_uuid(),$1,$2 from generate_series(1,10)",&[&f.target, &owner]).await?;
        assert_eq!(f.spaces(&f.token).await?[0]["chats"].as_array().unwrap().len(),4);
        Ok(())
    }).await
}

#[tokio::test]
async fn connected_pages_include_older_chats_and_keep_ties_and_cursors_scoped() -> anyhow::Result<()>
{
    with_space("connection-pages", false, |h| async move {
        let f = Fixture::new(h).await?;
        let pool = &f.h.pool;
        let grant = f.connect(false).await?;
        // Equal timestamps force keyset pagination to use the ID on both reads.
        let mut ids: Vec<_> = (0..13).map(|_| Uuid::new_v4()).collect();
        ids.sort();
        sql(pool,
            "insert into conversations(id,project_id,created_by,visibility,created_at)
             select id,$1,$2,'public',now() from unnest($3::uuid[]) as item(id)",
            &[&f.target, &f.h.space.owner, &ids]).await?;
        let fifth = ids[8];
        sql(pool,
            "insert into conversation_messages(id,project_id,conversation_id,role,content,created_at)
             select id,$1,$2,'user',n::text,now()
             from unnest($3::uuid[]) with ordinality as item(id,n)",
            &[&f.target, &fifth, &ids]).await?;

        let first = f.read(&f.token, "/conversations").await?;
        let space = &first["spaces"][0];
        let chats = space["chats"].as_array().unwrap();
        assert_eq!(chats.len(), 8);
        assert_eq!(chats[4]["conversationId"], fifth.to_string());
        assert_eq!(chats[4]["messagesTruncated"], true);
        assert_eq!(chats[4]["messages"][0]["content"], "11");
        assert_eq!(chats[0]["messagesTruncated"], false);
        let cursor = space["nextCursor"].as_str().unwrap();
        let scoped = format!("/conversations?targetProjectId={}&cursor={cursor}", f.target);
        let older = f.read(&f.token, &scoped).await?;
        let more = &older["spaces"][0];
        assert!(more.get("nextCursor").is_none());
        let all: Vec<_> = chats.iter().chain(more["chats"].as_array().unwrap())
            .map(|chat| chat["conversationId"].as_str().unwrap()).collect();
        assert_eq!(all, ids.iter().rev().map(Uuid::to_string).collect::<Vec<_>>());

        let path = format!("/{}/chats/{fifth}/messages", f.target);
        let page = f.read(&f.token, &path).await?;
        assert_eq!(page["messages"].as_array().unwrap().len(), 12);
        assert_eq!(page["messages"][0]["content"], "2");
        assert_eq!(page["messages"][11]["content"], "13");
        assert_eq!(page["messagesTruncated"], true);
        let next = page["nextCursor"].as_str().unwrap();
        let rest = f.read(&f.token, &format!("{path}?cursor={next}")).await?;
        assert_eq!(rest["messages"].as_array().unwrap().len(), 1);
        assert_eq!(rest["messages"][0]["content"], "1");
        assert_eq!(rest["messagesTruncated"], false);
        assert!(rest.get("nextCursor").is_none());
        for invalid in [
            format!("/conversations?cursor={cursor}"),
            format!("/conversations?targetProjectId={}&cursor={cursor}", Uuid::new_v4()),
            format!("{path}?cursor={cursor}"),
            format!("/{}/chats/{}/messages?cursor={next}", f.target, ids[0]),
            format!("{path}?cursor={}", "x".repeat(257)),
            format!("{path}?limit=0"),
            "/conversations?limit=26".into(),
        ] {
            f.call(&f.token, "GET", &invalid, None, StatusCode::BAD_REQUEST).await?;
        }
        let delete = format!("/{}", grant["id"].as_str().unwrap());
        f.call(&f.token, "DELETE", &delete, None, StatusCode::OK).await?;
        for route in [scoped, format!("{path}?cursor={next}")] {
            f.call(&f.token, "GET", &route, None, StatusCode::NOT_FOUND).await?;
        }
        Ok(())
    }).await
}

#[tokio::test]
async fn local_and_connected_speakers_follow_the_reader_and_exclude_delegated_turns(
) -> anyhow::Result<()> {
    with_space("connection-speakers", false, |h| async move {
        let f = Fixture::new(h).await?;
        let h = &f.h;
        let s = &h.space;
        let member = h.token(s.member);
        let path = format!("/conversations/{}/messages", s.log);

        // A delegated send acts as the owner, even when device grants (and
        // therefore the optional person/device trigger) are disabled.
        h.send(s.owner, s.log, person()).await?;
        let lease = h.lease(s.runtime).await?;
        let token = lease["controller_token"].as_str().expect("leased turn");
        h.send_as(
            token,
            s.log,
            json!({
                "input": {"kind":"person"},
                "_controllerGoal": {"userTurn":true,"ownerUserId":s.owner}
            }),
        )
        .await?;
        let (status, record) = h
            .call(
                "POST",
                format!("{path}/record"),
                Some(&member),
                Some(json!({
                    "content":"A reply",
                    "metadata":{"speaker":"self"}
                })),
            )
            .await?;
        assert_eq!(status, StatusCode::OK, "{record}");
        assert!(record.get("speaker").is_none());

        // The local page is newest first. Include the cursor branch.
        for (reader, first, last) in [
            (f.token.as_str(), "other", "self"),
            (token, "other", "self"),
            (member.as_str(), "self", "other"),
        ] {
            let (status, page) = h
                .call("GET", format!("{path}?limit=2"), Some(reader), None)
                .await?;
            assert_eq!(status, StatusCode::OK, "{page}");
            assert_eq!(page["messages"][0]["speaker"], first);
            let cursor = page["nextCursor"].as_str().expect("more messages");
            let (status, rest) = h
                .call("GET", format!("{path}?cursor={cursor}"), Some(reader), None)
                .await?;
            assert_eq!(status, StatusCode::OK, "{rest}");
            // Dispatch can interleave runtime selection events.
            let mut authors = Vec::new();
            for message in [&page, &rest]
                .iter()
                .flat_map(|p| p["messages"].as_array().unwrap())
            {
                if message["role"] == "user" {
                    authors.push(message["speaker"].as_str().expect("user speaker"));
                } else {
                    assert!(message.get("speaker").is_none());
                }
            }
            assert_eq!(authors, [first, "unknown", last]);
        }

        // Connect back to the same shared history. The briefing is oldest
        // first and carries no author identifiers or prompt metadata.
        let connections = format!("/projects/{}/connections", f.target);
        let (status, grant) = h
            .call(
                "POST",
                &connections,
                Some(&f.token),
                Some(json!({
                    "targetProjectId":s.project_id
                })),
            )
            .await?;
        assert_eq!(status, StatusCode::OK, "{grant}");
        let (status, briefing) = h
            .call(
                "GET",
                format!("{connections}/briefing"),
                Some(&f.token),
                None,
            )
            .await?;
        assert_eq!(status, StatusCode::OK, "{briefing}");
        let messages = &briefing["spaces"][0]["chats"][0]["messages"];
        assert_eq!(messages[0]["speaker"], "self");
        assert_eq!(messages[1]["speaker"], "unknown");
        assert_eq!(messages[2]["speaker"], "other");
        for message in messages.as_array().unwrap() {
            assert!(message.get("createdBy").is_none());
            assert!(message.get("metadata").is_none());
        }
        Ok(())
    })
    .await
}

#[tokio::test]
async fn completion_stores_only_authorized_connected_references() -> anyhow::Result<()> {
    with_space("connection-completion", false, |h| async move {
        let f = Fixture::new(h).await?;
        let h = &f.h;
        let s = &h.space;
        let home = f.home_chat().await?;
        f.connect(false).await?;
        let source = Uuid::new_v4();
        sql(
            &h.pool,
            "insert into conversations(id,project_id,created_by,visibility,metadata)
             values($1,$2,$3,'public','{\"title\":\"Design review\"}')",
            &[&source, &f.target, &s.owner],
        ).await?;
        let job = h.send(s.owner, home, person()).await?.id;
        let lease = h.lease(s.runtime).await?;
        assert_eq!(lease["payload"]["connectedChatReferences"], true);
        assert_eq!(lease["payload"]["homeChat"], true);
        assert_eq!(lease["payload"]["timeWindowReferences"], true);
        let list = f.read(lease["controller_token"].as_str().unwrap(), "/conversations").await?;
        let citation = list["spaces"][0]["chats"][0]["citation"].as_str().unwrap();
        assert!(citation.starts_with("[[conversation:~"));
        let labeled = citation.replace("]]", "|Design review]]");
        let text = format!("See {citation} and {labeled}. Here [[conversation:{home}|Home]]. Skip [[conversation:{}/{source}|Design review]].", Uuid::new_v4());
        h.complete(s.runtime, job, json!({"outcome":"succeeded","summary":text})).await?;
        let link = format!("[[conversation:{}/{source}|Design review]]", f.target);
        let expected = format!("See {link} and {link}. Here [[conversation:{home}|Home]]. Skip (source unavailable).");
        let matches: bool = sql_one(
            &h.pool,
            "select j.summary=$2 and r.last_message=$2 and m.content=$2
             from agent_jobs j join runs r on r.id=j.run_id
             join conversations c on c.id=j.conversation_id
             join conversation_messages m on m.id=c.last_message_id
             where j.id=$1",
            &[&job,&expected],
        ).await?;
        assert!(matches);
        Ok(())
    }).await
}

#[tokio::test]
async fn reply_sources_recheck_visible_shared_chats_and_the_interactive_lease() -> anyhow::Result<()>
{
    with_space("connection-reply", false, |h| async move {
        let f = Fixture::new(h).await?;
        let h = &f.h;
        let s = &h.space;
        let chat = f.home_chat().await?;
        let grant = f.connect(false).await?;
        let [shared, private, hidden, untitled] = std::array::from_fn(|_| Uuid::new_v4());
        let lifecycle = format!("instafy_conversation_lifecycle_v1_{}", s.owner);
        sql(
            &h.pool,
            "insert into conversations(id,project_id,created_by,visibility,metadata)
             values($1,$2,$3,'public','{\"title\":\"  Launch  ]] notes \"}'),
                   ($4,$2,$3,'private','{\"title\":\"excluded\"}'),
                   ($5,$2,$3,'public',jsonb_build_object($6::text,'hidden')),
                   ($7,$2,$3,'public','{}')",
            &[
                &shared, &f.target, &s.owner, &private, &hidden, &lifecycle, &untitled,
            ],
        )
        .await?;
        let job = h.send(s.owner, chat, person()).await?.id;
        h.lease(s.runtime).await?;
        let ids = [shared, private, hidden, untitled, s.log, Uuid::new_v4()];
        assert_eq!(
            f.lookup(job, s.runtime, &ids).await,
            Ok(HashMap::from([
                (shared, (f.target, "Launch ] ] notes".to_owned())),
                (untitled, (f.target, "Source chat".to_owned())),
            ]))
        );
        assert_eq!(
            f.lookup(job, Uuid::new_v4(), &ids).await,
            Err(StatusCode::FORBIDDEN)
        );
        // The link endpoint still requires the exact pair, even for an accessible ID.
        f.call(
            &f.token,
            "GET",
            &format!("/{}/chats/{shared}", s.project_id),
            None,
            StatusCode::NOT_FOUND,
        )
        .await?;
        f.call(
            &f.token,
            "DELETE",
            &format!("/{}", grant["id"].as_str().unwrap()),
            None,
            StatusCode::OK,
        )
        .await?;
        assert_eq!(f.lookup(job, s.runtime, &ids).await, Ok(HashMap::new()));
        f.connect(false).await?;
        sql(
            &h.pool,
            "update agent_jobs set lease_expires_at = now() - interval '1 minute' where id=$1",
            &[&job],
        )
        .await?;
        assert_eq!(
            f.lookup(job, s.runtime, &ids).await,
            Err(StatusCode::FORBIDDEN)
        );
        Ok(())
    })
    .await
}

#[tokio::test]
async fn home_hint_requires_the_current_private_home_and_a_person_turn() -> anyhow::Result<()> {
    with_space("connection-home-hint", false, |h| async move {
        let f = Fixture::new(h).await?;
        let h = &f.h;
        let s = &h.space;
        let home = f.home_chat().await?;
        let other = Uuid::new_v4();
        sql(
            &h.pool,
            "insert into conversations(id,project_id,created_by,visibility,root_conversation_id,metadata)
             values($1,$2,$3,'private',$1,'{\"title\":\"Home\"}')",
            &[&other, &s.project_id, &s.owner],
        )
        .await?;
        for (chat, continuation) in [(other, false), (home, true), (home, false)] {
            let job = h.send(s.owner, chat, person()).await?;
            sql(
                &h.pool,
                "update agent_jobs set payload = payload || '{\"homeChat\":true,\"spaceAccessRequests\":true,\"spaceConnectionsEmpty\":true}'::jsonb where id=$1",
                &[&job.id],
            )
            .await?;
            if continuation {
                sql(
                    &h.pool,
                    "update agent_jobs set payload = payload #- '{metadata,_controllerGoal,userTurn}' where id=$1",
                    &[&job.id],
                )
                .await?;
            } else if chat == home {
                sql(
                    &h.pool,
                    "insert into conversation_participants(conversation_id,user_id) values($1,$2)",
                    &[&chat, &s.member],
                )
                .await?;
            }
            let lease = h.lease(s.runtime).await?;
            assert_eq!(lease["conversation_id"], json!(chat));
            assert!(lease["payload"].get("homeChat").is_none());
            assert_eq!(lease["payload"]["spaceAccessRequests"] == true, chat == other);
            assert_eq!(lease["payload"].get("spaceConnectionsEmpty").is_some(), chat == other);
            if chat == other {
                let token = lease["controller_token"].as_str().unwrap();
                assert!(f.read(token, "/conversations").await?.get("localChats").is_none());
            }
            h.complete(s.runtime, job.id, json!({"outcome":"succeeded","summary":"Done"}))
                .await?;
        }
        Ok(())
    })
    .await
}

#[tokio::test]
async fn space_access_card_connects_once_for_a_private_turn_and_allows_the_follow_up(
) -> anyhow::Result<()> {
    with_space("connection-card", false, |h| async move {
        let f = Fixture::new(h).await?;
        let h = &f.h;
        let s = &h.space;
        let chat = s.log;
        sql(
            &h.pool,
            "update conversations set visibility='private', root_conversation_id=id where id=$1",
            &[&chat],
        )
        .await?;
        let mut previous = Uuid::new_v4();
        for turn in 0..4 {
            let sent = h.send(s.owner, chat, person()).await?;
            let lease = h.lease(s.runtime).await?;
            assert_eq!(lease["payload"]["spaceAccessRequests"], true);
            assert_eq!(lease["payload"]["spaceConnectionsEmpty"], true);
            assert!(lease["payload"].get("homeChat").is_none());
            let agent = h.agent_token(s.runtime).await?;
            let (status, msg) = h.call("POST", "/agent/message", Some(&agent), Some(json!({
                "job_id":sent.id, "message_type":"action_request", "content":"Connect a space",
                "metadata":{"messageType":"action_request","details":{"spaceAccess":true}}
            }))).await?;
            assert_eq!(status, StatusCode::OK, "{msg}");
            let card: Uuid = sql_one(
                &h.pool,
                "select last_message_id from conversations where id=$1",
                &[&chat],
            )
            .await?;
            h.complete(
                s.runtime,
                sent.id,
                json!({"outcome":"succeeded","summary":"A connection is needed."}),
            )
            .await?;
            // Supersede a card by a later attempt or a recorded user
            // message that hasn't dispatched a job yet.
            if turn == 0 {
                sql(&h.pool, "update agent_jobs set lease_attempts=lease_attempts+1 where id=$1", &[&sent.id]).await?;
            } else if turn == 1 {
                sql(&h.pool, "insert into conversation_messages(id,project_id,conversation_id,created_by,role,content,metadata)
                    values(gen_random_uuid(),$1,$2,$3,'user','Change of plan','{}'::jsonb)", &[&s.project_id,&chat,&s.owner]).await?;
            }
            if turn < 2 {
                f.call(&f.token, "POST", "", Some(json!({"targetProjectId":f.target, "requestMessageId":card})), StatusCode::CONFLICT).await?;
                continue;
            }
            f.call(
                &f.token,
                "POST",
                "",
                Some(json!({"targetProjectId":f.target, "requestMessageId":previous})),
                StatusCode::CONFLICT,
            )
            .await?;
            previous = card;
        }
        let body = json!({"targetProjectId":f.target,"requestMessageId":previous});
        let mut reviews = body.clone();
        reviews["includeReviews"] = json!(true);
        f.call(&f.token, "POST", "", Some(reviews), StatusCode::BAD_REQUEST)
            .await?;
        f.call(
            &h.token(s.member),
            "POST",
            "",
            Some(body.clone()),
            StatusCode::FORBIDDEN,
        )
        .await?;
        assert_eq!(f.spaces(&f.token).await?, json!([]));
        let grant = f
            .call(&f.token, "POST", "", Some(body.clone()), StatusCode::OK)
            .await?;
        assert_eq!(grant["includeReviews"], false);
        let accepted: Uuid = sql_one(
            &h.pool,
            "select (metadata->>'spaceAccessConnectionId')::uuid from conversation_messages where id=$1",
            &[&previous],
        ).await?;
        assert_eq!(grant["id"], json!(accepted));
        f.call(&f.token, "POST", "", Some(body), StatusCode::CONFLICT)
            .await?;
        // A later machine fallback notice would replace the preview under test.
        h.state
            .runtime_preferences
            .set(s.project_id, Some(s.runtime), Some("user".into()), None)
            .await;
        let sent = h
            .send(
                s.owner,
                chat,
                json!({"spaceAccessReply":previous, "displayContent":"Connected Launch"}),
            )
            .await?;
        let preview: String = sql_one(
            &h.pool,
            "select last_message_preview from conversations where id=$1",
            &[&chat],
        )
        .await?;
        assert_eq!(preview, "Connected Launch");
        let lease = h.lease(s.runtime).await?;
        assert!(lease["payload"].get("spaceAccessRequests").is_none());
        assert!(lease["payload"].get("spaceConnectionsEmpty").is_none());
        let token = lease["controller_token"].as_str().unwrap();
        assert_eq!(
            f.read(token, "/conversations").await?["spaces"][0]["projectId"],
            json!(f.target)
        );
        h.complete(
            s.runtime,
            sent.id,
            json!({"outcome":"succeeded","summary":"Done"}),
        )
        .await?;
        Ok(())
    })
    .await
}

#[tokio::test]
async fn leased_home_turn_reads_only_while_private_and_cannot_manage_grants() -> anyhow::Result<()>
{
    with_space("connection-home", false, |h| async move {
        let f = Fixture::new(h).await?;
        let h = &f.h;
        let s = &h.space;
        let chat = f.home_chat().await?;
        let grant = f.connect(false).await?;
        let sent = h.send(s.owner, chat, person()).await?;
        sql(
            &h.pool,
            "update agent_jobs set payload = payload || '{\"spaceConnectionsEmpty\":true}'::jsonb where id=$1",
            &[&sent.id],
        )
        .await?;
        // Deleting a space can already hold the project row while waiting
        // for the job. The Home hint must not take these locks in reverse.
        let mut connection = h.pool.get().await?;
        let deleting = connection.transaction().await?;
        deleting
            .query_one(
                "select id from projects where id=$1 for no key update",
                &[&s.project_id],
            )
            .await?;
        let lease = tokio::time::timeout(std::time::Duration::from_secs(5), h.lease(s.runtime))
            .await??;
        deleting.rollback().await?;
        assert_eq!(lease["payload"]["homeChat"], true);
        assert_eq!(lease["payload"]["spaceAccessRequests"], true);
        assert!(lease["payload"].get("spaceConnectionsEmpty").is_none());
        let token = lease["controller_token"].as_str().expect("leased turn");
        assert_eq!(
            f.spaces(token).await?,
            json!([{"projectId":f.target,"name":"Launch","chats":[]}])
        );
        sql(&h.pool, "insert into profiles(user_id,full_name) values($1,'  Reviewer  ')
          on conflict (user_id) do update set full_name=excluded.full_name", &[&s.owner]).await?;
        let list = f.read(token, "/conversations").await?;
        assert_eq!(list["viewerName"], "Reviewer");
        assert!(list["readAt"].as_str().unwrap().parse::<DateTime<Utc>>().is_ok());
        let legacy = f.read(token, "/briefing").await?;
        assert!(legacy.get("viewerName").is_none());
        assert!(legacy.get("localChats").is_none());
        let target = format!("/conversations?targetProjectId={}", f.target);
        let remote = f.read(token, &target).await?;
        assert!(remote.get("viewerName").is_none());
        assert!(remote.get("localChats").is_none());
        assert_eq!(list["localChats"].as_array().unwrap().len(), 2);
        assert_eq!(list["spaces"].as_array().unwrap().len(), 1);
        assert_eq!(list["spaces"][0]["projectId"], f.target.to_string());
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
        f.call(token, "GET", "/conversations", None, StatusCode::FORBIDDEN).await?;
        assert_eq!(f.lookup(sent.id, s.runtime, &[s.log]).await, Err(StatusCode::FORBIDDEN));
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
        assert_eq!(f.lookup(sent.id, s.runtime, &[s.log]).await, Err(StatusCode::FORBIDDEN));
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
        sql(
            &h.pool,
            "insert into projects(id,org_id,owner_user_id,name) values($1,$2,$3,'Reviewable')",
            &[&second, &s.org_id, &s.owner],
        )
        .await?;
        f.call(
            &f.token,
            "POST",
            "",
            Some(json!({"targetProjectId":second,"includeReviews":true})),
            StatusCode::OK,
        )
        .await?;
        let remote = Uuid::new_v4();
        sql(
            &h.pool,
            "insert into conversations(id,project_id,created_by,visibility) values($1,$2,$3,'public')",
            &[&remote,&second,&s.owner],
        ).await?;
        let leased = f.lease_review().await?;
        let token = leased["controller_token"].as_str().expect("review token");
        // A managed review must submit evidence, even for a review-enabled grant.
        let job = Uuid::parse_str(leased["id"].as_str().unwrap())?;
        assert_eq!(f.lookup(job, s.runtime, &[remote]).await, Ok(HashMap::new()));
        let local_path = format!("/conversations?targetProjectId={}&limit=1", s.project_id);
        let local = f.read(token, &local_path).await?;
        assert_eq!(local["spaces"], json!([]));
        assert_eq!(local["localChats"].as_array().unwrap().len(), 1);
        let next = local["localNextCursor"].as_str().unwrap();
        let older = f.read(token, &format!("{local_path}&cursor={next}")).await?;
        assert_ne!(older["localChats"][0]["conversationId"], local["localChats"][0]["conversationId"]);
        assert!(older.get("localNextCursor").is_none());
        let denied = format!("/conversations?targetProjectId={}", f.target);
        f.call(token, "GET", &denied, None, StatusCode::NOT_FOUND).await?;
        let path = format!("/{second}/chats/{remote}/messages");
        let detail = f.read(token, &path).await?;
        assert_eq!(detail["conversationId"], remote.to_string());
        let target = format!("/conversations?targetProjectId={second}");
        let single = f.read(token, &target).await?;
        assert!(single.get("localChats").is_none());
        assert_eq!(single["spaces"][0]["projectId"], second.to_string());
        // A successful single-space list and individual message read cannot
        // stand in for the required pass over all consented connections.
        let (status, _) = f.deliver(&leased).await?;
        assert_eq!(status, StatusCode::CONFLICT);
        let body = f.read(token, "/conversations").await?;
        let spaces = body["spaces"].as_array().unwrap();
        assert_eq!(spaces.len(), 1);
        assert_eq!(spaces[0]["projectId"], second.to_string());
        assert_eq!(spaces[0]["name"], "Reviewable");
        assert_eq!(spaces[0]["chats"].as_array().unwrap().len(), 1);
        assert_eq!(spaces[0]["chats"][0]["conversationId"], remote.to_string());
        let local = body["localChats"].as_array().unwrap();
        assert_eq!(local.len(),2);
        for id in [s.log,s.other_chat] {
            assert!(local.iter().any(|chat| chat["conversationId"] == id.to_string()));
        }
        let checked: bool = sql_one(&h.pool,
            "select exists(select from space_review_briefings
             where job_id=$1 and cardinality(connection_ids)=1)",
            &[&Uuid::parse_str(leased["id"].as_str().unwrap())?]).await?;
        assert!(checked);
        sql(
            &h.pool,
            "update agent_jobs set payload=payload #- '{metadata,spaceReview}' where project_id=$1",
            &[&s.project_id],
        )
        .await?;
        f.call(token, "GET", "/briefing", None, StatusCode::FORBIDDEN)
            .await?;
        Ok(())
    })
    .await
}

#[tokio::test]
async fn review_resolves_only_unqualified_visible_chat_evidence_after_coverage(
) -> anyhow::Result<()> {
    with_space("review-chat-id", false, |h| async move {
        let f = Fixture::new(h).await?;
        let s = &f.h.space;
        f.connect(true).await?;
        let [remote, private] = std::array::from_fn(|_| Uuid::new_v4());
        sql(
            &f.h.pool,
            "insert into conversations(id,project_id,created_by,visibility)
             values($1,$2,$3,'public'),($4,$2,$3,'private')",
            &[&remote, &f.target, &s.owner, &private],
        )
        .await?;
        let lease = f.lease_review().await?;
        let token = lease["controller_token"].as_str().unwrap();
        let short = json!({"conversationId":remote});
        let full = json!({"projectId":f.target,"conversationId":remote});
        let (status, _) = f.deliver_with(&lease, json!([short])).await?;
        assert_eq!(status, StatusCode::CONFLICT);
        f.read(token, "/conversations").await?;
        for bad in [
            json!({"conversationId":private}),
            json!({"conversationId":remote,"projectId":Uuid::new_v4()}),
            json!({"conversationId":remote,"messageId":Uuid::new_v4()}),
        ] {
            let (status, _) = f.deliver_with(&lease, json!([bad])).await?;
            assert_eq!(status, StatusCode::NOT_FOUND);
        }
        let (status, saved) = f
            .deliver_with(&lease, json!([short,full,{"conversationId":s.log}]))
            .await?;
        assert_eq!(status, StatusCode::OK, "{saved}");
        assert_eq!(saved["evidence"], json!([full,{"conversationId":s.log}]));
        Ok(())
    })
    .await
}

#[tokio::test]
async fn missed_review_retries_the_same_run_and_checks_even_an_empty_space() -> anyhow::Result<()> {
    with_space("review-retry", false, |h| async move {
        let f = Fixture::new(h).await?;
        f.connect(true).await?;
        let first = f.lease_review().await?;
        // A person opening Home while the review runs cannot complete its check.
        let expected = json!([{"projectId":f.target,"name":"Launch","chats":[]}]);
        assert_eq!(f.spaces(&f.token).await?, expected);
        let queued = f.finish_quietly(&first).await?;
        assert_eq!(
            queued,
            json!({
                "job":"queued", "run":"queued", "released":true, "error":null,
                "retry":true, "reason":"space_review_incomplete"
            })
        );
        let retry = f.h.lease(f.h.space.runtime).await?;
        assert_eq!(retry["id"], first["id"]);
        assert_eq!(retry["run_id"], first["run_id"]);
        assert_eq!(retry["lease_attempts"], 2);
        assert_eq!(
            f.spaces(retry["controller_token"].as_str().unwrap())
                .await?,
            expected
        );
        let done = f.finish_quietly(&retry).await?;
        assert_eq!(done["job"], "completed");
        assert_eq!(done["run"], "success");
        f.assert_no_delivery().await
    })
    .await
}

#[tokio::test]
async fn two_missed_checks_fail_privately_and_block_premature_local_delivery() -> anyhow::Result<()>
{
    with_space("review-missed", false, |h| async move {
        let f = Fixture::new(h).await?;
        f.connect(true).await?;
        let first = f.lease_review().await?;
        let s = &f.h.space;
        let (status, body) = f.deliver(&first).await?;
        assert_eq!(status, StatusCode::CONFLICT, "{body}");
        assert_eq!(f.finish_quietly(&first).await?["job"], "queued");
        let retry = f.h.lease(s.runtime).await?;
        assert_eq!(retry["id"], first["id"]);
        let failed = f.finish_quietly(&retry).await?;
        assert_eq!(failed["job"], "failed");
        assert_eq!(failed["run"], "failed");
        assert!(
            failed["error"]
                .as_str()
                .unwrap()
                .contains("connected spaces"),
            "{failed}"
        );
        assert!(f.h.lease(s.runtime).await?.is_null());
        f.assert_no_delivery().await
    })
    .await
}

#[tokio::test]
async fn interactive_only_connections_do_not_require_a_review_briefing() -> anyhow::Result<()> {
    with_space("review-local", false, |h| async move {
        let f = Fixture::new(h).await?;
        f.connect(false).await?;
        let lease = f.lease_review().await?;
        let done = f.finish_quietly(&lease).await?;
        assert_eq!(done["job"], "completed");
        assert_eq!(done["run"], "success");
        assert_eq!(done["retry"], false);
        f.assert_no_delivery().await
    })
    .await
}

#[tokio::test]
async fn a_briefing_does_not_cover_a_replacement_grant_or_a_later_lease() -> anyhow::Result<()> {
    with_space("review-stale", false, |h| async move {
        let f = Fixture::new(h).await?;
        let grant = f.connect(true).await?;
        let first = f.lease_review().await?;
        let token = first["controller_token"].as_str().unwrap();
        assert_eq!(f.spaces(token).await?[0]["projectId"], f.target.to_string());
        let delete = format!("/{}", grant["id"].as_str().unwrap());
        f.call(&f.token, "DELETE", &delete, None, StatusCode::OK)
            .await?;
        assert_ne!(f.connect(true).await?["id"], grant["id"]);
        assert_eq!(f.finish_quietly(&first).await?["job"], "queued");

        let retry = f.h.lease(f.h.space.runtime).await?;
        f.call(token, "GET", "/briefing", None, StatusCode::UNAUTHORIZED)
            .await?;
        let token = retry["controller_token"].as_str().unwrap();
        assert_eq!(f.spaces(token).await?[0]["projectId"], f.target.to_string());
        // Simulate a runtime stop after that successful read and before completion.
        let id = Uuid::parse_str(retry["id"].as_str().unwrap())?;
        sql(
            &f.h.pool,
            "update agent_jobs set status='queued', leased_at=null, lease_expires_at=null,
             leased_by_runtime_id=null where id=$1",
            &[&id],
        )
        .await?;
        let resumed = f.h.lease(f.h.space.runtime).await?;
        assert_eq!(resumed["id"], retry["id"]);
        assert_eq!(resumed["lease_attempts"], 3);
        f.call(token, "GET", "/briefing", None, StatusCode::UNAUTHORIZED)
            .await?;
        assert_eq!(f.finish_quietly(&resumed).await?["job"], "failed");
        f.assert_no_delivery().await
    })
    .await
}

#[tokio::test]
async fn review_delivery_waits_for_the_job_before_locking_its_chat() -> anyhow::Result<()> {
    with_space("review-progress", false, |h| async move {
        let f = Fixture::new(h).await?;
        let lease = f.lease_review().await?;
        let job = Uuid::parse_str(lease["id"].as_str().unwrap())?;
        let chat = Uuid::parse_str(lease["conversation_id"].as_str().unwrap())?;

        // agent_message holds the job through the progress message insert,
        // whose foreign key must still be able to reference the chat.
        let mut connection = f.h.pool.get().await?;
        let progress = connection.transaction().await?;
        let pid: i32 = progress
            .query_one(
                "select pg_backend_pid() from agent_jobs where id=$1 for update",
                &[&job],
            )
            .await?
            .get(0);
        let check_progress = async {
            eventually("review delivery waiting on the job", || async {
                let waiting: bool = sql_one(
                    &f.h.pool,
                    "select exists(select 1 from pg_stat_activity where $1=any(pg_blocking_pids(pid)))",
                    &[&pid],
                )
                .await?;
                Ok(waiting.then_some(()))
            })
            .await?;
            progress
                .query_one(
                    "select id from conversations where id=$1 for key share nowait",
                    &[&chat],
                )
                .await?;
            progress.rollback().await?;
            anyhow::Ok(())
        };
        let ((status, body), ()) = tokio::try_join!(f.deliver(&lease), check_progress)?;
        assert_eq!(status, StatusCode::OK, "{body}");
        Ok(())
    })
    .await
}

#[tokio::test]
async fn enabling_another_connection_after_delivery_does_not_repeat_the_run() -> anyhow::Result<()>
{
    with_space("review-delivered", false, |h| async move {
        let f = Fixture::new(h).await?;
        let lease = f.lease_review().await?;
        let (status, body) = f.deliver(&lease).await?;
        assert_eq!(status, StatusCode::OK, "{body}");
        f.connect(true).await?;
        let done = f.finish_quietly(&lease).await?;
        assert_eq!(done["job"], "completed");
        assert_eq!(done["retry"], false);
        let count: i64 = sql_one(
            &f.h.pool,
            "select count(*) from space_recommendations where delivered_run_id=$1",
            &[&Uuid::parse_str(lease["run_id"].as_str().unwrap())?],
        )
        .await?;
        assert_eq!(count, 1);
        Ok(())
    })
    .await
}

#[tokio::test]
async fn home_pages_only_visible_local_shared_roots_even_without_grants() -> anyhow::Result<()> {
    with_space("home-local-evidence", false, |h| async move {
        let f = Fixture::new(h).await?;
        let h = &f.h;
        let s = &h.space;
        let home = f.home_chat().await?;
        let [private, archived, hidden, child] = std::array::from_fn(|_| Uuid::new_v4());
        let lifecycle = format!("instafy_conversation_lifecycle_v1_{}", s.owner);
        sql(
            &h.pool,
            "insert into conversations(id,project_id,created_by,visibility,metadata,parent_conversation_id)
             values($1,$5,$6,'private','{}',null),
                   ($2,$5,$6,'public',jsonb_build_object($7::text,'archived'),null),
                   ($3,$5,$6,'public',jsonb_build_object($7::text,jsonb_build_object('status','hidden')),null),
                   ($4,$5,$6,'public','{}',$8)",
            &[&private, &archived, &hidden, &child, &s.project_id, &s.owner, &lifecycle, &s.log],
        )
        .await?;
        sql(
            &h.pool,
            "insert into conversation_messages(id,project_id,conversation_id,role,content,created_by)
             values(gen_random_uuid(),$1,$2,'user','Pending approval',$3)",
            &[&s.project_id, &s.log, &s.member],
        )
        .await?;
        let sent = h.send(s.owner, home, person()).await?;
        let lease = h.lease(s.runtime).await?;
        let token = lease["controller_token"].as_str().unwrap();
        let all = f.read(token, "/conversations").await?;
        assert_eq!(all["spaces"], json!([]));
        let local = all["localChats"].as_array().unwrap();
        assert_eq!(local.len(), 2);
        for id in [s.log, s.other_chat] {
            assert!(local.iter().any(|chat| chat["conversationId"] == id.to_string()));
        }
        let first = f.read(token, "/conversations?limit=1").await?;
        assert_eq!(first["localChats"], json!([local[0]]));
        let cursor = first["localNextCursor"].as_str().unwrap();
        let next = format!("/conversations?targetProjectId={}&cursor={cursor}", s.project_id);
        let older = f.read(token, &next).await?;
        assert_eq!(older["spaces"], json!([]));
        assert_eq!(older["localChats"], json!([local[1]]));
        assert!(older.get("localNextCursor").is_none());

        let messages = |id| format!("/{}/chats/{id}/messages", s.project_id);
        let detail = f.read(token, &messages(s.log)).await?;
        assert_eq!(detail["messages"][0]["content"], "Pending approval");
        for id in [home, private, archived, hidden, child] {
            f.call(token, "GET", &messages(id), None, StatusCode::NOT_FOUND).await?;
        }
        let covered: bool = sql_one(
            &h.pool,
            "select exists(select from space_review_briefings where job_id=$1)",
            &[&sent.id],
        )
        .await?;
        assert!(!covered);

        // A session and an otherwise valid lease of a former Home chat
        // cannot use the local target, even with its earlier cursor.
        sql(&h.pool, "delete from home_chats where user_id=$1", &[&s.owner]).await?;
        for reader in [token, f.token.as_str()] {
            assert!(f.read(reader, "/conversations").await?.get("localChats").is_none());
            for path in [&next, &messages(s.log)] {
                f.call(reader, "GET", path, None, StatusCode::NOT_FOUND).await?;
            }
        }
        Ok(())
    })
    .await
}

#[tokio::test]
async fn a_managed_review_gets_local_shared_roots_even_without_grants() -> anyhow::Result<()> {
    with_space("review-local-evidence", false, |h| async move {
        let f = Fixture::new(h).await?;
        let s = &f.h.space;
        sql(
            &f.h.pool,
            "update conversations set visibility='private' where id=$1",
            &[&s.other_chat],
        )
        .await?;
        sql(
            &f.h.pool,
            "insert into conversation_messages(id,project_id,conversation_id,role,content,created_by)
             values(gen_random_uuid(),$1,$2,'user','First',$4),
                   (gen_random_uuid(),$1,$3,'user','Private',$4)",
            &[&s.project_id, &s.log, &s.other_chat, &s.member],
        )
        .await?;

        let direct = f.call(&f.token, "GET", "/briefing", None, StatusCode::OK).await?;
        assert_eq!(direct, json!({"spaces":[]}));
        let lease = f.lease_review().await?;
        let token = lease["controller_token"].as_str().expect("review token");
        let body = f.call(token, "GET", "/briefing", None, StatusCode::OK).await?;
        assert_eq!(body["spaces"], json!([]));
        assert_eq!(body["localChats"].as_array().unwrap().len(), 1);
        let chat = &body["localChats"][0];
        assert_eq!(chat["conversationId"], s.log.to_string());
        assert_eq!(chat["messages"][0]["content"], "First");
        assert_eq!(chat["messages"][0]["speaker"], "other");
        assert!(chat["messages"][0].get("createdBy").is_none());
        let job = Uuid::parse_str(lease["id"].as_str().unwrap())?;
        let receipt: Value = sql_one(
            &f.h.pool,
            "select jsonb_build_object('ids',b.connection_ids,'prompt',j.payload->>'prompt_text')
             from agent_jobs j join space_review_briefings b on b.job_id=j.id
             and b.lease_attempt=j.lease_attempts where j.id=$1",
            &[&job],
        )
        .await?;
        assert_eq!(receipt["ids"], json!([]));
        let prompt = receipt["prompt"].as_str().unwrap();
        assert!(prompt.contains("localChats"));
        assert!(prompt.contains("instafy conversation list --connected --json"));
        assert!(prompt.contains("instafy recommendations list"));
        sql(
            &f.h.pool,
            "update conversations set visibility='private' where id=$1",
            &[&s.log],
        )
        .await?;
        let empty = f.call(token, "GET", "/briefing", None, StatusCode::OK).await?;
        assert_eq!(empty, json!({"spaces":[], "localChats":[]}));
        Ok(())
    })
    .await
}
