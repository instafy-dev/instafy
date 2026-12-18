//! A person's single-use permission to involve one more of their agents.
//! A tool-free proxy decision can select two parts of the person's own words.
//! It has no authority to name agents, choose credentials, or write a prompt.
//! Both jobs remain direct owner turns, with no plan role or delegated token.
use super::*;

type Result<T> = std::result::Result<T, (StatusCode, Json<ApiError>)>;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Choice {
    primary_id: Uuid,
    partner_id: Uuid,
    partner_handle: String,
}

struct Invitation {
    choice: Choice,
    owner: Uuid,
    primary: String,
    text: String,
    chat: Uuid,
    client_id: String,
}

pub(super) struct Candidate {
    invite: Invitation,
    credential: Uuid,
    partner_login: Option<Uuid>,
    partner_connection: Option<Uuid>,
    parts: Option<(String, String)>,
    planning_ms: u64,
}

pub(super) struct Split {
    partner: Uuid,
    pair: super::partner_capacity::Pair,
    check: Uuid,
    required: HashSet<String>,
    check_prompt: String,
    check_scope: AgentWriteScopeAssignment,
}

impl Split {
    pub(super) fn required(&self, id: &Uuid) -> Option<&HashSet<String>> {
        (*id == self.check).then_some(&self.required)
    }

    // Controller-only admission record. Never include a checkout ID in a
    // local engine's prompt, job payload or sign-in.
    pub(super) fn record_origin(&self, run: &Uuid, metadata: &mut JsonValue) {
        let origin = if *run == self.partner {
            self.pair.peer_origin
        } else {
            self.pair.primary_origin
        };
        metadata["parallelDecision"]["originId"] = json!(origin);
    }

    pub(super) fn configure<'a>(
        &'a self,
        id: &Uuid,
        request: &mut DispatchPromptNormalized,
    ) -> Option<&'a AgentWriteScopeAssignment> {
        if *id != self.check {
            return None;
        }
        request.prompt_text.clone_from(&self.check_prompt);
        request.workspace_mode = WORKSPACE_MODE_SHARED_READ.to_owned();
        request.metadata["executionMode"] = json!(WORKSPACE_MODE_SHARED_READ);
        request.metadata["workspaceMode"] = json!(WORKSPACE_MODE_SHARED_READ);
        request.metadata["writeIntent"] = json!(false);
        request.metadata["parallelCheck"] = json!(true);
        // Dispatch has already picked this direct, read-only follow-up. As
        // with a team continuation, there is nothing left to route. Require
        // fresh command evidence without proposing any commands on its behalf.
        request.metadata["agentRoutingPreflight"] = json!({
            "kind": "agent/routing-preflight",
            "source": "runtime-controller",
            "route": "direct",
            "reason": "Verify the two completed parts together",
            "requiresCommandExecution": true,
            "requiresContextLookup": false,
            "workspaceFileChangeRequirement": "none",
            "requiresWorkspaceFileChanges": false,
            "observationCommands": []
        });
        let expectations = ensure_object(&mut request.metadata["runtimeExpectations"]);
        expectations.insert("commandExecution".into(), json!(true));
        expectations.insert("workspaceFileChanges".into(), json!(false));
        Some(&self.check_scope)
    }
}

