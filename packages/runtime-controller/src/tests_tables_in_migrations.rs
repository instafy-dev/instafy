//! Five tables that controllers made at run time, until the migrations
//! 20261225153200 to 20261225153208 took them over. Both ways make the same
//! tables; a controller on a migrated database needs no right to change its
//! schema; and for one release a controller that starts before its migrations
//! ran still makes them.

use anyhow::Context;
use axum::http::StatusCode;
use bb8_postgres::PostgresConnectionManager;
use serde_json::json;
use tokio_postgres::error::SqlState;
use tokio_postgres::Transaction;
use uuid::Uuid;

use crate::config::{CredentialEncryptionKey, PgPool};
use crate::state::AppState;
use crate::tests::{
    assert_controller_only, build_app_config, build_test_state, call_router, ensure_test_user,
    require_origin_test_pool, sql, test_origin_private_key, test_origin_public_key,
};
use crate::tests_round_trips::LeasedJob;

const MIGRATIONS_AND_TABLES: [(&str, &str); 5] = [
    (
        "20261225153200_runtime_signing_keys",
        "runtime_signing_keys",
    ),
    ("20261225153202_auth_login_events", "auth_login_events"),
    ("20261225153204_project_secrets", "project_secrets"),
    (
        "20261225153206_project_secret_agent_grants",
        "project_secret_agent_grants",
    ),
    (
        "20261225153208_project_secret_agent_handle_grants",
        "project_secret_agent_handle_grants",
    ),
];

/// A migration's SQL, for the schema that the search path names in place of
/// `public`.
pub(crate) fn migration_for_search_path(name: &str) -> anyhow::Result<String> {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join(format!("../../supabase/migrations/{name}.sql"));
    let source =
        std::fs::read_to_string(&path).with_context(|| format!("read {}", path.display()))?;
    Ok(source.replace("public.", ""))
}

/// A schema that lives and dies with `transaction`, first on its search path.
/// New tables get the rights there that they get in `public`.
async fn scratch_schema(transaction: &Transaction<'_>) -> anyhow::Result<String> {
    let schema = format!("tables_in_migrations_{}", Uuid::new_v4().simple());
    transaction
        .batch_execute(&format!(
            "create schema {schema};
             alter default privileges in schema {schema}
               grant all on tables to anon, authenticated, service_role;
             set local search_path = {schema};
             create table user_agents (id uuid primary key);"
        ))
        .await?;
    Ok(schema)
}

async fn run_the_migrations(transaction: &Transaction<'_>) -> anyhow::Result<()> {
    for (name, _) in MIGRATIONS_AND_TABLES {
        transaction
            .batch_execute(&migration_for_search_path(name)?)
            .await
            .context(name)?;
    }
    Ok(())
}

/// The columns, constraints, indexes, rights, policies and triggers of the
/// schema's tables, one a line and without the schema's name.
async fn tables_of(transaction: &Transaction<'_>, schema: &str) -> anyhow::Result<Vec<String>> {
    let rows = transaction
        .query(
            &format!(
                "with tables as (
                     select * , oid as id from pg_class
                      where relnamespace = '{schema}'::regnamespace and relkind = 'r'
                        and relname <> 'user_agents'
                 )
                 select replace(line, '{schema}.', '') from (
                     select format('%s column %s %s %s%s%s', relname, attnum, attname,
                                   format_type(atttypid, atttypmod),
                                   case when attnotnull then ' not null' end,
                                   ' default ' || pg_get_expr(adbin, adrelid)) as line
                       from tables
                       join pg_attribute on attrelid = id and attnum > 0 and not attisdropped
                       left join pg_attrdef on adrelid = id and adnum = attnum
                     union all
                     select format('%s constraint %s %s', relname, conname,
                                   pg_get_constraintdef(pg_constraint.oid))
                       from tables join pg_constraint on conrelid = id
                     union all
                     select format('%s index %s', relname, pg_get_indexdef(indexrelid))
                       from tables join pg_index on indrelid = id
                     union all
                     select format('%s row security %s, forced %s', relname, relrowsecurity,
                                   relforcerowsecurity)
                       from tables
                     union all
                     select format('%s grant %s to %s', relname, privilege_type,
                                   grantee::regrole)
                       from tables, aclexplode(coalesce(relacl, acldefault('r', relowner)))
                     union all
                     select format('%s policy %s', relname, polname)
                       from tables join pg_policy on polrelid = id
                     union all
                     select format('%s trigger %s', relname, tgname)
                       from tables join pg_trigger on tgrelid = id and not tgisinternal
                 ) as lines(line) order by 1"
            ),
            &[],
        )
        .await?;
    Ok(rows.iter().map(|row| row.get(0)).collect())
}

