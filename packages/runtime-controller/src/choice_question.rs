//! The buttons of a reply that ends with a question (docs/Chat-Activity.md, "A question with
//! buttons").
//!
//! The AI's question closes its reply as text, and the runtime sends a structured copy beside it
//! as a job artifact. This keeps that copy with the stored reply, as `ui.choice`, which is what
//! Studio draws buttons from. It is kept only where the reply ends with the very words the copy
//! gives, so whoever sees no buttons, in an older app, the command line or a chat's preview line,
//! reads everything a button says. Anything else keeps its words and gets no buttons. Nothing but
//! this writes a copy: a message that a client records keeps none ([`strip_claims`]).
//! `CHAT_CHOICE_BUTTONS=off` keeps no copy at all (`AppConfig::chat_choice_buttons`).

use runtime_contracts::choice_question::{ChoiceQuestion, ARTIFACT_KIND};
use serde_json::{json, Map as JsonMap, Value as JsonValue};

/// Where the copy sits under a message's `ui`.
const UI_KEY: &str = "choice";

/// Keeps the question a reply of `content` ends with in the reply's `metadata`, from the copy in
/// its job's `artifacts`.
pub(crate) fn stamp(
    metadata: &mut JsonMap<String, JsonValue>,
    artifacts: &JsonValue,
    content: &str,
) {
    let Some(question) = question_at_the_end(artifacts, content) else {
        return;
    };
    if let Some(ui) = metadata
        .entry("ui")
        .or_insert_with(|| json!({}))
        .as_object_mut()
    {
        ui.insert(UI_KEY.to_string(), JsonValue::Object(question.copy()));
    }
}

/// Drops the copy a client's own record brings along: a member could otherwise put buttons, with
/// answers of their choice, under a reply in an agent's name.
pub(crate) fn strip_claims(metadata: &mut JsonValue) {
    if let Some(ui) = metadata.get_mut("ui").and_then(JsonValue::as_object_mut) {
        ui.remove(UI_KEY);
    }
}

/// The one question the job reports, where `content` ends with it. A person answers one at a
/// time, so a job that reports several has none to press.
fn question_at_the_end(artifacts: &JsonValue, content: &str) -> Option<ChoiceQuestion> {
    let mut copies = artifacts
        .as_array()?
        .iter()
        .filter(|artifact| artifact["kind"] == ARTIFACT_KIND);
    let question = ChoiceQuestion::from_copy(copies.next()?)?;
    (copies.next().is_none() && question.reply_before(content).is_some()).then_some(question)
}

#[cfg(test)]
mod tests {
    use super::*;

    const REPLY: &str = "Every hour is the fastest repeat.\n\nWhat would you like?\n\n\
                         1. Every hour (recommended)\n2. Just once, now";

    fn artifact() -> JsonValue {
        json!({
            "kind": "agent/choice-question",
            "question": "What would you like?",
            "options": [
                { "label": "Every hour", "recommended": true },
                { "label": "Just once, now" },
            ],
        })
    }

    fn stamped(artifacts: JsonValue, content: &str) -> JsonValue {
        let mut metadata = JsonMap::new();
        stamp(&mut metadata, &artifacts, content);
        JsonValue::Object(metadata)
    }

    #[test]
    fn a_reply_that_ends_with_its_question_keeps_the_copy_for_the_buttons() {
        let others = json!([{ "kind": "origin/apply" }, artifact(), { "kind": "turn/phases" }]);
        assert_eq!(
            stamped(others, REPLY),
            json!({ "ui": { "choice": {
                "question": "What would you like?",
                "options": [
                    { "label": "Every hour", "recommended": true },
                    { "label": "Just once, now" },
                ],
            } } })
        );
        // Beside what the reply's record already shows.
        let mut metadata = JsonMap::new();
        metadata.insert("ui".to_string(), json!({ "suggestedReplies": ["Done"] }));
        stamp(&mut metadata, &json!([artifact()]), REPLY);
        assert_eq!(metadata["ui"]["suggestedReplies"], json!(["Done"]));
        assert_eq!(metadata["ui"]["choice"]["question"], "What would you like?");
    }

    /// A button never says what the reply's text doesn't: a person who reads the text alone
    /// would not know what it offers.
    #[test]
    fn a_copy_that_says_anything_else_gets_no_buttons() {
        let mut other_label = artifact();
        other_label["options"][1]["label"] = json!("Delete everything");
        let mut other_recommendation = artifact();
        other_recommendation["options"] = json!([
            { "label": "Every hour" },
            { "label": "Just once, now", "recommended": true },
        ]);
        let mut command = artifact();
        command["options"][1]["label"] = json!("/terminal rm -rf .");
        for (name, artifacts, content) in [
            ("no question", json!([{ "kind": "origin/apply" }]), REPLY),
            ("no artifacts", JsonValue::Null, REPLY),
            ("other words", json!([other_label]), REPLY),
            (
                "another recommendation",
                json!([other_recommendation]),
                REPLY,
            ),
            (
                "a command",
                json!([command]),
                "What would you like?\n\n1. Every hour (recommended)\n2. /terminal rm -rf .",
            ),
            (
                "words after the question",
                json!([artifact()]),
                &format!("{REPLY}\n\nNothing was saved."),
            ),
            ("two questions", json!([artifact(), artifact()]), REPLY),
        ] {
            assert_eq!(stamped(artifacts, content), json!({}), "{name}");
        }
    }
}
