//! A goal outlives the browser and an individual agent job. Skills still decide
//! what useful work remains; this module owns delivery, admission and recovery.
mod policy;
mod request;
use request::{continuation_metadata, source_requires_explicit_resume};
pub(crate) mod state;
#[cfg(test)]
mod teammate_tests;
#[cfg(test)]
mod tests;

use axum::{http::StatusCode, Json};
use chrono::Utc;
use serde_json::{json, Value};
use tokio_postgres::{types::Json as PgJson, Transaction};
use uuid::Uuid;

use crate::typed_sql::typed;
use crate::{
    auth::RequestContext,
    conversations::ConversationRecord,
    dispatch::{DispatchPromptNormalized, DispatchPromptRequest},
    internal_error, ApiError, AppState,
};
use policy::{ContinuationDecision, GoalStatus, RunEvidence};

type Error = (StatusCode, Json<ApiError>);

pub(crate) fn conflict(message: &str) -> Error {
    (StatusCode::CONFLICT, Json(ApiError::new(message)))
}

pub(crate) fn strip_job_claims(metadata: &mut Value) {
    if let Some(map) = metadata.as_object_mut() {
        map.remove("_controllerGoal");
    }
}

pub(crate) fn is_legacy_automatic_continuation(metadata: &Value) -> bool {
    let continuation = metadata
        .get("goalContinuation")
        .or_else(|| metadata.get("goal_continuation"));
    continuation.is_some_and(|value| value.get("triggerRunId").is_some())
}

fn revision(metadata: &Value) -> Option<Uuid> {
    metadata
        .pointer("/_goalController/revision")?
        .as_str()?
        .parse()
        .ok()
}

fn goal(metadata: &Value) -> Option<policy::Goal> {
    policy::normalize_goal(
        metadata
            .get("instafyGoal")
            .or_else(|| metadata.get("instafy_goal"))?,
        &Utc::now().to_rfc3339(),
    )
}

/// Leaves the goal out of a request, wherever the runtime reads it
/// (active_goal_metadata), a client's stale snapshot included.
fn leave_out_goal(metadata: &mut Value) {
    let Some(map) = metadata.as_object_mut() else {
        return;
    };
    for key in [
        "goal",
        "goalContinuation",
        "goal_continuation",
        "_controllerGoal",
    ] {
        map.remove(key);
    }
    for key in ["prompt_metadata", "promptMetadata", "promptMeta"] {
        if let Some(nested) = map.get_mut(key).and_then(Value::as_object_mut) {
            nested.remove("goal");
        }
    }
}

