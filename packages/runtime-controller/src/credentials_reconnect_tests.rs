//! Reconnect: an uploaded auth.json that names the ChatGPT sign-in it replaces
//! (`replacesCredentialId` on `POST /me/credentials/codex`). Studio used to
//! save the upload as a new connection and revoke the old one, which moved
//! the old one's agents to the default, cleared their backups and made a
//! second agent for the new one. The upload is now settled in the transaction
//! that saves it, as Sign in again is: of the same ChatGPT account it takes
//! the sign-in's place, with its default, its agents and their backups; of
//! another account, or of one that cannot be read, it is saved as a new
//! connection beside it; and a connection that is not the person's own live
//! ChatGPT sign-in is none to replace, so nothing is saved.
//!
//! Replace: an API key that takes another's place. It is saved and tested
//! before the old one goes, so it is a connection of its own by then, saved
//! with no agent (`makeAgent: false`). The revoke of the old key names it
//! (`replacementId` on `DELETE /me/credentials/:id`) and hands it the old
//! one's default, agents and backup entries. A plain revoke did that work
//! before, and moved the agents to the default with their backups cleared.

use axum::http::StatusCode;
use base64::engine::general_purpose::URL_SAFE_NO_PAD as BASE64URL;
use base64::Engine;
use futures_util::FutureExt;
use serde_json::{json, Value};
use tokio_postgres::types::Json as PgJson;
use uuid::Uuid;

use super::claude_material_tests::OAUTH_REFRESH;
use crate::claude_material::CLAUDE_CREDENTIAL_REFUSED_CODE;
use crate::config::PgPool;
use crate::device_auth::CREDENTIAL_REPLACE_UNKNOWN_CODE;
use crate::sign_in_room::{entries, SignIn};
use crate::tests::{
    build_app_config, build_test_state, call_router, ensure_test_user, require_origin_test_pool,
    sql, sql_one, test_origin_private_key, test_origin_public_key,
};

fn test_config() -> crate::AppConfig {
    let mut config = build_app_config(
        test_origin_private_key(),
        test_origin_public_key(),
        "credential-reconnect",
    );
    config.credential_keys = Some(
        crate::config::CredentialEncryptionKey::for_test("credential-reconnect-test-key").into(),
    );
    config
}

fn bearer_for(config: &crate::AppConfig, user_id: &Uuid) -> anyhow::Result<String> {
    crate::auth::issue_controller_token(config, user_id)
        .map(|issued| format!("Bearer {}", issued.token))
        .map_err(|(_, error)| anyhow::anyhow!(error.0.message))
}

/// An auth.json of the ChatGPT account `account_id` names, as Codex writes
/// one, in `tokens.account_id` (none: one that names no account).
fn auth_json_of(account_id: Option<&str>) -> Value {
    let mut tokens = json!({
        "access_token": "inert-codex-access",
        "refresh_token": "inert-codex-refresh",
    });
    if let Some(account_id) = account_id {
        tokens["account_id"] = json!(account_id);
    }
    json!({ "tokens": tokens })
}

/// An auth.json that names its ChatGPT account only in its ID token, in
/// OpenAI's `https://api.openai.com/auth` claim.
fn auth_json_with_id_token_of(account_id: &str) -> Value {
    let claims = json!({
        "sub": "inert-user",
        "https://api.openai.com/auth": { "chatgpt_account_id": account_id },
    });
    json!({
        "tokens": {
            "id_token": format!("e30.{}.inert", BASE64URL.encode(claims.to_string())),
            "access_token": "inert-codex-access",
            "refresh_token": "inert-codex-refresh",
        }
    })
}

/// `POST /me/credentials/codex` for the person behind `bearer`.
async fn upload(
    app: &axum::Router,
    bearer: &str,
    body: Value,
) -> anyhow::Result<(StatusCode, Value)> {
    call_router(
        app,
        Some(bearer),
        "POST",
        "/me/credentials/codex".to_string(),
        Some(body),
    )
    .await
}

/// Saves a connection for the person behind `bearer` and gives its id.
async fn connect(app: &axum::Router, bearer: &str, body: Value) -> anyhow::Result<Uuid> {
    let (status, created) = upload(app, bearer, body).await?;
    anyhow::ensure!(status == StatusCode::OK, "{status}: {created}");
    Ok(created["credentialId"]
        .as_str()
        .unwrap_or_default()
        .parse()?)
}

