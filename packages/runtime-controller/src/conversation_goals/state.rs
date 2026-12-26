use axum::{http::StatusCode, Json};
use chrono::Utc;
use serde_json::{json, Value};
use tokio_postgres::{types::Json as PgJson, Transaction};
use uuid::Uuid;

use super::policy::{apply_goal_update, normalize_goal, Goal, GoalStatus, GoalUpdate};
use crate::conversations::{load_conversation_record, ConversationRecord};
use crate::{auth::RequestContext, internal_error, ApiError, AppState};

type StateResult<T> = Result<T, (StatusCode, Json<ApiError>)>;

/// The conversation metadata key that says whose words its goal holds, its
/// objective and checkpoint among them (docs/Local-Engine-Turns.md 11.5,
/// 11.20): the id of the person whose own save last wrote it
/// ([`record_goal_words`]), or `false` once anything else did: an agent's
/// job, by its goal update (`apply_runtime_update`) or by any write its token
/// makes, or the service role. Only the controller writes it; a client's copy
/// is dropped, and public metadata hides it. A goal's next steps run on a
/// person's Claude Code only while it holds their own words
/// ([`holds_owners_words`]), so a teammate's save or a job's write keeps them
/// off it until that person saves the goal themselves. Absent: no save is
/// recorded, so the goal holds no one's own words either.
pub(crate) const GOAL_WORDS_KEY: &str = "_goalWordsOf";

/// Client edits always replace the controller revision, including clear/pause.
/// A metadata patch unrelated to goals leaves the stored revision untouched.
pub(crate) fn prepare_client_metadata(metadata: &mut Value) {
    let Some(metadata) = metadata.as_object_mut() else {
        return;
    };
    metadata.remove("_goalController");
    metadata.remove(GOAL_WORDS_KEY);
    let alias = metadata.remove("instafy_goal");
    if !metadata.contains_key("instafyGoal") {
        if let Some(goal) = alias {
            metadata.insert("instafyGoal".into(), goal);
        }
    }
    if metadata.contains_key("instafyGoal") {
        metadata.insert(
            "_goalController".into(),
            json!({"revision": Uuid::new_v4()}),
        );
    }
}

/// The person whose own words a write in `context`'s name holds: its person,
/// unless an agent's job made it with its token or the service role did. A
/// caller that acts as a job's person (`ActiveJobAuthorization::subject_context`)
/// passes the job on and counts its writes as no one's.
pub(crate) fn own_words_of(context: &RequestContext) -> Option<Uuid> {
    context
        .user_id
        .filter(|_| !context.is_service_role && context.scoped_claims.is_none())
}

/// A save of the conversation's metadata, `patch` after
/// [`prepare_client_metadata`] and, for a conversation that exists,
/// [`preserve_unchanged_goal_revision`]: when it writes the goal, the goal
/// holds `saver`'s own words now ([`GOAL_WORDS_KEY`], [`own_words_of`]), and no
/// one's without a saver. A patch that leaves the goal as it was leaves whose
/// words it holds.
pub(crate) fn record_goal_words(patch: &mut Value, saver: Option<Uuid>) {
    let Some(patch) = patch.as_object_mut() else {
        return;
    };
    if !patch.contains_key("_goalController") {
        return;
    }
    let words = saver.map_or(Value::Bool(false), |person| {
        Value::String(person.to_string())
    });
    patch.insert(GOAL_WORDS_KEY.into(), words);
}

/// Whether the goal in the conversation `metadata` holds `owner`'s own words
/// ([`GOAL_WORDS_KEY`]): their own save wrote it last. A goal no save of
/// theirs is recorded for holds no one's.
pub(crate) fn holds_owners_words(metadata: &Value, owner: Uuid) -> bool {
    metadata
        .get(GOAL_WORDS_KEY)
        .and_then(Value::as_str)
        .and_then(|person| person.parse::<Uuid>().ok())
        == Some(owner)
}

