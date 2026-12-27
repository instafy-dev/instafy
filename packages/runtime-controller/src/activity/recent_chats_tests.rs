use crate::tests::{
    build_app_config, build_test_state, ensure_test_user, require_origin_test_pool, sql,
    test_origin_private_key, test_origin_public_key,
};
use axum::{
    body::{to_bytes, Body},
    http::{Request, StatusCode},
};
use futures_util::FutureExt;
use serde_json::Value;
use tower::ServiceExt;
use uuid::Uuid;

#[tokio::test]
async fn recent_chats_follow_viewer_lifecycle_and_do_not_page_by_event() -> anyhow::Result<()> {
    let pool = require_origin_test_pool("recent chat shortcuts").await?;
    let [project, owner, peer, private, visit, automation]: [Uuid; 6] =
        std::array::from_fn(|_| Uuid::new_v4());
    let exercise = async {
        for user in [owner, peer] {
            ensure_test_user(&pool, &user).await?;
        }
        sql(
            &pool,
            "insert into projects(id,owner_user_id,project_type,status)
            values ($1,$2,'customer','active')",
            &[&project, &owner],
        )
        .await?;
        sql(
            &pool,
            "insert into project_memberships(project_id,user_id,role) values($1,$2,'builder')",
            &[&project, &peer],
        )
        .await?;
        sql(
            &pool,
            "insert into conversations(id,project_id,created_by,visibility,thread_kind,created_at)
            values ($1,$2,$3,'private',null,now()),
                   ($4,$2,$3,'public',null,now()-interval '1 day'),
                   ($5,$2,$3,'public','automation',now())",
            &[&private, &project, &peer, &visit, &automation],
        )
        .await?;
        // More chats than either the unread event page (25) or inbox page (50).
        sql(
            &pool,
            "insert into conversations(id,project_id,created_by,visibility)
            select gen_random_uuid(), $1, $2, 'public' from generate_series(1,55)",
            &[&project, &owner],
        )
        .await?;
        sql(
            &pool,
            "insert into conversation_messages(id,project_id,conversation_id,role,content)
            select gen_random_uuid(),project_id,id,'assistant','Never include this preview'
            from conversations where project_id=$1 and created_by=$2",
            &[&project, &owner],
        )
        .await?;
        sql(
            &pool,
            "update conversations c set last_message_id=m.id, last_message_at=m.created_at
            from conversation_messages m where c.project_id=$1 and m.conversation_id=c.id",
            &[&project],
        )
        .await?;
        let config = build_app_config(
            test_origin_private_key(),
            test_origin_public_key(),
            "recents",
        );
        let app =
            crate::activity::router().with_state(build_test_state(pool.clone(), config.clone()));
        let list = |user, query: String| {
            let (app, config) = (app.clone(), config.clone());
            async move {
                let token = crate::auth::issue_controller_token(&config, &user)
                    .map_err(|(status, error)| anyhow::anyhow!("{status}: {}", error.0.message))?
                    .token;
                let response = app
                    .oneshot(
                        Request::builder()
                            .uri(format!("/me/recent-chats?{query}"))
                            .header("authorization", format!("Bearer {token}"))
                            .body(Body::empty())?,
                    )
                    .await?;
                let status = response.status();
                let body: Value =
                    serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await?)?;
                assert_eq!(status, StatusCode::OK, "{body}");
                anyhow::Ok(body["items"].as_array().unwrap().clone())
            }
        };
        // A public chat the viewer never visited is not a personal shortcut.
        sql(
            &pool,
            "insert into conversations(id,project_id,created_by,visibility)
            values(gen_random_uuid(),$1,$2,'public')",
            &[&project, &peer],
        )
        .await?;
        let items = list(owner, String::new()).await?;
        assert_eq!(items.len(), 55);
        assert!(items
            .iter()
            .all(|row| row["unread"] == true && row.get("preview").is_none()));
        let ids = format!("includeIds={private},{visit},{automation}");
        let with_visit = list(owner, ids.clone()).await?;
        assert_eq!(with_visit.len(), 56);
        assert_eq!(
            with_visit.last().unwrap()["conversationId"],
            visit.to_string()
        );
        assert_eq!(
            list(owner, format!("conversationId={private}"))
                .await?
                .len(),
            0
        );
        assert_eq!(
            list(peer, format!("conversationId={private}")).await?.len(),
            1
        );
        for status in [r#""hidden""#, r#"{"status":" Deleted "}"#, r#""archived""#] {
            let key = format!("instafy_conversation_lifecycle_v1_{owner}");
            sql(&pool,"update conversations set metadata=jsonb_build_object($2::text,$3::text::jsonb) where id=$1",
                &[&visit,&key,&status]).await?;
            assert_eq!(list(owner, ids.clone()).await?.len(), 55);
            assert!(list(owner, format!("conversationId={visit}"))
                .await?
                .is_empty());
            assert_eq!(
                list(peer, format!("conversationId={visit}")).await?.len(),
                1
            );
        }
        sql(
            &pool,
            "delete from project_memberships where user_id=$1 and project_id=$2",
            &[&peer, &project],
        )
        .await?;
        assert!(list(peer, format!("conversationId={private}"))
            .await?
            .is_empty());
        anyhow::Ok(())
    };
    let outcome = std::panic::AssertUnwindSafe(exercise).catch_unwind().await;
    sql(&pool, "delete from projects where id=$1", &[&project]).await?;
    sql(
        &pool,
        "delete from auth.users where id in ($1,$2)",
        &[&owner, &peer],
    )
    .await?;
    outcome.unwrap_or_else(|panic| std::panic::resume_unwind(panic))
}
