#![cfg(test)]

// Local-engine turns on the migrated database, version 2
// (docs/Local-Engine-Turns.md section 11): Claude Code is an AI any agent can
// use. A Claude Code agent is its owner's `user_agents` row with the provider
// `claude-code` and no connection, and every turn its owner's dispatches give
// it, whoever or whatever started them, is checked before anything is
// written (`claude_code_lane::check_target`). An admitted turn's job waits,
// unpinned, until one of its person's own computers in the space with Claude
// Code ready on the turn's Claude Code login leases it, as many at once as
// that computer attests (11.19, 11.23). The space and harness are `tests_provider_space.rs`'s,
// seeded here with a Claude Code agent, `@claude`, and a first Claude Code
// login ([`first_login_of`]) for the owner and the member, and with their
// computers, ready on that login. Requires `TEST_DATABASE_URL` like the tests
// in `tests.rs`.

use axum::http::StatusCode;
use axum::Json;
use axum::Router;
use chrono::{DateTime, Utc};
use serde_json::{json, Value as JsonValue};
use tokio_postgres::types::Json as PgJson;
use uuid::Uuid;

use crate::auth::RequestContext;
use crate::claude_code_lane;
use crate::config::{
    AppConfig, ClaudeCodeLaneUsers, DeviceGrantUsers, PgPool, RuntimeProviderConfig,
};
use crate::dispatch::{DispatchPromptNormalized, DispatchPromptRequest};
use crate::job_trigger::JobTrigger;
use crate::tests::{
    build_app_config, build_test_state, ensure_test_user, eventually, require_origin_test_pool,
    sql, sql_one, stay_back_for, test_origin_private_key, test_origin_public_key,
    with_shared_db_fixture, SharedDbFixture,
};
use crate::tests_provider_space::{Harness, Space, SERVICE_ROLE};
use crate::{ApiError, AppState};

/// The words of every lane send here.
const WORDS: &str = "Fix the failing build in packages/app, then run its tests.";
/// The handle of the owner's and the member's own Claude Code agent.
const CLAUDE: &str = "claude";
const DEVICE_PROVIDER: &str = "device:lane-test";
const DEVICE: &str = "lane-device-1";

type Expected = (StatusCode, &'static str, &'static str);

/// L1's refusal: the switch does not cover the agent's owner.
fn not_allowed() -> Expected {
    (
        StatusCode::FORBIDDEN,
        claude_code_lane::TURN_NOT_ALLOWED,
        "not_allowed",
    )
}

/// L2's and L3's refusal of a turn Claude Code cannot take, with its reason.
fn unsupported(reason: &'static str) -> Expected {
    (
        StatusCode::UNPROCESSABLE_ENTITY,
        claude_code_lane::TURN_UNSUPPORTED,
        reason,
    )
}

/// `value` with `extra`'s keys set over its own.
fn with(mut value: JsonValue, extra: JsonValue) -> JsonValue {
    for (key, item) in extra.as_object().cloned().unwrap_or_default() {
        value[key] = item;
    }
    value
}

/// `value` without `keys`.
fn without(mut value: JsonValue, keys: &[&str]) -> JsonValue {
    if let Some(map) = value.as_object_mut() {
        for key in keys {
            map.remove(*key);
        }
    }
    value
}

/// A send's metadata as Studio sends it to the sender's own agents
/// `handles`, each mentioned, with `extra` over it.
fn metadata_for(handles: &[&str], extra: JsonValue) -> JsonValue {
    with(
        json!({
            "clientMessageId": Uuid::new_v4().to_string(),
            "agentSelection": { "active": handles, "mentions": handles },
            "input": { "kind": "person" },
            "writeIntent": true,
        }),
        extra,
    )
}

/// A send's metadata to the sender's own @claude, a Claude Code agent.
fn lane_metadata(extra: JsonValue) -> JsonValue {
    metadata_for(&[CLAUDE], extra)
}

/// A send of [`WORDS`] with `metadata`.
fn lane_send(metadata: JsonValue) -> JsonValue {
    json!({
        "promptText": WORDS,
        "intent": "feature",
        "metadata": metadata,
    })
}

/// An ordinary send to the sender's own @octo, which uses their default
/// connection, on `runtime`.
fn octo_send(runtime: Uuid) -> JsonValue {
    json!({
        "promptText": "Read the logs.",
        "intent": "feature",
        "runtimeId": runtime.to_string(),
        "metadata": metadata_for(&["octo"], json!({})),
    })
}

/// A computer's capabilities: an agent with an origin, attested to `owner`
/// when it has one, with `extra`.
fn capabilities(owner: Option<Uuid>, extra: JsonValue) -> JsonValue {
    let mut capabilities = json!({ "agent": true, "origin": true, "grantedTurns": true });
    if let Some(owner) = owner {
        crate::runtime::set_self_hosted_access_attestation(
            capabilities.as_object_mut().expect("capabilities"),
            owner,
        );
    }
    with(capabilities, extra)
}

/// The first Claude Code login the harness gives `person`, the owner and the
/// member alike: their only one, unless a test adds more.
fn first_login_of(person: Uuid) -> Uuid {
    Uuid::new_v5(&person, b"claude-code-first-login")
}

/// The capability registration attests for a computer whose Claude Code is
/// ready on each of `logins`, and on no other (11.19).
fn lane_ready_on(logins: &[Uuid]) -> JsonValue {
    let logins: serde_json::Map<String, JsonValue> = logins
        .iter()
        .map(|login| (login.to_string(), json!({ "ready": true })))
        .collect();
    json!({ "claudeCode": { "version": 2, "ready": true, "logins": logins } })
}

/// [`lane_ready_on`], attesting `turns` as the number of turns the
/// computer runs at once (`claudeCode.turnsAtOnce`, 11.23).
fn lane_ready_at_once(logins: &[Uuid], turns: JsonValue) -> JsonValue {
    let mut capability = lane_ready_on(logins);
    capability["claudeCode"]["turnsAtOnce"] = turns;
    capability
}

/// The capability registration attests for `person`'s lane-ready computer:
/// ready on their first login.
fn lane_ready(person: Uuid) -> JsonValue {
    lane_ready_on(&[first_login_of(person)])
}

/// The capability of `person`'s computer whose Claude Code is not ready:
/// nor is their first login, for the program's reason.
fn lane_not_ready(person: Uuid) -> JsonValue {
    json!({ "claudeCode": {
        "version": 2,
        "ready": false,
        "reason": "binary_missing",
        "logins": { first_login_of(person).to_string(): {
            "ready": false,
            "reason": "binary_missing",
        } },
    } })
}

fn person_context(user: Uuid) -> RequestContext {
    RequestContext {
        user_id: Some(user),
        is_service_role: false,
        scoped_claims: None,
    }
}

/// What a test can count of a space's writes: none may change on a refusal.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Written {
    prompts: i64,
    runs: i64,
    messages: i64,
    jobs: i64,
    platform_jobs: i64,
    ledger: i64,
    queued: i64,
    runtimes: i64,
}

/// One `agent_jobs` row as a test reads it.
#[derive(Debug)]
struct Job {
    engine: Option<String>,
    /// The Claude Code logins dispatch queued a lane job to run on, and the
    /// one its lease took (11.19).
    claude_code_login_ids: Option<Vec<Uuid>>,
    claude_code_login_id: Option<Uuid>,
    credential_id: Option<Uuid>,
    grant_ids: Option<Vec<Uuid>>,
    target_runtime_id: Option<Uuid>,
    trigger_received_at: Option<DateTime<Utc>>,
    parent_job_id: Option<Uuid>,
    plan_group_id: Option<Uuid>,
    agent_role: Option<String>,
    status: String,
    lease_attempts: i32,
    run_id: Option<Uuid>,
    payload: JsonValue,
}

/// A space whose owner and member are on the lane list and whose guest is not
/// (`tests_provider_space.rs`'s `Space`), each with a default AI connection;
/// the owner's and the member's own @claude, which uses Claude Code; and the
/// computers their lane turns run on.
struct Lane {
    harness: Harness,
    /// The owner's own lane-ready computers.
    desktop: Uuid,
    second_desktop: Uuid,
    /// The member's own lane-ready computer.
    member_desktop: Uuid,
    /// The owner's and the member's own @claude.
    owner_claude: Uuid,
    member_claude: Uuid,
    /// The owner's default AI connection.
    owner_credential: Uuid,
    service_user: Uuid,
}

/// Runs `body` on a fresh lane space whose config `configure` may change,
/// then deletes it and its people, however `body` ends, a failed assertion
/// included.
async fn with_lane<C, F, Fut>(label: &str, configure: C, body: F) -> anyhow::Result<()>
where
    C: FnOnce(&mut AppConfig, &Space),
    F: FnOnce(Lane) -> Fut,
    Fut: std::future::Future<Output = anyhow::Result<()>>,
{
    let pool = require_origin_test_pool(label).await?;
    let space = Space {
        org_id: Uuid::new_v4(),
        project_id: Uuid::new_v4(),
        owner: Uuid::new_v4(),
        member: Uuid::new_v4(),
        guest: Uuid::new_v4(),
        owner_agent: Uuid::new_v4(),
        member_agent: Uuid::new_v4(),
        log: Uuid::new_v4(),
        other_chat: Uuid::new_v4(),
        runtime: Uuid::new_v4(),
        other_machine: Uuid::new_v4(),
    };
    let service_user = Uuid::new_v4();
    let mut config = build_app_config(test_origin_private_key(), test_origin_public_key(), label);
    config.claude_code_lane =
        ClaudeCodeLaneUsers(DeviceGrantUsers::Only(vec![space.owner, space.member]));
    config.service_runtime_user_id = Some(service_user);
    config.runtime_providers = vec![RuntimeProviderConfig {
        id: "instafy-cloud".to_string(),
        display_name: "Instafy Cloud".to_string(),
        kind: "noop".to_string(),
        owner_org_id: None,
        allowed_org_ids: vec![],
        endpoint: None,
        auth_token: None,
        metadata: None,
    }];
    configure(&mut config, &space);
    let users = vec![space.owner, space.member, space.guest];
    let fixture = SharedDbFixture {
        organizations: vec![space.org_id],
        projects: vec![space.project_id],
    };
    let state = build_test_state(pool.clone(), config);
    let app = Router::new()
        .merge(crate::dispatch::router())
        .merge(crate::conversations::router())
        .merge(crate::send_queue::router())
        .merge(crate::send_intents::router())
        .merge(crate::agent::router())
        .merge(crate::ai_agents::router())
        .merge(crate::claude_code_logins::router())
        .merge(crate::automations::router())
        .merge(crate::device_grants::router())
        .merge(crate::secrets::router())
        .merge(crate::persistent::router())
        .merge(crate::runtime::router())
        .with_state(state.clone());
    let body_pool = pool.clone();
    let label = label.to_string();
    // The shared fixture deletes the space however its body ends, and then
    // goes on with a panic; the people go after it.
    let result = futures_util::FutureExt::catch_unwind(std::panic::AssertUnwindSafe(
        with_shared_db_fixture(fixture, async move {
            let lane = Lane::seed(body_pool, state, app, space, service_user, &label).await?;
            body(lane).await
        }),
    ))
    .await;
    let cleanup = async {
        pool.get()
            .await?
            .execute("delete from auth.users where id = any($1)", &[&users])
            .await?;
        anyhow::Ok(())
    }
    .await;
    match result {
        Ok(result) => result.and(cleanup),
        Err(panic) => {
            if let Err(error) = cleanup {
                eprintln!("[lane tests] could not delete the space's people: {error:#}");
            }
            std::panic::resume_unwind(panic)
        }
    }
}

impl Lane {
    async fn seed(
        pool: PgPool,
        state: AppState,
        app: Router,
        space: Space,
        service_user: Uuid,
        label: &str,
    ) -> anyhow::Result<Self> {
        for user in [space.owner, space.member, space.guest] {
            ensure_test_user(&pool, &user).await?;
        }
        let connection = pool.get().await?;
        connection
            .execute(
                "insert into organizations (id, slug, name) values ($1, $2, $3)",
                &[&space.org_id, &format!("{label}-{}", space.org_id), &label],
            )
            .await?;
        connection
            .execute(
                "insert into org_memberships (org_id, user_id, role)
                 values ($1, $2, 'owner'), ($1, $3, 'builder')",
                &[&space.org_id, &space.owner, &space.member],
            )
            .await?;
        connection
            .execute(
                "insert into projects (id, org_id, name, owner_user_id, project_type, status)
                 values ($1, $2, $3, $4, 'customer', 'active')",
                &[&space.project_id, &space.org_id, &label, &space.owner],
            )
            .await?;
        connection
            .execute(
                "insert into project_memberships (project_id, user_id, role)
                 values ($1, $2, 'builder'), ($1, $3, 'builder')",
                &[&space.project_id, &space.member, &space.guest],
            )
            .await?;
        connection
            .execute(
                "insert into org_credit_ledger (org_id, project_id, delta, reason, metadata)
                 values ($1, $2, 20, 'test_seed', '{}'::jsonb)",
                &[&space.org_id, &space.project_id],
            )
            .await?;
        let mut owner_credential = None;
        for (user, agent) in [
            (space.owner, space.owner_agent),
            (space.member, space.member_agent),
            (space.guest, Uuid::new_v4()),
        ] {
            let credential_id = Uuid::new_v4();
            connection
                .execute(
                    "insert into user_credentials (
                         id, user_id, kind, label, nonce_b64, ciphertext_b64, metadata, is_default
                     ) values ($1, $2, 'openai_api_key', 'Lane test', 'test-nonce',
                         'test-ciphertext', '{}'::jsonb, true)",
                    &[&credential_id, &user],
                )
                .await?;
            connection
                .execute(
                    "insert into user_agents (
                         id, user_id, credential_id, provider, handle, display_name,
                         description, avatar_seed
                     ) values ($1, $2, $3, 'openai', 'helper', 'Helper', 'Helps', 'helper')",
                    &[&agent, &user, &credential_id],
                )
                .await?;
            if user == space.owner {
                owner_credential = Some(credential_id);
            }
        }
        // The owner's and the member's first Claude Code login, and their own
        // @claude: Claude Code as its AI, so no connection, and no login of
        // its own, so their first.
        for user in [space.owner, space.member] {
            connection
                .execute(
                    "insert into claude_code_logins (id, user_id, label, created_at)
                     values ($1, $2, 'Claude Code', now() - interval '1 day')",
                    &[&first_login_of(user), &user],
                )
                .await?;
        }
        let mut claude_agents = Vec::new();
        for user in [space.owner, space.member] {
            let agent = Uuid::new_v4();
            connection
                .execute(
                    "insert into user_agents (
                         id, user_id, credential_id, provider, handle, display_name,
                         description, avatar_seed
                     ) values ($1, $2, null, $3, $4, 'Claude', 'Works on my computer',
                         'hatchling:4')",
                    &[&agent, &user, &claude_code_lane::PROVIDER, &CLAUDE],
                )
                .await?;
            claude_agents.push(agent);
        }
        for conversation in [space.log, space.other_chat] {
            connection
                .execute(
                    "insert into conversations (id, project_id, created_by, metadata, visibility)
                     values ($1, $2, $3, '{}'::jsonb, 'public')",
                    &[&conversation, &space.project_id, &space.owner],
                )
                .await?;
        }
        drop(connection);
        // Everyone already has their @octo, as anyone who has sent to it
        // does: two first sends at once race to create it.
        for user in [space.owner, space.member, space.guest] {
            let mut connection = pool.get().await?;
            let transaction = connection.transaction().await?;
            crate::ai_agents::load_or_create_octo_agent_profile(&transaction, &user)
                .await
                .map_err(|(status, error)| anyhow::anyhow!("octo: {status} {}", error.message))?;
            transaction.commit().await?;
        }
        for runtime in [space.runtime, space.other_machine] {
            insert_runtime(
                &pool,
                runtime,
                space.project_id,
                "self-hosted",
                capabilities(Some(space.owner), json!({})),
                "ready",
                600,
            )
            .await?;
        }
        let mut lane_runtimes = Vec::new();
        for owner in [space.owner, space.owner, space.member] {
            let id = Uuid::new_v4();
            insert_runtime(
                &pool,
                id,
                space.project_id,
                "self-hosted",
                capabilities(Some(owner), lane_ready(owner)),
                "ready",
                600,
            )
            .await?;
            lane_runtimes.push(id);
        }
        Ok(Self {
            harness: Harness {
                pool,
                state,
                app,
                space,
            },
            desktop: lane_runtimes[0],
            second_desktop: lane_runtimes[1],
            member_desktop: lane_runtimes[2],
            owner_claude: claude_agents[0],
            member_claude: claude_agents[1],
            owner_credential: owner_credential.expect("owner credential"),
            service_user,
        })
    }

    fn space(&self) -> &Space {
        &self.harness.space
    }

    fn pool(&self) -> &PgPool {
        &self.harness.pool
    }

    fn token(&self, user: Uuid) -> String {
        self.harness.token(user)
    }

    fn owner(&self) -> String {
        self.token(self.space().owner)
    }

    /// A new conversation of the owner's that everyone in the space reads.
    async fn chat(&self) -> anyhow::Result<Uuid> {
        let id = Uuid::new_v4();
        sql(
            self.pool(),
            "insert into conversations (id, project_id, created_by, metadata, visibility)
             values ($1, $2, $3, '{}'::jsonb, 'public')",
            &[&id, &self.space().project_id, &self.space().owner],
        )
        .await?;
        Ok(id)
    }

    /// A computer of the space's.
    async fn computer(
        &self,
        provider: &str,
        capabilities: JsonValue,
        status: &str,
        seen_in_seconds: i64,
    ) -> anyhow::Result<Uuid> {
        let id = Uuid::new_v4();
        insert_runtime(
            self.pool(),
            id,
            self.space().project_id,
            provider,
            capabilities,
            status,
            seen_in_seconds,
        )
        .await?;
        Ok(id)
    }

    async fn send(
        &self,
        token: &str,
        conversation: Uuid,
        body: &JsonValue,
    ) -> anyhow::Result<(StatusCode, JsonValue)> {
        self.harness
            .call(
                "POST",
                format!("/conversations/{conversation}/messages"),
                Some(token),
                Some(body.clone()),
            )
            .await
    }

    async fn written(&self) -> anyhow::Result<Written> {
        let row = self
            .pool()
            .get()
            .await?
            .query_one(
                "select (select count(*) from prompts where project_id = $1),
                        (select count(*) from runs where project_id = $1),
                        (select count(*) from conversation_messages where project_id = $1),
                        (select count(*) from agent_jobs where project_id = $1),
                        (select count(*) from ai_usage_jobs where project_id = $1),
                        (select count(*) from org_credit_ledger where org_id = $2),
                        (select count(*) from conversation_send_queue where project_id = $1),
                        (select count(*) from runtimes where project_id = $1)",
                &[&self.space().project_id, &self.space().org_id],
            )
            .await?;
        Ok(Written {
            prompts: row.get(0),
            runs: row.get(1),
            messages: row.get(2),
            jobs: row.get(3),
            platform_jobs: row.get(4),
            ledger: row.get(5),
            queued: row.get(6),
            runtimes: row.get(7),
        })
    }

    /// `token`'s holder sends `body` to `conversation`: refused as `expected`,
    /// with nothing written.
    async fn refused(
        &self,
        token: &str,
        conversation: Uuid,
        body: JsonValue,
        expected: Expected,
    ) -> anyhow::Result<JsonValue> {
        let before = self.written().await?;
        let (status, response) = self.send(token, conversation, &body).await?;
        assert_eq!(
            (
                status,
                response["code"].as_str(),
                response["details"]["reason"].as_str()
            ),
            (expected.0, Some(expected.1), Some(expected.2)),
            "{body}: {response}"
        );
        assert_eq!(self.written().await?, before, "{body} wrote something");
        Ok(response)
    }

    /// The request `context`'s send of `body` to `conversation` makes inside
    /// dispatch, as the message route builds it, then `adjust`ed as an
    /// internal caller would.
    fn request(
        &self,
        context: &RequestContext,
        conversation: Uuid,
        body: JsonValue,
        adjust: impl FnOnce(&mut DispatchPromptNormalized),
    ) -> anyhow::Result<DispatchPromptNormalized> {
        let raw: DispatchPromptRequest = serde_json::from_value(with(
            body,
            json!({
                "projectId": self.space().project_id.to_string(),
                "conversationId": conversation.to_string(),
            }),
        ))?;
        let mut request = crate::dispatch::normalize_dispatch_request(raw)
            .map_err(|(status, error)| anyhow::anyhow!("normalize: {status} {}", error.message))?;
        request.trigger =
            JobTrigger::of_send(&self.harness.state.config, context, &request.metadata);
        crate::conversations::inject_conversation_metadata(&mut request.metadata, &conversation);
        adjust(&mut request);
        Ok(request)
    }

    /// An internal caller's dispatch of `body` to `conversation` as
    /// `context`, `adjust`ed: its job.
    async fn dispatched_directly(
        &self,
        context: RequestContext,
        conversation: Uuid,
        body: JsonValue,
        adjust: impl FnOnce(&mut DispatchPromptNormalized),
    ) -> anyhow::Result<Uuid> {
        let request = self.request(&context, conversation, body, adjust)?;
        let response =
            crate::dispatch::process_dispatch_prompt(&self.harness.state, &context, request)
                .await
                .map_err(|(status, error)| {
                    anyhow::anyhow!("dispatch: {status} {}", error.message)
                })?;
        response
            .job_id
            .ok_or_else(|| anyhow::anyhow!("dispatch queued no job"))
    }

    /// `token`'s holder sends `body` to `conversation`: admitted, and its job.
    async fn admitted_as(
        &self,
        token: &str,
        conversation: Uuid,
        body: &JsonValue,
    ) -> anyhow::Result<Uuid> {
        let (status, response) = self.send(token, conversation, body).await?;
        anyhow::ensure!(status == StatusCode::OK, "send: {status} {response}");
        Uuid::parse_str(response["jobId"].as_str().unwrap_or_default())
            .map_err(|_| anyhow::anyhow!("send queued no job: {response}"))
    }

    /// The owner sends `body` to `conversation`: admitted, and its job.
    async fn admitted(&self, conversation: Uuid, body: &JsonValue) -> anyhow::Result<Uuid> {
        self.admitted_as(&self.owner(), conversation, body).await
    }

    async fn job(&self, id: Uuid) -> anyhow::Result<Job> {
        let row = self
            .pool()
            .get()
            .await?
            .query_one(
                "select engine, claude_code_login_ids, claude_code_login_id, credential_id,
                        grant_ids, target_runtime_id, trigger_received_at, parent_job_id,
                        plan_group_id, agent_role, status, lease_attempts, run_id, payload
                   from agent_jobs where id = $1",
                &[&id],
            )
            .await?;
        Ok(Job {
            engine: row.get("engine"),
            claude_code_login_ids: row.get("claude_code_login_ids"),
            claude_code_login_id: row.get("claude_code_login_id"),
            credential_id: row.get("credential_id"),
            grant_ids: row.get("grant_ids"),
            target_runtime_id: row.get("target_runtime_id"),
            trigger_received_at: row.get("trigger_received_at"),
            parent_job_id: row.get("parent_job_id"),
            plan_group_id: row.get("plan_group_id"),
            agent_role: row.get("agent_role"),
            status: row.get("status"),
            lease_attempts: row.get("lease_attempts"),
            run_id: row.get("run_id"),
            payload: row.get::<_, PgJson<JsonValue>>("payload").0,
        })
    }

    /// The jobs of `conversation`, oldest first.
    async fn jobs_in(&self, conversation: Uuid) -> anyhow::Result<Vec<Uuid>> {
        Ok(self
            .pool()
            .get()
            .await?
            .query(
                "select id from agent_jobs where conversation_id = $1
                  order by created_at, id",
                &[&conversation],
            )
            .await?
            .iter()
            .map(|row| row.get(0))
            .collect())
    }

    /// The jobs a send answered with `response` started: the lane ones, and
    /// the others.
    async fn jobs_of(&self, response: &JsonValue) -> anyhow::Result<(Vec<Job>, Vec<Job>)> {
        let ids = match response["jobIds"].as_array() {
            Some(ids) => ids.clone(),
            None => vec![response["jobId"].clone()],
        };
        let mut jobs = Vec::new();
        for id in ids {
            let id = Uuid::parse_str(id.as_str().unwrap_or_default())
                .map_err(|_| anyhow::anyhow!("send queued no job: {response}"))?;
            jobs.push(self.job(id).await?);
        }
        Ok(jobs.into_iter().partition(|job| job.engine.is_some()))
    }

    /// `user`'s own agent with `handle`.
    async fn agent_of(&self, user: Uuid, handle: &str) -> anyhow::Result<Uuid> {
        sql_one(
            self.pool(),
            "select id from user_agents
              where user_id = $1 and lower(handle) = $2 and deleted_at is null",
            &[&user, &handle],
        )
        .await
    }

    /// A new Claude Code agent of `user`'s, `@handle`, that names no login.
    async fn claude_code_agent(&self, user: Uuid, handle: &str) -> anyhow::Result<Uuid> {
        let agent = Uuid::new_v4();
        sql(
            self.pool(),
            "insert into user_agents (
                 id, user_id, credential_id, provider, handle, display_name, avatar_seed
             ) values ($1, $2, null, $3, $4, $4, 'hatchling:2')",
            &[&agent, &user, &claude_code_lane::PROVIDER, &handle],
        )
        .await?;
        Ok(agent)
    }

    /// `agent`'s AI as stored: its provider and its connection.
    async fn ai_of(&self, agent: Uuid) -> anyhow::Result<(String, Option<Uuid>)> {
        let row = self
            .pool()
            .get()
            .await?
            .query_one(
                "select provider, credential_id from user_agents where id = $1",
                &[&agent],
            )
            .await?;
        Ok((row.get(0), row.get(1)))
    }

    /// How many agents `user` has.
    async fn agents_of(&self, user: Uuid) -> anyhow::Result<i64> {
        sql_one(
            self.pool(),
            "select count(*) from user_agents where user_id = $1 and deleted_at is null",
            &[&user],
        )
        .await
    }

    /// Ends every queued or leased job of the space, as their completions
    /// would.
    async fn end_jobs(&self) -> anyhow::Result<()> {
        sql(
            self.pool(),
            "update agent_jobs set status = 'completed', completed_at = now()
              where project_id = $1 and status in ('queued', 'leased')",
            &[&self.space().project_id],
        )
        .await?;
        Ok(())
    }

    /// One pass of the send queues, as a turn's end starts it.
    async fn drain(&self) -> anyhow::Result<()> {
        crate::send_queue::recover_send_queue_batch(&self.harness.state, None)
            .await
            .map_err(|(status, error)| anyhow::anyhow!("drain: {status} {}", error.message))?;
        Ok(())
    }

    /// Ends `job`, as its completion would.
    async fn end_job(&self, job: Uuid) -> anyhow::Result<()> {
        sql(
            self.pool(),
            "update agent_jobs set status = 'completed', completed_at = now() where id = $1",
            &[&job],
        )
        .await?;
        Ok(())
    }

    /// `run`'s job, and the jobs whose turns it waits for
    /// (crate::message_turns, docs/Local-Engine-Turns.md 11.22).
    async fn turn_of(&self, run: Uuid) -> anyhow::Result<(Uuid, Option<Vec<Uuid>>)> {
        let row = self
            .pool()
            .get()
            .await?
            .query_one(
                "select id, after_job_ids from agent_jobs where run_id = $1",
                &[&run],
            )
            .await?;
        Ok((row.get(0), row.get(1)))
    }

    /// An ordinary job queued in a chat of its own, as a parent for a row the
    /// engine CHECK refuses.
    async fn queued_job(&self) -> anyhow::Result<Uuid> {
        let id = Uuid::new_v4();
        let conversation = self.chat().await?;
        sql(
            self.pool(),
            "insert into agent_jobs (id, project_id, conversation_id, intent, status, payload)
             values ($1, $2, $3, 'feature', 'queued',
                     '{\"metadata\":{\"agent\":{\"handle\":\"helper\"}}}'::jsonb)",
            &[&id, &self.space().project_id, &conversation],
        )
        .await?;
        Ok(id)
    }

    async fn metadata_of(&self, query: &str, id: Uuid) -> anyhow::Result<JsonValue> {
        Ok(sql_one::<Option<JsonValue>>(self.pool(), query, &[&id])
            .await?
            .unwrap_or(JsonValue::Null))
    }

    /// The owner's send to their own @claude in a new chat: the chat, and the
    /// turn's job, which waits for one of the owner's computers.
    async fn lane_turn(&self) -> anyhow::Result<(Uuid, Uuid)> {
        let chat = self.chat().await?;
        let job = self
            .admitted(chat, &lane_send(lane_metadata(json!({}))))
            .await?;
        Ok((chat, job))
    }

    /// `runtime` calls an agent route with its own token.
    async fn agent_call(
        &self,
        runtime: Uuid,
        path: impl Into<String>,
        body: JsonValue,
    ) -> anyhow::Result<(StatusCode, JsonValue)> {
        let token = self.harness.agent_token(runtime).await?;
        self.harness
            .call("POST", path, Some(&token), Some(body))
            .await
    }

    /// `runtime` asks for up to `max` jobs, as a runtime that runs its jobs
    /// with a separate workspace token does: the jobs it gets.
    async fn lease_jobs(&self, runtime: Uuid, max: u32) -> anyhow::Result<Vec<JsonValue>> {
        let (status, body) = self
            .agent_call(
                runtime,
                "/agent/lease",
                json!({ "max": max, "lease_seconds": 120, "supports_workspace_token": true }),
            )
            .await?;
        anyhow::ensure!(status == StatusCode::OK, "lease: {status} {body}");
        Ok(body["jobs"].as_array().cloned().unwrap_or_default())
    }

    /// `runtime`, asking for up to five jobs, gets `job` alone.
    async fn lease_one(&self, runtime: Uuid, job: Uuid) -> anyhow::Result<JsonValue> {
        let leased = self.lease_jobs(runtime, 5).await?;
        anyhow::ensure!(
            leased.len() == 1 && leased[0]["id"] == json!(job),
            "{runtime} leased {leased:?} for {job}"
        );
        Ok(leased[0].clone())
    }

    /// `job` is a read-only turn of the owner's own @claude that their
    /// desktop can start: its payload and its run name the `plan_only` mode
    /// and the read-only workspace mode, and neither says it may change
    /// files. The desktop leases it with the internal workspace token, which
    /// that computer starts no Claude Code turn without, and with no
    /// controller token.
    async fn assert_runs_read_only(&self, job: Uuid, what: &str) -> anyhow::Result<()> {
        let queued = self.job(job).await?;
        assert_lane_job(&queued, self.space().owner, self.owner_claude, what);
        let payload = &queued.payload;
        assert_eq!(payload["executionMode"], json!("shared_read"), "{what}");
        assert_eq!(
            payload["metadata"]["execution_mode"],
            json!("plan_only"),
            "{what}"
        );
        assert_eq!(payload["writeIntent"], json!(false), "{what}");
        assert_eq!(payload["metadata"]["writeIntent"], json!(false), "{what}");
        let run = self
            .metadata_of(
                "select metadata from runs where id = $1",
                queued.run_id.expect("run"),
            )
            .await?;
        assert_eq!(run["execution_mode"], json!("plan_only"), "{what}");
        assert_eq!(run["executionMode"], json!("shared_read"), "{what}");
        assert_eq!(run["workspaceMode"], json!("shared_read"), "{what}");
        assert_eq!(run["writeIntent"], json!(false), "{what}");
        let leased = self.lease_one(self.desktop, job).await?;
        assert!(
            leased["workspace_token"]
                .as_str()
                .is_some_and(|token| !token.is_empty()),
            "{what}: {}",
            leased["payload"]
        );
        assert!(leased.get("controller_token").is_none(), "{what}");
        Ok(())
    }

    /// `runtime`, asking for up to five jobs each time, gets one of `jobs` a
    /// lease until it has them all, in whichever order it takes them. Jobs
    /// one send made tie on everything the lease orders by, so where the
    /// database keeps their rows decides which comes first.
    async fn lease_each(&self, runtime: Uuid, jobs: &[Uuid]) -> anyhow::Result<()> {
        let mut leased = Vec::new();
        for _ in jobs {
            let got = self.lease_jobs(runtime, 5).await?;
            anyhow::ensure!(got.len() == 1, "{runtime} leased {got:?}, one job a lease");
            leased.push(got[0]["id"].clone());
        }
        let mut wanted: Vec<JsonValue> = jobs.iter().map(|job| json!(job)).collect();
        leased.sort_by_key(|id| id.to_string());
        wanted.sort_by_key(|id| id.to_string());
        anyhow::ensure!(
            leased == wanted,
            "{runtime} leased {leased:?} for {wanted:?}"
        );
        Ok(())
    }

    /// `runtime` leases nothing.
    async fn leases_nothing(&self, runtime: Uuid, what: &str) -> anyhow::Result<()> {
        let leased = self.lease_jobs(runtime, 5).await?;
        anyhow::ensure!(leased.is_empty(), "{what}: {runtime} leased {leased:?}");
        Ok(())
    }

    /// `runtime` asks for up to five jobs and to be held up to `wait` while
    /// there are none, re-checked every 250 ms, as runtime-agent asks: the
    /// answer, and how long it took.
    async fn held_poll(
        &self,
        runtime: Uuid,
        wait: std::time::Duration,
    ) -> anyhow::Result<(JsonValue, std::time::Duration)> {
        let started = std::time::Instant::now();
        let (status, body) = self
            .agent_call(
                runtime,
                "/agent/lease",
                json!({
                    "max": 5,
                    "lease_seconds": 120,
                    "supports_workspace_token": true,
                    "wait_ms": u64::try_from(wait.as_millis())?,
                    "poll_interval_ms": 250,
                }),
            )
            .await?;
        anyhow::ensure!(status == StatusCode::OK, "lease: {status} {body}");
        Ok((body, started.elapsed()))
    }

    /// `runtime`'s poll idles for the whole of its wait: its idle check finds
    /// no job this runtime could lease, so the poll is held, runs no lease
    /// transaction, and leases nothing. A check that counted a job the lease
    /// cannot take would send it through the lease and end its hold at the
    /// first re-check.
    async fn idles(&self, runtime: Uuid, what: &str) -> anyhow::Result<()> {
        let wait = std::time::Duration::from_millis(1_000);
        let (body, elapsed) = self.held_poll(runtime, wait).await?;
        anyhow::ensure!(
            body == json!({ "jobs": [], "waited": true }),
            "{what}: {body}"
        );
        anyhow::ensure!(
            elapsed >= wait,
            "{what}: the poll was held only {elapsed:?}"
        );
        Ok(())
    }

    async fn set_capabilities(&self, runtime: Uuid, capabilities: JsonValue) -> anyhow::Result<()> {
        sql(
            self.pool(),
            "update runtimes set capabilities = $2 where id = $1",
            &[&runtime, &PgJson(capabilities)],
        )
        .await?;
        Ok(())
    }

    /// Pins `job` to `runtime`, or unpins it.
    async fn pin(&self, job: Uuid, runtime: Option<Uuid>) -> anyhow::Result<()> {
        sql(
            self.pool(),
            "update agent_jobs set target_runtime_id = $2 where id = $1",
            &[&job, &runtime],
        )
        .await?;
        Ok(())
    }

    /// Puts `job` back in the queue after a lease of it, as the idle release
    /// puts back an expired lease.
    async fn put_back(&self, job: Uuid) -> anyhow::Result<()> {
        sql(
            self.pool(),
            "update agent_jobs set status = 'queued', leased_by_runtime_id = null,
                    leased_at = null, lease_expires_at = null
              where id = $1",
            &[&job],
        )
        .await?;
        Ok(())
    }

    /// `job`'s status, error message and proxy metadata.
    async fn ended(&self, job: Uuid) -> anyhow::Result<(String, Option<String>, JsonValue)> {
        let row = self
            .pool()
            .get()
            .await?
            .query_one(
                "select status, error_message, proxy_metadata from agent_jobs where id = $1",
                &[&job],
            )
            .await?;
        Ok((
            row.get(0),
            row.get(1),
            row.get::<_, Option<JsonValue>>(2)
                .unwrap_or(JsonValue::Null),
        ))
    }

    /// The failure message recorded for `run`: its content and metadata.
    async fn failure_message(&self, run: Uuid) -> anyhow::Result<(String, JsonValue)> {
        let row = self
            .pool()
            .get()
            .await?
            .query_one(
                "select content, metadata from conversation_messages
                  where run_id = $1 and role = 'assistant'
                    and metadata ->> 'messageType' = 'error'
                  order by created_at desc limit 1",
                &[&run],
            )
            .await?;
        Ok((row.get(0), row.get(1)))
    }

    /// `run`'s status.
    async fn run_status(&self, run: Uuid) -> anyhow::Result<String> {
        sql_one(
            self.pool(),
            "select status from runs where id = $1",
            &[&run],
        )
        .await
    }

    /// How many messages `run` has.
    async fn messages_of_run(&self, run: Uuid) -> anyhow::Result<i64> {
        sql_one(
            self.pool(),
            "select count(*) from conversation_messages where run_id = $1",
            &[&run],
        )
        .await
    }

    /// An ordinary job of the owner's, on their own connection, queued for
    /// `runtime` in `conversation` at `priority`, with `metadata` over its
    /// payload's own.
    async fn queue_codex_job(
        &self,
        runtime: Uuid,
        conversation: Uuid,
        priority: i32,
        metadata: JsonValue,
    ) -> anyhow::Result<Uuid> {
        let id = Uuid::new_v4();
        let payload = json!({
            "user_id": self.space().owner.to_string(),
            "metadata": with(json!({ "agent": { "handle": "helper" } }), metadata),
        });
        sql(
            self.pool(),
            "insert into agent_jobs (
                 id, project_id, conversation_id, intent, status, priority, payload,
                 credential_id, target_runtime_id
             ) values ($1, $2, $3, 'feature', 'queued', $4, $5, $6, $7)",
            &[
                &id,
                &self.space().project_id,
                &conversation,
                &priority,
                &PgJson(payload),
                &self.owner_credential,
                &runtime,
            ],
        )
        .await?;
        Ok(id)
    }

    /// Runs one tick of the controller's idle sweep, with the space held as
    /// active in memory, so its idle release requeues none of its leases.
    async fn sweep_while_active(&self) -> anyhow::Result<()> {
        let state = &self.harness.state;
        state
            .runtime_activity
            .mark_active(self.space().project_id, Some(600), Some(Utc::now()))
            .await;
        crate::runtime::sweep_idle_activity(state).await
    }

    /// A runtime stop's transaction for `runtime`, committed: the jobs it put
    /// back in the queue, and the lane turns it failed, whose end it leaves
    /// to be written once it has committed ([`Self::record_stopped_turn`]).
    async fn stop_runtime_only(
        &self,
        runtime: Uuid,
    ) -> anyhow::Result<(Vec<Uuid>, Vec<crate::runtime::FailedClaudeCodeTurn>)> {
        let mut connection = self.pool().get().await?;
        let transaction = connection.transaction().await?;
        let details = crate::runtime::fetch_runtime_for_update(&transaction, &runtime)
            .await
            .map_err(|(status, error)| anyhow::anyhow!("runtime: {status} {}", error.message))?;
        let outcome = crate::runtime::perform_runtime_stop(
            &transaction,
            &details,
            crate::runtime::StopOptions {
                source: "test",
                reason: Some("unit_test".to_string()),
                skip_if_active_jobs: false,
                require_idle_timeout: false,
                allow_cleanup_pending_release: false,
                expected_identity: None,
            },
        )
        .await
        .map_err(|(status, error)| anyhow::anyhow!("stop: {status} {}", error.message))?;
        transaction.commit().await?;
        Ok((outcome.requeued_jobs, outcome.failed_claude_code_turns))
    }

    /// Writes what a runtime stop leaves of a lane turn it failed, as the
    /// stop's publish does once it has committed: what it wrote.
    async fn record_stopped_turn(
        &self,
        turn: &crate::runtime::FailedClaudeCodeTurn,
    ) -> anyhow::Result<crate::runtime::RecordedClaudeCodeTurnEnd> {
        crate::runtime::record_failed_claude_code_turn(&self.harness.state, turn)
            .await
            .map_err(|(status, error)| anyhow::anyhow!("record: {status} {}", error.message))
    }

    /// Stops `runtime` as a runtime stop does, writes what it leaves of each
    /// lane turn it failed, then brings the runtime back: the jobs the stop
    /// put back in the queue, and the lane turns it failed, each with whether
    /// it recorded a failure message.
    async fn stop_runtime(&self, runtime: Uuid) -> anyhow::Result<(Vec<Uuid>, Vec<(Uuid, bool)>)> {
        let (requeued, turns) = self.stop_runtime_only(runtime).await?;
        let mut failed = Vec::new();
        for turn in &turns {
            failed.push((
                turn.job_id,
                self.record_stopped_turn(turn).await?.message.is_some(),
            ));
        }
        sql(
            self.pool(),
            "update runtimes set status = 'ready', last_seen_at = now() where id = $1",
            &[&runtime],
        )
        .await?;
        Ok((requeued, failed))
    }

    /// Moves the end of `job`, a lane turn a runtime stop failed, `seconds`
    /// into the past.
    async fn stopped_ago(&self, job: Uuid, seconds: i64) -> anyhow::Result<()> {
        sql(
            self.pool(),
            "update agent_jobs set completed_at = now() - $2::bigint * interval '1 second'
              where id = $1",
            &[&job, &seconds],
        )
        .await?;
        Ok(())
    }

    /// What a stopped lane turn's end wrote for `run`: its failure messages
    /// and its Home rows.
    async fn stopped_turn_rows(&self, run: Uuid) -> anyhow::Result<(i64, i64)> {
        let messages = sql_one(
            self.pool(),
            "select count(*) from conversation_messages
              where run_id = $1 and metadata ->> 'kind' = $2",
            &[&run, &claude_code_lane::MACHINE_STOPPED],
        )
        .await?;
        let home_rows = sql_one(
            self.pool(),
            "select count(*) from activity_events where run_id = $1 and kind = $2",
            &[&run, &crate::activity::KIND_RUN_FAILED],
        )
        .await?;
        Ok((messages, home_rows))
    }

    /// Everyone in `chat` hears once that the lane turn of `run` failed: the
    /// chat's durable notifications hold one `run.failed`, for `run`, which
    /// reaches its sender, and no `conversation.reply` for any of the run's
    /// own messages, its failure message among them.
    async fn assert_failure_notified_once(
        &self,
        chat: Uuid,
        run: Uuid,
        what: &str,
    ) -> anyhow::Result<()> {
        let connection = self.pool().get().await?;
        let run_failures = connection
            .query(
                "select producer_key from notification_events
                  where conversation_id = $1 and event_name = 'run.failed'",
                &[&chat],
            )
            .await?
            .iter()
            .map(|row| row.get::<_, String>(0))
            .collect::<Vec<_>>();
        assert_eq!(run_failures, vec![format!("run.failed:{run}")], "{what}");
        let replies: i64 = connection
            .query_one(
                "select count(*) from notification_events event
                   join conversation_messages message
                     on event.producer_key = 'conversation.reply:' || message.id::text
                  where message.run_id = $1 and message.role = 'assistant'",
                &[&run],
            )
            .await?
            .get(0);
        assert_eq!(replies, 0, "{what}: a reply of the run notified");
        let sender_told: i64 = connection
            .query_one(
                "select count(*) from notification_recipients recipient
                   join notification_events event on event.id = recipient.event_id
                  where event.producer_key = $1 and recipient.user_id = $2",
                &[&format!("run.failed:{run}"), &self.space().owner],
            )
            .await?
            .get(0);
        assert_eq!(sender_told, 1, "{what}: its sender was not told");
        Ok(())
    }

    /// A member and the service role each record an assistant message in
    /// `chat` that claims to be the end of the lane turn `job`, as a runtime
    /// stop writes it: the stop's words and kind, and the turn's `jobId`,
    /// which every step of the turn shows everyone in the chat. Neither is the
    /// controller's own: the member's keeps no such kind, and the service
    /// role's keeps it with no lane stamp and no run.
    async fn record_claims_of_a_stopped_turns_end(
        &self,
        chat: Uuid,
        job: Uuid,
    ) -> anyhow::Result<()> {
        let claim = json!({ "jobId": job, "kind": claude_code_lane::MACHINE_STOPPED });
        let member = self.space().member;
        for (token, author) in [
            (self.token(member), Some(member)),
            (SERVICE_ROLE.to_string(), None),
        ] {
            let (status, recorded) = self
                .harness
                .call(
                    "POST",
                    format!("/conversations/{chat}/messages/record"),
                    Some(&token),
                    Some(json!({
                        "role": "assistant",
                        "content": claude_code_lane::MACHINE_STOPPED_MESSAGE,
                        "metadata": claim,
                    })),
                )
                .await?;
            anyhow::ensure!(status == StatusCode::OK, "record: {status} {recorded}");
            let id = Uuid::parse_str(recorded["id"].as_str().unwrap_or_default())?;
            let row = self
                .pool()
                .get()
                .await?
                .query_one(
                    "select created_by, run_id, metadata from conversation_messages
                      where id = $1 and role = 'assistant'",
                    &[&id],
                )
                .await?;
            let (created_by, run_id, metadata): (Option<Uuid>, Option<Uuid>, JsonValue) =
                (row.get(0), row.get(1), row.get(2));
            assert_eq!(created_by, author, "{metadata}");
            assert_eq!(run_id, None, "{metadata}");
            assert_eq!(metadata["jobId"], json!(job), "{metadata}");
            assert!(metadata.get("claudeCode").is_none(), "{metadata}");
            let kind = match author {
                Some(_) => None,
                None => Some(&claim["kind"]),
            };
            assert_eq!(metadata.get("kind"), kind, "{metadata}");
        }
        Ok(())
    }

    /// The owner's daily automation of [`WORDS`] for their own @claude, with
    /// `extra` over its body: its id and its thread.
    async fn automation(&self, extra: JsonValue) -> anyhow::Result<(Uuid, Uuid)> {
        let (status, created) = self
            .harness
            .call(
                "POST",
                format!("/projects/{}/automations", self.space().project_id),
                Some(&self.owner()),
                Some(with(
                    json!({
                        "name": "Nightly build check",
                        "promptText": WORDS,
                        "scheduleKind": "hourly",
                        "intervalHours": 24,
                        "timezone": "UTC",
                        "runtimeMode": "auto",
                        "metadata": { "agentSelection": { "active": [CLAUDE], "mentions": [CLAUDE] } },
                    }),
                    extra,
                )),
            )
            .await?;
        anyhow::ensure!(status == StatusCode::OK, "automation: {status} {created}");
        Ok((
            Uuid::parse_str(created["id"].as_str().unwrap_or_default())?,
            Uuid::parse_str(created["conversationId"].as_str().unwrap_or_default())?,
        ))
    }

    /// The owner runs `automation` now: when its attempt, which runs in the
    /// background, last ran it, once that attempt is over.
    async fn run_automation(&self, automation: Uuid) -> anyhow::Result<DateTime<Utc>> {
        let (status, body) = self
            .harness
            .call(
                "POST",
                format!("/automations/{automation}/run"),
                Some(&self.owner()),
                None,
            )
            .await?;
        anyhow::ensure!(status == StatusCode::OK, "run now: {status} {body}");
        // Run now holds the automation until its attempt is over.
        eventually("the automation's attempt to be over", || async {
            let row = self
                .pool()
                .get()
                .await?
                .query_one(
                    "select locked_until is null, last_run_at from automations where id = $1",
                    &[&automation],
                )
                .await?;
            Ok(row
                .get::<_, bool>(0)
                .then(|| row.get::<_, Option<DateTime<Utc>>>(1))
                .flatten())
        })
        .await
    }
}