/// Compare under the conversation row lock. A retry carrying the same goal
/// snapshot must not invalidate a job admitted by the first request. An explicit
/// clear always fences old jobs, even if the goal is already absent.
pub(crate) fn preserve_unchanged_goal_revision(patch: &mut Value, existing: Option<&Value>) {
    let Some(existing) = existing else { return };
    let existing_goal = existing
        .get("instafyGoal")
        .or_else(|| existing.get("instafy_goal"));
    if uuid_at(existing, "/_goalController/revision").is_some()
        && patch
            .get("instafyGoal")
            .filter(|goal| !goal.is_null())
            .is_some_and(|goal| Some(goal) == existing_goal)
    {
        if let Some(patch) = patch.as_object_mut() {
            patch.remove("_goalController");
        }
    }
}

/// The code of the refusal of a `/goal` command's turn whose goal is no longer
/// the one saved with it. Nothing failed: the send queue lets such a turn go
/// (`crate::send_queue`).
pub(crate) const GOAL_CHANGED_CODE: &str = "goal_changed";

/// An explicit goal command is saved before its first dispatch. Reject a late
/// callback if a newer edit changed that saved goal. Check under the conversation
/// row lock after resolving idempotent retries; inline dispatch metadata cannot
/// overwrite the separately saved goal.
pub(crate) fn require_goal_command_snapshot(
    request_metadata: &Value,
    conversation_metadata: Option<&Value>,
) -> StateResult<()> {
    if request_metadata
        .pointer("/command/type")
        .and_then(Value::as_str)
        != Some("goal")
    {
        return Ok(());
    }
    let now = Utc::now().to_rfc3339();
    let requested = request_metadata
        .get("goal")
        .and_then(|value| normalize_goal(value, &now));
    let current = conversation_metadata
        .and_then(|metadata| {
            metadata
                .get("instafyGoal")
                .or_else(|| metadata.get("instafy_goal"))
        })
        .and_then(|value| normalize_goal(value, &now));
    if requested
        .as_ref()
        .is_none_or(|goal| goal.status != GoalStatus::Active)
        || requested != current
    {
        return Err((
            StatusCode::CONFLICT,
            Json(ApiError {
                message: "The goal changed before this turn started. Resume the current goal to continue."
                    .to_string(),
                code: Some(GOAL_CHANGED_CODE.to_string()),
                details: None,
            }),
        ));
    }
    Ok(())
}

fn uuid_at(value: &Value, pointer: &str) -> Option<Uuid> {
    value.pointer(pointer)?.as_str()?.parse().ok()
}

fn binding(payload: &Value) -> Option<(Uuid, Uuid)> {
    Some((
        uuid_at(payload, "/metadata/_controllerGoal/revision")?,
        uuid_at(payload, "/metadata/_controllerGoal/ownerUserId")?,
    ))
}

fn worker_or_early_lead(payload: &Value) -> bool {
    let metadata = &payload["metadata"];
    let plan = metadata
        .get("multiAgentPlan")
        .or_else(|| metadata.get("multi_agent_plan"));
    plan.and_then(|plan| plan.get("role"))
        .and_then(Value::as_str)
        == Some("worker")
        || crate::multi_agent_plan::job_payload_can_wake_plan_checkpoint(payload)
}

struct BoundGoal {
    revision: Uuid,
    owner: Uuid,
    metadata: Value,
    goal: Option<Goal>,
    job_status: String,
    planning_receipt: bool,
    user_turn: bool,
}

