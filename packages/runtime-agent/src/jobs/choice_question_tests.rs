//! A question with buttons, from the AI's reply to what leaves the turn: which turns may ask one,
//! what they are told, and that its words are never lost.

use super::choice_question::{
    CONTRACT, IN_WORDS_HEADING, SCHEDULED_RUN_RULE, close_reply, contract_for, offered,
    say_in_words_where_not_offered,
};
use super::tests::{test_job_processor, test_lease_job};
use super::*;

const IN_WORDS: &str =
    "What would you like?\n\n1. Every hour (recommended)\n2. Just once, now\n3. Don't set it up";

fn chat_turn(metadata: JsonValue) -> LeaseJob {
    test_lease_job(Some("feature"), json!({ "metadata": metadata }))
}

fn scheduled_run() -> JsonValue {
    json!({ "automation": { "id": "automation-1", "name": "Coin flip" } })
}

/// The action as the reply grammar writes it, every other field null.
fn question_action() -> JsonValue {
    json!({
        "type": "request_choice",
        "question": "What would you like?",
        "options": [
            { "label": "Every hour", "recommended": true },
            { "label": "Just once, now", "recommended": null },
            { "label": "Don't set it up", "recommended": false },
        ],
        "questions": null,
        "description": null,
        "status": null,
    })
}

fn reply(summary: &str, actions: JsonValue) -> CodexOutcome {
    extract_codex_outcome(&json!({
        "summary": summary, "code": "", "files": [], "actions": actions,
    }))
    .expect("a reply")
}

fn prompt_of(job: &LeaseJob, provider_state: Option<&JsonValue>) -> (String, JsonValue) {
    let tmp = tempfile::tempdir().expect("temp dir");
    learn::ensure_project_memory_scaffold(tmp.path());
    let project_id = Uuid::new_v4();
    let mut job = job.clone();
    job.project_id = Some(project_id);
    let (prompt, _, metrics) = test_job_processor(tmp.path())
        .build_prompt_with_text(
            &project_id,
            &job,
            tmp.path(),
            "flip a coin every minute and tell me heads or tails",
            true,
            provider_state,
            &[],
            None,
            None,
        )
        .expect("prompt should build");
    (prompt, metrics)
}

#[test]
fn runtime_context_identifies_the_agent_that_asked_on_a_follow_up() {
    let restored = json!({ "defaultThreadId": "thread", "historyReplayRequired": false });
    for state in [None, Some(&restored)] {
        let job = chat_turn(json!({"agent":{"handle":"@Helper"}}));
        assert!(
            prompt_of(&job, state)
                .0
                .contains("- Current agent: @helper\n")
        );
        let invalid = chat_turn(json!({"agent":{"handle":"name\nother text"}}));
        assert!(!prompt_of(&invalid, state).0.contains("- Current agent:"));
    }
}

#[test]
fn the_agent_knows_when_an_offer_would_be_private() {
    let restored = json!({ "defaultThreadId": "thread", "historyReplayRequired": false });
    for state in [None, Some(&restored)] {
        for (visibility, kind) in [
            ("private", "private"),
            ("public", "shared"),
            ("team", "shared"),
        ] {
            let job = chat_turn(json!({"conversationVisibility":visibility}));
            assert!(
                prompt_of(&job, state)
                    .0
                    .contains(&format!("- This is a {kind} chat."))
            );
        }
        let unknown = chat_turn(json!({"conversationVisibility":"private\nextra"}));
        assert!(
            !prompt_of(&unknown, state)
                .0
                .contains("This is a private chat.")
        );
    }
}