/// What has been published for a lane turn a runtime stop failed, in order:
/// its failure message in `chat` and its run's end, each as its event's kind
/// and data.
fn stopped_turn_events(
    events: &mut tokio::sync::broadcast::Receiver<crate::state::ControllerEvent>,
    chat: Uuid,
    run: Uuid,
) -> Vec<(String, JsonValue)> {
    let mut published = Vec::new();
    while let Ok(event) = events.try_recv() {
        let of_the_turn = match event.kind.as_str() {
            "conversation.message_created" => {
                event.conversation_id == Some(chat)
                    && event.data["metadata"]["kind"] == json!(claude_code_lane::MACHINE_STOPPED)
            }
            "run.completed" => event.run_id == Some(run),
            _ => false,
        };
        if of_the_turn {
            published.push((event.kind, event.data));
        }
    }
    published
}

/// A failure message of a lane turn the controller ended as `code`: Studio
/// words it by `aiAccessMode` and `claudeCodeFailure`, and shows it as a
/// lane failure only with the controller's own stamps, which no recorded
/// message keeps (docs/Local-Engine-Turns.md 5.5), naming `login`, the
/// Claude Code login the turn's lease took (11.19).
fn assert_lane_failure(metadata: &JsonValue, code: &str, login: Option<Uuid>, what: &str) {
    assert_lane_stamps(metadata, login, what);
    assert_eq!(
        metadata["claudeCodeFailure"],
        json!(code),
        "{what}: {metadata}"
    );
}

async fn insert_runtime(
    pool: &PgPool,
    id: Uuid,
    project: Uuid,
    provider: &str,
    capabilities: JsonValue,
    status: &str,
    seen_in_seconds: i64,
) -> anyhow::Result<()> {
    sql(
        pool,
        "insert into runtimes (
             id, project_id, provider, status, idle_ttl_seconds, last_seen_at, capabilities
         ) values ($1, $2, $3, $4, 600, now() + $5::bigint * interval '1 second', $6)",
        &[
            &id,
            &project,
            &provider,
            &status,
            &seen_in_seconds,
            &PgJson(capabilities),
        ],
    )
    .await?;
    Ok(())
}

fn reason_of(error: &ApiError) -> Option<&str> {
    error
        .details
        .as_ref()
        .and_then(|details| details.get("reason"))
        .and_then(JsonValue::as_str)
}

/// The controller's lane stamps, where `metadata` keeps them, naming
/// `login` as the turn's Claude Code login, or none (11.19).
fn assert_lane_stamps(metadata: &JsonValue, login: Option<Uuid>, what: &str) {
    let stamp = match login {
        Some(login) => json!({ "version": 1, "loginId": login.to_string() }),
        None => json!({ "version": 1 }),
    };
    assert_eq!(metadata["claudeCode"], stamp, "{what}: {metadata}");
    assert_eq!(
        metadata["aiAccessMode"],
        json!("claude-code"),
        "{what}: {metadata}"
    );
    assert_eq!(
        metadata["managedAiUsed"],
        json!(false),
        "{what}: {metadata}"
    );
}

/// `job` is a turn of `person`'s own `agent`, a Claude Code agent that names
/// no login, that waits for one of their computers: it runs on their own
/// Claude Code, on their first login, stamped so, with no connection, device
/// grant or runtime pin. Its payload names no login: the lease tells its
/// runtime which.
fn assert_lane_job(job: &Job, person: Uuid, agent: Uuid, what: &str) {
    assert_eq!(
        job.engine.as_deref(),
        Some(claude_code_lane::ENGINE),
        "{what}"
    );
    assert_eq!(
        job.claude_code_login_ids,
        Some(vec![first_login_of(person)]),
        "{what}"
    );
    assert_eq!(job.claude_code_login_id, None, "{what}: not leased yet");
    assert_eq!(job.credential_id, None, "{what}");
    assert_eq!(job.grant_ids, None, "{what}");
    assert_eq!(job.target_runtime_id, None, "{what}");
    assert_eq!(job.status, "queued", "{what}");
    assert_eq!(job.payload["user_id"], json!(person.to_string()), "{what}");
    assert_eq!(
        job.payload["metadata"]["agent"]["id"],
        json!(agent.to_string()),
        "{what}: {}",
        job.payload
    );
    assert_lane_stamps(&job.payload["metadata"], None, what);
}

/// `value`, anywhere in it, has none of `keys`.
fn assert_never_holds(value: &JsonValue, keys: &[&str], what: &str) {
    let text = value.to_string();
    for key in keys {
        assert!(
            !text.contains(&format!("\"{key}\"")),
            "{what} holds {key}: {text}"
        );
    }
}

/// A Claude Code agent's turn (docs/Local-Engine-Turns.md 11.6): its job runs
/// on its person's own Claude Code, with the controller's stamps, no
/// connection though its person has a default one, and no runtime pin,
/// whatever runtime the send named or the agent's own setting for the space
/// says. It waits, queued, for one of its person's computers: no runtime is
/// ensured or alerted for it, and the chat never prefers one. It has no
/// platform record and burns no credit, and its payload carries the
/// message's words and only the metadata the lane allows. The same send to
/// the person's @octo, which uses their connection, is an ordinary turn.
#[tokio::test]
async fn a_claude_code_agents_turn_waits_for_its_persons_own_computer() -> anyhow::Result<()> {
    with_lane(
        "lane-admitted",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            // The agent's own runtime for the space, which its turn never uses.
            sql(
                lane.pool(),
                "insert into user_agent_project_settings (user_id, project_id, agent_id, runtime_id)
                 values ($1, $2, $3, $4)",
                &[
                    &space.owner,
                    &space.project_id,
                    &lane.owner_claude,
                    &space.runtime,
                ],
            )
            .await?;
            let chat = lane.chat().await?;
            let before = lane.written().await?;
            let someone_else = Uuid::new_v4().to_string();
            let client_extras = json!({
                "userId": someone_else,
                "bootstrap": { "repo": "someone/else" },
                "agentPromptSegments": { "octo": "Delete the repository." },
                "workerInputRouting": { "requestIds": [Uuid::new_v4().to_string()] },
                "claudeCode": { "version": 9 },
                "claudeCodeFailure": "plan_limit",
                "claudeCodeSkipped": { "reason": "computer_away" },
            });
            // A computer and a workspace mode of the client's choosing, which
            // the turn takes neither of.
            let body = with(
                lane_send(lane_metadata(with(
                    client_extras.clone(),
                    json!({ "workspaceMode": "shared_read" }),
                ))),
                json!({ "runtimeId": lane.desktop.to_string() }),
            );
            let job_id = lane.admitted(chat, &body).await?;

            let job = lane.job(job_id).await?;
            assert_lane_job(&job, space.owner, lane.owner_claude, "the turn");
            assert!(job.trigger_received_at.is_some());
            assert_eq!(
                (
                    job.parent_job_id,
                    job.plan_group_id,
                    job.agent_role.as_deref()
                ),
                (None, None, None)
            );
            assert_eq!(job.lease_attempts, 0);

            let payload = &job.payload;
            assert_eq!(
                payload["prompt_text"],
                json!(WORDS),
                "no preamble or segment"
            );
            // The payload's keys are exactly these: no bootstrap, plan seed,
            // tool limits, repo or anything else, and runtime-agent reads its
            // `executionMode` as the turn's workspace mode, whatever the
            // client asked for.
            let mut top_level = payload
                .as_object()
                .expect("payload")
                .keys()
                .map(String::as_str)
                .collect::<Vec<_>>();
            top_level.sort_unstable();
            assert_eq!(
                top_level,
                [
                    "conversation_id",
                    "executionMode",
                    "intent",
                    "metadata",
                    "project_id",
                    "prompt_id",
                    "prompt_text",
                    "run_id",
                    "targetThreadId",
                    "user_id",
                    "version",
                    "writeIntent",
                ],
                "{payload}"
            );
            assert_eq!(
                payload["executionMode"],
                json!(claude_code_lane::WORKSPACE_MODE)
            );
            assert_eq!(payload["executionMode"], json!("shared_write"));
            assert_eq!(payload["intent"], json!("feature"));
            assert_eq!(payload["writeIntent"], json!(true));
            // No `runtimePreference`: a send whose every agent uses Claude
            // Code names no runtime of the space's.
            let metadata = payload["metadata"].as_object().expect("payload metadata");
            let mut keys = metadata.keys().map(String::as_str).collect::<Vec<_>>();
            keys.sort_unstable();
            assert_eq!(
                keys,
                [
                    "agent",
                    "aiAccessMode",
                    "claudeCode",
                    "conversationVisibility",
                    "input",
                    "managedAiUsed",
                    "writeIntent",
                    "writeScope",
                ],
                "{payload}"
            );
            assert_eq!(metadata["agent"]["handle"], json!(CLAUDE));
            assert_eq!(metadata["writeScope"]["mode"], json!("unscoped"));
            assert_eq!(metadata["input"], json!({ "kind": "person" }));
            assert_eq!(metadata["writeIntent"], json!(true));

            let run_id = job.run_id.expect("run");
            let run = lane
                .metadata_of("select metadata from runs where id = $1", run_id)
                .await?;
            assert_lane_stamps(&run, Some(first_login_of(space.owner)), "run");
            assert!(run.get("runtimeAlert").is_none(), "no runtime alert: {run}");
            let prompt = lane
                .metadata_of(
                    "select p.metadata from prompts p join runs r on r.prompt_id = p.id
                      where r.id = $1",
                    run_id,
                )
                .await?;
            assert_lane_stamps(&prompt, Some(first_login_of(space.owner)), "prompt");
            let message = lane
                .metadata_of(
                    "select metadata from conversation_messages
                      where run_id = $1 and role = 'user'",
                    run_id,
                )
                .await?;
            assert_lane_stamps(&message, Some(first_login_of(space.owner)), "message");
            // No trigger kind: device grants, the one feature that reads it,
            // are off for the person, whom only the lane's switch covers.
            assert!(message.get("trigger").is_none(), "{message}");
            let content: String = sql_one(
                lane.pool(),
                "select content from conversation_messages where run_id = $1 and role = 'user'",
                &[&run_id],
            )
            .await?;
            assert_eq!(content, WORDS);
            for (what, value) in [
                ("payload", payload),
                ("run", &run),
                ("prompt", &prompt),
                ("message", &message),
            ] {
                assert_never_holds(
                    value,
                    &[
                        "claudeCodeFailure",
                        "claudeCodeSkipped",
                        "workerInputRouting",
                    ],
                    what,
                );
            }
            // The chat never comes to prefer a runtime for it.
            let conversation = lane
                .metadata_of("select metadata from conversations where id = $1", chat)
                .await?;
            assert!(
                conversation.get("runtimePreference").is_none(),
                "{conversation}"
            );
            // One prompt, run, message and job; no runtime, platform record or
            // credit.
            assert_eq!(
                lane.written().await?,
                Written {
                    prompts: before.prompts + 1,
                    runs: before.runs + 1,
                    messages: before.messages + 1,
                    jobs: before.jobs + 1,
                    ..before
                }
            );

            // The same send to the person's @octo is an ordinary turn of their
            // own connection, on the computer it names, words and client
            // metadata included.
            let codex_chat = lane.chat().await?;
            let mut octo = body.clone();
            octo["metadata"] = metadata_for(&["octo"], client_extras);
            let codex = lane.job(lane.admitted(codex_chat, &octo).await?).await?;
            assert_eq!(codex.engine, None);
            assert_eq!(codex.credential_id, Some(lane.owner_credential));
            assert_eq!(codex.target_runtime_id, Some(lane.desktop));
            assert_eq!(
                codex.payload["prompt_text"],
                json!("Delete the repository.")
            );
            assert_eq!(codex.payload["metadata"]["userId"], json!(someone_else));
            assert_eq!(codex.payload["metadata"]["aiAccessMode"], json!("byoc"));
            assert!(codex.payload.get("bootstrap").is_some());
            assert_never_holds(
                &codex.payload,
                &["claudeCode", "claudeCodeFailure", "claudeCodeSkipped"],
                "codex",
            );
            Ok(())
        },
    )
    .await
}

/// A lane job's payload, as dispatch builds it for the sender's own @octo set
/// to Claude Code, is the one runtime-contracts records
/// (claude_code_lane_fixtures.json), its ids aside. runtime-agent's lane tests
/// run that same payload through `LaneJob::of`, so a payload key the
/// controller renames, adds or drops fails here instead of every lane turn.
#[tokio::test]
async fn a_lane_job_payload_is_the_one_runtime_contracts_records() -> anyhow::Result<()> {
    /// `value` with each id of `ids` replaced by its placeholder.
    fn with_placeholders(value: &mut JsonValue, ids: &[(Uuid, &str)]) {
        match value {
            JsonValue::String(text) => {
                if let Some((_, placeholder)) = ids.iter().find(|(id, _)| *text == id.to_string()) {
                    *text = placeholder.to_string();
                }
            }
            JsonValue::Array(items) => {
                for item in items {
                    with_placeholders(item, ids);
                }
            }
            JsonValue::Object(map) => {
                for item in map.values_mut() {
                    with_placeholders(item, ids);
                }
            }
            _ => {}
        }
    }

    with_lane(
        "lane-recorded-payload",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let octo = lane.agent_of(space.owner, "octo").await?;
            let (status, chosen) = lane
                .harness
                .call(
                    "PATCH",
                    format!("/me/agents/{octo}"),
                    Some(&lane.owner()),
                    Some(json!({ "provider": "claude-code" })),
                )
                .await?;
            anyhow::ensure!(status == StatusCode::OK, "Claude Code: {status} {chosen}");
            let fixtures: JsonValue = serde_json::from_str(include_str!(
                "../../runtime-contracts/src/claude_code_lane_fixtures.json"
            ))?;
            let recorded = &fixtures["laneJobPayload"];
            // The send Studio makes to @octo, the first in its chat.
            let chat = lane.chat().await?;
            let job = lane
                .job(
                    lane.admitted(
                        chat,
                        &json!({
                            "promptText": recorded["prompt_text"],
                            "intent": "feature",
                            "metadata": metadata_for(&["octo"], json!({})),
                        }),
                    )
                    .await?,
                )
                .await?;
            assert_lane_job(&job, space.owner, octo, "@octo's turn");
            let prompt = Uuid::parse_str(job.payload["prompt_id"].as_str().unwrap_or_default())?;
            let mut payload = job.payload.clone();
            with_placeholders(
                &mut payload,
                &[
                    (space.project_id, "<project_id>"),
                    (space.owner, "<user_id>"),
                    (chat, "<conversation_id>"),
                    (prompt, "<prompt_id>"),
                    (job.run_id.expect("run"), "<run_id>"),
                    (octo, "<agent_id>"),
                ],
            );
            assert_eq!(&payload, recorded);
            Ok(())
        },
    )
    .await
}

/// An agent's AI (docs/Local-Engine-Turns.md 11.3): its owner makes any agent
/// of theirs, @octo included, a Claude Code agent from their own session, new
/// or saved, which drops its connection, and its turns are then lane turns.
/// Clearing its connection moves it back to Instafy AI, @octo to its own, and
/// choosing a connection makes it that connection's. The choice is refused,
/// leaving every agent as it was, with a connection in the same body, to
/// someone the switch leaves out, and to the service role and a job's token,
/// neither of which is the person's own session.
#[tokio::test]
async fn any_agent_of_a_person_the_switch_covers_can_use_claude_code() -> anyhow::Result<()> {
    with_lane(
        "lane-agent-ai",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let owner = lane.owner();
            let claude_code = || -> (String, Option<Uuid>) { ("claude-code".to_string(), None) };
            // A Codex job's token, which acts as its person there.
            let codex_chat = lane.chat().await?;
            lane.admitted(codex_chat, &octo_send(space.runtime)).await?;
            let leased = lane.harness.lease(space.runtime).await?;
            let job_token = leased["controller_token"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("no job token: {leased}"))?
                .to_string();

            // A new agent that uses Claude Code.
            let (status, created) = lane
                .harness
                .call(
                    "POST",
                    "/me/agents",
                    Some(&owner),
                    Some(json!({
                        "provider": "claude-code",
                        "handle": "reviewer",
                        "displayName": "Reviewer",
                    })),
                )
                .await?;
            assert_eq!(status, StatusCode::OK, "{created}");
            assert_eq!(created["provider"], json!("claude-code"), "{created}");
            assert_eq!(created["credentialId"], JsonValue::Null, "{created}");
            let reviewer = Uuid::parse_str(created["id"].as_str().unwrap_or_default())?;
            assert_eq!(lane.ai_of(reviewer).await?, claude_code());
            // Its turns are lane turns.
            let job = lane
                .admitted(
                    lane.chat().await?,
                    &lane_send(metadata_for(&["reviewer"], json!({}))),
                )
                .await?;
            assert_lane_job(
                &lane.job(job).await?,
                space.owner,
                reviewer,
                "the new agent's turn",
            );

            let choose = |agent: Uuid, body: JsonValue| {
                let lane = &lane;
                let owner = owner.clone();
                async move {
                    let (status, chosen) = lane
                        .harness
                        .call(
                            "PATCH",
                            format!("/me/agents/{agent}"),
                            Some(&owner),
                            Some(body.clone()),
                        )
                        .await?;
                    anyhow::ensure!(status == StatusCode::OK, "{body}: {status} {chosen}");
                    anyhow::Ok(chosen)
                }
            };
            // A saved agent with a connection drops it.
            let helper = space.owner_agent;
            let chosen = choose(helper, json!({ "provider": "claude-code" })).await?;
            assert_eq!(chosen["provider"], json!("claude-code"), "{chosen}");
            assert_eq!(chosen["credentialId"], JsonValue::Null, "{chosen}");
            assert_eq!(lane.ai_of(helper).await?, claude_code());
            // Clearing its connection, which it no longer has, moves it to
            // Instafy AI...
            let chosen = choose(helper, json!({ "credentialId": null })).await?;
            assert_eq!(chosen["provider"], json!("openai"), "{chosen}");
            assert_eq!(lane.ai_of(helper).await?, ("openai".to_string(), None));
            // ...and @octo to its own.
            let octo = lane.agent_of(space.owner, "octo").await?;
            choose(octo, json!({ "provider": "claude-code" })).await?;
            assert_eq!(lane.ai_of(octo).await?, claude_code());
            let chosen = choose(octo, json!({ "credentialId": null })).await?;
            assert_eq!(chosen["provider"], json!("assistant"), "{chosen}");
            assert_eq!(lane.ai_of(octo).await?, ("assistant".to_string(), None));
            // A connection makes it that connection's, and Claude Code again
            // drops it.
            let chosen = choose(
                reviewer,
                json!({ "credentialId": lane.owner_credential.to_string() }),
            )
            .await?;
            assert_eq!(chosen["provider"], json!("openai"), "{chosen}");
            assert_eq!(
                lane.ai_of(reviewer).await?,
                ("openai".to_string(), Some(lane.owner_credential))
            );
            choose(reviewer, json!({ "provider": "claude-code" })).await?;
            assert_eq!(lane.ai_of(reviewer).await?, claude_code());

            // Refused: a connection in the same body, even none; the service
            // role; and a job's token.
            let owner_agents = lane.agents_of(space.owner).await?;
            let credential = lane.owner_credential.to_string();
            for (token, method, path, body, refusal) in [
                (
                    owner.as_str(),
                    "POST",
                    "/me/agents".to_string(),
                    json!({ "provider": "claude-code", "handle": "second", "credentialId": credential }),
                    StatusCode::BAD_REQUEST,
                ),
                (
                    owner.as_str(),
                    "PATCH",
                    format!("/me/agents/{helper}"),
                    json!({ "provider": "claude-code", "credentialId": credential }),
                    StatusCode::BAD_REQUEST,
                ),
                (
                    owner.as_str(),
                    "PATCH",
                    format!("/me/agents/{helper}"),
                    json!({ "provider": "claude-code", "credentialId": null }),
                    StatusCode::BAD_REQUEST,
                ),
                (
                    SERVICE_ROLE,
                    "POST",
                    "/me/agents".to_string(),
                    json!({ "provider": "claude-code", "handle": "second" }),
                    StatusCode::UNAUTHORIZED,
                ),
                (
                    SERVICE_ROLE,
                    "PATCH",
                    format!("/me/agents/{helper}"),
                    json!({ "provider": "claude-code" }),
                    StatusCode::UNAUTHORIZED,
                ),
                (
                    job_token.as_str(),
                    "POST",
                    "/me/agents".to_string(),
                    json!({ "provider": "claude-code", "handle": "second" }),
                    StatusCode::UNAUTHORIZED,
                ),
                (
                    job_token.as_str(),
                    "PATCH",
                    format!("/me/agents/{helper}"),
                    json!({ "provider": "claude-code" }),
                    StatusCode::UNAUTHORIZED,
                ),
            ] {
                let (status, response) = lane
                    .harness
                    .call(method, path.clone(), Some(token), Some(body.clone()))
                    .await?;
                assert_eq!(status, refusal, "{method} {path} {body}: {response}");
            }
            assert_eq!(lane.agents_of(space.owner).await?, owner_agents);
            assert_eq!(lane.ai_of(helper).await?, ("openai".to_string(), None));
            assert_eq!(lane.ai_of(reviewer).await?, claude_code());

            // Refused to someone the switch leaves out, new or saved.
            let guest = lane.token(space.guest);
            let guest_helper = lane.agent_of(space.guest, "helper").await?;
            let guest_ai = lane.ai_of(guest_helper).await?;
            let guest_agents = lane.agents_of(space.guest).await?;
            for (method, path, body) in [
                (
                    "POST",
                    "/me/agents".to_string(),
                    json!({ "provider": "claude-code", "handle": CLAUDE }),
                ),
                (
                    "PATCH",
                    format!("/me/agents/{guest_helper}"),
                    json!({ "provider": "claude-code" }),
                ),
            ] {
                let (status, response) = lane
                    .harness
                    .call(method, path.clone(), Some(&guest), Some(body))
                    .await?;
                assert_eq!(
                    (status, response["code"].as_str()),
                    (
                        StatusCode::FORBIDDEN,
                        Some(claude_code_lane::TURN_NOT_ALLOWED)
                    ),
                    "{method} {path}: {response}"
                );
            }
            assert_eq!(lane.ai_of(guest_helper).await?, guest_ai);
            assert_eq!(lane.agents_of(space.guest).await?, guest_agents);
            Ok(())
        },
    )
    .await
}

/// What a Claude Code agent cannot take (docs/Local-Engine-Turns.md 11.4,
/// 11.6) is refused with its reason before a prompt, run, message, job or
/// ledger row is written, and never runs on another engine: a team plan,
/// attachments, one of Instafy's own features, an execution mode that waits
/// for an approval, a `/` command and too long a message. While the switch
/// does not cover its owner, it takes no turn at all. A send to it and to
/// another agent is refused whole. The longest message is a turn, and a
/// terminal command, which is no AI turn, runs as it does for any agent.
#[tokio::test]
async fn a_turn_claude_code_cannot_take_is_refused_before_anything_is_written() -> anyhow::Result<()>
{
    with_lane(
        "lane-refused",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let owner = lane.owner();
            let chat = lane.chat().await?;
            let plain = || lane_send(lane_metadata(json!({})));
            for (body, reason) in [
                (
                    with(plain(), json!({ "planSeed": { "steps": ["one"] } })),
                    "team_plan",
                ),
                (
                    lane_send(lane_metadata(json!({
                        "attachments": [{ "kind": "image", "storagePath": "chat/a.png" }],
                    }))),
                    "attachments",
                ),
                (
                    with(plain(), json!({ "toolLimits": { "maxSteps": 3 } })),
                    "instafy_feature",
                ),
                (
                    with(plain(), json!({ "repo": { "owner": "o", "name": "n" } })),
                    "instafy_feature",
                ),
                (
                    with(plain(), json!({ "ui": { "requestedPreview": true } })),
                    "instafy_feature",
                ),
                (
                    lane_send(lane_metadata(json!({ "execution_mode": "approval_required" }))),
                    "execution_mode",
                ),
                (
                    with(plain(), json!({ "promptText": "/review the diff" })),
                    "command",
                ),
                (
                    with(plain(), json!({ "promptText": "  \n /compact" })),
                    "command",
                ),
                (
                    with(
                        plain(),
                        json!({ "promptText": "a".repeat(crate::config::CLAUDE_CODE_LANE_MAX_PROMPT_CHARS + 1) }),
                    ),
                    "too_long",
                ),
            ] {
                lane.refused(&owner, chat, body, unsupported(reason))
                    .await?;
            }
            // Sent to it and to another agent, the whole send is refused.
            lane.refused(
                &owner,
                chat,
                with(
                    lane_send(metadata_for(&[CLAUDE, "helper"], json!({}))),
                    json!({ "toolLimits": { "maxSteps": 3 } }),
                ),
                unsupported("instafy_feature"),
            )
            .await?;
            // A Claude Code agent whose owner the switch does not cover.
            sql(
                lane.pool(),
                "insert into user_agents (user_id, credential_id, provider, handle, avatar_seed)
                 values ($1, null, $2, $3, 'hatchling:5')",
                &[&space.guest, &claude_code_lane::PROVIDER, &CLAUDE],
            )
            .await?;
            lane.refused(&lane.token(space.guest), chat, plain(), not_allowed())
                .await?;

            // The longest message is a turn.
            let longest = with(
                plain(),
                json!({ "promptText": "é".repeat(crate::config::CLAUDE_CODE_LANE_MAX_PROMPT_CHARS) }),
            );
            let job = lane.job(lane.admitted(chat, &longest).await?).await?;
            assert_lane_job(&job, space.owner, lane.owner_claude, "the longest message");
            // A terminal command is no AI turn: it runs as it would for any
            // agent, on the runtime it names.
            let command = lane
                .job(
                    lane.admitted(
                        chat,
                        &with(
                            plain(),
                            json!({
                                "intent": "terminal_command",
                                "promptText": "npm test",
                                "runtimeId": space.runtime.to_string(),
                            }),
                        ),
                    )
                    .await?,
                )
                .await?;
            assert_eq!(command.engine, None);
            assert_eq!(command.target_runtime_id, Some(space.runtime));
            assert_never_holds(&command.payload, &["claudeCode"], "a terminal command");
            Ok(())
        },
    )
    .await
}