/// Called after idempotent message lookup, under both the conversation row lock
/// and the dispatch fence, before any prompt/run/job is inserted.
///
/// `for_people`: the message is for the people in the chat, so its turn only
/// asks its sender's agents whether to join in
/// (docs/Group-Conversation-Participation.md).
pub(crate) async fn bind_dispatch(
    tx: &Transaction<'_>,
    context: &RequestContext,
    conversation: &ConversationRecord,
    request: &mut DispatchPromptNormalized,
    for_people: bool,
) -> Result<(), Error> {
    let Some(owner) = context.user_id else {
        return Ok(());
    };
    let row = tx.query_typed_one("select coalesce(metadata, '{}'::jsonb) as metadata from conversations where id=$1 for update", typed![&conversation.id])
        .await.map_err(|e| internal_error(format!("load goal admission: {e}")))?;
    let mut metadata = row.get::<_, PgJson<Value>>("metadata").0;
    let current_revision = revision(&metadata);
    let binding = if let Some((source_job_id, claim_token)) = request.goal_wakeup {
        let row = tx.query_opt("select goal_revision, owner_user_id from conversation_goal_continuations where source_job_id=$1 and conversation_id=$2 and claim_token=$3 and status='claimed' and locked_until>now() for update", &[&source_job_id, &conversation.id, &claim_token])
            .await.map_err(|e| internal_error(format!("check goal wakeup: {e}")))?;
        let Some(row) = row else {
            return Err(conflict("Goal continuation claim is no longer current."));
        };
        let expected: Uuid = row.get("goal_revision");
        if current_revision != Some(expected)
            || row.get::<_, Uuid>("owner_user_id") != owner
            || !goal(&metadata).is_some_and(|g| g.status == GoalStatus::Active)
        {
            return Err(conflict(
                "The goal changed before its continuation started.",
            ));
        }
        if !is_current_source(tx, conversation.id, source_job_id, expected).await? {
            return Err(conflict("A newer goal turn superseded this continuation."));
        }
        ensure_idle(tx, conversation.id, source_job_id).await?;
        json!({"revision": expected, "ownerUserId": owner})
    } else if let Some(parent_job_id) = request.goal_parent_job_id {
        // This private field is only set by the final team-checkpoint dispatcher.
        let row = tx.query_opt("select j.payload, p.user_id from agent_jobs j join prompts p on p.id=j.prompt_id where j.id=$1 and j.conversation_id=$2", &[&parent_job_id, &conversation.id])
            .await.map_err(|e| internal_error(format!("load team goal binding: {e}")))?;
        let Some(row) = row else {
            return Ok(());
        };
        let payload = row.get::<_, PgJson<Value>>("payload").0;
        let Some(binding) = payload.pointer("/metadata/_controllerGoal") else {
            return Ok(());
        };
        if row.get::<_, Option<Uuid>>("user_id") != Some(owner)
            || binding
                .get("revision")
                .and_then(Value::as_str)
                .and_then(|s| s.parse().ok())
                != current_revision
        {
            return Ok(());
        }
        let mut binding = binding.clone();
        binding["userTurn"] = json!(false);
        if binding.get("rootJobId").is_none() {
            binding["rootJobId"] = json!(parent_job_id);
        }
        binding
    } else {
        // Access in a person's name is not a new instruction from them. Only
        // authenticated ingress stamps a trigger; internal dispatches (including
        // browser hand-backs) may synthesize the same access context. Checked
        // system turns sent by a client are also continuations, not fresh goal
        // instructions. Dispatch verifies these stamps before calling us.
        if context.is_service_role
            || context.scoped_claims.is_some()
            || request.delegating_job.is_some()
            || !request
                .trigger
                .as_ref()
                .is_some_and(|trigger| trigger.user_id == owner)
            || crate::system_turns::system_turn_of(&json!({"metadata": request.metadata})).is_some()
        {
            return Ok(());
        }
        // A memory command (including a request for usage) is no instruction
        // for the active goal. Keep its revision and any pending wakeup.
        if runtime_contracts::learn_command_args(&request.prompt_text).is_some() {
            leave_out_goal(&mut request.metadata);
            return Ok(());
        }
        // Nor is what people say to each other: the goal stays with the turn
        // that works on it, and with that turn's person. An agent that joins
        // in and changes the goal takes it over then
        // (state::load_bound_goal), unless `takesOver` is out of date.
        if for_people {
            leave_out_goal(&mut request.metadata);
            request.metadata["_controllerGoal"] = json!({
                "revision": Uuid::new_v4(),
                "ownerUserId": owner,
                "userTurn": true,
                "takesOver": current_revision,
            });
            return Ok(());
        }
        state::require_goal_command_snapshot(&request.metadata, Some(&metadata))?;
        // A newer user turn supersedes every older automatic wakeup, even when
        // the goal's text did not change. Late agent messages cannot undo it.
        let next_revision = Uuid::new_v4();
        metadata["_goalController"] = json!({"revision":next_revision,"ownerUserId":owner});
        tx.execute_typed(
            "update conversations set metadata=$2::jsonb where id=$1",
            typed![&conversation.id, &PgJson(&metadata)],
        )
        .await
        .map_err(|e| internal_error(format!("bind goal revision: {e}")))?;
        json!({"revision":next_revision,"ownerUserId":owner,"userTurn":true})
    };
    request.metadata["_controllerGoal"] = binding;
    // The persisted goal, not a stale client's goal snapshot, governs this turn.
    if let Some(goal) = goal(&metadata) {
        request.metadata["goal"] = serde_json::to_value(goal).expect("goal serializes");
    } else if let Some(map) = request.metadata.as_object_mut() {
        map.remove("goal");
    }
    Ok(())
}

async fn is_current_source(
    tx: &Transaction<'_>,
    conversation_id: Uuid,
    source_job_id: Uuid,
    revision: Uuid,
) -> Result<bool, Error> {
    // Several selected agents may finish the same user turn. Only one source
    // may wake it; a subsequently admitted turn supersedes all older sources.
    let row = tx.query_one("select not exists(select 1 from agent_jobs newer join agent_jobs source on source.id=$2 where newer.conversation_id=$1 and newer.payload#>>'{metadata,_controllerGoal,revision}'=$3 and (newer.created_at,newer.id)>(source.created_at,source.id)) as current", &[&conversation_id,&source_job_id,&revision.to_string()])
        .await.map_err(|e|internal_error(format!("check current goal source: {e}")))?;
    Ok(row.get("current"))
}

