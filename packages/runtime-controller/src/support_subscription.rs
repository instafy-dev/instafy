//! A private operator may pin one Support automation to a single ChatGPT
//! subscription. The pin survives scheduler restarts and client settings edits.
//! Never trust prompt metadata, the selected agent, or a job marker alone.
use super::*;
use tokio_postgres::Transaction;

pub(super) const PIN: &str = "supportSubscription";
pub(crate) const GRANT: &str = "CODEX_SUPPORT_SUBSCRIPTION_ONLY";
pub(crate) const SCOPE: &str = "support.event";
pub(crate) const JOB_MARKER: &str = "support_subscription_only";
type ResultOf<T> = Result<T, (StatusCode, Json<ApiError>)>;

// Shared by scheduler selection, transactional binding and live lease checks.
// A UUID permits ordinary Support events. Version 1 accepts one exact
// reproduction. Version 2 accepts fresh submissions with their own consent
// on one route. Compare JSON numbers directly so malformed metadata cannot
// cause a cast error and interrupt the scheduler for other destinations.
pub(super) const PIN_MATCH: &str = "(
    a.metadata->'supportSubscription'=to_jsonb(login.id)
    or (e.kind='submitted' and e.source_id=e.report_id
        and (e.job_id is not null or (a.last_run_at is null and not exists (
            select 1 from support_automation_events used
             where used.route_id=r.id and used.run_id is not null)))
        and exists (
            select 1 from support_automation_reproductions s
             where s.submission_id=e.id and a.metadata->'supportSubscription'=jsonb_build_object(
               'schemaVersion',1,'credentialId',login.id,'reporterId',r.reporter_id,
               'oneSubmissionSha256',encode(sha256(convert_to(s.steps,'UTF8')),'hex'))
               -- Do not pick a winner among identical submissions, even if a
               -- reply superseded the first one. Preserve an existing lease.
               and (e.job_id is not null or not exists (
                 select 1 from support_automation_events other
                 join support_automation_reproductions other_steps on other_steps.submission_id=other.id
                 where other.route_id=r.id and other.id<>e.id and other_steps.steps=s.steps
               ))
        ))
    or (e.kind='submitted' and e.source_id=e.report_id
        and exists (
            select 1 from support_automation_reproductions s
            cross join lateral (
                select a.metadata#>'{supportSubscription,enrolledAtMicros}' as start_us
            ) enrollment
             where s.submission_id=e.id
               and a.metadata->'supportSubscription'=jsonb_build_object(
                   'schemaVersion',2,'credentialId',login.id,'reporterId',r.reporter_id,
                   'routeId',r.id,'requireSharedSteps',true,'enrolledAtMicros',start_us)
               and jsonb_typeof(start_us)='number' and start_us::text ~ '^[0-9]+$'
               and start_us>=to_jsonb(extract(epoch from a.created_at)*1000000)
               and start_us<to_jsonb(extract(epoch from e.activity_at)*1000000)
             for share of s skip locked
        ))
)";

// A downgrade to a UUID would otherwise still match an existing version 2
// lease. Keep only a fingerprint of its policy in the controller job.
pub(super) const ENROLLMENT: &str =
    "case when a.metadata#>'{supportSubscription,schemaVersion}'='2'::jsonb
    then encode(sha256(convert_to((a.metadata->'supportSubscription')::text,'UTF8')),'hex') end";

fn unavailable() -> (StatusCode, Json<ApiError>) {
    crate::forbidden("Private Support subscription unavailable")
}

/// Recheck after the conversation fence, before dispatch can reserve credits.
/// A retry or other send without the scheduler's exact claim cannot take over
/// this conversation, including after a route has been removed.
pub(crate) async fn authorize_dispatch(
    tx: &Transaction<'_>,
    conversation: Uuid,
    owner: Option<Uuid>,
    expected: Option<Uuid>,
) -> ResultOf<()> {
    let row = tx
        .query_opt(
            "select coalesce(a.metadata->'supportSubscription'->>'credentialId',
                             a.metadata->>'supportSubscription') as pin, a.user_id
           from automations a
          where a.conversation_id=$1 and a.metadata ? 'supportSubscription'",
            &[&conversation],
        )
        .await
        .map_err(|_| internal_error("failed to check Support policy"))?;
    let Some(row) = row else {
        return if expected.is_none() {
            Ok(())
        } else {
            Err(unavailable())
        };
    };
    let id = expected
        .filter(|id| !id.is_nil() && !crate::credentials::is_managed_ai_credential_id(id))
        .ok_or_else(unavailable)?;
    let owner = owner
        .filter(|u| *u == row.get::<_, Uuid>("user_id"))
        .ok_or_else(unavailable)?;
    if row.get::<_, Option<String>>("pin") != Some(id.to_string()) {
        return Err(unavailable());
    }
    // Keep ownership, kind, default choice and revocation fixed through commit.
    let login = tx
        .query_opt(
            "select limit_resets_at, subscription_usage, statement_timestamp() as now
           from user_credentials
          where id=$1 and user_id=$2 and kind='codex_auth_json' and is_default
            and revoked_at is null for share",
            &[&id, &owner],
        )
        .await
        .map_err(|_| internal_error("failed to check Support subscription"))?
        .ok_or_else(unavailable)?;
    require_subscription_capacity(login)
}