/// One more agent of `owner`'s on `credential`, by `handle`, with `backups`.
async fn agent_on(
    pool: &PgPool,
    owner: &Uuid,
    credential: &Uuid,
    handle: &str,
    backups: &[SignIn],
) -> anyhow::Result<Uuid> {
    let id = Uuid::new_v4();
    sql(
        pool,
        "insert into user_agents (
             id, user_id, credential_id, provider, handle, display_name, avatar_seed, backup_ais
         ) values ($1, $2, $3, 'openai', $4, $4, 'hatchling:5', $5)",
        &[&id, owner, credential, &handle, &PgJson(entries(backups))],
    )
    .await?;
    Ok(id)
}

/// The connection `agent` is on and its backups, as stored.
async fn ai_of(pool: &PgPool, agent: &Uuid) -> anyhow::Result<(Option<Uuid>, Value)> {
    let row = pool
        .get()
        .await?
        .query_one(
            "select credential_id, backup_ais from user_agents where id = $1",
            &[agent],
        )
        .await?;
    Ok((
        row.get("credential_id"),
        row.get::<_, PgJson<Value>>("backup_ais").0,
    ))
}

/// The handles of the person's agents that are not deleted, on a connection.
async fn agents_on(pool: &PgPool, credential: &Uuid) -> anyhow::Result<Vec<String>> {
    Ok(pool
        .get()
        .await?
        .query(
            "select handle from user_agents
             where credential_id = $1 and deleted_at is null order by handle",
            &[credential],
        )
        .await?
        .iter()
        .map(|row| row.get("handle"))
        .collect())
}

/// How many agents `owner` has, deleted or not.
async fn agents_of(pool: &PgPool, owner: &Uuid) -> anyhow::Result<i64> {
    sql_one(
        pool,
        "select count(*) from user_agents where user_id = $1",
        &[owner],
    )
    .await
}

/// How many connections `owner` has saved, revoked or not.
async fn connections_of(pool: &PgPool, owner: &Uuid) -> anyhow::Result<i64> {
    sql_one(
        pool,
        "select count(*) from user_credentials where user_id = $1",
        &[owner],
    )
    .await
}

/// The person's live connections as `GET /me/credentials` lists them, by id:
/// name and whether it is the default.
async fn live_connection(
    app: &axum::Router,
    bearer: &str,
    credential: &Uuid,
) -> anyhow::Result<Option<(Option<String>, bool)>> {
    let (status, listed) = call_router(
        app,
        Some(bearer),
        "GET",
        "/me/credentials".to_string(),
        None,
    )
    .await?;
    anyhow::ensure!(status == StatusCode::OK, "{status}: {listed}");
    Ok(listed
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default()
        .iter()
        .find(|item| item["id"] == json!(credential.to_string()) && item["revokedAt"].is_null())
        .map(|item| {
            (
                item["label"].as_str().map(str::to_string),
                item["isDefault"] == json!(true),
            )
        }))
}

async fn delete_users(pool: &PgPool, users: &[Uuid]) -> anyhow::Result<()> {
    let users = users.to_vec();
    sql(
        pool,
        "delete from user_agents where user_id = any($1)",
        &[&users],
    )
    .await?;
    sql(
        pool,
        "delete from user_credentials where user_id = any($1)",
        &[&users],
    )
    .await?;
    sql(pool, "delete from auth.users where id = any($1)", &[&users]).await?;
    Ok(())
}

