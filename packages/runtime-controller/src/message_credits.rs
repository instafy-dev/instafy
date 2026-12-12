//! What a person's message has cost, said on the failure of one of its turns
//! (docs/Credits-Billing.md, "Failed turns").
//!
//! A turn on Instafy AI that fails is often free: a request refused before
//! any model answered, or a failed turn that left the person nothing, gets
//! its reserve back. The failure says so only when everything the person's
//! message started added up to nothing: each of its prompts' reserves,
//! settlements and refunds, and any card, browser turn or search it paid for.
//! A message whose routed card was paid, or whose earlier try was charged,
//! cost something, whatever its last turn cost.
//!
//! The controller adds those up from the ledger when it writes the failure
//! and puts the sum on it ([`stamp`], [`MESSAGE_CREDITS_KEY`]): the credits
//! used and the prompts it covers. Both of a completion's refunds come before
//! its failure is written, and so does an expired turn's. A refund that lands
//! later, as for a message whose next agent's turn ends after this one, writes
//! every failure whose sum covers that prompt again ([`refresh`]): in the
//! completion's own transaction, and after the commit of an expiry sweep or of
//! the end of a browser turn whose machine stopped ([`refresh_and_publish`]).
//! A charge that lands after a failure does the same: a turn's tokens and
//! searches are charged just after its completion commits, and the turn of
//! another agent of the same message, refused in that moment, gets the
//! reserve back before them, as a failed turn no longer holds it and nothing
//! has settled it yet. Its failure says the message used no credits until the
//! charge writes it again, after the settlement's commit. A failed turn still
//! to be charged gets no sum of its own (`agent::agent_complete`).
//!
//! The parts of one message are the jobs a job's own record leads back to,
//! within its chat, much as `system_turns` walks a request back for the
//! browser thread: a card's browser turn to its card's turn, a hand-back to
//! its browser turn and card, a resend (Try again, or Instafy's own) to the
//! failure it sends again, a Continue to the runs its Stop ended, and a Let
//! Octo continue to the run it goes on with. No part gives back more than it
//! took, so a link that names another message of the same chat only ever adds
//! what that message cost: at worst the failure says nothing of credits.
//!
//! Only a turn on Instafy AI gets a sum: a turn on the person's own AI never
//! uses credits. Nor does a team plan's: a plan's turns go back to a planning
//! turn that is charged once its plan goes out. Only the controller writes a
//! sum: a message a member records in the chat drops its copy
//! ([`strip_claims`]).

use axum::{http::StatusCode, Json};
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use serde_json::{json, Map as JsonMap, Value as JsonValue};
use tokio_postgres::types::Json as PgJson;
use tokio_postgres::Transaction;
use tracing::warn;
use uuid::Uuid;

use crate::conversations::{map_conversation_message_row, ConversationMessageRow};
use crate::{internal_error, ApiError, AppState};

/// The controller's sum on a failure message: `{"used": <credits>,
/// "promptIds": [<prompt>, …]}`, what everything its message started cost.
pub(crate) const MESSAGE_CREDITS_KEY: &str = "messageCredits";

/// A text that is exactly one uuid, so a cast of it cannot fail.
macro_rules! uuid_text {
    () => {
        "'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'"
    };
}

