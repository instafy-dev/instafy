//! Read-only work from a coordinator. The text may contain other agents'
//! findings, so it must neither name extra recipients nor reach a local engine.

use super::{
    normalize_agent_handle, AgentTarget, EXECUTION_MODE_PLAN_ONLY, WORKSPACE_MODE_SHARED_READ,
};
use crate::auth::{require_user_session, RequestContext};
use crate::conversations::{ConversationMessageRow, ConversationPromptBody, ConversationRecord};
use crate::{bad_request, forbidden, ApiError};
use axum::{http::StatusCode, Json};
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

type Error = (StatusCode, Json<ApiError>);

// On an ordinary owner-authored discovery turn, these identities can only
// influence placement. They never add a recipient or authorize another job.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Partner {
    lead_id: Uuid,
    helper_id: Uuid,
}

pub(super) async fn lead_runtime(
    state: &crate::AppState,
    tx: &tokio_postgres::Transaction<'_>,
    context: &RequestContext,
    chat: &ConversationRecord,
    req: &super::DispatchPromptNormalized,
    targets: &[AgentTarget],
    partner: Partner,
    automatic: Option<Uuid>,
) -> Result<Option<crate::runtime::RuntimeRecord>, Error> {
    let [lead] = targets else { return Ok(None) };
    let owner = require_user_session(context)?;
    if chat.visibility != "private"
        || chat.created_by != Some(owner)
        || chat.thread_kind.is_some()
        || req.workspace_mode != WORKSPACE_MODE_SHARED_READ
        || req.metadata["writeIntent"] != false
        || req.metadata["agentSelection"]["writeScopes"][&lead.handle] != "read_only"
        || req.prefer_runtime
        || req.runtime_type.is_some()
        || !req.grant_ids.is_empty()
        || req.goal_parent_job_id.is_some()
        || req.goal_wakeup.is_some()
        || crate::system_turns::carries_attachments(&req.metadata)
        || crate::system_turns::carries_prompt_segments(&req.metadata)
        || crate::multi_agent_plan::text_references_runtime_local_source(&req.prompt_text)
        || partner.lead_id == partner.helper_id
        || check_target(partner.lead_id, targets).is_err()
        || lead.persistent_credential.is_some()
        || lead.runtime_id.is_some()
        || !state.config.claude_code_lane.allow(owner)
    {
        return Ok(None);
    }

    use crate::sign_in_room::{load_agent_ais, FirstAi};
    let Some(helper) = load_agent_ais(tx, &partner.helper_id, &owner).await? else {
        return Ok(None);
    };
    let FirstAi::ClaudeCode(Some(login)) = helper.first else {
        return Ok(None);
    };
    if helper.first.sign_in() != helper.next_with_room() {
        return Ok(None);
    }
    let Some(limit) = super::partner_capacity::other_job_limit_for_pair(tx, req.project_id).await?
    else {
        return Ok(None);
    };
    // Even an unavailable saved pin belongs to its owner. Also account for
    // queued jobs before preferring either machine.
    let row = tx
        .query_one(
            "select not exists (
            select 1 from user_agent_project_settings
             where project_id=$1 and user_id=$2 and agent_id=$3 and runtime_id is not null
         ) and (select count(*) from agent_jobs where project_id=$1
                 and status in ('queued','leased')) <= $4
           and not exists (select 1 from conversation_participants
                 where conversation_id=$5 and user_id <> $2)
           and not exists (select 1 from conversation_messages where conversation_id=$5)
           and not exists (select 1 from agent_jobs where conversation_id=$5)",
            &[&req.project_id, &owner, &partner.lead_id, &limit, &chat.id],
        )
        .await
        .map_err(|e| crate::internal_error(format!("check research placement: {e}")))?;
    if !row.get::<_, bool>(0) {
        return Ok(None);
    }
    crate::runtime::agent_capacity::spare_login_machine(
        state,
        tx,
        req.project_id,
        owner,
        login,
        automatic,
    )
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Message {
    prompt_text: String,
    handle: String,
    agent_id: Uuid,
    client_message_id: String,
}