#[tokio::test]
async fn an_upload_of_the_same_account_takes_the_sign_in_s_place_with_its_agents_and_backups(
) -> anyhow::Result<()> {
    let pool = require_origin_test_pool("credential reconnect in place").await?;
    let owner = Uuid::new_v4();

    let outcome = std::panic::AssertUnwindSafe(async {
        ensure_test_user(&pool, &owner).await?;
        let config = test_config();
        let bearer = bearer_for(&config, &owner)?;
        let app = super::router().with_state(build_test_state(pool.clone(), config));

        // "Work plan", the default, beside two other connections.
        let stale = connect(
            &app,
            &bearer,
            json!({
                "authJson": auth_json_of(Some("acct_work")),
                "label": "Work plan",
                "makeDefault": true,
            }),
        )
        .await?;
        let key = |label: &str| {
            json!({
                "authJson": { "OPENAI_API_KEY": "inert-api-key" },
                "provider": "openai",
                "label": label,
                "makeDefault": false,
            })
        };
        let other = connect(&app, &bearer, key("Other")).await?;
        let spare = connect(&app, &bearer, key("Spare")).await?;
        assert_eq!(agents_on(&pool, &stale).await?, vec!["work-plan"]);
        // An agent on it with a backup of its own, and one on another
        // connection that lists it second among its backups.
        let drafter = agent_on(
            &pool,
            &owner,
            &stale,
            "drafter",
            &[SignIn::Credential(other)],
        )
        .await?;
        let reviewer = agent_on(
            &pool,
            &owner,
            &other,
            "reviewer",
            &[SignIn::Credential(spare), SignIn::Credential(stale)],
        )
        .await?;
        let agents = agents_of(&pool, &owner).await?;

        // Reconnect: a fresh auth.json of the same account, which names it.
        // The default stays where it was, whatever the upload asks for.
        let (status, reconnected) = upload(
            &app,
            &bearer,
            json!({
                "authJson": auth_json_of(Some("acct_work")),
                "label": "Work plan",
                "makeDefault": false,
                "replacesCredentialId": stale.to_string(),
            }),
        )
        .await?;
        assert_eq!(status, StatusCode::OK, "{reconnected}");
        assert_eq!(reconnected["replaced"], json!(true), "{reconnected}");
        assert_eq!(reconnected["reason"], Value::Null, "{reconnected}");
        assert_eq!(reconnected["isDefault"], json!(true), "{reconnected}");
        // No agent was made for it.
        assert_eq!(reconnected["agentId"], Value::Null, "{reconnected}");
        assert_eq!(reconnected["agentHandle"], Value::Null, "{reconnected}");
        let fresh: Uuid = reconnected["credentialId"]
            .as_str()
            .unwrap_or_default()
            .parse()?;
        assert_ne!(fresh, stale);

        // One "Work plan", the default, and the old one is retired as a
        // revoke retires one.
        assert_eq!(
            live_connection(&app, &bearer, &fresh).await?,
            Some((Some("Work plan".to_string()), true))
        );
        assert_eq!(live_connection(&app, &bearer, &stale).await?, None);
        let retired = pool
            .get()
            .await?
            .query_one(
                "select revoked_at is not null as revoked, is_default
                 from user_credentials where id = $1",
                &[&stale],
            )
            .await?;
        assert!(retired.get::<_, bool>("revoked"));
        assert!(!retired.get::<_, bool>("is_default"));

        // Its agents go on with the new one, and with their backups.
        assert_eq!(
            agents_on(&pool, &fresh).await?,
            vec!["drafter", "work-plan"]
        );
        assert_eq!(agents_on(&pool, &stale).await?, Vec::<String>::new());
        assert_eq!(agents_of(&pool, &owner).await?, agents);
        assert_eq!(
            ai_of(&pool, &drafter).await?,
            (Some(fresh), entries(&[SignIn::Credential(other)]))
        );
        // And an entry that named the old one names the new one, where it stood.
        assert_eq!(
            ai_of(&pool, &reviewer).await?,
            (
                Some(other),
                entries(&[SignIn::Credential(spare), SignIn::Credential(fresh)])
            )
        );

        // A sign-in that was not the default does not become it by being
        // reconnected, whatever the upload asks for.
        let side = connect(
            &app,
            &bearer,
            json!({
                "authJson": auth_json_of(Some("acct_side")),
                "label": "Side plan",
                "makeDefault": false,
            }),
        )
        .await?;
        let (status, reconnected) = upload(
            &app,
            &bearer,
            json!({
                "authJson": auth_json_of(Some("acct_side")),
                "label": "Side plan",
                "makeDefault": true,
                "replacesCredentialId": side.to_string(),
            }),
        )
        .await?;
        assert_eq!(status, StatusCode::OK, "{reconnected}");
        assert_eq!(reconnected["replaced"], json!(true), "{reconnected}");
        assert_eq!(reconnected["isDefault"], json!(false), "{reconnected}");
        assert_eq!(
            live_connection(&app, &bearer, &fresh).await?,
            Some((Some("Work plan".to_string()), true))
        );
        Ok::<(), anyhow::Error>(())
    })
    .catch_unwind()
    .await;

    let cleanup = delete_users(&pool, &[owner]).await;
    match outcome {
        Ok(result) => result.and(cleanup),
        Err(panic) => std::panic::resume_unwind(panic),
    }
}