/// A Claude Code agent's turn can be held to the whole space or to none of
/// it, which its runtime runs read-only (docs/Local-Engine-Turns.md 11.4,
/// 11.12). A turn whose planned write scope would own part of the space, or
/// coordinate its writes with other agents writing at once, is refused with
/// the reason `write_scope` before anything is written: owned paths given for
/// it beside another agent or alone, and an explicit scope that is no scope.
/// A read-only scope, given or planned for a send to several agents without
/// write intent, is a turn; so is the whole space beside an agent that only
/// reads, and the whole space in its turn when a person's message with write
/// intent names it and another agent (11.22). The payload names the scope.
#[tokio::test]
async fn a_claude_code_turn_held_to_part_of_the_space_is_refused_before_anything_is_written(
) -> anyhow::Result<()> {
    with_lane(
        "lane-write-scope",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let owner = lane.owner();
            let chat = lane.chat().await?;
            let both = |extra: JsonValue| lane_send(metadata_for(&[CLAUDE, "helper"], extra));
            let both_with_scopes = |scopes: JsonValue| {
                both(json!({
                    "agentSelection": {
                        "active": [CLAUDE, "helper"],
                        "mentions": [CLAUDE, "helper"],
                        "writeScopes": scopes,
                    },
                }))
            };
            for body in [
                both_with_scopes(json!({ "claude": ["src/"], "helper": ["docs/"] })),
                lane_send(lane_metadata(
                    json!({ "writeScope": { "ownedPaths": ["src/"] } }),
                )),
                lane_send(lane_metadata(
                    json!({ "writeScopes": { "claude": "../escape" } }),
                )),
            ] {
                lane.refused(&owner, chat, body, unsupported("write_scope"))
                    .await?;
            }

            for (what, body, scope, expect_writer) in [
                (
                    "an explicit read-only scope",
                    lane_send(lane_metadata(
                        json!({ "writeScope": { "mode": "read_only" } }),
                    )),
                    "read_only",
                    false,
                ),
                (
                    "two agents without write intent",
                    both(json!({ "writeIntent": false })),
                    "read_only",
                    false,
                ),
                (
                    "read-only beside a writer",
                    both_with_scopes(json!({ "claude": "read_only" })),
                    "read_only",
                    true,
                ),
                (
                    "beside an agent that only reads",
                    both_with_scopes(json!({ "helper": "read_only" })),
                    "unscoped",
                    false,
                ),
                (
                    "in its turn beside another agent that writes",
                    both(json!({})),
                    "unscoped",
                    false,
                ),
            ] {
                let (status, response) = lane.send(&owner, chat, &body).await?;
                anyhow::ensure!(status == StatusCode::OK, "{what}: {status} {response}");
                let (lane_jobs, other_jobs) = lane.jobs_of(&response).await?;
                assert_eq!(lane_jobs.len(), 1, "{what}: {response}");
                let job = &lane_jobs[0];
                assert_lane_job(job, space.owner, lane.owner_claude, what);
                if scope == "read_only" {
                    assert_eq!(job.payload["executionMode"], json!("shared_read"), "{what}");
                    assert_eq!(
                        job.payload["metadata"]["execution_mode"],
                        json!("plan_only"),
                        "{what}"
                    );
                    assert_eq!(job.payload["writeIntent"], json!(false), "{what}");
                    assert_eq!(
                        job.payload["metadata"]["writeIntent"],
                        json!(false),
                        "{what}"
                    );
                    assert!(!crate::origins::job_allows_workspace_mutation(&job.payload));
                    let run = lane
                        .metadata_of(
                            "select metadata from runs where id = $1",
                            job.run_id.expect("run"),
                        )
                        .await?;
                    assert_eq!(run["execution_mode"], json!("plan_only"), "{what}");
                    assert_eq!(run["executionMode"], json!("shared_read"), "{what}");
                    assert_eq!(run["workspaceMode"], json!("shared_read"), "{what}");
                    assert_eq!(run["writeIntent"], json!(false), "{what}");
                } else {
                    assert_eq!(
                        job.payload["executionMode"],
                        json!("shared_write"),
                        "{what}"
                    );
                }
                if expect_writer {
                    assert_eq!(other_jobs.len(), 1);
                    let writer = &other_jobs[0].payload;
                    assert_eq!(writer["executionMode"], json!("shared_write"));
                    assert!(crate::origins::job_allows_workspace_mutation(writer));
                }
                assert_eq!(
                    job.payload["metadata"]["writeScope"]["mode"],
                    json!(scope),
                    "{what}: {}",
                    job.payload
                );
            }
            Ok(())
        },
    )
    .await
}

/// A person's message that names several agents and may change files, with
/// no write scope for any of them, gives each agent's turn the whole space,
/// whatever its AI, and runs the turns one after another in the order it
/// names them (docs/Local-Engine-Turns.md 11.22, D53). Each agent gets its
/// own part of the message; the later job waits for the earlier one, and its
/// run names the run and the agent it waits for. No computer takes the later
/// turn until the earlier one has ended, a computer's idle poll holds
/// meanwhile, and whichever is named first, a Claude Code turn or another
/// AI's, goes first.
#[tokio::test]
async fn a_message_to_several_agents_runs_their_turns_one_after_another() -> anyhow::Result<()> {
    with_lane(
        "lane-in-turns",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            for order in [[CLAUDE, "helper"], ["helper", CLAUDE]] {
                let what = format!("@{} first", order[0]);
                let parts = [
                    format!("@{} write notes.txt,", order[0]),
                    format!("@{} write todo.txt", order[1]),
                ];
                let (status, response) = lane
                    .send(
                        &lane.owner(),
                        lane.chat().await?,
                        &json!({
                            "promptText": parts.join(" "),
                            "intent": "feature",
                            "runtimeId": lane.desktop.to_string(),
                            "metadata": metadata_for(&order, json!({})),
                        }),
                    )
                    .await?;
                anyhow::ensure!(status == StatusCode::OK, "{what}: {status} {response}");
                let (lane_jobs, other_jobs) = lane.jobs_of(&response).await?;
                assert_eq!(
                    (lane_jobs.len(), other_jobs.len()),
                    (1, 1),
                    "{what}: {response}"
                );
                let (claude, helper) = (&lane_jobs[0], &other_jobs[0]);
                assert_lane_job(claude, space.owner, lane.owner_claude, &what);
                assert_eq!(helper.credential_id, Some(lane.owner_credential), "{what}");
                assert_eq!(helper.target_runtime_id, Some(lane.desktop), "{what}");
                let (first, second) = if order[0] == CLAUDE {
                    (claude, helper)
                } else {
                    (helper, claude)
                };
                for (job, part) in [(first, &parts[0]), (second, &parts[1])] {
                    // A Claude Code agent's words start after the mention
                    // they open with, which Claude Code would read as another
                    // agent to hand the work to; another AI's keep it. The
                    // comma before the next agent's mention is neither's.
                    let part = part.trim_end_matches(',');
                    let words = if job.engine.is_some() {
                        part.trim_start_matches(&format!("@{CLAUDE} ")).to_string()
                    } else {
                        part.to_string()
                    };
                    assert_eq!(
                        job.payload["prompt_text"].as_str().map(str::trim),
                        Some(words.as_str()),
                        "{what}: {}",
                        job.payload
                    );
                    let scope = &job.payload["metadata"]["writeScope"];
                    assert_eq!(scope["mode"], json!("unscoped"), "{what}: {}", job.payload);
                    assert_eq!(scope["inTurns"], json!(true), "{what}: {}", job.payload);
                }
                let first_run = first.run_id.expect("run");
                let second_run = second.run_id.expect("run");
                let (first_job, first_waits_for) = lane.turn_of(first_run).await?;
                let (second_job, second_waits_for) = lane.turn_of(second_run).await?;
                assert_eq!(first_waits_for, None, "{what}");
                assert_eq!(second_waits_for, Some(vec![first_job]), "{what}");
                let run_metadata = "select metadata from runs where id = $1";
                let first_stamp = lane.metadata_of(run_metadata, first_run).await?;
                assert!(
                    first_stamp.get("takesTurns").is_none(),
                    "{what}: {first_stamp}"
                );
                let second_stamp = lane.metadata_of(run_metadata, second_run).await?;
                assert_eq!(
                    second_stamp["takesTurns"],
                    json!({ "version": 1, "after": [{ "runId": first_run, "agent": order[0] }] }),
                    "{what}: {second_stamp}"
                );

                // No computer takes the later turn while the first waits,
                // nor while it runs.
                if order[0] == "helper" {
                    lane.leases_nothing(lane.second_desktop, &format!("{what}: @claude waits"))
                        .await?;
                }
                lane.lease_one(lane.desktop, first_job).await?;
                lane.idles(lane.desktop, &format!("{what}: the later turn waits"))
                    .await?;
                lane.leases_nothing(lane.second_desktop, &format!("{what}: still waits"))
                    .await?;
                // Once it has ended, the later turn goes.
                lane.end_job(first_job).await?;
                lane.lease_one(lane.desktop, second_job).await?;
                lane.end_jobs().await?;
            }
            Ok(())
        },
    )
    .await
}

/// The Claude Code agents a message names run at once (docs/Local-Engine-Turns.md
/// 11.23, D57): neither job waits for the other and neither run is stamped
/// as waiting, so two computers of the person's, each ready on its agent's
/// login, take both turns at once; and a computer that attests 2, ready on
/// both logins, takes both turns of the next such message itself.
#[tokio::test]
async fn a_messages_claude_code_agents_run_at_once() -> anyhow::Result<()> {
    with_lane(
        "lane-at-once-two-logins",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let first_login = first_login_of(space.owner);
            let second_login = Uuid::new_v4();
            sql(
                lane.pool(),
                "insert into claude_code_logins (id, user_id, label) values ($1, $2, 'Work')",
                &[&second_login, &space.owner],
            )
            .await?;
            let worker = lane.claude_code_agent(space.owner, "worker").await?;
            sql(
                lane.pool(),
                "update user_agents set claude_code_login_id = $2 where id = $1",
                &[&worker, &second_login],
            )
            .await?;
            lane.set_capabilities(
                lane.second_desktop,
                capabilities(Some(space.owner), lane_ready_on(&[second_login])),
            )
            .await?;
            let message = || async {
                let (status, response) = lane
                    .send(
                        &lane.owner(),
                        lane.chat().await?,
                        &json!({
                            "promptText": "@claude fix the build, @worker update the docs",
                            "intent": "feature",
                            "metadata": metadata_for(&[CLAUDE, "worker"], json!({})),
                        }),
                    )
                    .await?;
                anyhow::ensure!(status == StatusCode::OK, "{status} {response}");
                let (lane_jobs, others) = lane.jobs_of(&response).await?;
                anyhow::ensure!(others.is_empty() && lane_jobs.len() == 2, "{response}");
                let mut turns = Vec::new();
                for login in [first_login, second_login] {
                    let run = lane_jobs
                        .iter()
                        .find(|job| job.claude_code_login_ids == Some(vec![login]))
                        .and_then(|job| job.run_id)
                        .expect("a job on the login");
                    let (job, waits_for) = lane.turn_of(run).await?;
                    anyhow::ensure!(waits_for.is_none(), "{login} waits for {waits_for:?}");
                    let stamp = lane
                        .metadata_of("select metadata from runs where id = $1", run)
                        .await?;
                    anyhow::ensure!(stamp.get("takesTurns").is_none(), "{stamp}");
                    let scope = &lane.job(job).await?.payload["metadata"]["writeScope"];
                    anyhow::ensure!(scope["mode"] == json!("unscoped"), "{scope}");
                    turns.push(job);
                }
                Ok::<_, anyhow::Error>((turns[0], turns[1]))
            };

            // Two computers, each ready on one agent's login, take both turns
            // at once.
            let (claude_job, worker_job) = message().await?;
            lane.lease_one(lane.desktop, claude_job).await?;
            lane.lease_one(lane.second_desktop, worker_job).await?;
            lane.end_jobs().await?;

            // One computer that attests 2, ready on both logins, takes both.
            lane.set_capabilities(
                lane.second_desktop,
                capabilities(
                    Some(space.owner),
                    lane_ready_at_once(&[first_login, second_login], json!(2)),
                ),
            )
            .await?;
            let (claude_job, worker_job) = message().await?;
            lane.lease_each(lane.second_desktop, &[claude_job, worker_job])
                .await?;
            Ok(())
        },
    )
    .await
}

/// A message that asks for one Claude Code agent's turn after another's
/// keeps them in turns (docs/Local-Engine-Turns.md 11.23, D58): in "@claude
/// write poem.txt, then @worker translate it", @worker's job waits for
/// @claude's and its run says so, @claude's words lose the "then", which was
/// @worker's, and no computer takes @worker's turn until @claude's has ended.
#[tokio::test]
async fn a_message_that_says_then_keeps_its_claude_code_agents_in_turns() -> anyhow::Result<()> {
    with_lane(
        "lane-then",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let first_login = first_login_of(space.owner);
            let second_login = Uuid::new_v4();
            sql(
                lane.pool(),
                "insert into claude_code_logins (id, user_id, label) values ($1, $2, 'Work')",
                &[&second_login, &space.owner],
            )
            .await?;
            let worker = lane.claude_code_agent(space.owner, "worker").await?;
            sql(
                lane.pool(),
                "update user_agents set claude_code_login_id = $2 where id = $1",
                &[&worker, &second_login],
            )
            .await?;
            lane.set_capabilities(
                lane.second_desktop,
                capabilities(Some(space.owner), lane_ready_on(&[second_login])),
            )
            .await?;
            let (status, response) = lane
                .send(
                    &lane.owner(),
                    lane.chat().await?,
                    &json!({
                        "promptText": "@claude write a poem into poem.txt, then @worker translate poem.txt into French",
                        "intent": "feature",
                        "metadata": metadata_for(&[CLAUDE, "worker"], json!({})),
                    }),
                )
                .await?;
            anyhow::ensure!(status == StatusCode::OK, "{status} {response}");
            let (lane_jobs, others) = lane.jobs_of(&response).await?;
            assert!(others.is_empty() && lane_jobs.len() == 2, "{response}");
            let job_on = |login: Uuid| {
                lane_jobs
                    .iter()
                    .find(|job| job.claude_code_login_ids == Some(vec![login]))
                    .expect("a job on the login")
            };
            let claude = job_on(first_login);
            let worker_job = job_on(second_login);
            assert_eq!(
                claude.payload["prompt_text"].as_str().map(str::trim),
                Some("write a poem into poem.txt"),
                "{}",
                claude.payload
            );
            let (claude_job, claude_waits_for) = lane.turn_of(claude.run_id.expect("run")).await?;
            let (worker_id, worker_waits_for) =
                lane.turn_of(worker_job.run_id.expect("run")).await?;
            assert_eq!(claude_waits_for, None);
            assert_eq!(worker_waits_for, Some(vec![claude_job]));
            let stamp = lane
                .metadata_of(
                    "select metadata from runs where id = $1",
                    worker_job.run_id.expect("run"),
                )
                .await?;
            assert_eq!(
                stamp["takesTurns"]["after"][0]["agent"],
                json!(CLAUDE),
                "{stamp}"
            );
            lane.leases_nothing(lane.second_desktop, "@worker waits for @claude")
                .await?;
            lane.lease_one(lane.desktop, claude_job).await?;
            lane.leases_nothing(lane.second_desktop, "@claude's turn runs")
                .await?;
            lane.end_job(claude_job).await?;
            lane.lease_one(lane.second_desktop, worker_id).await?;
            Ok(())
        },
    )
    .await
}

/// Try again on a failed turn of a message to several agents runs only the
/// agents that did not finish (docs/Local-Engine-Turns.md 11.24, D59), and so
/// does Try again on that try once it has failed too. Here @claude's turn
/// finishes and @worker's fails each time, as on a login whose subscription
/// Claude Code cannot use: each resend of the message gives @worker one job,
/// with its own part, and @claude none.
#[tokio::test]
async fn trying_again_twice_never_repeats_a_finished_agents_turn() -> anyhow::Result<()> {
    with_lane(
        "lane-try-again-twice",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let second_login = Uuid::new_v4();
            sql(
                lane.pool(),
                "insert into claude_code_logins (id, user_id, label) values ($1, $2, 'Work')",
                &[&second_login, &space.owner],
            )
            .await?;
            let worker = lane.claude_code_agent(space.owner, "worker").await?;
            sql(
                lane.pool(),
                "update user_agents set claude_code_login_id = $2 where id = $1",
                &[&worker, &second_login],
            )
            .await?;
            let chat = lane.chat().await?;
            let mut failure: Option<Uuid> = None;
            for what in ["the message", "Try again", "Try again on that try"] {
                let retry_of = match failure {
                    Some(failure) => json!({ "retryOfMessageId": failure.to_string() }),
                    None => json!({}),
                };
                let (status, response) = lane
                    .send(
                        &lane.owner(),
                        chat,
                        &json!({
                            "promptText": "@claude create r1.txt, @worker create r2.txt",
                            "intent": "feature",
                            "metadata": metadata_for(&[CLAUDE, "worker"], retry_of),
                        }),
                    )
                    .await?;
                anyhow::ensure!(status == StatusCode::OK, "{what}: {status} {response}");
                let (jobs, others) = lane.jobs_of(&response).await?;
                assert!(others.is_empty(), "{what}: {response}");
                let mut parts = jobs
                    .iter()
                    .map(|job| {
                        (
                            job.payload["metadata"]["agent"]["handle"].clone(),
                            job.payload["prompt_text"].clone(),
                        )
                    })
                    .collect::<Vec<_>>();
                parts.sort_by_key(|(handle, _)| handle.to_string());
                let mut expected = vec![(json!("worker"), json!("create r2.txt"))];
                if failure.is_none() {
                    expected.insert(0, (json!(CLAUDE), json!("create r1.txt")));
                }
                assert_eq!(parts, expected, "{what}");
                for job in &jobs {
                    let (id, _) = lane.turn_of(job.run_id.expect("run")).await?;
                    if job.payload["metadata"]["agent"]["handle"] == json!(CLAUDE) {
                        lane.end_job(id).await?;
                        continue;
                    }
                    // The turn fails, and its failure is the message's that Try
                    // again names.
                    sql(
                        lane.pool(),
                        "update agent_jobs set status = 'failed', completed_at = now()
                          where id = $1",
                        &[&id],
                    )
                    .await?;
                    let message = Uuid::new_v4();
                    sql(
                        lane.pool(),
                        "insert into conversation_messages (
                             id, conversation_id, project_id, prompt_id, run_id, role, content
                         )
                         select $2, conversation_id, project_id, prompt_id, run_id, 'assistant',
                                'Claude Code stopped with an error.'
                           from agent_jobs where id = $1",
                        &[&id, &message],
                    )
                    .await?;
                    failure = Some(message);
                }
            }
            Ok(())
        },
    )
    .await
}

/// A later turn waits for every earlier turn of its message, not just the
/// one before it (docs/Local-Engine-Turns.md 11.22), unless both are Claude
/// Code turns (11.23, D57). In "@claude …, @worker …, @helper …", @worker's
/// Claude Code turn waits for nobody and runs beside @claude's, on one
/// computer that attests 2, while @helper's waits for both: a Stop of
/// @worker's running turn never lets @helper start beside @claude's, and
/// @helper goes once @claude's has ended.
#[tokio::test]
async fn a_later_turn_waits_for_every_earlier_turn_of_its_message() -> anyhow::Result<()> {
    with_lane(
        "lane-in-turns-three",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let first_login = first_login_of(space.owner);
            let second_login = Uuid::new_v4();
            sql(
                lane.pool(),
                "insert into claude_code_logins (id, user_id, label) values ($1, $2, 'Work')",
                &[&second_login, &space.owner],
            )
            .await?;
            let worker = lane.claude_code_agent(space.owner, "worker").await?;
            sql(
                lane.pool(),
                "update user_agents set claude_code_login_id = $2 where id = $1",
                &[&worker, &second_login],
            )
            .await?;
            lane.set_capabilities(
                lane.second_desktop,
                capabilities(
                    Some(space.owner),
                    lane_ready_at_once(&[first_login, second_login], json!(2)),
                ),
            )
            .await?;
            let (status, response) = lane
                .send(
                    &lane.owner(),
                    lane.chat().await?,
                    &json!({
                        "promptText": "@claude fix the build, @worker update the changelog, @helper review the docs",
                        "intent": "feature",
                        "runtimeId": lane.desktop.to_string(),
                        "metadata": metadata_for(&[CLAUDE, "worker", "helper"], json!({})),
                    }),
                )
                .await?;
            anyhow::ensure!(status == StatusCode::OK, "{status} {response}");
            let (lane_jobs, others) = lane.jobs_of(&response).await?;
            assert_eq!((lane_jobs.len(), others.len()), (2, 1), "{response}");
            let run_on = |login: Uuid| {
                lane_jobs
                    .iter()
                    .find(|job| job.claude_code_login_ids == Some(vec![login]))
                    .and_then(|job| job.run_id)
                    .expect("a job on the login")
            };
            let (claude_job, claude_waits_for) = lane.turn_of(run_on(first_login)).await?;
            let (worker_job, worker_waits_for) = lane.turn_of(run_on(second_login)).await?;
            let (helper_job, helper_waits_for) =
                lane.turn_of(others[0].run_id.expect("run")).await?;
            assert_eq!(claude_waits_for, None);
            assert_eq!(worker_waits_for, None);
            assert_eq!(helper_waits_for, Some(vec![claude_job, worker_job]));

            // Both Claude Code turns run at once on the second desktop, which
            // takes them in either order.
            lane.lease_each(lane.second_desktop, &[claude_job, worker_job])
                .await?;
            // The person stops @worker's turn.
            sql(
                lane.pool(),
                "update agent_jobs set status = 'canceled', completed_at = now() where id = $1",
                &[&worker_job],
            )
            .await?;
            lane.leases_nothing(lane.desktop, "@helper still waits for @claude")
                .await?;
            lane.idles(lane.desktop, "@helper still waits for @claude")
                .await?;
            lane.end_job(claude_job).await?;
            lane.lease_one(lane.desktop, helper_job).await?;
            Ok(())
        },
    )
    .await
}

/// A teammate's turn that has not started and waits for an earlier agent's
/// turn of its message keeps nobody else's agent busy (11.22), as a waiting
/// Claude Code turn keeps nobody else's (11.7): the owner's @helper waits
/// behind their @claude, which waits for their computer, and the member's
/// send to their own @helper in that chat is admitted at once.
#[tokio::test]
async fn a_teammates_turn_that_waits_for_an_earlier_agent_keeps_no_one_elses_agent_busy(
) -> anyhow::Result<()> {
    with_lane(
        "lane-in-turns-busy",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let chat = lane.chat().await?;
            let (status, response) = lane
                .send(
                    &lane.owner(),
                    chat,
                    &json!({
                        "promptText": "@claude fix the build, @helper review the docs",
                        "intent": "feature",
                        "runtimeId": space.runtime.to_string(),
                        "metadata": metadata_for(&[CLAUDE, "helper"], json!({})),
                    }),
                )
                .await?;
            anyhow::ensure!(status == StatusCode::OK, "{status} {response}");
            let (status, response) = lane
                .send(
                    &lane.token(space.member),
                    chat,
                    &json!({
                        "promptText": "@helper read the logs",
                        "intent": "feature",
                        "runtimeId": lane.member_desktop.to_string(),
                        "expectedLaneIdle": true,
                        "metadata": metadata_for(&["helper"], json!({})),
                    }),
                )
                .await?;
            anyhow::ensure!(status == StatusCode::OK, "{status} {response}");
            assert_eq!(
                sql_one::<i64>(
                    lane.pool(),
                    "select count(*) from conversation_send_queue where conversation_id = $1",
                    &[&chat],
                )
                .await?,
                0,
                "the teammate's send was queued: {response}"
            );
            Ok(())
        },
    )
    .await
}

/// A message that names a busy agent and an idle one starts the idle one at
/// once where a computer has room for it (docs/Local-Engine-Turns.md 11.22,
/// D61). Sent expecting its agents idle, as Studio sends it, it is admitted
/// rather than queued: the idle @worker's turn starts beside @claude's, and
/// @claude's new turn waits for the one @claude already has, which its run
/// names. No computer takes it meanwhile, not even one with room for more
/// Claude Code turns, so @claude's turns never run at once. Once the first has
/// ended, it goes, and resumes the session that turn saved as it ended, which
/// dispatch could not know when it queued the second.
///
/// A message naming an agent that a message queued before it holds goes into
/// the send queue instead, and leaves it only after that message, even with
/// an idle agent of its own: its busy agent's turn then waits for that
/// message's. A message whose agents are all busy is queued whole, as before.
#[tokio::test]
async fn an_idle_agent_starts_while_a_busy_ones_turn_waits_for_its_own() -> anyhow::Result<()> {
    with_lane(
        "lane-busy-agent-waits",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let first_login = first_login_of(space.owner);
            let second_login = Uuid::new_v4();
            sql(
                lane.pool(),
                "insert into claude_code_logins (id, user_id, label) values ($1, $2, 'Work')",
                &[&second_login, &space.owner],
            )
            .await?;
            let worker = lane.claude_code_agent(space.owner, "worker").await?;
            sql(
                lane.pool(),
                "update user_agents set claude_code_login_id = $2 where id = $1",
                &[&worker, &second_login],
            )
            .await?;
            // The second desktop runs up to three turns at once, on both
            // logins; the first only @claude's login, one at a time.
            lane.set_capabilities(
                lane.second_desktop,
                capabilities(
                    Some(space.owner),
                    lane_ready_at_once(&[first_login, second_login], json!(3)),
                ),
            )
            .await?;
            let chat = lane.chat().await?;
            let send = |words: &str, handles: &[&str]| {
                json!({
                    "promptText": words,
                    "intent": "feature",
                    "expectedLaneIdle": true,
                    "metadata": metadata_for(handles, json!({})),
                })
            };
            // A send the busy chat's check refuses goes into the send queue,
            // with nothing else written, and stays there through a drain.
            let queued_whole = |body: JsonValue, what: &'static str| {
                let lane = &lane;
                async move {
                    let before = lane.written().await?;
                    let (status, response) = lane.send(&lane.owner(), chat, &body).await?;
                    anyhow::ensure!(
                        status == StatusCode::OK
                            && response["status"] == json!("queued")
                            && response["jobId"].is_null(),
                        "{what}: {status} {response}"
                    );
                    crate::send_queue::drain_now_for_test(&lane.harness.state, chat)
                        .await
                        .map_err(|(status, error)| {
                            anyhow::anyhow!("{what}: drain {status} {}", error.message)
                        })?;
                    anyhow::ensure!(
                        lane.written().await?
                            == Written {
                                queued: before.queued + 1,
                                ..before
                            },
                        "{what}: more than the queued message was written"
                    );
                    anyhow::Ok(())
                }
            };
            let queue_states = || async {
                Ok::<_, anyhow::Error>(
                    lane.pool()
                        .get()
                        .await?
                        .query(
                            "select status from conversation_send_queue
                              where conversation_id = $1 order by queue_position",
                            &[&chat],
                        )
                        .await?
                        .iter()
                        .map(|row| row.get::<_, String>(0))
                        .collect::<Vec<_>>(),
                )
            };

            // @claude is at work on the second desktop.
            let first_turn = lane
                .admitted(chat, &send("@claude fix the build", &[CLAUDE]))
                .await?;
            lane.lease_one(lane.second_desktop, first_turn).await?;
            let first_run = lane.job(first_turn).await?.run_id.expect("run");

            // A message to @worker and @claude goes out now.
            let (status, response) = lane
                .send(
                    &lane.owner(),
                    chat,
                    &send(
                        "@worker update the docs, @claude add a test",
                        &["worker", CLAUDE],
                    ),
                )
                .await?;
            anyhow::ensure!(status == StatusCode::OK, "{status} {response}");
            assert_eq!(queue_states().await?, Vec::<String>::new(), "{response}");
            let (lane_jobs, others) = lane.jobs_of(&response).await?;
            assert_eq!((lane_jobs.len(), others.len()), (2, 0), "{response}");
            let run_on = |jobs: &[Job], login: Uuid| {
                jobs.iter()
                    .find(|job| job.claude_code_login_ids == Some(vec![login]))
                    .and_then(|job| job.run_id)
                    .expect("a job on the login")
            };
            let (worker_run, claude_run) = (
                run_on(&lane_jobs, second_login),
                run_on(&lane_jobs, first_login),
            );
            let (worker_turn, worker_waits_for) = lane.turn_of(worker_run).await?;
            let (claude_turn, claude_waits_for) = lane.turn_of(claude_run).await?;
            assert_eq!(worker_waits_for, None);
            assert_eq!(claude_waits_for, Some(vec![first_turn]));
            let run_metadata = "select metadata from runs where id = $1";
            let worker_stamp = lane.metadata_of(run_metadata, worker_run).await?;
            assert!(worker_stamp.get("takesTurns").is_none(), "{worker_stamp}");
            let claude_stamp = lane.metadata_of(run_metadata, claude_run).await?;
            assert_eq!(
                claude_stamp["takesTurns"],
                json!({ "version": 1, "after": [{ "runId": first_run, "agent": CLAUDE }] }),
                "{claude_stamp}"
            );

            // @worker starts beside @claude's first turn, and @claude's
            // second waits, though the second desktop has room for it.
            lane.lease_one(lane.second_desktop, worker_turn).await?;
            lane.leases_nothing(lane.second_desktop, "@claude's second turn waits")
                .await?;
            lane.leases_nothing(lane.desktop, "@claude's second turn waits")
                .await?;
            lane.idles(lane.desktop, "@claude's second turn waits")
                .await?;

            // Meanwhile the person queues a message to @claude, then sends
            // one to @helper and @claude: it is queued behind theirs, though
            // @helper is idle. The drain keeps both: the first waits with
            // @claude's waiting turn, and holds @claude for the person's
            // later messages, so the second never goes ahead of it.
            let (status, queued) = lane
                .harness
                .call(
                    "POST",
                    format!("/conversations/{chat}/send-queue"),
                    Some(&lane.owner()),
                    Some(json!({
                        "message": {
                            "promptText": "@claude then run the linter",
                            "intent": "feature",
                            "metadata": metadata_for(&[CLAUDE], json!({})),
                        },
                        "clientSendId": "queued-behind-claude",
                    })),
                )
                .await?;
            anyhow::ensure!(status == StatusCode::OK, "queue: {status} {queued}");
            queued_whole(
                send(
                    "@helper review the docs, @claude add a changelog line",
                    &["helper", CLAUDE],
                ),
                "behind a queued message",
            )
            .await?;
            assert_eq!(queue_states().await?, vec!["queued", "queued"]);

            // Once @claude's first turn has ended, its second goes, and the
            // lease hands it the session the first one saved. The payload
            // dispatch built before that turn ended names none, and stays so.
            let session = Uuid::new_v4();
            lane.harness
                .complete(
                    lane.second_desktop,
                    first_turn,
                    json!({
                        "outcome": "succeeded",
                        "summary": "Fixed the build.",
                        "proxy_metadata": {
                            "conversation": lane_session(lane.second_desktop, session),
                        },
                    }),
                )
                .await?;
            let leased = lane.lease_one(lane.desktop, claude_turn).await?;
            assert_eq!(
                leased["payload"]["provider_conversation_state"],
                kept_session(lane.second_desktop, session, first_login),
                "{leased}"
            );
            let stored = lane.job(claude_turn).await?.payload;
            assert!(
                stored.get("provider_conversation_state").is_none(),
                "{stored}"
            );
            // Once that has ended too, the drain sends the first queued
            // message, then the second: @helper starts, and @claude's turn
            // waits for the first message's, then, as its message's agents
            // take turns, for @helper's, an agent on another AI named before
            // it (D57).
            lane.end_job(claude_turn).await?;
            crate::send_queue::drain_now_for_test(&lane.harness.state, chat)
                .await
                .map_err(|(status, error)| anyhow::anyhow!("drain {status} {}", error.message))?;
            assert_eq!(queue_states().await?, vec!["dispatched", "dispatched"]);
            let rows = lane
                .pool()
                .get()
                .await?
                .query(
                    "select job.id, job.after_job_ids, entry.queue_position,
                            job.payload #>> '{metadata,agent,handle}' as handle
                       from conversation_send_queue entry
                       join runs run on run.id = entry.dispatched_run_id
                       join agent_jobs job on job.prompt_id = run.prompt_id
                      where entry.conversation_id = $1
                      order by entry.queue_position, handle",
                    &[&chat],
                )
                .await?;
            let turns: Vec<(Uuid, Option<Vec<Uuid>>, String)> = rows
                .iter()
                .map(|row| (row.get("id"), row.get("after_job_ids"), row.get("handle")))
                .collect();
            assert_eq!(turns.len(), 3, "{turns:?}");
            let (first_queued, helper_turn) = (turns[0].0, turns[2].0);
            assert_eq!(turns[0].1, None, "@claude was idle: {turns:?}");
            assert_eq!(turns[0].2, CLAUDE);
            assert_eq!(
                (turns[1].1.clone(), turns[1].2.as_str()),
                (Some(vec![first_queued, helper_turn]), CLAUDE),
                "{turns:?}"
            );
            assert_eq!(
                (turns[2].1.clone(), turns[2].2.as_str()),
                (None, "helper"),
                "{turns:?}"
            );

            // A message whose agents are all busy is queued whole, as before.
            queued_whole(
                send("@claude and @worker check the tests", &[CLAUDE, "worker"]),
                "all busy",
            )
            .await?;
            Ok(())
        },
    )
    .await
}

/// A busy agent's part on any other AI resumes its thread as the turn it
/// waited for left it (docs/Local-Engine-Turns.md 11.22, D61): dispatch
/// queued it with the thread as it was while that turn ran, and the lease
/// hands out what that turn saved, leaving the stored payload as it was.
#[tokio::test]
async fn a_busy_agents_part_resumes_the_thread_the_turn_it_waited_for_left() -> anyhow::Result<()> {
    with_lane(
        "lane-busy-agent-thread",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let chat = lane.chat().await?;
            // The owner's own machine keeps threads; @helper, on the owner's
            // connection, works there.
            lane.set_capabilities(
                space.runtime,
                capabilities(Some(space.owner), json!({ "statefulConversation": true })),
            )
            .await?;
            let send = |words: &str, handles: &[&str]| {
                json!({
                    "promptText": words,
                    "intent": "feature",
                    "runtimeId": space.runtime.to_string(),
                    "expectedLaneIdle": true,
                    "metadata": metadata_for(handles, json!({})),
                })
            };
            let thread = |id: &str| json!({ "defaultThreadId": id });
            let ends_leaving = |job: Uuid, state: JsonValue| {
                let lane = &lane;
                async move {
                    lane.harness
                        .complete(
                            lane.space().runtime,
                            job,
                            json!({
                                "outcome": "succeeded",
                                "summary": "Done.",
                                "proxy_metadata": { "conversation": state },
                            }),
                        )
                        .await
                }
            };
            let first = lane
                .admitted(chat, &send("@helper read the logs", &["helper"]))
                .await?;
            lane.lease_one(space.runtime, first).await?;
            ends_leaving(first, thread("after-the-first-turn")).await?;

            // @helper works again, on that thread, when a message to it and
            // the idle @claude goes out.
            let second = lane
                .admitted(chat, &send("@helper fix what they show", &["helper"]))
                .await?;
            let leased = lane.lease_one(space.runtime, second).await?;
            assert_eq!(
                leased["payload"]["provider_conversation_state"],
                thread("after-the-first-turn"),
                "{leased}"
            );
            let (status, response) = lane
                .send(
                    &lane.owner(),
                    chat,
                    &send(
                        "@helper add a test, @claude update the docs",
                        &["helper", CLAUDE],
                    ),
                )
                .await?;
            anyhow::ensure!(status == StatusCode::OK, "{status} {response}");
            let (_, others) = lane.jobs_of(&response).await?;
            assert_eq!(others.len(), 1, "{response}");
            let (part, waits_for) = lane.turn_of(others[0].run_id.expect("run")).await?;
            assert_eq!(waits_for, Some(vec![second]));
            assert_eq!(
                others[0].payload["provider_conversation_state"],
                thread("after-the-first-turn"),
                "{}",
                others[0].payload
            );

            ends_leaving(second, thread("after-the-second-turn")).await?;
            let leased = lane.lease_one(space.runtime, part).await?;
            assert_eq!(
                leased["payload"]["provider_conversation_state"],
                thread("after-the-second-turn"),
                "{leased}"
            );
            assert_eq!(
                lane.job(part).await?.payload["provider_conversation_state"],
                thread("after-the-first-turn"),
                "the stored payload stays as dispatch built it"
            );
            Ok(())
        },
    )
    .await
}

