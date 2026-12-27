use std::convert::Infallible;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use axum::body::Body;
use axum::http::{header::AUTHORIZATION, Request, StatusCode};
use axum::Router;
use serde_json::{json, Value as JsonValue};
use tower::ServiceExt;
use uuid::Uuid;

use crate::config::{AppConfig, PgPool};
use crate::tests::{
    build_app_config, build_test_state, call_router, ensure_test_user, eventually,
    require_origin_test_pool, sql, sql_one, test_origin_private_key, test_origin_public_key,
};

fn config() -> AppConfig {
    build_app_config(
        test_origin_private_key(),
        test_origin_public_key(),
        "my-profile-test",
    )
}

fn sign_in(config: &AppConfig, person: &Uuid) -> anyhow::Result<String> {
    crate::auth::issue_controller_token(config, person)
        .map(|issued| format!("Bearer {}", issued.token))
        .map_err(|(status, error)| anyhow::anyhow!("{status}: {}", error.0.message))
}

/// A signed-in person who has no profile yet.
struct Person {
    pool: PgPool,
    app: Router,
    id: Uuid,
    token: String,
}

impl Person {
    async fn sign_up(test: &str, metadata: JsonValue) -> anyhow::Result<Self> {
        let pool = require_origin_test_pool(test).await?;
        let id = Uuid::new_v4();
        ensure_test_user(&pool, &id).await?;
        let config = config();
        let person = Self {
            token: sign_in(&config, &id)?,
            app: super::router().with_state(build_test_state(pool.clone(), config)),
            pool,
            id,
        };
        person.provider_says(metadata).await?;
        Ok(person)
    }

    /// What the sign-in provider tells about the person.
    async fn provider_says(&self, metadata: JsonValue) -> anyhow::Result<()> {
        let update = "update auth.users set raw_user_meta_data = $2 where id = $1";
        sql(&self.pool, update, &[&self.id, &metadata]).await?;
        Ok(())
    }

    async fn profile(&self) -> anyhow::Result<JsonValue> {
        let path = "/me/profile".to_string();
        let (status, body) = call_router(&self.app, Some(&self.token), "GET", path, None).await?;
        anyhow::ensure!(status == StatusCode::OK, "{status}: {body}");
        assert_eq!(body["userId"], self.id.to_string());
        Ok(json!([body["displayName"], body["avatarUrl"], body["bio"]]))
    }

    async fn save(&self, profile: JsonValue) -> anyhow::Result<(StatusCode, JsonValue)> {
        let path = "/me/profile".to_string();
        call_router(&self.app, Some(&self.token), "PUT", path, Some(profile)).await
    }

    async fn leave(self) -> anyhow::Result<()> {
        let delete = "delete from auth.users where id = $1";
        sql(&self.pool, delete, &[&self.id]).await?;
        Ok(())
    }
}

#[tokio::test]
async fn the_first_read_makes_the_profile_and_later_ones_keep_it() -> anyhow::Result<()> {
    let photo = "https://example.invalid/alex.png";
    let person = Person::sign_up(
        "a first read of a person's own profile",
        json!({"full_name": "  Alex   Teammate ", "avatar_url": photo}),
    )
    .await?;
    assert_eq!(
        person.profile().await?,
        json!(["Alex Teammate", photo, null])
    );

    // Neither a change at the provider nor a field that the person cleared
    // brings the provider's name or picture back.
    person
        .provider_says(json!({"full_name": "Renamed"}))
        .await?;
    assert_eq!(
        person.profile().await?,
        json!(["Alex Teammate", photo, null])
    );
    let empty = json!({"displayName": null, "avatarUrl": null, "bio": null});
    assert_eq!(person.save(empty.clone()).await?.0, StatusCode::NO_CONTENT);
    assert_eq!(person.profile().await?, json!([null, null, null]));

    // A sign-in outlives its account until it expires, and is of no use then.
    let left = "delete from auth.users where id = $1";
    sql(&person.pool, left, &[&person.id]).await?;
    assert_eq!(person.save(empty).await?.0, StatusCode::UNAUTHORIZED);
    let refused = person
        .profile()
        .await
        .expect_err("a profile without an account");
    assert!(refused.to_string().starts_with("401"), "{refused}");
    Ok(())
}