#[tokio::test]
async fn a_reconnected_sign_in_keeps_the_name_it_is_given_or_the_old_one_s() -> anyhow::Result<()> {
    let pool = require_origin_test_pool("credential reconnect names").await?;
    let owner = Uuid::new_v4();

    let outcome = std::panic::AssertUnwindSafe(async {
        ensure_test_user(&pool, &owner).await?;
        let config = test_config();
        let bearer = bearer_for(&config, &owner)?;
        let app = super::router().with_state(build_test_state(pool.clone(), config));
        let reconnect = |replaces: Uuid, auth_json: Value, label: Option<&'static str>| {
            let app = app.clone();
            let bearer = bearer.clone();
            async move {
                let mut body = json!({
                    "authJson": auth_json,
                    "replacesCredentialId": replaces.to_string(),
                });
                if let Some(label) = label {
                    body["label"] = json!(label);
                }
                let (status, reconnected) = upload(&app, &bearer, body).await?;
                anyhow::ensure!(status == StatusCode::OK, "{status}: {reconnected}");
                anyhow::ensure!(reconnected["replaced"] == json!(true), "{reconnected}");
                anyhow::Ok(
                    reconnected["credentialId"]
                        .as_str()
                        .unwrap_or_default()
                        .parse::<Uuid>()?,
                )
            }
        };

        let first = connect(
            &app,
            &bearer,
            json!({ "authJson": auth_json_of(Some("acct_work")), "label": "Work plan" }),
        )
        .await?;
        // With no name, it keeps the old one's, as Sign in again does. Its
        // account is read from its ID token when its tokens name none.
        let second = reconnect(first, auth_json_with_id_token_of("acct_work"), None).await?;
        assert_eq!(
            live_connection(&app, &bearer, &second)
                .await?
                .map(|it| it.0),
            Some(Some("Work plan".to_string()))
        );
        // A name the person gives wins. The old one's account is read from
        // its own saved auth.json, since its metadata names none.
        let third = reconnect(second, auth_json_of(Some("acct_work")), Some("Team plan")).await?;
        assert_eq!(
            live_connection(&app, &bearer, &third).await?.map(|it| it.0),
            Some(Some("Team plan".to_string()))
        );
        // A name saved before the rules, which they refuse, stops no
        // reconnect: Studio sends the upload's own name in its place, and
        // with none the sign-in takes the numbered default, as Sign in again
        // gives it.
        let saved_before_the_rules = |credential: Uuid| {
            let pool = pool.clone();
            async move {
                sql(
                    &pool,
                    "update user_credentials set label = 'ann@example.com' where id = $1",
                    &[&credential],
                )
                .await
            }
        };
        saved_before_the_rules(third).await?;
        let fourth = reconnect(
            third,
            auth_json_of(Some("acct_work")),
            Some("Browser upload"),
        )
        .await?;
        assert_eq!(
            live_connection(&app, &bearer, &fourth)
                .await?
                .map(|it| it.0),
            Some(Some("Browser upload".to_string()))
        );
        saved_before_the_rules(fourth).await?;
        let fifth = reconnect(fourth, auth_json_of(Some("acct_work")), None).await?;
        assert_eq!(
            live_connection(&app, &bearer, &fifth).await?.map(|it| it.0),
            Some(Some("ChatGPT".to_string()))
        );
        // The agent made for the first one is still the only one.
        assert_eq!(agents_on(&pool, &fifth).await?, vec!["work-plan"]);
        assert_eq!(agents_of(&pool, &owner).await?, 1);
        Ok::<(), anyhow::Error>(())
    })
    .catch_unwind()
    .await;

    let cleanup = delete_users(&pool, &[owner]).await;
    match outcome {
        Ok(result) => result.and(cleanup),
        Err(panic) => std::panic::resume_unwind(panic),
    }
}

