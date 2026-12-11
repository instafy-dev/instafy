//! What ends a private self-hosted runtime's machine credentials
//! ([`super`]), on the migrated database:
//! - registration and a machine capability (a Git token mint) refuse a
//!   runtime whose owner can no longer write the space, and work again once
//!   they can; a service-owned runtime is never checked against membership;
//! - a person's stop and a removal rotate the token generation, while the
//!   agent's own stop and the stop the sweeps share do not;
//! - a membership change rotates the machines of the person who lost write
//!   access, only where they lost it, and nobody else's, a runtime terminal
//!   cleanup marked removed included while its tokens may be alive;
//! - a first registration, a mint or an agent login racing a removal waits
//!   for it on the owner lock and is refused, a removal racing an admission
//!   already under way waits for it and rotates what it wrote, and of two
//!   removals racing each other the later fence sees both;
//! - renewal never widens a narrowed mint;
//! - a start asked for while the machine was off does not refuse it
//!   ([`super::super::register`]);
//! - a computer that slept past its tokens comes back on its last one, and on
//!   nothing else ([`super::super::returning_computer`]).
//!
//! Requires `TEST_DATABASE_URL` like the tests in `tests.rs`.

use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use axum::body::{to_bytes, Body};
use axum::http::{Request, StatusCode};
use axum::Router;
use serde_json::{json, Value as JsonValue};
use tokio::task::JoinHandle;
use tower::ServiceExt;
use uuid::Uuid;

use crate::config::{AppConfig, PgPool};
use crate::runtime::access::SELF_HOSTED_ACCESS_CAPABILITY;
use crate::runtime::returning_computer::{
    BACK_SINCE_CAPABILITY, COMES_BACK_WITHIN_SECONDS, RUNTIME_TOKEN_IDS_CAPABILITY,
};
use crate::runtime::token::{
    default_runtime_token_scopes, RUNTIME_TOKEN_GENERATION_CAPABILITY,
    RUNTIME_TOKEN_REQUIRED_SCOPES,
};
use crate::tests::{
    build_app_config, build_test_state, ensure_test_user, require_origin_test_pool_with_max_size,
    sign_test_claims, sql, sql_one, stay_back_for, test_origin_private_key, test_origin_public_key,
    with_shared_db_fixture, SharedDbFixture,
};
use crate::tokens::{decode_scoped_token, mint_scoped_token, ScopedTokenRequest};
use crate::AppState;

use super::{
    fence_runtimes_of_a_lost_writer, runtime_owner_lock_key, share_runtime_owner_lock,
    MembershipChangeScope, RUNTIME_OWNER_ACCESS_REVOKED_CODE,
};

const SELF_HOSTED: &str = "self-hosted";
const SERVICE_ROLE: &str = "service-role-token";
const STALE_GENERATION: &str = "runtime token generation is no longer current";
/// How long a computer slept past its tokens' time, in seconds.
const NIGHT: i64 = 9 * 60 * 60;

/// A request running on a task of its own.
type PendingCall = JoinHandle<anyhow::Result<(StatusCode, JsonValue)>>;

#[derive(Clone, Copy)]
struct People {
    /// Owns both spaces and the team.
    owner: Uuid,
    /// A builder of the team, and a direct builder of the first space only.
    teammate: Uuid,
    /// The controller's service runtime user.
    service: Uuid,
}

/// A runtime its person started: minted with their session, then registered.
struct Machine {
    project_id: Uuid,
    runtime_id: Uuid,
    /// The runtime token the registration renewed.
    renewed: String,
    /// The agent token the registration issued.
    agent: String,
}

struct Space {
    pool: PgPool,
    config: AppConfig,
    state: AppState,
    app: Router,
    org_id: Uuid,
    /// The team space the teammate is also a direct builder of.
    project_id: Uuid,
    /// A team space the teammate writes only through the team.
    team_only_project_id: Uuid,
    people: People,
}

impl Space {
    fn person_token(&self, user: Uuid) -> anyhow::Result<String> {
        Ok(crate::auth::issue_controller_token(&self.config, &user)
            .map_err(|error| anyhow::anyhow!("failed to issue a session token: {error:?}"))?
            .token)
    }

    async fn call(
        &self,
        method: &str,
        uri: &str,
        bearer: &str,
        body: Option<JsonValue>,
    ) -> anyhow::Result<(StatusCode, JsonValue)> {
        call_app(self.app.clone(), method, uri, bearer, body).await
    }

    /// [`Self::call`] on a task of its own, to race a transaction the test
    /// holds open.
    fn spawn_call(
        &self,
        method: &'static str,
        uri: String,
        bearer: String,
        body: Option<JsonValue>,
    ) -> PendingCall {
        let app = self.app.clone();
        tokio::spawn(async move { call_app(app, method, &uri, &bearer, body).await })
    }

    /// `POST /projects/:id/runtime/token` with `user`'s session.
    async fn mint(
        &self,
        user: Uuid,
        project_id: Uuid,
        body: JsonValue,
    ) -> anyhow::Result<(String, Uuid)> {
        let bearer = self.person_token(user)?;
        let (status, body) = self
            .call(
                "POST",
                &format!("/projects/{project_id}/runtime/token"),
                &bearer,
                Some(body),
            )
            .await?;
        anyhow::ensure!(status == StatusCode::OK, "mint answered {status}: {body}");
        let token = body["token"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("mint answered no token: {body}"))?
            .to_string();
        let runtime_id = body["runtimeId"]
            .as_str()
            .and_then(|value| Uuid::parse_str(value).ok())
            .ok_or_else(|| anyhow::anyhow!("mint answered no runtime id: {body}"))?;
        Ok((token, runtime_id))
    }

    /// `POST /runtime/register` for a self-hosted runtime.
    async fn register(
        &self,
        token: &str,
        project_id: Uuid,
        runtime_id: Uuid,
    ) -> anyhow::Result<(StatusCode, JsonValue)> {
        self.call(
            "POST",
            "/runtime/register",
            token,
            Some(registration_body(project_id, runtime_id)),
        )
        .await
    }

    /// [`Self::register`], which must succeed.
    async fn registered(
        &self,
        token: &str,
        project_id: Uuid,
        runtime_id: Uuid,
    ) -> anyhow::Result<Machine> {
        let (status, body) = self.register(token, project_id, runtime_id).await?;
        anyhow::ensure!(
            status == StatusCode::OK,
            "registration answered {status}: {body}"
        );
        let field = |name: &str| {
            body[name]
                .as_str()
                .map(str::to_string)
                .ok_or_else(|| anyhow::anyhow!("registration answered no {name}: {body}"))
        };
        Ok(Machine {
            project_id,
            runtime_id,
            renewed: field("runtime_token")?,
            agent: field("agent_token")?,
        })
    }

    /// `user` starts a machine in `project_id` the way Desktop does: a mint
    /// with the default scopes and no runtime id, then a registration.
    async fn start_machine(&self, user: Uuid, project_id: Uuid) -> anyhow::Result<Machine> {
        let (token, runtime_id) = self.mint(user, project_id, json!({})).await?;
        self.registered(&token, project_id, runtime_id).await
    }

    /// `token`, still in its time, as it is once that is over for `seconds`.
    fn run_out(&self, token: &str, seconds: i64) -> anyhow::Result<String> {
        let mut claims = decode_scoped_token(&self.config, token, "test token")
            .map_err(|error| anyhow::anyhow!("invalid test token: {error:?}"))?;
        claims.exp = chrono::Utc::now().timestamp() - seconds;
        claims.iat = claims.exp - 3600;
        Ok(sign_test_claims(&claims))
    }