// A limit can appear after dispatch, including while a hosted runtime
// starts. Check the same locked login on lease and renewal as at dispatch.
fn require_subscription_capacity(login: tokio_postgres::Row) -> ResultOf<()> {
    let usage: Option<JsonValue> = login.get("subscription_usage");
    if crate::sign_in_room::credential_limit(
        login.get("limit_resets_at"),
        usage.as_ref(),
        login.get("now"),
    )
    .is_some()
    {
        return Err(unavailable());
    }
    Ok(())
}

/// Write a controller-only, top-level marker in the job/event transaction.
/// Lease retries retain it even if the route is retired or the login deleted.
pub(super) async fn bind_job(
    tx: &Transaction<'_>,
    job: Uuid,
    login: Uuid,
    automation: Uuid,
) -> ResultOf<()> {
    tx.query_opt(
        &format!("update agent_jobs j set payload=jsonb_set(j.payload,'{{support_subscription_only}}','true')
                 || jsonb_strip_nulls(jsonb_build_object('support_enrollment',{ENROLLMENT}))
           from automations a
          where a.id=$3 and a.conversation_id=j.conversation_id
            and j.id=$1 and j.credential_id=$2 and j.engine is null and j.grant_ids is null
            and j.persistent_model_requests is null and j.intent='feature' returning j.id"),
        &[&job, &login, &automation],
    )
    .await
    .map_err(|_| internal_error("failed to bind Support subscription"))?
    .ok_or_else(unavailable)?;
    Ok(())
}

/// All ordinary jobs avoid another query. Only a successful private event
/// lookup can mint the strict audience or return its trusted model settings.
pub(crate) async fn check_job(
    tx: &Transaction<'_>,
    job: Uuid,
    credential: Option<Uuid>,
    payload: &JsonValue,
) -> ResultOf<bool> {
    if payload.get(JOB_MARKER).is_none() {
        return Ok(false);
    }
    if payload[JOB_MARKER] != true {
        return Err(unavailable());
    }
    require_bound_job(tx, job, credential).await?;
    Ok(true)
}

pub(super) async fn require_bound_job(
    tx: &Transaction<'_>,
    job: Uuid,
    credential: Option<Uuid>,
) -> ResultOf<()> {
    let id = credential
        .filter(|id| !id.is_nil() && !crate::credentials::is_managed_ai_credential_id(id))
        .ok_or_else(unavailable)?;
    // The caller already holds the job lock. Keep enrollment and login fixed
    // through commit. A concurrent withdrawal must deny access immediately,
    // without waiting in the opposite order from a scheduler or owner edit.
    tx.query_opt(
        &format!(
            "select login.limit_resets_at, login.subscription_usage, statement_timestamp() as now
           from agent_jobs j
           join support_automation_events e on e.job_id=j.id and e.run_id=j.run_id
           join support_automation_routes r on r.id=e.route_id and r.enabled
                and r.project_id=j.project_id and r.conversation_id=j.conversation_id
           join bug_reports b on b.id=e.report_id and b.user_id=r.reporter_id
                and r.project_id is distinct from b.project_id
                and (r.all_source_projects or r.source_project_id is not distinct from b.project_id)
           join automations a on a.id=r.automation_id and a.user_id=r.owner_id
                and a.project_id=r.project_id and a.conversation_id=r.conversation_id
                and a.status='active' and a.result_visibility='private' and a.mode='prompt'
           join user_credentials login on login.id=j.credential_id and login.user_id=r.owner_id
                and {PIN_MATCH}
                and login.kind='codex_auth_json' and login.revoked_at is null and login.is_default
          where j.id=$1 and j.credential_id=$2 and j.status='leased'
            and j.engine is null and j.grant_ids is null and j.persistent_model_requests is null
            and j.intent='feature' and j.payload->'support_subscription_only'='true'::jsonb
            and j.payload->>'support_enrollment' is not distinct from ({ENROLLMENT})
            and j.lease_expires_at>clock_timestamp() for share of login,a,r skip locked"
        ),
        &[&job, &id],
    )
    .await
    .map_err(|_| internal_error("failed to check Support job subscription"))?
    .ok_or_else(unavailable)
    .and_then(require_subscription_capacity)
}