#[tokio::test]
async fn an_upload_of_another_or_an_unreadable_account_is_saved_beside_the_sign_in(
) -> anyhow::Result<()> {
    let pool = require_origin_test_pool("credential reconnect of another account").await?;
    let owner = Uuid::new_v4();

    let outcome = std::panic::AssertUnwindSafe(async {
        ensure_test_user(&pool, &owner).await?;
        let config = test_config();
        let bearer = bearer_for(&config, &owner)?;
        let app = super::router().with_state(build_test_state(pool.clone(), config));

        let stale = connect(
            &app,
            &bearer,
            json!({
                "authJson": auth_json_of(Some("acct_work")),
                "label": "Work plan",
                "makeDefault": true,
            }),
        )
        .await?;
        let other = connect(
            &app,
            &bearer,
            json!({
                "authJson": { "OPENAI_API_KEY": "inert-api-key" },
                "provider": "openai",
                "label": "Other",
                "makeDefault": false,
            }),
        )
        .await?;
        let drafter = agent_on(
            &pool,
            &owner,
            &stale,
            "drafter",
            &[SignIn::Credential(other)],
        )
        .await?;

        // Each is saved as a new connection with the name it was given and an
        // agent of its own, and says why it replaced nothing.
        for (what, auth_json, kind, reason) in [
            (
                "another account",
                auth_json_of(Some("acct_personal")),
                "codex_auth_json",
                "different_account",
            ),
            (
                "an account in its ID token alone, and another",
                auth_json_with_id_token_of("acct_personal"),
                "codex_auth_json",
                "different_account",
            ),
            (
                "no account",
                auth_json_of(None),
                "codex_auth_json",
                "account_unknown",
            ),
            // An API key is of no ChatGPT account, whatever its file says.
            (
                "an API key",
                json!({
                    "OPENAI_API_KEY": "inert-api-key",
                    "tokens": { "account_id": "acct_work" },
                }),
                "openai_api_key",
                "account_unknown",
            ),
        ] {
            let agents = agents_of(&pool, &owner).await?;
            let (status, saved) = upload(
                &app,
                &bearer,
                json!({
                    "authJson": auth_json,
                    "label": "Work plan",
                    "makeDefault": false,
                    "replacesCredentialId": stale.to_string(),
                }),
            )
            .await?;
            assert_eq!(status, StatusCode::OK, "{what}: {saved}");
            assert_eq!(saved["replaced"], json!(false), "{what}: {saved}");
            assert_eq!(saved["reason"], json!(reason), "{what}: {saved}");
            assert_eq!(saved["kind"], json!(kind), "{what}: {saved}");
            assert_eq!(saved["isDefault"], json!(false), "{what}: {saved}");
            assert!(saved["agentId"].is_string(), "{what}: {saved}");
            let beside: Uuid = saved["credentialId"].as_str().unwrap_or_default().parse()?;
            assert_eq!(
                live_connection(&app, &bearer, &beside).await?,
                Some((Some("Work plan".to_string()), false)),
                "{what}"
            );
            assert_eq!(agents_of(&pool, &owner).await?, agents + 1, "{what}");

            // The old one stays as it was: the default, with its agents and
            // their backups.
            assert_eq!(
                live_connection(&app, &bearer, &stale).await?,
                Some((Some("Work plan".to_string()), true)),
                "{what}"
            );
            assert_eq!(
                agents_on(&pool, &stale).await?,
                vec!["drafter", "work-plan"],
                "{what}"
            );
            assert_eq!(
                ai_of(&pool, &drafter).await?,
                (Some(stale), entries(&[SignIn::Credential(other)])),
                "{what}"
            );
        }

        // A sign-in whose own account cannot be read is never taken for the
        // upload's either.
        let unreadable = connect(
            &app,
            &bearer,
            json!({ "authJson": auth_json_of(None), "label": "Unreadable", "makeDefault": false }),
        )
        .await?;
        let (status, saved) = upload(
            &app,
            &bearer,
            json!({
                "authJson": auth_json_of(Some("acct_work")),
                "label": "Unreadable",
                "makeDefault": false,
                "replacesCredentialId": unreadable.to_string(),
            }),
        )
        .await?;
        assert_eq!(status, StatusCode::OK, "{saved}");
        assert_eq!(saved["replaced"], json!(false), "{saved}");
        assert_eq!(saved["reason"], json!("account_unknown"), "{saved}");
        assert!(live_connection(&app, &bearer, &unreadable).await?.is_some());
        Ok::<(), anyhow::Error>(())
    })
    .catch_unwind()
    .await;

    let cleanup = delete_users(&pool, &[owner]).await;
    match outcome {
        Ok(result) => result.and(cleanup),
        Err(panic) => std::panic::resume_unwind(panic),
    }
}