#[test]
fn only_a_quiet_scheduled_check_can_suppress_the_evidence_summary() {
    let restored = json!({ "defaultThreadId": "thread", "historyReplayRequired": false });
    let mut quiet = scheduled_run();
    quiet["groupParticipation"] = json!({
        "decision":"agent_evaluation", "reason":"automation_nothing_to_report",
        "enforcedBy":"runtime-controller"
    });
    let mut untrusted = quiet.clone();
    untrusted["groupParticipation"]["enforcedBy"] = json!("client");
    let mut review = quiet.clone();
    review["spaceReview"] = json!({"enforcedBy":"runtime-controller"});
    for state in [None, Some(&restored)] {
        for metadata in [
            quiet.clone(),
            scheduled_run(),
            untrusted.clone(),
            review.clone(),
            json!({}),
        ] {
            let (prompt, _) = prompt_of(&chat_turn(metadata.clone()), state);
            assert_eq!(
                prompt.contains("Monitoring alone does not authorize edits"),
                metadata == quiet
            );
            assert_eq!(
                prompt.contains("return exactly NO_RESPONSE (in `summary` for JSON"),
                metadata == quiet
            );
        }
    }
}

#[test]
fn a_turn_that_may_ask_reads_how_and_a_scheduled_run_what_to_do_with_nobody_there() {
    let restored = json!({ "defaultThreadId": "existing-thread", "historyReplayRequired": false });
    for (name, metadata, provider_state, scheduled) in [
        ("a new chat", json!({}), None, false),
        ("a later turn", json!({}), Some(&restored), false),
        ("a scheduled run", scheduled_run(), None, true),
        (
            "a later scheduled run",
            scheduled_run(),
            Some(&restored),
            true,
        ),
    ] {
        let (prompt, metrics) = prompt_of(&chat_turn(metadata), provider_state);
        assert_eq!(prompt.matches(CONTRACT).count(), 1, "{name}");
        assert_eq!(prompt.contains(SCHEDULED_RUN_RULE), scheduled, "{name}");
        assert!(
            prompt.find(CONTRACT) < prompt.find("Latest user request:"),
            "{name}"
        );
        assert!(
            metrics["promptSections"]["choiceQuestion"]["chars"].as_u64() > Some(0),
            "{name}"
        );
    }
}

/// A run that may change the space's files answers in plain text, with no action to ask with. It
/// still reads what to do with nobody there.
#[test]
fn a_scheduled_run_that_changes_files_reads_what_to_do_with_nobody_there() {
    for (key, change) in [
        (
            "runtimeExpectations",
            json!({ "workspaceFileChanges": true }),
        ),
        (
            "agentRoutingPreflight",
            json!({ "workspaceFileChangeRequirement": "conditional" }),
        ),
    ] {
        let mut metadata = scheduled_run();
        metadata[key] = change;
        let (prompt, metrics) = prompt_of(&chat_turn(metadata), None);
        let section = [IN_WORDS_HEADING, SCHEDULED_RUN_RULE].concat();
        assert_eq!(prompt.matches(&section).count(), 1, "{key}");
        assert!(!prompt.contains("request_choice"), "{key}");
        assert_eq!(
            metrics["promptSections"]["choiceQuestion"]["chars"],
            json!(section.chars().count()),
            "{key}"
        );
    }
}

/// Octo answered "flip a coin every minute" from the automations skill's line in the skills index,
/// without opening the skill (a live test, Dec 11). So that line says to ask with buttons, and the
/// same prompt says how.
#[test]
fn a_turn_that_never_opens_the_skill_is_still_told_to_ask_with_buttons() {
    let (prompt, _) = prompt_of(&chat_turn(json!({})), None);
    assert!(!prompt.contains("## Schedule mapping"));
    let line = prompt
        .lines()
        .find(|line| line.starts_with("- instafy-automations: "))
        .expect("the skill's line");
    assert!(
        line.contains("For anything more often, ask, with buttons if you can"),
        "{line}"
    );
    assert!(prompt.contains(CONTRACT));
}