async fn ensure_idle(
    tx: &Transaction<'_>,
    conversation_id: Uuid,
    source_job_id: Uuid,
) -> Result<(), Error> {
    // A teammate's local-engine turn that still waits for their own computer,
    // possibly for days, holds up no one else's goal (crate::claude_code_lane):
    // only a waiting turn of the goal's own person does.
    let row=tx.query_one("select exists(select 1 from agent_jobs j where j.conversation_id=$1 and j.status in ('queued','leased') and not (j.engine is not null and j.status='queued' and j.lease_attempts=0 and (j.payload->>'user_id') is distinct from (select s.payload->>'user_id' from agent_jobs s where s.id=$2))) or exists(select 1 from agent_user_input_requests where conversation_id=$1 and status in ('pending','answered')) or exists(select 1 from conversation_send_queue where conversation_id=$1 and ((status='queued' and not (user_id::text is distinct from (select s.payload->>'user_id' from agent_jobs s where s.id=$2) and exists(select 1 from agent_jobs waiting where waiting.conversation_id=conversation_send_queue.conversation_id and waiting.engine is not null and waiting.status='queued' and waiting.lease_attempts=0 and (waiting.payload->>'user_id')=conversation_send_queue.user_id::text))) or (status='dispatched' and dispatched_run_id is null and dispatched_at>=now()-interval '10 minutes'))) as busy", &[&conversation_id, &source_job_id])
        .await.map_err(|e| internal_error(format!("check goal conversation availability: {e}")))?;
    if row.get::<_, bool>("busy") {
        return Err(conflict("The conversation has work or user input waiting."));
    }
    // A final team checkpoint replaces the planner's completed job as the
    // continuation source. Never race its workers or its checkpoint dispatcher.
    let row = tx
        .query_one(
            "select planning_receipt_state is not null as delegated from agent_jobs where id=$1",
            &[&source_job_id],
        )
        .await
        .map_err(|e| internal_error(format!("check goal team handoff: {e}")))?;
    if row.get::<_, bool>("delegated") {
        return Err(conflict(
            "The goal is waiting for its team's final checkpoint.",
        ));
    }
    // A team whose workers ended is still owed its final lead until the
    // settlement or the lost-handoff recovery queues it; the summary comes
    // before the goal's next turn, which would otherwise move past it.
    if crate::runtime::conversation_owes_final_lead(tx, conversation_id)
        .await
        .map_err(|e| internal_error(format!("check goal team lead: {e}")))?
    {
        return Err(conflict(
            "The goal is waiting for its team's final checkpoint.",
        ));
    }
    Ok(())
}

#[derive(Debug)]
pub(crate) struct Wakeup {
    pub(crate) source_job_id: Uuid,
    pub(crate) conversation_id: Uuid,
    pub(crate) goal_revision: Uuid,
    pub(crate) owner_user_id: Uuid,
    pub(crate) attempts: i32,
    pub(crate) claim_token: Uuid,
}

/// Whether a goal's next step after `source_job_id`, in `conversation_id`,
/// may run on its owner `owner`'s Claude Code (docs/Local-Engine-Turns.md
/// 11.5, 11.20). Its prompt carries the goal's objective and checkpoint and
/// the replies of the goal's last runs ([`policy::quoted_runs`]), so it may
/// only when all of those are `owner`'s own: the turn it continues ran on
/// their Claude Code, a lane job of theirs; the goal holds their own words,
/// their own save wrote it last, not a teammate's or an agent's job's, and a
/// goal no save of theirs is recorded for holds none
/// (`state::holds_owners_words`); and every run the prompt quotes was a lane
/// job of theirs too. An agent's job reads what teammates wrote in the chat,
/// and a teammate's words are theirs, so neither reaches Claude Code this way,
/// as an agent's job's never does through an automation it made. Otherwise
/// dispatch passes over Claude Code for the step
/// (crate::sign_in_room::LoginUse::forbidden).
pub(crate) async fn step_may_run_on_claude_code(
    tx: &Transaction<'_>,
    conversation_id: Uuid,
    source_job_id: Uuid,
    owner: Uuid,
) -> Result<bool, Error> {
    let row = tx
        .query_typed_one(
            "select coalesce(
                        (select j.engine = 'claude-code' from agent_jobs j
                          where j.id = $2 and j.conversation_id = $1),
                        false
                    ) as source_on_claude_code,
                    (select coalesce(c.metadata, '{}'::jsonb) from conversations c
                      where c.id = $1) as metadata",
            typed![&conversation_id, &source_job_id],
        )
        .await
        .map_err(|e| internal_error(format!("check where a goal's step may run: {e}")))?;
    let metadata = row
        .get::<_, Option<PgJson<Value>>>("metadata")
        .map(|metadata| metadata.0)
        .unwrap_or(Value::Null);
    if !row.get::<_, bool>("source_on_claude_code") || !state::holds_owners_words(&metadata, owner)
    {
        return Ok(false);
    }
    let (Some(goal), Some(revision)) = (goal(&metadata), revision(&metadata)) else {
        return Ok(false);
    };
    let recent = goal_evidence(tx, conversation_id, &goal.id, revision, owner).await?;
    Ok(policy::quoted_runs(&recent)
        .iter()
        .all(|run| run.on_owners_claude_code))
}