    /// `POST /projects/:id/git/access_token` for `git.read` with `token`.
    async fn git_read(
        &self,
        token: &str,
        project_id: Uuid,
    ) -> anyhow::Result<(StatusCode, JsonValue)> {
        self.call(
            "POST",
            &format!("/projects/{project_id}/git/access_token"),
            token,
            Some(json!({ "scopes": ["git.read"] })),
        )
        .await
    }

    /// The runtime's stored token generation.
    async fn generation(&self, runtime_id: Uuid) -> anyhow::Result<Option<String>> {
        Ok(self
            .pool
            .get()
            .await?
            .query_one(
                "select capabilities ->> $2 from runtimes where id = $1",
                &[&runtime_id, &RUNTIME_TOKEN_GENERATION_CAPABILITY],
            )
            .await?
            .get(0))
    }

    async fn status(&self, runtime_id: Uuid) -> anyhow::Result<String> {
        Ok(self
            .pool
            .get()
            .await?
            .query_one("select status from runtimes where id = $1", &[&runtime_id])
            .await?
            .get(0))
    }

    /// Whether the runtime's row says since when it is back.
    async fn says_since_when_it_is_back(&self, runtime_id: Uuid) -> anyhow::Result<bool> {
        sql_one(
            &self.pool,
            "select capabilities ? $2 from runtimes where id = $1",
            &[&runtime_id, &BACK_SINCE_CAPABILITY],
        )
        .await
    }

    async fn active_lease(&self, runtime_id: Uuid) -> anyhow::Result<Option<Uuid>> {
        sql_one(
            &self.pool,
            "select active_lease_id from runtimes where id = $1",
            &[&runtime_id],
        )
        .await
    }

    async fn lease_status(&self, lease_id: Uuid) -> anyhow::Result<String> {
        sql_one(
            &self.pool,
            "select status from runtime_leases where id = $1",
            &[&lease_id],
        )
        .await
    }

    /// Change `user`'s memberships of the first space and of the team
    /// directly, as an edit the controller never sees would; `None` removes
    /// one.
    async fn set_memberships_directly(
        &self,
        user: Uuid,
        project_role: Option<&str>,
        org_role: Option<&str>,
    ) -> anyhow::Result<()> {
        let connection = self.pool.get().await?;
        match project_role {
            Some(role) => {
                connection
                    .execute(
                        "update project_memberships set role = $3
                         where project_id = $1 and user_id = $2",
                        &[&self.project_id, &user, &role],
                    )
                    .await?
            }
            None => {
                connection
                    .execute(
                        "delete from project_memberships where project_id = $1 and user_id = $2",
                        &[&self.project_id, &user],
                    )
                    .await?
            }
        };
        match org_role {
            Some(role) => {
                connection
                    .execute(
                        "update org_memberships set role = $3 where org_id = $1 and user_id = $2",
                        &[&self.org_id, &user, &role],
                    )
                    .await?
            }
            None => {
                connection
                    .execute(
                        "delete from org_memberships where org_id = $1 and user_id = $2",
                        &[&self.org_id, &user],
                    )
                    .await?
            }
        };
        Ok(())
    }

    /// Remove `user` from the first space and from the team in `transaction`,
    /// as a removal does before its fence.
    async fn remove_memberships(
        &self,
        transaction: &tokio_postgres::Transaction<'_>,
        user: Uuid,
    ) -> anyhow::Result<()> {
        transaction
            .execute(
                "delete from project_memberships where project_id = $1 and user_id = $2",
                &[&self.project_id, &user],
            )
            .await?;
        transaction
            .execute(
                "delete from org_memberships where org_id = $1 and user_id = $2",
                &[&self.org_id, &user],
            )
            .await?;
        Ok(())
    }

    /// A runtime token the controller signs for its own service identity.
    fn service_runtime_token(&self, runtime_id: Uuid) -> anyhow::Result<String> {
        Ok(mint_scoped_token(
            &self.config,
            ScopedTokenRequest {
                audience: runtime_id.to_string(),
                subject: self.people.service.to_string(),
                project_id: self.project_id.to_string(),
                origin_id: None,
                runtime_id: Some(runtime_id.to_string()),
                protocol: None,
                scopes: default_runtime_token_scopes(),
                lease_id: None,
                run_id: None,
                prefer_runtime: None,
                ttl_seconds: None,
            },
        )
        .map_err(|error| anyhow::anyhow!("failed to sign a runtime token: {error:?}"))?
        .token)
    }
}

fn assert_refused(status: StatusCode, body: &JsonValue, expected: StatusCode, label: &str) {
    assert_eq!(status, expected, "{label}: {body}");
    if expected == StatusCode::FORBIDDEN {
        assert_eq!(
            body["code"],
            json!(RUNTIME_OWNER_ACCESS_REVOKED_CODE),
            "{label}: {body}"
        );
    } else {
        assert_eq!(body["message"], json!(STALE_GENERATION), "{label}: {body}");
    }
}

/// What every token past its time is told, whatever else keeps it out.
fn assert_told_it_expired((status, body): (StatusCode, JsonValue), label: &str) {
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{label}: {body}");
    assert_eq!(
        body,
        json!({ "message": "access token expired" }),
        "{label}"
    );
}

async fn call_app(
    app: Router,
    method: &str,
    uri: &str,
    bearer: &str,
    body: Option<JsonValue>,
) -> anyhow::Result<(StatusCode, JsonValue)> {
    let request = Request::builder()
        .method(method)
        .uri(uri)
        .header("authorization", format!("Bearer {bearer}"));
    let request = match body {
        Some(body) => request
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))?,
        None => request.body(Body::empty())?,
    };
    let response = app.oneshot(request).await?;
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX).await?;
    Ok((
        status,
        serde_json::from_slice(&bytes).unwrap_or(JsonValue::Null),
    ))
}

fn registration_body(project_id: Uuid, runtime_id: Uuid) -> JsonValue {
    json!({
        "projectId": project_id,
        "runtimeId": runtime_id,
        "provider": SELF_HOSTED,
        "capabilities": { "agent": true, "origin": true },
    })
}

/// How many transactions wait for `owner`'s owner lock. A bigint advisory
/// key shows in `pg_locks` split into `classid` (high half) and `objid`
/// (low half), with `objsubid` 1.
async fn waiting_on_owner_lock(pool: &PgPool, owner: Uuid) -> anyhow::Result<i64> {
    sql_one(
        pool,
        "select count(*) from pg_locks
         where locktype = 'advisory' and not granted and objsubid = 1
           and classid = ((hashtextextended($1, 0) >> 32) & 4294967295)::oid
           and objid = (hashtextextended($1, 0) & 4294967295)::oid",
        &[&runtime_owner_lock_key(owner)],
    )
    .await
}

