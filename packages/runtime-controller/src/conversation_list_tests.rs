//! A space's conversation list through the controller router and a migrated
//! test database: which conversations it returns, and to whom.
use super::MAX_INCLUDED_CONVERSATIONS;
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

/// Studio lists a space's 50 most recently active conversations. One older
/// than those, opened from search or a link, had no name, agents or goal in
/// Studio, which then titled it anew for everyone. The list now also returns
/// the conversations it is asked for, to those who can read them.
#[tokio::test]
async fn the_list_also_returns_the_conversations_it_is_asked_for() -> anyhow::Result<()> {
    let pool = require_origin_test_pool("conversation list").await?;
    let [space, elsewhere, owner, teammate]: [Uuid; 4] = std::array::from_fn(|_| Uuid::new_v4());
    // Oldest first; `theirs` is the teammate's private one.
    let [oldest, theirs, older, newer, newest, other_space]: [Uuid; 6] =
        std::array::from_fn(|_| Uuid::new_v4());
    let outcome = std::panic::AssertUnwindSafe(async {
        for id in [owner, teammate] {
            ensure_test_user(&pool, &id).await?;
        }
        for project in [space, elsewhere] {
            sql(
                &pool,
                "insert into projects(id,owner_user_id,project_type,status)
                 values($1,$2,'customer','active')",
                &[&project, &owner],
            )
            .await?;
        }
        sql(
            &pool,
            "insert into project_memberships(project_id,user_id,role) values($1,$2,'builder')",
            &[&space, &teammate],
        )
        .await?;
        for (age, (chat, project, visibility, created_by, title)) in [
            (newest, space, "public", owner, "Newest"),
            (newer, space, "public", owner, "Newer"),
            (older, space, "public", owner, "Older"),
            (theirs, space, "private", teammate, "Theirs"),
            (oldest, space, "public", owner, "Harbour festival budget"),
            (other_space, elsewhere, "public", owner, "Elsewhere"),
        ]
        .into_iter()
        .enumerate()
        {
            sql(
                &pool,
                "insert into conversations
                     (id,project_id,created_by,visibility,metadata,created_at,updated_at)
                 values($1,$2,$3,$4,jsonb_build_object('title',$5::text),
                        now() - $6 * interval '1 day',now() - $6 * interval '1 day')",
                &[
                    &chat,
                    &project,
                    &created_by,
                    &visibility,
                    &title,
                    &(age as f64),
                ],
            )
            .await?;
        }
        let config = build_app_config(test_origin_private_key(), test_origin_public_key(), "list");
        let app = super::router().with_state(build_test_state(pool.clone(), config.clone()));
        let list = |user: Uuid, query: String| {
            let (app, config) = (app.clone(), config.clone());
            async move {
                let token = crate::auth::issue_controller_token(&config, &user)
                    .map_err(|(status, error)| anyhow::anyhow!("{status}: {}", error.0.message))?
                    .token;
                let response = app
                    .oneshot(
                        Request::builder()
                            .uri(format!("/projects/{space}/conversations?{query}"))
                            .header("authorization", format!("Bearer {token}"))
                            .body(Body::empty())?,
                    )
                    .await?;
                let status = response.status();
                let body: Value =
                    serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await?)?;
                anyhow::Ok((status, body))
            }
        };
        let titles = |body: &Value| -> Vec<String> {
            body.as_array()
                .into_iter()
                .flatten()
                .filter_map(|chat| chat["metadata"]["title"].as_str().map(str::to_string))
                .collect()
        };

        for (user, query, expected) in [
            (owner, "limit=2".to_string(), vec!["Newest", "Newer"]),
            // One older than the limit reaches comes after those it holds.
            (
                owner,
                format!("limit=2&includeIds={oldest},{older}"),
                vec!["Newest", "Newer", "Older", "Harbour festival budget"],
            ),
            // One it holds anyway is not repeated.
            (
                owner,
                format!("limit=2&includeIds={newer}"),
                vec!["Newest", "Newer"],
            ),
            // Naming one gives no access to it.
            (
                owner,
                format!(
                    "limit=2&includeIds={theirs},{other_space},{}",
                    Uuid::new_v4()
                ),
                vec!["Newest", "Newer"],
            ),
            (
                teammate,
                format!("limit=2&includeIds={theirs},{other_space}"),
                vec!["Newest", "Newer", "Theirs"],
            ),
            // The other filters hold for it as well.
            (
                owner,
                format!("limit=2&threadKind=automation&includeIds={oldest}"),
                vec![],
            ),
        ] {
            let (status, body) = list(user, query.clone()).await?;
            assert_eq!(status, StatusCode::OK, "{query}: {body}");
            assert_eq!(titles(&body), expected, "{query}");
        }

        let too_many = vec![oldest.to_string(); MAX_INCLUDED_CONVERSATIONS + 1].join(",");
        for ids in ["not-an-id".to_string(), too_many] {
            let (status, body) = list(owner, format!("includeIds={ids}")).await?;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        }
        anyhow::Ok(())
    })
    .catch_unwind()
    .await;
    sql(
        &pool,
        "delete from projects where id in ($1,$2)",
        &[&space, &elsewhere],
    )
    .await?;
    sql(
        &pool,
        "delete from auth.users where id in ($1,$2)",
        &[&owner, &teammate],
    )
    .await?;
    outcome.unwrap_or_else(|panic| std::panic::resume_unwind(panic))
}
