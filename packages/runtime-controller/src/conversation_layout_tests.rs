//! Personal layouts through the controller router and a migrated test database.
use crate::config::{AppConfig, PgPool};
use crate::tests::{
    assert_controller_only, build_app_config, build_test_state, ensure_test_user,
    require_origin_test_pool, sql, sql_one, test_origin_private_key, test_origin_public_key,
};
use axum::{
    body::{to_bytes, Body},
    http::{Request, StatusCode},
    Router,
};
use futures_util::FutureExt;
use serde_json::{json, Value};
use tower::ServiceExt;
use uuid::Uuid;

struct Case {
    pool: PgPool,
    app: Router,
    config: AppConfig,
    project: Uuid,
    chat: Uuid,
    owner: Uuid,
    viewer: Uuid,
}

async fn with_case<F: std::future::Future<Output = anyhow::Result<()>>>(
    run: impl FnOnce(Case) -> F,
) -> anyhow::Result<()> {
    let pool = require_origin_test_pool("conversation layouts").await?;
    let [project, chat, owner, viewer]: [Uuid; 4] = std::array::from_fn(|_| Uuid::new_v4());
    let outcome = std::panic::AssertUnwindSafe(async {
        for id in [owner, viewer] {
            ensure_test_user(&pool, &id).await?;
        }
        sql(
            &pool,
            "insert into projects(id,owner_user_id,project_type,status)
             values($1,$2,'customer','active')",
            &[&project, &owner],
        )
        .await?;
        sql(
            &pool,
            "insert into project_memberships(project_id,user_id,role)
             values($1,$2,'viewer')",
            &[&project, &viewer],
        )
        .await?;
        sql(
            &pool,
            "insert into conversations(id,project_id,created_by,visibility)
             values($1,$2,$3,'private')",
            &[&chat, &project, &owner],
        )
        .await?;
        sql(
            &pool,
            "insert into conversation_participants(conversation_id,user_id,role,added_by)
             values($1,$2,'member',$3)",
            &[&chat, &viewer, &owner],
        )
        .await?;
        let mut config = build_app_config(
            test_origin_private_key(),
            test_origin_public_key(),
            "layouts",
        );
        // Even a scoped token whose subject is the viewer is not an interactive login.
        config.service_runtime_user_id = Some(viewer);
        let app = super::router().with_state(build_test_state(pool.clone(), config.clone()));
        run(Case {
            pool: pool.clone(),
            app,
            config,
            project,
            chat,
            owner,
            viewer,
        })
        .await
    })
    .catch_unwind()
    .await;
    sql(&pool, "delete from projects where id=$1", &[&project]).await?;
    sql(
        &pool,
        "delete from auth.users where id in ($1,$2)",
        &[&owner, &viewer],
    )
    .await?;
    outcome.unwrap_or_else(|panic| std::panic::resume_unwind(panic))
}

fn layout(context: &str) -> Value {
    json!({"schemaVersion":1, "files":["walk.md"], "previewIds":[],
           "activeId":"file:walk.md", "resourceId":"file:walk.md", "context":context})
}

fn put(base: &Value, next: Value) -> Option<Value> {
    Some(json!({"baseRevision":base, "layout":next}))
}

impl Case {
    fn token(&self, user: Uuid) -> anyhow::Result<String> {
        Ok(crate::auth::issue_controller_token(&self.config, &user)
            .map_err(|(status, error)| anyhow::anyhow!("{status}: {}", error.0.message))?
            .token)
    }

    fn query(&self, user: Uuid) -> String {
        format!("expectedUserId={user}&expectedProjectId={}", self.project)
    }

    async fn request(
        &self,
        token: Option<&str>,
        query: &str,
        body: Option<Value>,
    ) -> anyhow::Result<(StatusCode, Value)> {
        let mut req = Request::builder()
            .uri(format!("/conversations/{}/layout?{query}", self.chat))
            .method(if body.is_some() { "PUT" } else { "GET" });
        if let Some(token) = token {
            req = req.header("authorization", format!("Bearer {token}"));
        }
        let req = match body {
            Some(body) => req
                .header("content-type", "application/json")
                .body(Body::from(body.to_string()))?,
            None => req.body(Body::empty())?,
        };
        let response = self.app.clone().oneshot(req).await?;
        let status = response.status();
        assert_eq!(response.headers()["cache-control"], "no-store");
        let bytes = to_bytes(response.into_body(), 256 * 1024).await?;
        Ok((
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        ))
    }

