//! Private, opt-in support triggers. Only the opaque event ID crosses into dispatch.
use super::*;
use tokio_postgres::Transaction;

type ApiResult<T> = Result<T, (StatusCode, Json<ApiError>)>;

// Availability exposes only a boolean. Recheck the exact destination when
// saving explicit consent, including a paused route with a pending queue.
pub(crate) const REPRODUCTION_ROUTE: &str = "select r.id from support_automation_routes r
       join automations a on a.id=r.automation_id and a.user_id=r.owner_id
            and a.project_id=r.project_id and a.conversation_id=r.conversation_id
       join conversations c on c.id=r.conversation_id and c.project_id=r.project_id
            and c.created_by=r.owner_id and c.visibility='private' and c.thread_kind='automation'
            and c.parent_conversation_id is null and coalesce(c.root_conversation_id,c.id)=c.id
      where r.enabled and r.reporter_id=$1 and r.project_id is distinct from $2
        and (r.all_source_projects or r.source_project_id is not distinct from $2)
        and a.status in ('active','paused') and a.mode='prompt' and a.result_visibility='private'
        and (select count(*)=1 and bool_and(p.user_id=r.owner_id and p.role='owner')
               from conversation_participants p where p.conversation_id=c.id)";

pub(crate) async fn share_reproduction(
    transaction: &Transaction<'_>,
    report: Uuid,
    reporter: Uuid,
    source: Option<Uuid>,
    steps: &str,
) -> ApiResult<()> {
    let unavailable = || {
        (
            StatusCode::CONFLICT,
            Json(ApiError::new(
                "private automation unavailable; reopen the report or remove shared steps",
            )),
        )
    };
    let storage_error = |_| internal_error("failed to save reproduction steps");
    let route: Uuid = transaction
        .query_opt(REPRODUCTION_ROUTE, &[&reporter, &source])
        .await
        .map_err(storage_error)?
        .ok_or_else(unavailable)?
        .get(0);
    if transaction
        .execute(
            "insert into support_automation_reproductions (submission_id, steps)
         select id, $3 from support_automation_events
          where route_id=$1 and report_id=$2 and kind='submitted'",
            &[&route, &report, &steps],
        )
        .await
        .map_err(storage_error)?
        != 1
    {
        return Err(unavailable());
    }
    Ok(())
}

pub(crate) async fn enqueue(
    transaction: &Transaction<'_>,
    report_id: Uuid,
    source_id: Uuid,
    kind: &str,
    activity_at: DateTime<Utc>,
) -> ApiResult<Option<Uuid>> {
    // The caller holds the report row. A new customer message supersedes
    // pending work on this case, but never changes a committed run receipt.
    // Each reporter has at most one unretired route. Wake only on insert.
    transaction
        .query_opt(
            "with added as (
           insert into support_automation_events (route_id, report_id, source_id, kind, activity_at)
           select r.id, b.id, $2, $3, $4
             from bug_reports b join support_automation_routes r
               on r.reporter_id=b.user_id and r.project_id is distinct from b.project_id
              and (r.all_source_projects or r.source_project_id is not distinct from b.project_id)
            where b.id=$1 and r.enabled
              and ($3='submitted' or exists (
                  select 1 from support_automation_events
                  where route_id=r.id and report_id=b.id and kind='submitted'))
           on conflict (route_id, source_id) do nothing
           returning route_id
         ), superseded as (
           update support_automation_events e set superseded=true from added
            where e.route_id=added.route_id and e.report_id=$1 and e.source_id<>$2
              and e.run_id is null and not e.superseded
         )
         select r.automation_id from added join support_automation_routes r on r.id=added.route_id",
            &[&report_id, &source_id, &kind, &activity_at],
        )
        .await
        .map(|row| row.map(|r| r.get(0)))
        .map_err(|_| internal_error("failed to queue private support event"))
}

pub(super) const MACHINE: &str = "supportMachine";

#[derive(Clone, Copy, Debug, PartialEq, Deserialize, Serialize)]
#[serde(tag = "mode", rename_all = "camelCase", deny_unknown_fields)]
pub(super) enum Machine {
    Default,
    Private {
        #[serde(rename = "runtimeId")]
        runtime_id: Uuid,
    },
}