#[test]
fn a_turn_that_cannot_ask_with_buttons_is_not_told_how() {
    let mut granted = chat_turn(json!({}));
    granted.grants = vec![crate::provider_mcp::tests::leased_grant()];
    assert!(!offered(&granted));
    for metadata in [
        json!({"agentCollaboration":{"mode":"team_plan", "requested":true}}),
        json!({"multiAgentPlan":{"role":"worker"}}),
        json!({"multiAgentPlan":{"role":"lead_continuation"}}),
        json!({"browserTransport":"desktop-personal"}),
        json!({"browserTransport":"shared"}),
        json!({"browserHandBack":{"verified": true, "reply": "Read the timetable."}}),
        // A space review's result is a record of its own, which nobody replies to.
        json!({
            "automation": { "id": "automation-2", "name": "Space review" },
            "spaceReview": { "automationId": "automation-2", "enforcedBy": "runtime-controller" },
            "controllerDispatch": { "suppressUserMessage": true },
        }),
        json!({"controllerDispatch":{"suppressUserMessage": true}}),
        // These answer in plain text, with no action to ask with.
        json!({"runtimeExpectations":{"workspaceFileChanges": true}}),
        json!({"replyContext":{"kind":"message_selection", "action":"summarize"}}),
    ] {
        let (prompt, metrics) = prompt_of(&chat_turn(metadata.clone()), None);
        assert!(!prompt.contains("Questions with buttons:"), "{metadata}");
        assert!(
            metrics["promptSections"].get("choiceQuestion").is_none(),
            "{metadata}"
        );
    }
}

#[test]
fn the_rule_names_the_limits_and_rides_on_every_chat_turn_for_few_tokens() {
    for phrase in [
        "When a skill says to ask with buttons",
        "`request_choice`",
        "as the person's own message and does nothing else",
        &format!(
            "at most {} characters",
            runtime_contracts::choice_question::MAX_LABEL_CHARS
        ),
        "two to four",
        "Recommend at most one",
        // The card shows the raw marks.
        "no Markdown",
        // The card shows the question right under the reply's words.
        "only ask in `question`, shown right under it: say nothing twice",
        // What an older app, the command line and a chat's preview line show.
        "No options or buttons in `summary`: some apps show a plain list",
        "Never ask this way for a secret or a sign-in",
    ] {
        assert!(CONTRACT.contains(phrase), "{phrase}");
    }
    assert_eq!(
        (
            runtime_contracts::choice_question::MIN_OPTIONS,
            runtime_contracts::choice_question::MAX_OPTIONS
        ),
        (2, 4)
    );
    for rule in [CONTRACT, SCHEDULED_RUN_RULE] {
        assert!(!rule.contains('\u{2014}'));
        assert!(rule.ends_with('\n') && !rule.ends_with("\n\n"));
    }
    let chat = estimate_prompt_token_count(CONTRACT);
    assert!(chat <= 200, "the rule grew to {chat} tokens");
    let run = estimate_prompt_token_count(&contract_for(&chat_turn(scheduled_run()), false));
    assert!(run <= 270, "a scheduled run's rule grew to {run} tokens");
}

#[test]
fn a_question_ends_the_reply_in_words_with_a_copy_for_its_buttons() {
    let mut outcome = reply(
        "Every hour is the fastest repeat.",
        json!([question_action()]),
    );
    // Nothing the turn would have done is missing: it waits for the answer.
    assert!(outcome_defers_workspace_file_changes(&outcome));
    assert!(outcome_defers_command_execution(&outcome));

    say_in_words_where_not_offered(&chat_turn(json!({})), &mut outcome);
    assert_eq!(outcome.summary, "Every hour is the fastest repeat.");
    // The runtime's own lines come before the question.
    save_report::append_not_saved(&mut outcome.summary, &["Nothing was saved.".to_string()]);
    let copy = close_reply(&mut outcome);
    assert_eq!(
        outcome.summary,
        format!("Every hour is the fastest repeat.\n\nNothing was saved.\n\n{IN_WORDS}")
    );
    assert_eq!(
        copy,
        Some(json!({
            "kind": "agent/choice-question",
            "question": "What would you like?",
            "options": [
                { "label": "Every hour", "recommended": true },
                { "label": "Just once, now" },
                { "label": "Don't set it up" },
            ],
        }))
    );
    assert!(outcome.actions.is_empty());
    assert_eq!(close_reply(&mut outcome), None);
}

#[test]
fn a_question_posts_no_message_of_its_own() {
    let outcome = reply("", json!([question_action()]));
    assert!(build_final_messages_from_actions(&outcome.actions, None).is_empty());
}