#[tokio::test]
async fn a_sign_in_that_cannot_be_read_makes_no_profile() -> anyhow::Result<()> {
    let deep = (0..200).fold(json!([]), |inner, _| json!([inner]));
    let person = Person::sign_up(
        "a first read of a person's own profile with data that can't be read",
        json!({"full_name": "Alex", "deep": deep}),
    )
    .await?;
    let refused = person
        .profile()
        .await
        .expect_err("a profile without the name");
    assert!(refused.to_string().starts_with("500"), "{refused}");
    // The error's own text says only which column it was.
    assert!(refused.to_string().contains("recursion limit"), "{refused}");

    // The person can still save one.
    let chosen = json!({"displayName": "Alex", "avatarUrl": null, "bio": null});
    assert_eq!(person.save(chosen).await?.0, StatusCode::NO_CONTENT);
    assert_eq!(person.profile().await?, json!(["Alex", null, null]));
    person.leave().await
}

#[tokio::test]
async fn a_first_read_keeps_what_another_tab_saves_meanwhile() -> anyhow::Result<()> {
    let person = Person::sign_up(
        "a first read of a person's own profile next to a save",
        json!({"full_name": "Name at the provider"}),
    )
    .await?;
    let mut connection = person.pool.get().await?;
    let other_tab = connection.transaction().await?;
    let insert = "insert into profiles (user_id, full_name) values ($1, 'Chosen name')";
    other_tab.execute(insert, &[&person.id]).await?;
    let backend: i32 = other_tab
        .query_one("select pg_backend_pid()", &[])
        .await?
        .get(0);
    let (profile, ()) = tokio::try_join!(person.profile(), async {
        // The read found no profile, and what it makes waits for this save.
        eventually("the read to wait for the save", || async {
            let waiting = "select exists(select 1 from pg_stat_activity
                                          where $1 = any(pg_blocking_pids(pid)))";
            let waits: bool = sql_one(&person.pool, waiting, &[&backend]).await?;
            Ok(waits.then_some(()))
        })
        .await?;
        Ok(other_tab.commit().await?)
    })?;
    assert_eq!(profile, json!(["Chosen name", null, null]));
    drop(connection);
    person.leave().await
}

#[tokio::test]
async fn a_save_replaces_the_persons_three_fields_and_nothing_else() -> anyhow::Result<()> {
    let person = Person::sign_up("a save of a person's own profile", json!({})).await?;
    let teammate = Uuid::new_v4();
    let team = Uuid::new_v4();
    ensure_test_user(&person.pool, &teammate).await?;
    let create = "insert into organizations (id, slug, name) values ($1, $2, 'Profile test')";
    sql(&person.pool, create, &[&team, &format!("profile-{team}")]).await?;
    for id in [&person.id, &teammate] {
        let insert = "insert into profiles (user_id, full_name, bio, default_org_id)
                      values ($1, 'Before', 'Before', $2)";
        sql(&person.pool, insert, &[id, &team]).await?;
    }

    // A photo of 3 MB, larger than what a route takes without a limit of its own.
    let photo = format!("data:image/png;base64,{}", "A".repeat(3 * 1024 * 1024));
    let bio = char::from_u32(0x1F6E0)
        .expect("a character")
        .to_string()
        .repeat(500);
    let saved = json!({"displayName": "Alex", "avatarUrl": photo, "bio": bio});
    assert_eq!(person.save(saved).await?.0, StatusCode::NO_CONTENT);
    assert!(person.profile().await? == json!(["Alex", photo, bio]));

    // One that a check refuses leaves the profile as it was.
    let refused = [
        json!({"displayName": "Other", "avatarUrl": null}),
        json!({"displayName": "Other", "avatarUrl": null, "bio": "x".repeat(501)}),
        json!({"displayName": "Oth\0er", "avatarUrl": null, "bio": null}),
        json!({"displayName": 7, "avatarUrl": null, "bio": null}),
    ];
    for profile in refused {
        let (status, body) = person.save(profile).await?;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    }
    assert!(person.profile().await? == json!(["Alex", photo, bio]));

    let kept = "select count(*) from profiles
                 where default_org_id = $1 and (user_id = $2 or (full_name, bio) = ('Before', 'Before'))";
    let kept: i64 = sql_one(&person.pool, kept, &[&team, &person.id]).await?;
    assert_eq!(kept, 2, "the save reached another field or another person");

    sql(
        &person.pool,
        "delete from auth.users where id = $1",
        &[&teammate],
    )
    .await?;
    sql(
        &person.pool,
        "delete from organizations where id = $1",
        &[&team],
    )
    .await?;
    person.leave().await
}

