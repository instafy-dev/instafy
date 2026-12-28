//! The runtime picked for a space, and what it means for the space's others.
//!
//! The space's unpinned jobs wait for the picked runtime while it is up or
//! starting. While it is neither, any runtime that leases such jobs takes
//! them: after a start that was refused, failed or timed out, and after a
//! person's Stop, nothing but the limit's own retry (`limit_waits`) brings the
//! picked one up for them. The pick itself stays, so the next message asks for
//! that runtime again.

use axum::http::StatusCode;
use axum::Json;
use serde_json::{json, Value as JsonValue};
use tokio_postgres::GenericClient;
use uuid::Uuid;

use crate::typed_sql::typed;
use crate::{internal_error, ApiError, AppState};

use super::access::runtime_is_private_self_hosted;
use super::limit_waits::{private_runtime_does_not_lease, runtime_is_live, runtime_is_private};
use super::provider::provider_can_start_a_runtime;

/// Whether a message can have this runtime started: it is no person's own
/// computer, which only they start, and the controller can call its provider
/// for the space.
pub(crate) fn runtime_starts_on_request(
    state: &AppState,
    provider: &str,
    capabilities: &JsonValue,
    project_org_id: Option<Uuid>,
) -> bool {
    !runtime_is_private_self_hosted(state, provider, capabilities)
        && provider_can_start_a_runtime(state, provider, project_org_id)
}

/// Whether the runtime `r`, joined to its active lease as `rl`, is up or
/// starting. `being_started` is the parameter with the runtimes that a message
/// is having started (`RuntimePreferenceRegistry::being_started`), which the
/// database does not show yet. Read those before the statement runs: a message
/// lets go of its runtime only once the start is in the database.
///
/// A message goes on holding its runtime while a generation that had come up
/// (`launched_at`) is released to be started again, which can take minutes. The
/// release of one that never came up holds nothing: that start had failed, or
/// was stopped before it was through.
///
/// A person's own computer that is only `requested` is neither: a message or
/// Reconnect asked for it, and only its person starts it (see
/// [`runtime_runs_its_agents`]). A computer has a new runtime with each start of
/// the Desktop app, so its old one stays that way for good, and the apps waited
/// for that one beside the new one that was up.
///
/// The machine list tells the apps the same (`isUpOrStarting`), so that they go
/// by the runtime that gets the space's work, but leaves out a start that a
/// message is still asking for. That one may be refused, and the apps are told
/// once it is accepted (`runtime.requested`).
pub(super) fn runtime_is_up_or_starting(r: &str, rl: &str, being_started: &str) -> String {
    format!(
        "coalesce(
           ({r}.id = any({being_started})
              and not coalesce({rl}.status = 'cleanup_pending' and {rl}.launched_at is null, false))
           or (({live}) and not ({r}.status = 'requested' and {private})),
           false
         )",
        live = runtime_is_live(r, rl),
        private = runtime_is_private(r),
    )
}

/// Whether the runtime `r`, joined to its active lease as `rl`, runs the turns
/// of the agents that have it for their own (`user_agent_project_settings`).
/// While it does not, their turns go where those of the space's other agents
/// go. The setting stays, and counts again once the runtime is back.
///
/// A runtime that is off runs none of them, nor one that only finishes its last
/// work before it quits. One that is only `requested` runs them while its start
/// is on, not once that was refused or has failed: the turn would wait for a
/// start that nobody is making. Nobody makes that of a person's own computer but
/// its person. A message to one that is off, Reconnect and the heartbeat sweep
/// ask for it all the same and leave a lease that looks like a start, so a
/// `requested` one never runs them. Any other runs them, also a computer that has
/// gone quiet, until the sweeps find that it is gone.
///
/// Dispatch goes by this, and the machine list tells the apps (`runsItsAgents`),
/// so that they show such an agent where its turns run.
pub(crate) fn runtime_runs_its_agents(r: &str, rl: &str) -> String {
    format!(
        "coalesce(
           {r}.status not in ('stopped', 'offline', 'removed', 'draining')
             and ({r}.status <> 'requested' or (({live}) and not {private})),
           false
         )",
        live = runtime_is_live(r, rl),
        private = runtime_is_private(r),
    )
}