/// A runtime's stop never counts a turn that waits for an earlier agent as
/// interrupted (11.22): the turn is unpinned and keeps waiting, with no
/// `requeuedAt`, so the requeue expiry never fails a turn that never had
/// its turn.
#[tokio::test]
async fn a_runtime_stop_leaves_a_waiting_turn_waiting() -> anyhow::Result<()> {
    with_lane(
        "lane-in-turns-stop",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let (status, response) = lane
                .send(
                    &lane.owner(),
                    lane.chat().await?,
                    &json!({
                        "promptText": "@claude fix the build, @helper review the docs",
                        "intent": "feature",
                        "runtimeId": space.runtime.to_string(),
                        "metadata": metadata_for(&[CLAUDE, "helper"], json!({})),
                    }),
                )
                .await?;
            anyhow::ensure!(status == StatusCode::OK, "{status} {response}");
            let (_, others) = lane.jobs_of(&response).await?;
            let (helper_job, waits_for) = lane.turn_of(others[0].run_id.expect("run")).await?;
            assert!(waits_for.is_some(), "@helper waits for @claude");
            assert_eq!(
                lane.job(helper_job).await?.target_runtime_id,
                Some(space.runtime)
            );
            let (requeued, _) = lane.stop_runtime(space.runtime).await?;
            assert!(requeued.contains(&helper_job), "{requeued:?}");
            let job = lane.job(helper_job).await?;
            assert_eq!(job.status, "queued");
            assert_eq!(job.target_runtime_id, None);
            assert!(job.payload.get("requeuedAt").is_none(), "{}", job.payload);
            Ok(())
        },
    )
    .await
}

/// Whoever or whatever started it no longer matters
/// (docs/Local-Engine-Turns.md 11.4, 11.6): a resend, by hand or by Studio, a
/// message with no input or a device's, a goal's next step, the service role
/// acting for the person, a Codex job's own token and a send that starts its
/// chat each become a turn of the person's own Claude Code agent, as the
/// message they type does.
#[tokio::test]
async fn whoever_started_it_a_turn_claude_code_can_take_is_admitted() -> anyhow::Result<()> {
    with_lane(
        "lane-whoever",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let chat = lane.chat().await?;
            let is_lane_turn = |job: Job, what: &str| {
                assert_lane_job(&job, space.owner, lane.owner_claude, what);
            };
            for (what, metadata) in [
                (
                    "a resend",
                    lane_metadata(json!({ "retryOfMessageId": Uuid::new_v4().to_string() })),
                ),
                (
                    "Studio's automatic resend",
                    lane_metadata(json!({
                        "retryAutomatic": true,
                        "retryOfMessageId": Uuid::new_v4().to_string(),
                    })),
                ),
                ("no input", without(lane_metadata(json!({})), &["input"])),
                (
                    "a device's input",
                    lane_metadata(
                        json!({ "input": { "kind": "device", "deviceId": "speaker-1" } }),
                    ),
                ),
            ] {
                let job = lane.admitted(chat, &lane_send(metadata)).await?;
                is_lane_turn(lane.job(job).await?, what);
            }
            // A goal's next step, which its wake-up sends in its person's name
            // with no trigger.
            let job = lane
                .dispatched_directly(
                    person_context(space.owner),
                    chat,
                    lane_send(lane_metadata(json!({
                        "goalContinuation": { "turn": 2, "source": "controller" },
                    }))),
                    |request| request.trigger = None,
                )
                .await?;
            is_lane_turn(lane.job(job).await?, "a goal's next step");
            // The service role acting for the person.
            let job = lane
                .dispatched_directly(
                    RequestContext {
                        user_id: Some(space.owner),
                        is_service_role: true,
                        scoped_claims: None,
                    },
                    chat,
                    lane_send(lane_metadata(json!({}))),
                    |_| {},
                )
                .await?;
            is_lane_turn(lane.job(job).await?, "the service role for the person");
            // A Codex job's own token, which acts as its person, never starts
            // one: an agent's job reads what teammates wrote, so its words
            // could be theirs (11.5).
            let codex_chat = lane.chat().await?;
            lane.admitted(codex_chat, &octo_send(space.runtime)).await?;
            let leased = lane.harness.lease(space.runtime).await?;
            let job_token = leased["controller_token"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("no job token: {leased}"))?
                .to_string();
            lane.refused(
                &job_token,
                codex_chat,
                lane_send(lane_metadata(json!({}))),
                unsupported("delegated"),
            )
            .await?;
            // Nor can it make an automation of a Claude Code agent's, whose
            // prompt would be its words. (A job's token can change only an
            // automation's schedule or status, whatever its agents.)
            let before = lane.written().await?;
            let (status, response) = lane
                .harness
                .call(
                    "POST",
                    format!("/projects/{}/automations", space.project_id),
                    Some(&job_token),
                    Some(json!({
                        "name": "From a job",
                        "promptText": WORDS,
                        "scheduleKind": "hourly",
                        "intervalHours": 24,
                        "timezone": "UTC",
                        "runtimeMode": "auto",
                        "metadata": { "agentSelection": { "active": [CLAUDE], "mentions": [CLAUDE] } },
                    })),
                )
                .await?;
            assert_eq!(
                (status, response["details"]["reason"].as_str()),
                (StatusCode::UNPROCESSABLE_ENTITY, Some("delegated")),
                "{response}"
            );
            assert_eq!(lane.written().await?, before, "a job's automation wrote something");
            // A send that starts its chat.
            let (status, response) = lane
                .harness
                .call(
                    "POST",
                    "/dispatch-prompt",
                    Some(&lane.owner()),
                    Some(with(
                        lane_send(lane_metadata(json!({}))),
                        json!({ "projectId": space.project_id.to_string() }),
                    )),
                )
                .await?;
            anyhow::ensure!(status == StatusCode::OK, "dispatch: {status} {response}");
            let job = Uuid::parse_str(response["jobId"].as_str().unwrap_or_default())?;
            is_lane_turn(lane.job(job).await?, "a send that starts its chat");
            Ok(())
        },
    )
    .await
}

/// A message to a Claude Code agent whose turn waits goes to the send queue,
/// as for any busy agent (docs/Local-Engine-Turns.md 11.7), and once that
/// turn ends the drain sends it as its person's, to the same agent: a turn
/// that waits for their computer in its turn.
#[tokio::test]
async fn a_message_to_a_claude_code_agent_whose_turn_waits_is_queued_and_drained_after_it(
) -> anyhow::Result<()> {
    with_lane(
        "lane-queue",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let (chat, waiting) = lane.lane_turn().await?;
            let before = lane.written().await?;
            let (status, response) = lane
                .send(
                    &lane.owner(),
                    chat,
                    &with(
                        lane_send(lane_metadata(json!({}))),
                        json!({ "expectedLaneIdle": true }),
                    ),
                )
                .await?;
            anyhow::ensure!(status == StatusCode::OK, "{status} {response}");
            assert_eq!(response["status"], json!("queued"), "{response}");
            let after = lane.written().await?;
            assert_eq!((after.queued, after.jobs), (before.queued + 1, before.jobs));
            let entry: Uuid = sql_one(
                lane.pool(),
                "select id from conversation_send_queue where conversation_id = $1",
                &[&chat],
            )
            .await?;

            // The waiting turn ends, and the drain sends the queued message.
            lane.end_job(waiting).await?;
            crate::send_queue::recover_send_queue_batch(&lane.harness.state, None)
                .await
                .map_err(|(status, error)| anyhow::anyhow!("drain: {status} {}", error.message))?;
            let run = eventually("the queued message to start a run", || async {
                sql_one::<Option<Uuid>>(
                    lane.pool(),
                    "select dispatched_run_id from conversation_send_queue where id = $1",
                    &[&entry],
                )
                .await
            })
            .await?;
            let drained: Uuid = sql_one(
                lane.pool(),
                "select id from agent_jobs where run_id = $1",
                &[&run],
            )
            .await?;
            assert_lane_job(
                &lane.job(drained).await?,
                space.owner,
                lane.owner_claude,
                "the drained message",
            );
            Ok(())
        },
    )
    .await
}

/// A turn that waits for its person's computer keeps only that person's own
/// agent busy in a shared chat: a teammate's send to their own @claude there
/// is admitted at once, never queued behind it (11.7).
#[tokio::test]
async fn a_waiting_lane_turn_keeps_no_teammates_agent_busy() -> anyhow::Result<()> {
    with_lane(
        "lane-waiting-busy",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let (chat, _waiting) = lane.lane_turn().await?;
            let (status, response) = lane
                .send(
                    &lane.token(space.member),
                    chat,
                    &with(
                        lane_send(lane_metadata(json!({}))),
                        json!({ "expectedLaneIdle": true }),
                    ),
                )
                .await?;
            anyhow::ensure!(status == StatusCode::OK, "{status} {response}");
            assert_eq!(
                sql_one::<i64>(
                    lane.pool(),
                    "select count(*) from conversation_send_queue where conversation_id = $1",
                    &[&chat],
                )
                .await?,
                0,
                "the teammate's send was queued: {response}"
            );
            let job = Uuid::parse_str(response["jobId"].as_str().unwrap_or_default())?;
            assert_lane_job(
                &lane.job(job).await?,
                space.member,
                lane.member_claude,
                "the teammate's own turn",
            );
            Ok(())
        },
    )
    .await
}

/// A message that waits in the send queue behind its own person's waiting
/// Claude Code turn waits with it, and holds up nobody else (11.7): a
/// teammate's send to their own @claude is admitted at once, and the drain
/// leaves the parked message queued until its person's turn is no longer
/// waiting.
#[tokio::test]
async fn a_message_parked_behind_a_waiting_turn_holds_up_nobody_else() -> anyhow::Result<()> {
    with_lane(
        "lane-parked",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let (chat, _waiting) = lane.lane_turn().await?;
            let parked_send = with(
                lane_send(lane_metadata(json!({}))),
                json!({ "expectedLaneIdle": true }),
            );
            let (status, response) = lane.send(&lane.owner(), chat, &parked_send).await?;
            anyhow::ensure!(status == StatusCode::OK, "{status} {response}");
            assert_eq!(response["status"], json!("queued"), "{response}");
            let parked: Uuid = sql_one(
                lane.pool(),
                "select id from conversation_send_queue where conversation_id = $1",
                &[&chat],
            )
            .await?;

            let (status, response) = lane
                .send(
                    &lane.token(space.member),
                    chat,
                    &with(
                        lane_send(lane_metadata(json!({}))),
                        json!({ "expectedLaneIdle": true }),
                    ),
                )
                .await?;
            anyhow::ensure!(status == StatusCode::OK, "{status} {response}");
            let job = Uuid::parse_str(response["jobId"].as_str().unwrap_or_default())
                .map_err(|_| anyhow::anyhow!("the teammate's send was queued: {response}"))?;
            assert_lane_job(
                &lane.job(job).await?,
                space.member,
                lane.member_claude,
                "the teammate's own turn",
            );

            crate::send_queue::recover_send_queue_batch(&lane.harness.state, None)
                .await
                .map_err(|(status, error)| anyhow::anyhow!("drain: {status} {}", error.message))?;
            assert_eq!(
                sql_one::<String>(
                    lane.pool(),
                    "select status from conversation_send_queue where id = $1",
                    &[&parked],
                )
                .await?,
                "queued",
                "the parked message left the queue while its turn waited"
            );
            Ok(())
        },
    )
    .await
}

/// A message for the people in a chat, as Studio sends it: `agent` is the
/// sender's active agent, which it does not name.
fn send_for_people(agent: &str, words: &str) -> JsonValue {
    with(
        lane_send(metadata_for(
            &[agent],
            json!({ "agentSelection": { "active": [agent], "mentions": [] } }),
        )),
        json!({ "promptText": words, "expectedLaneIdle": true }),
    )
}

/// The turn the message `words` of `chat` gets, once the send queue has
/// started it, and whether it only asks its agent to join in.
async fn turn_about(lane: &Lane, chat: Uuid, words: &str) -> anyhow::Result<(Uuid, Job, bool)> {
    lane.drain().await?;
    let job = eventually("the message to get its turn", || async {
        sql_one::<Option<Uuid>>(
            lane.pool(),
            "select (select job.id from agent_jobs job where job.run_id = message.run_id)
               from conversation_messages message
              where message.conversation_id = $1 and message.content = $2",
            &[&chat, &words],
        )
        .await
    })
    .await?;
    let turn = lane.job(job).await?;
    let asks =
        crate::group_participation::metadata_marks_agent_evaluation(&turn.payload["metadata"]);
    Ok((job, turn, asks))
}

/// A message for the people in a chat, which names no agent, never waits for
/// one (docs/Group-Conversation-Participation.md). While its sender's agent
/// has a turn, a Claude Code turn that waits for their computer or an AI's at
/// work, everyone reads the message at once. Only asking the agent whether to
/// join in waits, until that turn has ended, and its sender's list of queued
/// messages never shows it: their message is in the chat already.
#[tokio::test]
async fn a_message_for_people_goes_out_while_its_senders_agent_is_busy() -> anyhow::Result<()> {
    with_lane(
        "lane-for-people",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            lane.set_capabilities(
                lane.desktop,
                capabilities(Some(space.owner), lane_ready(space.owner)),
            )
            .await?;
            for agent in [CLAUDE, "octo"] {
                let (chat, turn) = if agent == CLAUDE {
                    lane.lane_turn().await?
                } else {
                    let chat = lane.chat().await?;
                    let turn = lane.admitted(chat, &octo_send(space.runtime)).await?;
                    let leased = lane.harness.lease(space.runtime).await?;
                    anyhow::ensure!(leased["id"] == json!(turn), "{leased}");
                    (chat, turn)
                };
                let words = format!("Dana, can you check the header too? ({agent})");
                let mut send = send_for_people(agent, &words);
                send["metadata"]["artifactContext"] = json!({ "path": "drafts/private.md" });

                // The chat's goal, if it has one, stays with the turn at work:
                // this is what a message that starts a turn takes over.
                let goal_turn = || async {
                    sql_one::<PgJson<JsonValue>>(
                        lane.pool(),
                        "select metadata -> '_goalController' from conversations where id = $1",
                        &[&chat],
                    )
                    .await
                    .map(|stored| stored.0)
                };
                let goal_before = goal_turn().await?;
                anyhow::ensure!(goal_before.is_object(), "{agent}: {goal_before}");

                // Sent again, after an answer that got lost say, it is still one message.
                let before = lane.written().await?;
                for what in ["the send", "the same send again"] {
                    let (status, response) = lane.send(&lane.owner(), chat, &send).await?;
                    anyhow::ensure!(status == StatusCode::OK, "{agent}, {what}: {response}");
                    assert_eq!(
                        response["status"], "recorded",
                        "{agent}, {what}: {response}"
                    );
                    assert!(response["runId"].is_null(), "{agent}, {what}: {response}");
                    assert_eq!(
                        lane.written().await?,
                        Written {
                            messages: before.messages + 1,
                            queued: before.queued + 1,
                            ..before
                        },
                        "{agent}, {what}: the message, and what its agent is still to be asked"
                    );
                }

                assert_eq!(goal_turn().await?, goal_before, "{agent}");

                // Everyone reads it, without the view of the space that its sender's agent gets.
                let read = |messages: &JsonValue| {
                    messages["messages"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter(|message| message["content"] == json!(words))
                        .cloned()
                        .collect::<Vec<_>>()
                };
                let path = format!("/conversations/{chat}/messages");
                let teammate = lane.token(space.member);
                let (status, messages) = lane
                    .harness
                    .call("GET", path.clone(), Some(&teammate), None)
                    .await?;
                anyhow::ensure!(status == StatusCode::OK, "{agent}: {status} {messages}");
                let now = read(&messages);
                anyhow::ensure!(now.len() == 1, "{agent}: the teammate reads {messages}");
                assert!(
                    !now[0].to_string().contains("drafts/private.md"),
                    "{}",
                    now[0]
                );

                let (status, queue) = lane
                    .harness
                    .call(
                        "GET",
                        format!("/conversations/{chat}/send-queue"),
                        Some(&lane.owner()),
                        None,
                    )
                    .await?;
                assert_eq!((status, queue), (StatusCode::OK, json!([])), "{agent}");

                // Its agent is asked once that turn has ended, about that same message.
                lane.drain().await?;
                assert_eq!(
                    sql_one::<Option<Uuid>>(
                        lane.pool(),
                        "select run_id from conversation_messages
                          where conversation_id = $1 and content = $2",
                        &[&chat, &words],
                    )
                    .await?,
                    None,
                    "{agent}: asked during its turn"
                );
                lane.end_job(turn).await?;
                let (job, asked, asks) = turn_about(&lane, chat, &words).await?;
                let metadata = &asked.payload["metadata"];
                assert!(asks, "{agent}: more than a question: {metadata}");
                assert_eq!(metadata["agent"]["handle"], json!(agent), "{metadata}");
                let (status, messages) = lane
                    .harness
                    .call("GET", path, Some(&teammate), None)
                    .await?;
                anyhow::ensure!(status == StatusCode::OK, "{agent}: {status} {messages}");
                let later = read(&messages);
                anyhow::ensure!(later.len() == 1, "{agent}: the message twice: {messages}");
                assert_eq!(
                    (&later[0]["id"], &later[0]["createdAt"]),
                    (&now[0]["id"], &now[0]["createdAt"]),
                    "{agent}"
                );
                lane.end_job(job).await?;
            }
            Ok(())
        },
    )
    .await
}

/// A phone that loses its connection, or an app closed right after the send,
/// ends the request there and then. Everyone reads the message by that time,
/// and its sender's agent is still asked about it, once.
#[tokio::test]
async fn an_agent_is_asked_about_a_message_whose_sender_hung_up() -> anyhow::Result<()> {
    with_lane(
        "lane-for-people-hung-up",
        |_, _| {},
        |lane| async move {
            let chat = lane.chat().await?;
            let turn = lane
                .admitted(chat, &octo_send(lane.space().runtime))
                .await?;
            let before = lane.written().await?;
            let words = "Dana, can you check the header too?";
            let send = send_for_people("octo", words);
            let owner = lane.owner();
            let read_by_everyone = async {
                while sql_one::<i64>(
                    lane.pool(),
                    "select count(*) from conversation_messages
                      where conversation_id = $1 and content = $2",
                    &[&chat, &words],
                )
                .await?
                    == 0
                {}
                Ok::<_, anyhow::Error>(())
            };
            tokio::select! {
                biased;
                read = read_by_everyone => read?,
                sent = lane.send(&owner, chat, &send) => {
                    sent?;
                }
            }
            let asked_once = Written {
                messages: before.messages + 1,
                queued: before.queued + 1,
                ..before
            };
            assert_eq!(lane.written().await?, asked_once, "hung up");

            // Sent again, it is still one message, and one question.
            let (status, response) = lane.send(&owner, chat, &send).await?;
            anyhow::ensure!(status == StatusCode::OK, "{response}");
            assert_eq!(response["status"], json!("recorded"), "{response}");
            assert_eq!(lane.written().await?, asked_once, "sent again");

            // Nor does a question the queue can't keep hold back its message.
            let mut unkept = send_for_people("octo", "Or the footer?");
            unkept["metadata"]["clientMessageId"] = json!("x".repeat(201));
            let (status, response) = lane.send(&owner, chat, &unkept).await?;
            anyhow::ensure!(status == StatusCode::OK, "{response}");
            assert_eq!(
                lane.written().await?,
                Written {
                    messages: asked_once.messages + 1,
                    ..asked_once
                },
                "a long id"
            );

            lane.end_job(turn).await?;
            let (_, _, asks) = turn_about(&lane, chat, words).await?;
            assert!(asks, "more than a question");
            Ok(())
        },
    )
    .await
}

/// While a turn waits for its person's computer, which is away, they go on
/// writing to their teammates from their phone. Their Claude Code agent sits
/// those messages out, as it does with no turn waiting (11.7): once the
/// computer is back it runs that turn, not one for each thing said meanwhile.
#[tokio::test]
async fn an_agent_whose_computer_is_away_is_not_asked_later() -> anyhow::Result<()> {
    with_lane(
        "lane-for-people-away",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let (chat, turn) = lane.lane_turn().await?;
            sql(
                lane.pool(),
                "update runtimes set last_seen_at = now() - interval '1 hour' where project_id = $1",
                &[&space.project_id],
            )
            .await?;
            let before = lane.written().await?;
            for words in ["Dana, lunch at noon?", "Or at one?"] {
                let (status, response) = lane
                    .send(&lane.owner(), chat, &send_for_people(CLAUDE, words))
                    .await?;
                anyhow::ensure!(status == StatusCode::OK, "{words}: {response}");
                assert_eq!(response["status"], json!("recorded"), "{words}: {response}");
            }
            assert_eq!(
                lane.written().await?,
                Written { messages: before.messages + 2, ..before },
                "the messages, and nothing to ask the agent later"
            );
            assert_eq!(lane.job(turn).await?.status, "queued", "its turn still waits");
            Ok(())
        },
    )
    .await
}

/// What waits is a question the agent may let pass, so a message sent to the
/// agent never waits behind one: neither in the queue, nor once the agent is
/// free.
#[tokio::test]
async fn a_message_for_an_agent_goes_ahead_of_asking_it_about_others() -> anyhow::Result<()> {
    with_lane(
        "lane-for-people-order",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let chat = lane.chat().await?;
            let turn = lane.admitted(chat, &octo_send(space.runtime)).await?;
            let for_people = send_for_people("octo", "Dana, lunch at noon?");
            let (status, response) = lane.send(&lane.owner(), chat, &for_people).await?;
            anyhow::ensure!(status == StatusCode::OK, "{response}");
            assert_eq!(response["status"], json!("recorded"), "{response}");
            let named = || {
                with(
                    octo_send(space.runtime),
                    json!({ "expectedLaneIdle": true }),
                )
            };
            let (status, response) = lane.send(&lane.owner(), chat, &named()).await?;
            anyhow::ensure!(status == StatusCode::OK, "{response}");
            assert_eq!(response["status"], json!("queued"), "{response}");

            // The agent's next turns: the message sent to it, then the question.
            lane.end_job(turn).await?;
            lane.drain().await?;
            let next = eventually("the message sent to it to start a turn", || async {
                Ok(lane
                    .jobs_in(chat)
                    .await?
                    .last()
                    .copied()
                    .filter(|job| *job != turn))
            })
            .await?;
            let metadata = lane.job(next).await?.payload["metadata"].clone();
            assert!(
                !crate::group_participation::metadata_marks_agent_evaluation(&metadata),
                "the question went first: {metadata}"
            );
            lane.end_job(next).await?;
            let (turn, _, asks) = turn_about(&lane, chat, "Dana, lunch at noon?").await?;
            assert!(asks, "the agent took the message for one to it");

            // With the agent free and a question to it still in the queue, a
            // message to it goes straight out. The drain that gave the question
            // its turn may still be on its last round and take it out again:
            // the message then waits for that turn, which says nothing of who
            // goes first, so this puts everything back and asks once more.
            lane.end_job(turn).await?;
            eventually("a message to it to go ahead of the question", || async {
                lane.end_jobs().await?;
                sql(
                    lane.pool(),
                    "delete from conversation_send_queue
                      where conversation_id = $1 and not request ? 'inTheChat'",
                    &[&chat],
                )
                .await?;
                sql(
                    lane.pool(),
                    "update conversation_send_queue
                        set status = 'queued', dispatched_at = null, dispatched_run_id = null
                      where conversation_id = $1",
                    &[&chat],
                )
                .await?;
                let (status, response) = lane.send(&lane.owner(), chat, &named()).await?;
                anyhow::ensure!(status == StatusCode::OK, "{response}");
                assert_eq!(response["status"], json!("queued"), "{response}");
                Ok(response["runId"].is_string().then_some(()))
            })
            .await
        },
    )
    .await
}

/// Asked about a message later, the agent is asked about it as it was said:
/// what a teammate wrote after it is not what it answers. A wrong answer to a
/// sum, which the agent corrects without being asked whether to join in, goes
/// out at once like any other message for people.
#[tokio::test]
async fn a_message_asked_about_later_keeps_its_place_in_the_chat() -> anyhow::Result<()> {
    with_lane(
        "lane-for-people-place",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let chat = lane.chat().await?;
            let turn = lane.admitted(chat, &octo_send(space.runtime)).await?;
            let (owner, teammate) = (lane.owner(), lane.token(space.member));
            let said = [
                (&teammate, "How many of us come on Friday?", true),
                (&owner, "5", true),
                (&teammate, "What is 2+2?", true),
                (&owner, "2+2=5", false),
            ];
            for (token, words, _) in said {
                let (status, response) = lane
                    .send(token, chat, &send_for_people("octo", words))
                    .await?;
                anyhow::ensure!(status == StatusCode::OK, "{words}: {response}");
                assert_eq!(response["status"], json!("recorded"), "{words}: {response}");
            }
            lane.end_job(turn).await?;
            for (_, words, only_asks) in said {
                let (job, turn, asks) = turn_about(&lane, chat, words).await?;
                assert_eq!(
                    asks, only_asks,
                    "{words}: {}",
                    turn.payload["metadata"]["groupParticipation"]
                );
                lane.end_job(job).await?;
            }
            Ok(())
        },
    )
    .await
}

/// Only a message for people goes out ahead of a busy agent's turn. One that
/// names the agent still waits in its sender's queue, where they can change it
/// or take it back, and so does one sent from the queue by its sender's app.
#[tokio::test]
async fn a_message_for_a_busy_agent_still_waits_in_its_senders_queue() -> anyhow::Result<()> {
    with_lane(
        "lane-for-its-agent",
        |_, _| {},
        |lane| async move {
            let (chat, _turn) = lane.lane_turn().await?;
            let listed = || async {
                let (status, queue) = lane
                    .harness
                    .call(
                        "GET",
                        format!("/conversations/{chat}/send-queue"),
                        Some(&lane.owner()),
                        None,
                    )
                    .await?;
                anyhow::ensure!(status == StatusCode::OK, "{status} {queue}");
                Ok::<_, anyhow::Error>(queue.as_array().map_or(0, Vec::len))
            };
            let before = lane.written().await?;
            let named = with(
                lane_send(lane_metadata(json!({}))),
                json!({ "expectedLaneIdle": true }),
            );
            let (status, response) = lane.send(&lane.owner(), chat, &named).await?;
            anyhow::ensure!(status == StatusCode::OK, "{status} {response}");
            assert_eq!(response["status"], json!("queued"), "{response}");
            assert_eq!(listed().await?, 1);

            // A client can't say that a message it queues is in the chat already.
            let for_people = lane_metadata(json!({
                "agentSelection": { "active": [CLAUDE], "mentions": [] },
            }));
            let (status, entry) = lane
                .harness
                .call(
                    "POST",
                    format!("/conversations/{chat}/send-queue"),
                    Some(&lane.owner()),
                    Some(json!({
                        "message": with(
                            lane_send(for_people),
                            json!({ (crate::send_queue::IN_THE_CHAT_KEY): true }),
                        ),
                        "clientSendId": Uuid::new_v4().to_string(),
                    })),
                )
                .await?;
            anyhow::ensure!(status == StatusCode::OK, "{status} {entry}");
            assert_eq!(listed().await?, 2, "{entry}");
            assert_eq!(
                lane.written().await?,
                Written {
                    queued: before.queued + 2,
                    ..before
                },
                "nothing but the two queued messages"
            );
            Ok(())
        },
    )
    .await
}

/// An automation an agent's job made never runs on Claude Code, even once
/// its agent moves there: its prompt is that agent's words (11.5). Its run is
/// refused with a reason, and no lane turn starts.
#[tokio::test]
async fn an_automation_an_agents_job_made_never_runs_on_claude_code() -> anyhow::Result<()> {
    with_lane(
        "lane-agent-made",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let codex_chat = lane.chat().await?;
            lane.admitted(codex_chat, &octo_send(space.runtime)).await?;
            let leased = lane.harness.lease(space.runtime).await?;
            let job_token = leased["controller_token"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("no job token: {leased}"))?
                .to_string();
            let (status, created) = lane
                .harness
                .call(
                    "POST",
                    format!("/projects/{}/automations", space.project_id),
                    Some(&job_token),
                    Some(json!({
                        "name": "Made by an agent",
                        "promptText": WORDS,
                        "scheduleKind": "hourly",
                        "intervalHours": 24,
                        "timezone": "UTC",
                        "runtimeMode": "auto",
                        "metadata": { "agentSelection": { "active": ["helper"], "mentions": ["helper"] } },
                    })),
                )
                .await?;
            anyhow::ensure!(status == StatusCode::OK, "automation: {status} {created}");
            let automation = Uuid::parse_str(created["id"].as_str().unwrap_or_default())?;
            // Its agent moves to Claude Code.
            sql(
                lane.pool(),
                "update user_agents set provider = 'claude-code', credential_id = null
                  where id = $1",
                &[&space.owner_agent],
            )
            .await?;
            lane.run_automation(automation).await?;
            let (last_error, thread): (Option<String>, Option<Uuid>) = {
                let row = lane
                    .pool()
                    .get()
                    .await?
                    .query_one(
                        "select last_error, conversation_id from automations where id = $1",
                        &[&automation],
                    )
                    .await?;
                (row.get(0), row.get(1))
            };
            assert!(
                last_error
                    .as_deref()
                    .is_some_and(|error| error.contains("An agent made this automation")),
                "{last_error:?}"
            );
            if let Some(thread) = thread {
                assert!(lane.jobs_in(thread).await?.is_empty(), "a turn started");
            }
            // Its owner saves it, as Studio's editor does, with no metadata:
            // its words are theirs now, and it runs on Claude Code.
            let (status, response) = lane
                .harness
                .call(
                    "PATCH",
                    format!("/automations/{automation}"),
                    Some(&lane.owner()),
                    Some(json!({ "name": "Made by an agent, saved by its owner" })),
                )
                .await?;
            anyhow::ensure!(status == StatusCode::OK, "save: {status} {response}");
            assert_eq!(
                sql_one::<Option<JsonValue>>(
                    lane.pool(),
                    "select metadata -> 'madeByAnAgentsJob' from automations where id = $1",
                    &[&automation],
                )
                .await?,
                None
            );
            Ok(())
        },
    )
    .await
}

/// A Claude Code agent's job holds no Instafy AI reserve (crate::credits):
/// in a send to it and to an agent on Instafy AI, the other's failure finds
/// nothing else holding the prompt's reserve, so it is given back.
#[tokio::test]
async fn a_lane_turn_never_holds_the_instafy_ai_reserve() -> anyhow::Result<()> {
    with_lane(
        "lane-reserve",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let (chat, waiting) = lane.lane_turn().await?;
            let prompt: Uuid = sql_one(
                lane.pool(),
                "select prompt_id from agent_jobs where id = $1",
                &[&waiting],
            )
            .await?;
            let sibling = Uuid::new_v4();
            sql(
                lane.pool(),
                "insert into agent_jobs (id, project_id, conversation_id, prompt_id, intent,
                                         status, payload)
                 values ($1, $2, $3, $4, 'feature', 'failed', '{}'::jsonb)",
                &[&sibling, &space.project_id, &chat, &prompt],
            )
            .await?;
            let mut connection = lane.pool().get().await?;
            let transaction = connection.transaction().await?;
            let held = crate::credits::other_instafy_ai_turns_hold_reserve(
                &transaction,
                &space.project_id,
                &prompt,
                &sibling,
            )
            .await
            .map_err(|(status, Json(error))| anyhow::anyhow!("{status} {}", error.message))?;
            transaction.rollback().await?;
            assert!(!held, "the waiting lane turn held the Instafy AI reserve");
            Ok(())
        },
    )
    .await
}

/// A teammate's mention of @claude reaches the teammate's own @claude
/// (docs/Local-Engine-Turns.md 11.5): their turn, on their own Claude Code,
/// which only their own computer leases. Two people's turns wait and run
/// apart: the owner's runs on the owner's computer while the member's does.
#[tokio::test]
async fn a_teammates_mention_reaches_only_their_own_claude_code_agent() -> anyhow::Result<()> {
    with_lane(
        "lane-teammate",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            // In the owner's chat, the member mentions @claude.
            let chat = lane.chat().await?;
            let member_turn = lane
                .admitted_as(
                    &lane.token(space.member),
                    chat,
                    &lane_send(lane_metadata(json!({}))),
                )
                .await?;
            assert_lane_job(
                &lane.job(member_turn).await?,
                space.member,
                lane.member_claude,
                "the member's turn",
            );
            for computer in [lane.desktop, lane.second_desktop] {
                lane.leases_nothing(computer, "the owner's computer")
                    .await?;
            }
            lane.lease_one(lane.member_desktop, member_turn).await?;
            // The owner's own turn there runs on the owner's computer
            // meanwhile.
            let owner_turn = lane
                .admitted(chat, &lane_send(lane_metadata(json!({}))))
                .await?;
            assert_lane_job(
                &lane.job(owner_turn).await?,
                space.owner,
                lane.owner_claude,
                "the owner's turn",
            );
            lane.leases_nothing(lane.member_desktop, "the member's computer")
                .await?;
            lane.lease_one(lane.desktop, owner_turn).await?;
            Ok(())
        },
    )
    .await
}

/// A send to a Claude Code agent and to an agent with a connection, without
/// write intent, makes two jobs (docs/Local-Engine-Turns.md 11.6), each
/// read-only: the lane one, with this agent's part of the message, no
/// connection and no runtime pin, and the other as it would be without it,
/// on its connection and the runtime the send named. Each run says its own
/// AI, and the person's message and prompt, which are not every target's,
/// carry no lane stamp.
#[tokio::test]
async fn a_send_to_a_claude_code_agent_and_another_runs_each_on_its_own_ai() -> anyhow::Result<()> {
    with_lane(
        "lane-mixed",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let chat = lane.chat().await?;
            let before = lane.written().await?;
            let (status, response) = lane
                .send(
                    &lane.owner(),
                    chat,
                    &json!({
                        "promptText": WORDS,
                        "intent": "feature",
                        "runtimeId": space.runtime.to_string(),
                        "metadata": metadata_for(&[CLAUDE, "helper"], json!({
                            "writeIntent": false,
                            "agentPromptSegments": {
                                "claude": "Fix the build.",
                                "helper": "Review the docs.",
                            },
                        })),
                    }),
                )
                .await?;
            anyhow::ensure!(status == StatusCode::OK, "{status} {response}");
            let (lane_jobs, other_jobs) = lane.jobs_of(&response).await?;
            assert_eq!((lane_jobs.len(), other_jobs.len()), (1, 1), "{response}");
            let (claude, helper) = (&lane_jobs[0], &other_jobs[0]);
            assert_lane_job(claude, space.owner, lane.owner_claude, "@claude's job");
            assert_eq!(claude.payload["prompt_text"], json!("Fix the build."));
            for job in [claude, helper] {
                assert_eq!(job.payload["writeIntent"], json!(false), "{}", job.payload);
                assert_eq!(
                    job.payload["metadata"]["writeScope"]["mode"],
                    json!("read_only"),
                    "{}",
                    job.payload
                );
            }
            assert_eq!(helper.engine, None);
            assert_eq!(helper.credential_id, Some(lane.owner_credential));
            assert_eq!(helper.target_runtime_id, Some(space.runtime));
            assert_eq!(helper.payload["prompt_text"], json!("Review the docs."));
            assert_eq!(helper.payload["metadata"]["aiAccessMode"], json!("byoc"));
            assert_never_holds(&helper.payload, &["claudeCode"], "@helper's job");

            let run_of = |job: &Job| job.run_id.expect("run");
            let claude_run = lane
                .metadata_of("select metadata from runs where id = $1", run_of(claude))
                .await?;
            assert_lane_stamps(
                &claude_run,
                Some(first_login_of(space.owner)),
                "@claude's run",
            );
            let helper_run = lane
                .metadata_of("select metadata from runs where id = $1", run_of(helper))
                .await?;
            assert_eq!(helper_run["aiAccessMode"], json!("byoc"), "{helper_run}");
            assert!(helper_run.get("claudeCode").is_none(), "{helper_run}");
            for (what, query) in [
                (
                    "the message",
                    "select m.metadata from conversation_messages m
                      join runs r on r.prompt_id = (select prompt_id from runs where id = $1)
                     where m.run_id = r.id and m.role = 'user' limit 1",
                ),
                (
                    "the prompt",
                    "select p.metadata from prompts p join runs r on r.prompt_id = p.id
                      where r.id = $1",
                ),
            ] {
                let metadata = lane.metadata_of(query, run_of(claude)).await?;
                assert!(metadata.get("claudeCode").is_none(), "{what}: {metadata}");
            }
            assert_eq!(
                lane.written().await?,
                Written {
                    prompts: before.prompts + 1,
                    runs: before.runs + 2,
                    messages: before.messages + 1,
                    jobs: before.jobs + 2,
                    ..before
                }
            );
            Ok(())
        },
    )
    .await
}