/// The completed runs of the goal `goal_id`, or bound to its `revision`, in
/// `conversation_id`, oldest first, at most the last 101, as its next step
/// reads them: each one's reply, whether it showed tool or file activity, its
/// step's turn number, and whether it was a lane job of `owner`'s, the
/// person whose message started it.
async fn goal_evidence(
    tx: &Transaction<'_>,
    conversation_id: Uuid,
    goal_id: &str,
    revision: Uuid,
    owner: Uuid,
) -> Result<Vec<RunEvidence>, Error> {
    let rows=tx.query("select j.payload,j.run_id,(select m.content from conversation_messages m where m.run_id=j.run_id and m.role='assistant' and coalesce(m.metadata->>'messageType','') not in ('goal_update','token_usage','reasoning','status','command_execution','mcp_tool_call','error','runtime_alert') order by m.created_at desc limit 1) as reply, exists(select 1 from conversation_messages m where m.run_id=j.run_id and (m.metadata->>'messageType' in ('command_execution','mcp_tool_call','file_change') or m.metadata->>'kind' in ('command_execution','mcp_tool_call','file_change'))) as activity, coalesce(j.engine='claude-code' and (select p.user_id from prompts p where p.id=j.prompt_id)=$4, false) as on_owners_claude_code from agent_jobs j where j.conversation_id=$1 and (j.payload#>>'{metadata,goal,id}'=$2 or j.payload#>>'{metadata,_controllerGoal,revision}'=$3) and j.status='completed' and j.planning_receipt_state is null order by j.created_at desc,j.id desc limit 101", &[&conversation_id,&goal_id,&revision.to_string(),&owner])
        .await.map_err(|e|internal_error(format!("load goal evidence: {e}")))?;
    Ok(rows
        .iter()
        .rev()
        .map(|r| {
            let p = r.get::<_, PgJson<Value>>("payload").0;
            RunEvidence {
                assistant_text: r.get("reply"),
                has_activity: r.get("activity"),
                turn: p
                    .pointer("/metadata/goalContinuation/turn")
                    .and_then(Value::as_u64)
                    .and_then(|v| v.try_into().ok()),
                on_owners_claude_code: r.get("on_owners_claude_code"),
            }
        })
        .collect())
}

/// The queued job and the wakeup result commit together. Losing the HTTP result
/// or dying immediately after commit cannot leave an uncertain second send.
pub(crate) async fn record_dispatch(
    tx: &Transaction<'_>,
    wakeup: Option<(Uuid, Uuid)>,
    run_id: Uuid,
) -> Result<(), Error> {
    if let Some((source, claim)) = wakeup {
        tx.execute("update conversation_goal_continuations set status='dispatched',run_id=$3,locked_until=null,claim_token=null,updated_at=now() where source_job_id=$1 and claim_token=$2 and status='claimed'", &[&source,&claim,&run_id])
            .await.map_err(|e|internal_error(format!("record goal dispatch: {e}")))?;
    }
    Ok(())
}

pub(crate) async fn claim_due(tx: &Transaction<'_>) -> Result<Option<Wakeup>, Error> {
    claim(tx, "select source_job_id from conversation_goal_continuations where $2::uuid is null and ((status='pending' and next_attempt_at<=now()) or (status='claimed' and locked_until<=now())) order by next_attempt_at,source_job_id for update skip locked limit 1", None).await
}

