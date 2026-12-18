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
    use crate::tests::{sql, sql_one};
    use crate::tests_provider_space::{with_space, SERVICE_ROLE};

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
