//! An independent review compares the completed job with the AI selected
//! for this send, after backup resolution. Handles and profile defaults can
//! change between turns. Never trust a client-supplied account or provider.
use super::*;

/// The existing "review" mode always means read-only, even for older drafts
/// and retries. Checking the provider alone ("request") leaves ordinary
/// workspace permissions intact, as does a feedback request.
pub(super) fn normalize(map: &mut JsonMap<String, JsonValue>) {
    if map
        .get("agentReview")
        .and_then(|r| r.get("mode"))
        .and_then(JsonValue::as_str)
        != Some("review")
    {
        return;
    }
    for key in [
        "agentWriteScopes",
        "agent_write_scopes",
        "writeScopes",
        "write_scopes",
        "write_scope",
        "write_intent",
        "workspace_mode",
    ] {
        map.remove(key);
    }
    if let Some(selection) = map
        .get_mut("agentSelection")
        .and_then(JsonValue::as_object_mut)
    {
        selection.remove("writeScopes");
        selection.remove("write_scopes");
    }
    map.insert("execution_mode".into(), json!(EXECUTION_MODE_PLAN_ONLY));
    map.insert("workspaceMode".into(), json!(WORKSPACE_MODE_SHARED_READ));
    map.insert("writeScope".into(), json!({"mode": "read_only"}));
}

fn refused(message: &str) -> (StatusCode, Json<ApiError>) {
    (
        StatusCode::BAD_REQUEST,
        Json(ApiError::with_details(
            message,
            "agent_review_unavailable",
            json!({}),
        )),
    )
}

fn provider(engine: Option<String>, kind: Option<String>, hint: Option<String>) -> Option<String> {
    match engine.as_deref() {
        Some(crate::claude_code_lane::PROVIDER) => engine,
        Some(_) => None,
        None => {
            kind.map(|kind| credentials::provider_for_credential(&kind, &json!({"provider": hint})))
        }
    }
}

pub(super) async fn check(
    transaction: &Transaction<'_>,
    user: Option<Uuid>,
    project: Uuid,
    conversation: Uuid,
    metadata: &JsonValue,
    targets: &[AgentTarget],
) -> Result<(), (StatusCode, Json<ApiError>)> {
    let Some(review) = metadata.get("agentReview") else {
        return Ok(());
    };
    // Ordinary messages without a provider requirement omit agentReview.
    let require_different = match (
        review.get("mode").and_then(JsonValue::as_str),
        review.get("requireDifferentAi"),
    ) {
        (Some("review" | "feedback" | "request"), Some(JsonValue::Bool(true))) => true,
        (Some("review" | "feedback"), None | Some(JsonValue::Bool(false))) => false,
        _ => return Err(refused("Choose the review settings again.")),
    };
    // A missing custom handle normally resolves to the default AI. An
    // explicit handoff must never go to that fallback or to a new profile
    // reusing the handle of a deleted or renamed agent.
    let intended = review
        .get("targetAgentId")
        .and_then(JsonValue::as_str)
        .and_then(|id| Uuid::parse_str(id).ok());
    let [target] = targets else {
        return Err(refused("Choose one agent to review this change."));
    };
    if intended.is_none() || intended != target.agent_id {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ApiError::with_details(
                "This agent has changed. Choose the recipient again.",
                "agent_review_recipient_changed",
                json!({}),
            )),
        ));
    }
    if !require_different {
        return Ok(());
    }
    let unavailable = || {
        refused(
            "Couldn’t confirm two different providers. Choose another reviewer or turn off “Require a different provider” in Review options.",
        )
    };
    let user = user.ok_or_else(unavailable)?;
    let source = review
        .get("sourceMessageId")
        .and_then(JsonValue::as_str)
        .and_then(|id| Uuid::parse_str(id).ok())
        .ok_or_else(unavailable)?;
    // The source has to be a reply to this person's own task in this chat.
    // Unknown, removed and managed connections cannot prove independence.
    let row = transaction.query_opt(
        "select j.engine, previous.kind, previous.metadata->>'provider',
                chosen.kind, chosen.metadata->>'provider'
           from conversation_messages m
           join agent_jobs j on j.run_id=m.run_id and j.conversation_id=m.conversation_id
                             and j.project_id=m.project_id
           left join user_credentials previous on previous.id=j.credential_id and previous.user_id=$4
           left join user_credentials chosen on chosen.id=$5 and chosen.user_id=$4
          where m.id=$1 and m.project_id=$2 and m.conversation_id=$3 and m.role='assistant'
            and j.status='completed' and j.payload->>'user_id'=$4::uuid::text",
        &[&source, &project, &conversation, &user, &target.credential_id],
    ).await.map_err(|err| internal_error(format!("failed to check review routing: {err}")))?
        .ok_or_else(unavailable)?;
    let original = provider(row.get(0), row.get(1), row.get(2)).ok_or_else(unavailable)?;
    let engine = target
        .claude_code
        .then(|| crate::claude_code_lane::PROVIDER.to_owned());
    let chosen = provider(engine, row.get(3), row.get(4)).ok_or_else(unavailable)?;
    if original == chosen {
        return Err(refused(
            "This reviewer would use the same provider. Choose another reviewer or turn off “Require a different provider” in Review options.",
        ));
    }
    Ok(())
}

#[test]
fn only_review_mode_overrides_the_messages_write_permissions() {
    let mut message = json!({
        "writeIntent": true,
        "agentWriteScopes": {"helper": {"mode": "owned", "ownedPaths": ["totals.js"]}},
        "agentReview": {"mode": "request", "requireDifferentAi": true}
    });
    let (request, execution, workspace) = normalize_metadata(Some(message.clone()), None);
    assert_eq!(execution, EXECUTION_MODE_APPLY);
    assert_eq!(workspace, WORKSPACE_MODE_SHARED_WRITE);
    assert_eq!(request["writeIntent"], true);
    assert_eq!(request["agentWriteScopes"], message["agentWriteScopes"]);

    message["agentReview"] = json!({"mode": "review"});
    let (review, execution, workspace) = normalize_metadata(Some(message), None);
    assert_eq!(execution, EXECUTION_MODE_PLAN_ONLY);
    assert_eq!(workspace, WORKSPACE_MODE_SHARED_READ);
    assert_eq!(review["writeIntent"], false);
    assert_eq!(review["writeScope"]["mode"], "read_only");
    assert!(review.get("agentWriteScopes").is_none());
}