/// Waits until each of `requests` waits for `owner`'s owner lock or has
/// finished, for at most ten seconds. A request that never waits is left to
/// fail its test's assertions, not this wait.
async fn until_waiting_or_done(
    pool: &PgPool,
    owner: Uuid,
    requests: &[&PendingCall],
) -> anyhow::Result<()> {
    for _ in 0..400 {
        let finished = requests
            .iter()
            .filter(|request| request.is_finished())
            .count();
        let waiting = usize::try_from(waiting_on_owner_lock(pool, owner).await?)?;
        if waiting + finished >= requests.len() {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    Ok(())
}

/// Runs `body` on a fresh team with two spaces, then deletes it.
async fn with_space<F, Fut>(label: &str, body: F) -> anyhow::Result<()>
where
    F: FnOnce(Space) -> Fut,
    Fut: Future<Output = anyhow::Result<()>>,
{
    // Room for a transaction the test holds open and the requests racing it.
    let pool = require_origin_test_pool_with_max_size(label, 8).await?;
    let people = People {
        owner: Uuid::new_v4(),
        teammate: Uuid::new_v4(),
        service: Uuid::new_v4(),
    };
    let org_id = Uuid::new_v4();
    let project_id = Uuid::new_v4();
    let team_only_project_id = Uuid::new_v4();
    let mut config = build_app_config(test_origin_private_key(), test_origin_public_key(), label);
    config.service_runtime_user_id = Some(people.service);
    for user in [people.owner, people.teammate] {
        ensure_test_user(&pool, &user).await?;
    }
    let state = build_test_state(pool.clone(), config.clone());
    let space = Space {
        pool: pool.clone(),
        app: crate::runtime::router()
            .merge(crate::projects::router())
            .merge(crate::origins::router())
            .merge(crate::agent::router())
            .merge(crate::tunnels::router())
            .with_state(state.clone()),
        state,
        config,
        org_id,
        project_id,
        team_only_project_id,
        people,
    };
    let fixture = SharedDbFixture {
        organizations: vec![org_id],
        projects: vec![project_id, team_only_project_id],
    };
    let result = with_shared_db_fixture(fixture, async move {
        let connection = space.pool.get().await?;
        connection
            .execute(
                "insert into organizations (id, slug, name) values ($1, $2, 'Revocation team')",
                &[&org_id, &format!("revocation-{}", org_id.simple())],
            )
            .await?;
        for (user, role) in [(people.owner, "owner"), (people.teammate, "builder")] {
            connection
                .execute(
                    "insert into org_memberships (org_id, user_id, role) values ($1, $2, $3)",
                    &[&org_id, &user, &role],
                )
                .await?;
        }
        for project in [project_id, team_only_project_id] {
            connection
                .execute(
                    "insert into projects (id, org_id, owner_user_id, project_type, status)
                     values ($1, $2, $3, 'customer', 'active')",
                    &[&project, &org_id, &people.owner],
                )
                .await?;
        }
        connection
            .execute(
                "insert into project_memberships (project_id, user_id, role)
                 values ($1, $2, 'builder')",
                &[&project_id, &people.teammate],
            )
            .await?;
        drop(connection);
        body(space).await
    })
    .await;
    let users = vec![people.owner, people.teammate];
    let cleanup = pool
        .get()
        .await?
        .execute("delete from auth.users where id = any($1)", &[&users])
        .await;
    result.and(cleanup.map(|_| ()).map_err(anyhow::Error::from))
}

#[tokio::test]
async fn an_owner_who_cannot_write_loses_the_machine_until_they_can_again() -> anyhow::Result<()> {
    with_space(
        "an_owner_who_cannot_write_loses_the_machine_until_they_can_again",
        |space| async move {
            let teammate = space.people.teammate;
            let machine = space.start_machine(teammate, space.project_id).await?;
            let (status, body) = space.git_read(&machine.renewed, space.project_id).await?;
            assert_eq!(status, StatusCode::OK, "a builder's machine reads: {body}");
            let generation = space.generation(machine.runtime_id).await?;

            // Made a viewer behind the controller's back, so nothing rotates:
            // the re-check alone refuses the renewal and the capability.
            space
                .set_memberships_directly(teammate, Some("viewer"), Some("viewer"))
                .await?;
            let (status, body) = space
                .register(&machine.renewed, space.project_id, machine.runtime_id)
                .await?;
            assert_refused(status, &body, StatusCode::FORBIDDEN, "a viewer's renewal");
            let (status, body) = space.git_read(&machine.renewed, space.project_id).await?;
            assert_refused(status, &body, StatusCode::FORBIDDEN, "a viewer's Git read");
            assert_eq!(space.generation(machine.runtime_id).await?, generation);

            // A builder again: the same tokens work.
            space
                .set_memberships_directly(teammate, Some("builder"), Some("viewer"))
                .await?;
            let machine = space
                .registered(&machine.renewed, space.project_id, machine.runtime_id)
                .await?;
            let (status, body) = space.git_read(&machine.renewed, space.project_id).await?;
            assert_eq!(status, StatusCode::OK, "a builder again reads: {body}");

            // Removed from the space and the team.
            space.set_memberships_directly(teammate, None, None).await?;
            let (status, body) = space
                .register(&machine.renewed, space.project_id, machine.runtime_id)
                .await?;
            assert_refused(
                status,
                &body,
                StatusCode::FORBIDDEN,
                "a non-member's renewal",
            );
            let (status, body) = space.git_read(&machine.renewed, space.project_id).await?;
            assert_refused(
                status,
                &body,
                StatusCode::FORBIDDEN,
                "a non-member's Git read",
            );

            // The controller's own runtime is no member of anything and is
            // never re-checked against membership.
            let service_runtime = Uuid::new_v4();
            let token = space.service_runtime_token(service_runtime)?;
            space
                .registered(&token, space.project_id, service_runtime)
                .await?;
            Ok(())
        },
    )
    .await
}

#[tokio::test]
async fn a_persons_stop_and_a_removal_rotate_but_the_agents_own_stop_does_not() -> anyhow::Result<()>
{
    with_space(
        "a_persons_stop_and_a_removal_rotate_but_the_agents_own_stop_does_not",
        |space| async move {
            let teammate = space.people.teammate;
            let machine = space.start_machine(teammate, space.project_id).await?;
            let runtime_id = machine.runtime_id;
            let generation = space.generation(runtime_id).await?;
            assert!(
                generation.is_some(),
                "a registered runtime has a generation"
            );
            let stop = |bearer: String, reason: &'static str| {
                let space = &space;
                async move {
                    space
                        .call(
                            "POST",
                            "/runtime/stop",
                            &bearer,
                            Some(json!({ "runtime_id": runtime_id, "reason": reason })),
                        )
                        .await
                }
            };

            // The agent's own stop: a restart on the same token follows it.
            let (status, body) = stop(machine.agent.clone(), "agent_shutdown").await?;
            assert_eq!(status, StatusCode::OK, "the agent's stop: {body}");
            assert_eq!(space.status(runtime_id).await?, "stopped");
            assert_eq!(space.generation(runtime_id).await?, generation);
            let machine = space
                .registered(&machine.renewed, machine.project_id, runtime_id)
                .await?;

            // The stop the idle and heartbeat sweeps share never rotates.
            {
                let mut connection = space.pool.get().await?;
                let transaction = connection.transaction().await?;
                let runtime = crate::runtime::fetch_runtime_for_update(&transaction, &runtime_id)
                    .await
                    .map_err(|error| anyhow::anyhow!("lock the runtime: {error:?}"))?;
                crate::runtime::perform_runtime_stop(
                    &transaction,
                    &runtime,
                    crate::runtime::StopOptions {
                        source: "heartbeat_timeout",
                        reason: Some("heartbeat_timeout".to_string()),
                        skip_if_active_jobs: false,
                        require_idle_timeout: false,
                        allow_cleanup_pending_release: false,
                        expected_identity: None,
                    },
                )
                .await
                .map_err(|error| anyhow::anyhow!("sweep stop: {error:?}"))?;
                transaction.commit().await?;
            }
            assert_eq!(space.status(runtime_id).await?, "stopped");
            assert_eq!(space.generation(runtime_id).await?, generation);
            let machine = space
                .registered(&machine.renewed, machine.project_id, runtime_id)
                .await?;

            // The person's own stop, whatever reason it gives, rotates.
            let (status, body) = stop(
                space.person_token(teammate)?,
                "desktop_runtime_stopped_by_user",
            )
            .await?;
            assert_eq!(status, StatusCode::OK, "the person's stop: {body}");
            let rotated = space.generation(runtime_id).await?;
            assert!(rotated.is_some() && rotated != generation, "{rotated:?}");
            let (status, body) = space
                .register(&machine.renewed, machine.project_id, runtime_id)
                .await?;
            assert_refused(
                status,
                &body,
                StatusCode::UNAUTHORIZED,
                "renewal after a stop",
            );
            assert_eq!(
                space.status(runtime_id).await?,
                "stopped",
                "a refused registration does not revive the runtime"
            );
            let (status, body) = space.git_read(&machine.renewed, machine.project_id).await?;
            assert_refused(
                status,
                &body,
                StatusCode::UNAUTHORIZED,
                "Git read after a stop",
            );

            // The owner gets back in with a fresh mint for the same runtime.
            let (token, minted_for) = space
                .mint(
                    teammate,
                    space.project_id,
                    json!({ "runtimeId": runtime_id }),
                )
                .await?;
            assert_eq!(minted_for, runtime_id);
            let machine = space
                .registered(&token, space.project_id, runtime_id)
                .await?;
            let generation = space.generation(runtime_id).await?;

            // A removal rotates too.
            let (status, body) = space
                .call(
                    "POST",
                    "/runtime/remove",
                    &space.person_token(teammate)?,
                    Some(json!({ "runtimeId": runtime_id })),
                )
                .await?;
            assert_eq!(status, StatusCode::OK, "the removal: {body}");
            assert_eq!(space.status(runtime_id).await?, "removed");
            let rotated = space.generation(runtime_id).await?;
            assert!(rotated.is_some() && rotated != generation, "{rotated:?}");
            let (status, body) = space
                .register(&machine.renewed, machine.project_id, runtime_id)
                .await?;
            assert_refused(
                status,
                &body,
                StatusCode::UNAUTHORIZED,
                "renewal after a removal",
            );
            assert_eq!(space.status(runtime_id).await?, "removed");
            Ok(())
        },
    )
    .await
}

#[tokio::test]
async fn membership_changes_rotate_only_the_machines_of_a_lost_writer() -> anyhow::Result<()> {
    with_space(
        "membership_changes_rotate_only_the_machines_of_a_lost_writer",
        |space| async move {
            let People {
                owner, teammate, ..
            } = space.people;
            let direct = space.start_machine(teammate, space.project_id).await?;
            let team_only = space
                .start_machine(teammate, space.team_only_project_id)
                .await?;
            let owners = space.start_machine(owner, space.project_id).await?;
            let direct_generation = space.generation(direct.runtime_id).await?;
            let team_only_generation = space.generation(team_only.runtime_id).await?;
            let owners_generation = space.generation(owners.runtime_id).await?;
            let org_member = format!("/orgs/{}/members/{teammate}", space.org_id);
            let project_member = format!("/projects/{}/members/{teammate}", space.project_id);

            // A team viewer still writes the first space as its direct
            // builder, but no longer the team-only one.
            let (status, body) = space
                .call(
                    "PATCH",
                    &org_member,
                    SERVICE_ROLE,
                    Some(json!({ "role": "viewer" })),
                )
                .await?;
            assert_eq!(status, StatusCode::OK, "team downgrade: {body}");
            assert_eq!(
                space.generation(direct.runtime_id).await?,
                direct_generation
            );
            assert_ne!(
                space.generation(team_only.runtime_id).await?,
                team_only_generation
            );
            assert_eq!(
                space.generation(owners.runtime_id).await?,
                owners_generation
            );
            let (status, body) = space
                .register(
                    &team_only.renewed,
                    team_only.project_id,
                    team_only.runtime_id,
                )
                .await?;
            assert_refused(status, &body, StatusCode::UNAUTHORIZED, "team-only renewal");
            let direct = space
                .registered(&direct.renewed, direct.project_id, direct.runtime_id)
                .await?;

            // A viewer of the first space as well: its machine rotates.
            let owner_session = space.person_token(owner)?;
            let (status, body) = space
                .call(
                    "PATCH",
                    &project_member,
                    &owner_session,
                    Some(json!({ "role": "viewer" })),
                )
                .await?;
            assert_eq!(status, StatusCode::OK, "space downgrade: {body}");
            let rotated = space.generation(direct.runtime_id).await?;
            assert_ne!(rotated, direct_generation);
            let (status, body) = space
                .register(&direct.renewed, direct.project_id, direct.runtime_id)
                .await?;
            assert_refused(status, &body, StatusCode::UNAUTHORIZED, "viewer renewal");

            // A builder again rotates nothing.
            let (status, body) = space
                .call(
                    "PATCH",
                    &project_member,
                    &owner_session,
                    Some(json!({ "role": "builder" })),
                )
                .await?;
            assert_eq!(status, StatusCode::OK, "space upgrade: {body}");
            assert_eq!(space.generation(direct.runtime_id).await?, rotated);

            // Removed from the space while only a team viewer.
            let fresh = space.start_machine(teammate, space.project_id).await?;
            let fresh_generation = space.generation(fresh.runtime_id).await?;
            let (status, body) = space
                .call("DELETE", &project_member, &owner_session, None)
                .await?;
            assert_eq!(status, StatusCode::NO_CONTENT, "space removal: {body}");
            assert_ne!(space.generation(fresh.runtime_id).await?, fresh_generation);

            // Removed from the team as a builder of it.
            let (status, body) = space
                .call(
                    "PATCH",
                    &org_member,
                    SERVICE_ROLE,
                    Some(json!({ "role": "builder" })),
                )
                .await?;
            assert_eq!(status, StatusCode::OK, "team upgrade: {body}");
            let last = space
                .start_machine(teammate, space.team_only_project_id)
                .await?;
            let last_generation = space.generation(last.runtime_id).await?;
            let (status, body) = space
                .call("DELETE", &org_member, SERVICE_ROLE, None)
                .await?;
            assert_eq!(status, StatusCode::NO_CONTENT, "team removal: {body}");
            assert_ne!(space.generation(last.runtime_id).await?, last_generation);
            let (status, body) = space
                .register(&last.renewed, last.project_id, last.runtime_id)
                .await?;
            assert_refused(status, &body, StatusCode::UNAUTHORIZED, "removed renewal");

            // The space owner's machine never moved.
            assert_eq!(
                space.generation(owners.runtime_id).await?,
                owners_generation
            );
            space
                .registered(&owners.renewed, owners.project_id, owners.runtime_id)
                .await?;
            Ok(())
        },
    )
    .await
}

#[tokio::test]
async fn renewal_never_widens_a_narrowed_mint() -> anyhow::Result<()> {
    with_space("renewal_never_widens_a_narrowed_mint", |space| async move {
        let teammate = space.people.teammate;
        let mut required: Vec<String> = RUNTIME_TOKEN_REQUIRED_SCOPES
            .iter()
            .map(|scope| scope.to_string())
            .collect();
        required.sort();
        let scopes_of = |token: &str| -> anyhow::Result<Vec<String>> {
            let mut scopes = decode_scoped_token(&space.config, token, "runtime token")
                .map_err(|error| anyhow::anyhow!("invalid runtime token: {error:?}"))?
                .scopes;
            scopes.sort();
            Ok(scopes)
        };

        let (token, runtime_id) = space
            .mint(teammate, space.project_id, json!({ "scopes": required }))
            .await?;
        assert_eq!(scopes_of(&token)?, required);
        let machine = space
            .registered(&token, space.project_id, runtime_id)
            .await?;
        assert_eq!(scopes_of(&machine.renewed)?, required, "first renewal");
        let machine = space
            .registered(&machine.renewed, space.project_id, runtime_id)
            .await?;
        assert_eq!(scopes_of(&machine.renewed)?, required, "second renewal");
        let asleep = space.run_out(&machine.renewed, NIGHT)?;
        let machine = space
            .registered(&asleep, space.project_id, runtime_id)
            .await?;
        assert_eq!(scopes_of(&machine.renewed)?, required, "after a night");
        let (status, body) = space.git_read(&machine.renewed, space.project_id).await?;
        assert_eq!(status, StatusCode::FORBIDDEN, "no Git mint scope: {body}");

        // A default mint still renews to the defaults.
        let mut defaults = default_runtime_token_scopes();
        defaults.sort();
        let machine = space.start_machine(teammate, space.project_id).await?;
        assert_eq!(scopes_of(&machine.renewed)?, defaults);
        Ok(())
    })
    .await
}

#[tokio::test]
async fn a_removal_fences_a_runtime_cleanup_marked_removed_while_its_tokens_live(
) -> anyhow::Result<()> {
    with_space(
        "a_removal_fences_a_runtime_cleanup_marked_removed_while_its_tokens_live",
        |space| async move {
            let People {
                owner, teammate, ..
            } = space.people;
            let swept = space.start_machine(teammate, space.project_id).await?;
            let asleep = space.start_machine(teammate, space.project_id).await?;
            let long_gone = space.start_machine(teammate, space.project_id).await?;
            // Terminal cleanup marks a runtime offline for ten minutes
            // removed, and registration takes it back, for 30 days after its
            // last token ran out too. One marked 32 days ago holds no token
            // that brings it back.
            sql(
                &space.pool,
                "update runtimes set status = 'removed' where id = $1",
                &[&swept.runtime_id],
            )
            .await?;
            {
                // Every update stamps `updated_at`; age these past that
                // trigger, in a transaction no other session sees it off in.
                let mut connection = space.pool.get().await?;
                let transaction = connection.transaction().await?;
                transaction
                    .batch_execute("alter table runtimes disable trigger set_runtimes_updated_at")
                    .await?;
                for (machine, marked) in [(&asleep, "2 days"), (&long_gone, "32 days")] {
                    transaction
                        .execute(
                            "update runtimes
                             set status = 'removed', updated_at = now() - $2::text::interval
                             where id = $1",
                            &[&machine.runtime_id, &marked],
                        )
                        .await?;
                }
                transaction
                    .batch_execute("alter table runtimes enable trigger set_runtimes_updated_at")
                    .await?;
                transaction.commit().await?;
            }
            let swept_generation = space.generation(swept.runtime_id).await?;
            let asleep_generation = space.generation(asleep.runtime_id).await?;
            let long_gone_generation = space.generation(long_gone.runtime_id).await?;

            // Removed from the team, still a direct builder: nothing moves.
            let (status, body) = space
                .call(
                    "DELETE",
                    &format!("/orgs/{}/members/{teammate}", space.org_id),
                    SERVICE_ROLE,
                    None,
                )
                .await?;
            assert_eq!(status, StatusCode::NO_CONTENT, "team removal: {body}");
            assert_eq!(space.generation(swept.runtime_id).await?, swept_generation);

            // Removed from the space as well.
            let (status, body) = space
                .call(
                    "DELETE",
                    &format!("/projects/{}/members/{teammate}", space.project_id),
                    &space.person_token(owner)?,
                    None,
                )
                .await?;
            assert_eq!(status, StatusCode::NO_CONTENT, "space removal: {body}");
            let rotated = space.generation(swept.runtime_id).await?;
            assert!(
                rotated.is_some() && rotated != swept_generation,
                "{rotated:?}"
            );
            assert_ne!(
                space.generation(asleep.runtime_id).await?,
                asleep_generation
            );
            assert_eq!(
                space.generation(long_gone.runtime_id).await?,
                long_gone_generation
            );

            // A builder again, the old tokens of both stay ended.
            sql(
                &space.pool,
                "insert into project_memberships (project_id, user_id, role)
                 values ($1, $2, 'builder')",
                &[&space.project_id, &teammate],
            )
            .await?;
            let (status, body) = space
                .register(&swept.renewed, swept.project_id, swept.runtime_id)
                .await?;
            assert_refused(
                status,
                &body,
                StatusCode::UNAUTHORIZED,
                "the swept runtime's renewal",
            );
            assert_eq!(space.status(swept.runtime_id).await?, "removed");
            let last = space.run_out(&asleep.renewed, 2 * 24 * 60 * 60)?;
            assert_told_it_expired(
                space
                    .register(&last, asleep.project_id, asleep.runtime_id)
                    .await?,
                "the sleeping computer's renewal",
            );
            Ok(())
        },
    )
    .await
}

#[tokio::test]
async fn a_first_registration_and_a_removal_never_miss_each_other() -> anyhow::Result<()> {
    with_space(
        "a_first_registration_and_a_removal_never_miss_each_other",
        |space| async move {
            let teammate = space.people.teammate;
            // Minted before the removal; a new runtime has no row yet, so
            // the removal's fence has nothing to rotate.
            let (token, runtime_id) = space.mint(teammate, space.project_id, json!({})).await?;
            let mut connection = space.pool.get().await?;
            let removal = connection.transaction().await?;
            space.remove_memberships(&removal, teammate).await?;
            let rotated = fence_runtimes_of_a_lost_writer(
                &space.state,
                &removal,
                teammate,
                MembershipChangeScope::Project(space.project_id),
            )
            .await
            .map_err(|error| anyhow::anyhow!("fence: {error:?}"))?;
            assert!(rotated.is_empty(), "{rotated:?}");

            // The registration waits for the removal, then sees it.
            let registration = space.spawn_call(
                "POST",
                "/runtime/register".to_string(),
                token,
                Some(registration_body(space.project_id, runtime_id)),
            );
            until_waiting_or_done(&space.pool, teammate, &[&registration]).await?;
            removal.commit().await?;
            drop(connection);
            let (status, body) = registration.await??;
            assert_refused(
                status,
                &body,
                StatusCode::FORBIDDEN,
                "a registration racing a removal",
            );
            let runtimes: i64 = sql_one(
                &space.pool,
                "select count(*) from runtimes where id = $1",
                &[&runtime_id],
            )
            .await?;
            assert_eq!(runtimes, 0, "the refused registration made no runtime");
            Ok(())
        },
    )
    .await
}

#[tokio::test]
async fn a_team_and_a_space_removal_never_both_skip_the_fence() -> anyhow::Result<()> {
    with_space(
        "a_team_and_a_space_removal_never_both_skip_the_fence",
        |space| async move {
            let People {
                owner, teammate, ..
            } = space.people;
            let machine = space.start_machine(teammate, space.project_id).await?;
            let generation = space.generation(machine.runtime_id).await?;

            // The team removal, not yet committed, still sees the direct
            // membership, so its own fence keeps the machine.
            let mut connection = space.pool.get().await?;
            let team_removal = connection.transaction().await?;
            team_removal
                .execute(
                    "delete from org_memberships where org_id = $1 and user_id = $2",
                    &[&space.org_id, &teammate],
                )
                .await?;
            let rotated = fence_runtimes_of_a_lost_writer(
                &space.state,
                &team_removal,
                teammate,
                MembershipChangeScope::Org(space.org_id),
            )
            .await
            .map_err(|error| anyhow::anyhow!("fence: {error:?}"))?;
            assert!(rotated.is_empty(), "{rotated:?}");

            // The space removal's fence waits for it, then sees both.
            let space_removal = space.spawn_call(
                "DELETE",
                format!("/projects/{}/members/{teammate}", space.project_id),
                space.person_token(owner)?,
                None,
            );
            until_waiting_or_done(&space.pool, teammate, &[&space_removal]).await?;
            team_removal.commit().await?;
            drop(connection);
            let (status, body) = space_removal.await??;
            assert_eq!(status, StatusCode::NO_CONTENT, "space removal: {body}");
            let rotated = space.generation(machine.runtime_id).await?;
            assert!(rotated.is_some() && rotated != generation, "{rotated:?}");
            let (status, body) = space
                .register(&machine.renewed, machine.project_id, machine.runtime_id)
                .await?;
            assert_refused(
                status,
                &body,
                StatusCode::UNAUTHORIZED,
                "renewal after both removals",
            );
            Ok(())
        },
    )
    .await
}

#[tokio::test]
async fn a_mint_and_an_agent_login_racing_a_removal_wait_for_it() -> anyhow::Result<()> {
    with_space(
        "a_mint_and_an_agent_login_racing_a_removal_wait_for_it",
        |space| async move {
            let teammate = space.people.teammate;
            let session = space.person_token(teammate)?;
            let mut connection = space.pool.get().await?;
            let removal = connection.transaction().await?;
            space.remove_memberships(&removal, teammate).await?;
            fence_runtimes_of_a_lost_writer(
                &space.state,
                &removal,
                teammate,
                MembershipChangeScope::Project(space.project_id),
            )
            .await
            .map_err(|error| anyhow::anyhow!("fence: {error:?}"))?;

            let mint = space.spawn_call(
                "POST",
                format!("/projects/{}/runtime/token", space.project_id),
                session.clone(),
                Some(json!({})),
            );
            let login = space.spawn_call(
                "POST",
                "/agent/login".to_string(),
                session,
                Some(json!({ "projectId": space.project_id, "runtimeType": SELF_HOSTED })),
            );
            until_waiting_or_done(&space.pool, teammate, &[&mint, &login]).await?;
            removal.commit().await?;
            drop(connection);
            for (label, request) in [("the mint", mint), ("the agent login", login)] {
                let (status, body) = request.await??;
                assert_eq!(status, StatusCode::FORBIDDEN, "{label}: {body}");
            }
            let runtimes: i64 = sql_one(
                &space.pool,
                "select count(*) from runtimes where project_id = $1",
                &[&space.project_id],
            )
            .await?;
            assert_eq!(runtimes, 0, "the refused login made no runtime");
            Ok(())
        },
    )
    .await
}

#[tokio::test]
async fn a_removal_waits_for_an_admission_under_way_and_rotates_what_it_wrote() -> anyhow::Result<()>
{
    with_space(
        "a_removal_waits_for_an_admission_under_way_and_rotates_what_it_wrote",
        |space| async move {
            let People {
                owner, teammate, ..
            } = space.people;
            // A registered machine lends its private capabilities to the
            // runtime the admission below writes.
            let machine = space.start_machine(teammate, space.project_id).await?;
            // The teammate writes the space only as its direct builder now, so
            // the space removal takes their write access.
            sql(
                &space.pool,
                "delete from org_memberships where org_id = $1 and user_id = $2",
                &[&space.org_id, &teammate],
            )
            .await?;

            // An admission under way, as a first registration or an agent
            // login has it: the owner lock held shared and a new runtime
            // written, not yet committed.
            let admitted = Uuid::new_v4();
            let admitted_generation = Uuid::new_v4().to_string();
            let mut connection = space.pool.get().await?;
            let admission = connection.transaction().await?;
            share_runtime_owner_lock(&admission, teammate)
                .await
                .map_err(|error| anyhow::anyhow!("owner lock: {error:?}"))?;
            admission
                .execute(
                    "insert into runtimes
                     select (jsonb_populate_record(r, jsonb_build_object(
                         'id', $2::uuid,
                         'active_lease_id', null,
                         'capabilities', jsonb_set(r.capabilities, array[$3::text], to_jsonb($4::text))
                     ))).*
                     from runtimes r where r.id = $1",
                    &[
                        &machine.runtime_id,
                        &admitted,
                        &RUNTIME_TOKEN_GENERATION_CAPABILITY,
                        &admitted_generation,
                    ],
                )
                .await?;

            // The removal's fence waits for the admission, then sees and
            // rotates the runtime it wrote.
            let removal = space.spawn_call(
                "DELETE",
                format!("/projects/{}/members/{teammate}", space.project_id),
                space.person_token(owner)?,
                None,
            );
            until_waiting_or_done(&space.pool, teammate, &[&removal]).await?;
            admission.commit().await?;
            drop(connection);
            let (status, body) = removal.await??;
            assert_eq!(status, StatusCode::NO_CONTENT, "space removal: {body}");
            let rotated = space.generation(admitted).await?;
            assert!(
                rotated.is_some() && rotated != Some(admitted_generation),
                "{rotated:?}"
            );
            Ok(())
        },
    )
    .await
}

/// A message to a person's computer that is off, and Reconnect, ask for its
/// start and leave a lease no machine can claim. The computer is back long
/// before that start times out: it registers all the same, also after a night
/// in which its tokens ran out. Back by itself, it takes the message once it
/// has been back for four minutes, and a renewal meanwhile changes nothing about
/// that, whatever it claims. Started by its person, it takes the message at
/// once. A lease that a machine registered under still binds it.
#[tokio::test]
async fn a_start_asked_for_while_a_persons_computer_was_off_never_keeps_it_out(
) -> anyhow::Result<()> {
    with_space("revocation-own-computer-back", |space| async move {
        let owner = space.people.owner;
        let mut machine = space.start_machine(owner, space.project_id).await?;
        let runtime_id = machine.runtime_id;
        let credential_id = Uuid::new_v4();
        sql(
            &space.pool,
            "insert into user_credentials (
                 id, user_id, kind, label, nonce_b64, ciphertext_b64, metadata
             ) values ($1, $2, 'openai_api_key', 'Own computer', 'test-nonce',
                 'test-ciphertext', '{}'::jsonb)",
            &[&credential_id, &owner],
        )
        .await?;

        for asked_by in ["a message", "a message in the night", "Reconnect"] {
            // Off for an hour, as the sweep that stops silent runtimes leaves
            // it. In the night the cleanup marks it removed, and both its
            // tokens run out.
            let mut left_as = "stopped";
            if asked_by == "a message in the night" {
                left_as = "removed";
                machine.agent = space.run_out(&machine.agent, NIGHT)?;
                machine.renewed = space.run_out(&machine.renewed, NIGHT)?;
            }
            sql(
                &space.pool,
                "update runtimes
                 set status = $2, last_seen_at = now() - interval '1 hour'
                 where id = $1",
                &[&runtime_id, &left_as],
            )
            .await?;
            let job_id = Uuid::new_v4();
            sql(
                &space.pool,
                "insert into agent_jobs (
                     id, project_id, status, intent, credential_id, target_runtime_id, payload,
                     created_at
                 ) values ($1, $2, 'queued', 'question', $3, $4, $5, now() - interval '5 minutes')",
                &[
                    &job_id,
                    &space.project_id,
                    &credential_id,
                    &runtime_id,
                    &json!({ "user_id": owner, "prompt_text": "Report the workspace status." }),
                ],
            )
            .await?;
            if asked_by != "Reconnect" {
                let computer = crate::runtime::RuntimeRecord {
                    id: runtime_id,
                    project_id: space.project_id,
                    provider: SELF_HOSTED.to_string(),
                    status: "stopped".to_string(),
                    idle_ttl_seconds: 600,
                    capabilities: json!({}),
                    display_name: None,
                    active_lease_id: None,
                };
                crate::runtime::ensure_runtime_for_dispatch_reconnect(
                    &space.state,
                    &computer,
                    "dispatch_runtime_alert",
                    false,
                )
                .await
                .map_err(|error| anyhow::anyhow!("{asked_by}: {error:?}"))?;
            } else {
                let (status, body) = space
                    .call(
                        "POST",
                        &format!("/projects/{}/runtime/request", space.project_id),
                        &space.person_token(owner)?,
                        Some(json!({
                            "provider": SELF_HOSTED,
                            "runtimeId": runtime_id,
                            "requestTunnel": false,
                        })),
                    )
                    .await?;
                assert_eq!(status, StatusCode::OK, "{asked_by}: {body}");
            }
            let asked_for = space
                .active_lease(runtime_id)
                .await?
                .unwrap_or_else(|| panic!("{asked_by} asks for a start"));
            assert_eq!(
                space.lease_status(asked_for).await?,
                "launching",
                "{asked_by}"
            );

            // Its agent token names no lease, so its next poll is refused and
            // it registers again.
            let (status, body) = space
                .call(
                    "POST",
                    "/agent/lease",
                    &machine.agent,
                    Some(json!({ "max": 1 })),
                )
                .await?;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "{asked_by}: {body}");
            // It wakes up with the token it has, or its person starts it there
            // again and it gets a new one.
            let token = if asked_by != "Reconnect" {
                machine.renewed.clone()
            } else {
                space
                    .mint(owner, space.project_id, json!({ "runtimeId": runtime_id }))
                    .await?
                    .0
            };
            machine = space
                .registered(&token, space.project_id, runtime_id)
                .await?;

            assert_eq!(space.status(runtime_id).await?, "ready", "{asked_by}");
            assert_eq!(space.active_lease(runtime_id).await?, None, "{asked_by}");
            assert_eq!(
                space.lease_status(asked_for).await?,
                "released",
                "{asked_by}"
            );
            let origins_left: i64 = sql_one(
                &space.pool,
                "select count(*) from origin_instances
                 where lease_id = $1 and status <> 'released'",
                &[&asked_for],
            )
            .await?;
            assert_eq!(origins_left, 0, "{asked_by}");
            let poll = || {
                let poll = Some(json!({ "max": 1 }));
                space.call("POST", "/agent/lease", &machine.agent, poll)
            };
            assert_eq!(
                space.says_since_when_it_is_back(runtime_id).await?,
                asked_by != "Reconnect",
                "{asked_by}"
            );
            if asked_by != "Reconnect" {
                let just_back = poll().await?;
                let mut renewal = registration_body(space.project_id, runtime_id);
                renewal["capabilities"][BACK_SINCE_CAPABILITY] = json!(0);
                let (status, body) = space
                    .call("POST", "/runtime/register", &machine.renewed, Some(renewal))
                    .await?;
                assert_eq!(status, StatusCode::OK, "{asked_by}: {body}");
                let nothing = (StatusCode::OK, json!({ "jobs": [] }));
                assert_eq!([just_back, poll().await?], [nothing.clone(), nothing]);
                stay_back_for(&space.pool, &runtime_id, 241).await?;
            }
            let (status, body) = poll().await?;
            assert_eq!(status, StatusCode::OK, "{asked_by}: {body}");
            assert_eq!(body["jobs"][0]["id"], json!(job_id), "{asked_by}: {body}");
            sql(
                &space.pool,
                "delete from agent_jobs where id = $1",
                &[&job_id],
            )
            .await?;
        }

        // A machine registered under this one.
        let taken = Uuid::new_v4();
        sql(
            &space.pool,
            "insert into runtime_leases (id, project_id, runtime_id, status, scope, launched_at)
             values ($1, $2, $3, 'active', 'exclusive', now())",
            &[&taken, &space.project_id, &runtime_id],
        )
        .await?;
        sql(
            &space.pool,
            "update runtimes set active_lease_id = $2 where id = $1",
            &[&runtime_id, &taken],
        )
        .await?;
        let (status, body) = space
            .register(&machine.renewed, space.project_id, runtime_id)
            .await?;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(
            body["message"],
            json!("leaseId is required to register this runtime")
        );
        let asleep = space.run_out(&machine.renewed, NIGHT)?;
        assert_told_it_expired(
            space
                .register(&asleep, space.project_id, runtime_id)
                .await?,
            "a leased machine",
        );
        let (status, body) = space
            .call(
                "POST",
                &format!("/projects/{}/runtime/token", space.project_id),
                &space.person_token(owner)?,
                Some(json!({ "runtimeId": runtime_id })),
            )
            .await?;
        assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
        assert_eq!(space.active_lease(runtime_id).await?, Some(taken));
        assert_eq!(space.lease_status(taken).await?, "active");
        Ok(())
    })
    .await
}