    async fn ok(&self, user: Uuid, body: Option<Value>) -> anyhow::Result<Value> {
        let (status, data) = self
            .request(Some(&self.token(user)?), &self.query(user), body)
            .await?;
        assert_eq!(status, StatusCode::OK, "{data}");
        Ok(data)
    }

    async fn denied(&self, token: Option<&str>, query: &str, base: &Value) -> anyhow::Result<()> {
        // Use the current revision so stale-write rejection cannot mask an access failure.
        for body in [None, put(base, Value::Null)] {
            let (status, data) = self.request(token, query, body).await?;
            assert!(status.is_client_error(), "{status} {data}");
            if status == StatusCode::NOT_FOUND {
                assert_eq!(data["code"], "conversation_layout_unavailable");
            }
            assert!(data["layout"].is_null());
        }
        Ok(())
    }

    async fn chat_snapshot(&self) -> anyhow::Result<Value> {
        sql_one(
            &self.pool,
            "select jsonb_build_array(to_jsonb(c),
                (select jsonb_agg(to_jsonb(p) order by p.user_id)
                 from conversation_participants p where p.conversation_id=c.id),
                (select count(*) from conversation_messages m where m.conversation_id=c.id))
             from conversations c where c.id=$1",
            &[&self.chat],
        )
        .await
    }
}

#[tokio::test]
async fn viewer_and_owner_resume_independently_without_changing_the_chat() -> anyhow::Result<()> {
    with_case(|mut c| async move {
        assert_controller_only(&c.pool, &["conversation_layouts"]).await?;
        let before = c.chat_snapshot().await?;
        let empty = json!({"revision":null,"layout":null});
        assert_eq!(c.ok(c.viewer, None).await?, empty);
        let saved = c.ok(c.viewer, put(&Value::Null, layout("paused"))).await?;
        let revision: Uuid = serde_json::from_value(saved["revision"].clone())?;
        assert_eq!(
            saved,
            json!({"revision":revision, "layout":layout("paused")})
        );
        assert_eq!(c.ok(c.owner, None).await?, empty);
        let other = c.ok(c.owner, put(&Value::Null, layout("none"))).await?;
        assert_eq!(other["layout"], layout("none"));
        assert_eq!(c.ok(c.viewer, None).await?, saved);
        assert_eq!(c.ok(c.owner, None).await?, other);
        assert_eq!(c.chat_snapshot().await?, before);

        c.chat = Uuid::new_v4();
        sql(
            &c.pool,
            "insert into conversations(id,project_id,created_by,visibility)
             values($1,$2,$3,'public')",
            &[&c.chat, &c.project, &c.owner],
        )
        .await?;
        assert_eq!(c.ok(c.viewer, None).await?, empty);
        Ok(())
    })
    .await
}

#[tokio::test]
async fn both_methods_require_a_human_session_and_matching_scope() -> anyhow::Result<()> {
    with_case(|c| async move {
        let token = c.token(c.viewer)?;
        let scoped =
            crate::auth::issue_agent_token(&c.config, &c.project, &Uuid::new_v4(), None, None)
                .map_err(|(status, error)| anyhow::anyhow!("{status}: {}", error.0.message))?;
        let saved = c.ok(c.viewer, put(&Value::Null, layout("auto"))).await?;
        let base = &saved["revision"];
        for auth in [
            None,
            Some("service-role-token"),
            Some(scoped.token.as_str()),
        ] {
            c.denied(auth, &c.query(c.viewer), base).await?;
        }
        for query in [
            c.query(c.owner),
            format!("expectedUserId={}", c.viewer),
            format!("expectedProjectId={}", c.project),
            format!(
                "expectedUserId={}&expectedProjectId={}",
                c.viewer,
                Uuid::new_v4()
            ),
        ] {
            c.denied(Some(&token), &query, base).await?;
        }
        let query = c.query(c.viewer);
        for invalid in [
            json!({"baseRevision":base}),
            json!({"baseRevision":base, "layout":null, "draft":"private"}),
            json!({"baseRevision":base, "layout":{ "viewerUrl":"https://viewer.example" }}),
        ] {
            let (status, data) = c.request(Some(&token), &query, Some(invalid)).await?;
            assert_eq!(status, StatusCode::BAD_REQUEST);
            assert!(data["layout"].is_null());
        }
        assert_eq!(c.ok(c.viewer, None).await?, saved);
        Ok(())
    })
    .await
}