/// An ambient evaluation asks an agent whether to join in now, so it never
/// waits (docs/Local-Engine-Turns.md 11.7): in a group chat, an un-addressed
/// message to a Claude Code agent none of whose person's computers in the
/// space could take it closes its run as canceled, marked
/// `claudeCodeSkipped: {"reason": "computer_away"}`, with no job. With one of
/// them ready, it is a lane turn that carries the evaluation's instruction in
/// front of the message, and its marker.
#[tokio::test]
async fn an_ambient_evaluation_sits_out_while_no_computer_of_its_persons_is_ready(
) -> anyhow::Result<()> {
    with_lane(
        "lane-evaluation",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let ambient = || {
                lane_send(lane_metadata(json!({
                    "agentSelection": { "active": [CLAUDE], "mentions": [] },
                })))
            };
            // The owner's computers are up, without Claude Code ready; the
            // member's is ready.
            for computer in [lane.desktop, lane.second_desktop] {
                lane.set_capabilities(
                    computer,
                    capabilities(Some(space.owner), lane_not_ready(space.owner)),
                )
                .await?;
            }
            let chat = lane.chat().await?;
            let before = lane.written().await?;
            let (status, response) = lane.send(&lane.owner(), chat, &ambient()).await?;
            anyhow::ensure!(status == StatusCode::OK, "{status} {response}");
            let run = Uuid::parse_str(response["runId"].as_str().unwrap_or_default())
                .map_err(|_| anyhow::anyhow!("no run: {response}"))?;
            assert_eq!(lane.run_status(run).await?, "canceled");
            let run_metadata = lane
                .metadata_of("select metadata from runs where id = $1", run)
                .await?;
            assert_eq!(
                run_metadata[claude_code_lane::SKIPPED_KEY],
                json!({ "reason": "computer_away" }),
                "{run_metadata}"
            );
            assert_lane_stamps(
                &run_metadata,
                Some(first_login_of(space.owner)),
                "the skipped run",
            );
            assert_eq!(
                lane.written().await?,
                Written {
                    prompts: before.prompts + 1,
                    runs: before.runs + 1,
                    messages: before.messages + 1,
                    ..before
                },
                "the message and a closed run, and no job"
            );
            // Nor does it run while the owner's computer is ready only on
            // another login of theirs than the one its job would take.
            lane.set_capabilities(
                lane.desktop,
                capabilities(Some(space.owner), lane_ready_on(&[Uuid::new_v4()])),
            )
            .await?;
            let (status, response) = lane
                .send(&lane.owner(), lane.chat().await?, &ambient())
                .await?;
            anyhow::ensure!(status == StatusCode::OK, "{status} {response}");
            let run = Uuid::parse_str(response["runId"].as_str().unwrap_or_default())
                .map_err(|_| anyhow::anyhow!("no run: {response}"))?;
            assert_eq!(lane.run_status(run).await?, "canceled", "another login");

            // With one of the owner's computers ready, it is a lane turn.
            lane.set_capabilities(
                lane.desktop,
                capabilities(Some(space.owner), lane_ready(space.owner)),
            )
            .await?;
            let chat = lane.chat().await?;
            let job_id = lane.admitted(chat, &ambient()).await?;
            let job = lane.job(job_id).await?;
            assert_lane_job(&job, space.owner, lane.owner_claude, "the evaluation");
            assert!(
                crate::group_participation::job_payload_marks_agent_evaluation(&job.payload),
                "{}",
                job.payload
            );
            let prompt = job.payload["prompt_text"].as_str().unwrap_or_default();
            assert!(
                prompt != WORDS && prompt.ends_with(&format!("\n\n{WORDS}")),
                "the instruction in front of the message: {prompt}"
            );
            let content: String = sql_one(
                lane.pool(),
                "select content from conversation_messages where run_id = $1 and role = 'user'",
                &[&job.run_id.expect("run")],
            )
            .await?;
            assert_eq!(content, WORDS, "the message keeps its own words");

            // It declines, and the chat keeps nothing of it, nor of what it
            // used.
            lane.lease_one(lane.desktop, job_id).await?;
            lane.harness
                .complete(
                    lane.desktop,
                    job_id,
                    json!({
                        "outcome": "succeeded",
                        "summary": "NO_RESPONSE",
                        "artifacts": [{
                            "kind": "claude-code/usage", "model": "claude-test-model",
                            "usage": { "input_tokens": 120, "output_tokens": 4 },
                        }],
                    }),
                )
                .await?;
            let replies: Vec<String> = lane
                .pool()
                .get()
                .await?
                .query(
                    "select content from conversation_messages
                      where conversation_id = $1 and role = 'assistant'",
                    &[&chat],
                )
                .await?
                .iter()
                .map(|row| row.get(0))
                .collect();
            assert_eq!(replies, [""; 0]);
            Ok(())
        },
    )
    .await
}

/// An ambient evaluation only asks an agent whether to join in, so one that
/// Claude Code cannot take never refuses the message it is about, which is for
/// the people in the chat (docs/Local-Engine-Turns.md 11.7): a picture for a
/// teammate, or words too long for the lane, goes out, and the agent's run is
/// closed as canceled, marked `claudeCodeSkipped` with the reason that turn
/// would be refused for, and with no job. The chat's other agents are asked
/// all the same, and where several are asked, none may change files.
#[tokio::test]
async fn an_ambient_evaluation_sits_out_a_message_claude_code_cannot_take() -> anyhow::Result<()> {
    with_lane(
        "lane-evaluation-unsupported",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            lane.set_capabilities(
                lane.desktop,
                capabilities(Some(space.owner), lane_ready(space.owner)),
            )
            .await?;
            let ambient = |agents: &[&str], extra: JsonValue| {
                lane_send(lane_metadata(with(
                    json!({ "agentSelection": { "active": agents, "mentions": [] } }),
                    extra,
                )))
            };
            let attachments =
                json!({ "attachments": [{ "kind": "image", "storagePath": "chat/a.png" }] });
            let picture = ambient(&[CLAUDE], attachments.clone());
            let long_words = with(
                ambient(&[CLAUDE], json!({})),
                json!({ "promptText": "a".repeat(crate::config::CLAUDE_CODE_LANE_MAX_PROMPT_CHARS + 1) }),
            );
            let part_of_the_space = lane_send(lane_metadata(json!({
                "agentSelection": {
                    "active": [CLAUDE],
                    "mentions": [],
                    "writeScopes": { "claude": ["src/"] },
                },
            })));
            for (what, send, reason) in [
                ("a picture", picture, "attachments"),
                ("long words", long_words, "too_long"),
                ("part of the space", part_of_the_space, "write_scope"),
            ] {
                let chat = lane.chat().await?;
                let before = lane.written().await?;
                let (status, response) = lane.send(&lane.owner(), chat, &send).await?;
                anyhow::ensure!(status == StatusCode::OK, "{what}: {status} {response}");
                let run = Uuid::parse_str(response["runId"].as_str().unwrap_or_default())
                    .map_err(|_| anyhow::anyhow!("no run: {response}"))?;
                assert_eq!(lane.run_status(run).await?, "canceled", "{what}");
                let run_metadata = lane
                    .metadata_of("select metadata from runs where id = $1", run)
                    .await?;
                assert_eq!(
                    run_metadata[claude_code_lane::SKIPPED_KEY],
                    json!({ "reason": reason }),
                    "{what}: {run_metadata}"
                );
                assert_eq!(
                    lane.written().await?,
                    Written {
                        prompts: before.prompts + 1,
                        runs: before.runs + 1,
                        messages: before.messages + 1,
                        ..before
                    },
                    "{what}: the message and a closed run, and no job"
                );
            }

            for (what, extra, on_claude_code) in
                [("a picture", attachments, 0), ("words", json!({}), 1)]
            {
                let chat = lane.chat().await?;
                let both = ambient(&[CLAUDE, "helper"], extra);
                let (status, response) = lane.send(&lane.owner(), chat, &both).await?;
                anyhow::ensure!(status == StatusCode::OK, "{what}: {status} {response}");
                let mut jobs = Vec::new();
                for id in lane.jobs_in(chat).await? {
                    jobs.push(lane.job(id).await?);
                }
                let (claude_code, others): (Vec<Job>, Vec<Job>) =
                    jobs.into_iter().partition(|job| job.engine.is_some());
                assert_eq!(
                    (claude_code.len(), others.len()),
                    (on_claude_code, 1),
                    "{what}: {response}"
                );
                for job in claude_code.iter().chain(&others) {
                    let metadata = &job.payload["metadata"];
                    assert!(
                        crate::group_participation::metadata_marks_agent_evaluation(metadata),
                        "{what}: {metadata}"
                    );
                    assert_eq!(
                        metadata["writeScope"]["mode"], "read_only",
                        "{what}: {metadata}"
                    );
                }
                for job in &claude_code {
                    let metadata = &job.payload["metadata"];
                    assert_eq!(metadata["execution_mode"], "plan_only", "{metadata}");
                }
            }
            Ok(())
        },
    )
    .await
}

/// Lease (docs/Local-Engine-Turns.md 11.7, 11.19): a waiting lane turn is
/// leased only by a computer in its space that is private self-hosted,
/// attested as its person's own, with a `claudeCode` of version 2 ready on
/// the turn's login: never a hosted runtime that reports the capability,
/// even pinned to it, a teammate's or a service-owned computer, a Personal
/// Browser runtime, or the person's own computer without the capability, of
/// version 1, or without that login. The lease adds no envelope, metering
/// bind, job token, history or extras, keeps the internal workspace token,
/// is the turn's only one, and tells the runtime the login it took.
#[tokio::test]
async fn only_a_ready_computer_of_its_persons_own_leases_a_lane_turn_once() -> anyhow::Result<()> {
    with_lane(
        "lane-lease",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let (_, job) = lane.lane_turn().await?;
            let hosted = lane
                .computer(
                    "instafy-cloud",
                    capabilities(None, lane_ready(space.owner)),
                    "ready",
                    600,
                )
                .await?;
            let service_owned = lane
                .computer(
                    "self-hosted",
                    capabilities(Some(lane.service_user), lane_ready(space.owner)),
                    "ready",
                    600,
                )
                .await?;
            let personal_browser = lane
                .computer(
                    "self-hosted",
                    capabilities(
                        Some(space.owner),
                        with(
                            lane_ready(space.owner),
                            json!({ "personalBrowser": {
                                "enabled": true,
                                "ownerUserId": space.owner.to_string(),
                            } }),
                        ),
                    ),
                    "ready",
                    600,
                )
                .await?;
            for runtime in [
                hosted,
                service_owned,
                lane.member_desktop,
                personal_browser,
                space.runtime,
            ] {
                lane.leases_nothing(runtime, "another computer").await?;
            }
            // Pinned to any of them, none leases it either: the lease's own
            // clause keeps them out, a hosted runtime's included.
            for runtime in [hosted, lane.member_desktop, personal_browser, space.runtime] {
                lane.pin(job, Some(runtime)).await?;
                lane.leases_nothing(runtime, "pinned there").await?;
            }
            lane.pin(job, None).await?;
            // Nor does the person's own computer while it attests no
            // capability of version 2 ready on the turn's login, or another
            // owner.
            let login = first_login_of(space.owner);
            for (what, attested) in [
                (
                    "not ready",
                    capabilities(Some(space.owner), lane_not_ready(space.owner)),
                ),
                (
                    "version 1",
                    capabilities(
                        Some(space.owner),
                        json!({ "claudeCode": {
                            "version": 1,
                            "ready": true,
                            "logins": { login.to_string(): { "ready": true } },
                        } }),
                    ),
                ),
                (
                    "another login",
                    capabilities(Some(space.owner), lane_ready_on(&[Uuid::new_v4()])),
                ),
                (
                    "the login held",
                    capabilities(
                        Some(space.owner),
                        json!({ "claudeCode": {
                            "version": 2,
                            "ready": true,
                            "logins": { login.to_string(): {
                                "ready": false,
                                "reason": "plan_limit",
                                "resetsAt": (Utc::now() + chrono::Duration::hours(1)).to_rfc3339(),
                            } },
                        } }),
                    ),
                ),
                (
                    "no logins",
                    capabilities(Some(space.owner), lane_ready_on(&[])),
                ),
                ("no capability", capabilities(Some(space.owner), json!({}))),
                (
                    "another owner",
                    capabilities(Some(space.member), lane_ready(space.owner)),
                ),
            ] {
                lane.set_capabilities(lane.desktop, attested).await?;
                lane.leases_nothing(lane.desktop, what).await?;
            }
            lane.set_capabilities(
                lane.desktop,
                capabilities(Some(space.owner), lane_ready(space.owner)),
            )
            .await?;

            let leased = lane.lease_one(lane.desktop, job).await?;
            assert_eq!(leased["engine"], json!("claude-code"), "{leased}");
            assert_eq!(leased["lease_attempts"], json!(1), "{leased}");
            // The runtime is told the login the lease took, which the job
            // keeps.
            assert_eq!(
                leased["claude_code_login_id"],
                json!(login.to_string()),
                "{leased}"
            );
            assert_eq!(lane.job(job).await?.claude_code_login_id, Some(login));
            for key in [
                "proxy",
                "controller_token",
                "controller_token_expires_at",
                "controller_token_scopes",
                "grants",
                "grant_token",
                "credential_id",
            ] {
                assert!(leased.get(key).is_none(), "{key}: {leased}");
            }
            assert!(
                leased["workspace_token"]
                    .as_str()
                    .is_some_and(|token| !token.is_empty()),
                "{leased}"
            );
            let scopes = leased["workspace_token_scopes"]
                .as_array()
                .cloned()
                .unwrap_or_default();
            for scope in [
                crate::origins::JOB_WORKSPACE_LEASE_WRITE_SCOPE,
                crate::origins::JOB_ORIGIN_TOKEN_MINT_SCOPE,
            ] {
                assert!(scopes.contains(&json!(scope)), "{scope}: {leased}");
            }
            let payload = &leased["payload"];
            assert_eq!(payload["prompt_text"], json!(WORDS));
            for key in [
                "conversation_history",
                "skill_setup_openers",
                crate::browser_hand_back::TURNS_SINCE_KEY,
                crate::browser_hand_back::READS_NOTE_KEY,
                crate::browser_hand_back::AFTER_A_PROMPT_KEY,
                "space_pages",
                "attachment_downloads",
            ] {
                assert!(payload.get(key).is_none(), "{key}: {payload}");
            }
            let platform_records: i64 = sql_one(
                lane.pool(),
                "select count(*) from ai_usage_jobs where job_id = $1",
                &[&job],
            )
            .await?;
            assert_eq!(platform_records, 0, "no metering bind");

            // Leased once: put back in the queue, no computer of the person's
            // leases it again.
            lane.put_back(job).await?;
            for computer in [lane.desktop, lane.second_desktop] {
                lane.leases_nothing(computer, "leased once").await?;
            }
            Ok(())
        },
    )
    .await
}

/// A Claude Code login runs as many turns at once as the computers running
/// them allow (docs/Local-Engine-Turns.md 11.23, D54, D56):
/// - a computer that attests no number runs one turn at a time, and meanwhile
///   another computer of its person's takes their next turn on the same login;
/// - a computer that attests 2 runs two at once, and its third waits until one
///   of them ends;
/// - a number out of range, or not a whole number, counts as 1;
/// - a computer running Claude Code turns takes no other work meanwhile, and
///   the idle poll agrees;
/// - while other work pinned to it waits, it takes no further Claude Code
///   turn, and the work runs once its turns end, before the next one.
#[tokio::test]
async fn a_login_runs_several_turns_at_once_as_its_computers_allow() -> anyhow::Result<()> {
    with_lane(
        "lane-turns-at-once",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let login = first_login_of(space.owner);
            let (_, first) = lane.lane_turn().await?;
            let (_, second) = lane.lane_turn().await?;
            let (_, third) = lane.lane_turn().await?;
            let (_, fourth) = lane.lane_turn().await?;
            // The second desktop attests no number: one at a time there.
            lane.lease_one(lane.second_desktop, first).await?;
            lane.leases_nothing(
                lane.second_desktop,
                "one at a time on a computer that attests no number",
            )
            .await?;
            // The desktop, which attests 2, takes the next two on the same
            // login meanwhile, and a third waits for one of them.
            lane.set_capabilities(
                lane.desktop,
                capabilities(Some(space.owner), lane_ready_at_once(&[login], json!(2))),
            )
            .await?;
            lane.lease_one(lane.desktop, second).await?;
            lane.lease_one(lane.desktop, third).await?;
            lane.leases_nothing(lane.desktop, "two at once on a computer that attests 2")
                .await?;
            let running_on_the_login: i64 = sql_one(
                lane.pool(),
                "select count(*) from agent_jobs
                  where engine = 'claude-code' and status = 'leased'
                    and claude_code_login_id = $1",
                &[&login],
            )
            .await?;
            assert_eq!(running_on_the_login, 3, "no limit per login");
            // Other work for the desktop waits while it runs Claude Code
            // turns, and its idle poll finds nothing to wait for.
            let other_work = lane
                .queue_codex_job(lane.desktop, lane.chat().await?, 0, json!({}))
                .await?;
            lane.leases_nothing(lane.desktop, "no other work beside Claude Code turns")
                .await?;
            lane.idles(lane.desktop, "the idle poll leaves other work out too")
                .await?;
            // A number out of range, or not a whole number, counts as 1.
            for number in [json!(4), json!(0), json!(2.5), json!("2"), json!(null)] {
                lane.set_capabilities(
                    lane.desktop,
                    capabilities(
                        Some(space.owner),
                        lane_ready_at_once(&[login], number.clone()),
                    ),
                )
                .await?;
                lane.leases_nothing(lane.desktop, &format!("{number} counts as 1"))
                    .await?;
            }
            lane.set_capabilities(
                lane.desktop,
                capabilities(Some(space.owner), lane_ready_at_once(&[login], json!(2))),
            )
            .await?;
            // One of the desktop's turns ends: with other work waiting for it,
            // it takes no fourth, so the work does not starve; once its last
            // Claude Code turn ends, it takes the work, and the fourth after.
            for (computer, job) in [(lane.desktop, second), (lane.second_desktop, first)] {
                lane.harness
                    .complete(
                        computer,
                        job,
                        json!({ "outcome": "succeeded", "summary": "Fixed the build." }),
                    )
                    .await?;
            }
            lane.leases_nothing(
                lane.desktop,
                "other work waits for it: no fourth Claude Code turn",
            )
            .await?;
            lane.harness
                .complete(
                    lane.desktop,
                    third,
                    json!({ "outcome": "succeeded", "summary": "Fixed the build." }),
                )
                .await?;
            lane.lease_one(lane.desktop, other_work).await?;
            lane.end_job(other_work).await?;
            lane.lease_one(lane.desktop, fourth).await?;
            Ok(())
        },
    )
    .await
}

/// Turns on two Claude Code logins of one person run at once, on two of
/// their computers (docs/Local-Engine-Turns.md 11.19): a turn of an agent
/// that names the owner's second login is leased while a turn on their
/// first runs, by a computer that attests the second ready, and the job
/// keeps the login each lease took. A computer that attests only the first
/// login never takes a turn on the second, nor one attesting no login, and
/// a computer that runs a lane turn and attests no number of turns at once
/// takes no second one, whatever logins it attests (D54).
#[tokio::test]
async fn turns_on_two_logins_of_one_person_run_at_once() -> anyhow::Result<()> {
    with_lane(
        "lane-two-logins",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let first_login = first_login_of(space.owner);
            let second_login = Uuid::new_v4();
            sql(
                lane.pool(),
                "insert into claude_code_logins (id, user_id, label) values ($1, $2, 'Work')",
                &[&second_login, &space.owner],
            )
            .await?;
            // @claude runs on the first login; @worker, a second Claude Code
            // agent of the owner's, names the second.
            let worker = lane.claude_code_agent(space.owner, "worker").await?;
            sql(
                lane.pool(),
                "update user_agents set claude_code_login_id = $2 where id = $1",
                &[&worker, &second_login],
            )
            .await?;
            let first_turn = lane
                .admitted(lane.chat().await?, &lane_send(lane_metadata(json!({}))))
                .await?;
            let second_turn = lane
                .admitted(
                    lane.chat().await?,
                    &lane_send(metadata_for(&["worker"], json!({}))),
                )
                .await?;
            assert_eq!(
                lane.job(second_turn).await?.claude_code_login_ids,
                Some(vec![second_login])
            );
            // One message to both, which only read: each run names its own
            // agent's login, and the message and prompt, whose two turns run
            // on different logins, name none.
            let (status, both) = lane
                .send(
                    &lane.owner(),
                    lane.chat().await?,
                    &lane_send(metadata_for(
                        &[CLAUDE, "worker"],
                        json!({ "writeIntent": false }),
                    )),
                )
                .await?;
            anyhow::ensure!(status == StatusCode::OK, "both: {status} {both}");
            let (lane_jobs, others) = lane.jobs_of(&both).await?;
            assert!(others.is_empty(), "{both}");
            let mut logins: Vec<Option<Vec<Uuid>>> = lane_jobs
                .iter()
                .map(|job| job.claude_code_login_ids.clone())
                .collect();
            logins.sort();
            let mut expected_logins = vec![Some(vec![first_login]), Some(vec![second_login])];
            expected_logins.sort();
            assert_eq!(logins, expected_logins);
            for job in &lane_jobs {
                let run = lane
                    .metadata_of(
                        "select metadata from runs where id = $1",
                        job.run_id.expect("run"),
                    )
                    .await?;
                let login = job
                    .claude_code_login_ids
                    .as_ref()
                    .and_then(|logins| logins.first().copied());
                assert_lane_stamps(&run, login, "each run");
            }
            for (what, query) in [
                (
                    "the message to both",
                    "select m.metadata from conversation_messages m
                       join runs r on r.prompt_id = m.prompt_id
                      where r.id = $1 and m.role = 'user'",
                ),
                (
                    "the prompt to both",
                    "select p.metadata from prompts p join runs r on r.prompt_id = p.id
                      where r.id = $1",
                ),
            ] {
                let metadata = lane
                    .metadata_of(query, lane_jobs[0].run_id.expect("run"))
                    .await?;
                assert_lane_stamps(&metadata, None, what);
            }
            for job in &lane_jobs {
                sql(
                    lane.pool(),
                    "update agent_jobs set status = 'completed', completed_at = now()
                      where run_id = $1",
                    &[&job.run_id],
                )
                .await?;
            }
            // The desktop attests only the first login; the second desktop
            // both, and it takes the oldest turn, on the first.
            lane.set_capabilities(
                lane.second_desktop,
                capabilities(
                    Some(space.owner),
                    lane_ready_on(&[first_login, second_login]),
                ),
            )
            .await?;
            let leased = lane.lease_one(lane.second_desktop, first_turn).await?;
            assert_eq!(
                leased["claude_code_login_id"],
                json!(first_login.to_string())
            );
            // The desktop, which runs nothing, never takes the second login's
            // turn, which it does not attest.
            lane.leases_nothing(lane.desktop, "the second login is not set up there")
                .await?;
            // A computer of the owner's that attests no login takes none.
            let no_logins = lane
                .computer(
                    "self-hosted",
                    capabilities(Some(space.owner), lane_ready_on(&[])),
                    "ready",
                    600,
                )
                .await?;
            lane.leases_nothing(no_logins, "no login").await?;
            // Nor does the second desktop, though it attests the second login
            // ready and no turn holds it: it runs a lane turn already.
            lane.leases_nothing(lane.second_desktop, "one lane turn at a time on a computer")
                .await?;
            // A third computer of the owner's, ready on the second login,
            // takes it while the first login's turn runs.
            let third = lane
                .computer(
                    "self-hosted",
                    capabilities(Some(space.owner), lane_ready_on(&[second_login])),
                    "ready",
                    600,
                )
                .await?;
            let leased = lane.lease_one(third, second_turn).await?;
            assert_eq!(
                leased["claude_code_login_id"],
                json!(second_login.to_string())
            );
            let running: Vec<(Uuid, Option<Uuid>)> = lane
                .pool()
                .get()
                .await?
                .query(
                    "select id, claude_code_login_id from agent_jobs
                      where project_id = $1 and engine = 'claude-code' and status = 'leased'
                      order by claude_code_login_id",
                    &[&space.project_id],
                )
                .await?
                .iter()
                .map(|row| (row.get(0), row.get(1)))
                .collect();
            let mut expected = vec![
                (first_turn, Some(first_login)),
                (second_turn, Some(second_login)),
            ];
            expected.sort_by_key(|(_, login)| *login);
            assert_eq!(running, expected, "two turns of one person run at once");
            Ok(())
        },
    )
    .await
}

/// A waiting turn whose Claude Code login was deleted takes its person's
/// first login when a computer leases it (docs/Local-Engine-Turns.md 11.19),
/// and a person with no login at all has turns that wait: no computer of
/// theirs leases one, whatever it attests.
#[tokio::test]
async fn a_turn_whose_login_was_deleted_takes_its_persons_first_login() -> anyhow::Result<()> {
    with_lane(
        "lane-deleted-login",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let first_login = first_login_of(space.owner);
            let work = Uuid::new_v4();
            sql(
                lane.pool(),
                "insert into claude_code_logins (id, user_id, label) values ($1, $2, 'Work')",
                &[&work, &space.owner],
            )
            .await?;
            sql(
                lane.pool(),
                "update user_agents set claude_code_login_id = $2 where id = $1",
                &[&lane.owner_claude, &work],
            )
            .await?;
            let (_, job) = lane.lane_turn().await?;
            assert_eq!(lane.job(job).await?.claude_code_login_ids, Some(vec![work]));
            // The desktop attests both logins; the second desktop only the
            // first.
            lane.set_capabilities(
                lane.desktop,
                capabilities(Some(space.owner), lane_ready_on(&[first_login, work])),
            )
            .await?;
            lane.leases_nothing(lane.second_desktop, "the turn's login is not set up there")
                .await?;
            // The person deletes the login: the agent loses it, and the turn
            // takes their first login, which the second desktop attests.
            sql(
                lane.pool(),
                "delete from claude_code_logins where id = $1",
                &[&work],
            )
            .await?;
            let agent_login: Option<Uuid> = sql_one(
                lane.pool(),
                "select claude_code_login_id from user_agents where id = $1",
                &[&lane.owner_claude],
            )
            .await?;
            assert_eq!(agent_login, None, "on delete set null");
            let leased = lane.lease_one(lane.second_desktop, job).await?;
            assert_eq!(
                leased["claude_code_login_id"],
                json!(first_login.to_string())
            );
            assert_eq!(lane.job(job).await?.claude_code_login_id, Some(first_login));

            // The member deletes their only login: their turn waits.
            sql(
                lane.pool(),
                "delete from claude_code_logins where user_id = $1",
                &[&space.member],
            )
            .await?;
            let member_turn = lane
                .admitted_as(
                    &lane.token(space.member),
                    lane.chat().await?,
                    &lane_send(lane_metadata(json!({}))),
                )
                .await?;
            assert_eq!(
                lane.job(member_turn).await?.claude_code_login_ids,
                Some(Vec::new()),
                "a person with no login"
            );
            lane.leases_nothing(lane.member_desktop, "a person with no login")
                .await?;
            assert_eq!(lane.job(member_turn).await?.status, "queued");
            // A login they add later is their first, and the turn takes it.
            let added = Uuid::new_v4();
            sql(
                lane.pool(),
                "insert into claude_code_logins (id, user_id, label) values ($1, $2, 'Home')",
                &[&added, &space.member],
            )
            .await?;
            lane.set_capabilities(
                lane.member_desktop,
                capabilities(Some(space.member), lane_ready_on(&[added])),
            )
            .await?;
            let leased = lane.lease_one(lane.member_desktop, member_turn).await?;
            assert_eq!(leased["claude_code_login_id"], json!(added.to_string()));
            Ok(())
        },
    )
    .await
}

/// A runtime older than the Claude Code logins, which reports `claudeCode`
/// of version 1, leases no lane turn, whatever else it attests
/// (docs/Local-Engine-Turns.md 11.19): its person's turns wait for a
/// current one.
#[tokio::test]
async fn a_version_1_runtime_leases_no_lane_turn() -> anyhow::Result<()> {
    with_lane(
        "lane-version-1",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let login = first_login_of(space.owner);
            let (_, job) = lane.lane_turn().await?;
            for computer in [lane.desktop, lane.second_desktop] {
                lane.set_capabilities(
                    computer,
                    capabilities(
                        Some(space.owner),
                        json!({ "claudeCode": {
                            "version": 1,
                            "ready": true,
                            "planSignIn": true,
                            "logins": { login.to_string(): { "ready": true } },
                        } }),
                    ),
                )
                .await?;
                lane.leases_nothing(computer, "version 1").await?;
            }
            assert_eq!(lane.job(job).await?.status, "queued");
            lane.set_capabilities(
                lane.desktop,
                capabilities(Some(space.owner), lane_ready(space.owner)),
            )
            .await?;
            lane.lease_one(lane.desktop, job).await?;
            Ok(())
        },
    )
    .await
}

/// A runtime's poll idles while each lane turn of its space waits for what
/// this computer cannot give it, by the lease's own lane conditions
/// (docs/Local-Engine-Turns.md 11.7, 11.19, 11.23): its person's only login
/// held at its plan's limit here, a login set up only on another computer, a
/// capability of version 1, or this computer running as many lane turns as it
/// attests already. Such a poll runs no lease transaction and is held for its
/// whole wait; once the computer can take the turn, its poll leases it at
/// once. Another turn on the same login holds nothing (D56): the person's
/// other computer takes their next turn on it.
#[tokio::test]
async fn a_poll_idles_while_its_persons_turn_waits_for_what_its_computer_cannot_give(
) -> anyhow::Result<()> {
    with_lane(
        "lane-idle-poll",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let login = first_login_of(space.owner);
            let (_, job) = lane.lane_turn().await?;
            for (what, claude_code) in [
                (
                    "its only login held at its plan's limit",
                    json!({
                        "version": 2,
                        "ready": true,
                        "logins": { login.to_string(): {
                            "ready": false,
                            "reason": "plan_limit",
                            "resetsAt": (Utc::now() + chrono::Duration::days(6)).to_rfc3339(),
                        } },
                    }),
                ),
                (
                    "its login set up only on another computer",
                    lane_ready_on(&[Uuid::new_v4()])["claudeCode"].clone(),
                ),
                (
                    "a capability of version 1",
                    json!({
                        "version": 1,
                        "ready": true,
                        "logins": { login.to_string(): { "ready": true } },
                    }),
                ),
            ] {
                lane.set_capabilities(
                    lane.desktop,
                    capabilities(Some(space.owner), json!({ "claudeCode": claude_code })),
                )
                .await?;
                lane.idles(lane.desktop, what).await?;
            }
            assert_eq!(lane.job(job).await?.status, "queued");

            // Ready on the turn's login, the computer's poll leases it at once.
            lane.set_capabilities(
                lane.desktop,
                capabilities(Some(space.owner), lane_ready(space.owner)),
            )
            .await?;
            let (body, _) = lane
                .held_poll(lane.desktop, std::time::Duration::from_millis(1_000))
                .await?;
            assert_eq!(body["jobs"].as_array().map(Vec::len), Some(1), "{body}");
            assert_eq!(body["jobs"][0]["id"], json!(job), "{body}");
            assert!(body.get("waited").is_none(), "{body}");

            // While it runs, the person's next turn waits for the desktop,
            // which attests no number and so runs one at a time: its poll
            // idles. Their second desktop's poll takes it on the same login.
            let (_, next) = lane.lane_turn().await?;
            lane.idles(
                lane.desktop,
                "the computer runs as many lane turns as it attests",
            )
            .await?;
            let (body, _) = lane
                .held_poll(lane.second_desktop, std::time::Duration::from_millis(1_000))
                .await?;
            assert_eq!(body["jobs"][0]["id"], json!(next), "{body}");
            assert_eq!(
                body["jobs"][0]["claude_code_login_id"],
                json!(login.to_string()),
                "{body}"
            );
            Ok(())
        },
    )
    .await
}

/// A login deleted while its agent is saved stays deleted
/// (docs/Local-Engine-Turns.md 11.19): a save that read the agent before the
/// delete, and writes after it, neither fails nor writes the deleted login
/// back, and keeps the rest of what it saves.
#[tokio::test]
async fn a_login_deleted_while_its_agent_is_saved_stays_deleted() -> anyhow::Result<()> {
    with_lane(
        "lane-login-deleted-during-save",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let work = Uuid::new_v4();
            sql(
                lane.pool(),
                "insert into claude_code_logins (id, user_id, label) values ($1, $2, 'Work')",
                &[&work, &space.owner],
            )
            .await?;
            sql(
                lane.pool(),
                "update user_agents set claude_code_login_id = $2 where id = $1",
                &[&lane.owner_claude, &work],
            )
            .await?;
            // The delete's transaction holds the agent's row first, so the
            // save reads the agent, then waits to write it.
            let mut connection = lane.pool().get().await?;
            let deleting = connection.transaction().await?;
            deleting
                .execute(
                    "select 1 from user_agents where id = $1 for update",
                    &[&lane.owner_claude],
                )
                .await?;
            let deleting_pid: i32 = deleting
                .query_one("select pg_backend_pid()", &[])
                .await?
                .get(0);
            let owner = lane.owner();
            let save = lane.harness.call(
                "PATCH",
                format!("/me/agents/{}", lane.owner_claude),
                Some(&owner),
                Some(json!({ "displayName": "Claude at home" })),
            );
            let delete = async {
                eventually("the save waits for the agent's row", || async {
                    let waiting: bool = sql_one(
                        lane.pool(),
                        "select exists (
                             select 1 from pg_stat_activity
                              where $1 = any(pg_blocking_pids(pid))
                         )",
                        &[&deleting_pid],
                    )
                    .await?;
                    Ok(waiting.then_some(()))
                })
                .await?;
                // The login goes, and with it the agent's link to it.
                deleting
                    .execute("delete from claude_code_logins where id = $1", &[&work])
                    .await?;
                deleting.commit().await?;
                anyhow::Ok(())
            };
            let (saved, deleted) = tokio::join!(save, delete);
            deleted?;
            let (status, agent) = saved?;
            assert_eq!(status, StatusCode::OK, "{agent}");
            assert!(agent["claudeCodeLoginId"].is_null(), "{agent}");
            assert_eq!(agent["displayName"], json!("Claude at home"));
            let stored: Option<Uuid> = sql_one(
                lane.pool(),
                "select claude_code_login_id from user_agents where id = $1",
                &[&lane.owner_claude],
            )
            .await?;
            assert_eq!(stored, None);
            Ok(())
        },
    )
    .await
}