/// A computer that slept past its tokens comes back on the last one it got,
/// and once more when that answer got lost, each time with one line in the log.
/// Nothing else takes that token, and no older one brings the computer back.
#[tokio::test]
async fn a_computer_that_slept_past_its_tokens_comes_back_on_the_last_one() -> anyhow::Result<()> {
    with_space("revocation-long-sleep", |space| async move {
        let (teammate, project_id) = (space.people.teammate, space.project_id);
        let id = |token: &str| {
            decode_scoped_token(&space.config, token, "runtime token")
                .map(|claims| claims.jti)
                .map_err(|error| anyhow::anyhow!("invalid runtime token: {error:?}"))
        };
        let (first, runtime_id) = space.mint(teammate, project_id, json!({})).await?;
        let machine = space.registered(&first, project_id, runtime_id).await?;
        let machine = space
            .registered(&machine.renewed, project_id, runtime_id)
            .await?;
        // It was not away: nothing holds its work back.
        assert!(!space.says_since_when_it_is_back(runtime_id).await?);
        let generation = space.generation(runtime_id).await?;
        let older = space.run_out(&first, NIGHT)?;
        let last = space.run_out(&machine.renewed, NIGHT)?;
        let agent = space.run_out(&machine.agent, NIGHT)?;

        // Awake, and after the night: work, a tunnel (which no broker serves
        // here) and a Git token.
        for (agent, runtime, expected) in [
            (&machine.agent, &machine.renewed, [200, 503, 200]),
            (&agent, &last, [401, 401, 401]),
        ] {
            let poll = Some(json!({ "max": 1 }));
            let tunnel = Some(json!({ "runtimeId": runtime_id }));
            let tunnels = format!("/projects/{project_id}/tunnels/request");
            let answers = [
                space.call("POST", "/agent/lease", agent, poll).await?,
                space.call("POST", &tunnels, runtime, tunnel).await?,
                space.git_read(runtime, project_id).await?,
            ];
            let statuses = answers.each_ref().map(|(status, _)| status.as_u16());
            assert_eq!(statuses, expected, "{answers:?}");
        }

        // The routes run on the test's own thread, and so does their log.
        let log = tempfile::NamedTempFile::new()?;
        let listening = tracing::subscriber::set_default(
            tracing_subscriber::fmt()
                .with_ansi(false)
                .with_writer(Arc::new(log.reopen()?))
                .finish(),
        );
        assert_told_it_expired(
            space.register(&older, project_id, runtime_id).await?,
            "an older token",
        );
        // An installed agent names no runtime in its request. This answer gets
        // lost, so it asks again.
        let mut request = registration_body(project_id, runtime_id);
        request["runtimeId"] = JsonValue::Null;
        let (status, body) = space
            .call("POST", "/runtime/register", &last, Some(request.clone()))
            .await?;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["runtime_id"], json!(runtime_id));
        let back = space.registered(&last, project_id, runtime_id).await?;
        drop(listening);

        // One line for each return, with how long ago its token had run out.
        // No token (each begins with eyJ) and no id of one.
        let log = std::fs::read_to_string(log.path())?;
        let computer =
            format!("runtime_id={runtime_id} project_id={project_id} expired_seconds_ago=");
        let returns: Vec<Option<i64>> = log
            .lines()
            .filter(|line| line.contains("came back on a runtime token"))
            .map(|line| line.split_once(&computer)?.1.parse().ok())
            .collect();
        let night = NIGHT..NIGHT + 600;
        assert!(
            matches!(&returns[..], [Some(a), Some(b)] if night.contains(a) && night.contains(b)),
            "{log}"
        );
        for secret in ["eyJ", &id(&machine.renewed)?, &id(&back.renewed)?] {
            assert!(!log.contains(secret), "{log}");
        }

        let (status, body) = space.git_read(&back.renewed, project_id).await?;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(space.generation(runtime_id).await?, generation);

        // The next ordinary renewal ends that token, and a computer cannot
        // name the tokens it comes back on itself.
        request["capabilities"][RUNTIME_TOKEN_IDS_CAPABILITY] = json!([id(&first)?]);
        let (status, body) = space
            .call("POST", "/runtime/register", &back.renewed, Some(request))
            .await?;
        assert_eq!(status, StatusCode::OK, "{body}");
        for (label, token) in [("the token of that night", &last), ("a named one", &older)] {
            assert_told_it_expired(space.register(token, project_id, runtime_id).await?, label);
        }
        Ok(())
    })
    .await
}

