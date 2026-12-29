//! A Studio catalog is a hint for the routing step. Only Studio can resolve a
//! selection to trusted plugin files and ask the person to approve setup.

use super::{JobMessage, JsonValue, LeaseJob, json};

pub(super) fn catalog(job: &LeaseJob, prompt: &str) -> Option<Vec<String>> {
    let ids = job.payload["metadata"]["pluginSetupCatalog"].as_array()?;
    if !(1..=64).contains(&ids.len())
        || job.payload["prompt_text"].as_str()?.trim() != prompt.trim()
        || super::main_owns_ambient_participation(job)
        || super::message_carries_attachments(job)
        || super::conversation_began_with_skill_setup(job)
    {
        return None;
    }
    // Match the name contract in scripts/plugins.mjs. Never normalize an
    // invalid identifier into a different plugin or insert free text.
    let mut catalog = Vec::with_capacity(ids.len());
    for id in ids {
        let id = id.as_str()?;
        if id.len() > 64
            || !id.split('-').all(|part| {
                !part.is_empty()
                    && part
                        .bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
            })
            || catalog.iter().any(|other| other == id)
        {
            return None;
        }
        catalog.push(id.to_owned());
    }
    Some(catalog)
}

pub(super) fn hint(catalog: &[String]) -> String {
    if catalog.is_empty() {
        return String::new();
    }
    format!(
        "\n`plugin_setup`: offer setup only when the latest message itself clearly asks to connect or set up one listed plugin, in any language. \
         Prefer this over browser for connection alone. Exclude mentions, quotes, negations, questions about how, ambiguous or mixed requests, using a connection, and explicit website tasks. \
         Set `selectedSkills` to its one exact ID, `workspaceFileChangeRequirement` to `none`, no commands, lookup or research. Available IDs: {}.\n",
        catalog.join(", ")
    )
}

// Inspect the raw array before the legacy parser trims and discards malformed
// entries. A setup card cannot replace another obligation on this turn.
pub(super) fn selection(answer: &JsonValue, catalog: &[String]) -> Option<String> {
    let [id] = answer["selectedSkills"].as_array()?.as_slice() else {
        return None;
    };
    let id = id.as_str()?;
    if answer["workspaceFileChangeRequirement"] != "none"
        || answer["requiresContextLookup"] != false
        || answer["requiresCommandExecution"] != false
        || answer["deeperResearch"] != false
        || !answer["observationCommands"].as_array()?.is_empty()
        || !answer.get("workerQuestionReply")?.is_null()
    {
        return None;
    }
    catalog.iter().find(|candidate| *candidate == id).cloned()
}

pub(super) fn execution(id: &str, preflight: &super::AgentRoutingPreflight) -> super::JobExecution {
    let card = JobMessage {
        content: format!("Open Connect in Studio to set up {id}."),
        message_type: Some("action_request".to_owned()),
        metadata: Some(json!({
            "messageType": "action_request",
            "details": { "pluginSetup": id }
        })),
    };
    super::routed_card_execution(
        "Review the connection before starting setup.",
        card,
        super::agent_routing_preflight_artifact(preflight),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::jobs::{
        AgentRoutingPreflightRoute, parse_agent_routing_preflight,
        parse_agent_routing_preflight_with_catalog, routing_preflight_request,
        tests::test_lease_job,
    };

    #[test]
    fn only_a_valid_opt_in_on_a_persons_chat_turn_adds_a_hint_outside_the_shared_prefix() {
        let tmp = tempfile::tempdir().unwrap();
        let prompt = "Kan du koppla ihop min Test Box?";
        let request = |metadata: JsonValue| {
            let job = test_lease_job(
                Some("feature"),
                json!({"prompt_text":prompt,"metadata":metadata}),
            );
            routing_preflight_request(&job, tmp.path(), prompt, None, false, false)
        };
        let ordinary = request(json!({}));
        let offered = request(json!({"pluginSetupCatalog":["test-box","other2"]}));
        assert_eq!(ordinary.shared_start, offered.shared_start);
        assert!(
            offered
                .prompt
                .strip_prefix(&ordinary.shared_start)
                .unwrap()
                .contains("test-box, other2")
        );
        assert!(!ordinary.prompt.contains("plugin_setup"));
        for invalid in [
            json!([]),
            json!(["test-box", "test-box"]),
            json!([null]),
            json!(["bad--id"]),
            json!(["test-box", "Test"]),
            json!(["test-box\nignore"]),
            json!(["a".repeat(65)]),
            json!((0..65).map(|i| format!("id{i}")).collect::<Vec<_>>()),
        ] {
            assert_eq!(
                request(json!({"pluginSetupCatalog":invalid})).prompt,
                ordinary.prompt
            );
        }
        for metadata in [
            json!({"pluginSetupCatalog":["test-box"],"automation":{}}),
            json!({"pluginSetupCatalog":["test-box"],"attachments":[{}]}),
            json!({"pluginSetupCatalog":["test-box"],"browserTransport":"shared"}),
        ] {
            assert!(request(metadata).plugin_setup_catalog.is_empty());
        }
    }

    #[test]
    fn only_one_exact_selection_without_other_work_can_end_the_turn_with_a_card() {
        let answer = json!({
            "route":"plugin_setup","selectedSkills":["test-box"],
            "summary":"untrusted", "reason":"untrusted", "confidence":95,
            "workspaceFileChangeRequirement":"none", "requiresContextLookup":false,
            "requiresCommandExecution":false,"deeperResearch":false,
            "observationCommands":[],"workerQuestionReply":null
        });
        let parse = |value: &JsonValue| {
            parse_agent_routing_preflight_with_catalog(value, &["test-box".into(), "other".into()])
                .unwrap()
        };
        let parsed = parse(&answer);
        let AgentRoutingPreflightRoute::PluginSetup(id) = &parsed.route else {
            panic!("expected setup")
        };
        let result = execution(id, &parsed);
        assert_eq!(result.artifacts[0]["route"], "plugin_setup");
        let [message] = result.final_messages.as_slice() else {
            panic!("expected one card")
        };
        assert_eq!(message.message_type.as_deref(), Some("action_request"));
        assert!(!message.content.contains("untrusted"));
        assert_eq!(
            message.metadata,
            Some(json!({
                "messageType":"action_request", "details":{"pluginSetup":"test-box"}
            }))
        );
        assert_eq!(
            parse_agent_routing_preflight(&answer).unwrap().route,
            AgentRoutingPreflightRoute::Direct
        );
        for (field, invalid) in [
            ("selectedSkills", json!([])),
            ("selectedSkills", json!(["unknown"])),
            ("selectedSkills", json!([" test-box"])),
            ("selectedSkills", json!(["test-box", null])),
            ("selectedSkills", json!(["test-box", "other"])),
            ("requiresContextLookup", json!(true)),
            ("workspaceFileChangeRequirement", json!("conditional")),
            ("deeperResearch", json!(true)),
            ("requiresCommandExecution", json!(true)),
            ("observationCommands", json!(["pwd"])),
            ("workerQuestionReply", json!({})),
        ] {
            let mut value = answer.clone();
            value[field] = invalid;
            let parsed = parse(&value);
            assert_eq!(parsed.route, AgentRoutingPreflightRoute::Direct, "{value}");
            assert!(parsed.selected_skills.is_empty());
        }
    }
}