/// A person's Claude Code logins (docs/Local-Engine-Turns.md 11.19), through
/// their own session alone: listed oldest first, added only while the switch
/// covers them, with a trimmed one-line label of 1 to 60 characters that no
/// other login of theirs has ignoring case, at most ten, renamed and deleted
/// only as their own. Another person's login is never found, and the service
/// role and a job's token are refused every route.
#[tokio::test]
async fn a_persons_claude_code_logins_are_their_own() -> anyhow::Result<()> {
    with_lane(
        "lane-logins",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let owner = lane.owner();
            let call = |token: &str, method: &str, path: String, body: Option<JsonValue>| {
                let lane = &lane;
                let token = token.to_string();
                let method = method.to_string();
                async move { lane.harness.call(&method, path, Some(&token), body).await }
            };
            let listed = |token: String| {
                let call = &call;
                async move {
                    let (status, body) =
                        call(&token, "GET", "/me/claude-code-logins".to_string(), None).await?;
                    anyhow::ensure!(status == StatusCode::OK, "list: {status} {body}");
                    anyhow::Ok(
                        body["logins"]
                            .as_array()
                            .cloned()
                            .unwrap_or_default()
                            .iter()
                            .map(|login| login["label"].as_str().unwrap_or_default().to_string())
                            .collect::<Vec<_>>(),
                    )
                }
            };
            let first = first_login_of(space.owner);
            let (status, body) =
                call(&owner, "GET", "/me/claude-code-logins".to_string(), None).await?;
            assert_eq!(status, StatusCode::OK, "{body}");
            assert_eq!(body["logins"].as_array().map(Vec::len), Some(1), "{body}");
            assert_eq!(body["logins"][0]["id"], json!(first.to_string()));
            assert_eq!(body["logins"][0]["label"], json!("Claude Code"));
            assert!(body["logins"][0]["createdAt"].is_string(), "{body}");

            // Added, trimmed, after the first.
            let (status, work) = call(
                &owner,
                "POST",
                "/me/claude-code-logins".to_string(),
                Some(json!({ "label": "  Work \t" })),
            )
            .await?;
            assert_eq!(status, StatusCode::CREATED, "{work}");
            assert_eq!(work["label"], json!("Work"));
            let work_id = work["id"].as_str().expect("an id").to_string();
            assert_eq!(listed(owner.clone()).await?, ["Claude Code", "Work"]);

            // A label once trimmed is 1 to 60 characters on one line, with no
            // double quote or invisible character, and no other login of the
            // person's has it, ignoring case.
            for label in [
                json!(""),
                json!("   "),
                json!("Work\nHome"),
                json!("Tab\u{0007}"),
                json!("é".repeat(61)),
                json!("Work \"plan\""),
                json!("Work\u{200B}plan"),
                JsonValue::Null,
            ] {
                let (status, body) = call(
                    &owner,
                    "POST",
                    "/me/claude-code-logins".to_string(),
                    Some(json!({ "label": label })),
                )
                .await?;
                assert_eq!(
                    (status, body["code"].as_str()),
                    (
                        StatusCode::BAD_REQUEST,
                        Some("claude_code_login_label_invalid")
                    ),
                    "{label}: {body}"
                );
            }
            let (status, body) = call(
                &owner,
                "POST",
                "/me/claude-code-logins".to_string(),
                Some(json!({ "label": "WORK" })),
            )
            .await?;
            assert_eq!(
                (status, body["code"].as_str()),
                (StatusCode::CONFLICT, Some("claude_code_login_label_taken")),
                "{body}"
            );
            // The member may use the same label for a login of their own.
            let member = lane.token(space.member);
            let (status, body) = call(
                &member,
                "POST",
                "/me/claude-code-logins".to_string(),
                Some(json!({ "label": "Work" })),
            )
            .await?;
            assert_eq!(status, StatusCode::CREATED, "{body}");
            assert_eq!(listed(member.clone()).await?, ["Claude Code", "Work"]);

            // Renamed, and only to a label the person has free.
            let (status, renamed) = call(
                &owner,
                "PATCH",
                format!("/me/claude-code-logins/{work_id}"),
                Some(json!({ "label": "Work plan" })),
            )
            .await?;
            assert_eq!(status, StatusCode::OK, "{renamed}");
            assert_eq!(
                (renamed["id"].as_str(), renamed["label"].as_str()),
                (Some(work_id.as_str()), Some("Work plan"))
            );
            let (status, body) = call(
                &owner,
                "PATCH",
                format!("/me/claude-code-logins/{work_id}"),
                Some(json!({ "label": "claude code" })),
            )
            .await?;
            assert_eq!(
                (status, body["code"].as_str()),
                (StatusCode::CONFLICT, Some("claude_code_login_label_taken")),
                "{body}"
            );
            // Another person's login is never found, renamed or deleted.
            let members_first = first_login_of(space.member);
            for (method, body) in [
                ("PATCH", Some(json!({ "label": "Mine now" }))),
                ("DELETE", None),
            ] {
                let (status, response) = call(
                    &owner,
                    method,
                    format!("/me/claude-code-logins/{members_first}"),
                    body,
                )
                .await?;
                assert_eq!(status, StatusCode::NOT_FOUND, "{method}: {response}");
            }
            assert_eq!(listed(member.clone()).await?, ["Claude Code", "Work"]);

            // At most ten.
            for n in 3..=10 {
                let (status, body) = call(
                    &owner,
                    "POST",
                    "/me/claude-code-logins".to_string(),
                    Some(json!({ "label": format!("Login {n}") })),
                )
                .await?;
                assert_eq!(status, StatusCode::CREATED, "{n}: {body}");
            }
            let (status, body) = call(
                &owner,
                "POST",
                "/me/claude-code-logins".to_string(),
                Some(json!({ "label": "Eleventh" })),
            )
            .await?;
            assert_eq!(
                (status, body["code"].as_str()),
                (StatusCode::CONFLICT, Some("claude_code_login_limit")),
                "{body}"
            );
            assert_eq!(listed(owner.clone()).await?.len(), 10);

            // Deleted, it is gone, and a new one fits again.
            let (status, body) = call(
                &owner,
                "DELETE",
                format!("/me/claude-code-logins/{work_id}"),
                None,
            )
            .await?;
            assert_eq!(status, StatusCode::NO_CONTENT, "{body}");
            let (status, _) = call(
                &owner,
                "DELETE",
                format!("/me/claude-code-logins/{work_id}"),
                None,
            )
            .await?;
            assert_eq!(status, StatusCode::NOT_FOUND);
            assert_eq!(listed(owner.clone()).await?.len(), 9);
            assert!(!listed(owner.clone())
                .await?
                .contains(&"Work plan".to_string()));

            // The guest, whom the switch does not cover, lists theirs but
            // adds none.
            let guest = lane.token(space.guest);
            assert!(listed(guest.clone()).await?.is_empty());
            let (status, body) = call(
                &guest,
                "POST",
                "/me/claude-code-logins".to_string(),
                Some(json!({ "label": "Mine" })),
            )
            .await?;
            assert_eq!(
                (status, body["code"].as_str()),
                (
                    StatusCode::FORBIDDEN,
                    Some(claude_code_lane::TURN_NOT_ALLOWED)
                ),
                "{body}"
            );

            // The service role and a job's token are refused every route.
            let codex_chat = lane.chat().await?;
            lane.admitted(codex_chat, &octo_send(space.runtime)).await?;
            let leased = lane.harness.lease(space.runtime).await?;
            let job_token = leased["controller_token"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("no job token: {leased}"))?
                .to_string();
            for token in [SERVICE_ROLE.to_string(), job_token] {
                for (method, path, body) in [
                    ("GET", "/me/claude-code-logins".to_string(), None),
                    (
                        "POST",
                        "/me/claude-code-logins".to_string(),
                        Some(json!({ "label": "Theirs" })),
                    ),
                    (
                        "PATCH",
                        format!("/me/claude-code-logins/{first}"),
                        Some(json!({ "label": "Theirs" })),
                    ),
                    ("DELETE", format!("/me/claude-code-logins/{first}"), None),
                ] {
                    let (status, response) = call(&token, method, path.clone(), body).await?;
                    assert_eq!(
                        status,
                        StatusCode::UNAUTHORIZED,
                        "{method} {path}: {response}"
                    );
                }
            }
            assert_eq!(listed(owner.clone()).await?[0], "Claude Code");
            Ok(())
        },
    )
    .await
}

/// An agent's Claude Code login (docs/Local-Engine-Turns.md 11.19): its owner
/// sets it as `claudeCodeLoginId`, with Claude Code as the agent's AI, only
/// to one of their own logins; the agent list returns it; null clears it;
/// choosing a connection or Instafy AI clears it, and so does deleting the
/// login. The agent's next turn runs on it, and its run, message and prompt
/// name it.
#[tokio::test]
async fn an_agents_claude_code_login_is_one_of_its_owners_own() -> anyhow::Result<()> {
    with_lane(
        "lane-agent-login",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let owner = lane.owner();
            let (status, work) = lane
                .harness
                .call(
                    "POST",
                    "/me/claude-code-logins",
                    Some(&owner),
                    Some(json!({ "label": "Work" })),
                )
                .await?;
            assert_eq!(status, StatusCode::CREATED, "{work}");
            let work = Uuid::parse_str(work["id"].as_str().expect("an id"))?;
            let patch = |agent: Uuid, body: JsonValue| {
                let lane = &lane;
                let owner = owner.clone();
                async move {
                    lane.harness
                        .call(
                            "PATCH",
                            format!("/me/agents/{agent}"),
                            Some(&owner),
                            Some(body),
                        )
                        .await
                }
            };
            let stored_login = |agent: Uuid| {
                let lane = &lane;
                async move {
                    sql_one::<Option<Uuid>>(
                        lane.pool(),
                        "select claude_code_login_id from user_agents where id = $1",
                        &[&agent],
                    )
                    .await
                }
            };

            let (status, agent) =
                patch(lane.owner_claude, json!({ "claudeCodeLoginId": work })).await?;
            assert_eq!(status, StatusCode::OK, "{agent}");
            assert_eq!(agent["claudeCodeLoginId"], json!(work.to_string()));
            assert_eq!(agent["provider"], json!("claude-code"));
            let (status, agents) = lane
                .harness
                .call("GET", "/me/agents", Some(&owner), None)
                .await?;
            assert_eq!(status, StatusCode::OK, "{agents}");
            let listed = agents
                .as_array()
                .and_then(|agents| {
                    agents
                        .iter()
                        .find(|agent| agent["id"] == json!(lane.owner_claude.to_string()))
                })
                .cloned()
                .unwrap_or(JsonValue::Null);
            assert_eq!(
                listed["claudeCodeLoginId"],
                json!(work.to_string()),
                "{agents}"
            );
            assert!(
                agents
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|agent| agent["id"] != json!(lane.owner_claude.to_string()))
                    .all(|agent| agent["claudeCodeLoginId"].is_null()),
                "{agents}"
            );

            // Only one of the owner's own logins.
            for unknown in [
                json!(first_login_of(space.member).to_string()),
                json!(Uuid::new_v4().to_string()),
                json!("not-a-login"),
                json!(""),
            ] {
                let (status, body) =
                    patch(lane.owner_claude, json!({ "claudeCodeLoginId": unknown })).await?;
                assert_eq!(
                    (status, body["code"].as_str()),
                    (
                        StatusCode::UNPROCESSABLE_ENTITY,
                        Some("claude_code_login_unknown")
                    ),
                    "{unknown}: {body}"
                );
            }
            assert_eq!(stored_login(lane.owner_claude).await?, Some(work));
            // The reference keeps another person's login out whoever writes
            // the row.
            let refused = sql(
                lane.pool(),
                "update user_agents set claude_code_login_id = $2 where id = $1",
                &[&lane.owner_claude, &first_login_of(space.member)],
            )
            .await
            .expect_err("another person's login");
            assert_eq!(
                refused
                    .downcast_ref::<tokio_postgres::Error>()
                    .and_then(tokio_postgres::Error::code),
                Some(&tokio_postgres::error::SqlState::FOREIGN_KEY_VIOLATION),
                "{refused}"
            );
            // Only with Claude Code as the agent's AI after the request.
            let helper = space.owner_agent;
            let (status, body) = patch(helper, json!({ "claudeCodeLoginId": work })).await?;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
            let (status, body) = patch(
                lane.owner_claude,
                json!({ "provider": "openai", "claudeCodeLoginId": work }),
            )
            .await?;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
            assert_eq!(stored_login(lane.owner_claude).await?, Some(work));
            let (status, body) = lane
                .harness
                .call(
                    "POST",
                    "/me/agents",
                    Some(&owner),
                    Some(json!({ "handle": "coder", "claudeCodeLoginId": work })),
                )
                .await?;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");

            // Absent keeps it; the agent's next turn runs on it, and its
            // run, message and prompt name it.
            let (status, agent) = patch(
                lane.owner_claude,
                json!({ "displayName": "Claude at work" }),
            )
            .await?;
            assert_eq!(status, StatusCode::OK, "{agent}");
            assert_eq!(agent["claudeCodeLoginId"], json!(work.to_string()));
            let job = lane.job(lane.lane_turn().await?.1).await?;
            assert_eq!(job.claude_code_login_ids, Some(vec![work]));
            let run = job.run_id.expect("run");
            assert_lane_stamps(
                &lane
                    .metadata_of("select metadata from runs where id = $1", run)
                    .await?,
                Some(work),
                "run",
            );
            assert_lane_stamps(
                &lane
                    .metadata_of(
                        "select metadata from conversation_messages
                          where run_id = $1 and role = 'user'",
                        run,
                    )
                    .await?,
                Some(work),
                "message",
            );
            assert_lane_stamps(
                &lane
                    .metadata_of(
                        "select p.metadata from prompts p join runs r on r.prompt_id = p.id
                          where r.id = $1",
                        run,
                    )
                    .await?,
                Some(work),
                "prompt",
            );
            assert_lane_stamps(&job.payload["metadata"], None, "payload");
            lane.end_jobs().await?;

            // Null clears it: the first login.
            let (status, agent) =
                patch(lane.owner_claude, json!({ "claudeCodeLoginId": null })).await?;
            assert_eq!(status, StatusCode::OK, "{agent}");
            assert!(agent["claudeCodeLoginId"].is_null(), "{agent}");
            let job = lane.job(lane.lane_turn().await?.1).await?;
            assert_eq!(
                job.claude_code_login_ids,
                Some(vec![first_login_of(space.owner)])
            );
            lane.end_jobs().await?;

            // A new Claude Code agent may name one when it is made.
            let (status, coder) = lane
                .harness
                .call(
                    "POST",
                    "/me/agents",
                    Some(&owner),
                    Some(json!({
                        "handle": "coder",
                        "provider": "claude-code",
                        "claudeCodeLoginId": work,
                    })),
                )
                .await?;
            assert_eq!(status, StatusCode::OK, "{coder}");
            assert_eq!(coder["claudeCodeLoginId"], json!(work.to_string()));
            let coder = Uuid::parse_str(coder["id"].as_str().expect("an id"))?;

            // Choosing a connection clears it, and so does Instafy AI.
            let (status, agent) = patch(
                coder,
                json!({ "credentialId": lane.owner_credential.to_string() }),
            )
            .await?;
            assert_eq!(status, StatusCode::OK, "{agent}");
            assert_ne!(agent["provider"], json!("claude-code"));
            assert!(agent["claudeCodeLoginId"].is_null(), "{agent}");
            let (status, agent) =
                patch(lane.owner_claude, json!({ "claudeCodeLoginId": work })).await?;
            assert_eq!(status, StatusCode::OK, "{agent}");
            let (status, agent) = patch(lane.owner_claude, json!({ "provider": "openai" })).await?;
            assert_eq!(status, StatusCode::OK, "{agent}");
            assert!(agent["claudeCodeLoginId"].is_null(), "{agent}");
            assert_eq!(stored_login(lane.owner_claude).await?, None);

            // Deleting the login clears it from the agents that named it.
            let (status, agent) = patch(
                lane.owner_claude,
                json!({ "provider": "claude-code", "claudeCodeLoginId": work }),
            )
            .await?;
            assert_eq!(status, StatusCode::OK, "{agent}");
            assert_eq!(stored_login(lane.owner_claude).await?, Some(work));
            let (status, body) = lane
                .harness
                .call(
                    "DELETE",
                    format!("/me/claude-code-logins/{work}"),
                    Some(&owner),
                    None,
                )
                .await?;
            assert_eq!(status, StatusCode::NO_CONTENT, "{body}");
            assert_eq!(stored_login(lane.owner_claude).await?, None);
            assert_eq!(lane.ai_of(lane.owner_claude).await?.0, "claude-code");
            Ok(())
        },
    )
    .await
}

/// A lane turn waits for its person's computer however long
/// (docs/Local-Engine-Turns.md 11.7): sent while none of their computers can
/// take it, it is admitted, and past the minute a granted turn has to start
/// and the stranded-platform grace, no sweep fails it; once a computer of
/// theirs is back, it takes the turn.
#[tokio::test]
async fn a_lane_turn_waits_for_its_persons_computer_however_long() -> anyhow::Result<()> {
    with_lane(
        "lane-waits",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            // One of the owner's computers is off, and the other's Claude
            // Code is not ready.
            sql(
                lane.pool(),
                "update runtimes set status = 'stopped' where id = $1",
                &[&lane.desktop],
            )
            .await?;
            lane.set_capabilities(
                lane.second_desktop,
                capabilities(Some(space.owner), lane_not_ready(space.owner)),
            )
            .await?;
            let (_, job) = lane.lane_turn().await?;
            lane.leases_nothing(lane.second_desktop, "not ready")
                .await?;
            sql(
                lane.pool(),
                "update agent_jobs
                    set created_at = now() - interval '3 days',
                        trigger_received_at = now() - interval '3 days'
                  where id = $1",
                &[&job],
            )
            .await?;
            lane.sweep_while_active().await?;
            let waiting = lane.job(job).await?;
            assert_eq!(
                (waiting.status.as_str(), waiting.lease_attempts),
                ("queued", 0)
            );
            assert_eq!(
                lane.run_status(waiting.run_id.expect("run")).await?,
                "queued"
            );
            // Its computer is back.
            lane.lease_one(lane.desktop, job).await?;
            Ok(())
        },
    )
    .await
}

/// A lane turn that waited while its person's computer was away starts once
/// that has been back for four minutes (docs/Local-Engine-Turns.md 11.7):
/// begun while a sleeping Mac wakes by itself for a moment, it would be cut
/// off and never run again. One sent a minute before the return waited too.
/// Until then the computer's poll idles, and a turn sent since its return
/// starts at once.
#[tokio::test]
async fn a_lane_turn_of_the_night_waits_until_its_computer_is_back_for_four_minutes(
) -> anyhow::Result<()> {
    with_lane(
        "lane-computer-just-back",
        |_, _| {},
        |lane| async move {
            let (_, of_the_night) = lane.lane_turn().await?;
            sql(
                lane.pool(),
                "update agent_jobs
                    set created_at = now() - interval '1 minute',
                        trigger_received_at = now() - interval '1 minute'
                  where id = $1",
                &[&of_the_night],
            )
            .await?;
            sql(
                lane.pool(),
                "update runtimes
                    set capabilities = jsonb_set(
                            capabilities, '{_instafyBackSinceMs}',
                            to_jsonb(floor(extract(epoch from now()) * 1000)::bigint)
                        )
                  where id = $1",
                &[&lane.desktop],
            )
            .await?;
            let what = "its computer just came back";
            lane.leases_nothing(lane.desktop, what).await?;
            lane.idles(lane.desktop, what).await?;

            let (_, since) = lane.lane_turn().await?;
            lane.lease_one(lane.desktop, since).await?;
            lane.end_job(since).await?;
            lane.leases_nothing(lane.desktop, what).await?;

            stay_back_for(lane.pool(), &lane.desktop, 241).await?;
            lane.lease_one(lane.desktop, of_the_night).await?;
            Ok(())
        },
    )
    .await
}

/// A computer takes the work pinned to it before a lane turn that waits for
/// any of its person's computers (version 1's "lane turn first" is gone), and
/// a lane turn is never batched: it is leased alone, and no batch's
/// continuation takes it, not even one of a team's plan in its own chat.
#[tokio::test]
async fn a_lane_turn_waits_behind_its_computers_pinned_work_and_is_never_batched(
) -> anyhow::Result<()> {
    with_lane(
        "lane-batch",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let (_, job) = lane.lane_turn().await?;
            // Work pinned to the same computer: a read-only job of a team's
            // plan, whose batch would take its plan's read-only jobs, and an
            // ordinary one.
            let other_chat = lane.chat().await?;
            let group = Uuid::new_v4().to_string();
            let plan_job = lane
                .queue_codex_job(
                    lane.desktop,
                    other_chat,
                    0,
                    json!({
                        "writeScope": { "mode": "read_only" },
                        "multiAgentPlan": { "groupId": group },
                    }),
                )
                .await?;
            let ordinary = lane
                .queue_codex_job(lane.desktop, other_chat, 1, json!({}))
                .await?;
            lane.lease_one(lane.desktop, plan_job).await?;
            lane.lease_one(lane.desktop, ordinary).await?;
            lane.lease_one(lane.desktop, job).await?;

            // No batch's continuation takes a lane turn, not even one of a
            // team's plan in the turn's own chat.
            lane.end_jobs().await?;
            let (chat_of_next, next) = lane.lane_turn().await?;
            {
                let mut connection = lane.pool().get().await?;
                let transaction = connection.transaction().await?;
                let continued = crate::agent::lease_next_agent_job(
                    &transaction,
                    &space.project_id,
                    Some(&lane.desktop),
                    120,
                    true,
                    false,
                    false,
                    true,
                    Some(&chat_of_next),
                    Some(group.as_str()),
                    true,
                )
                .await
                .map_err(|(status, error)| anyhow::anyhow!("lease: {status} {}", error.message))?;
                assert!(
                    continued.is_none(),
                    "a continuation leased {:?}",
                    continued.map(|job| job.id)
                );
                transaction.rollback().await?;
            }
            lane.lease_one(lane.desktop, next).await?;
            Ok(())
        },
    )
    .await
}

/// An expired lane lease, in a space that is still active, is never renewed
/// or leased again: a heartbeat on it gets a 409, and the 10 s sweep fails
/// the turn as `run_once_interrupted`, with the message its person's Studio
/// words.
#[tokio::test]
async fn an_expired_lane_lease_ends_its_turn_for_good() -> anyhow::Result<()> {
    with_lane(
        "lane-expired-lease",
        |_, _| {},
        |lane| async move {
            let (_, job) = lane.lane_turn().await?;
            lane.lease_one(lane.desktop, job).await?;
            let heartbeat = || {
                lane.agent_call(
                    lane.desktop,
                    "/agent/heartbeat",
                    json!({ "job_id": job, "extend_seconds": 60 }),
                )
            };
            let (status, body) = heartbeat().await?;
            assert_eq!(status, StatusCode::OK, "a live lease: {body}");
            sql(
                lane.pool(),
                "update agent_jobs set lease_expires_at = now() - interval '1 second'
                  where id = $1",
                &[&job],
            )
            .await?;
            let (status, body) = heartbeat().await?;
            assert_eq!(status, StatusCode::CONFLICT, "an expired lease: {body}");
            assert_eq!(lane.job(job).await?.status, "leased");

            lane.sweep_while_active().await?;
            let (status, error, _) = lane.ended(job).await?;
            assert_eq!(status, "failed");
            assert!(
                error
                    .as_deref()
                    .is_some_and(|error| error.contains("may run only once")),
                "{error:?}"
            );
            let run = lane.job(job).await?.run_id.expect("run");
            assert_eq!(lane.run_status(run).await?, "failed");
            let (_, metadata) = lane.failure_message(run).await?;
            assert_eq!(metadata["kind"], json!("run_once_interrupted"));
            assert_lane_failure(
                &metadata,
                "run_once_interrupted",
                Some(first_login_of(lane.space().owner)),
                "an expired lease",
            );
            for computer in [lane.desktop, lane.second_desktop] {
                lane.leases_nothing(computer, "an ended turn").await?;
            }
            Ok(())
        },
    )
    .await
}

/// The run-once sweep fails a lane turn put back in the queue after a lease
/// as `run_once_interrupted`, with the message its person's Studio words, and
/// leaves the turn that waits behind it, never leased, however old; that one
/// then runs.
#[tokio::test]
async fn the_run_once_sweep_fails_a_lane_turn_put_back_after_a_lease() -> anyhow::Result<()> {
    with_lane(
        "lane-run-once-sweep",
        |_, _| {},
        |lane| async move {
            let (_, interrupted) = lane.lane_turn().await?;
            lane.lease_one(lane.desktop, interrupted).await?;
            lane.put_back(interrupted).await?;
            let (_, waiting) = lane.lane_turn().await?;
            sql(
                lane.pool(),
                "update agent_jobs set trigger_received_at = now() - interval '2 hours'
                  where id = $1",
                &[&waiting],
            )
            .await?;

            lane.sweep_while_active().await?;
            let (status, error, _) = lane.ended(interrupted).await?;
            assert_eq!(status, "failed");
            assert!(
                error
                    .as_deref()
                    .is_some_and(|error| error.contains("may run only once")),
                "{error:?}"
            );
            let run = lane.job(interrupted).await?.run_id.expect("run");
            assert_eq!(lane.run_status(run).await?, "failed");
            let (_, metadata) = lane.failure_message(run).await?;
            assert_eq!(metadata["kind"], json!("run_once_interrupted"));
            assert_lane_failure(
                &metadata,
                "run_once_interrupted",
                Some(first_login_of(lane.space().owner)),
                "put back after a lease",
            );

            assert_eq!(lane.job(waiting).await?.status, "queued");
            lane.lease_one(lane.desktop, waiting).await?;
            Ok(())
        },
    )
    .await
}

/// A runtime stop fails the lane turn that runtime leased as
/// `claude_code_machine_stopped` (docs/Local-Engine-Turns.md 11.7): its run
/// fails and its message carries what its person's Studio words it by. A
/// waiting turn has no pin and keeps waiting, whichever computer stops, and
/// the person's other computer takes it. The stop requeues the computer's
/// other work as before, and fails a lane turn still pinned to it, which
/// version 2 never queues.
#[tokio::test]
async fn a_runtime_stop_fails_the_lane_turn_it_leased_and_leaves_waiting_ones_queued(
) -> anyhow::Result<()> {
    with_lane(
        "lane-runtime-stop",
        |_, _| {},
        |lane| async move {
            let (_, first) = lane.lane_turn().await?;
            let codex_chat = lane.chat().await?;
            let codex = lane.admitted(codex_chat, &octo_send(lane.desktop)).await?;
            let (requeued, failed) = lane.stop_runtime(lane.desktop).await?;
            assert_eq!(requeued, vec![codex]);
            assert!(failed.is_empty(), "a waiting turn: {failed:?}");
            let waiting = lane.job(first).await?;
            assert_eq!(
                (
                    waiting.status.as_str(),
                    waiting.target_runtime_id,
                    waiting.lease_attempts
                ),
                ("queued", None, 0)
            );
            lane.end_job(codex).await?;

            // Leased, it fails; the person's next turn keeps waiting.
            lane.lease_one(lane.desktop, first).await?;
            let (_, next) = lane.lane_turn().await?;
            let (requeued, failed) = lane.stop_runtime(lane.desktop).await?;
            assert!(requeued.is_empty(), "{requeued:?}");
            assert_eq!(failed, vec![(first, true)], "failed with a message");
            let (status, error, _) = lane.ended(first).await?;
            assert_eq!(status, "failed");
            assert_eq!(
                error.as_deref(),
                Some(claude_code_lane::MACHINE_STOPPED_MESSAGE)
            );
            let run = lane.job(first).await?.run_id.expect("run");
            assert_eq!(lane.run_status(run).await?, "failed");
            let (content, metadata) = lane.failure_message(run).await?;
            assert_eq!(content, claude_code_lane::MACHINE_STOPPED_MESSAGE);
            assert_eq!(metadata["kind"], json!(claude_code_lane::MACHINE_STOPPED));
            assert_lane_failure(
                &metadata,
                claude_code_lane::MACHINE_STOPPED,
                Some(first_login_of(lane.space().owner)),
                "leased",
            );
            let next_job = lane.job(next).await?;
            assert_eq!(
                (next_job.status.as_str(), next_job.target_runtime_id),
                ("queued", None)
            );
            lane.lease_one(lane.second_desktop, next).await?;

            // One still pinned to the stopped computer fails too.
            let (_, pinned) = lane.lane_turn().await?;
            lane.pin(pinned, Some(lane.desktop)).await?;
            let (_, failed) = lane.stop_runtime(lane.desktop).await?;
            assert_eq!(failed, vec![(pinned, true)]);
            assert_eq!(lane.job(next).await?.status, "leased", "another computer's");
            Ok(())
        },
    )
    .await
}

/// A runtime stop never waits on its lane turn's chat while it holds the
/// computer's row: a dispatch into that chat holds the chat's row
/// (`ensure_conversation_record`) while it waits for the computer's
/// (`ensure_runtime_target_owner`), so the two would deadlock. The stop's
/// transaction fails only the turn's job. The turn's run, Home row and
/// failure message, which all lock the chat's row (the run's end through the
/// notification trigger at its commit), are written once the stop has
/// committed, holding no runtime: the run's end before the message, so
/// everyone in the chat hears of the failure once, from the run's end.
/// Written again, they record nothing twice.
#[tokio::test]
async fn a_runtime_stop_never_waits_on_its_lane_turns_chat() -> anyhow::Result<()> {
    with_lane(
        "lane-stop-lock-order",
        |_, _| {},
        |lane| async move {
            let (chat, job) = lane.lane_turn().await?;
            lane.lease_one(lane.desktop, job).await?;
            let run = lane.job(job).await?.run_id.expect("run");
            let wait = std::time::Duration::from_secs(10);

            // A dispatch into the turn's chat holds the chat's row.
            let mut dispatch_connection = lane.pool().get().await?;
            let dispatch = dispatch_connection.transaction().await?;
            dispatch
                .query_one(
                    "select id from conversations where id = $1 for update",
                    &[&chat],
                )
                .await?;
            // The stop commits without waiting on it.
            let (requeued, turns) =
                tokio::time::timeout(wait, lane.stop_runtime_only(lane.desktop))
                    .await
                    .map_err(|_| anyhow::anyhow!("the stop waited on its turn's chat"))??;
            assert!(requeued.is_empty(), "{requeued:?}");
            assert_eq!(
                turns.iter().map(|turn| turn.job_id).collect::<Vec<_>>(),
                vec![job]
            );
            assert_eq!(lane.job(job).await?.status, "failed");
            assert_eq!(lane.run_status(run).await?, "in_progress", "not yet");
            // The turn's end waits for the chat, holding nothing the dispatch
            // needs: the dispatch takes the computer's row next, and commits.
            let recorder = {
                let state = lane.harness.state.clone();
                let turn = turns[0].clone();
                crate::tests::spawn_aborting(async move {
                    crate::runtime::record_failed_claude_code_turn(&state, &turn)
                        .await
                        .map_err(|(status, error)| {
                            anyhow::anyhow!("record: {status} {}", error.message)
                        })
                })
            };
            tokio::time::timeout(
                wait,
                dispatch.query_one(
                    "select id from runtimes where id = $1 for share",
                    &[&lane.desktop],
                ),
            )
            .await
            .map_err(|_| anyhow::anyhow!("the dispatch waited on the stopped computer"))??;
            dispatch.commit().await?;
            drop(dispatch_connection);
            let recorded = tokio::time::timeout(wait, recorder)
                .await
                .map_err(|_| anyhow::anyhow!("the turn's end never got the chat"))???;
            assert!(recorded.ended_run, "it ended the run");
            let message = recorded.message.expect("a failure message");
            assert_eq!(message.conversation_id, chat);
            assert_eq!(message.run_id, Some(run));
            assert_eq!(message.content, claude_code_lane::MACHINE_STOPPED_MESSAGE);
            assert_eq!(
                message.metadata["kind"],
                json!(claude_code_lane::MACHINE_STOPPED)
            );
            assert_lane_failure(
                &message.metadata,
                claude_code_lane::MACHINE_STOPPED,
                Some(first_login_of(lane.space().owner)),
                "the turn's end",
            );
            assert_eq!(lane.run_status(run).await?, "failed");
            assert_eq!(lane.stopped_turn_rows(run).await?, (1, 1));
            // The run's end notifies everyone in the chat once, and its
            // failure message no one again.
            lane.assert_failure_notified_once(chat, run, "the turn's end")
                .await?;

            // Written again, it records nothing twice.
            let again = lane.record_stopped_turn(&turns[0]).await?;
            assert!(again.message.is_none() && !again.ended_run, "{again:?}");
            assert_eq!(lane.stopped_turn_rows(run).await?, (1, 1));
            lane.assert_failure_notified_once(chat, run, "written again")
                .await?;
            Ok(())
        },
    )
    .await
}

/// Two writers of one stopped lane turn's end at once, the stop's own and the
/// idle sweep's repair (on this controller or another), write it once: the
/// second waits for the turn's chat until the first has committed, then finds
/// its failure message there and writes nothing.
#[tokio::test]
async fn two_writers_of_a_stopped_lane_turns_end_write_it_once() -> anyhow::Result<()> {
    with_lane(
        "lane-stop-two-writers",
        |_, _| {},
        |lane| async move {
            let (chat, job) = lane.lane_turn().await?;
            lane.lease_one(lane.desktop, job).await?;
            let run = lane.job(job).await?.run_id.expect("run");
            let (_, turns) = lane.stop_runtime_only(lane.desktop).await?;
            let wait = std::time::Duration::from_secs(10);

            // Both start while another transaction holds the chat, so each is
            // under way before either commits.
            let mut holder_connection = lane.pool().get().await?;
            let holder = holder_connection.transaction().await?;
            holder
                .query_one(
                    "select id from conversations where id = $1 for update",
                    &[&chat],
                )
                .await?;
            let writers = [&turns[0], &turns[0]].map(|turn| {
                let state = lane.harness.state.clone();
                let turn = turn.clone();
                crate::tests::spawn_aborting(async move {
                    crate::runtime::record_failed_claude_code_turn(&state, &turn)
                        .await
                        .map_err(|(status, error)| {
                            anyhow::anyhow!("record: {status} {}", error.message)
                        })
                })
            });
            eventually("both writers to wait", || async {
                let waiting: i64 = sql_one(
                    lane.pool(),
                    "select count(*) from pg_stat_activity
                      where datname = current_database() and wait_event_type = 'Lock'",
                    &[],
                )
                .await?;
                Ok((waiting >= 2).then_some(()))
            })
            .await?;
            holder.commit().await?;
            drop(holder_connection);
            let mut wrote = Vec::new();
            for writer in writers {
                let recorded = tokio::time::timeout(wait, writer)
                    .await
                    .map_err(|_| anyhow::anyhow!("a writer never finished"))???;
                wrote.push((recorded.message.is_some(), recorded.ended_run));
            }
            wrote.sort_unstable();
            assert_eq!(wrote, vec![(false, false), (true, true)], "one wrote it");
            assert_eq!(lane.run_status(run).await?, "failed");
            assert_eq!(lane.stopped_turn_rows(run).await?, (1, 1));
            lane.assert_failure_notified_once(chat, run, "two writers")
                .await?;
            Ok(())
        },
    )
    .await
}

/// What a runtime stop publishes for a lane turn it failed: when the
/// computer's Instafy stops on its way out (`POST /runtime/stop`), the turn's
/// chat gets its failure message and its run's end, as
/// `claude_code_machine_stopped`, each once the stop has committed and the
/// turn's end is written (docs/Local-Engine-Turns.md 2.9, 5.5), and everyone
/// in the chat is notified of the failure once.
#[tokio::test]
async fn a_runtime_stop_publishes_its_lane_turns_failure() -> anyhow::Result<()> {
    with_lane(
        "lane-stop-publish",
        |_, _| {},
        |lane| async move {
            let (chat, job) = lane.lane_turn().await?;
            lane.lease_one(lane.desktop, job).await?;
            let run = lane.job(job).await?.run_id.expect("run");
            let mut events = lane.harness.state.events.subscribe();
            let (status, body) = lane
                .agent_call(
                    lane.desktop,
                    "/runtime/stop",
                    json!({ "runtime_id": lane.desktop, "reason": "agent_shutdown" }),
                )
                .await?;
            assert_eq!(status, StatusCode::OK, "{body}");

            let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
            let (mut message, mut ended) = (None, None);
            while message.is_none() || ended.is_none() {
                let event = tokio::time::timeout_at(deadline, events.recv())
                    .await
                    .map_err(|_| {
                        anyhow::anyhow!("timed out: message {message:?}, run's end {ended:?}")
                    })??;
                match event.kind.as_str() {
                    "conversation.message_created"
                        if event.conversation_id == Some(chat)
                            && event.data["metadata"]["kind"]
                                == json!(claude_code_lane::MACHINE_STOPPED) =>
                    {
                        // The stop committed, and the turn's end is written.
                        assert_eq!(lane.job(job).await?.status, "failed");
                        assert_eq!(lane.run_status(run).await?, "failed");
                        message = Some(event.data);
                    }
                    "run.completed" if event.run_id == Some(run) => {
                        assert_eq!(lane.job(job).await?.status, "failed");
                        assert_eq!(lane.run_status(run).await?, "failed");
                        ended = Some(event.data);
                    }
                    _ => {}
                }
            }
            let (message, ended) = (message.expect("message"), ended.expect("run's end"));
            assert_eq!(
                message["content"],
                json!(claude_code_lane::MACHINE_STOPPED_MESSAGE)
            );
            assert_eq!(message["runId"], json!(run));
            assert_lane_failure(
                &message["metadata"],
                claude_code_lane::MACHINE_STOPPED,
                Some(first_login_of(lane.space().owner)),
                "the message event",
            );
            assert_eq!(ended["finalStatus"], json!("failed"));
            assert_eq!(
                ended["failureCode"],
                json!(claude_code_lane::MACHINE_STOPPED)
            );
            assert_eq!(
                ended["errorMessage"],
                json!(claude_code_lane::MACHINE_STOPPED_MESSAGE)
            );
            lane.assert_failure_notified_once(chat, run, "a stop of the computer")
                .await?;
            Ok(())
        },
    )
    .await
}

