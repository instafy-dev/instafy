//! Dispatch rechecks the chosen machine because discovery reserves no capacity.
use std::collections::BTreeMap;

use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use chrono::{Duration, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio_postgres::Transaction;
use uuid::Uuid;

use super::{
    db::map_runtime_row, provider::authorize_provider_for_project, runtime_is_private_self_hosted,
    self_hosted_owner_user_id, RuntimeRecord,
};
use crate::{
    active_job_auth::{authorize_active_job_if_scoped, ActiveJobLease, ActiveJobProjectAccess},
    auth::{authenticate_request, require_user_session},
    bad_request,
    dispatch::{runtime_is_dispatch_ready, DISPATCHABLE_RUNTIME_HEARTBEAT_MAX_AGE_SECONDS},
    forbidden, internal_error, multi_agent_settings,
    projects::{ensure_project_read_access, load_project_record},
    state::RuntimeResourceUsageSnapshot,
    ApiError, AppState,
};

type Error = (StatusCode, Json<ApiError>);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Affinity {
    Current,
    Separate,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Placement {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime: Option<Affinity>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_cpu_cores: Option<u32>,
    #[serde(rename = "minMemoryMiB", skip_serializing_if = "Option::is_none")]
    pub min_memory_mib: Option<u32>,
}

impl Placement {
    fn validate(&self, has_parent: bool) -> Result<(), Error> {
        if self.runtime.is_some() && !has_parent {
            return Err(bad_request(
                "Current and separate refer to a running agent's machine.",
            ));
        }
        if self.min_cpu_cores == Some(0)
            || self.min_memory_mib == Some(0)
            || (self.runtime.is_none()
                && self.min_cpu_cores.is_none()
                && self.min_memory_mib.is_none())
        {
            return Err(bad_request(
                "Choose a runtime or specify a positive CPU or memory minimum.",
            ));
        }
        Ok(())
    }

    fn accepts(&self, machine: &Machine, required: Option<Uuid>) -> bool {
        let eligible = match self.runtime {
            Some(Affinity::Current) => machine.current,
            Some(Affinity::Separate) => !machine.current && machine.idle,
            None => machine.idle,
        };
        eligible
            && required.is_none_or(|id| id == machine.record.id)
            && self
                .min_cpu_cores
                .is_none_or(|min| machine.limits.cores >= Some(min))
            && self
                .min_memory_mib
                .is_none_or(|min| machine.limits.memory_mib >= Some(min))
    }
}

#[derive(Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord, Debug)]
struct Limits {
    cores: Option<u32>,
    memory_mib: Option<u32>,
}

impl Limits {
    fn measured(sample: Option<RuntimeResourceUsageSnapshot>) -> Self {
        let Some(sample) = sample.filter(|s| {
            Utc::now() - s.updated_at
                <= Duration::seconds(DISPATCHABLE_RUNTIME_HEARTBEAT_MAX_AGE_SECONDS)
        }) else {
            return Self::default();
        };
        Self {
            cores: sample
                .payload
                .cpu_limit_cores
                .filter(|n| (1.0..=u32::MAX as f64).contains(n))
                .map(|n| n as u32),
            memory_mib: sample
                .payload
                .memory_limit_bytes
                .and_then(|n| u32::try_from(n / (1024 * 1024)).ok())
                .filter(|n| *n > 0),
        }
    }
}

struct Machine {
    record: RuntimeRecord,
    limits: Limits,
    current: bool,
    idle: bool,
}

/// The parent's machine and trust boundary come from the live job, never the message.
async fn parent_machine(
    state: &AppState,
    tx: &Transaction<'_>,
    project: Uuid,
    user: Uuid,
    job: ActiveJobLease,
    delegating: bool,
) -> Result<(Uuid, bool), Error> {
    // Final validation follows the selected runtime lock and holds the
    // parent's runtime and job through commit. Discovery takes no row locks.
    // A progress update may hold the job and be waiting for our conversation.
    // Never wait on it with the conversation locked.
    let lock = if delegating {
        "for share of r, j nowait"
    } else {
        ""
    };
    let row = tx.query_opt(
        &format!("select r.id, r.provider, r.capabilities, j.payload, j.grant_ids is not null as granted
         from runtimes r join agent_jobs j on r.id = j.leased_by_runtime_id and r.project_id = j.project_id
         where j.id = $1 and j.project_id = $2 and j.status = 'leased' and j.engine is null
           and j.lease_expires_at > statement_timestamp()
           and coalesce(j.payload->>'user_id', $3::uuid::text) = $4::uuid::text
           and r.id = $5 and j.lease_attempts = $6
           and r.active_lease_id is not distinct from $7::uuid
           and r.status in ('ready','running','draining')
           and (r.active_lease_id is null or exists (
               select 1 from runtime_leases l where l.id = r.active_lease_id
                 and l.runtime_id = r.id and l.project_id = r.project_id
                 and l.status = 'active' and l.released_at is null
           )) {lock}"),
        &[&job.job_id, &project, &state.config.service_runtime_user_id, &user,
          &job.runtime_id, &job.attempt, &job.runtime_lease_id],
    ).await.map_err(|e| {
        if e.code() == Some(&tokio_postgres::error::SqlState::LOCK_NOT_AVAILABLE) {
            (StatusCode::CONFLICT, Json(ApiError::with_details(
                "The agent is updating its turn. No task was sent. Check capacity again before retrying.",
                "agent_placement_busy", json!({}),
            )))
        } else {
            internal_error(format!("failed to check active agent: {e}"))
        }
    })?
        .ok_or_else(|| forbidden("This agent's turn is no longer active."))?;
    if delegating
        && (row.get::<_, bool>("granted")
            || !crate::agent::can_delegate_placed_message(&row.get("payload")))
    {
        return Err(forbidden(
            "This turn cannot delegate a writable chat message.",
        ));
    }
    let caps: Value = row.get("capabilities");
    let private = runtime_is_private_self_hosted(state, row.get("provider"), &caps);
    if private {
        super::ensure_bound_runtime_generation_matches(&caps, job.generation)?;
    }
    if (private && self_hosted_owner_user_id(&caps) != Some(user))
        || (!private && job.runtime_lease_id.is_none())
    {
        return Err(forbidden("This agent cannot use that machine."));
    }
    Ok((row.get("id"), private))
}

async fn machines(
    state: &AppState,
    tx: &Transaction<'_>,
    project: Uuid,
    user: Uuid,
    parent_job: Option<ActiveJobLease>,
    hosted_only: bool,
    lock_selected: Option<Uuid>,
) -> Result<Vec<Machine>, Error> {
    let lock = if lock_selected.is_some() {
        // A runtime in transition is unavailable. Its lease transaction
        // can itself need the conversation already held by dispatch.
        "for share of r skip locked"
    } else {
        ""
    };
    let sql = format!(
        "select r.id, r.project_id, r.provider, r.status, r.idle_ttl_seconds, r.capabilities,
                r.display_name, r.active_lease_id, r.last_seen_at, p.org_id,
                not exists (
                    select 1 from agent_jobs j
                    where j.project_id = r.project_id and (
                        (j.status = 'leased' and j.leased_by_runtime_id = r.id
                            and j.lease_expires_at > statement_timestamp())
                        or (j.status = 'queued' and j.target_runtime_id = r.id
                            and j.payload->>'required_runtime_id' = r.id::text)
                    )
                ) as idle
         from runtimes r join projects p on p.id = r.project_id
         where r.project_id = $1 and p.status <> 'deleted' and ($2::uuid is null or r.id = $2)
           and r.status in ('ready','running')
           and not (r.capabilities ? 'personalBrowser' or r.capabilities ? 'personal_browser')
           and (r.active_lease_id is null or exists (
               select 1 from runtime_leases l where l.id = r.active_lease_id
                 and l.runtime_id = r.id and l.project_id = r.project_id
                 and l.status = 'active' and l.released_at is null
                 and (l.metadata->>'groupId' is null or r.id = $3)
           ))
         order by r.last_seen_at desc, r.id {lock}"
    );
    let rows = tx
        .query(
            &sql,
            &[&project, &lock_selected, &parent_job.map(|p| p.runtime_id)],
        )
        .await
        .map_err(|e| internal_error(format!("failed to read agent capacity: {e}")))?;
    let parent = match parent_job {
        Some(job) => {
            Some(parent_machine(state, tx, project, user, job, lock_selected.is_some()).await?)
        }
        None => None,
    };
    let mut available = Vec::new();
    for row in rows {
        let record = map_runtime_row(&row)?;
        let private = runtime_is_private_self_hosted(state, &record.provider, &record.capabilities);
        if (private
            && (hosted_only || self_hosted_owner_user_id(&record.capabilities) != Some(user)))
            || (!private && record.active_lease_id.is_none())
            || parent.is_some_and(|(_, boundary)| boundary != private)
            || authorize_provider_for_project(state, &record.provider, row.get("org_id")).is_err()
            || !runtime_is_dispatch_ready(
                &record.status,
                row.get("last_seen_at"),
                &record.capabilities,
            )
        {
            continue;
        }
        available.push(Machine {
            limits: Limits::measured(state.runtime_resource_usage.get(&record.id).await),
            current: parent.is_some_and(|(id, _)| id == record.id),
            idle: row.get("idle"),
            record,
        });
    }
    Ok(available)
}

// A flexible read-only lead can use a spare computer without taking the
// only one that could accept a later local-engine check. This does not
// promise a second slot or bypass admission when that check actually runs.
pub(crate) async fn spare_login_machine(
    state: &AppState,
    tx: &Transaction<'_>,
    project: Uuid,
    owner: Uuid,
    login: Uuid,
    automatic: Option<Uuid>,
) -> Result<Option<RuntimeRecord>, Error> {
    let placed = tx
        .query_one(
            "select pg_try_advisory_xact_lock(hashtextextended($1, 0))",
            &[&format!("agent-placement:{project}")],
        )
        .await
        .map_err(|e| internal_error(format!("check research placement lock: {e}")))?;
    if !placed.get::<_, bool>(0) {
        return Ok(None);
    }
    let idle_private = |m: &Machine| {
        m.idle
            && m.record.active_lease_id.is_none()
            && runtime_is_private_self_hosted(state, &m.record.provider, &m.record.capabilities)
            && matches!(
                super::runtime_generation_from_capabilities(&m.record.capabilities),
                Ok(Some(_))
            )
    };
    let eligible = |m: &Machine| {
        crate::claude_code_lane::runtime_takes_lane_turns(state, &m.record, owner, login)
    };
    let candidates = machines(state, tx, project, owner, None, false, None).await?;
    let mut local = candidates.iter().filter(|m| idle_private(m) && eligible(m));
    let Some(computer) = local.next() else {
        return Ok(None);
    };
    // Only steer away from an automatic default if it is this very
    // computer. Never move a hosted default to a private pool.
    if local.next().is_some() || automatic.is_some_and(|id| id != computer.record.id) {
        return Ok(None);
    }
    let Some(peer) = candidates.iter().find(|m| idle_private(m) && !eligible(m)) else {
        return Ok(None);
    };
    // Lock just this pair against stop or re-registration, skipping a busy
    // lock. A queued ordinary job can also have a target without a strict pin.
    let mut lead = None;
    for (id, for_helper) in [(computer.record.id, true), (peer.record.id, false)] {
        let Some(m) = machines(state, tx, project, owner, None, false, Some(id))
            .await?
            .pop()
        else {
            return Ok(None);
        };
        if !idle_private(&m) || eligible(&m) != for_helper {
            return Ok(None);
        }
        if !for_helper {
            lead = Some(m.record);
        }
    }
    let queued = tx
        .query_opt(
            "select 1 from agent_jobs where project_id=$1 and status='queued'
          and (target_runtime_id in ($2,$3) or target_runtime_id is null) limit 1",
            &[&project, &computer.record.id, &peer.record.id],
        )
        .await
        .map_err(|e| internal_error(format!("check queued research work: {e}")))?;
    Ok(if queued.is_none() { lead } else { None })
}

/// Older clients can send an automatic retry without recognizing the
/// placement flag on the original message. A relative target cannot be
/// reconstructed by an ordinary resend once the original job has ended.
pub(crate) async fn check_retry(
    tx: &Transaction<'_>,
    conversation: Uuid,
    metadata: &Value,
) -> Result<(), Error> {
    let Some(failure) = metadata
        .get("retryOfMessageId")
        .and_then(Value::as_str)
        .and_then(|id| Uuid::parse_str(id.trim()).ok())
    else {
        return Ok(());
    };
    let placed = tx
        .query_opt(
            "select 1 from conversation_messages m
         join agent_jobs j on j.run_id = m.run_id and j.conversation_id = m.conversation_id
         where m.conversation_id = $1 and m.id = $2 and j.payload ? 'required_runtime_id'
           -- Automatic pins last one send, including a lead that starts
           -- alone. The retry has no relative placement to reproduce.
           and (j.payload ? 'required_placement' or
                (j.payload #> '{metadata,parallelDecision,split}' is distinct from 'true'::jsonb
                 and j.payload #> '{metadata,parallelDecision,discovery}' is distinct from 'true'::jsonb))
         limit 1",
            &[&conversation, &failure],
        )
        .await
        .map_err(|e| internal_error(format!("failed to check retry placement: {e}")))?;
    if placed.is_some() {
        return Err(bad_request(
            "Retry this task with its original runtime requirements.",
        ));
    }
    Ok(())
}

async fn lock_placement(tx: &Transaction<'_>, project_id: Uuid) -> Result<(), Error> {
    // Two sends from different chats must not both see the last machine
    // idle before either job commits. A capacity read takes no such lock.
    tx.query_one(
        "select pg_advisory_xact_lock(hashtextextended($1, 0))",
        &[&format!("agent-placement:{project_id}")],
    )
    .await
    .map_err(|e| internal_error(format!("failed to serialize runtime placement: {e}")))?;
    Ok(())
}

/// Revalidate the exact private machine while holding its row through commit.
/// machines rejects stale heartbeats, browser registrations and foreign owners.
pub(crate) async fn private_automation_machine(
    state: &AppState,
    tx: &Transaction<'_>,
    project: Uuid,
    owner: Uuid,
    runtime: Uuid,
) -> Result<RuntimeRecord, Error> {
    lock_placement(tx, project).await?;
    machines(state, tx, project, owner, None, false, Some(runtime))
        .await?
        .into_iter()
        .find(|machine| {
            machine.idle
                && runtime_is_private_self_hosted(
                    state,
                    &machine.record.provider,
                    &machine.record.capabilities,
                )
        })
        .map(|machine| machine.record)
        .ok_or_else(|| {
            (
                StatusCode::CONFLICT,
                Json(ApiError::new(
                    "The selected private machine must be connected and idle.",
                )),
            )
        })
}

pub(crate) async fn select_runtime(
    state: &AppState,
    tx: &Transaction<'_>,
    project_id: Uuid,
    user_id: Uuid,
    parent_job: Option<ActiveJobLease>,
    required_runtime_id: Option<Uuid>,
    hosted_only: bool,
    placement: &Placement,
) -> Result<RuntimeRecord, Error> {
    placement.validate(parent_job.is_some())?;
    lock_placement(tx, project_id).await?;
    let lookup = |selected| {
        machines(
            state,
            tx,
            project_id,
            user_id,
            parent_job,
            hosted_only,
            selected,
        )
    };
    let choose = |available: Vec<Machine>| {
        available.into_iter()
            .find(|machine| placement.accepts(machine, required_runtime_id))
            .map(|machine| machine.record)
            .ok_or_else(|| (StatusCode::CONFLICT, Json(ApiError::with_details(
                "No ready machine matches this request. Check agent capacity or adjust the requirements.",
                "agent_placement_unavailable", json!({}),
            ))))
    };
    let selected = choose(lookup(None).await?)?;
    // Lock just this runtime against stop and re-registration until dispatch commits.
    choose(lookup(Some(selected.id)).await?)
}

fn summary(machines: &[Machine], has_parent: bool, slots: i64) -> Value {
    let mut profiles = BTreeMap::new();
    let mut idle = 0;
    let mut separate = 0;
    for m in machines.iter().filter(|m| m.idle) {
        idle += 1;
        if !m.current {
            separate += 1;
        }
        *profiles.entry(m.limits).or_insert(0) += 1;
    }
    let profiles: Vec<_> = profiles
        .into_iter()
        .map(|(limits, count)| {
            json!({
                "cpuCores": limits.cores, "memoryMiB": limits.memory_mib, "count": count,
            })
        })
        .collect();
    json!({
        "readyRuntimes": machines.len(), "idleRuntimes": idle,
        "separateIdleRuntimes": has_parent.then_some(separate),
        "teamWorkerSlotsAvailable": slots, "profiles": profiles,
    })
}

pub(super) async fn read(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project): Path<Uuid>,
) -> Result<Json<Value>, Error> {
    let context = authenticate_request(&state.config, &headers).await?;
    let mut connection = state
        .pool
        .get()
        .await
        .map_err(|e| internal_error(format!("failed to get connection: {e}")))?;
    let tx = connection
        .transaction()
        .await
        .map_err(|e| internal_error(format!("failed to start transaction: {e}")))?;
    let job =
        authorize_active_job_if_scoped(&tx, &state, &context, ActiveJobProjectAccess::Read).await?;
    let (user, viewer) = match job.as_ref() {
        Some(job) => {
            job.ensure_project_id(&project)?;
            (job.subject_user_id, job.subject_context())
        }
        None => (require_user_session(&context)?, context),
    };
    let record = load_project_record(&tx, &project).await?;
    let access = ensure_project_read_access(&tx, &record, &viewer, None).await?;
    let hosted_only = viewer.is_service_role || !access.can_write();
    let visible = machines(
        &state,
        &tx,
        project,
        user,
        job.as_ref().map(|job| job.lease()),
        hosted_only,
        None,
    )
    .await?;
    // Same project-wide budget as worker_slot_available. This read reserves no slots.
    let max = multi_agent_settings::load(&tx, &project)
        .await?
        .max_concurrent_agents;
    let active: i64 = tx
        .query_one(
            "select count(*) from agent_jobs where project_id = $1 and status = 'leased'
           and lease_expires_at > statement_timestamp()
           and coalesce(agent_role, payload #>> '{metadata,multiAgentPlan,role}') = 'worker'",
            &[&project],
        )
        .await
        .map_err(|e| internal_error(format!("failed to count active workers: {e}")))?
        .get(0);
    let mut response = summary(&visible, job.is_some(), (i64::from(max) - active).max(0));
    if let Some(placement) = job.and_then(|job| job.current_placement) {
        response["currentPlacement"] = json!(placement);
    }
    Ok(Json(response))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_placed_peer_cannot_extend_a_restricted_turn() {
        use crate::agent::can_delegate_placed_message;
        assert!(can_delegate_placed_message(&json!({"writeIntent":true})));
        for restricted in [
            json!({"writeIntent":false}),
            json!({"metadata":{"write_scope":{"mode":"owned"}}}),
            json!({"metadata":{"agent":{"writeScope":{"mode":"read_only"}}}}),
            json!({"execution_mode":"plan_only"}),
            json!({"workspaceMode":"isolated_write"}),
        ] {
            assert!(!can_delegate_placed_message(&restricted));
        }
    }

    fn machine(current: bool, idle: bool) -> Machine {
        Machine {
            current,
            idle,
            limits: Limits {
                cores: Some(4),
                memory_mib: Some(8192),
            },
            record: RuntimeRecord {
                id: Uuid::new_v4(),
                project_id: Uuid::new_v4(),
                provider: "private-provider".into(),
                status: "ready".into(),
                idle_ttl_seconds: 300,
                capabilities: json!({"private": "do not return"}),
                display_name: Some("private-name".into()),
                active_lease_id: None,
            },
        }
    }

    #[test]
    fn grants_neither_an_empty_constraint_nor_an_injected_target() {
        for value in [
            json!({}),
            json!({"minMemoryMiB":0}),
            json!({"runtime":"current","minCpuCores":0}),
        ] {
            assert!(serde_json::from_value::<Placement>(value)
                .unwrap()
                .validate(true)
                .is_err());
        }
        for value in [
            json!({"runtime":"spread"}),
            json!({"runtime":"current","runtimeId":"x"}),
            json!({"minCpuCores":1,"role":"worker"}),
            json!({"minMemoryMib":1}),
        ] {
            assert!(serde_json::from_value::<Placement>(value).is_err());
        }
    }

    #[test]
    fn only_current_can_use_the_busy_parent_and_a_pin_always_applies() {
        let parent = machine(true, false);
        let other = machine(false, true);
        let placement =
            |runtime| serde_json::from_value::<Placement>(json!({"runtime":runtime})).unwrap();
        let current = placement("current");
        let separate = placement("separate");
        assert!(current.validate(false).is_err() && separate.validate(false).is_err());
        assert!(current.accepts(&parent, None));
        assert!(!current.accepts(&other, None));
        assert!(!separate.accepts(&parent, None));
        assert!(!separate.accepts(&machine(true, true), None));
        assert!(!separate.accepts(&machine(false, false), None));
        assert!(!separate.accepts(&other, Some(parent.record.id)));
        assert!(separate.accepts(&other, Some(other.record.id)));
    }

    #[test]
    fn minimums_require_recent_limits_and_never_round_up() {
        let placement: Placement =
            serde_json::from_value(json!({"minCpuCores":4,"minMemoryMiB":8192})).unwrap();
        assert!(placement.validate(false).is_ok());
        assert!(!placement.accepts(&machine(true, false), None));
        let mut other = machine(false, true);
        let mut sample = RuntimeResourceUsageSnapshot {
            updated_at: Utc::now(),
            payload: serde_json::from_value(
                json!({"cpuLimitCores": 4.0, "memoryLimitBytes": 8589934592_u64}),
            )
            .unwrap(),
        };
        let mut accepts = |sample| {
            other.limits = Limits::measured(sample);
            placement.accepts(&other, None)
        };
        assert!(!accepts(None));
        assert!(accepts(Some(sample.clone())));
        sample.payload.cpu_limit_cores = Some(3.99);
        assert!(!accepts(Some(sample.clone())));
        sample.payload.cpu_limit_cores = Some(4.0);
        sample.payload.memory_limit_bytes = Some(8589934591);
        assert!(!accepts(Some(sample.clone())));
        sample.payload.memory_limit_bytes = Some(8589934592);
        sample.updated_at -= Duration::seconds(DISPATCHABLE_RUNTIME_HEARTBEAT_MAX_AGE_SECONDS + 1);
        assert!(!accepts(Some(sample)));
    }

    #[test]
    fn summary_groups_only_idle_profiles_and_never_exposes_runtime_identity() {
        let mut unknown = machine(false, true);
        unknown.limits = Limits::default();
        let machines = [
            machine(true, false),
            machine(false, true),
            machine(false, true),
            unknown,
        ];
        assert_eq!(
            summary(&machines, true, 2),
            json!({
                "readyRuntimes":4, "idleRuntimes":3, "separateIdleRuntimes":3, "teamWorkerSlotsAvailable":2,
                "profiles":[
                    {"cpuCores":null,"memoryMiB":null,"count":1},
                    {"cpuCores":4,"memoryMiB":8192,"count":2},
                ]
            })
        );
        assert_eq!(
            summary(&machines, false, 2)["separateIdleRuntimes"],
            Value::Null
        );
    }
}

#[cfg(test)]
mod lease_tests;

#[cfg(test)]
mod placement_http {
    use super::*;
    use crate::tests_provider_space::{person_with, prompt_metadata, with_space};

    #[tokio::test]
    async fn discovery_pin_is_temporary_but_required_placement_still_applies() -> anyhow::Result<()>
    {
        with_space("discovery-retry", false, |h| async move {
            let space = &h.space;
            let job = h
                .send(space.owner, space.log, person_with(json!({"writeIntent":true})))
                .await?;
            let mut connection = h.pool.get().await?;
            let tx = connection.transaction().await?;
            let failure = Uuid::new_v4();
            tx.execute(
                "insert into conversation_messages (id, conversation_id, project_id, prompt_id, run_id, role, content)
                 select $2, conversation_id, project_id, prompt_id, run_id, 'assistant', 'Interrupted.'
                   from agent_jobs where id=$1",
                &[&job.id, &failure],
            ).await?;
            let retry = json!({"retryOfMessageId":failure});
            for (decision, placed, allowed) in [
                (json!({"split":false}), false, false),
                (json!({"split":true}), false, true),
                (json!({"split":false,"discovery":true}), false, true),
                (json!({"split":false,"discovery":true}), true, false),
            ] {
                let mut payload = json!({
                    "required_runtime_id":space.runtime, "metadata":{"parallelDecision":decision}
                });
                if placed {
                    payload["required_placement"] = json!({"runtime":"separate"});
                }
                tx.execute(
                    "update agent_jobs set payload=(payload - 'required_placement') || $2::jsonb where id=$1",
                    &[&job.id, &tokio_postgres::types::Json(payload)],
                )
                .await?;
                let result = check_retry(&tx, space.log, &retry).await.map_err(|e| e.0);
                assert_eq!(result, if allowed { Ok(()) } else { Err(StatusCode::BAD_REQUEST) });
            }
            Ok(())
        })
        .await
    }

    #[tokio::test]
    async fn capacity_and_placement_follow_the_active_job_and_leave_chat_preferences_alone(
    ) -> anyhow::Result<()> {
        with_space("placed-agent-message", false, |h| async move {
            let space = &h.space;
            let path = format!("/projects/{}/agent-capacity", space.project_id);
            let send = format!("/conversations/{}/messages/placed", space.log);
            let owner = h.token(space.owner);
            let body = |placement: Value| {
                Some(json!({
                    "promptText": "@helper Check the test suite",
                    "metadata": prompt_metadata(json!({"writeIntent":true})), "placement": placement
                }))
            };
            assert_eq!(
                h.call("GET", &path, None, None).await?.0,
                StatusCode::UNAUTHORIZED
            );
            let (status, view) = h
                .call("GET", &path, Some(&h.token(space.member)), None)
                .await?;
            assert_eq!(status, StatusCode::OK, "{view}");
            assert_eq!(view["readyRuntimes"], 0);
            let (_, view) = h.call("GET", &path, Some(&owner), None).await?;
            assert_eq!(view["idleRuntimes"], 2, "{view}");
            assert!(view["separateIdleRuntimes"].is_null());
            assert!(!view.to_string().contains(&space.runtime.to_string()));
            let requirement = json!({"runtime":"separate","minMemoryMiB":1024});
            assert_eq!(
                h.call("POST", &send, Some(&owner), body(requirement.clone()))
                    .await?
                    .0,
                StatusCode::BAD_REQUEST
            );

            let parent = h
                .send(
                    space.owner,
                    space.log,
                    person_with(json!({"writeIntent":true})),
                )
                .await?;
            let leased = h.lease(space.runtime).await?;
            assert_eq!(leased["id"], json!(parent.id));
            let token = leased["controller_token"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("missing job token"))?;
            let (status, view) = h.call("GET", &path, Some(token), None).await?;
            assert_eq!(status, StatusCode::OK, "{view}");
            assert_eq!(view["separateIdleRuntimes"], 1);
            let wrong_project = format!("/projects/{}/agent-capacity", Uuid::new_v4());
            assert_eq!(
                h.call("GET", wrong_project, Some(token), None).await?.0,
                StatusCode::FORBIDDEN
            );
            let unrelated = format!("/conversations/{}/messages/placed", space.other_chat);
            assert_eq!(
                h.call("POST", unrelated, Some(token), body(requirement.clone()))
                    .await?
                    .0,
                StatusCode::FORBIDDEN
            );
            let (status, refusal) = h
                .call("POST", &send, Some(token), body(requirement.clone()))
                .await?;
            assert_eq!(status, StatusCode::CONFLICT, "{refusal}");
            assert_eq!(refusal["code"], "agent_placement_unavailable");

            h.state
                .runtime_resource_usage
                .set(
                    space.other_machine,
                    serde_json::from_value(json!({
                        "memoryLimitBytes":1073741824
                    }))?,
                )
                .await;
            let (status, sent) = h
                .call("POST", &send, Some(token), body(requirement.clone()))
                .await?;
            assert_eq!(status, StatusCode::OK, "{sent}");
            assert_eq!(
                h.call("POST", &send, Some(token), body(requirement))
                    .await?
                    .0,
                StatusCode::CONFLICT
            );
            let (_, view) = h.call("GET", &path, Some(token), None).await?;
            assert_eq!(view["separateIdleRuntimes"], 0);
            let (status, current) = h
                .call(
                    "POST",
                    &send,
                    Some(token),
                    body(json!({"runtime":"current"})),
                )
                .await?;
            assert_eq!(status, StatusCode::OK, "{current}");
            for (reply, machine) in [(&sent, space.other_machine), (&current, space.runtime)] {
                let row = h
                    .pool
                    .get()
                    .await?
                    .query_one(
                        "select j.target_runtime_id, j.payload ->> 'required_runtime_id',
                        c.metadata -> 'runtimePreference' is null as unchanged,
                        exists (select 1 from conversation_messages m where m.run_id=j.run_id
                            and m.role='user' and m.metadata ->> 'runtimePlacementRequired'='true'
                            and not (m.metadata ? 'runtimePreference')) as retry_guard
                     from agent_jobs j join conversations c on c.id=j.conversation_id
                     where j.id=$1",
                        &[&serde_json::from_value::<Uuid>(reply["jobId"].clone())?],
                    )
                    .await?;
                assert_eq!(row.get::<_, Option<Uuid>>(0), Some(machine));
                assert_eq!(row.get::<_, String>(1), machine.to_string());
                assert!(row.get::<_, bool>("unchanged"));
                assert!(row.get::<_, bool>("retry_guard"));
            }
            let child = h.lease(space.other_machine).await?;
            assert_eq!(child["id"], sent["jobId"]);
            let inspector = child["controller_token"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("missing inspector token"))?;
            let (_, view) = h.call("GET", &path, Some(inspector), None).await?;
            assert_eq!(
                view["currentPlacement"],
                json!({"runtime":"separate","minMemoryMiB":1024})
            );
            let (_, owner_view) = h.call("GET", &path, Some(&owner), None).await?;
            assert!(owner_view.get("currentPlacement").is_none());
            h.end_turns().await?;
            assert_eq!(
                h.call("GET", &path, Some(token), None).await?.0,
                StatusCode::UNAUTHORIZED
            );
            Ok(())
        })
        .await
    }
}