#[tokio::test]
async fn both_methods_recheck_lifecycle_participation_and_membership() -> anyhow::Result<()> {
    with_case(|c| async move {
        let token = c.token(c.viewer)?;
        let query = c.query(c.viewer);
        let saved = c.ok(c.viewer, put(&Value::Null, layout("paused"))).await?;
        let base = &saved["revision"];
        let key = format!("instafy_conversation_lifecycle_v1_{}", c.viewer);
        for status in [json!("hidden"), json!({"status":"deleted"})] {
            sql(
                &c.pool,
                "update conversations set metadata=$2 where id=$1",
                &[&c.chat, &json!({(key.clone()):status})],
            )
            .await?;
            c.denied(Some(&token), &query, base).await?;
            c.ok(c.owner, None).await?;
        }
        sql(
            &c.pool,
            "update conversations set metadata='{}', internal_purpose='space_review'
             where id=$1",
            &[&c.chat],
        )
        .await?;
        c.denied(Some(&token), &query, base).await?;
        sql(
            &c.pool,
            "update conversations set internal_purpose=null where id=$1",
            &[&c.chat],
        )
        .await?;
        assert_eq!(c.ok(c.viewer, None).await?, saved);
        sql(
            &c.pool,
            "delete from conversation_participants where conversation_id=$1 and user_id=$2",
            &[&c.chat, &c.viewer],
        )
        .await?;
        c.denied(Some(&token), &query, base).await?;
        sql(
            &c.pool,
            "update conversations set visibility='public' where id=$1",
            &[&c.chat],
        )
        .await?;
        assert_eq!(c.ok(c.viewer, None).await?, saved);
        sql(
            &c.pool,
            "delete from project_memberships where project_id=$1 and user_id=$2",
            &[&c.project, &c.viewer],
        )
        .await?;
        c.denied(Some(&token), &query, base).await?;
        sql(
            &c.pool,
            "update projects set status='deleted' where id=$1",
            &[&c.project],
        )
        .await?;
        c.denied(Some(&c.token(c.owner)?), &c.query(c.owner), &Value::Null)
            .await?;
        Ok(())
    })
    .await
}

#[tokio::test]
async fn concurrent_writes_have_one_winner_and_clear_blocks_stale_devices() -> anyhow::Result<()> {
    with_case(|c| async move {
        let auth = c.token(c.viewer)?;
        let token = Some(auth.as_str());
        let query = c.query(c.viewer);
        let mut base = Value::Null;
        // Race both the insert and the update path.
        for (a, b) in [("auto", "paused"), ("none", "paused")] {
            let mut left = layout(a);
            let mut right = layout(b);
            if !base.is_null() {
                left["activeId"] = json!("chat");
                right["activeId"] = json!("chat");
            }
            let (first, second) = tokio::try_join!(
                c.request(token, &query, put(&base, left.clone())),
                c.request(token, &query, put(&base, right.clone())),
            )?;
            let (winner, loser, expected) = if first.0 == StatusCode::OK {
                (first, second, left)
            } else {
                (second, first, right)
            };
            assert_eq!(winner.0, StatusCode::OK);
            assert_eq!(loser.0, StatusCode::CONFLICT);
            assert_eq!(winner.1["layout"], expected);
            assert_ne!(winner.1["revision"], base);
            assert_eq!(c.ok(c.viewer, None).await?, winner.1);
            base = winner.1["revision"].clone();
        }
        let cleared = c.ok(c.viewer, put(&base, Value::Null)).await?;
        let revision: Uuid = serde_json::from_value(cleared["revision"].clone())?;
        assert_eq!(cleared, json!({"revision":revision, "layout":null}));
        assert_ne!(cleared["revision"], base);
        for stale in [base, Value::Null] {
            let (status, _) = c
                .request(token, &query, put(&stale, layout("auto")))
                .await?;
            assert_eq!(status, StatusCode::CONFLICT);
        }
        assert_eq!(c.ok(c.viewer, None).await?, cleared);
        Ok(())
    })
    .await
}

