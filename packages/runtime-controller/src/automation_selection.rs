//! A saved prompt for one named agent belongs to that profile. A handle
//! alone can later resolve to a different profile or an unsaved chat persona.
use super::{
    bad_request, internal_error, ApiError, AutomationRecord, Json, JsonValue, StatusCode, Uuid,
};
use crate::dispatch::{agent_selection_handles, normalize_agent_handle};
use tokio_postgres::Transaction;

type Error = (StatusCode, Json<ApiError>);

pub(super) const PIN: &str = "_automationAgentId";

pub(crate) fn unavailable() -> Error {
    bad_request("The selected agent is unavailable. Create a new schedule with an available agent.")
}

pub(super) fn pinned_agent(metadata: &JsonValue) -> Option<Uuid> {
    metadata.get(PIN)?.as_str()?.parse().ok()
}

async fn selected_agent(
    tx: &Transaction<'_>,
    owner: Uuid,
    metadata: &JsonValue,
) -> Result<Option<Uuid>, Error> {
    // Dispatch skips malformed handles and defaults to Octo. A single
    // invalid choice in the editor must not silently take that path.
    let selection = &metadata["agentSelection"];
    for field in ["mentions", "active"] {
        if let Some([item]) = selection[field].as_array().map(Vec::as_slice) {
            if item.as_str().and_then(normalize_agent_handle).is_none() {
                return Err(unavailable());
            }
        }
    }
    let handles = agent_selection_handles(metadata);
    let [handle] = handles.as_slice() else {
        return Ok(None);
    };
    if handle == "octo" {
        return Ok(None);
    }
    let row = tx
        .query_opt(
            "select id from user_agents
             where user_id = $1 and lower(handle) = $2 and deleted_at is null",
            &[&owner, handle],
        )
        .await
        .map_err(|e| internal_error(format!("failed to check the scheduled agent: {e}")))?
        .ok_or_else(unavailable)?;
    Ok(Some(row.get(0)))
}

pub(super) async fn bind(
    tx: &Transaction<'_>,
    owner: Uuid,
    metadata: &mut JsonValue,
    previous: Option<&JsonValue>,
) -> Result<(), Error> {
    if let Some(agent) = selected_agent(tx, owner, metadata).await? {
        // Saving an unchanged selection must not adopt a recycled handle.
        if previous.is_some_and(|old| {
            pinned_agent(old).is_some_and(|id| id != agent)
                && agent_selection_handles(old) == agent_selection_handles(metadata)
        }) {
            return Err(unavailable());
        }
        metadata[PIN] = JsonValue::String(agent.to_string());
    }
    Ok(())
}

pub(super) async fn verify(tx: &Transaction<'_>, record: &AutomationRecord) -> Result<(), Error> {
    // Check before provisioning. Older schedules have no saved identity.
    if record.metadata.get(PIN).is_some() {
        let expected = pinned_agent(&record.metadata).ok_or_else(unavailable)?;
        if selected_agent(tx, record.user_id, &record.metadata).await? != Some(expected) {
            return Err(unavailable());
        }
    }
    Ok(())
}