/// The prompts of the message job `$2` in conversation `$1` is part of, with
/// when each was sent (null for a prompt whose row is gone): the job's own,
/// and those of every earlier job its record leads back to, each read once.
/// A link is followed only within the chat, through a cast that cannot fail.
const MESSAGE_PROMPTS_SQL: &str = concat!(
    "with recursive request(id) as (
         select $2::uuid
       union
         select earlier.id
           from request
           join agent_jobs later
             on later.id = request.id and later.conversation_id = $1
           cross join lateral (
               select candidate.kind,
                      case when btrim(candidate.value) ~* ",
    uuid_text!(),
    "
                           then btrim(candidate.value)::uuid
                      end as id
                 from (
                     select named.kind, named.value
                       from (values
                         ('job', later.payload #>> '{metadata,browserCardTurn,cardJobId}'),
                         ('job', later.payload #>> '{metadata,browserHandBack,browserJobId}'),
                         ('job', later.payload #>> '{metadata,browserHandBack,cardJobId}'),
                         ('job', substring(later.payload #>> '{metadata,browserRequestOf}'
                                           from '^\\s*job:\\s*([0-9A-Fa-f-]+)\\s*$')),
                         ('run', later.payload #>> '{metadata,automaticRetry,failedRunId}'),
                         ('run', later.payload #>> '{metadata,browserContinuesRunId}'),
                         ('message', later.payload #>> '{metadata,retryOfMessageId}')
                       ) as named(kind, value)
                   union all
                     select 'run', continued.value
                       from jsonb_array_elements_text(
                              case jsonb_typeof(later.payload #> '{metadata,continuedRunIds}')
                                when 'array' then later.payload #> '{metadata,continuedRunIds}'
                                else '[]'::jsonb
                              end) as continued(value)
                 ) as candidate
           ) as link
           join agent_jobs earlier
             on earlier.conversation_id = $1
            and ((link.kind = 'job' and earlier.id = link.id)
                 or (link.kind = 'run' and earlier.run_id = link.id)
                 or (link.kind = 'message'
                     and earlier.run_id = (
                         select retried.run_id
                           from conversation_messages retried
                          where retried.id = link.id
                            and retried.conversation_id = $1)))
     ),
     message_prompts as (
         select distinct coalesce(
                    job.prompt_id,
                    case when job.payload ->> 'prompt_id' ~* ",
    uuid_text!(),
    "
                         then (job.payload ->> 'prompt_id')::uuid
                    end) as id
           from agent_jobs job
          where job.id in (select id from request)
     )
     select message_prompts.id, prompt.created_at
       from message_prompts
       left join prompts prompt on prompt.id = message_prompts.id
      where message_prompts.id is not null
      order by message_prompts.id"
);

/// What the ledger rows of prompts `$4` in space `$1` add up to: the rows of
/// one Instafy AI turn (`credits::MANAGED_AI_TURN_REASONS`) and its searches,
/// each of which names its prompt, written since `$3`. Read through the
/// ledger's index on the team, the reason and the time.
const LEDGER_SUM_SQL: &str = "select coalesce(sum(ledger.delta), 0)::bigint as delta
       from org_credit_ledger ledger
      where ledger.org_id = (select project.org_id from projects project where project.id = $1)
        and ledger.project_id = $1
        and ledger.reason = any($2::text[])
        and ledger.created_at >= $3
        and ledger.metadata ->> 'promptId' = any($4::text[])";

/// A prompt's ledger rows are written at its dispatch or later, in the
/// database's own clock, as its row is. The margin keeps a row whose prompt
/// was written by another clock.
const LEDGER_MARGIN_MINUTES: i64 = 60;

/// The conversation of job `$1` in space `$2`, and its prompt with when it
/// was sent.
const REFUNDED_JOB_SQL: &str = concat!(
    "select job.conversation_id, prompt.id as prompt_id, prompt.created_at
       from agent_jobs job
       join prompts prompt
         on prompt.id = coalesce(
                job.prompt_id,
                case when job.payload ->> 'prompt_id' ~* ",
    uuid_text!(),
    "
                     then (job.payload ->> 'prompt_id')::uuid
                end)
      where job.id = $1 and job.project_id = $2"
);

/// The failure messages of conversation `$1` written since `$3` whose sum
/// covers prompt `$2`.
const SUMS_OF_PROMPT_SQL: &str = "select message.id,
            message.metadata #> '{messageCredits,promptIds}' as prompt_ids,
            message.metadata #> '{messageCredits,used}' as used
       from conversation_messages message
      where message.conversation_id = $1
        and message.role = 'assistant'
        and message.created_by is null
        and message.created_at >= $3
        and message.metadata #> '{messageCredits,promptIds}' @> jsonb_build_array($2::text)";

type ApiResult<T> = Result<T, (StatusCode, Json<ApiError>)>;

/// Puts the controller's own sum on a failure message about to be written
/// (`outcome: failed`, `messageType: error`, with its `jobId`), when its job
/// ran on Instafy AI: what everything the job's message started cost, from
/// the ledger as it stands. Any other copy of the key goes. Best effort: a
/// statement that fails is rolled back and logged, and the message is
/// written without a sum, which says nothing of credits.
pub(crate) async fn stamp(
    transaction: &Transaction<'_>,
    project_id: &Uuid,
    metadata: &mut JsonValue,
) -> ApiResult<()> {
    let Some(map) = metadata.as_object_mut() else {
        return Ok(());
    };
    map.remove(MESSAGE_CREDITS_KEY);
    let Some(job_id) = failed_job_of(map) else {
        return Ok(());
    };
    if let Some(Some(sum)) = best_effort(
        transaction,
        &job_id,
        sum_for_job(transaction, project_id, &job_id),
    )
    .await?
    {
        map.insert(MESSAGE_CREDITS_KEY.to_string(), sum);
    }
    Ok(())
}

/// Writes again, with the ledger as it stands, every failure whose sum covers
/// the prompt of job `job_id`, whose ledger rows just changed: its reserve came
/// back, or its tokens or searches were charged. Returns the messages whose sum
/// changed, to publish once the transaction commits. It locks the job's
/// conversation first, as any write into it does, unless no failure's sum
/// covers the prompt. Best effort, as [`stamp`].
pub(crate) async fn refresh(
    transaction: &Transaction<'_>,
    project_id: &Uuid,
    job_id: &Uuid,
) -> ApiResult<Vec<ConversationMessageRow>> {
    Ok(best_effort(
        transaction,
        job_id,
        refresh_for_job(transaction, project_id, job_id),
    )
    .await?
    .unwrap_or_default())
}

/// Drops the copy a client's own record brings along: only the controller
/// says what a message cost, and a member could otherwise put "This message
/// used no credits." under a failure in an agent's name.
pub(crate) fn strip_claims(metadata: &mut JsonValue) {
    if let Some(map) = metadata.as_object_mut() {
        map.remove(MESSAGE_CREDITS_KEY);
    }
}

/// [`refresh`] in a transaction of its own, then publishes what changed: for
/// a refund or a charge written where no message is returned (an expiry
/// sweep, the end of a browser turn whose machine stopped, a completion's
/// settlement). A failure is logged.
pub(crate) async fn refresh_and_publish(state: &AppState, project_id: Uuid, job_id: Uuid) {
    let refreshed = async {
        let mut connection = state.pool.get().await.map_err(|error| {
            internal_error(format!(
                "failed to get a connection for a message's credits: {error}"
            ))
        })?;
        let transaction = connection.transaction().await.map_err(|error| {
            internal_error(format!("failed to start a message's credits: {error}"))
        })?;
        let refreshed = refresh(&transaction, &project_id, &job_id).await?;
        transaction.commit().await.map_err(|error| {
            internal_error(format!("failed to commit a message's credits: {error}"))
        })?;
        ApiResult::Ok(refreshed)
    }
    .await;
    match refreshed {
        Ok(messages) => {
            for message in &messages {
                crate::conversations::publish_conversation_message_event(&state.events, message);
            }
        }
        Err((status, Json(error))) => warn!(
            project_id = %project_id,
            job_id = %job_id,
            status = status.as_u16(),
            error = %error.message,
            "could not write a message's credits again after its refund or charge"
        ),
    }
}

/// The job a failure message is the end of: its `jobId`, when the message is
/// a failure.
fn failed_job_of(map: &JsonMap<String, JsonValue>) -> Option<Uuid> {
    let field = |key: &str| {
        map.get(key)
            .and_then(JsonValue::as_str)
            .map(|value| value.trim().to_ascii_lowercase())
    };
    if field("outcome").as_deref() != Some("failed")
        || field("messageType").as_deref() != Some("error")
    {
        return None;
    }
    map.get("jobId")
        .and_then(JsonValue::as_str)
        .and_then(|value| Uuid::parse_str(value.trim()).ok())
}

/// Runs `work` in a savepoint, and rolls a failed statement back instead of
/// failing the caller's transaction.
async fn best_effort<T>(
    transaction: &Transaction<'_>,
    job_id: &Uuid,
    work: impl std::future::Future<Output = ApiResult<T>>,
) -> ApiResult<Option<T>> {
    transaction
        .batch_execute("savepoint message_credits")
        .await
        .map_err(|error| internal_error(format!("failed to open a message's credits: {error}")))?;
    match work.await {
        Ok(value) => {
            transaction
                .batch_execute("release savepoint message_credits")
                .await
                .map_err(|error| {
                    internal_error(format!("failed to keep a message's credits: {error}"))
                })?;
            Ok(Some(value))
        }
        Err((status, Json(error))) => {
            warn!(
                job_id = %job_id,
                status = status.as_u16(),
                error = %error.message,
                "could not add up what a message cost; its failure says nothing of credits"
            );
            transaction
                .batch_execute(
                    "rollback to savepoint message_credits;
                     release savepoint message_credits",
                )
                .await
                .map_err(|error| {
                    internal_error(format!("failed to roll back a message's credits: {error}"))
                })?;
            Ok(None)
        }
    }
}

/// The sum for a failure of job `job_id`, or None for a job that did not run
/// on Instafy AI, a team plan's, or one whose message cannot be added up.
async fn sum_for_job(
    transaction: &Transaction<'_>,
    project_id: &Uuid,
    job_id: &Uuid,
) -> ApiResult<Option<JsonValue>> {
    let Some(job) = transaction
        .query_opt(
            "select conversation_id, payload from agent_jobs where id = $1 and project_id = $2",
            &[job_id, project_id],
        )
        .await
        .map_err(|error| internal_error(format!("failed to read a failed turn's job: {error}")))?
    else {
        return Ok(None);
    };
    let payload = job.get::<_, PgJson<JsonValue>>("payload").0;
    let ran_on_instafy_ai = payload
        .pointer("/metadata/managedAiUsed")
        .and_then(JsonValue::as_bool)
        .unwrap_or(false);
    let in_a_team_plan = ["multiAgentPlan", "multi_agent_plan"]
        .iter()
        .any(|key| payload.pointer(&format!("/metadata/{key}")).is_some());
    let Some(conversation_id) = job.get::<_, Option<Uuid>>("conversation_id") else {
        return Ok(None);
    };
    if !ran_on_instafy_ai || in_a_team_plan {
        return Ok(None);
    }
    let prompts = transaction
        .query(MESSAGE_PROMPTS_SQL, &[&conversation_id, job_id])
        .await
        .map_err(|error| {
            internal_error(format!("failed to read the parts of a message: {error}"))
        })?;
    let mut prompt_ids = Vec::with_capacity(prompts.len());
    let mut since: Option<DateTime<Utc>> = None;
    for row in &prompts {
        // A part whose prompt is gone cannot be added up.
        let Some(sent_at) = row.get::<_, Option<DateTime<Utc>>>("created_at") else {
            return Ok(None);
        };
        prompt_ids.push(row.get::<_, Uuid>("id"));
        since = Some(since.map_or(sent_at, |earliest| earliest.min(sent_at)));
    }
    let Some(since) = since else {
        return Ok(None);
    };
    let used = credits_used(transaction, project_id, &prompt_ids, since).await?;
    Ok(Some(json!({ "used": used, "promptIds": prompt_ids })))
}

/// What prompts `prompt_ids`, the first sent at `since`, cost in all: their
/// ledger rows added up, as credits used.
async fn credits_used(
    transaction: &Transaction<'_>,
    project_id: &Uuid,
    prompt_ids: &[Uuid],
    since: DateTime<Utc>,
) -> ApiResult<i64> {
    let reasons: Vec<&str> = crate::credits::MANAGED_AI_TURN_REASONS
        .iter()
        .copied()
        .chain([crate::credits::MANAGED_AI_WEB_SEARCH_REASON])
        .collect();
    let prompts: Vec<String> = prompt_ids.iter().map(Uuid::to_string).collect();
    let from = since - ChronoDuration::minutes(LEDGER_MARGIN_MINUTES);
    let delta: i64 = transaction
        .query_one(LEDGER_SUM_SQL, &[project_id, &reasons, &from, &prompts])
        .await
        .map_err(|error| internal_error(format!("failed to add up what a message cost: {error}")))?
        .get("delta");
    Ok(-delta)
}

/// The failures of conversation `conversation_id` written since `since` whose
/// sum covers prompt `prompt_id` ([`SUMS_OF_PROMPT_SQL`]).
async fn sums_of_prompt(
    transaction: &Transaction<'_>,
    conversation_id: &Uuid,
    prompt_id: &Uuid,
    since: &DateTime<Utc>,
) -> ApiResult<Vec<tokio_postgres::Row>> {
    transaction
        .query(
            SUMS_OF_PROMPT_SQL,
            &[conversation_id, &prompt_id.to_string(), since],
        )
        .await
        .map_err(|error| {
            internal_error(format!("failed to read the failures of a message: {error}"))
        })
}

async fn refresh_for_job(
    transaction: &Transaction<'_>,
    project_id: &Uuid,
    job_id: &Uuid,
) -> ApiResult<Vec<ConversationMessageRow>> {
    let Some(job) = transaction
        .query_opt(REFUNDED_JOB_SQL, &[job_id, project_id])
        .await
        .map_err(|error| internal_error(format!("failed to read a refunded turn: {error}")))?
    else {
        return Ok(Vec::new());
    };
    let Some(conversation_id) = job.get::<_, Option<Uuid>>("conversation_id") else {
        return Ok(Vec::new());
    };
    let prompt_id: Uuid = job.get("prompt_id");
    let sent_at: DateTime<Utc> = job.get("created_at");
    // A charge follows nearly every turn on Instafy AI, and most messages have
    // no failure with a sum: those take no lock. A failure whose own refund
    // brought its sum to nothing holds the team's ledger until it commits, so
    // a charge after that refund, and this read, come after it.
    if sums_of_prompt(transaction, &conversation_id, &prompt_id, &sent_at)
        .await?
        .is_empty()
    {
        return Ok(Vec::new());
    }
    crate::conversations::lock_conversations_for_writes(transaction, &[conversation_id]).await?;
    let sums = sums_of_prompt(transaction, &conversation_id, &prompt_id, &sent_at).await?;
    let mut changed = Vec::new();
    for row in &sums {
        let message_id: Uuid = row.get("id");
        let stored = row
            .get::<_, Option<PgJson<JsonValue>>>("used")
            .and_then(|used| used.0.as_i64());
        let prompt_ids: Option<Vec<Uuid>> = row
            .get::<_, Option<PgJson<JsonValue>>>("prompt_ids")
            .and_then(|ids| ids.0.as_array().cloned())
            .map(|ids| {
                ids.iter()
                    .filter_map(JsonValue::as_str)
                    .filter_map(|id| Uuid::parse_str(id).ok())
                    .collect()
            });
        let Some(prompt_ids) = prompt_ids.filter(|ids| !ids.is_empty()) else {
            continue;
        };
        let Some(since) = transaction
            .query_one(
                "select min(created_at) as since, count(*) as found
                   from prompts where id = any($1)",
                &[&prompt_ids],
            )
            .await
            .map_err(|error| {
                internal_error(format!("failed to read the prompts of a message: {error}"))
            })
            .map(|row| {
                (row.get::<_, i64>("found") == prompt_ids.len() as i64)
                    .then(|| row.get::<_, Option<DateTime<Utc>>>("since"))
                    .flatten()
            })?
        else {
            continue;
        };
        let used = credits_used(transaction, project_id, &prompt_ids, since).await?;
        if stored == Some(used) {
            continue;
        }
        let updated = transaction
            .query_one(
                "update conversation_messages
                    set metadata = jsonb_set(metadata, '{messageCredits,used}', to_jsonb($2::bigint))
                  where id = $1
                  returning id, conversation_id, project_id, session_id, created_by, prompt_id,
                            run_id, role, content, metadata, created_at",
                &[&message_id, &used],
            )
            .await
            .map_err(|error| {
                internal_error(format!("failed to write a message's credits again: {error}"))
            })?;
        changed.push(map_conversation_message_row(&updated));
    }
    Ok(changed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_failure_with_its_job_gets_a_sum() {
        let job_id = Uuid::new_v4();
        let failure = json!({
            "source": "agent",
            "outcome": "failed",
            "messageType": "error",
            "jobId": job_id.to_string(),
        });
        assert_eq!(failed_job_of(failure.as_object().unwrap()), Some(job_id));
        for metadata in [
            json!({ "outcome": "succeeded", "jobId": job_id.to_string() }),
            json!({ "outcome": "failed", "jobId": job_id.to_string() }),
            json!({ "outcome": "failed", "messageType": "status", "jobId": job_id.to_string() }),
            json!({ "outcome": "failed", "messageType": "error" }),
            json!({ "outcome": "failed", "messageType": "error", "jobId": "job-1" }),
        ] {
            assert_eq!(
                failed_job_of(metadata.as_object().unwrap()),
                None,
                "{metadata}"
            );
        }
    }

    #[test]
    fn a_message_a_client_records_carries_no_sum() {
        for trusted_service_role in [false, true] {
            let recorded = crate::conversations::sanitize_client_recorded_message_metadata(
                json!({
                    "source": "agent",
                    "outcome": "failed",
                    "messageType": "error",
                    "jobId": Uuid::new_v4().to_string(),
                    MESSAGE_CREDITS_KEY: { "used": 0, "promptIds": [Uuid::new_v4().to_string()] },
                }),
                trusted_service_role,
            );
            assert_eq!(recorded.get(MESSAGE_CREDITS_KEY), None, "{recorded}");
            assert_eq!(recorded["messageType"], json!("error"), "{recorded}");
        }
    }
}