#[tokio::test]
async fn an_upload_replaces_only_a_live_chatgpt_sign_in_of_the_person() -> anyhow::Result<()> {
    let pool = require_origin_test_pool("credential reconnect refusals").await?;
    let owner = Uuid::new_v4();
    let teammate = Uuid::new_v4();

    let outcome = std::panic::AssertUnwindSafe(async {
        ensure_test_user(&pool, &owner).await?;
        ensure_test_user(&pool, &teammate).await?;
        let config = test_config();
        let bearer = bearer_for(&config, &owner)?;
        let teammate_bearer = bearer_for(&config, &teammate)?;
        let app = super::router().with_state(build_test_state(pool.clone(), config));

        let chatgpt_login =
            |label: &str| json!({ "authJson": auth_json_of(Some("acct_work")), "label": label });
        let live = connect(&app, &bearer, chatgpt_login("Work plan")).await?;
        let api_key = connect(
            &app,
            &bearer,
            json!({
                "authJson": { "OPENAI_API_KEY": "inert-api-key" },
                "provider": "openai",
                "label": "OpenAI",
            }),
        )
        .await?;
        let revoked = connect(&app, &bearer, chatgpt_login("Removed")).await?;
        let (status, _) = call_router(
            &app,
            Some(&bearer),
            "DELETE",
            format!("/me/credentials/{revoked}"),
            None,
        )
        .await?;
        assert_eq!(status, StatusCode::OK);
        // A teammate's sign-in of the very same ChatGPT account.
        let teammates = connect(&app, &teammate_bearer, chatgpt_login("Work plan")).await?;

        let connections = connections_of(&pool, &owner).await?;
        let agents = agents_of(&pool, &owner).await?;
        for refused in [
            json!(api_key.to_string()),
            json!(revoked.to_string()),
            json!(teammates.to_string()),
            json!(crate::config::managed_ai_credential_id().to_string()),
            json!(Uuid::new_v4().to_string()),
            json!("not-a-uuid"),
            json!(""),
        ] {
            let (status, body) = upload(
                &app,
                &bearer,
                json!({
                    "authJson": auth_json_of(Some("acct_work")),
                    "label": "Work plan",
                    "replacesCredentialId": refused,
                }),
            )
            .await?;
            assert_eq!(
                status,
                StatusCode::UNPROCESSABLE_ENTITY,
                "{refused}: {body}"
            );
            assert_eq!(
                body["code"],
                json!(CREDENTIAL_REPLACE_UNKNOWN_CODE),
                "{refused}"
            );
        }
        // The credential guard still comes first: a Claude sign-in that names
        // a sign-in to replace is refused as any upload of one is.
        let (status, body) = upload(
            &app,
            &bearer,
            json!({
                "authJson": {
                    "tokens": {
                        "access_token": "inert-codex-access",
                        "account_id": "acct_work",
                        "refresh_token": OAUTH_REFRESH,
                    }
                },
                "label": "Work plan",
                "replacesCredentialId": live.to_string(),
            }),
        )
        .await?;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(
            body["code"],
            json!(CLAUDE_CREDENTIAL_REFUSED_CODE),
            "{body}"
        );
        // No refused upload was saved, and nobody's connection or agent moved.
        assert_eq!(connections_of(&pool, &owner).await?, connections);
        assert_eq!(agents_of(&pool, &owner).await?, agents);
        assert_eq!(agents_on(&pool, &teammates).await?, vec!["work-plan"]);
        assert!(live_connection(&app, &teammate_bearer, &teammates)
            .await?
            .is_some());
        assert!(live_connection(&app, &bearer, &live).await?.is_some());
        assert!(live_connection(&app, &bearer, &api_key).await?.is_some());

        // An upload that names nothing to replace adds a connection with an
        // agent of its own, as before, and says nothing of a replacement.
        for body in [
            chatgpt_login("Second plan"),
            json!({
                "authJson": auth_json_of(Some("acct_work")),
                "label": "Third plan",
                "replacesCredentialId": null,
            }),
        ] {
            let (status, added) = upload(&app, &bearer, body).await?;
            assert_eq!(status, StatusCode::OK, "{added}");
            assert!(added["agentId"].is_string(), "{added}");
            assert!(added.get("replaced").is_none(), "{added}");
            assert!(added.get("reason").is_none(), "{added}");
        }
        assert_eq!(connections_of(&pool, &owner).await?, connections + 2);
        assert!(live_connection(&app, &bearer, &live).await?.is_some());
        Ok::<(), anyhow::Error>(())
    })
    .catch_unwind()
    .await;

    let cleanup = delete_users(&pool, &[owner, teammate]).await;
    match outcome {
        Ok(result) => result.and(cleanup),
        Err(panic) => std::panic::resume_unwind(panic),
    }
}