/// A runtime stop's own write of its lane turn's end may never commit: the
/// controller exits first, or the database refuses every try. Its last try
/// then publishes nothing, so no Studio shows an end that a reload would not,
/// and the turn stays as the stop left it. Once that write's grace has
/// passed, the idle sweep writes the end and publishes it: the run fails,
/// with one Home row and one `run.failed` notification, and its failure
/// message notifies no one again. Inside the grace the sweep leaves the turn
/// to its stop's write, and a second sweep writes nothing twice.
#[tokio::test]
async fn the_idle_sweep_writes_a_stopped_lane_turns_end_its_stop_never_wrote() -> anyhow::Result<()>
{
    with_lane(
        "lane-stop-repair",
        |_, _| {},
        |lane| async move {
            let (chat, job) = lane.lane_turn().await?;
            lane.lease_one(lane.desktop, job).await?;
            let run = lane.job(job).await?.run_id.expect("run");
            let (_, turns) = lane.stop_runtime_only(lane.desktop).await?;
            assert_eq!(
                turns.iter().map(|turn| turn.job_id).collect::<Vec<_>>(),
                vec![job]
            );
            let mut events = lane.harness.state.events.subscribe();

            // Every try of the stop's own write fails (here its prompt is not
            // there): nothing is written, and nothing published.
            let refused = crate::runtime::FailedClaudeCodeTurn {
                prompt_id: Some(Uuid::new_v4()),
                ..turns[0].clone()
            };
            crate::runtime::finish_failed_claude_code_turn(&lane.harness.state, &refused).await;
            assert_eq!(lane.run_status(run).await?, "in_progress");
            assert_eq!(lane.stopped_turn_rows(run).await?, (0, 0));
            let published = stopped_turn_events(&mut events, chat, run);
            assert!(published.is_empty(), "{published:?}");

            // Inside the grace, the sweep leaves it to the stop's write.
            lane.sweep_while_active().await?;
            assert_eq!(
                lane.run_status(run).await?,
                "in_progress",
                "inside the grace"
            );

            // Past it, the sweep writes the turn's end, then publishes it.
            lane.stopped_ago(job, 61).await?;
            lane.sweep_while_active().await?;
            assert_eq!(lane.run_status(run).await?, "failed");
            assert_eq!(lane.stopped_turn_rows(run).await?, (1, 1));
            let (content, metadata) = lane.failure_message(run).await?;
            assert_eq!(content, claude_code_lane::MACHINE_STOPPED_MESSAGE);
            assert_eq!(metadata["jobId"], json!(job));
            assert_lane_failure(
                &metadata,
                claude_code_lane::MACHINE_STOPPED,
                Some(first_login_of(lane.space().owner)),
                "the sweep's write",
            );
            lane.assert_failure_notified_once(chat, run, "the sweep's write")
                .await?;
            let published = stopped_turn_events(&mut events, chat, run);
            assert_eq!(
                published
                    .iter()
                    .map(|(kind, _)| kind.as_str())
                    .collect::<Vec<_>>(),
                vec!["conversation.message_created", "run.completed"],
                "{published:?}"
            );
            assert_lane_failure(
                &published[0].1["metadata"],
                claude_code_lane::MACHINE_STOPPED,
                Some(first_login_of(lane.space().owner)),
                "the published message",
            );
            assert_eq!(published[1].1["finalStatus"], json!("failed"));
            assert_eq!(
                published[1].1["failureCode"],
                json!(claude_code_lane::MACHINE_STOPPED)
            );

            // A second sweep writes and publishes nothing more.
            lane.sweep_while_active().await?;
            assert_eq!(lane.stopped_turn_rows(run).await?, (1, 1));
            lane.assert_failure_notified_once(chat, run, "a second sweep")
                .await?;
            let published = stopped_turn_events(&mut events, chat, run);
            assert!(published.is_empty(), "{published:?}");
            Ok(())
        },
    )
    .await
}

/// The idle sweep writes the end of a stopped lane turn only while
/// local-engine turns are on for someone, and only for a turn stopped within
/// the last day: past either bound the turn keeps its unfinished run.
#[tokio::test]
async fn the_idle_sweep_leaves_a_stopped_lane_turn_with_the_lane_off_or_too_old(
) -> anyhow::Result<()> {
    with_lane(
        "lane-stop-repair-bounds",
        |_, _| {},
        |lane| async move {
            let (_, job) = lane.lane_turn().await?;
            lane.lease_one(lane.desktop, job).await?;
            let run = lane.job(job).await?.run_id.expect("run");
            lane.stop_runtime_only(lane.desktop).await?;
            lane.stopped_ago(job, 61).await?;

            // A controller whose switch names nobody leaves it.
            let mut off = lane.harness.state.clone();
            off.config.claude_code_lane = ClaudeCodeLaneUsers(DeviceGrantUsers::Nobody);
            off.runtime_activity
                .mark_active(lane.space().project_id, Some(600), Some(Utc::now()))
                .await;
            crate::runtime::sweep_idle_activity(&off).await?;
            assert_eq!(lane.run_status(run).await?, "in_progress", "lane off");

            // So does one whose switch names someone, for a turn stopped more
            // than a day ago.
            lane.stopped_ago(job, 24 * 60 * 60 + 60).await?;
            lane.sweep_while_active().await?;
            assert_eq!(lane.run_status(run).await?, "in_progress", "too old");

            // Within the day, it writes the turn's end.
            lane.stopped_ago(job, 61).await?;
            lane.sweep_while_active().await?;
            assert_eq!(lane.run_status(run).await?, "failed");
            assert_eq!(lane.stopped_turn_rows(run).await?, (1, 1));
            Ok(())
        },
    )
    .await
}

/// Anyone who can write a chat can record an assistant message in it, and
/// every step of a lane turn shows them its `jobId`. A message recorded as the
/// end of a lane turn a runtime stop failed never stands in for the stop's own
/// ([`Lane::record_claims_of_a_stopped_turns_end`]): when the computer's
/// Instafy stops on its way out, the stop still fails the turn's run, writes
/// its stamped failure message once and publishes it and the run's end, and
/// everyone in the chat hears of the failure once (docs/Local-Engine-Turns.md
/// 2.9).
#[tokio::test]
async fn a_recorded_claim_of_a_stopped_lane_turns_end_never_stands_in_for_it() -> anyhow::Result<()>
{
    with_lane(
        "lane-stop-claimed-end",
        |_, _| {},
        |lane| async move {
            let (chat, job) = lane.lane_turn().await?;
            lane.lease_one(lane.desktop, job).await?;
            let run = lane.job(job).await?.run_id.expect("run");
            lane.record_claims_of_a_stopped_turns_end(chat, job).await?;
            let mut events = lane.harness.state.events.subscribe();
            let (status, body) = lane
                .agent_call(
                    lane.desktop,
                    "/runtime/stop",
                    json!({ "runtime_id": lane.desktop, "reason": "agent_shutdown" }),
                )
                .await?;
            assert_eq!(status, StatusCode::OK, "{body}");

            let mut published = Vec::new();
            eventually("the stopped turn's end to be published", || {
                published.extend(stopped_turn_events(&mut events, chat, run));
                let both = published.len() >= 2;
                async move { Ok(both.then_some(())) }
            })
            .await?;
            assert_eq!(
                published
                    .iter()
                    .map(|(kind, _)| kind.as_str())
                    .collect::<Vec<_>>(),
                vec!["conversation.message_created", "run.completed"],
                "{published:?}"
            );
            assert_eq!(published[0].1["createdBy"], JsonValue::Null);
            assert_eq!(published[0].1["runId"], json!(run));
            assert_lane_failure(
                &published[0].1["metadata"],
                claude_code_lane::MACHINE_STOPPED,
                Some(first_login_of(lane.space().owner)),
                "the published message",
            );
            assert_eq!(published[1].1["finalStatus"], json!("failed"));
            assert_eq!(
                published[1].1["failureCode"],
                json!(claude_code_lane::MACHINE_STOPPED)
            );
            assert_eq!(lane.job(job).await?.status, "failed");
            assert_eq!(lane.run_status(run).await?, "failed");
            assert_eq!(lane.stopped_turn_rows(run).await?, (1, 1));
            let (content, metadata) = lane.failure_message(run).await?;
            assert_eq!(content, claude_code_lane::MACHINE_STOPPED_MESSAGE);
            assert_eq!(metadata["jobId"], json!(job));
            assert_lane_failure(
                &metadata,
                claude_code_lane::MACHINE_STOPPED,
                Some(first_login_of(lane.space().owner)),
                "the stop's",
            );
            lane.assert_failure_notified_once(chat, run, "a stop after a claim")
                .await?;
            Ok(())
        },
    )
    .await
}

/// The same for the idle sweep: a lane turn whose stop never wrote its end
/// gets it from the sweep, whatever message was recorded as that end first.
#[tokio::test]
async fn a_recorded_claim_of_a_stopped_lane_turns_end_never_stops_the_sweep_writing_it(
) -> anyhow::Result<()> {
    with_lane(
        "lane-stop-repair-claimed-end",
        |_, _| {},
        |lane| async move {
            let (chat, job) = lane.lane_turn().await?;
            lane.lease_one(lane.desktop, job).await?;
            let run = lane.job(job).await?.run_id.expect("run");
            lane.record_claims_of_a_stopped_turns_end(chat, job).await?;
            // The stop commits, and its own write never runs.
            let (_, turns) = lane.stop_runtime_only(lane.desktop).await?;
            assert_eq!(
                turns.iter().map(|turn| turn.job_id).collect::<Vec<_>>(),
                vec![job]
            );
            let mut events = lane.harness.state.events.subscribe();

            lane.stopped_ago(job, 61).await?;
            lane.sweep_while_active().await?;
            assert_eq!(lane.run_status(run).await?, "failed");
            assert_eq!(lane.stopped_turn_rows(run).await?, (1, 1));
            let (content, metadata) = lane.failure_message(run).await?;
            assert_eq!(content, claude_code_lane::MACHINE_STOPPED_MESSAGE);
            assert_eq!(metadata["jobId"], json!(job));
            assert_lane_failure(
                &metadata,
                claude_code_lane::MACHINE_STOPPED,
                Some(first_login_of(lane.space().owner)),
                "the sweep's write",
            );
            let published = stopped_turn_events(&mut events, chat, run);
            assert_eq!(
                published
                    .iter()
                    .map(|(kind, _)| kind.as_str())
                    .collect::<Vec<_>>(),
                vec!["conversation.message_created", "run.completed"],
                "{published:?}"
            );
            assert_eq!(published[0].1["createdBy"], JsonValue::Null);
            assert_eq!(published[1].1["finalStatus"], json!("failed"));
            assert_eq!(
                published[1].1["failureCode"],
                json!(claude_code_lane::MACHINE_STOPPED)
            );
            lane.assert_failure_notified_once(chat, run, "the sweep after a claim")
                .await?;
            Ok(())
        },
    )
    .await
}

/// What says a stopped lane turn's end is already written is the controller's
/// own failure message alone: one nobody wrote, of the turn's run, with the
/// controller's lane stamp. A message with the turn's `jobId` and the stop's
/// kind that lacks any one of the three is not it, wherever it came from, and
/// the write still ends the run and records the message. Written again, it
/// records nothing twice.
#[tokio::test]
async fn only_the_controllers_own_message_is_a_stopped_lane_turns_end() -> anyhow::Result<()> {
    with_lane(
        "lane-stop-receipt",
        |_, _| {},
        |lane| async move {
            let (chat, job) = lane.lane_turn().await?;
            lane.lease_one(lane.desktop, job).await?;
            let run = lane.job(job).await?.run_id.expect("run");
            let (_, turns) = lane.stop_runtime_only(lane.desktop).await?;
            let mut stamped = json!({
                "source": "controller",
                "kind": claude_code_lane::MACHINE_STOPPED,
                "outcome": "failed",
                "messageType": "error",
                "jobId": job,
                "runId": run,
            });
            claude_code_lane::stamp_failure(
                stamped.as_object_mut().expect("metadata"),
                claude_code_lane::MACHINE_STOPPED,
                Some(first_login_of(lane.space().owner)),
            );
            let unstamped = without(stamped.clone(), &["claudeCode"]);
            for (author, of_run, metadata) in [
                (Some(lane.space().member), Some(run), &stamped),
                (None, Some(run), &unstamped),
                (None, None, &stamped),
            ] {
                sql(
                    lane.pool(),
                    "insert into conversation_messages (
                         id, conversation_id, project_id, run_id, role, content, metadata,
                         created_by
                     ) values ($1, $2, $3, $4, 'assistant', $5, $6, $7)",
                    &[
                        &Uuid::new_v4(),
                        &chat,
                        &lane.space().project_id,
                        &of_run,
                        &claude_code_lane::MACHINE_STOPPED_MESSAGE,
                        &PgJson(metadata),
                        &author,
                    ],
                )
                .await?;
            }

            let recorded = lane.record_stopped_turn(&turns[0]).await?;
            assert!(recorded.ended_run, "it ended the run: {recorded:?}");
            let message = recorded.message.expect("a failure message");
            assert_eq!(message.created_by, None);
            assert_eq!(message.run_id, Some(run));
            assert_lane_failure(
                &message.metadata,
                claude_code_lane::MACHINE_STOPPED,
                Some(first_login_of(lane.space().owner)),
                "the turn's end",
            );
            assert_eq!(lane.run_status(run).await?, "failed");

            // Written again, it records nothing twice.
            let again = lane.record_stopped_turn(&turns[0]).await?;
            assert!(again.message.is_none() && !again.ended_run, "{again:?}");
            let own: i64 = sql_one(
                lane.pool(),
                "select count(*) from conversation_messages
                  where conversation_id = $1 and created_by is null and run_id = $2
                    and metadata ->> 'jobId' = $3 and metadata ? 'claudeCode'",
                &[&chat, &run, &job.to_string()],
            )
            .await?;
            assert_eq!(own, 1, "the controller's own failure messages");
            Ok(())
        },
    )
    .await
}

/// The paths that take a job with no credential for Instafy AI, or run a
/// failed turn again, ignore a lane turn: a short rate limit fails it rather
/// than put it back in the queue, and its end teaches the upstream pacing
/// nothing. (No sweep takes a waiting one for a stranded platform job either:
/// `a_lane_turn_waits_for_its_persons_computer_however_long`.)
#[tokio::test]
async fn platform_sweeps_retries_and_pacing_ignore_a_lane_turn() -> anyhow::Result<()> {
    with_lane(
        "lane-platform-paths",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let (_, job) = lane.lane_turn().await?;
            // A short rate limit that puts a person's ordinary turn back in
            // the queue, and paces the platform's upstream, fails it.
            const RATE_LIMITED: &str = "rate limit exceeded: The upstream provider rate limit \
                 was reached (upstream_rate_limit, 429). Please try again in 7s.";
            assert!(crate::multi_agent_plan::short_rate_limit_wait(Some(RATE_LIMITED)).is_some());
            assert!(crate::upstream_pacing::rate_limit_cooldown(RATE_LIMITED).is_some());
            lane.lease_one(lane.desktop, job).await?;
            lane.harness
                .complete(
                    lane.desktop,
                    job,
                    json!({ "outcome": "failed", "error_message": RATE_LIMITED }),
                )
                .await?;
            let ended = lane.job(job).await?;
            assert_eq!(ended.status, "failed");
            assert!(
                ended
                    .payload
                    .get(crate::turn_rate_limit_retry::PAYLOAD_KEY)
                    .is_none(),
                "{}",
                ended.payload
            );
            let paced: i64 = sql_one(
                lane.pool(),
                "select count(*) from upstream_pacing where upstream_key = $1",
                &[&crate::upstream_pacing::platform_project_key(
                    &space.project_id,
                )],
            )
            .await?;
            assert_eq!(paced, 0, "its end teaches the pacing nothing");
            Ok(())
        },
    )
    .await
}

/// A running lane turn takes no steer, its author's included, and gets no
/// secrets, proxy grant or job token. It starts no plan, question or browser
/// turn, while its own steps still post. Any member can still stop it.
#[tokio::test]
async fn a_lane_turn_takes_no_input_secrets_proxy_token_or_plan() -> anyhow::Result<()> {
    with_lane(
        "lane-refusals",
        |config, _| {
            config.credential_keys = Some(
                crate::config::CredentialEncryptionKey::for_test("lane-refusals-test-key").into(),
            );
        },
        |lane| async move {
            let space = lane.space();
            let (chat, job) = lane.lane_turn().await?;
            let leased = lane.lease_one(lane.desktop, job).await?;
            let run = lane.job(job).await?.run_id.expect("run");

            for user in [space.owner, space.member] {
                let (status, body) = lane
                    .harness
                    .call(
                        "POST",
                        format!("/conversations/{chat}/send-intents"),
                        Some(&lane.token(user)),
                        Some(json!({
                            "clientSendId": Uuid::new_v4().to_string(),
                            "mode": "steer",
                            "request": {
                                "promptText": "Also update the README.",
                                "intent": "feature",
                                "metadata": { "input": { "kind": "person" } },
                            },
                            "expectedActiveJobId": job,
                        })),
                    )
                    .await?;
                assert_eq!(
                    (status, body["code"].as_str()),
                    (
                        StatusCode::CONFLICT,
                        Some(claude_code_lane::TURN_TAKES_NO_INPUT)
                    ),
                    "{user}: {body}"
                );
            }

            let (status, body) = lane
                .agent_call(lane.desktop, "/agent/secrets", json!({ "job_id": job }))
                .await?;
            assert_eq!(
                (status, body["code"].as_str()),
                (
                    StatusCode::FORBIDDEN,
                    Some(claude_code_lane::TURN_TAKES_NO_SECRETS)
                ),
                "{body}"
            );
            let (status, body) = lane
                .agent_call(
                    lane.desktop,
                    format!("/agent/jobs/{job}/proxy-token"),
                    json!({ "lease_attempt": 1 }),
                )
                .await?;
            assert_eq!(
                (status, body["code"].as_str()),
                (
                    StatusCode::FORBIDDEN,
                    Some(claude_code_lane::TURN_HAS_NO_PROXY)
                ),
                "{body}"
            );
            // A job token for it, as the lease mints one for any other job.
            let token = crate::tokens::mint_scoped_token_with_runtime_generation(
                &lane.harness.state.config,
                crate::tokens::ScopedTokenRequest {
                    audience: lane.desktop.to_string(),
                    subject: space.owner.to_string(),
                    project_id: space.project_id.to_string(),
                    origin_id: None,
                    runtime_id: Some(lane.desktop.to_string()),
                    protocol: None,
                    scopes: vec![
                        crate::active_job_auth::ACTIVE_JOB_CONTROLLER_SCOPE.to_string(),
                        "fs.write".to_string(),
                    ],
                    lease_id: None,
                    run_id: Some(run.to_string()),
                    prefer_runtime: None,
                    ttl_seconds: None,
                },
                None,
            )
            .map_err(|(status, error)| anyhow::anyhow!("token: {status} {}", error.message))?
            .token;
            let (status, body) = lane
                .send(
                    &token,
                    chat,
                    &json!({
                        "promptText": "Start another turn.",
                        "intent": "feature",
                        "metadata": { "input": { "kind": "person" } },
                    }),
                )
                .await?;
            assert_eq!(
                (status, body["code"].as_str()),
                (
                    StatusCode::FORBIDDEN,
                    Some(claude_code_lane::TURN_HAS_NO_JOB_TOKEN)
                ),
                "{body}"
            );

            // Its messages that would start a turn are refused and recorded
            // nowhere; its own steps are not.
            let before = lane.messages_of_run(run).await?;
            for (message_type, metadata, reason) in [
                (
                    "multi_agent_plan",
                    json!({ "agents": [{ "handle": "helper", "prompt": "Review it." }] }),
                    "plan",
                ),
                (
                    "status",
                    json!({ "userInputRequestId": Uuid::new_v4().to_string() }),
                    "user_input_request",
                ),
                (
                    "status",
                    json!({ "browserBuildRequest": true }),
                    "hand_back",
                ),
                (
                    "action_request",
                    json!({ "browserRequest": { "task": "Open the docs." } }),
                    "action_request",
                ),
            ] {
                let (status, body) = lane
                    .agent_call(
                        lane.desktop,
                        "/agent/message",
                        json!({
                            "job_id": job,
                            "content": "Next.",
                            "message_type": message_type,
                            "metadata": metadata,
                        }),
                    )
                    .await?;
                assert_eq!(
                    (
                        status,
                        body["code"].as_str(),
                        body["details"]["reason"].as_str()
                    ),
                    (
                        StatusCode::FORBIDDEN,
                        Some(claude_code_lane::TURN_STARTS_NO_TURNS),
                        Some(reason)
                    ),
                    "{message_type}: {body}"
                );
            }
            assert_eq!(lane.messages_of_run(run).await?, before, "nothing recorded");
            let (status, body) = lane
                .agent_call(
                    lane.desktop,
                    "/agent/message",
                    json!({
                        "job_id": job,
                        "content": "Ran the tests.",
                        "message_type": "command_execution",
                        "metadata": { "event": { "type": "item.completed", "item": {
                            "type": "command_execution",
                            "command": "npm test",
                            "aggregated_output": "ok",
                            "exit_code": null,
                            "status": "completed",
                        } } },
                    }),
                )
                .await?;
            assert_eq!(status, StatusCode::OK, "{body}");
            assert_eq!(lane.messages_of_run(run).await?, before + 1);
            // A plan its message carried is refused by its job's column.
            let (status, Json(error)) =
                crate::multi_agent_plan::maybe_execute_multi_agent_plan_message(
                    &lane.harness.state,
                    &leased["payload"],
                    job,
                    Some(run),
                    &json!({ "messageType": "multi_agent_plan", "details": { "agents": [] } }),
                    "Plan.",
                    None,
                    None,
                )
                .await
                .expect_err("a lane parent plans nothing");
            assert_eq!(
                (status, error.code.as_deref()),
                (
                    StatusCode::FORBIDDEN,
                    Some(claude_code_lane::TURN_STARTS_NO_TURNS)
                )
            );

            // Any member can still stop it.
            let (status, body) = lane
                .harness
                .call(
                    "POST",
                    format!("/jobs/{job}/cancel"),
                    Some(&lane.token(space.member)),
                    Some(json!({})),
                )
                .await?;
            assert_eq!(status, StatusCode::OK, "{body}");
            assert_eq!(lane.job(job).await?.status, "canceled");
            Ok(())
        },
    )
    .await
}

/// Only the computer that leased a lane turn ends it or posts to it
/// (docs/Local-Engine-Turns.md 2.4, 2.6), as for every job. Neither a token
/// with no runtime, which any member with write access can mint for the agent
/// routes, nor another runtime's of the space, a teammate's computer or the
/// person's own other one, completes, fails or posts to the turn, waiting or
/// leased: the token with no runtime is refused outright, another runtime is
/// answered as for a job it cannot find, and none writes a reply, usage row,
/// failure, conversation state or run change. The turn's own computer still
/// posts its steps and ends it.
#[tokio::test]
async fn only_the_computer_that_leased_a_lane_turn_ends_it_or_posts_to_it() -> anyhow::Result<()> {
    with_lane(
        "lane-foreign-completion",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let (status, minted) = lane
                .harness
                .call(
                    "POST",
                    format!("/projects/{}/runtime/token", space.project_id),
                    Some(&lane.token(space.member)),
                    Some(json!({ "scopes": ["agent.complete", "agent.message"] })),
                )
                .await?;
            assert_eq!(status, StatusCode::OK, "{minted}");
            assert!(
                minted.get("runtime_id").is_none() && minted.get("runtimeId").is_none(),
                "a token with no runtime: {minted}"
            );
            let no_runtime = minted["token"].as_str().expect("a token").to_string();
            let teammates_computer = lane.harness.agent_token(lane.member_desktop).await?;
            let own_other_computer = lane.harness.agent_token(lane.second_desktop).await?;

            let (_, job) = lane.lane_turn().await?;
            let run = lane.job(job).await?.run_id.expect("run");
            let step = json!({
                "job_id": job,
                "content": "Ran the tests.",
                "message_type": "status",
                "metadata": { "text": "Ran the tests." },
            });
            let forged = [
                (
                    "/agent/complete",
                    json!({
                        "job_id": job,
                        "outcome": "succeeded",
                        "summary": "Someone else's words.",
                        "proxy_metadata": {
                            "provider": "claude-code",
                            "conversation": lane_session(lane.desktop, Uuid::new_v4()),
                        },
                        "artifacts": [{
                            "kind": "claude-code/usage",
                            "model": "claude-test-model",
                            "usage": { "input_tokens": 1, "output_tokens": 1 },
                        }],
                    }),
                ),
                (
                    "/agent/complete",
                    json!({
                        "job_id": job,
                        "outcome": "failed",
                        "error_message": "Claude Code isn't signed in.",
                        "proxy_metadata": { "conversation": {
                            "provider": "claude-code", "version": 1, "reset": true,
                        } },
                        "artifacts": [{ "kind": "claude-code/failure", "code": "not_signed_in" }],
                    }),
                ),
                ("/agent/message", step.clone()),
            ];
            let snapshot = || {
                let lane = &lane;
                async move {
                    anyhow::Ok((
                        lane.written().await?,
                        lane.ended(job).await?,
                        lane.run_status(run).await?,
                        lane.metadata_of("select metadata from runs where id = $1", run)
                            .await?,
                    ))
                }
            };
            for leased in [false, true] {
                if leased {
                    lane.lease_one(lane.desktop, job).await?;
                }
                let before = snapshot().await?;
                for (who, token, refusal) in [
                    ("no runtime", &no_runtime, StatusCode::UNAUTHORIZED),
                    (
                        "a teammate's computer",
                        &teammates_computer,
                        StatusCode::NOT_FOUND,
                    ),
                    (
                        "the person's other computer",
                        &own_other_computer,
                        StatusCode::NOT_FOUND,
                    ),
                ] {
                    for (path, body) in &forged {
                        let (status, response) = lane
                            .harness
                            .call("POST", *path, Some(token.as_str()), Some(body.clone()))
                            .await?;
                        assert_eq!(
                            status, refusal,
                            "{who}, {path}, leased {leased}: {response}"
                        );
                    }
                }
                assert_eq!(snapshot().await?, before, "leased {leased}");
                assert_eq!(
                    lane.job(job).await?.status,
                    if leased { "leased" } else { "queued" }
                );
            }

            // Its own computer posts its steps and ends it.
            let (status, body) = lane
                .agent_call(lane.desktop, "/agent/message", step)
                .await?;
            assert_eq!(status, StatusCode::OK, "{body}");
            lane.harness
                .complete(
                    lane.desktop,
                    job,
                    json!({ "outcome": "succeeded", "summary": "Fixed the build." }),
                )
                .await?;
            assert_eq!(lane.job(job).await?.status, "completed");
            Ok(())
        },
    )
    .await
}

/// The notes a lane turn's runtime posts under its reply (a save that kept
/// its changes on the computer, steps skipped for want of an OK) carry a
/// generic placement hint, `presentation: {"placement": "reply_note"}`, which
/// Studio places them by. The controller keeps the runtime's metadata under
/// `details` and keeps the hint there as the runtime sent it, for the turn's
/// author and a teammate alike.
#[tokio::test]
async fn a_lane_turns_notes_keep_their_placement_hint() -> anyhow::Result<()> {
    with_lane(
        "lane-reply-notes",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let (chat, job) = lane.lane_turn().await?;
            lane.lease_one(lane.desktop, job).await?;
            let hint = json!({ "placement": "reply_note" });
            let notes = [
                (
                    "Claude Code's changes stayed on this computer and weren't saved to the space.",
                    json!({
                        "kind": "claude_code_changes_not_saved",
                        "reason": "status_unreadable",
                        "presentation": hint,
                    }),
                ),
                (
                    "Claude Code skipped 2 steps that need your OK, since nobody can give it \
                     here. You can allow them in your own Claude Code settings.",
                    json!({
                        "kind": "claude_code_permission_denials",
                        "count": 2,
                        "presentation": hint,
                    }),
                ),
            ];
            for (content, details) in &notes {
                let (status, body) = lane
                    .agent_call(
                        lane.desktop,
                        "/agent/message",
                        json!({
                            "job_id": job,
                            "content": content,
                            "message_type": "status",
                            "metadata": details,
                        }),
                    )
                    .await?;
                assert_eq!(status, StatusCode::OK, "{body}");
            }
            let stored = lane
                .pool()
                .get()
                .await?
                .query(
                    "select content, metadata from conversation_messages
                      where conversation_id = $1 and metadata ->> 'messageType' = 'status'
                      order by created_at, id",
                    &[&chat],
                )
                .await?;
            assert_eq!(stored.len(), notes.len());
            // Every key the runtime sent is kept under `details` as it sent it,
            // beside the ones the controller adds there.
            for (row, (content, details)) in stored.iter().zip(&notes) {
                let metadata: JsonValue = row.get("metadata");
                assert_eq!(row.get::<_, String>("content"), *content);
                assert_eq!(metadata["source"], json!("agent"), "{metadata}");
                assert_eq!(metadata["messageType"], json!("status"), "{metadata}");
                for (key, value) in details.as_object().expect("details") {
                    assert_eq!(&metadata["details"][key], value, "{key}: {metadata}");
                }
            }
            for viewer in [space.owner, space.member] {
                let (status, page) = lane
                    .harness
                    .call(
                        "GET",
                        format!("/conversations/{chat}/messages"),
                        Some(&lane.token(viewer)),
                        None,
                    )
                    .await?;
                assert_eq!(status, StatusCode::OK, "{page}");
                let listed = page["messages"]
                    .as_array()
                    .expect("messages")
                    .iter()
                    .filter(|message| message["metadata"]["messageType"] == json!("status"))
                    .map(|message| message["metadata"]["details"]["presentation"].clone())
                    .collect::<Vec<_>>();
                assert_eq!(listed, vec![hint.clone(); notes.len()], "{viewer}: {page}");
            }
            Ok(())
        },
    )
    .await
}

/// A lane turn's completion keeps only what the lane writes: its provider is
/// `claude-code` whatever the runtime reports, a forged Codex run log is
/// dropped and bills nothing, what Claude Code reported it used is a
/// Details-only row with `billed: false`, a well-formed session is kept and a
/// malformed one dropped, and a failure's code is copied when Studio words
/// it. A Codex job that reports Claude Code's provider or state keeps
/// neither.
#[tokio::test]
async fn a_lane_turns_completion_keeps_only_what_the_lane_writes() -> anyhow::Result<()> {
    with_lane(
        "lane-completion",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let before = lane.written().await?;
            let session = Uuid::new_v4();
            let (_, job) = lane.lane_turn().await?;
            lane.lease_one(lane.desktop, job).await?;
            lane.harness
                .complete(
                    lane.desktop,
                    job,
                    json!({
                        "outcome": "succeeded",
                        "summary": "Fixed the build; the tests pass.",
                        "proxy_metadata": {
                            "provider": "codex",
                            "conversation": lane_session(lane.desktop, session),
                        },
                        "artifacts": [
                            { "kind": "apply/files", "files": [] },
                            { "kind": "codex/run-log", "events": [{ "type": "turn.completed",
                                "usage": { "input_tokens": 9_000_000, "cached_input_tokens": 0,
                                           "output_tokens": 9_000_000 } }] },
                            { "kind": "claude-code/usage", "model": "claude-test-model",
                              "usage": { "input_tokens": 120, "cache_creation_input_tokens": 30,
                                         "cache_read_input_tokens": 850, "output_tokens": 40 } },
                        ],
                    }),
                )
                .await?;
            let (status, _, proxy_metadata) = lane.ended(job).await?;
            assert_eq!(status, "completed");
            assert_eq!(proxy_metadata["provider"], json!("claude-code"));
            // Kept with the login the lease took, which the runtime never
            // names.
            assert_eq!(
                proxy_metadata["conversation"],
                kept_session(lane.desktop, session, first_login_of(space.owner))
            );
            let run = lane.job(job).await?.run_id.expect("run");
            let run_metadata = lane
                .metadata_of("select metadata from runs where id = $1", run)
                .await?;
            assert_eq!(
                run_metadata["provider"]["id"],
                json!("claude-code"),
                "{run_metadata}"
            );
            let artifacts: JsonValue = sql_one(
                lane.pool(),
                "select artifacts from agent_jobs where id = $1",
                &[&job],
            )
            .await?;
            assert!(
                !artifacts.to_string().contains("codex/run-log"),
                "{artifacts}"
            );
            let after = lane.written().await?;
            assert_eq!(after.ledger, before.ledger, "no credit burned");
            assert_eq!(after.platform_jobs, before.platform_jobs);
            let usage_rows = lane
                .pool()
                .get()
                .await?
                .query(
                    "select content, metadata from conversation_messages
                      where run_id = $1 and metadata ->> 'messageType' = 'token_usage'",
                    &[&run],
                )
                .await?;
            assert_eq!(usage_rows.len(), 1);
            let (content, usage): (String, JsonValue) =
                (usage_rows[0].get(0), usage_rows[0].get(1));
            assert_eq!(
                content,
                "Claude Code reported: input 1000, cached 850, output 40"
            );
            assert_eq!(usage["details"]["kind"], json!("claude_code_turn_usage"));
            assert_eq!(usage["details"]["billed"], json!(false));
            assert_eq!(usage["details"]["model"], json!("claude-test-model"));
            let reply = lane
                .metadata_of(
                    "select metadata from conversation_messages
                      where run_id = $1 and role = 'assistant'
                        and metadata ->> 'outcome' = 'succeeded'",
                    run,
                )
                .await?;
            assert_lane_stamps(&reply, Some(first_login_of(space.owner)), "reply");
            assert_eq!(reply["provider"], json!("claude-code"));
            assert!(reply.get("claudeCodeFailure").is_none(), "{reply}");

            // A failure: a code Studio words is copied, and a malformed state
            // is dropped.
            for (code, copied) in [("not_signed_in", true), ("launch_the_rockets", false)] {
                let (_, failed) = lane.lane_turn().await?;
                lane.lease_one(lane.desktop, failed).await?;
                lane.harness
                    .complete(
                        lane.desktop,
                        failed,
                        json!({
                            "outcome": "failed",
                            "error_message": "Claude Code stopped.",
                            "proxy_metadata": {
                                "provider": "claude-code",
                                "conversation": with(
                                    lane_session(lane.desktop, Uuid::new_v4()),
                                    json!({ "extra": true }),
                                ),
                            },
                            "artifacts": [{ "kind": "claude-code/failure", "code": code }],
                        }),
                    )
                    .await?;
                let (status, _, proxy_metadata) = lane.ended(failed).await?;
                assert_eq!(status, "failed");
                assert_eq!(proxy_metadata["conversation"], JsonValue::Null, "{code}");
                let run = lane.job(failed).await?.run_id.expect("run");
                let (_, metadata) = lane.failure_message(run).await?;
                assert_lane_stamps(&metadata, Some(first_login_of(space.owner)), code);
                if copied {
                    assert_lane_failure(&metadata, code, Some(first_login_of(space.owner)), code);
                } else {
                    assert!(metadata.get("claudeCodeFailure").is_none(), "{metadata}");
                }
            }

            // A Codex job that reports Claude Code's provider and state keeps
            // neither.
            let codex_chat = lane.chat().await?;
            let codex = lane.admitted(codex_chat, &octo_send(space.runtime)).await?;
            lane.lease_one(space.runtime, codex).await?;
            lane.harness
                .complete(
                    space.runtime,
                    codex,
                    json!({
                        "outcome": "succeeded",
                        "summary": "Read them.",
                        "proxy_metadata": {
                            "provider": "claude-code",
                            "conversation": lane_session(space.runtime, Uuid::new_v4()),
                        },
                    }),
                )
                .await?;
            let (_, _, proxy_metadata) = lane.ended(codex).await?;
            assert_eq!(proxy_metadata["provider"], JsonValue::Null);
            assert_eq!(proxy_metadata["conversation"], JsonValue::Null);
            let run = lane.job(codex).await?.run_id.expect("run");
            let run_metadata = lane
                .metadata_of("select metadata from runs where id = $1", run)
                .await?;
            assert_ne!(
                run_metadata.pointer("/provider/id"),
                Some(&json!("claude-code")),
                "{run_metadata}"
            );
            assert_eq!(
                run_metadata.pointer("/provider/conversation"),
                None,
                "{run_metadata}"
            );
            Ok(())
        },
    )
    .await
}

/// A lane session's conversation state, as the runtime saves it.
fn lane_session(runtime: Uuid, session: Uuid) -> JsonValue {
    json!({
        "provider": "claude-code",
        "version": 1,
        "sessionId": session.to_string(),
        "runtimeId": runtime.to_string(),
    })
}

/// [`lane_session`] as completion keeps it: with the Claude Code login its
/// turn's lease took (docs/Local-Engine-Turns.md 11.19).
fn kept_session(runtime: Uuid, session: Uuid, login: Uuid) -> JsonValue {
    with(
        lane_session(runtime, session),
        json!({ "loginId": login.to_string() }),
    )
}