impl Message {
    pub(crate) fn into_prompt(self) -> Result<(ConversationPromptBody, Uuid), Error> {
        if normalize_agent_handle(&self.handle).as_deref() != Some(self.handle.as_str()) {
            return Err(bad_request("Use the agent's handle without an @ sign."));
        }
        let client_id = self.client_message_id.trim();
        if client_id.is_empty() || client_id.len() > 200 {
            return Err(bad_request("A clientMessageId of 1–200 bytes is required."));
        }
        // Select the profile explicitly without parsing mentions in quoted
        // material. This turn already has one assignment and needs no router.
        let metadata = json!({
            "clientMessageId": client_id,
            "agentSelection": { "active": [self.handle], "mentions": [] },
            "execution_mode": EXECUTION_MODE_PLAN_ONLY,
            "workspaceMode": WORKSPACE_MODE_SHARED_READ,
            "writeIntent": false,
            "writeScope": { "mode": "read_only" },
            "agentRoutingPreflight": {
                "kind": "agent/routing-preflight",
                "source": "runtime-controller",
                "route": "direct",
                "reason": "Complete one assigned research step",
                "requiresCommandExecution": false,
                "requiresContextLookup": false,
                "workspaceFileChangeRequirement": "none",
                "requiresWorkspaceFileChanges": false,
                "observationCommands": []
            }
        });
        Ok((
            ConversationPromptBody {
                prompt_text: self.prompt_text,
                metadata: Some(metadata),
                ..Default::default()
            },
            self.agent_id,
        ))
    }
}

pub(super) async fn check_conversation(
    transaction: &tokio_postgres::Transaction<'_>,
    context: &RequestContext,
    chat: &ConversationRecord,
) -> Result<(), Error> {
    let owner = require_user_session(context)?;
    if chat.visibility != "private" || chat.created_by != Some(owner) {
        return Err(forbidden(
            "Start research in a private conversation you created.",
        ));
    }
    // A previously private study may since have been shared. A new
    // revision contains the full documents, including any corrections.
    if transaction
        .query_opt(
            "select 1 from conversation_participants
             where conversation_id = $1 and user_id <> $2 limit 1",
            &[&chat.id, &owner],
        )
        .await
        .map_err(|error| {
            crate::internal_error(format!("failed to check research participants: {error}"))
        })?
        .is_some()
    {
        return Err(forbidden(
            "This conversation has other participants. Start a new private study.",
        ));
    }
    Ok(())
}

/// Check the actual dispatch decision, including account availability and
/// backups. A profile seen in the client earlier is not sufficient.
pub(super) fn check_target(agent: Uuid, targets: &[AgentTarget]) -> Result<(), Error> {
    if let [target] = targets {
        if target.agent_id == Some(agent)
            && !target.claude_code
            && target.credential_id.is_some()
            && target.sign_in.is_some_and(|s| !s.backup && s.room)
        {
            return Ok(());
        }
    }
    Err(bad_request(
        "Choose an available agent with its own primary proxy connection.",
    ))
}