/// An API key of `provider`'s named `label`, to save as a connection.
fn api_key(label: &str, provider: &str) -> Value {
    json!({
        "authJson": { "OPENAI_API_KEY": "inert-api-key" },
        "provider": provider,
        "label": label,
        "makeDefault": false,
    })
}

/// `DELETE /me/credentials/:id`, naming `replacement` when there is one.
async fn revoke(
    app: &axum::Router,
    bearer: &str,
    credential: &Uuid,
    replacement: Option<&str>,
) -> anyhow::Result<(StatusCode, Value)> {
    let query = replacement
        .map(|id| format!("?replacementId={id}"))
        .unwrap_or_default();
    call_router(
        app,
        Some(bearer),
        "DELETE",
        format!("/me/credentials/{credential}{query}"),
        None,
    )
    .await
}

#[tokio::test]
async fn a_revoked_key_hands_its_agents_backups_and_default_to_the_key_that_replaces_it(
) -> anyhow::Result<()> {
    let pool = require_origin_test_pool("credential replace").await?;
    let owner = Uuid::new_v4();

    let outcome = std::panic::AssertUnwindSafe(async {
        ensure_test_user(&pool, &owner).await?;
        let config = test_config();
        let bearer = bearer_for(&config, &owner)?;
        let app = super::router().with_state(build_test_state(pool.clone(), config));

        let mut first = api_key("Work key", "openai");
        first["makeDefault"] = json!(true);
        let old = connect(&app, &bearer, first).await?;
        let other = connect(&app, &bearer, api_key("Other", "openai")).await?;
        let spare = connect(&app, &bearer, api_key("Spare", "openai")).await?;
        let drafter =
            agent_on(&pool, &owner, &old, "drafter", &[SignIn::Credential(other)]).await?;
        let reviewer = agent_on(
            &pool,
            &owner,
            &other,
            "reviewer",
            &[SignIn::Credential(spare), SignIn::Credential(old)],
        )
        .await?;
        let agents = agents_of(&pool, &owner).await?;

        // The new key, which is not tested yet: beside the old one, not the
        // default, and with no agent of its own.
        let mut fresh = api_key("Work key", "openai");
        fresh["makeAgent"] = json!(false);
        let (status, saved) = upload(&app, &bearer, fresh).await?;
        assert_eq!(status, StatusCode::OK, "{saved}");
        assert_eq!(saved["agentId"], Value::Null, "{saved}");
        assert_eq!(saved["isDefault"], json!(false), "{saved}");
        let fresh: Uuid = saved["credentialId"].as_str().unwrap_or_default().parse()?;
        assert_eq!(agents_of(&pool, &owner).await?, agents);
        assert_eq!(
            agents_on(&pool, &old).await?,
            vec!["drafter".to_string(), "work-key".to_string()]
        );

        let (status, answer) = revoke(&app, &bearer, &old, Some(&fresh.to_string())).await?;
        assert_eq!(status, StatusCode::OK, "{answer}");
        assert_eq!(answer, json!({ "ok": true, "replaced": true }));

        assert_eq!(live_connection(&app, &bearer, &old).await?, None);
        assert_eq!(
            live_connection(&app, &bearer, &fresh).await?,
            Some((Some("Work key".to_string()), true))
        );
        assert_eq!(
            agents_on(&pool, &fresh).await?,
            vec!["drafter".to_string(), "work-key".to_string()]
        );
        assert_eq!(agents_of(&pool, &owner).await?, agents);
        assert_eq!(
            ai_of(&pool, &drafter).await?,
            (Some(fresh), entries(&[SignIn::Credential(other)]))
        );
        assert_eq!(
            ai_of(&pool, &reviewer).await?,
            (
                Some(other),
                entries(&[SignIn::Credential(spare), SignIn::Credential(fresh)])
            )
        );

        // One that is not the default takes no default with it, and a revoke
        // that names nothing answers and clears as it always did.
        let mut next = api_key("Other", "openai");
        next["makeAgent"] = json!(false);
        let next = connect(&app, &bearer, next).await?;
        let (status, answer) = revoke(&app, &bearer, &other, Some(&next.to_string())).await?;
        assert_eq!(status, StatusCode::OK, "{answer}");
        assert_eq!(
            live_connection(&app, &bearer, &next).await?,
            Some((Some("Other".to_string()), false))
        );
        let (status, answer) = revoke(&app, &bearer, &fresh, None).await?;
        assert_eq!(status, StatusCode::OK, "{answer}");
        assert_eq!(answer, json!({ "ok": true }));
        assert_eq!(ai_of(&pool, &drafter).await?, (None, json!([])));
        Ok::<(), anyhow::Error>(())
    })
    .catch_unwind()
    .await;

    let cleanup = delete_users(&pool, &[owner]).await;
    match outcome {
        Ok(result) => result.and(cleanup),
        Err(panic) => std::panic::resume_unwind(panic),
    }
}