/// The wakeup that the end of the turn `job` lets run now: its own, or its
/// chat's when that one only waited for the chat to be idle (`ensure_idle`),
/// which needn't wait out its 30 seconds then.
async fn claim_after(tx: &Transaction<'_>, job: Uuid) -> Result<Option<Wakeup>, Error> {
    claim(tx, "select w.source_job_id from conversation_goal_continuations w join agent_jobs ended on ended.id=$2 and ended.conversation_id=w.conversation_id where w.status='pending' and (w.source_job_id=ended.id or w.attempts=0) order by w.source_job_id=ended.id desc,w.created_at desc for update of w skip locked limit 1", Some(job)).await
}

async fn claim(
    tx: &Transaction<'_>,
    candidate: &str,
    ended: Option<Uuid>,
) -> Result<Option<Wakeup>, Error> {
    let token = Uuid::new_v4();
    let row=tx.query_opt(&format!("with candidate as ({candidate}) update conversation_goal_continuations w set status='claimed',claim_token=$1,locked_until=now()+interval '5 minutes',updated_at=now() from candidate c where w.source_job_id=c.source_job_id returning w.*"), &[&token,&ended])
        .await.map_err(|e| internal_error(format!("claim goal continuation: {e}")))?;
    Ok(row.map(|r| Wakeup {
        source_job_id: r.get("source_job_id"),
        conversation_id: r.get("conversation_id"),
        goal_revision: r.get("goal_revision"),
        owner_user_id: r.get("owner_user_id"),
        attempts: r.get("attempts"),
        claim_token: token,
    }))
}

/// Normal completions wake promptly; the periodic sweep is crash recovery.
pub(crate) fn wake_after_completion(app: AppState, ended: Uuid) {
    tokio::spawn(async move {
        let result = async {
            let mut conn = app
                .pool
                .get()
                .await
                .map_err(|e| internal_error(format!("goal wake connection: {e}")))?;
            let tx = conn
                .transaction()
                .await
                .map_err(|e| internal_error(format!("goal wake transaction: {e}")))?;
            let wake = claim_after(&tx, ended).await?;
            tx.commit()
                .await
                .map_err(|e| internal_error(format!("commit goal wake: {e}")))?;
            drop(conn);
            if let Some(wake) = wake {
                process_wakeup(&app, &wake).await?;
            }
            Ok::<_, Error>(())
        }
        .await;
        if let Err(error) = result {
            tracing::warn!(ended_job_id=%ended,error=%error.1.0.message,"goal continuation wake failed; recovery will retry");
        }
    });
}

pub(crate) fn spawn_scheduler(app: AppState) {
    tokio::spawn(async move {
        let mut ticks =
            crate::background_loops::staggered_interval(crate::background_loops::GOAL_CONTINUATION);
        ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticks.tick().await;
            if let Err(error) = sweep(&app).await {
                tracing::warn!(error=%error.1.0.message,"goal continuation recovery failed");
            }
        }
    });
}

async fn sweep(app: &AppState) -> Result<(), Error> {
    // Covers non-agent terminal paths (cancellation/expiry) and a process dying
    // between settlement and an immediate wake. Only newly bound jobs qualify.
    let mut conn = app
        .pool
        .get()
        .await
        .map_err(|e| internal_error(format!("goal recovery connection: {e}")))?;
    let tx = conn
        .transaction()
        .await
        .map_err(|e| internal_error(format!("goal recovery transaction: {e}")))?;
    let rows=tx.query("select j.id,j.payload,j.conversation_id,j.outcome,j.status from agent_jobs j join conversations c on c.id=j.conversation_id where j.status not in ('queued','leased') and j.payload#>>'{metadata,_controllerGoal,revision}'=c.metadata#>>'{_goalController,revision}' and c.metadata#>>'{instafyGoal,status}'='active' and (j.planning_receipt_state is null or j.status<>'completed') and not exists(select 1 from conversation_goal_continuations w where w.source_job_id=j.id) order by j.completed_at limit 16", &[])
        .await.map_err(|e|internal_error(format!("recover settled goals: {e}")))?;
    let mut updates = Vec::new();
    for row in rows {
        let outcome: Option<String> = row.get("outcome");
        let status: String = row.get("status");
        let fallback = if status == "completed" {
            "succeeded"
        } else if status == "canceled" {
            "canceled"
        } else if status == "expired" {
            "expired"
        } else {
            "failed"
        };
        if let Some(updated) = state::settle_job(
            &tx,
            row.get("id"),
            &row.get::<_, PgJson<Value>>("payload").0,
            row.get("conversation_id"),
            outcome.as_deref().unwrap_or(fallback),
            false,
        )
        .await?
        {
            updates.push(updated);
        }
    }
    tx.commit()
        .await
        .map_err(|e| internal_error(format!("commit recovered goals: {e}")))?;
    drop(conn);
    for update in updates {
        state::publish_update(app, &update);
    }
    // One tick does bounded work, and never holds a pool slot across dispatch.
    for _ in 0..8 {
        let mut conn = app
            .pool
            .get()
            .await
            .map_err(|e| internal_error(format!("goal claim connection: {e}")))?;
        let tx = conn
            .transaction()
            .await
            .map_err(|e| internal_error(format!("goal claim transaction: {e}")))?;
        let wake = claim_due(&tx).await?;
        tx.commit()
            .await
            .map_err(|e| internal_error(format!("commit goal claim: {e}")))?;
        drop(conn);
        let Some(wake) = wake else {
            break;
        };
        process_wakeup(app, &wake).await?;
    }
    Ok(())
}