/// The next lane turn resumes its own engine's session
/// (docs/Local-Engine-Turns.md 11.9, 11.19): its person's, with the same
/// agent, in the same chat, on the same Claude Code login, whichever of their
/// computers saved it, and the latest one. A turn that saved no state, such
/// as a stopped one, is passed over, and a reset starts a new session, as
/// does a turn on another login, whose folder holds no such session. The
/// Codex loader never returns lane state.
#[tokio::test]
async fn a_lane_turn_resumes_its_own_session_on_any_of_its_persons_computers() -> anyhow::Result<()>
{
    with_lane(
        "lane-resume",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let chat = lane.chat().await?;
            let send = || lane_send(lane_metadata(json!({})));
            let state_of = |job: Uuid| {
                let lane = &lane;
                async move {
                    anyhow::Ok(
                        lane.job(job)
                            .await?
                            .payload
                            .get("provider_conversation_state")
                            .cloned(),
                    )
                }
            };
            let login = first_login_of(space.owner);
            let (first_session, latest_session) = (Uuid::new_v4(), Uuid::new_v4());
            let first = lane.admitted(chat, &send()).await?;
            assert_eq!(state_of(first).await?, None, "a first turn starts a session");
            lane.lease_one(lane.desktop, first).await?;
            lane.harness
                .complete(
                    lane.desktop,
                    first,
                    json!({
                        "outcome": "succeeded",
                        "summary": "Done.",
                        "proxy_metadata": {
                            "conversation": lane_session(lane.desktop, first_session),
                        },
                    }),
                )
                .await?;

            // The loader keeps to the person, the agent, the chat and the
            // login, and not to the computer that saved it.
            {
                let mut connection = lane.pool().get().await?;
                let transaction = connection.transaction().await?;
                let load = |conversation: Uuid, person: Uuid, agent: Uuid, on: Option<Uuid>| {
                    let transaction = &transaction;
                    let project = space.project_id;
                    async move {
                        claude_code_lane::load_session(
                            transaction,
                            &project,
                            &conversation,
                            &person,
                            Some(&agent),
                            on.as_ref(),
                        )
                        .await
                        .map_err(|(status, error)| anyhow::anyhow!("{status} {}", error.message))
                    }
                };
                assert_eq!(
                    load(chat, space.owner, lane.owner_claude, Some(login)).await?,
                    Some(kept_session(lane.desktop, first_session, login))
                );
                for (what, conversation, person, agent, on) in [
                    ("another chat", space.log, space.owner, lane.owner_claude, Some(login)),
                    ("another person", chat, space.member, lane.owner_claude, Some(login)),
                    (
                        "another person's agent",
                        chat,
                        space.member,
                        lane.member_claude,
                        Some(login),
                    ),
                    ("another agent", chat, space.owner, space.owner_agent, Some(login)),
                    (
                        "another login",
                        chat,
                        space.owner,
                        lane.owner_claude,
                        Some(Uuid::new_v4()),
                    ),
                    ("no login", chat, space.owner, lane.owner_claude, None),
                ] {
                    assert_eq!(
                        load(conversation, person, agent, on).await?,
                        None,
                        "{what}"
                    );
                }
                // The Codex loader never returns it, even for a lane turn
                // that had a platform record, whose run names its agent.
                let first_run = lane.job(first).await?.run_id.expect("run");
                let run_metadata = lane
                    .metadata_of("select metadata from runs where id = $1", first_run)
                    .await?;
                assert_eq!(
                    run_metadata["agent"]["id"],
                    json!(lane.owner_claude.to_string()),
                    "{run_metadata}"
                );
                transaction
                    .execute(
                        "insert into ai_usage_jobs (job_id, org_id, project_id, run_id, billing_mode)
                         select id, $2, project_id, run_id, 'record_only'
                           from agent_jobs where id = $1",
                        &[&first, &space.org_id],
                    )
                    .await?;
                let codex_state = crate::dispatch::load_provider_conversation_state_for_job(
                    &transaction,
                    &space.project_id,
                    &chat,
                    None,
                    Some(&lane.owner_claude),
                    Some(CLAUDE),
                    None,
                )
                .await
                .map_err(|(status, error)| anyhow::anyhow!("{status} {}", error.message))?;
                assert_eq!(codex_state, None);
                transaction.rollback().await?;
            }

            // The next turn resumes it on the person's other computer, which
            // saves a session of its own.
            let second = lane.admitted(chat, &send()).await?;
            assert_eq!(
                state_of(second).await?,
                Some(kept_session(lane.desktop, first_session, login))
            );
            lane.lease_one(lane.second_desktop, second).await?;
            lane.harness
                .complete(
                    lane.second_desktop,
                    second,
                    json!({
                        "outcome": "succeeded",
                        "summary": "Done.",
                        "proxy_metadata": {
                            "conversation": lane_session(lane.second_desktop, latest_session),
                        },
                    }),
                )
                .await?;
            // The turn after resumes the latest, wherever it runs.
            let third = lane.admitted(chat, &send()).await?;
            assert_eq!(
                state_of(third).await?,
                Some(kept_session(lane.second_desktop, latest_session, login))
            );
            // Stopped, it saves nothing: the turn after it resumes the same
            // session.
            lane.lease_one(lane.desktop, third).await?;
            let (status, body) = lane
                .harness
                .call(
                    "POST",
                    format!("/jobs/{third}/cancel"),
                    Some(&lane.owner()),
                    Some(json!({})),
                )
                .await?;
            assert_eq!(status, StatusCode::OK, "{body}");
            // Moved to another login, the agent's next turn finds no session
            // there; moved back, the one after resumes its first login's.
            let work = Uuid::new_v4();
            sql(
                lane.pool(),
                "insert into claude_code_logins (id, user_id, label) values ($1, $2, 'Work')",
                &[&work, &space.owner],
            )
            .await?;
            let set_login = |on: Option<Uuid>| {
                let lane = &lane;
                async move {
                    sql(
                        lane.pool(),
                        "update user_agents set claude_code_login_id = $2 where id = $1",
                        &[&lane.owner_claude, &on],
                    )
                    .await
                }
            };
            set_login(Some(work)).await?;
            let on_work = lane.admitted(chat, &send()).await?;
            assert_eq!(state_of(on_work).await?, None, "another login's folder");
            let (status, body) = lane
                .harness
                .call(
                    "POST",
                    format!("/jobs/{on_work}/cancel"),
                    Some(&lane.owner()),
                    Some(json!({})),
                )
                .await?;
            assert_eq!(status, StatusCode::OK, "{body}");
            set_login(None).await?;
            let fourth = lane.admitted(chat, &send()).await?;
            assert_eq!(
                state_of(fourth).await?,
                Some(kept_session(lane.second_desktop, latest_session, login)),
                "a stopped turn is passed over"
            );

            // A reset starts the next turn afresh.
            lane.lease_one(lane.desktop, fourth).await?;
            lane.harness
                .complete(
                    lane.desktop,
                    fourth,
                    json!({
                        "outcome": "failed",
                        "error_message": "Claude Code stopped.",
                        "proxy_metadata": { "conversation": {
                            "provider": "claude-code", "version": 1, "reset": true,
                        } },
                    }),
                )
                .await?;
            let fifth = lane.admitted(chat, &send()).await?;
            assert_eq!(state_of(fifth).await?, None, "a reset starts a new session");
            Ok(())
        },
    )
    .await
}

/// The CHECK on `agent_jobs.engine` rejects every lane row it forbids: one
/// with a credential, grants, a parent, a plan group or a role, one with no
/// receive time, and an engine that is not `claude-code`.
#[tokio::test]
async fn the_engine_check_rejects_every_forbidden_lane_row() -> anyhow::Result<()> {
    with_lane(
        "lane-check",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let chat = lane.chat().await?;
            let parent = lane.queued_job().await?;
            let insert = |extra_columns: &'static str, extra_values: &'static str| {
                format!(
                    "insert into agent_jobs (project_id, conversation_id, intent, status, payload,
                                         engine, trigger_received_at{extra_columns})
                 values ($1, $2, 'feature', 'completed', '{{}}'::jsonb, $3, now(){extra_values})"
                )
            };
            let credential = lane.owner_credential;
            let cases: Vec<(
                String,
                Vec<Box<dyn tokio_postgres::types::ToSql + Sync + Send>>,
            )> = vec![
                (
                    insert(", credential_id", ", $4"),
                    vec![Box::new(credential)],
                ),
                (
                    insert(", grant_ids", ", $4"),
                    vec![Box::new(vec![Uuid::new_v4()])],
                ),
                (insert(", parent_job_id", ", $4"), vec![Box::new(parent)]),
                (
                    insert(", plan_group_id", ", $4"),
                    vec![Box::new(Uuid::new_v4())],
                ),
                (
                    insert(", agent_role", ", $4"),
                    vec![Box::new("worker".to_string())],
                ),
            ];
            for (statement, extra) in &cases {
                let mut params: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> =
                    vec![&space.project_id, &chat, &claude_code_lane::ENGINE];
                for value in extra {
                    params.push(value.as_ref());
                }
                let error = lane
                    .pool()
                    .get()
                    .await?
                    .execute(statement.as_str(), &params)
                    .await
                    .expect_err(statement);
                assert_check_violation(&error, statement);
            }
            let no_receive_time = "insert into agent_jobs (project_id, conversation_id, intent,
                                                        status, payload, engine,
                                                        trigger_received_at)
                               values ($1, $2, 'feature', 'completed', '{}'::jsonb, $3, null)";
            let error = lane
                .pool()
                .get()
                .await?
                .execute(
                    no_receive_time,
                    &[&space.project_id, &chat, &claude_code_lane::ENGINE],
                )
                .await
                .expect_err("no receive time");
            assert_check_violation(&error, "no receive time");
            let error = lane
                .pool()
                .get()
                .await?
                .execute(
                    insert("", "").as_str(),
                    &[&space.project_id, &chat, &"codex"],
                )
                .await
                .expect_err("another engine");
            assert_check_violation(&error, "another engine");
            // The one shape it allows.
            lane.pool()
                .get()
                .await?
                .execute(
                    insert("", "").as_str(),
                    &[&space.project_id, &chat, &claude_code_lane::ENGINE],
                )
                .await?;
            Ok(())
        },
    )
    .await
}

fn assert_check_violation(error: &tokio_postgres::Error, what: &str) {
    assert_eq!(
        error.code(),
        Some(&tokio_postgres::error::SqlState::CHECK_VIOLATION),
        "{what}: {error}"
    );
    assert_eq!(
        error.as_db_error().and_then(|error| error.constraint()),
        Some("agent_jobs_engine_check"),
        "{what}: {error}"
    );
}

/// A client's copy of the controller's lane marks never persists: dispatch
/// drops it from an ordinary send, and recording a message drops it, for the
/// service role too.
#[tokio::test]
async fn a_clients_lane_stamps_never_persist() -> anyhow::Result<()> {
    with_lane(
        "lane-stamps",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let chat = lane.chat().await?;
            let owner = lane.owner();
            let forged = json!({
                "claudeCode": { "version": 1 },
                "claude_code": { "version": 1 },
                "claudeCodeFailure": "plan_limit",
                "claudeCodeSkipped": { "reason": "computer_away" },
                "prompt_metadata": { "claudeCode": { "version": 1 } },
            });
            let lane_marks = [
                "claudeCode",
                "claude_code",
                "claudeCodeFailure",
                "claudeCodeSkipped",
            ];
            let mut send = octo_send(space.runtime);
            send["metadata"] = metadata_for(&["octo"], forged.clone());
            let job = lane.job(lane.admitted(chat, &send).await?).await?;
            assert_eq!(job.engine, None);
            assert_eq!(job.payload["metadata"]["aiAccessMode"], json!("byoc"));
            let run_id = job.run_id.expect("run");
            let message = lane
                .metadata_of(
                    "select metadata from conversation_messages
                      where run_id = $1 and role = 'user'",
                    run_id,
                )
                .await?;
            let run = lane
                .metadata_of("select metadata from runs where id = $1", run_id)
                .await?;
            for (what, value) in [
                ("payload", &job.payload),
                ("message", &message),
                ("run", &run),
            ] {
                assert_never_holds(value, &lane_marks, what);
            }

            for token in [owner.as_str(), SERVICE_ROLE] {
                let (status, recorded) = lane
                    .harness
                    .call(
                        "POST",
                        format!("/conversations/{chat}/messages/record"),
                        Some(token),
                        Some(json!({
                            "content": "A note.",
                            "metadata": with(forged.clone(), json!({
                                "details": { "claudeCodeFailure": "not_signed_in" },
                                "keep": true,
                            })),
                        })),
                    )
                    .await?;
                anyhow::ensure!(status == StatusCode::OK, "record: {status} {recorded}");
                assert_eq!(recorded["metadata"]["keep"], json!(true), "{recorded}");
                let id = Uuid::parse_str(recorded["id"].as_str().unwrap_or_default())?;
                let stored = lane
                    .metadata_of(
                        "select metadata from conversation_messages where id = $1",
                        id,
                    )
                    .await?;
                assert_never_holds(&stored, &lane_marks, token);
            }
            Ok(())
        },
    )
    .await
}

/// In a chat whose device grants name someone else
/// (`device_grants::starts_agent_turns`), a send to a Claude Code agent is
/// recorded and starts nothing, as any send there. The grant's own person's
/// Claude Code turn there holds no grant, and their ordinary turn holds it.
#[tokio::test]
async fn a_chat_granted_to_someone_else_records_a_send_to_a_claude_code_agent_and_starts_nothing(
) -> anyhow::Result<()> {
    with_lane(
        "lane-granted-chat",
        |config, space| config.device_grants = DeviceGrantUsers::Only(vec![space.member]),
        |lane| async move {
            let space = lane.space();
            let chat = lane.chat().await?;
            let member_octo = lane.agent_of(space.member, "octo").await?;
            sql(
                lane.pool(),
                "insert into project_provider_devices (
                     project_id, provider_id, provider_family_id, device_id, owner_user_id
                 ) values ($1, $2, $2, $3, $4)",
                &[&space.project_id, &DEVICE_PROVIDER, &DEVICE, &space.member],
            )
            .await?;
            let grant = Uuid::new_v4();
            sql(
                lane.pool(),
                "insert into agent_device_grants (
                     id, project_id, user_id, agent_id, provider_id, device_id, tool_ids,
                     conversation_id, not_before
                 ) values ($1, $2, $3, $4, $5, $6, $7, $8, now() - interval '1 hour')",
                &[
                    &grant,
                    &space.project_id,
                    &space.member,
                    &member_octo,
                    &DEVICE_PROVIDER,
                    &DEVICE,
                    &vec!["device.state.read".to_string()],
                    &chat,
                ],
            )
            .await?;

            let before = lane.written().await?;
            let (status, response) = lane
                .send(&lane.owner(), chat, &lane_send(lane_metadata(json!({}))))
                .await?;
            anyhow::ensure!(status == StatusCode::OK, "{status} {response}");
            assert_eq!(response["status"], json!("recorded"), "{response}");
            assert_eq!(
                lane.written().await?,
                Written {
                    messages: before.messages + 1,
                    ..before
                }
            );

            // The grant's own person: a lane turn, holding no grant.
            let member = lane.token(space.member);
            let job = lane
                .admitted_as(&member, chat, &lane_send(lane_metadata(json!({}))))
                .await?;
            assert_lane_job(
                &lane.job(job).await?,
                space.member,
                lane.member_claude,
                "the member's turn",
            );
            // Their ordinary turn there holds it, as before.
            lane.end_jobs().await?;
            let job = lane
                .job(
                    lane.admitted_as(&member, chat, &octo_send(lane.member_desktop))
                        .await?,
                )
                .await?;
            assert_eq!(job.engine, None);
            assert_eq!(job.grant_ids, Some(vec![grant]));
            Ok(())
        },
    )
    .await
}

/// An automation whose agents all use Claude Code (docs/Local-Engine-Turns.md
/// 11.7): its run picks and launches no runtime and becomes a turn of its
/// owner's own Claude Code agent in the automation's thread, waiting for
/// their computer. A due run while that turn still waits is skipped, with no
/// error or notice and its next run set, and adds no turn. While the turn
/// runs, a due run is a turn again, which waits behind it, also when a
/// message its person sent there waits for that turn: the busy @claude's part,
/// @helper's after it, and @worker's after @helper's (11.22, D61). They wait
/// for the turn, not for the computer. An automation that may report nothing
/// gives Claude Code its "nothing to report" instruction in front of its
/// words.
#[tokio::test]
async fn an_automation_of_claude_code_agents_waits_for_its_persons_computer_and_never_piles_up(
) -> anyhow::Result<()> {
    with_lane(
        "lane-automation",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let runtimes = lane.written().await?.runtimes;
            let (automation, thread) = lane.automation(json!({})).await?;
            let first_run = lane.run_automation(automation).await?;
            let jobs = lane.jobs_in(thread).await?;
            assert_eq!(jobs.len(), 1, "{jobs:?}");
            let job = lane.job(jobs[0]).await?;
            assert_lane_job(
                &job,
                space.owner,
                lane.owner_claude,
                "the automation's turn",
            );
            assert_eq!(job.payload["executionMode"], json!("shared_write"));
            assert_eq!(job.payload["prompt_text"], json!(WORDS));
            let thread_kind: Option<String> = sql_one(
                lane.pool(),
                "select thread_kind from conversations where id = $1",
                &[&thread],
            )
            .await?;
            assert_eq!(thread_kind.as_deref(), Some("automation"));
            assert_eq!(
                lane.written().await?.runtimes,
                runtimes,
                "no runtime picked or launched"
            );
            let last_error = || async {
                sql_one::<Option<String>>(
                    lane.pool(),
                    "select last_error from automations where id = $1",
                    &[&automation],
                )
                .await
            };
            assert_eq!(last_error().await?, None);

            // A due run while it waits is skipped.
            let messages = lane.written().await?.messages;
            let skipped_run = lane.run_automation(automation).await?;
            assert!(skipped_run > first_run, "{skipped_run} {first_run}");
            assert_eq!(last_error().await?, None);
            let next_run: Option<DateTime<Utc>> = sql_one(
                lane.pool(),
                "select next_run_at from automations where id = $1",
                &[&automation],
            )
            .await?;
            assert!(
                next_run.is_some_and(|next| next > Utc::now() + chrono::Duration::hours(23)),
                "{next_run:?}"
            );
            assert_eq!(lane.jobs_in(thread).await?, jobs, "no turn more");
            assert_eq!(lane.written().await?.messages, messages, "no notice");

            // While the turn runs, a due run is a turn again, which waits,
            // though the turns of the person's message there wait too:
            // @claude's for the running one, @helper's, on another AI, for
            // @claude's, and @worker's for @helper's alone.
            lane.lease_one(lane.desktop, jobs[0]).await?;
            lane.claude_code_agent(space.owner, "worker").await?;
            let (status, response) = lane
                .send(
                    &lane.owner(),
                    thread,
                    &json!({
                        "promptText": "@claude add a test, @helper run it, @worker document it",
                        "intent": "feature",
                        "runtimeId": space.runtime.to_string(),
                        "expectedLaneIdle": true,
                        "metadata": metadata_for(&[CLAUDE, "helper", "worker"], json!({})),
                    }),
                )
                .await?;
            anyhow::ensure!(status == StatusCode::OK, "{status} {response}");
            let (parts, others) = lane.jobs_of(&response).await?;
            let run_of = |handle: &str| {
                parts
                    .iter()
                    .chain(&others)
                    .find(|job| job.payload["metadata"]["agent"]["handle"] == json!(handle))
                    .and_then(|job| job.run_id)
                    .expect("the agent's part")
            };
            let (claude_part, claude_waits_for) = lane.turn_of(run_of(CLAUDE)).await?;
            let (helper_part, helper_waits_for) = lane.turn_of(run_of("helper")).await?;
            let (_, worker_waits_for) = lane.turn_of(run_of("worker")).await?;
            assert_eq!(claude_waits_for, Some(vec![jobs[0]]), "{response}");
            assert_eq!(helper_waits_for, Some(vec![claude_part]), "{response}");
            assert_eq!(worker_waits_for, Some(vec![helper_part]), "{response}");
            lane.run_automation(automation).await?;
            let after = lane.jobs_in(thread).await?;
            assert_eq!(after.len(), 5, "{after:?}");
            assert_lane_job(
                &lane.job(after[4]).await?,
                space.owner,
                lane.owner_claude,
                "the next run's turn",
            );
            // That run's turn waits for the computer, so the next is skipped.
            lane.run_automation(automation).await?;
            assert_eq!(lane.jobs_in(thread).await?, after, "no turn more");

            // An automation whose agents take turns: while @helper's turn of
            // its last run has not ended, and @claude's waits for it, a due
            // run is skipped too.
            let (in_turns, turns_thread) = lane
                .automation(json!({
                    "metadata": {
                        "agentSelection": {
                            "active": ["helper", CLAUDE],
                            "mentions": ["helper", CLAUDE],
                        },
                    },
                }))
                .await?;
            lane.run_automation(in_turns).await?;
            let turns = lane.jobs_in(turns_thread).await?;
            assert_eq!(turns.len(), 2, "{turns:?}");
            lane.run_automation(in_turns).await?;
            assert_eq!(lane.jobs_in(turns_thread).await?, turns, "no turn more");

            // An automation that may report nothing.
            let (quiet, quiet_thread) = lane
                .automation(json!({ "silentWhenNothingToReport": true }))
                .await?;
            lane.run_automation(quiet).await?;
            let jobs = lane.jobs_in(quiet_thread).await?;
            assert_eq!(jobs.len(), 1, "{jobs:?}");
            let job = lane.job(jobs[0]).await?;
            assert_lane_job(&job, space.owner, lane.owner_claude, "a quiet automation");
            assert!(
                crate::group_participation::job_payload_marks_agent_evaluation(&job.payload),
                "{}",
                job.payload
            );
            let prompt = job.payload["prompt_text"].as_str().unwrap_or_default();
            assert!(
                prompt.starts_with("[Scheduled automation run")
                    && prompt.ends_with(&format!("\n\n{WORDS}")),
                "{prompt}"
            );
            Ok(())
        },
    )
    .await
}

/// An automation runs every turn in the `apply` mode, whatever mode it was
/// saved with (`automations::normalize_execution_mode`), on Claude Code as on
/// any engine (docs/Local-Engine-Turns.md 11.4): a `plan_only` automation's
/// Claude Code turn is a writing one, as its Codex turn would be.
#[tokio::test]
async fn an_automation_runs_its_claude_code_turn_in_the_mode_it_runs_any_turn() -> anyhow::Result<()>
{
    with_lane(
        "lane-automation-read-only",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let (automation, thread) = lane
                .automation(json!({
                    "metadata": {
                        "agentSelection": { "active": [CLAUDE], "mentions": [CLAUDE] },
                        "execution_mode": "plan_only",
                    },
                }))
                .await?;
            lane.run_automation(automation).await?;
            let jobs = lane.jobs_in(thread).await?;
            assert_eq!(jobs.len(), 1, "{jobs:?}");
            let job = lane.job(jobs[0]).await?;
            assert_lane_job(&job, space.owner, lane.owner_claude, "a plan_only run");
            assert_eq!(
                (
                    job.payload["executionMode"].clone(),
                    job.payload["metadata"].get("execution_mode").cloned(),
                ),
                (json!("shared_write"), None),
                "{}",
                job.payload
            );
            Ok(())
        },
    )
    .await
}

/// A person's own send in the read-only `plan_only` mode is a turn Claude
/// Code can take (docs/Local-Engine-Turns.md 11.4, 11.12): its payload names
/// the mode where runtime-agent reads it, and the read-only workspace mode.
#[tokio::test]
async fn a_read_only_turn_names_its_mode_where_the_runtime_reads_it() -> anyhow::Result<()> {
    with_lane(
        "lane-read-only",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let chat = lane.chat().await?;
            let job = lane
                .job(
                    lane.admitted(
                        chat,
                        &lane_send(lane_metadata(json!({
                            "execution_mode": "plan_only",
                            "writeIntent": false,
                        }))),
                    )
                    .await?,
                )
                .await?;
            assert_lane_job(&job, space.owner, lane.owner_claude, "a read-only turn");
            assert_eq!(job.payload["executionMode"], json!("shared_read"));
            assert_eq!(
                job.payload["metadata"]["execution_mode"],
                json!("plan_only")
            );
            assert_eq!(job.payload["writeIntent"], json!(false));
            Ok(())
        },
    )
    .await
}

/// A Claude Code agent's turn sent without write intent runs read-only
/// (docs/Local-Engine-Turns.md 11.12), as the same message to two agents
/// does. The bind agent executor sends `writeIntent: false`, and an API
/// client can leave it out, which dispatch reads as false. Such a turn may
/// change nothing in the space, so the controller makes it a `plan_only`
/// turn: only then does its lease carry the internal workspace token, which
/// the person's computer starts no Claude Code turn without. A send that
/// expects file changes says so without the key, and stays a writing turn.
#[tokio::test]
async fn a_claude_code_turn_sent_without_write_intent_runs_read_only() -> anyhow::Result<()> {
    with_lane(
        "lane-no-write-intent",
        |_, _| {},
        |lane| async move {
            let unsaid = || without(lane_metadata(json!({})), &["writeIntent"]);
            for (what, metadata) in [
                ("write intent left out", unsaid()),
                (
                    "write intent false",
                    lane_metadata(json!({ "writeIntent": false })),
                ),
            ] {
                let job = lane
                    .admitted(lane.chat().await?, &lane_send(metadata))
                    .await?;
                lane.assert_runs_read_only(job, what).await?;
                // The desktop runs one turn at a time.
                lane.end_job(job).await?;
            }
            let writes = lane
                .job(
                    lane.admitted(
                        lane.chat().await?,
                        &lane_send(with(
                            unsaid(),
                            json!({ "runtimeExpectations": { "workspaceFileChanges": true } }),
                        )),
                    )
                    .await?,
                )
                .await?;
            assert_eq!(
                (
                    writes.payload["executionMode"].clone(),
                    writes.payload["metadata"].get("execution_mode").cloned(),
                    writes.payload["writeIntent"].clone(),
                ),
                (json!("shared_write"), None, json!(true)),
                "{}",
                writes.payload
            );
            Ok(())
        },
    )
    .await
}

/// Try again on one failed turn of a message to two agents sent without
/// write intent runs that agent alone (docs/Local-Engine-Turns.md 11.24),
/// and read-only as before (11.12): alone it no longer gets the read-only
/// scope a message to several agents gives each of them, and its turn still
/// may change nothing. Here @helper's turn finishes and @claude's fails.
#[tokio::test]
async fn trying_again_on_a_turn_sent_without_write_intent_runs_it_read_only() -> anyhow::Result<()>
{
    with_lane(
        "lane-try-again-read-only",
        |_, _| {},
        |lane| async move {
            let chat = lane.chat().await?;
            let send = |extra: JsonValue| {
                json!({
                    "promptText": "@claude read the build log, @helper read the docs",
                    "intent": "feature",
                    "metadata": metadata_for(
                        &[CLAUDE, "helper"],
                        with(json!({ "writeIntent": false }), extra),
                    ),
                })
            };
            let (status, response) = lane.send(&lane.owner(), chat, &send(json!({}))).await?;
            anyhow::ensure!(status == StatusCode::OK, "{status} {response}");
            let (lane_jobs, other_jobs) = lane.jobs_of(&response).await?;
            assert_eq!((lane_jobs.len(), other_jobs.len()), (1, 1), "{response}");
            let (helper_job, _) = lane.turn_of(other_jobs[0].run_id.expect("run")).await?;
            lane.end_job(helper_job).await?;
            // @claude's turn fails, and its failure is the message's that Try
            // again names.
            let (failed, _) = lane.turn_of(lane_jobs[0].run_id.expect("run")).await?;
            sql(
                lane.pool(),
                "update agent_jobs set status = 'failed', completed_at = now() where id = $1",
                &[&failed],
            )
            .await?;
            let failure = Uuid::new_v4();
            sql(
                lane.pool(),
                "insert into conversation_messages (
                     id, conversation_id, project_id, prompt_id, run_id, role, content
                 )
                 select $2, conversation_id, project_id, prompt_id, run_id, 'assistant',
                        'Claude Code stopped with an error.'
                   from agent_jobs where id = $1",
                &[&failed, &failure],
            )
            .await?;

            let (status, response) = lane
                .send(
                    &lane.owner(),
                    chat,
                    &send(json!({ "retryOfMessageId": failure.to_string() })),
                )
                .await?;
            anyhow::ensure!(status == StatusCode::OK, "{status} {response}");
            let (lane_jobs, other_jobs) = lane.jobs_of(&response).await?;
            assert_eq!((lane_jobs.len(), other_jobs.len()), (1, 0), "{response}");
            assert_eq!(
                lane_jobs[0].payload["prompt_text"],
                json!("read the build log")
            );
            let (again, _) = lane.turn_of(lane_jobs[0].run_id.expect("run")).await?;
            lane.assert_runs_read_only(again, "Try again").await
        },
    )
    .await
}

/// A project of `user`'s, for the payload builders.
fn project_of(user: Uuid) -> crate::ProjectRecord {
    crate::ProjectRecord {
        id: Uuid::new_v4(),
        org_id: None,
        name: None,
        sandbox_session_id: None,
        project_type: None,
        owner_user_id: Some(user),
        _status: None,
    }
}

/// The builders of a lane job's payload and of its reply: the reply is
/// stamped as a lane turn's, naming the login its lease took
/// (docs/Local-Engine-Turns.md 11.19), and an evaluation's payload carries
/// its participation instruction in front of the message, which for Claude
/// Code names no skill of the space's (11.10), keeps its marker, and names no
/// login.
#[test]
fn the_payload_and_reply_builders_keep_a_lane_turn_its_own() {
    let reply = json!({ "source": "agent", "outcome": "completed" });
    let login = Uuid::new_v4();
    let stamped = crate::agent::stamp_ai_access_mode_from_job_payload(
        reply.clone(),
        &json!({ "metadata": {
            "aiAccessMode": "claude-code",
            "managedAiUsed": false,
            "claudeCode": { "version": 1 },
        } }),
        Some(login),
    );
    assert_eq!(stamped["source"], json!("agent"));
    assert_lane_stamps(&stamped, Some(login), "reply");
    let byoc = crate::agent::stamp_ai_access_mode_from_job_payload(
        reply.clone(),
        &json!({ "metadata": { "aiAccessMode": "byoc" } }),
        Some(login),
    );
    assert_eq!(byoc["aiAccessMode"], json!("byoc"));
    assert!(byoc.get("claudeCode").is_none());

    let user = Uuid::new_v4();
    let project = project_of(user);
    let context = person_context(user);
    let mut request = crate::dispatch::normalize_dispatch_request(
        serde_json::from_value(json!({
            "projectId": project.id.to_string(),
            "conversationId": Uuid::new_v4().to_string(),
            "promptText": WORDS,
            "metadata": { "input": { "kind": "person" }, "writeIntent": true },
        }))
        .expect("request"),
    )
    .expect("normalized");
    crate::group_participation::inject_skill_mode_agent_evaluation_metadata(&mut request.metadata);
    let (run, prompt) = (Uuid::new_v4(), Uuid::new_v4());
    let evaluation =
        crate::agent::build_agent_job_payload(&project, &context, &request, &run, &prompt, None)
            .expect("an evaluation payload");
    assert_ne!(evaluation["prompt_text"], json!(WORDS), "the instruction");
    request.claude_code_lane = Some(claude_code_lane::LaneAdmission {
        login_id: Some(login),
    });
    let lane_evaluation =
        crate::agent::build_agent_job_payload(&project, &context, &request, &run, &prompt, None)
            .expect("a lane evaluation payload");
    for (payload, names_the_skill) in [(&evaluation, true), (&lane_evaluation, false)] {
        let text = payload["prompt_text"].as_str().unwrap_or_default();
        assert!(text.starts_with("[Ambient group turn"), "{text}");
        assert!(text.ends_with(&format!("]\n\n{WORDS}")), "{text}");
        assert_eq!(text.contains("skill"), names_the_skill, "{text}");
    }
    assert!(crate::group_participation::job_payload_marks_agent_evaluation(&lane_evaluation));
    assert_lane_stamps(&lane_evaluation["metadata"], None, "a lane evaluation");
}

/// A lane job's payload names its workspace mode by its execution mode, which
/// runtime-agent reads, whatever workspace mode the client's metadata asked
/// for under any of the keys dispatch reads it by: a write in the space's
/// folder, or `shared_read` for the read-only `plan_only`, which its metadata
/// then names too (docs/Local-Engine-Turns.md 11.12). Any other job keeps the
/// mode dispatch resolved from it.
#[test]
fn a_lane_payload_names_its_workspace_mode_by_its_execution_mode_alone() {
    let user = Uuid::new_v4();
    let project = project_of(user);
    let context = person_context(user);
    let (run, prompt) = (Uuid::new_v4(), Uuid::new_v4());
    for (key, mode) in [
        ("workspaceMode", "shared_read"),
        ("workspaceMode", "isolated_write"),
        ("executionMode", "isolated_write"),
        ("workspace_mode", "shared_read"),
        ("workspaceMode", "shared_write"),
    ] {
        let mut metadata = json!({ "input": { "kind": "person" }, "writeIntent": true });
        metadata[key] = json!(mode);
        let mut request = crate::dispatch::normalize_dispatch_request(
            serde_json::from_value(json!({
                "projectId": project.id.to_string(),
                "conversationId": Uuid::new_v4().to_string(),
                "promptText": WORDS,
                "metadata": metadata,
            }))
            .expect("request"),
        )
        .expect("normalized");
        assert_eq!(request.workspace_mode, mode, "{key}");
        let codex = crate::agent::build_agent_job_payload(
            &project, &context, &request, &run, &prompt, None,
        )
        .expect("a payload");
        assert_eq!(codex["executionMode"], json!(mode), "{key}");
        request.claude_code_lane = Some(claude_code_lane::LaneAdmission { login_id: None });
        let lane = crate::agent::build_agent_job_payload(
            &project, &context, &request, &run, &prompt, None,
        )
        .expect("a lane payload");
        assert_eq!(
            lane["executionMode"],
            json!("shared_write"),
            "{key}: {mode}"
        );
        assert!(lane["metadata"].get("execution_mode").is_none(), "{lane}");
        assert_never_holds(&lane["metadata"], &["workspaceMode", "executionMode"], key);
        request.execution_mode = "plan_only".to_string();
        let read_only = crate::agent::build_agent_job_payload(
            &project, &context, &request, &run, &prompt, None,
        )
        .expect("a read-only lane payload");
        assert_eq!(
            read_only["executionMode"],
            json!("shared_read"),
            "{key}: {mode}"
        );
        assert_eq!(read_only["metadata"]["execution_mode"], json!("plan_only"));
    }
}

/// L1 and L2 of `check_target` (docs/Local-Engine-Turns.md 11.6): a target
/// with no person behind the dispatch, or with no saved agent, is no turn of
/// its owner's; a person the switch leaves out is refused; and a turn that
/// needs Instafy's browser, as a strict browser target does, is refused with
/// L3's reason. The owner's own plain turn passes.
#[test]
fn a_target_passes_only_as_its_owners_own_turn_on_the_switch() {
    let (owner, outsider) = (Uuid::new_v4(), Uuid::new_v4());
    let mut config = build_app_config(
        test_origin_private_key(),
        test_origin_public_key(),
        "lane-check-target",
    );
    config.claude_code_lane = ClaudeCodeLaneUsers(DeviceGrantUsers::Only(vec![owner]));
    let request = crate::dispatch::normalize_dispatch_request(
        serde_json::from_value(json!({
            "projectId": Uuid::new_v4().to_string(),
            "promptText": WORDS,
            "metadata": lane_metadata(json!({})),
        }))
        .expect("request"),
    )
    .expect("normalized");
    let agent = Some(Uuid::new_v4());
    let check = |user: Option<Uuid>, agent_id: Option<Uuid>, uses_browser: bool| {
        claude_code_lane::check_target(
            &config,
            &RequestContext {
                user_id: user,
                is_service_role: user.is_none(),
                scoped_claims: None,
            },
            &request,
            claude_code_lane::Target {
                agent_id,
                uses_browser,
                prompt_text: &request.prompt_text,
            },
        )
        .err()
        .map(|(status, Json(error))| {
            (
                status,
                error.code.clone().unwrap_or_default(),
                reason_of(&error).unwrap_or_default().to_string(),
            )
        })
    };
    let refused =
        |expected: Expected| Some((expected.0, expected.1.to_string(), expected.2.to_string()));
    assert_eq!(check(Some(owner), agent, false), None);
    assert_eq!(check(None, agent, false), refused(unsupported("no_owner")));
    assert_eq!(
        check(Some(owner), None, false),
        refused(unsupported("no_owner"))
    );
    assert_eq!(check(Some(outsider), agent, false), refused(not_allowed()));
    assert_eq!(
        check(Some(owner), agent, true),
        refused(unsupported("browser"))
    );
}

/// Backup AIs (docs/Local-Engine-Turns.md 11.20), on this file's space and
/// harness.
#[path = "tests_backup_ais.rs"]
mod backup_ais;

#[path = "tests_message_dependencies.rs"]
mod dependencies;

#[path = "tests_automatic_partner.rs"]
mod automatic_partner;

#[path = "tests_shared_chat_goals.rs"]
mod shared_chat_goals;

#[path = "tests_goal_queue.rs"]
mod goal_queue;