#[tokio::test]
async fn the_migrations_make_the_tables_that_controllers_made() -> anyhow::Result<()> {
    let pool = require_origin_test_pool("tables that controllers made").await?;
    let mut connection = pool.get().await?;
    // Never committed: the schemas below are gone when the test ends.
    let transaction = connection.transaction().await?;

    let schema = scratch_schema(&transaction).await?;
    crate::origins::ensure_runtime_signing_keys_table(&transaction).await?;
    crate::telemetry::ensure_auth_login_event_tables(&transaction).await?;
    crate::secrets::create_secret_tables(&transaction).await?;
    let made_by_a_controller = tables_of(&transaction, &schema).await?;
    for (_, table) in MIGRATIONS_AND_TABLES {
        let protected = format!("{table} row security t, forced f");
        assert!(made_by_a_controller.contains(&protected), "{protected}");
    }

    run_the_migrations(&transaction).await?;
    assert_eq!(
        tables_of(&transaction, &schema).await?,
        made_by_a_controller,
        "the migrations changed tables that a controller had made"
    );

    let schema = scratch_schema(&transaction).await?;
    run_the_migrations(&transaction).await?;
    assert_eq!(
        tables_of(&transaction, &schema).await?,
        made_by_a_controller,
        "the migrations made other tables than a controller did"
    );
    Ok(())
}

/// Connections to the test database that start with the settings in `options`.
async fn pool_with(options: &str, max_size: u32) -> anyhow::Result<PgPool> {
    let mut config: tokio_postgres::Config = std::env::var("TEST_DATABASE_URL")?.parse()?;
    config.options(options);
    Ok(bb8::Pool::builder()
        .max_size(max_size)
        .build(PostgresConnectionManager::new(
            config,
            crate::config::database_tls(),
        ))
        .await?)
}

/// The sign-in events of one attempt, as an operator lists them.
async fn sign_in_events(state: &AppState, attempt: &str) -> anyhow::Result<serde_json::Value> {
    let (status, events) = call_router(
        &crate::telemetry::router().with_state(state.clone()),
        Some("Bearer service-role-token"),
        "GET",
        format!("/telemetry/auth-login-events?attemptId={attempt}"),
        None,
    )
    .await?;
    anyhow::ensure!(status == StatusCode::OK, "events: {status}: {events}");
    Ok(events)
}

/// A controller over `pool` records a sign-in event and registers its signing
/// key, both under `id`. An operator reads the event, and another controller on
/// the same database serves the key.
async fn record_a_sign_in_and_a_signing_key(pool: &PgPool, id: &str) -> anyhow::Result<()> {
    let controller = |key_id: &str| {
        let config = build_app_config(test_origin_private_key(), test_origin_public_key(), key_id);
        build_test_state(pool.clone(), config)
    };
    let state = controller(id);
    let telemetry = crate::telemetry::router().with_state(state.clone());
    let event = json!({
        "kind": "auth.login.github.started",
        "level": "info",
        "metadata": {"attemptId": id, "provider": "github"}
    });
    let (status, body) =
        call_router(&telemetry, None, "POST", "/telemetry".into(), Some(event)).await?;
    anyhow::ensure!(status == StatusCode::ACCEPTED, "event: {status}: {body}");
    let events = sign_in_events(&state, id).await?;
    assert_eq!(events.as_array().map(Vec::len), Some(1), "{events}");

    crate::origins::register_runtime_signing_key(&state).await?;
    let other = crate::origins::router().with_state(controller("another-controller"));
    let (status, keys) =
        call_router(&other, None, "GET", "/.well-known/jwks.json".into(), None).await?;
    anyhow::ensure!(status == StatusCode::OK, "signing keys: {status}: {keys}");
    let keys = keys["keys"].as_array().context("signing keys")?;
    assert!(keys.iter().any(|key| key["kid"] == id), "{keys:?}");
    Ok(())
}