/// Dispatch already compared the author, text and role. A matching plain
/// send, a record without a run, or a different recipient is not this step.
pub(super) fn check_replay(
    existing: &ConversationMessageRow,
    agent: Uuid,
    metadata: &Value,
) -> Result<(), Error> {
    if existing.run_id.is_none()
        || existing.metadata["researchAgentId"] != json!(agent)
        || existing.metadata["prompt_metadata"]["agentSelection"] != metadata["agentSelection"]
    {
        return Err((
            StatusCode::CONFLICT,
            Json(ApiError::new("This message ID belongs to another request.")),
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{ClaudeCodeLaneUsers, DeviceGrantUsers};
    use crate::tests::{sql, sql_one};
    use crate::tests_provider_space::{with_space, Harness, SERVICE_ROLE};

    async fn research_pair(h: &mut Harness) -> anyhow::Result<Value> {
        let s = &h.space;
        h.state.config.claude_code_lane =
            ClaudeCodeLaneUsers(DeviceGrantUsers::Only(vec![s.owner]));
        h.app = axum::Router::new()
            .merge(crate::conversations::router())
            .merge(crate::agent::router())
            .with_state(h.state.clone());
        let login = Uuid::new_v4();
        let partner = Uuid::new_v4();
        sql(
            &h.pool,
            "insert into claude_code_logins (id, user_id, label) values ($1, $2, 'Personal')",
            &[&login, &s.owner],
        )
        .await?;
        sql(
            &h.pool,
            "insert into user_agents (id, user_id, provider, handle, display_name, description,
                                      avatar_seed, claude_code_login_id)
             values ($1, $2, 'claude-code', 'checker', 'Checker', 'Checks sources', 'checker', $3)",
            &[&partner, &s.owner, &login],
        )
        .await?;
        let ready = json!({"claudeCode": {
            "version": 2, "ready": true, "logins": {(login.to_string()): {"ready": true}}
        }});
        sql(
            &h.pool,
            "update runtimes set capabilities = capabilities ||
                jsonb_build_object('_instafyRuntimeTokenGeneration', gen_random_uuid()) ||
                case when id = $2 then $3::jsonb else '{}'::jsonb end
             where project_id = $1",
            &[&s.project_id, &s.runtime, &ready],
        )
        .await?;
        Ok(json!({
            "promptText": "Check the opening hours against the public archive.",
            "intent": "feature",
            "researchPartner": {"leadId": s.owner_agent, "helperId": partner},
            "metadata": {
                "execution_mode": "apply", "workspaceMode": "shared_read", "writeIntent": false,
                "agentSelection": {
                    "active": ["helper"], "mentions": [], "writeScopes": {"helper": "read_only"}
                }
            }
        }))
    }

    async fn discover(h: &Harness, mut request: Value) -> anyhow::Result<Option<Uuid>> {
        let s = &h.space;
        let chat = Uuid::new_v4();
        // Each case starts with both computers free and a fresh private chat.
        sql(
            &h.pool,
            "update agent_jobs set status = 'completed', completed_at = now()
             where project_id = $1 and status = 'queued'",
            &[&s.project_id],
        )
        .await?;
        sql(
            &h.pool,
            "insert into conversations (id, project_id, created_by, metadata, visibility)
             values ($1, $2, $3, '{}'::jsonb, 'private')",
            &[&chat, &s.project_id, &s.owner],
        )
        .await?;
        request["metadata"]["clientMessageId"] = json!(Uuid::new_v4());
        let (status, sent) = h
            .call(
                "POST",
                format!("/conversations/{chat}/messages"),
                Some(&h.token(s.owner)),
                Some(request),
            )
            .await?;
        assert_eq!(status, StatusCode::OK, "{sent}");
        // The hint must neither start a helper nor turn discovery into a
        // tool-free review. A normal target can be cleared on runtime loss.
        let row = h
            .pool
            .get()
            .await?
            .query_one(
                "select j.target_runtime_id, j.payload, j.id, j.engine,
                        c.metadata ? 'runtimePreference' as saved
                 from agent_jobs j join conversations c on c.id = j.conversation_id
                 where c.id = $1",
                &[&chat],
            )
            .await?;
        assert_eq!(json!(row.get::<_, Uuid>("id")), sent["jobId"]);
        assert!(row.get::<_, Option<String>>("engine").is_none());
        assert!(!row.get::<_, bool>("saved"));
        let payload: Value = row.get("payload");
        assert!(payload.get("required_runtime_id").is_none());
        assert!(payload.get("required_placement").is_none());
        assert_eq!(payload["executionMode"], "shared_read");
        let meta = &payload["metadata"];
        assert_eq!(meta["agent"]["id"], json!(s.owner_agent));
        assert_eq!(meta["agent"]["writeScope"]["mode"], "read_only");
        assert_eq!(meta["writeIntent"], false);
        assert!(meta.get("researchAgentId").is_none());
        assert!(meta.get("researchPartner").is_none());
        Ok(row.get("target_runtime_id"))
    }

    #[tokio::test]
    async fn research_partner_spares_the_login_machine_for_an_optional_check() -> anyhow::Result<()>
    {
        with_space("research-peer", false, |mut h| async move {
            let request = research_pair(&mut h).await?;
            let s = &h.space;
            assert_eq!(discover(&h, request).await?, Some(s.other_machine));
            assert!(h.lease(s.runtime).await?.is_null());
            let leased = h.lease(s.other_machine).await?;
            assert_eq!(
                leased["payload"]["metadata"]["agent"]["id"],
                json!(s.owner_agent)
            );
            Ok(())
        })
        .await
    }

    #[tokio::test]
    async fn research_partner_respects_explicit_placement_and_ignored_hints() -> anyhow::Result<()>
    {
        with_space("research-pins", false, |mut h| async move {
            let request = research_pair(&mut h).await?;
            let s = &h.space;
            for id in [s.member_agent, Uuid::new_v4()] {
                let mut missing = request.clone();
                missing["researchPartner"]["helperId"] = json!(id);
                assert_eq!(discover(&h, missing).await?, None);
            }
            let mut explicit = request.clone();
            explicit["runtimeId"] = json!(s.runtime);
            explicit["preferRuntime"] = json!(false);
            assert_eq!(discover(&h, explicit).await?, Some(s.runtime));
            let preferences = &h.state.runtime_preferences;
            for source in [
                crate::state::RUNTIME_PREFERENCE_AUTO,
                crate::state::RUNTIME_PREFERENCE_WORKSPACE,
            ] {
                preferences
                    .set_private(
                        s.project_id,
                        s.owner,
                        Some(s.runtime),
                        Some(source.into()),
                        None,
                    )
                    .await;
                assert_eq!(discover(&h, request.clone()).await?, Some(s.other_machine));
                assert_eq!(
                    preferences
                        .get_private(&s.project_id, &s.owner)
                        .await
                        .unwrap()
                        .runtime_id,
                    Some(s.runtime)
                );
            }
            preferences
                .set_private(
                    s.project_id,
                    s.owner,
                    Some(s.runtime),
                    Some("user".into()),
                    None,
                )
                .await;
            assert_eq!(discover(&h, request.clone()).await?, Some(s.runtime));
            preferences.clear_private(&s.project_id, &s.owner).await;
            sql(
                &h.pool,
                "insert into user_agent_project_settings (project_id, user_id, agent_id, runtime_id)
                 values ($1, $2, $3, $4)",
                &[&s.project_id, &s.owner, &s.owner_agent, &s.runtime],
            )
            .await?;
            assert_eq!(discover(&h, request).await?, Some(s.runtime));
            Ok(())
        })
        .await
    }

    #[tokio::test]
    async fn research_partner_needs_a_unique_ready_login_and_an_idle_peer() -> anyhow::Result<()> {
        with_space("research-idle", false, |mut h| async move {
            let request = research_pair(&mut h).await?;
            let s = &h.space;
            let mut plain = request.clone();
            plain.as_object_mut().unwrap().remove("researchPartner");
            assert_eq!(discover(&h, plain).await?, None);
            let mut wrong = request.clone();
            wrong["researchPartner"]["leadId"] = json!(s.member_agent);
            assert_eq!(discover(&h, wrong).await?, None);

            sql(&h.pool, "update claude_code_logins set limit_resets_at=now()+interval '1 hour' where user_id=$1", &[&s.owner]).await?;
            assert_eq!(discover(&h, request.clone()).await?, None);
            sql(&h.pool, "update claude_code_logins set limit_resets_at=null where user_id=$1", &[&s.owner]).await?;

            let mut second = h.pool.get().await?;
            let lock = second.transaction().await?;
            lock.query_one("select id from runtimes where id=$1 for update", &[&s.other_machine]).await?;
            assert_eq!(discover(&h, request.clone()).await?, None);
            lock.rollback().await?;
            drop(second);

            sql(&h.pool, "update runtimes set last_seen_at=now()-interval '2 minutes' where id=$1", &[&s.other_machine]).await?;
            assert_eq!(discover(&h, request.clone()).await?, None);
            sql(&h.pool, "update runtimes set last_seen_at=now() where id=$1", &[&s.other_machine]).await?;
            assert_eq!(discover(&h, request.clone()).await?, Some(s.other_machine));
            sql(&h.pool, "update runtimes r set capabilities=peer.capabilities from runtimes peer
                          where r.id=$1 and peer.id=$2", &[&s.other_machine, &s.runtime]).await?;
            assert_eq!(discover(&h, request).await?, None);
            Ok(())
        }).await
    }

    fn body(agent: Uuid) -> Value {
        json!({
            "agentId": agent, "handle": "helper", "clientMessageId": "step-1",
            "promptText": "Weigh the evidence from @helper and @another. Quotation: @helper, try again."
        })
    }

    #[test]
    fn the_coordinator_cannot_override_the_dispatch_contract() {
        let mut request = body(Uuid::new_v4());
        request["metadata"] = json!({"writeIntent":true});
        assert!(serde_json::from_value::<Message>(request).is_err());
        for (field, invalid) in [
            ("handle", "@octo"),
            ("handle", "a,b"),
            ("clientMessageId", " "),
        ] {
            let mut request = body(Uuid::new_v4());
            request[field] = json!(invalid);
            assert!(serde_json::from_value::<Message>(request)
                .unwrap()
                .into_prompt()
                .is_err());
        }
    }

    #[tokio::test]
    async fn private_research_binds_the_proxy_profile_and_replays_only_that_step(
    ) -> anyhow::Result<()> {
        with_space("research-send", true, |h| async move {
            let space = &h.space;
            let owner = h.token(space.owner);
            let send = format!("/conversations/{}/messages/research", space.log);
            let step = body(space.owner_agent);
            let post = |body| h.call("POST", &send, Some(&owner), Some(body));
            assert_eq!(
                h.call("POST", &send, Some(SERVICE_ROLE), Some(step.clone()))
                    .await?
                    .0,
                StatusCode::UNAUTHORIZED
            );
            assert_eq!(post(step.clone()).await?.0, StatusCode::FORBIDDEN);
            sql(
                &h.pool,
                "update conversations set visibility='private' where id=$1",
                &[&space.log],
            )
            .await?;
            assert_eq!(
                h.call(
                    "POST",
                    &send,
                    Some(&h.token(space.member)),
                    Some(body(space.member_agent))
                )
                .await?
                .0,
                StatusCode::FORBIDDEN
            );
            assert_eq!(
                post(body(space.member_agent)).await?.0,
                StatusCode::BAD_REQUEST
            );

            let (a, b) = tokio::join!(post(step.clone()), post(step.clone()));
            let (status, sent) = a?;
            assert_eq!(status, StatusCode::OK, "{sent}");
            let (status, replay) = b?;
            assert_eq!(status, StatusCode::OK, "{replay}");
            assert_eq!(replay["runId"], sent["runId"]);
            assert_eq!(
                post(body(space.member_agent)).await?.0,
                StatusCode::CONFLICT
            );
            let payload: Value = sql_one(
                &h.pool,
                "select payload from agent_jobs where conversation_id=$1",
                &[&space.log],
            )
            .await?;
            let meta = &payload["metadata"];
            assert_eq!(meta["agent"]["id"], json!(space.owner_agent));
            assert_eq!(meta["researchAgentId"], json!(space.owner_agent));
            let recorded: String = sql_one(
                &h.pool,
                "select metadata->>'execution_mode' from conversation_messages
                 where conversation_id=$1 and role='user'",
                &[&space.log],
            )
            .await?;
            assert_eq!(recorded, "plan_only");
            // Older runtimes must refuse this job before reaching an ordinary tool turn.
            assert_eq!(meta["execution_mode"], "plan_only");
            assert_eq!(payload["executionMode"], "shared_read");
            assert_eq!(meta["workspaceMode"], "shared_read");
            assert_eq!(meta["writeIntent"], false);
            assert_eq!(meta["writeScope"]["mode"], "read_only");
            assert_eq!(meta["agentRoutingPreflight"]["route"], "direct");
            assert!(meta.get("_controllerGoal").is_none());
            let leased = h.lease(space.runtime).await?;
            let token = leased["controller_token"]
                .as_str()
                .expect("scoped job token");
            assert_eq!(
                h.call("POST", &send, Some(token), Some(step.clone()))
                    .await?
                    .0,
                StatusCode::UNAUTHORIZED
            );
            let (status, _) = h
                .call(
                    "POST",
                    format!("/conversations/{}/messages", space.log),
                    Some(token),
                    Some(json!({"promptText":"Start another job","metadata":{"writeIntent":true}})),
                )
                .await?;
            assert_eq!(status, StatusCode::FORBIDDEN);
            let failure = Uuid::new_v4();
            sql(
                &h.pool,
                "insert into conversation_messages
                       (id, project_id, conversation_id, prompt_id, run_id, role, content)
                 select $2, project_id, conversation_id, prompt_id, run_id, 'assistant', 'Failed'
                   from agent_jobs where conversation_id=$1",
                &[&space.log, &failure],
            )
            .await?;
            let retry = json!({
                "promptText":step["promptText"],
                "metadata":{"retryOfMessageId":failure}
            });
            let (status, _) = h
                .call(
                    "POST",
                    format!("/conversations/{}/messages", space.log),
                    Some(&owner),
                    Some(retry),
                )
                .await?;
            assert_eq!(status, StatusCode::BAD_REQUEST);
            sql(
                &h.pool,
                "insert into conversation_participants (conversation_id, user_id, role, added_by)
                 values ($1, $2, 'member', $3)",
                &[&space.log, &space.member, &space.owner],
            )
            .await?;
            let mut next = step;
            next["clientMessageId"] = json!("step-2");
            assert_eq!(post(next).await?.0, StatusCode::FORBIDDEN);
            Ok(())
        })
        .await
    }

    #[tokio::test]
    async fn changed_profiles_cannot_move_generated_text_to_a_default_or_local_login(
    ) -> anyhow::Result<()> {
        with_space("research-recipient", false, |h| async move {
            let space = &h.space;
            let owner = h.token(space.owner);
            let send = format!("/conversations/{}/messages/research", space.log);
            sql(
                &h.pool,
                "update conversations set visibility='private' where id=$1",
                &[&space.log],
            )
            .await?;
            for provider in ["openai", "claude-code"] {
                sql(
                    &h.pool,
                    "update user_agents set credential_id=null, provider=$2 where id=$1",
                    &[&space.owner_agent, &provider],
                )
                .await?;
                let (status, response) = h
                    .call("POST", &send, Some(&owner), Some(body(space.owner_agent)))
                    .await?;
                assert_eq!(status, StatusCode::BAD_REQUEST, "{response}");
            }
            assert_eq!(
                sql_one::<i64>(
                    &h.pool,
                    "select count(*) from agent_jobs where conversation_id=$1",
                    &[&space.log]
                )
                .await?,
                0
            );
            Ok(())
        })
        .await
    }
}