pub(super) fn machine_setting(record: &AutomationRecord) -> Option<Machine> {
    if record.mode != MODE_PROMPT
        || record.result_visibility != RESULT_VISIBILITY_PRIVATE
        || record.runtime_mode != "existing"
        || record.runtime_provider.is_some()
        || record.metadata.get(subscription::PIN).is_none()
    {
        return None;
    }
    match record.metadata.get(MACHINE) {
        None => Some(Machine::Default),
        Some(value) => match serde_json::from_value(value.clone()).ok()? {
            choice @ Machine::Private { .. } => Some(choice),
            Machine::Default => None,
        },
    }
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct Claim {
    pub(crate) private_runtime: Option<Uuid>,
    automation_id: Uuid,
    event_id: Uuid,
    pub(crate) subscription: Option<Uuid>,
    locked_until: DateTime<Utc>,
    revision: DateTime<Utc>,
}

pub(super) async fn is_bound(transaction: &Transaction<'_>, id: Uuid) -> ApiResult<bool> {
    transaction
        .query_one(
            "select exists(select 1 from support_automation_routes where automation_id=$1)",
            &[&id],
        )
        .await
        .map(|row| row.get(0))
        .map_err(|_| internal_error("failed to check support binding"))
}

pub(super) async fn claim(
    state: &AppState,
    only: Option<Uuid>,
) -> anyhow::Result<Vec<AutomationRecord>> {
    // At most one event per destination. Different schedulers can take
    // different destinations. A crashed scheduler loses its lease as usual.
    let rows = state.pool.get().await?.query(
        &format!("with due as (
           select a.id, pending.id as event_id, login.id as subscription_id
             from support_automation_routes r
             join automations a on a.id=r.automation_id and a.user_id=r.owner_id
                  and a.project_id=r.project_id and a.conversation_id=r.conversation_id
             left join user_credentials login on login.user_id=r.owner_id
                  and login.id::text=coalesce(a.metadata->'supportSubscription'->>'credentialId',
                                               a.metadata->>'supportSubscription')
                  and login.is_default and login.revoked_at is null and login.kind='codex_auth_json'
                  and login.id::text<>$4 and login.id<>'00000000-0000-0000-0000-000000000000'
             join lateral (
                select e.id, e.activity_at from support_automation_events e
                join bug_reports b on b.id=e.report_id
                where e.route_id=r.id and e.run_id is null and not e.superseded
                  and (not (a.metadata ? 'supportSubscription') or (login.id is not null and {}))
                  and b.user_id=r.reporter_id and r.project_id is distinct from b.project_id
                  and (r.all_source_projects or r.source_project_id is not distinct from b.project_id)
                  and b.status<>'resolved' and b.customer_last_message_at=e.activity_at
                order by e.activity_at,e.id limit 1
             ) pending on true
            where r.enabled and ($1::uuid is null or a.id=$1)
              and a.status='active' and a.mode='prompt' and a.result_visibility='private'
              and (a.locked_until is null or a.locked_until<=now())
              and exists (select 1 from projects where id=a.project_id and status<>'deleted')
              and not exists (select 1 from agent_jobs where conversation_id=a.conversation_id
                              and status in ('queued','leased'))
            order by pending.activity_at, pending.id limit $2
            for update of a skip locked
         )
         update automations a set locked_until=now()+($3::bigint * interval '1 second')
          from due where a.id=due.id returning a.*, due.event_id, due.subscription_id",
          subscription::PIN_MATCH),
        &[&only, &AUTOMATION_SCHEDULER_BATCH_SIZE, &AUTOMATION_SCHEDULER_LOCK_SECONDS,
          &crate::config::MANAGED_AI_CREDENTIAL_ID],
    ).await?;
    Ok(rows
        .iter()
        .filter_map(|row| {
            let mut record = row_to_record(row);
            // Never interpret a damaged or incompatible binding as Default.
            let private_runtime = if record.metadata.get(MACHINE).is_some() {
                let Some(Machine::Private { runtime_id }) = machine_setting(&record) else {
                    return None;
                };
                Some(runtime_id)
            } else {
                None
            };
            let event_id: Uuid = row.get("event_id");
            record.support_claim = Some(Claim {
                private_runtime,
                automation_id: record.id,
                event_id,
                subscription: row.get("subscription_id"),
                locked_until: row.get("locked_until"),
                revision: record.updated_at,
            });
            record
                .prompt_text
                .push_str(&format!("\n\nPrivate support event reference: {event_id}"));
            // No client message id, dispatch overrides or multi-agent fanout.
            // Preserve the controller's origin marker for agent-created prompts.
            let mut metadata = json!({});
            if record.metadata[MADE_BY_AN_AGENTS_JOB_KEY] == true {
                metadata[MADE_BY_AN_AGENTS_JOB_KEY] = json!(true);
            }
            record.metadata = metadata;
            record.silent_when_nothing_to_report = false;
            Some(record)
        })
        .collect())
}

