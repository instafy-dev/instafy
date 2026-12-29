//! Move an owned plain-text entry into the normal active-turn input transaction.
//! The queue never exposes a second dispatchable copy while a steer is in flight.
use super::*;

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Source {
    pub(crate) entry_id: Uuid,
    pub(crate) expected_updated_at: DateTime<Utc>,
}

// Steering only sends words. Refuse any queue payload that would lose a
// command, a runtime selection, attachments, browser targeting or other work.
pub(super) fn plain_text(message: &JsonValue) -> bool {
    let Some(fields) = message.as_object() else {
        return false;
    };
    let Some(text) = message["promptText"].as_str().map(str::trim) else {
        return false;
    };
    if text.is_empty()
        || text.starts_with('/')
        || text.chars().count() > crate::send_intents::MAX_STEER_PROMPT_CHARS
        || fields.iter().any(|(key, value)| {
            !value.is_null()
                && match key.as_str() {
                    "promptText" | "metadata" => false,
                    "intent" => value != "feature",
                    "idleTtlSeconds" => !value.is_u64(),
                    _ => true,
                }
        })
    {
        return false;
    }
    if message["metadata"].is_null() {
        return true;
    }
    let Some(metadata) = message["metadata"].as_object() else {
        return false;
    };
    metadata.iter().all(|(key, value)| match key.as_str() {
        "clientMessageId" => value.is_string(),
        "writeIntent" => value == true,
        "input" => value == &json!({"kind":"person"}),
        "agentSelection" => value.as_object().is_some_and(|selection| {
            selection.iter().all(|(key, value)| {
                matches!(key.as_str(), "active" | "mentions")
                    && value.as_array().is_some_and(|handles| {
                        handles.iter().all(|handle| {
                            handle.as_str().and_then(normalize_agent_handle).is_some()
                        })
                    })
            })
        }),
        // This is private editor state, never part of a transcript or input.
        "queuedComposer" => {
            value["version"] == 1
                && value["message"].as_str().map(str::trim) == Some(text)
                && value["browserPageTarget"].is_null()
                && value["browserLaunchMode"].is_null()
        }
        _ => false,
    })
}

pub(crate) async fn claim(
    transaction: &Transaction<'_>,
    source: Source,
    conversation_id: Uuid,
    actor: Uuid,
    target: &str,
    client_send_id: &str,
) -> Result<(JsonValue, ControllerEvent), (StatusCode, Json<ApiError>)> {
    let conflict = || {
        (
            StatusCode::CONFLICT,
            Json(ApiError::new(
                "This queued message changed or is no longer available to steer.",
            )),
        )
    };
    // Never consume a row if this controller was upgraded before the
    // database migration that restores rejected steers.
    let row = transaction
        .query_opt(
            &format!(
                "select {ENTRY_COLUMNS}, project_id, session_id
                  from conversation_send_queue
                  where id = $1 and conversation_id = $2 and user_id = $3
                    and status = 'queued' and updated_at = $4
                    and project_id = (select project_id from conversations where id = $2)
                    and exists (select 1 from pg_trigger
                                where tgrelid = 'agent_job_inputs'::regclass
                                  and tgname = 'reconcile_queued_steer' and tgenabled in ('O','A'))
                  for update"
            ),
            &[
                &source.entry_id,
                &conversation_id,
                &actor,
                &source.expected_updated_at,
            ],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to lock queued message for steering: {error}"
            ))
        })?
        .ok_or_else(conflict)?;
    let entry = entry_row_to_json(&row);
    if entry["canSteer"] != true || entry["targetAgentHandles"] != json!([target]) {
        return Err(conflict());
    }
    let mut message = row.get::<_, PgJson<JsonValue>>("request").0;
    // A reclaimed dispatch could have committed its message just before the
    // worker stopped. Never turn that retry into a second delivery.
    let original_id =
        crate::conversations::extract_client_message_id_from_metadata(&message["metadata"])
            .unwrap_or_else(|| format!("send-queue:{}", source.entry_id));
    if original_id == client_send_id
        || crate::conversations::find_conversation_message_by_client_message_id(
            transaction,
            &conversation_id,
            &original_id,
        )
        .await?
        .is_some()
    {
        return Err(conflict());
    }
    if let Some(metadata) = message["metadata"].as_object_mut() {
        metadata.remove("queuedComposer");
        metadata.remove("clientMessageId");
    }
    // A recorded message belongs to the transcript. Unlike a 'dispatched'
    // claim it cannot be reclaimed after ten minutes, canceled or edited.
    let recorded = transaction.query_one(
        &format!("update conversation_send_queue set status = 'recorded', dispatched_at = now(), updated_at = now()
                  where id = $1 returning {ENTRY_COLUMNS}"),
        &[&source.entry_id],
    ).await.map_err(|error| internal_error(format!("failed to record queue steer: {error}")))?;
    let event = queue_event(
        row.get("project_id"),
        row.get("session_id"),
        conversation_id,
        Some(actor),
        "dispatched",
        entry_row_to_json(&recorded),
    )
    .ok_or_else(conflict)?;
    Ok((message, event))
}