/// Nothing listens on port 1: a request that got as far as the database would
/// fail with a 5xx.
fn app_without_a_database(config: AppConfig) -> Router {
    let manager = bb8_postgres::PostgresConnectionManager::new_from_stringlike(
        "postgresql://ignored:ignored@127.0.0.1:1/postgres",
        crate::config::database_tls(),
    )
    .expect("connection manager");
    let pool = bb8::Pool::builder().max_size(1).build_unchecked(manager);
    super::router().with_state(build_test_state(pool, config))
}

#[tokio::test]
async fn only_the_persons_own_sign_in_reaches_a_profile() -> anyhow::Result<()> {
    let config = config();
    let runtime = Uuid::new_v4().to_string();
    let scoped = crate::tokens::mint_scoped_token(
        &config,
        crate::tokens::ScopedTokenRequest {
            audience: runtime.clone(),
            subject: Uuid::new_v4().to_string(),
            project_id: Uuid::new_v4().to_string(),
            origin_id: None,
            runtime_id: Some(runtime),
            protocol: None,
            scopes: vec!["git.read".to_string()],
            lease_id: None,
            run_id: None,
            prefer_runtime: None,
            ttl_seconds: Some(600),
        },
    )
    .map_err(|(status, error)| anyhow::anyhow!("{status}: {}", error.0.message))?;
    let app = app_without_a_database(config);
    let scoped = format!("Bearer {}", scoped.token);
    for token in [
        None,
        Some("Bearer service-role-token"),
        Some(scoped.as_str()),
    ] {
        for (method, body) in [("GET", None), ("PUT", Some(json!("not a profile")))] {
            let path = "/me/profile".to_string();
            let (status, answer) = call_router(&app, token, method, path, body).await?;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "{method}: {answer}");
        }
    }
    Ok(())
}

#[tokio::test]
async fn a_profile_that_is_too_large_is_refused_as_such() -> anyhow::Result<()> {
    let config = config();
    let token = sign_in(&config, &Uuid::new_v4())?;
    let app = app_without_a_database(config);
    let photo = "A".repeat(super::MAX_PROFILE_BYTES);
    let profile = json!({"displayName": null, "avatarUrl": photo, "bio": null});
    let path = "/me/profile".to_string();
    let (status, body) = call_router(&app, Some(&token), "PUT", path, Some(profile)).await?;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE, "{body}");
    Ok(())
}

#[tokio::test]
async fn a_person_who_keeps_saving_is_refused_before_the_body_is_read() -> anyhow::Result<()> {
    let config = config();
    let person = sign_in(&config, &Uuid::new_v4())?;
    let teammate = sign_in(&config, &Uuid::new_v4())?;
    let app = app_without_a_database(config);
    // The answer to a save, and whether the server read its body. The body is
    // no profile, so that a save that is let through needs no database.
    let save = |token: String| {
        let app = app.clone();
        async move {
            let read = Arc::new(AtomicBool::new(false));
            let reading = read.clone();
            let body = Body::from_stream(futures_util::stream::once(async move {
                reading.store(true, Ordering::SeqCst);
                Ok::<_, Infallible>("not a profile")
            }));
            let request = Request::put("/me/profile").header(AUTHORIZATION, token);
            let response = app.oneshot(request.body(body)?).await?;
            anyhow::Ok((response.status(), read.load(Ordering::SeqCst)))
        }
    };
    for _ in 0..super::PROFILE_SAVES_PER_MINUTE {
        assert_eq!(save(person.clone()).await?, (StatusCode::BAD_REQUEST, true));
    }
    assert_eq!(save(person).await?, (StatusCode::TOO_MANY_REQUESTS, false));
    // The limit is each person's own.
    assert_eq!(save(teammate).await?, (StatusCode::BAD_REQUEST, true));
    Ok(())
}