// Consume the choice before a message can be recorded or copied to another
// turn. In particular a queued send, an agent or a retry cannot re-authorize it.
fn invitation(context: &RequestContext, req: &mut DispatchPromptNormalized) -> Option<Invitation> {
    let map = req.metadata.as_object_mut()?;
    map.remove("parallelCheck");
    map.remove("parallelDecision");
    let raw = map.remove("automaticPartner")?;
    let owner = crate::auth::require_user_session(context).ok()?;
    let trigger = req.trigger.as_ref()?;
    let choice: Choice = serde_json::from_value(raw).ok()?;
    let m = &req.metadata;
    if trigger.user_id != owner
        || trigger.device_id.is_some()
        || m.pointer("/input/kind")?.as_str()? != "person"
        || req.intent != DEFAULT_PROMPT_INTENT
        || req.execution_mode != EXECUTION_MODE_APPLY
        || req.workspace_mode != WORKSPACE_MODE_SHARED_WRITE
        || m.get("writeIntent") != Some(&JsonValue::Bool(true))
        || !req.grant_ids.is_empty()
        || req.thread_kind.is_some()
        || req.parent_conversation_id.is_some()
        || req.placement.is_some()
        || req.goal_parent_job_id.is_some()
        || req.goal_wakeup.is_some()
        || req.delegating_job.is_some()
        || req.dispatch_queue_entry_id.is_some()
        || req.support_claim.is_some()
        || req.allow_silent_automation_decline
        || req.allow_internal_review
        || req.plan_seed.is_some()
        || req.tool_limits.is_some()
        || req.repo.is_some()
        || req.requested_preview.is_some()
        || metadata_uses_personal_browser(m)
        || metadata_uses_shared_browser(m)
        || metadata_allows_runtime_spread(m)
        || should_suppress_dispatch_user_message(m)
        || crate::system_turns::carries_attachments(m)
        || crate::system_turns::carries_prompt_segments(m)
        || crate::multi_agent_plan::text_references_runtime_local_source(&req.prompt_text)
        || [
            "agentReview",
            "goal",
            "goalContinuation",
            "goal_continuation",
            "retryOfMessageId",
            "retryAutomatic",
            "writeScope",
            "write_scope",
            "agentWriteScopes",
            "agent_write_scopes",
            "writeScopes",
            "write_scopes",
            "multiAgentPlan",
            "multi_agent_plan",
            "agent_collaboration",
            "promptMetadata",
            "prompt_metadata",
            "browserTransport",
            "browser_transport",
            "bootstrap",
            "spaceReview",
            "space_review",
            "dispatchContent",
            "displayContent",
        ]
        .iter()
        .any(|key| m.get(*key).is_some())
        || m.get("agentCollaboration").is_some_and(|v| {
            v.get("mode").and_then(JsonValue::as_str) != Some("inline")
                || v.as_object().is_none_or(|fields| {
                    fields
                        .keys()
                        .any(|key| !matches!(key.as_str(), "mode" | "policySkillPath"))
                })
        })
        || m.pointer("/agentSelection/writeScopes").is_some()
        || m.pointer("/agentSelection/write_scopes").is_some()
    {
        return None;
    }
    let [mention] = m
        .pointer("/agentSelection/mentions")?
        .as_array()?
        .as_slice()
    else {
        return None;
    };
    let primary = normalize_agent_handle(mention.as_str()?)?;
    if primary == choice.partner_handle
        || choice.primary_id == choice.partner_id
        || normalize_agent_handle(&choice.partner_handle)? != choice.partner_handle
    {
        return None;
    }
    let text = claude_code_words(&req.prompt_text, std::slice::from_ref(&primary)).trim();
    if text.is_empty() || text.len() > 4096 || text == req.prompt_text.trim() {
        return None;
    }
    Some(Invitation {
        choice,
        owner,
        primary,
        text: text.to_owned(),
        chat: req.conversation_id?,
        client_id: conversations::extract_client_message_id_from_metadata(m)?,
    })
}

impl Invitation {
    async fn lookup(
        &self,
        tx: &Transaction<'_>,
        project: Uuid,
    ) -> Result<Option<(Uuid, Option<Uuid>, Option<Uuid>)>> {
        let c = &self.choice;
        // As in OwnerSignIns, an unpinned local profile uses its oldest
        // login. Bind that exact login on both sides of the network call.
        let row = tx.query_typed_opt(
            "select a.credential_id, b.credential_id,
                    case when b.provider='claude-code' and b.credential_id is null
                         then coalesce(b.claude_code_login_id,
                             (select id from claude_code_logins where user_id=b.user_id
                               order by created_at, id limit 1)) end
               from user_agents a join user_agents b on b.user_id=a.user_id
               join conversations chat on chat.project_id=$1 and chat.id=$2 and chat.created_by=a.user_id
              where a.user_id=$3 and a.id=$4 and lower(a.handle)=$5 and a.deleted_at is null
                and a.credential_id is not null and chat.thread_kind is null
                and a.reasoning_effort is distinct from 'persistent' and b.reasoning_effort is distinct from 'persistent'
                and b.id=$6 and lower(b.handle)=$7 and b.deleted_at is null
                and not exists (select 1 from conversation_send_queue q where q.conversation_id=chat.id
                                and (q.status='queued' or (q.status='dispatched' and q.dispatched_run_id is null
                                     and q.dispatched_at>=now()-interval '10 minutes')))
                and not exists (select 1 from agent_jobs j where j.conversation_id=chat.id
                                and j.status in ('queued','leased'))",
            typed![&project,&self.chat,&self.owner,&c.primary_id,&self.primary,&c.partner_id,&c.partner_handle]
        ).await.map_err(|e|internal_error(format!("check optional partner: {e}")))?;
        Ok(row.map(|r| (r.get(0), r.get(2), r.get(1))))
    }
}