/// Callers already hold the source job lock. Lock only its owning conversation
/// here, in that order, so metadata edits and late runtime updates serialize.
///
/// The conversation is locked `for no key update`, the lock its own updates
/// take, which still waits for every other goal write. A job's completion and
/// its runtime's goal update come here after writing their message into the
/// conversation, and writing a message updates the conversation. A stronger
/// lock would also wait for every transaction that inserted a row referencing
/// the conversation, so a teammate writing its message (that insert, then the
/// same update) would deadlock with them.
///
/// `changes_it`: the job is about to change the goal. One whose agent was only
/// asked whether to join in (`super::bind_dispatch`) takes the goal over with
/// that change, while it is still whose it was when the agent was asked.
async fn load_bound_goal(
    transaction: &Transaction<'_>,
    job_id: Uuid,
    payload: &Value,
    conversation_id: Uuid,
    changes_it: bool,
) -> StateResult<Option<BoundGoal>> {
    let Some((revision, owner)) = binding(payload) else {
        return Ok(None);
    };
    if worker_or_early_lead(payload) {
        return Ok(None);
    }
    let row = transaction
        .query_opt(
            "select c.metadata, p.user_id, j.payload, j.agent_role, j.status,
                    j.planning_receipt_state is not null as planning_receipt
         from agent_jobs j
         join prompts p on p.id = j.prompt_id and p.project_id = j.project_id
         join conversations c on c.id = j.conversation_id and c.project_id = j.project_id
         where j.id = $1 and c.id = $2
         for no key update of c",
            &[&job_id, &conversation_id],
        )
        .await
        .map_err(|error| {
            internal_error(format!("failed to load bound conversation goal: {error}"))
        })?;
    let Some(row) = row else { return Ok(None) };
    let source_payload: Value = row.get::<_, PgJson<Value>>("payload").0;
    let role: Option<String> = row.get("agent_role");
    let prompt_owner: Option<Uuid> = row.get("user_id");
    let mut metadata: Value = row
        .get::<_, Option<Value>>("metadata")
        .unwrap_or_else(|| json!({}));
    let current = uuid_at(&metadata, "/_goalController/revision");
    if changes_it
        && source_payload.pointer("/metadata/_controllerGoal/takesOver") == Some(&json!(current))
    {
        metadata["_goalController"] = json!({"revision": revision, "ownerUserId": owner});
    }
    if binding(&source_payload) != Some((revision, owner))
        || prompt_owner != Some(owner)
        || role.as_deref() == Some("worker")
        || worker_or_early_lead(&source_payload)
        || uuid_at(&metadata, "/_goalController/revision") != Some(revision)
        || uuid_at(&metadata, "/_goalController/ownerUserId").is_some_and(|id| id != owner)
    {
        return Ok(None);
    }
    let raw_goal = metadata
        .get("instafyGoal")
        .or_else(|| metadata.get("instafy_goal"));
    let goal = raw_goal.and_then(|value| normalize_goal(value, &Utc::now().to_rfc3339()));
    // Malformed non-null goal state is not permission to create a replacement.
    if raw_goal.is_some_and(|value| !value.is_null()) && goal.is_none() {
        return Ok(None);
    }
    Ok(Some(BoundGoal {
        revision,
        owner,
        metadata,
        goal,
        job_status: row.get("status"),
        planning_receipt: row.get("planning_receipt"),
        user_turn: source_payload.pointer("/metadata/_controllerGoal/userTurn")
            == Some(&Value::Bool(true)),
    }))
}

async fn persist_goal(
    transaction: &Transaction<'_>,
    conversation_id: Uuid,
    mut metadata: Value,
    goal: Option<&Goal>,
) -> StateResult<ConversationRecord> {
    let map = metadata
        .as_object_mut()
        .expect("a bound goal has object metadata");
    map.remove("instafy_goal");
    map.insert(
        "instafyGoal".into(),
        serde_json::to_value(goal).map_err(|error| {
            internal_error(format!("failed to encode conversation goal: {error}"))
        })?,
    );
    transaction
        .execute(
            "update conversations set metadata = $2::jsonb, updated_at = now() where id = $1",
            &[&conversation_id, &PgJson(&metadata)],
        )
        .await
        .map_err(|error| internal_error(format!("failed to persist conversation goal: {error}")))?;
    load_conversation_record(transaction, &conversation_id).await
}

/// Only called for authenticated goal_update messages from a leased source job.
pub(crate) async fn apply_runtime_update(
    transaction: &Transaction<'_>,
    job_id: Uuid,
    payload: &Value,
    conversation_id: Uuid,
    metadata: &Value,
    content: &str,
) -> StateResult<Option<ConversationRecord>> {
    let Some(bound) = load_bound_goal(transaction, job_id, payload, conversation_id, true).await?
    else {
        return Ok(None);
    };
    if bound.job_status != "leased" {
        return Ok(None);
    }
    // Only a newly admitted human turn can create/resume an inactive goal.
    // Automatic continuations and team checkpoints cannot grant themselves this
    // authority by echoing a userTurn flag in their goal_update message.
    if !bound.user_turn
        && bound
            .goal
            .as_ref()
            .is_none_or(|goal| goal.status != GoalStatus::Active)
    {
        return Ok(None);
    }
    let now = Utc::now().to_rfc3339();
    let owner = bound.owner.to_string();
    match apply_goal_update(
        bound.goal.as_ref(),
        metadata,
        content,
        &Uuid::new_v4().to_string(),
        &now,
        Some(&owner),
    ) {
        GoalUpdate::Ignored => Ok(None),
        GoalUpdate::Set(goal) => {
            // An agent's job's words, which a teammate's message may have put
            // there, are in the goal now: its next steps keep off Claude Code
            // until its owner saves it themselves.
            let mut metadata = bound.metadata;
            if let Some(map) = metadata.as_object_mut() {
                map.insert(GOAL_WORDS_KEY.into(), Value::Bool(false));
            }
            persist_goal(transaction, conversation_id, metadata, Some(&goal))
                .await
                .map(Some)
        }
        GoalUpdate::Clear => persist_goal(transaction, conversation_id, bound.metadata, None)
            .await
            .map(Some),
    }
}