// The database reconciles the row in the same transaction as the input,
// including when its own lease-end trigger rejects it. Only notify the
// owner after commit, and never publish a newer edit as this recovery.
pub(crate) async fn recovery_event(
    transaction: &Transaction<'_>,
    command_id: Uuid,
    entry_id: Uuid,
    applied: bool,
) -> Result<Option<ControllerEvent>, (StatusCode, Json<ApiError>)> {
    let status = if applied { "recorded" } else { "failed" };
    let row = transaction
        .query_opt(
            &format!(
                "select {ENTRY_COLUMNS}, project_id, session_id
                  from conversation_send_queue
                  where id = $1 and status = $3
                    and dispatched_at = (select created_at from agent_job_inputs where id = $2)"
            ),
            &[&entry_id, &command_id, &status],
        )
        .await
        .map_err(|error| {
            internal_error(format!("failed to read reconciled queue steer: {error}"))
        })?;
    Ok(row.and_then(|row| {
        queue_event(
            row.get("project_id"),
            row.get("session_id"),
            row.get("conversation_id"),
            row.get("user_id"),
            if applied { "dispatched" } else { "failed" },
            entry_row_to_json(&row),
        )
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_plain_prompt_can_move_into_an_active_turn() {
        let auto = json!({
            "sessionId": null, "intent":"feature", "idleTtlSeconds": 60,
            "promptText": "use a lighter shade",
            "metadata": {
                "agentSelection": {"active":["sage"], "mentions":["sage"]},
                "clientMessageId": "previous", "writeIntent":true
            },
        });
        assert!(plain_text(&auto));
        let mut manual = auto.clone();
        manual["metadata"]["input"] = json!({"kind":"person"});
        manual["metadata"]["queuedComposer"] = json!({
            "version":1,"message":auto["promptText"],"editorState":"private",
            "browserLaunchMode":null,"browserPageTarget":null
        });
        assert!(plain_text(&manual));
        manual["metadata"]["queuedComposer"]["browserLaunchMode"] = json!("new_page");
        assert!(!plain_text(&manual));
        for (field, value) in [
            ("promptText", json!("/goal explain indexing")),
            ("intent", json!("terminal_command")),
            ("inTheChat", json!(true)),
            ("runtimeId", json!(Uuid::new_v4())),
            ("metadata", json!({"command":{"type":"goal"}})),
            ("metadata", json!({"agentSelection":{"active":["!"]}})),
            ("metadata", json!({"attachments":[{"id":"image"}]})),
            ("metadata", json!({"browserTransport":"shared"})),
            ("metadata", json!({"workspaceArtifact":{}})),
        ] {
            let mut other = auto.clone();
            other[field] = value;
            assert!(!plain_text(&other), "{field}");
        }
    }
}
