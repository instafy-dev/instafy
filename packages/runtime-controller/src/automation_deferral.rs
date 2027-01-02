//! A quiet recurring prompt can request one later slot from its own schedule.
//! The launch, not an id supplied by the agent, binds the schedule to the job.
use super::*;
use tokio_postgres::Transaction;

type ApiResult<T> = Result<T, (StatusCode, Json<ApiError>)>;
pub(super) const MARKER: &str = "automationCheckSlots";
const LIMIT: i32 = 7;

pub(super) fn eligible(mode: &str, schedule: &str, visibility: &str, quiet: bool) -> bool {
    mode == MODE_PROMPT
        && matches!(schedule, "hourly" | "weekly")
        && visibility == RESULT_VISIBILITY_PRIVATE
        && quiet
}

pub(super) fn validate(
    limit: i32,
    mode: &str,
    schedule: &str,
    visibility: &str,
    quiet: bool,
    metadata: &JsonValue,
) -> ApiResult<()> {
    if limit != 0
        && (!(1..=LIMIT).contains(&limit)
            || !eligible(mode, schedule, visibility, quiet)
            || crate::dispatch::agent_selection_handles(metadata).len() != 1)
    {
        return Err(bad_request("maxSkippedRuns requires a private quiet recurring prompt with one agent and a limit from 0 to 7"));
    }
    Ok(())
}

pub(crate) fn adaptive(payload: &JsonValue) -> bool {
    crate::group_participation::job_payload_marks_quiet_automation(payload)
        && payload["metadata"][MARKER].is_array()
}

pub(super) async fn authorize_management(
    tx: &Transaction<'_>,
    state: &AppState,
    context: &RequestContext,
) -> ApiResult<Option<ActiveJobAuthorization>> {
    let job =
        authorize_active_job_if_scoped(tx, state, context, ActiveJobProjectAccess::Write).await?;
    if job.as_ref().is_some_and(|job| job.adaptive_automation) {
        return Err(crate::forbidden(
            "This run can only ask to defer its own next check",
        ));
    }
    Ok(job)
}

// A delegated turn may have the same owner but no scheduling authority.
// Use the same controller-issued user-turn binding as space connections.
pub(super) async fn require_user_turn(
    tx: &Transaction<'_>,
    job: &ActiveJobAuthorization,
    limit: i32,
) -> ApiResult<()> {
    if limit == 0 {
        return Ok(());
    }
    let interactive = tx.query_opt(
        "select 1 from agent_jobs where id=$1 and parent_job_id is null and plan_group_id is null
         and payload #> '{metadata,_controllerGoal,userTurn}'='true'::jsonb
         and payload #>> '{metadata,_controllerGoal,ownerUserId}'=$2::uuid::text
         and payload #>> '{metadata,_controllerGoal,takesOver}' is null
         and payload #>> '{metadata,automation}' is null
         and payload #>> '{metadata,spaceReview}' is null",
        &[&job.job_id, &job.subject_user_id],
    ).await.map_err(|e| internal_error(format!("check schedule authority: {e}")))?;
    if interactive.is_none() || job.subject_context().is_service_role {
        return Err(crate::forbidden(
            "This schedule requires a direct request from its owner",
        ));
    }
    Ok(())
}

// List actual instants, including weekday gaps and daylight saving changes.
// Slot zero is the usual next check. All other slots are strictly later.
pub(super) fn slots(record: &AutomationRecord, first: DateTime<Utc>) -> Vec<DateTime<Utc>> {
    let mut at = first;
    let mut slots = vec![at];
    for _ in 0..record.max_skipped_runs {
        let next = match record.schedule_kind.as_str() {
            "weekly" => compute_next_weekly_run_at(
                at,
                parse_tz(&record.timezone).unwrap_or(chrono_tz::UTC),
                &record.by_day,
                record.by_hour,
                record.by_minute,
            ),
            "hourly" => at.checked_add_signed(ChronoDuration::hours(i64::from(
                record.interval_hours.unwrap_or_default(),
            ))),
            _ => None,
        };
        let Some(next) = next.filter(|next| *next > at) else {
            break;
        };
        at = next;
        slots.push(at);
    }
    slots
}