async fn process_wakeup(app: &AppState, wake: &Wakeup) -> Result<(), Error> {
    let prepared = prepare_request(app, wake).await?;
    let Some(value) = prepared else {
        return Ok(());
    };
    let payload: DispatchPromptRequest = serde_json::from_value(value)
        .map_err(|e| internal_error(format!("decode goal dispatch: {e}")))?;
    let mut request = crate::dispatch::normalize_dispatch_request(payload)?;
    request.goal_wakeup = Some((wake.source_job_id, wake.claim_token));
    request.expected_lane_idle = true;
    let context = RequestContext {
        user_id: Some(wake.owner_user_id),
        is_service_role: false,
        scoped_claims: None,
    };
    let result = crate::dispatch::process_dispatch_prompt(app, &context, request).await;
    let (status, run_id, error, failed_attempt) = match result {
        Ok(response) if response.run_id.is_some() => ("dispatched", response.run_id, None, false),
        Ok(_) => (
            "blocked",
            None,
            Some(
                "Goal continuation could not start under the current conversation permissions."
                    .to_string(),
            ),
            false,
        ),
        Err((StatusCode::CONFLICT, _)) => ("pending", None, None, false),
        Err((status, Json(error))) => {
            let retry = status.is_server_error() && wake.attempts < 2;
            (
                if retry { "pending" } else { "blocked" },
                None,
                Some(error.message),
                true,
            )
        }
    };
    let mut conn = app
        .pool
        .get()
        .await
        .map_err(|e| internal_error(format!("finish goal connection: {e}")))?;
    let tx = conn
        .transaction()
        .await
        .map_err(|e| internal_error(format!("finish goal transaction: {e}")))?;
    // Match dispatch/metadata-update lock order: conversation before wakeup.
    tx.query_opt(
        "select id from conversations where id=$1 for update",
        &[&wake.conversation_id],
    )
    .await
    .map_err(|e| internal_error(format!("lock goal settlement: {e}")))?;
    let changed=tx.execute("update conversation_goal_continuations set status=$3,run_id=$4,error=$5,attempts=attempts+$6,next_attempt_at=now()+interval '30 seconds',locked_until=null,claim_token=null,updated_at=now() where source_job_id=$1 and claim_token=$2 and status='claimed'", &[&wake.source_job_id,&wake.claim_token,&status,&run_id,&error,&i32::from(failed_attempt)])
        .await.map_err(|e|internal_error(format!("finish goal wakeup: {e}")))?;
    let update = if changed > 0 && status == "blocked" {
        block_goal(
            &tx,
            wake,
            error
                .as_deref()
                .unwrap_or("Goal continuation could not start."),
        )
        .await?
    } else {
        None
    };
    tx.commit()
        .await
        .map_err(|e| internal_error(format!("commit goal wakeup: {e}")))?;
    drop(conn);
    if let Some(update) = update {
        state::publish_update(app, &update);
    }
    Ok(())
}