#[tokio::test]
async fn a_controller_that_starts_before_its_migrations_makes_the_tables() -> anyhow::Result<()> {
    require_origin_test_pool("a controller that starts before its migrations").await?;
    // The one connection finds no table in `public`, and what it makes is
    // temporary. The secret tables have tests of their own
    // (secrets_initialization_tests.rs).
    let pool = pool_with("-c search_path=pg_temp", 1).await?;
    record_a_sign_in_and_a_signing_key(&pool, "first").await?;
    record_a_sign_in_and_a_signing_key(&pool, "second").await?;

    // An operator can list the events before there is one.
    let pool = pool_with("-c search_path=pg_temp", 1).await?;
    let config = build_app_config(
        test_origin_private_key(),
        test_origin_public_key(),
        "listing",
    );
    let events = sign_in_events(&build_test_state(pool, config), "none").await?;
    assert_eq!(events, json!([]));
    Ok(())
}

#[tokio::test]
async fn a_controller_needs_no_right_to_change_the_schema() -> anyhow::Result<()> {
    let admin = require_origin_test_pool("a controller without schema rights").await?;
    assert_controller_only(&admin, &MIGRATIONS_AND_TABLES.map(|(_, table)| table)).await?;

    // This role reads and writes the tables, and owns none.
    let pool = pool_with("-c role=service_role", 3).await?;
    for statement in [
        "create table public.no_schema_rights (id uuid)",
        "alter table public.auth_login_events enable row level security",
    ] {
        let refused = pool.get().await?.batch_execute(statement).await;
        assert_eq!(
            refused.err().and_then(|error| error.code().cloned()),
            Some(SqlState::INSUFFICIENT_PRIVILEGE),
            "{statement}"
        );
    }

    let id = format!("no-schema-rights-{}", Uuid::new_v4());
    let signed_in = record_a_sign_in_and_a_signing_key(&pool, &id).await;
    sql(
        &admin,
        "delete from runtime_signing_keys where key_id = $1",
        &[&id],
    )
    .await?;
    signed_in?;

    let owner = Uuid::new_v4();
    ensure_test_user(&admin, &owner).await?;
    let job = LeasedJob::seed(&admin, "no-schema-rights").await?;
    sql(
        &admin,
        "update projects set owner_user_id = $2 where id = $1",
        &[&job.project_id, &owner],
    )
    .await?;
    sql(
        &admin,
        "update agent_jobs set payload = $2 where id = $1",
        &[
            &job.job_id,
            &json!({"metadata": {"agent": {"handle": "octo"}}}),
        ],
    )
    .await?;
    let mut config = build_app_config(test_origin_private_key(), test_origin_public_key(), &id);
    config.credential_keys = Some(CredentialEncryptionKey::for_test(&id).into());
    let person = crate::auth::issue_controller_token(&config, &owner)
        .map(|issued| format!("Bearer {}", issued.token))
        .map_err(|(status, error)| anyhow::anyhow!("{status}: {}", error.0.message))?;
    let agent = format!("Bearer {}", job.agent_token(&config, "agent.secrets"));
    let app = crate::secrets::router().with_state(build_test_state(pool.clone(), config));
    let secrets = format!("/projects/{}/secrets", job.project_id);
    let secret = json!({
        "name": "NO_SCHEMA_RIGHTS", "value": "inert-test-value", "agentHandles": ["octo"]
    });
    let (status, body) =
        call_router(&app, Some(&person), "POST", secrets.clone(), Some(secret)).await?;
    anyhow::ensure!(status == StatusCode::OK, "store: {status}: {body}");
    let (status, body) = call_router(&app, Some(&person), "GET", secrets, None).await?;
    anyhow::ensure!(status == StatusCode::OK, "list: {status}: {body}");
    assert_eq!(body[0]["name"], "NO_SCHEMA_RIGHTS");
    let request = json!({"job_id": job.job_id});
    let (status, body) = call_router(
        &app,
        Some(&agent),
        "POST",
        "/agent/secrets".into(),
        Some(request),
    )
    .await?;
    anyhow::ensure!(status == StatusCode::OK, "agent: {status}: {body}");
    assert_eq!(body["env"]["NO_SCHEMA_RIGHTS"], "inert-test-value");
    // The agent's request only logs a failure here.
    crate::secrets::ensure_secret_tables(&pool).await?;

    for (delete, id) in [
        (
            "delete from project_secrets where project_id = $1",
            &job.project_id,
        ),
        ("delete from projects where id = $1", &job.project_id),
        ("delete from auth.users where id = $1", &owner),
    ] {
        sql(&admin, delete, &[id]).await?;
    }
    Ok(())
}