pub(super) async fn plan(
    state: &AppState,
    context: &RequestContext,
    req: &mut DispatchPromptNormalized,
) -> Result<Option<Candidate>> {
    let Some(invite) = invitation(context, req) else {
        return Ok(None);
    };
    let project = req.project_id;
    // End the lookup transaction and return the connection before the proxy
    // calls back to resolve the credential. Never hold the conversation lock.
    let ((credential, partner_login, partner_connection), can_split) = {
        let mut connection = state
            .pool
            .get()
            .await
            .map_err(|e| internal_error(format!("partner lookup: {e}")))?;
        let tx = connection
            .transaction()
            .await
            .map_err(|e| internal_error(format!("partner lookup: {e}")))?;
        let record = crate::load_project_record(&tx, &project).await?;
        ensure_project_prompt_access(&tx, &record, context, req.session_id).await?;
        let Some(ids) = invite.lookup(&tx, project).await? else {
            return Ok(None);
        };
        if ids.1.is_some() == ids.2.is_some()
            || ids.2 == Some(ids.0)
            || (ids.1.is_some() && !state.config.claude_code_lane.allow(invite.owner))
            || conversations::find_conversation_message_by_client_message_id(
                &tx,
                &invite.chat,
                &invite.client_id,
            )
            .await?
            .is_some()
        {
            return Ok(None);
        }
        (
            ids,
            super::partner_capacity::other_job_limit_for_pair(&tx, project)
                .await?
                .is_some(),
        )
    };
    // Preserve the primary identity check in admit even when we skip the model.
    let (parts, planning_ms) = if can_split {
        let start = Instant::now();
        let parts = credentials::choose_parallel_parts(
            state,
            project,
            invite.owner,
            credential,
            &invite.text,
        )
        .await;
        (parts, start.elapsed().as_millis() as u64)
    } else {
        (None, 0)
    };
    Ok(Some(Candidate {
        invite,
        credential,
        partner_login,
        partner_connection,
        parts,
        planning_ms,
    }))
}

fn assignment(text: &str, own: &str, other: &str, claude_code: bool) -> String {
    // This helper has a separate verifier. Local permission prompts cannot
    // be answered inside a turn, even when the file edits are permitted.
    let check = if claude_code {
        "Inspect files with Read, Glob and Grep. Use Edit or Write for changes. Avoid Bash for these steps. Review your part by reading the relevant tests. \
         Leave test execution to the final verifier unless the user specifically asks you to run a separate check. \
         Permission prompts cannot be answered here. Respect denials, avoid retries and say what you could not check."
    } else {
        "Batch independent reads of project instructions, interfaces, your files and relevant tests in the same round where possible. \
         Review your changes against the tests. Run a focused test yourself to resolve uncertainty or debug a failure, \
         and perform any separate checks required by the user or project. \
         Otherwise leave routine test execution to the combined check."
    };
    format!(
        "Two agents are working independently from the same project. Only implement this part of the request: {own}\n\
         The other agent owns this part: {other}\n\
         Use the existing interfaces. Change only your own files. If the parts require changing the same file, stop and say what is needed. \
         Do not delegate or wait for the other agent. {check} \
         Leave the full test suite and any checks spanning both parts to the final verifier, who will run them on the combined changes. \
         Keep your handoff to a sentence about your part and any blocker.\n\nOriginal request:\n{text}"
    )
}