/// The reply's grammar also has the field a helper writes its questions in. Without this a question
/// written there left nothing: not even its words.
#[test]
fn a_question_written_as_a_helper_writes_its_own_is_read_too() {
    let mut action = question_action();
    action["questions"] = json!([{ "question": action["question"], "options": action["options"] }]);
    action["question"] = JsonValue::Null;
    action["options"] = JsonValue::Null;
    let mut outcome = reply("Every hour is the fastest repeat.", json!([action]));
    assert!(close_reply(&mut outcome).is_some());
    assert_eq!(
        outcome.summary,
        format!("Every hour is the fastest repeat.\n\n{IN_WORDS}")
    );
}

/// A reply with no words of its own is the question alone, never the runtime's placeholder.
#[test]
fn a_question_can_be_all_the_reply_says() {
    for value in [
        json!({ "summary": "", "actions": [question_action()] }),
        json!({ "summary": "  \n", "actions": [question_action()] }),
        json!({ "actions": [question_action()] }),
    ] {
        let mut outcome = extract_codex_outcome(&value).expect("a reply");
        assert!(close_reply(&mut outcome).is_some(), "{value}");
        assert_eq!(outcome.summary, IN_WORDS, "{value}");
    }
}

#[test]
fn a_question_that_cannot_be_buttons_stays_in_the_reply() {
    let mut one_option = question_action();
    one_option["options"] = json!([{ "label": "Every hour", "recommended": null }]);
    let mut outcome = reply("Every hour is the fastest repeat.", json!([one_option]));
    assert_eq!(close_reply(&mut outcome), None);
    assert_eq!(
        outcome.summary,
        "Every hour is the fastest repeat.\n\nWhat would you like?\n\n1. Every hour"
    );

    // Two at once: the person answers one at a time, and a press on one would leave the other
    // open.
    let mut other = question_action();
    other["question"] = json!("And which coin?");
    let mut outcome = reply("Two things first.", json!([question_action(), other]));
    assert_eq!(close_reply(&mut outcome), None);
    assert_eq!(
        outcome.summary,
        format!(
            "Two things first.\n\n{IN_WORDS}\n\n{}",
            IN_WORDS.replace("What would you like?", "And which coin?")
        )
    );

    // Nothing to ask: no action at all.
    let mut empty = question_action();
    empty["question"] = JsonValue::Null;
    assert!(reply("Done.", json!([empty])).actions.is_empty());
}

/// A turn that may not ask with buttons keeps its question as words, and is held to its work like
/// any other reply: a worker's question is no reason to skip its change.
#[test]
fn a_turn_that_may_not_ask_says_it_in_words_and_still_owes_its_work() {
    for metadata in [
        json!({"multiAgentPlan":{"role":"worker"}}),
        json!({"multiAgentPlan":{"role":"lead_continuation"}}),
        json!({"browserTransport":"shared"}),
        json!({"controllerDispatch":{"suppressUserMessage": true}}),
    ] {
        let mut outcome = reply("I need to know first.", json!([question_action()]));
        say_in_words_where_not_offered(&chat_turn(metadata.clone()), &mut outcome);
        assert_eq!(
            outcome.summary,
            format!("I need to know first.\n\n{IN_WORDS}"),
            "{metadata}"
        );
        assert!(
            !outcome_defers_workspace_file_changes(&outcome),
            "{metadata}"
        );
        assert!(!outcome_defers_command_execution(&outcome), "{metadata}");
        assert_eq!(close_reply(&mut outcome), None, "{metadata}");
    }
    let mut outcome = reply("I need to know first.", json!([question_action()]));
    say_in_words_where_not_offered(&chat_turn(scheduled_run()), &mut outcome);
    assert_eq!(outcome.summary, "I need to know first.");
}

/// A card beside a question keeps the reply's words: the question is in them.
#[test]
fn a_browser_card_beside_a_question_keeps_the_replys_words() {
    let mut outcome = reply(
        "The shop's page has the answer.",
        json!([
            question_action(),
            { "type": "request_browser", "task": "Read https://example.com/returns" },
        ]),
    );
    post_only_the_card(&chat_turn(json!({})), &mut outcome);
    assert_eq!(outcome.summary, "The shop's page has the answer.");
    assert!(close_reply(&mut outcome).is_some());
    assert_eq!(outcome.actions.len(), 1);
}