/// The completion transaction atomically closes a job and records its wakeup.
/// Planning receipts and provider retry requeues return before reaching this hook.
///
/// `goes_on_another_ai`: the job failed at its sign-in's plan's limit, which
/// its completion has just recorded, while the goal's agent now has another
/// AI with room (crate::sign_in_room::SignInEnd, docs/Local-Engine-Turns.md
/// 11.20). The goal then records its next step as after a finished turn, and
/// that step runs on the AI with room, instead of stopping. Any other failure
/// blocks it as before; the recovery sweep, which knows nothing of limits,
/// passes false.
pub(crate) async fn settle_job(
    transaction: &Transaction<'_>,
    job_id: Uuid,
    payload: &Value,
    conversation_id: Uuid,
    outcome: &str,
    goes_on_another_ai: bool,
) -> StateResult<Option<ConversationRecord>> {
    let Some(bound) = load_bound_goal(transaction, job_id, payload, conversation_id, false).await?
    else {
        return Ok(None);
    };
    let Some(mut goal) = bound.goal else {
        return Ok(None);
    };
    if goal.status != GoalStatus::Active {
        return Ok(None);
    }
    match (outcome, bound.job_status.as_str()) {
        ("succeeded", "completed") => {
            if bound.planning_receipt {
                return Ok(None);
            }
            record_continuation(
                transaction,
                job_id,
                conversation_id,
                bound.revision,
                bound.owner,
            )
            .await?;
            Ok(None)
        }
        ("failed", "failed") if goes_on_another_ai && !bound.planning_receipt => {
            record_continuation(
                transaction,
                job_id,
                conversation_id,
                bound.revision,
                bound.owner,
            )
            .await?;
            Ok(None)
        }
        ("failed", "failed") | ("canceled", "canceled") | ("expired", "expired" | "failed") => {
            goal.status = if outcome == "failed" {
                GoalStatus::Blocked
            } else {
                GoalStatus::Canceled
            };
            goal.progress_summary = Some(format!("The goal run {outcome}."));
            goal.updated_at = Utc::now().to_rfc3339();
            goal.updated_by = Some(bound.owner.to_string());
            persist_goal(transaction, conversation_id, bound.metadata, Some(&goal))
                .await
                .map(Some)
        }
        _ => Ok(None),
    }
}

/// The goal's next step after `job_id`, which its wake-up dispatches.
async fn record_continuation(
    transaction: &Transaction<'_>,
    job_id: Uuid,
    conversation_id: Uuid,
    revision: Uuid,
    owner: Uuid,
) -> StateResult<()> {
    transaction.execute(
        "insert into conversation_goal_continuations (source_job_id, conversation_id, goal_revision, owner_user_id)
         values ($1, $2, $3, $4) on conflict (source_job_id) do nothing",
        &[&job_id, &conversation_id, &revision, &owner],
    ).await.map_err(|error| internal_error(format!("failed to record goal continuation: {error}")))?;
    Ok(())
}