pub(crate) fn instructions(metadata: &JsonValue) -> Option<String> {
    let choices = metadata[MARKER].as_array()?;
    if !(2..=LIMIT as usize + 1).contains(&choices.len()) {
        return None;
    }
    let choices = choices
        .iter()
        .enumerate()
        .map(|(i, at)| {
            let at = at.as_str()?.parse::<DateTime<Utc>>().ok()?;
            Some(format!("{i} = {}", at.format("%Y-%m-%d %H:%M UTC")))
        })
        .collect::<Option<Vec<_>>>()?
        .join(", ");
    Some(format!("Your next scheduled check is 0. Available checks: {choices}. Keep 0 by default. Only after a complete check with nothing to report, if evidence shows waiting is safe and another check sooner would add no value, request a later slot with `instafy automations defer --skip N --json` using its number above. Never defer past a needed action. Only a successful NO_RESPONSE applies it. Do not edit schedules."))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Request {
    skip: i32,
}

pub(super) async fn request(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Request>,
) -> ApiResult<Json<JsonValue>> {
    let context = authenticate_request(&state.config, &headers).await?;
    let mut conn = state
        .pool
        .get()
        .await
        .map_err(|e| internal_error(format!("deferral connection: {e}")))?;
    let tx = conn
        .transaction()
        .await
        .map_err(|e| internal_error(format!("deferral transaction: {e}")))?;
    let denied = || crate::forbidden("No eligible scheduled check on this lease");
    let job = authorize_active_job_if_scoped(&tx, &state, &context, ActiveJobProjectAccess::Write)
        .await?
        .filter(|j| {
            j.adaptive_automation
                && !j.space_review
                && !j.subject_context().is_service_role
                && j.plan_group_id.is_none()
                && j.conversation_id == j.root_conversation_id
        })
        .ok_or_else(denied)?;
    let lease = job.lease();
    let row = tx.query_opt(
        "select a.* from agent_jobs j join automations a on a.deferrable_job_id=j.id
         and a.project_id=j.project_id and a.conversation_id=j.conversation_id
         where j.id=$1 and j.status='leased' and j.lease_attempts=$2 and j.leased_by_runtime_id=$3
           and j.lease_expires_at>clock_timestamp() and a.user_id=$4 and a.project_id=$5 and a.conversation_id=$6
           and a.status='active' and a.max_skipped_runs>0 and a.locked_until is null
           and a.next_run_at>clock_timestamp()
           and not exists(select from support_automation_routes where automation_id=a.id)
         for update of j,a skip locked",
        &[&job.job_id,&lease.attempt,&lease.runtime_id,&job.subject_user_id,&job.project_id,&job.conversation_id],
    ).await.map_err(|e| internal_error(format!("check automation deferral: {e}")))?.ok_or_else(denied)?;
    let record = row_to_record(&row);
    // A private automation thread, unlike a recommendation, may have a null root ID.
    support::require_private_thread(
        &tx,
        job.project_id,
        job.subject_user_id,
        job.conversation_id,
    )
    .await?;
    let first = record.next_run_at.ok_or_else(denied)?;
    let requested = slots(&record, first)
        .get(body.skip as usize)
        .copied()
        .filter(|_| body.skip > 0)
        .ok_or_else(|| bad_request("skip must identify an allowed later check"))?;
    tx.execute(
        "update agent_jobs set payload=jsonb_set(payload,'{automationDeferral}',$2) where id=$1",
        &[
            &job.job_id,
            &PgJson(json!({"attempt":lease.attempt,"next":first,"until":requested})),
        ],
    )
    .await
    .map_err(|e| internal_error(format!("save automation deferral: {e}")))?;
    tx.commit()
        .await
        .map_err(|e| internal_error(format!("commit automation deferral: {e}")))?;
    Ok(Json(json!({"skip":body.skip,"nextRunAt":requested})))
}

// Called only for a successful, swallowed quiet answer while holding the job
// lock. Prefer the normal check if an owner edit or a new claim is in flight.
pub(crate) async fn apply(
    tx: &Transaction<'_>,
    job: Uuid,
    attempt: i32,
    payload: &JsonValue,
) -> ApiResult<()> {
    let request = &payload["automationDeferral"];
    if request["attempt"] != attempt || !adaptive(payload) {
        return Ok(());
    }
    let when = |key: &str| request[key].as_str()?.parse::<DateTime<Utc>>().ok();
    let (Some(next), Some(until)) = (when("next"), when("until")) else {
        return Ok(());
    };
    tx.execute(
        "update automations set next_run_at=$3, deferrable_job_id=null
         where id=(select a.id from automations a join agent_jobs j on j.id=a.deferrable_job_id
            where j.id=$1 and j.status='completed' and a.conversation_id=j.conversation_id
              and a.user_id::text=j.payload->>'user_id' and a.project_id=j.project_id
              and a.status='active' and a.locked_until is null and a.max_skipped_runs>0
              and a.next_run_at=$2 and a.next_run_at>clock_timestamp()
              and not exists(select from support_automation_routes where automation_id=a.id)
            for update of a skip locked)",
        &[&job, &next, &until],
    )
    .await
    .map_err(|e| internal_error(format!("apply automation deferral: {e}")))?;
    Ok(())
}

#[cfg(test)]
#[path = "automation_deferral_tests.rs"]
mod tests;