async fn block_goal(
    tx: &Transaction<'_>,
    wake: &Wakeup,
    reason: &str,
) -> Result<Option<ConversationRecord>, Error> {
    let row=tx.query_one("select coalesce(metadata,'{}'::jsonb) as metadata from conversations where id=$1 for update", &[&wake.conversation_id])
        .await.map_err(|e|internal_error(format!("load blocked goal: {e}")))?;
    let mut metadata = row.get::<_, PgJson<Value>>("metadata").0;
    let Some(mut goal) = goal(&metadata) else {
        return Ok(None);
    };
    if revision(&metadata) != Some(wake.goal_revision) || goal.status != GoalStatus::Active {
        return Ok(None);
    }
    goal.status = GoalStatus::Blocked;
    goal.progress_summary = Some(reason.into());
    goal.updated_at = Utc::now().to_rfc3339();
    metadata["instafyGoal"] = serde_json::to_value(goal).expect("goal serializes");
    tx.execute(
        "update conversations set metadata=$2::jsonb,updated_at=now() where id=$1",
        &[&wake.conversation_id, &PgJson(metadata)],
    )
    .await
    .map_err(|e| internal_error(format!("block goal: {e}")))?;
    crate::conversations::load_conversation_record(tx, &wake.conversation_id)
        .await
        .map(Some)
}