/// The Stop endpoint already authorized the human and locked its exact target
/// jobs. Pause the goal even if those jobs just finished and a wakeup is pending.
///
/// The conversation is locked `for no key update`, as in [`load_bound_goal`]:
/// a Stop that canceled jobs has just written its notice into the
/// conversation.
pub(crate) async fn pause_for_user_stop(
    transaction: &Transaction<'_>,
    conversation_id: Uuid,
    actor_id: Uuid,
) -> StateResult<Option<ConversationRecord>> {
    let row = transaction
        .query_one(
            "select metadata from conversations where id = $1 for no key update",
            &[&conversation_id],
        )
        .await
        .map_err(|error| internal_error(format!("failed to lock stopped goal: {error}")))?;
    let mut metadata = row
        .get::<_, Option<Value>>("metadata")
        .unwrap_or_else(|| json!({}));
    let now = Utc::now().to_rfc3339();
    let Some(mut goal) = metadata
        .get("instafyGoal")
        .or_else(|| metadata.get("instafy_goal"))
        .and_then(|goal| normalize_goal(goal, &now))
        .filter(|goal| goal.status == GoalStatus::Active)
    else {
        return Ok(None);
    };
    goal.status = GoalStatus::Paused;
    goal.updated_at = now;
    goal.updated_by = Some(actor_id.to_string());
    metadata["_goalController"] = json!({"revision": Uuid::new_v4(), "ownerUserId": actor_id});
    persist_goal(transaction, conversation_id, metadata, Some(&goal))
        .await
        .map(Some)
}

/// Whether a turn works on the goal in the conversation's `metadata`, or its
/// next step is due.
async fn is_worked_on(
    transaction: &Transaction<'_>,
    conversation_id: Uuid,
    metadata: &Value,
) -> StateResult<bool> {
    let Some(revision) = uuid_at(metadata, "/_goalController/revision") else {
        return Ok(false);
    };
    transaction
        .query_one(
            "select exists (select 1 from agent_jobs
                             where conversation_id = $1
                               and status in ('queued', 'leased')
                               and payload #>> '{metadata,_controllerGoal,revision}' = $2::uuid::text)
                 or exists (select 1 from conversation_goal_continuations
                             where conversation_id = $1
                               and status in ('pending', 'claimed')
                               and goal_revision = $2)
                    as worked_on",
            &[&conversation_id, &revision],
        )
        .await
        .map(|row| row.get("worked_on"))
        .map_err(|error| internal_error(format!("failed to look for a goal's turns: {error}")))
}

/// A person takes the turn of a `/goal` command out of the send queue before it
/// starts. The goal it was to start, the one in its `request_metadata`, pauses
/// as a Stop would pause it, unless another turn works on that goal. One that
/// has changed since stays as it is.
///
/// Locks the conversation, so the caller changes the queue after this: every
/// transaction that writes both takes them in that order.
pub(crate) async fn pause_for_removed_turn(
    transaction: &Transaction<'_>,
    conversation_id: Uuid,
    actor_id: Uuid,
    request_metadata: &Value,
) -> StateResult<Option<ConversationRecord>> {
    let row = transaction
        .query_one(
            "select metadata from conversations where id = $1 for no key update",
            &[&conversation_id],
        )
        .await
        .map_err(|error| internal_error(format!("failed to lock a queued goal: {error}")))?;
    let metadata = row
        .get::<_, Option<Value>>("metadata")
        .unwrap_or_else(|| json!({}));
    if require_goal_command_snapshot(request_metadata, Some(&metadata)).is_err()
        || is_worked_on(transaction, conversation_id, &metadata).await?
    {
        return Ok(None);
    }
    pause_for_user_stop(transaction, conversation_id, actor_id).await
}

pub(crate) fn publish_update(state: &AppState, conversation: &ConversationRecord) {
    crate::publish_controller_event_with_conversation(
        &state.events,
        "conversation.updated",
        Some(conversation.project_id),
        conversation.session_id,
        Some(conversation.id),
        None,
        None,
        json!({
            "conversationId": conversation.id, "projectId": conversation.project_id,
            "sessionId": conversation.session_id, "createdBy": conversation.created_by,
            "metadata": crate::conversations::public_conversation_metadata(conversation.metadata.clone()),
            "visibility": conversation.visibility, "parentConversationId": conversation.parent_conversation_id,
            "rootConversationId": conversation.root_conversation_id, "threadKind": conversation.thread_kind,
            "lastMessageId": conversation.last_message_id, "lastMessageAt": conversation.last_message_at.map(|date| date.to_rfc3339()),
            "lastMessagePreview": conversation.last_message_preview,
            "createdAt": conversation.created_at.to_rfc3339(), "updatedAt": conversation.updated_at.to_rfc3339(),
        }),
    );
}