#[test]
fn rejects_malformed_or_private_layouts_and_implicit_clears() {
    fn valid(value: Value) -> bool {
        serde_json::from_value::<super::Change>(value)
            .is_ok_and(|change| change.layout.is_none_or(|value| value.valid()))
    }
    assert!(valid(json!({"baseRevision":null,"layout":null})));
    assert!(!valid(json!({"layout":null})));
    assert!(!valid(json!({"baseRevision":null})));
    assert!(!valid(
        json!({"baseRevision":null,"layout":null,"other":true})
    ));
    let wrapped = |layout: Value| json!({"baseRevision":null, "layout":layout});
    let id = Uuid::new_v4().to_string();
    let preview = format!("preview:{id}");
    let good = json!({"schemaVersion":1, "files":["docs/Häfen.md","sites/port/map.config.json","marker.glb"],
        "previewIds":[id], "activeId":"chat", "resourceId":preview, "context":"auto"});
    assert!(valid(wrapped(good.clone())));
    for patch in [
        json!({"schemaVersion":2}),
        json!({"activeId":"file:marker.glb"}),
        json!({"activeId":"browser"}),
        json!({"resourceId":"file:missing"}),
        json!({"resourceId":null}),
        json!({"previewIds":[id,id]}),
        json!({"previewIds":[id,"https://viewer.example"]}),
        json!({"files":["a","a"]}),
        json!({"files":(0..31).map(|i|i.to_string()).collect::<Vec<_>>()}),
        json!({"previewIds":(0..11).map(|_|Uuid::new_v4()).collect::<Vec<_>>()}),
        json!({"context":"picked"}),
        json!({"title":"https://viewer.example"}),
        json!({"draft":"some text"}),
        json!({"browser":true}),
        json!({"permissions":[]}),
        json!({"revision":"past"}),
    ] {
        let mut bad = good.clone();
        bad.as_object_mut()
            .unwrap()
            .extend(patch.as_object().unwrap().clone());
        assert!(!valid(wrapped(bad)), "{patch}");
    }
    for path in [
        "",
        " a",
        ".env.prod",
        "a/.git/HEAD",
        ".git.instafy-hidden-tmp/a",
        ".bind/x",
        "a/.instafy. /x",
        "/tmp/file",
        "../file",
        "a//b",
        "a/./b",
        "a/../b",
        "a\\b",
        "file:x",
        "a#q",
        "x?y",
        "a\u{0007}b",
        "a\u{202e}b",
        "a\u{2028}b",
        "keys/ID_RSA",
        ".npmrc",
        "private.PEM",
        "port.key",
        &"é".repeat(513),
    ] {
        assert!(!super::file_path(path), "{path:?}");
    }
    let empty = |context: &str| {
        wrapped(json!({"schemaVersion":1, "files":[], "previewIds":[],
        "activeId":"chat", "resourceId":null, "context":context}))
    };
    assert!(valid(empty("paused")));
    assert!(!valid(empty("none")));
    assert!(!valid(empty("auto")));
}

#[tokio::test]
async fn a_thread_cannot_resume_after_its_private_parent_becomes_inaccessible() -> anyhow::Result<()>
{
    with_case(|mut c| async move {
        let parent = c.chat;
        c.chat = Uuid::new_v4();
        sql(&c.pool, "insert into conversations(id,project_id,created_by,visibility,parent_conversation_id,root_conversation_id)
            values($1,$2,$3,'public',$4,$4)", &[&c.chat,&c.project,&c.owner,&parent]).await?;
        let saved = c.ok(c.viewer, put(&Value::Null, layout("paused"))).await?;
        sql(&c.pool, "delete from conversation_participants where conversation_id=$1 and user_id=$2", &[&parent,&c.viewer]).await?;
        c.denied(Some(&c.token(c.viewer)?), &c.query(c.viewer), &saved["revision"]).await?;
        c.ok(c.owner, None).await?;
        sql(&c.pool, "delete from conversations where id=$1", &[&parent]).await?;
        let remaining: i64 = sql_one(&c.pool, "select count(*) from conversation_layouts where conversation_id=$1", &[&c.chat]).await?;
        assert_eq!(remaining,0);
        Ok(())
    }).await
}