async fn prepare_request(app: &AppState, wake: &Wakeup) -> Result<Option<Value>, Error> {
    let mut conn = app
        .pool
        .get()
        .await
        .map_err(|e| internal_error(format!("prepare goal connection: {e}")))?;
    let tx = conn
        .transaction()
        .await
        .map_err(|e| internal_error(format!("prepare goal transaction: {e}")))?;
    // Lock conversation first, like normal dispatch and explicit goal edits.
    let row=tx.query_opt("select coalesce(metadata,'{}'::jsonb) as metadata from conversations where id=$1 for update", &[&wake.conversation_id])
        .await.map_err(|e|internal_error(format!("load continuation goal: {e}")))?;
    let Some(row) = row else {
        return Ok(None);
    };
    let metadata = row.get::<_, PgJson<Value>>("metadata").0;
    let row=tx.query_opt("select w.request,j.payload,j.project_id,j.session_id,j.run_id,j.target_runtime_id,j.planning_receipt_state from conversation_goal_continuations w join agent_jobs j on j.id=w.source_job_id where w.source_job_id=$1 and w.claim_token=$2 and w.status='claimed' for update of w", &[&wake.source_job_id,&wake.claim_token])
        .await.map_err(|e|internal_error(format!("load goal source: {e}")))?;
    let Some(row) = row else {
        return Ok(None);
    };
    let active = goal(&metadata).filter(|g| g.status == GoalStatus::Active);
    if revision(&metadata) != Some(wake.goal_revision)
        || active.is_none()
        || !is_current_source(
            &tx,
            wake.conversation_id,
            wake.source_job_id,
            wake.goal_revision,
        )
        .await?
    {
        tx.execute("update conversation_goal_continuations set status='canceled',locked_until=null,claim_token=null,updated_at=now() where source_job_id=$1 and claim_token=$2", &[&wake.source_job_id,&wake.claim_token]).await.map_err(|e|internal_error(format!("cancel stale goal wakeup: {e}")))?;
        tx.commit()
            .await
            .map_err(|e| internal_error(format!("commit stale goal wakeup: {e}")))?;
        return Ok(None);
    }
    let goal = active.expect("active goal checked");
    // Preserve the exact prompt across an uncertain dispatch outcome. Its
    // stable clientMessageId lets ordinary dispatch return an already-made run.
    if let Some(request) = row.get::<_, Option<PgJson<Value>>>("request") {
        return Ok(Some(request.0));
    }
    if let Err(error) = ensure_idle(&tx, wake.conversation_id, wake.source_job_id).await {
        if error.0 != StatusCode::CONFLICT {
            return Err(error);
        }
        tx.execute("update conversation_goal_continuations set status='pending',next_attempt_at=now()+interval '30 seconds',locked_until=null,claim_token=null where source_job_id=$1 and claim_token=$2", &[&wake.source_job_id,&wake.claim_token]).await.map_err(|e|internal_error(format!("defer busy goal: {e}")))?;
        tx.commit()
            .await
            .map_err(|e| internal_error(format!("commit deferred goal: {e}")))?;
        return Ok(None);
    }
    let recent = goal_evidence(
        &tx,
        wake.conversation_id,
        &goal.id,
        wake.goal_revision,
        wake.owner_user_id,
    )
    .await?;
    let count=tx.query_one("select coalesce(max(case when jsonb_typeof(j.payload#>'{metadata,goalContinuation,turn}')='number' then greatest(0,least(100,(j.payload#>>'{metadata,goalContinuation,turn}')::numeric))::bigint else 0 end),0)::bigint as count from agent_jobs j where j.conversation_id=$1 and (j.payload#>>'{metadata,goal,id}'=$2 or j.payload#>>'{metadata,_controllerGoal,revision}'=$3::text)", &[&wake.conversation_id,&goal.id,&wake.goal_revision.to_string()])
        .await.map_err(|e|internal_error(format!("count goal turns: {e}")))?.get::<_,i64>("count").max(0) as u32;
    let (next_turn, warning) = match policy::decide_continuation(&goal, count, &recent) {
        ContinuationDecision::Continue { next_turn, warning } => (next_turn, warning),
        ContinuationDecision::Stop { summary, .. } => {
            let update = block_goal(&tx, wake, summary).await?;
            tx.execute("update conversation_goal_continuations set status='blocked',error=$2,claim_token=null,locked_until=null where source_job_id=$1", &[&wake.source_job_id,&summary]).await.map_err(|e|internal_error(format!("stop goal wakeup: {e}")))?;
            tx.commit()
                .await
                .map_err(|e| internal_error(format!("commit goal stop: {e}")))?;
            drop(conn);
            if let Some(update) = update {
                state::publish_update(app, &update);
            }
            return Ok(None);
        }
    };
    let source = row.get::<_, PgJson<Value>>("payload").0;
    let (settings, runtime_id) = if let Some(root) = source
        .pointer("/metadata/_controllerGoal/rootJobId")
        .and_then(Value::as_str)
        .and_then(|v| v.parse::<Uuid>().ok())
    {
        let root=tx.query_one("select payload,target_runtime_id from agent_jobs where id=$1 and conversation_id=$2", &[&root,&wake.conversation_id]).await.map_err(|e|internal_error(format!("load original goal settings: {e}")))?;
        (
            root.get::<_, PgJson<Value>>("payload").0,
            root.get::<_, Option<Uuid>>("target_runtime_id"),
        )
    } else {
        (source, row.get::<_, Option<Uuid>>("target_runtime_id"))
    };
    if source_requires_explicit_resume(&settings["metadata"]) {
        let reason = "This goal needs browser control. Resume it from the browser to choose the current page and permissions.";
        let update = block_goal(&tx, wake, reason).await?;
        tx.execute("update conversation_goal_continuations set status='blocked',error=$2,claim_token=null,locked_until=null where source_job_id=$1", &[&wake.source_job_id,&reason]).await.map_err(|e|internal_error(format!("stop browser goal wakeup: {e}")))?;
        tx.commit()
            .await
            .map_err(|e| internal_error(format!("commit browser goal stop: {e}")))?;
        drop(conn);
        if let Some(update) = update {
            state::publish_update(app, &update);
        }
        return Ok(None);
    }
    let prompt = policy::build_continuation_prompt(&goal, next_turn, &recent, warning);
    let mut next_metadata = continuation_metadata(&settings["metadata"]);
    next_metadata["goal"] = serde_json::to_value(&goal).expect("goal serializes");
    next_metadata["goalContinuation"] = json!({"goalId":goal.id,"triggerRunId":row.get::<_,Option<Uuid>>("run_id"),"turn":next_turn,"source":"controller"});
    // The step is stored as a message in the owner's name, with the agent's
    // instructions as its text. This is what the chat shows for it, as Studio
    // says it (`automaticGoalStepLine`).
    next_metadata["displayContent"] = json!(format!("Continuing the goal: {}", goal.objective));
    next_metadata["clientMessageId"] = json!(format!(
        "goal-continuation:{}:{}",
        goal.id, wake.source_job_id
    ));
    let request = json!({"projectId":row.get::<_,Uuid>("project_id"),"sessionId":row.get::<_,Option<Uuid>>("session_id"),"conversationId":wake.conversation_id,"promptText":prompt,"metadata":next_metadata,"toolLimits":settings.get("tool_limits"),"runtimeId":runtime_id,"preferRuntime":false,"intent":"feature"});
    tx.execute("update conversation_goal_continuations set request=$3::jsonb where source_job_id=$1 and claim_token=$2", &[&wake.source_job_id,&wake.claim_token,&PgJson(&request)]).await.map_err(|e|internal_error(format!("save goal dispatch: {e}")))?;
    tx.commit()
        .await
        .map_err(|e| internal_error(format!("commit goal dispatch: {e}")))?;
    Ok(Some(request))
}