#[tokio::test]
async fn a_key_is_replaced_only_by_another_live_one_of_the_person_and_the_same_provider(
) -> anyhow::Result<()> {
    let pool = require_origin_test_pool("credential replace refusals").await?;
    let owner = Uuid::new_v4();
    let stranger = Uuid::new_v4();

    let outcome = std::panic::AssertUnwindSafe(async {
        ensure_test_user(&pool, &owner).await?;
        ensure_test_user(&pool, &stranger).await?;
        let config = test_config();
        let bearer = bearer_for(&config, &owner)?;
        let strangers = bearer_for(&config, &stranger)?;
        let app = super::router().with_state(build_test_state(pool.clone(), config));

        let mut first = api_key("Work key", "openai");
        first["makeDefault"] = json!(true);
        let key = connect(&app, &bearer, first).await?;
        let drafter = agent_on(&pool, &owner, &key, "drafter", &[]).await?;

        let gone = connect(&app, &bearer, api_key("Gone", "openai")).await?;
        let (status, answer) = revoke(&app, &bearer, &gone, None).await?;
        assert_eq!(status, StatusCode::OK, "{answer}");
        let gemini = connect(&app, &bearer, api_key("Gemini", "gemini")).await?;
        let chatgpt = connect(
            &app,
            &bearer,
            json!({
                "authJson": auth_json_of(Some("acct_work")),
                "label": "ChatGPT",
                "makeDefault": false,
            }),
        )
        .await?;
        let theirs = connect(&app, &strangers, api_key("Theirs", "openai")).await?;

        for (replacement, why) in [
            (key.to_string(), "itself"),
            (gone.to_string(), "a revoked one"),
            (gemini.to_string(), "another provider's"),
            (chatgpt.to_string(), "a ChatGPT sign-in"),
            (theirs.to_string(), "another person's"),
            (Uuid::new_v4().to_string(), "an unknown one"),
            (
                crate::config::managed_ai_credential_id().to_string(),
                "Instafy AI's own",
            ),
            ("not-an-id".to_string(), "no id"),
        ] {
            let (status, answer) = revoke(&app, &bearer, &key, Some(&replacement)).await?;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{why}: {answer}");
            // Nothing moved, and the key is as it was.
            assert_eq!(
                live_connection(&app, &bearer, &key).await?,
                Some((Some("Work key".to_string()), true)),
                "{why}"
            );
            assert_eq!(ai_of(&pool, &drafter).await?.0, Some(key), "{why}");
        }

        // A key of another person's, or one already revoked, is not there to
        // replace, whoever asks.
        for (bearer, credential) in [(&strangers, &key), (&bearer, &gone)] {
            let (status, answer) = revoke(&app, bearer, credential, Some(&key.to_string())).await?;
            assert_eq!(status, StatusCode::NOT_FOUND, "{answer}");
        }
        assert_eq!(
            live_connection(&app, &strangers, &theirs).await?,
            Some((Some("Theirs".to_string()), false))
        );
        Ok::<(), anyhow::Error>(())
    })
    .catch_unwind()
    .await;

    let cleanup = delete_users(&pool, &[owner, stranger]).await;
    match outcome {
        Ok(result) => result.and(cleanup),
        Err(panic) => std::panic::resume_unwind(panic),
    }
}