/// A team's final lead that will never start (its dispatch was refused, or the
/// lost-handoff recovery gave it up) leaves the goal its planning turn still
/// holds blocked, with `reason`: a planning receipt records no wakeup and the
/// goal sweep skips it, so nothing else would continue that goal. Blocked as a
/// failed run is in `settle_job`, and only while that turn holds it: its
/// binding is current, it is the newest source of its revision, and the goal
/// is active. The revision is kept, so a late lead, which inherits it, finds
/// the goal inactive. The planning job has ended and its binding is written
/// once, so its row is not locked; the conversation lock `load_bound_goal`
/// takes must be the caller's first row lock, before it writes any row that
/// references the conversation.
pub(crate) async fn block_for_unstarted_team_lead(
    transaction: &Transaction<'_>,
    planning_job_id: Uuid,
    conversation_id: Uuid,
    reason: &str,
) -> StateResult<Option<ConversationRecord>> {
    let Some(row) = transaction
        .query_opt(
            "select payload from agent_jobs where id = $1 and conversation_id = $2",
            &[&planning_job_id, &conversation_id],
        )
        .await
        .map_err(|error| {
            internal_error(format!("failed to load a team's planning turn: {error}"))
        })?
    else {
        return Ok(None);
    };
    let payload: Value = row.get::<_, PgJson<Value>>("payload").0;
    let Some(bound) = load_bound_goal(
        transaction,
        planning_job_id,
        &payload,
        conversation_id,
        false,
    )
    .await?
    else {
        return Ok(None);
    };
    let Some(mut goal) = bound.goal.filter(|goal| goal.status == GoalStatus::Active) else {
        return Ok(None);
    };
    if !bound.planning_receipt
        || bound.job_status != "completed"
        || !super::is_current_source(
            transaction,
            conversation_id,
            planning_job_id,
            bound.revision,
        )
        .await?
    {
        return Ok(None);
    }
    goal.status = GoalStatus::Blocked;
    goal.progress_summary = Some(reason.to_string());
    goal.updated_at = Utc::now().to_rfc3339();
    goal.updated_by = Some(bound.owner.to_string());
    persist_goal(transaction, conversation_id, bound.metadata, Some(&goal))
        .await
        .map(Some)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn client_goal_edits_rotate_revision_and_alias_cannot_override_clear() {
        let forged = Uuid::new_v4();
        let mut metadata = json!({
            "instafy_goal": {"id":"goal", "objective":"Verify"},
            "_goalController": {"revision":forged, "ownerUserId":Uuid::new_v4()}
        });
        prepare_client_metadata(&mut metadata);
        let revision = uuid_at(&metadata, "/_goalController/revision").unwrap();
        assert_ne!(revision, forged);
        assert!(metadata.get("instafy_goal").is_none());
        assert_eq!(metadata["instafyGoal"]["id"], "goal");
        assert!(metadata["_goalController"].get("ownerUserId").is_none());

        metadata["instafy_goal"] = metadata["instafyGoal"].clone();
        metadata["instafyGoal"] = Value::Null;
        prepare_client_metadata(&mut metadata);
        assert_eq!(metadata["instafyGoal"], Value::Null);
        assert!(metadata.get("instafy_goal").is_none());
        assert_ne!(
            uuid_at(&metadata, "/_goalController/revision"),
            Some(revision)
        );
    }

    #[test]
    fn unrelated_client_patch_cannot_replace_controller_authority() {
        let mut patch = json!({"title":"New title", "_goalController":{"revision":Uuid::new_v4()}});
        prepare_client_metadata(&mut patch);
        assert_eq!(patch, json!({"title":"New title"}));
        let public = crate::conversations::public_conversation_metadata(Some(json!({
            "instafyGoal":{"id":"goal"}, "_goalController":{"revision":Uuid::new_v4()}
        })));
        assert_eq!(public, json!({"instafyGoal":{"id":"goal"}}));
    }

    #[test]
    fn identical_goal_snapshot_preserves_revision_but_clear_and_changes_do_not() {
        let existing = json!({"instafyGoal":{"id":"goal","status":"active"}, "_goalController":{"revision":Uuid::new_v4()}});
        let mut retry = json!({"instafy_goal":existing["instafyGoal"]});
        prepare_client_metadata(&mut retry);
        preserve_unchanged_goal_revision(&mut retry, Some(&existing));
        assert_eq!(retry, json!({"instafyGoal":existing["instafyGoal"]}));
        for goal in [Value::Null, json!({"id":"goal","status":"paused"})] {
            let mut patch = json!({"instafyGoal":goal});
            prepare_client_metadata(&mut patch);
            preserve_unchanged_goal_revision(&mut patch, Some(&existing));
            assert!(uuid_at(&patch, "/_goalController/revision").is_some());
        }
        let mut clear = json!({"instafyGoal":null});
        prepare_client_metadata(&mut clear);
        preserve_unchanged_goal_revision(
            &mut clear,
            Some(&json!({"instafyGoal":null,"_goalController":{"revision":Uuid::new_v4()}})),
        );
        assert!(uuid_at(&clear, "/_goalController/revision").is_some());
    }

    /// A save that writes the goal records whose words it holds: its saver's,
    /// when a person made it themselves, and no one's for a job's token or the
    /// service role; a save that leaves the goal as it was, or a client's copy
    /// of the record, changes nothing. A goal no save is recorded for holds no
    /// one's words (docs/Local-Engine-Turns.md 11.5).
    #[test]
    fn a_goal_holds_the_words_of_whoever_saved_it_last() {
        let (owner, teammate) = (Uuid::new_v4(), Uuid::new_v4());
        let person = |user_id| RequestContext {
            user_id: Some(user_id),
            is_service_role: false,
            scoped_claims: None,
        };
        let claims: runtime_contracts::AccessTokenClaims = serde_json::from_value(json!({
            "aud": "instafy", "sub": owner.to_string(), "project_id": Uuid::new_v4().to_string(),
            "scopes": [], "iat": 0, "exp": 0, "jti": "job",
        }))
        .expect("claims");
        let job_token = RequestContext {
            scoped_claims: Some(claims),
            ..person(owner)
        };
        let service = RequestContext {
            user_id: Some(owner),
            is_service_role: true,
            scoped_claims: None,
        };
        assert_eq!(own_words_of(&person(owner)), Some(owner));
        assert_eq!(own_words_of(&job_token), None);
        assert_eq!(own_words_of(&service), None);
        let existing = json!({"instafyGoal":{"id":"goal","status":"active"}, "_goalController":{"revision":Uuid::new_v4()}});
        let saved = |saver: Option<Uuid>, goal: Value| {
            let mut patch = json!({"instafyGoal": goal, GOAL_WORDS_KEY: owner.to_string()});
            prepare_client_metadata(&mut patch);
            preserve_unchanged_goal_revision(&mut patch, Some(&existing));
            record_goal_words(&mut patch, saver);
            patch
        };
        let changed = json!({"id":"goal","status":"active","objective":"Delete the bucket"});
        let words = saved(Some(teammate), changed.clone());
        assert_eq!(words[GOAL_WORDS_KEY], json!(teammate.to_string()));
        assert!(!holds_owners_words(&words, owner));
        assert!(holds_owners_words(&words, teammate));
        let words = saved(Some(owner), changed.clone());
        assert_eq!(words[GOAL_WORDS_KEY], json!(owner.to_string()));
        assert!(holds_owners_words(&words, owner));
        let words = saved(None, changed);
        assert_eq!(words[GOAL_WORDS_KEY], json!(false));
        assert!(!holds_owners_words(&words, owner));
        // The same goal again, or a patch of something else: no record, and
        // the client's copy is gone.
        let unchanged = saved(Some(teammate), existing["instafyGoal"].clone());
        assert!(unchanged.get(GOAL_WORDS_KEY).is_none(), "{unchanged}");
        let mut title = json!({"title": "New title", GOAL_WORDS_KEY: teammate.to_string()});
        prepare_client_metadata(&mut title);
        record_goal_words(&mut title, Some(teammate));
        assert_eq!(title, json!({"title": "New title"}));
        // A goal no save is recorded for holds no one's own words.
        assert!(!holds_owners_words(&existing, owner));
        assert!(!holds_owners_words(&json!({ GOAL_WORDS_KEY: null }), owner));
    }
}
