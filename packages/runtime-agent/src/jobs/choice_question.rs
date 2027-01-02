//! A turn that ends with a question the person answers with a button
//! (docs/Chat-Activity.md, "A question with buttons"). `runtime_contracts::choice_question` has
//! the question's shape, its limits and its words as text; this is which turns may ask one, what
//! they are told, and how it leaves the turn.
//!
//! The question closes the reply as text, whatever shows it, and a structured copy goes beside it
//! as a job artifact, which the controller checks and Studio shows as buttons. Such a question
//! ends the turn, so no machine waits for the answer. One that can't be buttons, or that a turn
//! which may not ask this way asked anyway, keeps its words and gets no copy.

use runtime_contracts::choice_question::ARTIFACT_KIND;
use serde_json::{Value as JsonValue, json};

use super::{
    CodexAction, CodexOutcome, DEFAULT_CODEX_OUTCOME_SUMMARY, browser_request_unsupported,
    job_is_an_automations_run, job_is_unattended,
};
use crate::controller::LeaseJob;

/// How to ask with buttons. Which questions are asked this way is a skill's to say, so the same
/// contract serves every skill, and what to ask about at all stays with `AGENTS.md`'s "Replies".
pub(super) const CONTRACT: &str = "\nQuestions with buttons:\n\
- When a skill says to ask with buttons, end the turn with one `request_choice` action: { type: 'request_choice', question: string, options: [{ label: string, optional recommended: true }, ...two to four in all] }. Ask anything else in `summary`.\n\
- A press sends the `label` as the person's own message and does nothing else, so make each a short answer in their words, at most 60 characters. Recommend at most one. Use plain words in the question and the labels, no Markdown.\n\
- Do nothing that waits for the answer. Say why in `summary` and only ask in `question`, shown right under it: say nothing twice. No options or buttons in `summary`: some apps show a plain list.\n\
- Never ask this way for a secret or a sign-in, or to confirm what the person just asked for.\n";

/// What a scheduled run is told besides, however it answers: nobody is there as it runs, and its
/// next run may come before anyone looks.
pub(super) const SCHEDULED_RUN_RULE: &str = "\
- This is a scheduled run, and nobody is here to answer. Where you would ask, take the option you recommend if it can be undone, and say which one you took. Otherwise do nothing that depends on the answer and ask: the question waits in this chat.\n";

/// What [`SCHEDULED_RUN_RULE`] stands under in a run that isn't told how to ask with buttons.
pub(super) const IN_WORDS_HEADING: &str = "\nQuestions:\n";

/// Whether a turn may end with a question with buttons: one the person talks to, or an
/// automation's run, whose chat the person can answer in later. Workers, lead checkpoints and
/// planning turns act on work handed to them, a browser turn has no actions but its browser's, and
/// a hand-back or a granted turn has its own ending ([`browser_request_unsupported`]). A space
/// review answers in a record of its own, which nobody replies to.
pub(super) fn offered(job: &LeaseJob) -> bool {
    !browser_request_unsupported(job) && (!job_is_unattended(job) || is_scheduled_run(job))
}

/// An automation's run that posts its result in the automation's chat, so not a space review.
pub(super) fn is_scheduled_run(job: &LeaseJob) -> bool {
    let metadata = &job.payload["metadata"];
    job_is_an_automations_run(job)
        && metadata["spaceReview"].is_null()
        && metadata["controllerDispatch"]["suppressUserMessage"] != json!(true)
}

/// What a turn reads about its questions, empty where that is nothing. A turn that answers in
/// `plain_text`, as a change to the space's files or a report on a selection does, has no action to
/// ask with, so all that is left there is what a scheduled run does with nobody there.
pub(super) fn contract_for(job: &LeaseJob, plain_text: bool) -> String {
    let parts: &[&str] = match (offered(job), plain_text, is_scheduled_run(job)) {
        (true, false, false) => &[CONTRACT],
        (true, false, true) => &[CONTRACT, SCHEDULED_RUN_RULE],
        (true, true, true) => &[IN_WORDS_HEADING, SCHEDULED_RUN_RULE],
        (true, true, false) | (false, ..) => &[],
    };
    parts.concat()
}

/// Turns the questions of a turn that may not ask with buttons into words of its reply, as soon as
/// the reply is read: such a turn is held to its work like any other reply without a question.
pub(super) fn say_in_words_where_not_offered(job: &LeaseJob, outcome: &mut CodexOutcome) {
    if offered(job) {
        return;
    }
    if close_reply(outcome).is_some() {
        tracing::warn!(
            job_id = %job.id,
            "a turn that may not ask with buttons emitted request_choice: its question stays text"
        );
    }
}

/// Ends the reply with the questions it asked, after everything else it says, and returns the
/// structured copy for its buttons. None for no question, for one that can't be buttons, and for
/// several: the person answers one at a time, and a press on one would leave the others open.
pub(super) fn close_reply(outcome: &mut CodexOutcome) -> Option<JsonValue> {
    let mut questions = Vec::new();
    outcome.actions.retain(|action| match action {
        CodexAction::RequestChoice(question) => {
            questions.push(question.clone());
            false
        }
        _ => true,
    });
    if questions.is_empty() {
        return None;
    }
    if outcome.summary == DEFAULT_CODEX_OUTCOME_SUMMARY {
        outcome.summary.clear();
    }
    for question in &questions {
        question.end_reply(&mut outcome.summary);
    }
    let [question] = questions.as_slice() else {
        return None;
    };
    question.fits_buttons().then(|| {
        let mut artifact = question.copy();
        artifact.insert("kind".to_string(), json!(ARTIFACT_KIND));
        JsonValue::Object(artifact)
    })
}
