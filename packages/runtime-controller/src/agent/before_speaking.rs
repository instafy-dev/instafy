//! What an agent nobody asked does before it says anything.
//!
//! In a chat with teammates every ordinary message goes to the chat's agents,
//! and each decides whether to join in
//! (docs/Group-Conversation-Participation.md). Until one says something,
//! nobody in the chat is to see that it looked. The steps it takes meanwhile
//! are kept, as any turn's are, but held back from the chat. Its first words,
//! its answer or its failure bring them out, and the turn is then shown as any
//! other. If it declines, they stay where they are, and so they do if it fails
//! once more in a chat that was told it can't work.

use chrono::{DateTime, Utc};
use serde_json::{json, Value as JsonValue};
use tokio_postgres::Transaction;
use uuid::Uuid;

use super::{ApiError, Json, StatusCode, AGENT_SPEAKS_SQL};
use crate::conversations::{map_conversation_message_row, ConversationMessageRow};
use crate::internal_error;

/// Which rows of `conversation_messages` a chat's pages are given: all but the
/// steps held back. Those are hidden by presentation too, so a reader that
/// does not leave them out shows nothing of them either.
pub(crate) const NOT_HELD_BACK_SQL: &str =
    "(created_by is null and metadata ? 'heldBack') is not true";

/// How many of the steps it brings out one event each goes out for: as many
/// messages as a page loads. Every stream of the controller shares one
/// channel, which a long turn's steps, sent at once, would overrun.
const MOST_SENT_OUT: usize = 50;

/// Whether the job's agent was not asked: it reads an ordinary message of a
/// chat with teammates, whether it has declined it since or not. The run of an
/// automation that stays quiet when there is nothing to report is no such
/// turn: it has a thread of its own, which shows it at work from the start.
pub(super) fn nobody_asked(job_payload: &JsonValue) -> bool {
    crate::group_participation::job_payload_evaluation_reason(job_payload)
        == Some(crate::group_participation::SKILL_MODE_AMBIENT_REASON)
}

/// Marks a step of such a turn, whose agent has said nothing yet.
pub(super) fn hold_back(metadata: &mut JsonValue) {
    metadata["heldBack"] = json!(true);
    metadata["presentation"] = json!({ "hidden": true });
}

/// Whether the run's agent has said anything, on the way to its answer or as
/// one, as `run_has_visible_assistant_message` tells it. This is asked at
/// every step of such a turn, so it reads only what the chat got `since` the
/// job was sent.
pub(super) async fn has_spoken(
    transaction: &Transaction<'_>,
    conversation_id: &Uuid,
    run_id: Option<Uuid>,
    since: DateTime<Utc>,
) -> Result<bool, (StatusCode, Json<ApiError>)> {
    let Some(run_id) = run_id else {
        return Ok(false);
    };
    transaction
        .query_one(
            &format!(
                "select exists (
                     select 1 from conversation_messages
                      where conversation_id = $1 and created_at >= $2 and run_id = $3
                        and {AGENT_SPEAKS_SQL}
                 )"
            ),
            &[conversation_id, &since, &run_id],
        )
        .await
        .map(|row| row.get(0))
        .map_err(|error| {
            internal_error(format!("failed to check whether a run has spoken: {error}"))
        })
}

/// Brings out the steps held back for the job, sent at `since`, and returns
/// those to send to open pages once the transaction is committed, oldest
/// first, before what brought them out.
///
/// They are dated now, a millisecond apart, which is as finely as Studio
/// orders messages: a turn's row stands in the chat where its first step is,
/// and an answer must not appear above what people wrote while its agent was
/// at work out of sight. When a step was taken stays on it, as `takenAt`.
pub(super) async fn bring_out(
    transaction: &Transaction<'_>,
    conversation_id: &Uuid,
    job_id: &Uuid,
    since: DateTime<Utc>,
) -> Result<Vec<ConversationMessageRow>, (StatusCode, Json<ApiError>)> {
    let mut steps: Vec<ConversationMessageRow> = transaction
        .query(
            &format!(
                "with held as (
                     select id, created_at as taken_at,
                            row_number() over (order by created_at desc, id desc) as from_last
                       from conversation_messages
                      where conversation_id = $1 and created_at >= $2
                        and metadata ->> 'jobId' = $3
                        and not ({NOT_HELD_BACK_SQL})
                 )
                 update conversation_messages step
                    set created_at = now() - held.from_last * interval '1 millisecond',
                        metadata = step.metadata - 'heldBack' - 'presentation'
                            || jsonb_build_object('takenAt', held.taken_at)
                   from held
                  where step.id = held.id
                 returning step.id, step.conversation_id, step.project_id, step.session_id,
                           step.created_by, step.prompt_id, step.run_id, step.role, step.content,
                           step.metadata, step.created_at"
            ),
            &[conversation_id, &since, &job_id.to_string()],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to bring out an agent's first steps: {error}"
            ))
        })?
        .iter()
        .map(map_conversation_message_row)
        .collect();
    steps.sort_by_key(|step| step.created_at);
    Ok(steps.split_off(steps.len().saturating_sub(MOST_SENT_OUT)))
}

/// Whether the failure of the job, of the turn it ran, stays out of the chat:
/// nobody asked its agent, which has said nothing, and the chat was told in the
/// last day that this agent can't work. It has completed no turn there since.
///
/// An agent whose AI is signed out or out of credits fails at once, and would
/// answer every message people write to each other with the same failure and a
/// notification to everyone. Asked by name, it always says why it failed, and
/// so does a retry of a failure the chat shows.
pub(crate) async fn fails_out_of_sight(
    transaction: &Transaction<'_>,
    job_id: &Uuid,
    job_payload: &JsonValue,
) -> Result<bool, (StatusCode, Json<ApiError>)> {
    if !nobody_asked(job_payload) || crate::system_turns::is_retry(job_payload) {
        return Ok(false);
    }
    transaction
        .query_opt(
            &format!(
                "select exists (
                     select 1 from conversation_messages told
                      where told.conversation_id = job.conversation_id
                        and told.created_at > now() - interval '1 day'
                        and told.role = 'assistant'
                        and told.created_by is null
                        and told.metadata ->> 'outcome' = 'failed'
                        and told.metadata #>> '{{agent,id}}'
                            is not distinct from job.payload #>> '{{metadata,agent,id}}'
                        and not exists (
                            select 1 from agent_jobs worked
                             where worked.conversation_id = job.conversation_id
                               and worked.status = 'completed'
                               and worked.completed_at > told.created_at
                               and worked.payload #>> '{{metadata,agent,id}}'
                                   is not distinct from job.payload #>> '{{metadata,agent,id}}'
                        )
                 ) and not exists (
                     select 1 from conversation_messages
                      where conversation_id = job.conversation_id
                        and created_at >= job.created_at and run_id = job.run_id
                        and {AGENT_SPEAKS_SQL}
                 )
                   from agent_jobs job
                  where job.id = $1"
            ),
            &[job_id],
        )
        .await
        .map(|row| row.is_some_and(|row| row.get(0)))
        .map_err(|error| {
            internal_error(format!(
                "failed to check whether a chat was told that an agent can't work: {error}"
            ))
        })
}