/// Whether the runtime picked for the space keeps the space's other runtimes
/// from its unpinned jobs. A person's own computer never does: only their own
/// work goes there.
pub(crate) async fn picked_runtime_holds_unpinned_jobs(
    state: &AppState,
    client: &(impl GenericClient + Sync),
    project_id: &Uuid,
    picked_runtime_id: &Uuid,
) -> Result<bool, (StatusCode, Json<ApiError>)> {
    let being_started = state.runtime_preferences.being_started();
    let row = client
        .query_typed_opt(
            &format!(
                "select r.provider, r.capabilities, {up_or_starting} as up_or_starting
                 from runtimes r
                 left join runtime_leases rl on rl.id = r.active_lease_id
                 where r.id = $1 and r.project_id = $2",
                up_or_starting = runtime_is_up_or_starting("r", "rl", "$3"),
            ),
            typed![picked_runtime_id, project_id, &being_started],
        )
        .await
        .map_err(|error| internal_error(format!("failed to load the picked runtime: {error}")))?;
    Ok(row.is_some_and(|row| {
        row.get("up_or_starting")
            && !runtime_is_private_self_hosted(state, row.get("provider"), &row.get("capabilities"))
    }))
}

/// Where a message's jobs run when the hosted runtime it asked for did not
/// start.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RunsInstead {
    /// On the sender's own computer.
    OnTheirComputer { owner_user_id: Uuid },
    /// On another runtime of the space.
    OnAnotherRuntime,
}

impl RunsInstead {
    /// The notice stored in the conversation, which every participant reads in
    /// their home feed and with `instafy chat`. Studio words the notice in the
    /// chat itself, from `runsOn`, and tells the sender that it is their own
    /// computer (`controllerConversationNotice.ts`).
    pub(crate) fn notice(self) -> &'static str {
        match self {
            Self::OnTheirComputer { .. } => {
                "The hosted machine couldn't start, so the sender's computer runs this while it's on."
            }
            Self::OnAnotherRuntime => {
                "The hosted machine couldn't start, so this runs on another machine."
            }
        }
    }

    /// `runsOn` in a runtime alert, from which Studio words it.
    pub(crate) fn metadata(self) -> JsonValue {
        match self {
            Self::OnTheirComputer { owner_user_id } => {
                json!({ "kind": "computer", "ownerUserId": owner_user_id })
            }
            Self::OnAnotherRuntime => json!({ "kind": "machine" }),
        }
    }
}

/// Which of the space's runtimes run the jobs `job_ids` of one message, now
/// that the runtime `not_started` did not start. `None` while any of them has
/// no runtime that takes it, or the message has no job that was for that
/// runtime: one pinned to another runtime waits for that one, and a
/// local-engine turn for its person's computer.
pub(crate) async fn runs_instead_of(
    client: &(impl GenericClient + Sync),
    not_started: &Uuid,
    job_ids: &[Uuid],
) -> Result<Option<RunsInstead>, tokio_postgres::Error> {
    let private = format!("coalesce({}, false)", runtime_is_private("r"));
    let row = client
        .query_one(
            &format!(
                "select count(*) as jobs,
                        count(*) filter (where taker.theirs or taker.another) as taken,
                        coalesce(bool_or(taker.another), false) as another,
                        min(j.payload #>> '{{user_id}}') as owner_user_id
                 from agent_jobs j
                 cross join lateral (
                     select coalesce(bool_or({private}), false) as theirs,
                            coalesce(bool_or(not {private}), false) as another
                     from runtimes r
                     left join runtime_leases rl on rl.id = r.active_lease_id
                     where r.project_id = j.project_id
                       and r.id <> $1
                       and (
                         r.id = j.leased_by_runtime_id
                         or (
                           j.status = 'queued'
                           and j.target_runtime_id is null
                           and {live}
                           and not {does_not_lease}
                         )
                       )
                 ) taker
                 where j.id = any($2)
                   and j.engine is null
                   and (j.target_runtime_id is null or j.target_runtime_id = $1)",
                live = runtime_is_live("r", "rl"),
                does_not_lease = private_runtime_does_not_lease("r", "j"),
            ),
            &[not_started, &job_ids],
        )
        .await?;
    let (jobs, taken): (i64, i64) = (row.get("jobs"), row.get("taken"));
    if jobs == 0 || taken < jobs {
        return Ok(None);
    }
    let owner_user_id = row
        .get::<_, Option<String>>("owner_user_id")
        .and_then(|user_id| Uuid::parse_str(&user_id).ok())
        .filter(|_| !row.get::<_, bool>("another"));
    Ok(Some(match owner_user_id {
        Some(owner_user_id) => RunsInstead::OnTheirComputer { owner_user_id },
        None => RunsInstead::OnAnotherRuntime,
    }))
}