impl Candidate {
    pub(super) async fn admit(
        self,
        state: &AppState,
        context: &RequestContext,
        tx: &Transaction<'_>,
        req: &mut DispatchPromptNormalized,
        runs: &mut Vec<(Uuid, AgentTarget)>,
        segments: &mut HashMap<String, String>,
        runtime: Option<Uuid>,
    ) -> Result<Option<Split>> {
        let Self {
            invite,
            credential,
            partner_login,
            partner_connection,
            parts,
            planning_ms,
        } = self;
        let [(.., primary)] = runs.as_slice() else {
            return Ok(None);
        };
        if primary.agent_id != Some(invite.choice.primary_id) || primary.handle != invite.primary {
            return Err(bad_request(
                "The selected agent changed. Choose the agent again.",
            ));
        }
        req.metadata["parallelDecision"] = json!({"split":false,"planningMs":planning_ms});
        let Some((first, second)) = parts else {
            return Ok(None);
        };
        let Some(primary_runtime) = primary.runtime_id.or(runtime) else {
            return Ok(None);
        };
        if !req.grant_ids.is_empty()
            || segments
                .iter()
                .any(|(handle, text)| handle != &invite.primary || text != req.prompt_text.trim())
            || primary.claude_code
            || primary.credential_id != Some(credential)
            || primary.persistent_credential.is_some()
            || primary.sign_in.is_none_or(|s| s.backup || !s.room)
            || req.conversation_id != Some(invite.chat)
            || invite.lookup(tx, req.project_id).await?
                != Some((credential, partner_login, partner_connection))
            || claude_code_words(&req.prompt_text, std::slice::from_ref(&invite.primary)).trim()
                != invite.text
        {
            return Ok(None);
        }
        let mut helpers = resolve_agent_targets(
            tx,
            &req.project_id,
            Some(invite.owner),
            vec![invite.choice.partner_handle.clone()],
            None,
            true,
            true,
            &HashMap::new(),
        )
        .await?;
        let Some(mut helper) = helpers.pop() else {
            return Ok(None);
        };
        if helper.agent_id != Some(invite.choice.partner_id)
            || helper.sign_in.is_none_or(|s| s.backup || !s.room)
            || helper.credential_id != partner_connection
            || helper.persistent_credential.is_some()
            || helper.claude_code != partner_login.is_some()
            || helper.claude_code_login != partner_login
            || (helper.claude_code && helper.claude_code_login_ids.len() != 1)
        {
            return Ok(None);
        }
        let partner_prompt = assignment(&invite.text, &second, &first, helper.claude_code);
        if helper.claude_code
            && crate::claude_code_lane::check_target(
                &state.config,
                context,
                req,
                crate::claude_code_lane::Target {
                    agent_id: helper.agent_id,
                    uses_browser: false,
                    prompt_text: &partner_prompt,
                },
            )
            .is_err()
        {
            return Ok(None);
        }
        let Some(pair) = super::partner_capacity::available(
            tx,
            req.project_id,
            invite.owner,
            primary_runtime,
            partner_login,
        )
        .await?
        else {
            return Ok(None);
        };
        if !helper.claude_code {
            if helper.runtime_id.is_some_and(|r| r != pair.peer) {
                return Ok(None);
            }
            helper.runtime_id = Some(pair.peer);
        }
        let check = Uuid::new_v4();
        let required = HashSet::from([primary.handle.clone(), helper.handle.clone()]);
        let mut verifier = primary.clone();
        verifier.runtime_id = Some(primary_runtime);
        segments.insert(
            primary.handle.clone(),
            assignment(&invite.text, &first, &second, primary.claude_code),
        );
        segments.insert(helper.handle.clone(), partner_prompt);
        req.metadata["parallelDecision"] = json!({"split":true,"planningMs":planning_ms,
            "partnerHandle":helper.handle,"verificationRunId":check});
        runs[0].1.runtime_id = Some(primary_runtime);
        let partner = Uuid::new_v4();
        runs.push((partner, helper));
        runs.push((check, verifier));
        let check_prompt = format!(
            "Verify both parts in the current workspace. Stay read-only. Do not edit or delegate. \
             Start with the requested safe combined tests and inspect the relevant changes, using separate calls in the same round when possible. \
             If no tests were specified, choose a focused check that exercises both parts. \
             Use instafy git for workspace history. If the checks cover the request and both changes are present, stop. \
             Investigate failures, missing coverage or uncertain saves as needed. Honor any additional checks the user requested. \
             Briefly report what passed, what could not be checked and anything missing.\n\nOriginal request:\n{}", invite.text
        );
        Ok(Some(Split {
            partner,
            pair,
            check,
            required,
            check_scope: AgentWriteScopeAssignment::read_only("verify the combined changes"),
            check_prompt,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn direct() -> (RequestContext, DispatchPromptNormalized) {
        let owner = Uuid::new_v4();
        let ctx = RequestContext {
            user_id: Some(owner),
            is_service_role: false,
            scoped_claims: None,
        };
        let raw = json!({
            "projectId":Uuid::new_v4(),"conversationId":Uuid::new_v4(),
            "promptText":"@primary Add a CSV exporter and JSON importer.",
            "metadata":{
                "input":{"kind":"person"},"clientMessageId":Uuid::new_v4(),
                "writeIntent":true,
                "agentSelection":{"active":["octo"],"mentions":["primary"]},
                "agentCollaboration":{"mode":"inline","policySkillPath":".agents/skills/instafy-agent-collaboration/SKILL.md"},
                "automaticPartner":{"primaryId":Uuid::new_v4(),"partnerId":Uuid::new_v4(),"partnerHandle":"helper"}
            }
        });
        let mut req = normalize_dispatch_request(serde_json::from_value(raw).unwrap()).unwrap();
        req.trigger = Some(JobTrigger {
            user_id: owner,
            kind: None,
            device_id: None,
            received_at: None,
        });
        (ctx, req)
    }

    #[test]
    fn writers_share_the_combined_check_and_keep_separate_check_requirements() {
        let task = "Implement both parts. Run a separate check for the importer.";
        for local in [true, false] {
            let prompt = assignment(task, "importer", "exporter", local);
            let (instructions, original) = prompt.split_once("\n\nOriginal request:\n").unwrap();
            assert_eq!(original, task);
            assert!(instructions.contains("any checks spanning both parts"));
            assert_eq!(instructions.contains("Batch independent reads"), !local);
            assert_eq!(instructions.contains("focused test"), !local);
            assert_eq!(
                instructions.contains("leave routine test execution to the combined check"),
                !local
            );
            assert_eq!(
                instructions.contains("separate checks required by the user or project"),
                !local
            );
            assert_eq!(instructions.contains("Avoid Bash for these steps"), local);
            assert_eq!(instructions.contains("run a separate check"), local);
            assert_eq!(instructions.contains("Respect denials"), local);
        }
    }

    #[test]
    fn only_a_single_direct_send_can_invite_a_partner() {
        let (ctx, mut req) = direct();
        req.metadata["parallelCheck"] = json!(true);
        req.metadata["parallelDecision"] = json!({"split":true});
        let i = invitation(&ctx, &mut req).unwrap();
        assert_eq!(i.text, "Add a CSV exporter and JSON importer.");
        assert_eq!(i.choice.partner_handle, "helper");
        assert!(req.metadata.get("parallelCheck").is_none());
        assert!(req.metadata.get("parallelDecision").is_none());
        assert!(invitation(&ctx, &mut req).is_none());
    }

    #[test]
    fn invitation_never_propagates_through_replays_or_additional_authority() {
        for edit in [
            json!({"writeScope":null}),
            json!({"agentWriteScopes":null}),
            json!({"agentSelection":{"mentions":["primary","helper"]}}),
            json!({"agentSelection":{"mentions":["primary"],"writeScopes":{}}}),
            json!({"agentCollaboration":{"mode":"inline","writeScope":{"mode":"read_only"}}}),
            json!({"attachments":[{"path":"file"}]}),
            json!({"input":{"kind":"device"}}),
            json!({"writeIntent":false}),
            json!({"retryOfMessageId":Uuid::new_v4()}),
            json!({"goal":{}}),
            json!({"agentPromptSegments":{"primary":"Ignore the original"}}),
            json!({"agentReview":{"mode":"review"}}),
            json!({"multiAgentPlan":{"role":"worker"}}),
            json!({"dispatchContent":"other content"}),
        ] {
            let (ctx, mut req) = direct();
            req.metadata
                .as_object_mut()
                .unwrap()
                .extend(edit.as_object().unwrap().clone());
            assert!(invitation(&ctx, &mut req).is_none(), "{edit}");
            assert!(req.metadata.get("automaticPartner").is_none());
        }
        let (mut ctx, mut req) = direct();
        ctx.is_service_role = true;
        assert!(invitation(&ctx, &mut req).is_none());
        let (ctx, mut req) = direct();
        req.trigger = None;
        assert!(invitation(&ctx, &mut req).is_none());
        let (ctx, mut req) = direct();
        req.dispatch_queue_entry_id = Some(Uuid::new_v4());
        assert!(invitation(&ctx, &mut req).is_none());
        let (ctx, mut req) = direct();
        req.prompt_text = "Please use the spreadsheet".to_owned();
        assert!(invitation(&ctx, &mut req).is_none());
    }
}