pub(super) async fn require_private_thread(
    transaction: &Transaction<'_>,
    project: Uuid,
    owner: Uuid,
    conversation: Uuid,
) -> ApiResult<()> {
    // Prompt automations can have a NULL root id. Lock the root before
    // looking at participants, including participants added during startup.
    let thread = transaction
        .query_opt(
            "select id from conversations where id=$1 and project_id=$2 and created_by=$3
           and visibility='private' and thread_kind='automation'
           and parent_conversation_id is null and coalesce(root_conversation_id,id)=id
         for update",
            &[&conversation, &project, &owner],
        )
        .await
        .map_err(|_| internal_error("failed to lock support thread"))?;
    let has_owner_only: bool = transaction
        .query_one(
            "select count(*)=1 and bool_and(user_id=$2 and role='owner')
           from conversation_participants where conversation_id=$1",
            &[&conversation, &owner],
        )
        .await
        .map_err(|_| internal_error("failed to check support thread"))?
        .get(0);
    if thread.is_none() || !has_owner_only {
        return Err(crate::forbidden("private support thread unavailable"));
    }
    Ok(())
}

impl Claim {
    // Called under the conversation dispatch fence. The job, its receipt
    // and lease release commit together, even if the response is lost.
    // Owner edits lock the automation before the thread. Skip an edit in
    // progress rather than waiting on that lock while holding the thread.
    // A follow-up locks the report before its event needs KEY SHARE on the
    // route. NO KEY UPDATE keeps the route fixed without blocking that insert.
    // Local-engine jobs have no active job credential and cannot claim.
    pub(crate) async fn bind_run(
        self,
        transaction: &Transaction<'_>,
        project: Uuid,
        owner: Uuid,
        conversation: Uuid,
        run: Uuid,
        job: Uuid,
    ) -> ApiResult<()> {
        require_private_thread(transaction, project, owner, conversation).await?;
        let valid = transaction.query_opt(
            &format!("select a.id from automations a
              join support_automation_routes r on r.automation_id=a.id and r.enabled
                and r.owner_id=a.user_id and r.project_id=a.project_id and r.conversation_id=a.conversation_id
              join support_automation_events e on e.route_id=r.id and e.id=$2
              left join user_credentials login on login.id=$9::uuid and login.user_id=a.user_id
              join bug_reports b on b.id=e.report_id and b.user_id=r.reporter_id
                and r.project_id is distinct from b.project_id
                and (r.all_source_projects or r.source_project_id is not distinct from b.project_id)
             where a.id=$1 and a.project_id=$3 and a.user_id=$4 and a.conversation_id=$5
               and a.locked_until=$6 and a.locked_until>clock_timestamp() and a.updated_at=$7
               and (case when $10::uuid is null then not (a.metadata ? 'supportMachine')
                     else a.runtime_mode='existing' and a.runtime_provider is null
                       and a.metadata->'supportMachine'=jsonb_build_object('mode','private','runtimeId',$10::uuid)
                     end)
               and (case when $9::uuid is null then not (a.metadata ? 'supportSubscription')
                         else login.id is not null and {} end)
               and a.status='active' and a.mode='prompt' and a.result_visibility='private'
               and b.status<>'resolved' and b.customer_last_message_at=e.activity_at
               and not exists (select 1 from agent_jobs where conversation_id=$5
                   and status in ('queued','leased') and run_id is distinct from $8)
             for update of a skip locked for no key update of r for update of b", subscription::PIN_MATCH),
            &[&self.automation_id, &self.event_id, &project, &owner, &conversation,
              &self.locked_until, &self.revision, &run, &self.subscription, &self.private_runtime],
        ).await.map_err(|_| internal_error("failed to check support dispatch"))?;
        if valid.is_none()
            || transaction
                .execute(
                    "update support_automation_events e set run_id=$2, job_id=$3
                     where e.id=$1 and e.run_id is null and not e.superseded
                       and exists(select 1 from agent_jobs where id=$3 and run_id=$2
                                  and conversation_id=$4 and status='queued' and engine is null)",
                    &[&self.event_id, &run, &job, &conversation],
                )
                .await
                .map_err(|_| internal_error("failed to record support dispatch"))?
                != 1
        {
            return Err((
                StatusCode::CONFLICT,
                Json(ApiError::new("Support dispatch is no longer current.")),
            ));
        }
        if let Some(id) = self.subscription {
            subscription::bind_job(transaction, job, id, self.automation_id).await?;
        }
        transaction
            .execute(
                "update automations set locked_until=null, last_run_at=now(), last_error=null,
                next_run_at=null, updated_at=now() where id=$1",
                &[&self.automation_id],
            )
            .await
            .map_err(|_| internal_error("failed to finalize support dispatch"))?;
        Ok(())
    }

    pub(super) async fn backoff(self, state: &AppState) -> anyhow::Result<()> {
        // A committed dispatch has already released this exact lease. A
        // pre-commit failure keeps the same event pending for a later tick.
        state
            .pool
            .get()
            .await?
            .execute(
                "update automations set locked_until=now()+interval '1 minute',
                last_error='Private support dispatch deferred'
              where id=$1 and locked_until=$2",
                &[&self.automation_id, &self.locked_until],
            )
            .await?;
        Ok(())
    }
}

fn stale_event() -> (StatusCode, Json<ApiError>) {
    (
        StatusCode::CONFLICT,
        Json(ApiError::new("This support event is no longer actionable.")),
    )
}

/// An event reference is a locator, never a credential. Only the leased job
/// recorded at dispatch can claim it. No report fields enter the job receipt.
pub(crate) async fn claim_event(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(event_id): AxumPath<Uuid>,
) -> ApiResult<Json<JsonValue>> {
    access_event(&state, &headers, event_id, EventOperation::Claim).await
}

pub(crate) async fn read_reproduction(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(event_id): AxumPath<Uuid>,
) -> ApiResult<Json<JsonValue>> {
    access_event(&state, &headers, event_id, EventOperation::ReadReproduction).await
}

enum EventOperation {
    Claim,
    ReadReproduction,
}

async fn access_event(
    state: &AppState,
    headers: &HeaderMap,
    event_id: Uuid,
    operation: EventOperation,
) -> ApiResult<Json<JsonValue>> {
    let unavailable = || not_found("support event unavailable");
    // Both endpoints require a controller-signed job credential. Read
    // the lease binding from the same signed payload as the shared claims.
    let bearer = crate::auth::bearer_token(headers).ok_or_else(unavailable)?;
    let signed = crate::tokens::decode_event_token(&state.config, &bearer)?;
    let claims = &signed.claims;
    let storage_error = |_| internal_error("failed to claim support event");
    let mut connection = state
        .pool
        .get()
        .await
        .map_err(|_| internal_error("support storage unavailable"))?;
    let transaction = connection.transaction().await.map_err(storage_error)?;
    let subscription_token = crate::auth::claims_have_scopes(claims, &[subscription::SCOPE]);
    let required = if subscription_token {
        subscription::SCOPE
    } else {
        crate::active_job_auth::ACTIVE_JOB_CONTROLLER_SCOPE
    };
    let job = crate::active_job_auth::authorize_active_job(
        &transaction,
        state,
        claims,
        required,
        ActiveJobProjectAccess::Write,
    )
    .await?;
    if job.subject_context().is_service_role {
        return Err(unavailable());
    }
    require_private_thread(
        &transaction,
        job.project_id,
        job.subject_user_id,
        job.conversation_id,
    )
    .await?;
    // Recheck the live lease after any wait on the conversation lock. Lock
    // both the job and report so a concurrent retry sees the same receipt.
    // Use the same route lock as bind_run so a customer reply can enqueue.
    let row = transaction
        .query_opt(
            "select e.report_id, e.kind, e.activity_at, e.claim_action, e.claimed_version,
                j.payload ? 'support_subscription_only' as subscription_bound,
                j.credential_id, a.metadata ? 'supportSubscription' as subscription_required,
                b.customer_last_message_at, b.updated_at, b.status, b.assignee, b.labels,
                b.duplicate_of is null as original, b.github_issue_url is null as unlinked,
                (select prev.id from support_automation_events prev where prev.route_id=r.id
                  and prev.report_id=b.id and prev.claim_action='investigate') as worker_id
           from support_automation_events e
           join support_automation_routes r on r.id=e.route_id and r.enabled
           join automations a on a.id=r.automation_id and a.user_id=r.owner_id
                and a.project_id=r.project_id and a.conversation_id=r.conversation_id
           join bug_reports b on b.id=e.report_id and b.user_id=r.reporter_id
                and r.project_id is distinct from b.project_id
                and (r.all_source_projects or r.source_project_id is not distinct from b.project_id)
           join agent_jobs j on j.id=e.job_id and j.run_id=e.run_id
                and j.project_id=r.project_id and j.conversation_id=r.conversation_id
          where e.id=$1 and j.id=$2 and r.project_id=$3 and r.owner_id=$4 and r.conversation_id=$5
            and j.status='leased' and j.lease_expires_at>clock_timestamp()
            and a.status='active' and a.result_visibility='private' and a.mode='prompt'
          for update of a skip locked for update of j for no key update of r for update of b,e",
            &[
                &event_id,
                &job.job_id,
                &job.project_id,
                &job.subject_user_id,
                &job.conversation_id,
            ],
        )
        .await
        .map_err(storage_error)?
        .ok_or_else(unavailable)?;
    if subscription_token != row.get::<_, bool>("subscription_bound")
        || subscription_token != row.get::<_, bool>("subscription_required")
    {
        return Err(unavailable());
    }
    if subscription_token {
        subscription::require_bound_job(&transaction, job.job_id, row.get("credential_id")).await?;
    }
    // A runtime can hand off a lease while a request waits for the locks.
    let current = crate::active_job_auth::authorize_active_job(
        &transaction,
        state,
        claims,
        required,
        ActiveJobProjectAccess::Write,
    )
    .await?;
    if current.job_id != job.job_id || current.subject_user_id != job.subject_user_id {
        return Err(unavailable());
    }
    // The run and even the runtime can survive a retry. The job row is
    // locked now. Reject earlier attempts and pre-upgrade event tokens.
    if subscription_token
        && (claims.exp <= Utc::now().timestamp()
            || signed.support_event
                != Some(crate::tokens::SupportEventLease {
                    job_id: current.job_id,
                    attempt: current.lease().attempt,
                }))
    {
        return Err(unavailable());
    }
    // Transaction-start time can predate a wait on the job row. Even a
    // cached receipt needs a live lease when we return it.
    let token_lease = claims
        .lease_id
        .as_ref()
        .map(|lease| Uuid::parse_str(lease))
        .transpose()
        .map_err(|_| unavailable())?;
    let live: bool = transaction.query_one(
        "select exists(select 1 from agent_jobs j join runtimes rt on rt.id=j.leased_by_runtime_id
                       where j.id=$1 and j.lease_expires_at>clock_timestamp()
                         and rt.active_lease_id is not distinct from $2)",
        &[&job.job_id, &token_lease],
    ).await.map_err(storage_error)?.get(0);
    if !live {
        return Err(unavailable());
    }
    let activity: DateTime<Utc> = row.get("activity_at");
    let version: DateTime<Utc> = row.get("updated_at");
    let kind: &str = row.get("kind");
    let status: &str = row.get("status");
    if row.get::<_, Option<DateTime<Utc>>>("customer_last_message_at") != Some(activity)
        || status == "resolved"
        || !row.get::<_, bool>("original")
    {
        return Err(stale_event());
    }
    let worker_id: Option<Uuid> = row.get("worker_id");
    let assignee: Option<&str> = row.get("assignee");
    let labels: JsonValue = row.get("labels");
    let labels = labels.as_array().ok_or_else(stale_event)?;
    if let Some(worker_id) = worker_id {
        // Several workers can share the same assignee. Only the exact
        // earlier investigation can accept a follow-up or replay a receipt.
        let mut workers = labels
            .iter()
            .filter_map(|label| label.as_str()?.trim().strip_prefix("autofix:worker:"));
        let expected = worker_id.to_string();
        if assignee != Some("autofix")
            || workers.next() != Some(expected.as_str())
            || workers.next().is_some()
        {
            return Err(stale_event());
        }
    }
    let action = if let Some(previous) = row.get::<_, Option<&str>>("claim_action") {
        if row.get::<_, Option<DateTime<Utc>>>("claimed_version") != Some(version) {
            return Err(stale_event());
        }
        previous
    } else {
        if matches!(operation, EventOperation::ReadReproduction) {
            return Err(stale_event());
        }
        let (action, claimed_version) = if worker_id.is_none()
            && assignee.is_none()
            && status == "open"
            && kind != "reopened"
            && row.get::<_, bool>("unlinked")
            && labels.iter().all(|l| {
                l.as_str()
                    .is_some_and(|s| !s.trim().starts_with("autofix:"))
            }) {
            let report: Uuid = row.get("report_id");
            let assignment = json!(["autofix:claimed", format!("autofix:worker:{event_id}")]);
            let written = transaction
                .query_opt(
                    "update bug_reports set assignee='autofix', labels=labels || $2::jsonb,
                        updated_at=greatest(clock_timestamp(),updated_at+interval '1 microsecond')
                 where id=$1 and updated_at=$3 and customer_last_message_at=$4
                 returning updated_at",
                    &[&report, &assignment, &version, &activity],
                )
                .await
                .map_err(storage_error)?
                .ok_or_else(stale_event)?;
            ("investigate", written.get::<_, DateTime<Utc>>(0))
        } else if kind != "submitted" && worker_id.is_some() {
            // A follow-up keeps the first worker, labels and PR. This is
            // never permission for a second fix or a customer-visible answer.
            ("reconcile", version)
        } else {
            return Err(stale_event());
        };
        if transaction.execute(
            "update support_automation_events e set claim_action=$2, claimed_at=clock_timestamp(),
                    claimed_version=$3 from agent_jobs j
             where e.id=$1 and e.claim_action is null and j.id=e.job_id
               and j.status='leased' and j.lease_expires_at>clock_timestamp()",
            &[&event_id,&action,&claimed_version],
        ).await.map_err(storage_error)? != 1 {
            return Err(stale_event());
        }
        action
    };
    let mut receipt = json!({
        "eventId": event_id, "kind": kind, "activityAt": activity, "action": action,
    });
    match operation {
        EventOperation::Claim => receipt["claimed"] = json!(true),
        EventOperation::ReadReproduction => {
            // A follow-up never shares the reply. Only the original opt-in
            // projection on this same route and case may be read.
            let shared = transaction.query_opt(
                "select p.steps from support_automation_reproductions p
                 join support_automation_events s on s.id=p.submission_id and s.kind='submitted'
                 join support_automation_events e on e.report_id=s.report_id and e.route_id=s.route_id
                 where e.id=$1",
                &[&event_id],
            ).await.map_err(storage_error)?.ok_or_else(unavailable)?;
            receipt["untrustedSteps"] = json!(shared.get::<_, &str>(0));
        }
    }
    transaction.commit().await.map_err(storage_error)?;
    Ok(Json(receipt))
}