/// Where the last token of a computer that slept brings nothing back. Only a
/// deleted space and a person who can no longer write are told apart from any
/// other expired token.
#[tokio::test]
async fn a_computer_that_slept_comes_back_only_where_it_still_belongs() -> anyhow::Result<()> {
    with_space("revocation-long-sleep-refused", |space| async move {
        let (teammate, project_id) = (space.people.teammate, space.project_id);
        let team_only_id = space.team_only_project_id;
        let team_only = space.start_machine(teammate, team_only_id).await?;
        let hosted = space.start_machine(teammate, project_id).await?;
        let other = space.start_machine(teammate, project_id).await?;
        let machine = space.start_machine(teammate, project_id).await?;
        let runtime_id = machine.runtime_id;

        // A row from before the controller kept the ids: the next ordinary
        // renewal stores them.
        let without = "update runtimes set capabilities = capabilities - $2::text where id = $1";
        sql(
            &space.pool,
            without,
            &[&runtime_id, &RUNTIME_TOKEN_IDS_CAPABILITY],
        )
        .await?;
        let asleep = space.run_out(&machine.renewed, NIGHT)?;
        assert_told_it_expired(
            space.register(&asleep, project_id, runtime_id).await?,
            "a row without ids",
        );
        let machine = space
            .registered(&machine.renewed, project_id, runtime_id)
            .await?;

        let asleep = space.run_out(&machine.renewed, NIGHT)?;
        let too_long = space.run_out(&machine.renewed, COMES_BACK_WITHIN_SECONDS + 60)?;
        for (label, token, project, runtime) in [
            ("over 30 days", &too_long, project_id, runtime_id),
            ("another space", &asleep, team_only_id, runtime_id),
            ("another runtime", &asleep, project_id, other.runtime_id),
        ] {
            assert_told_it_expired(space.register(token, project, runtime).await?, label);
        }
        let almost = space.run_out(&machine.renewed, COMES_BACK_WITHIN_SECONDS - 60)?;
        let machine = space.registered(&almost, project_id, runtime_id).await?;

        // A row like a hosted machine's.
        sql(
            &space.pool,
            without,
            &[&hosted.runtime_id, &SELF_HOSTED_ACCESS_CAPABILITY],
        )
        .await?;
        sql(
            &space.pool,
            "update runtimes set provider = 'default' where id = $1",
            &[&hosted.runtime_id],
        )
        .await?;
        let token = space.run_out(&hosted.renewed, NIGHT)?;
        assert_told_it_expired(
            space
                .register(&token, project_id, hosted.runtime_id)
                .await?,
            "a hosted machine",
        );

        // Its person made a viewer where the controller did not see it, then
        // a builder again who stops it.
        let asleep = space.run_out(&machine.renewed, NIGHT)?;
        let (viewer, builder) = (Some("viewer"), Some("builder"));
        space
            .set_memberships_directly(teammate, viewer, viewer)
            .await?;
        let (status, body) = space.register(&asleep, project_id, runtime_id).await?;
        assert_refused(status, &body, StatusCode::FORBIDDEN, "a viewer's computer");
        space
            .set_memberships_directly(teammate, builder, builder)
            .await?;
        let session = space.person_token(teammate)?;
        let stop = json!({ "runtime_id": runtime_id, "reason": "desktop_runtime_stopped_by_user" });
        let (status, body) = space
            .call("POST", "/runtime/stop", &session, Some(stop))
            .await?;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_told_it_expired(
            space.register(&asleep, project_id, runtime_id).await?,
            "a stop by its person",
        );

        // Its person taken out of the team.
        let member = format!("/orgs/{}/members/{teammate}", space.org_id);
        let (status, body) = space.call("DELETE", &member, SERVICE_ROLE, None).await?;
        assert_eq!(status, StatusCode::NO_CONTENT, "{body}");
        let token = space.run_out(&team_only.renewed, NIGHT)?;
        assert_told_it_expired(
            space
                .register(&token, team_only_id, team_only.runtime_id)
                .await?,
            "a person who left",
        );

        sql(
            &space.pool,
            "update projects set status = 'deleted' where id = $1",
            &[&project_id],
        )
        .await?;
        let token = space.run_out(&other.renewed, NIGHT)?;
        let (status, body) = space.register(&token, project_id, other.runtime_id).await?;
        assert_eq!(status, StatusCode::GONE, "{body}");
        assert_eq!(body["code"], json!("space_deleted"));
        Ok(())
    })
    .await
}
