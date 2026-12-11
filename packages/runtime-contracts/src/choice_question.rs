//! A question with buttons: one question the AI ends its turn with, two to four short answers to
//! press, and at most one of them recommended (docs/Chat-Activity.md, "A question with buttons").
//!
//! It travels on the turn's own reply, twice. The reply's text ends with the question and its
//! options as plain text ([`ChoiceQuestion::text`]): what an older app, the command line, a chat's
//! preview line and the AI's own history show. A structured copy goes beside it
//! ([`ChoiceQuestion::copy`]). Studio shows buttons in place of that text only where both say the
//! same ([`ChoiceQuestion::reply_before`]), so a button never offers words the text doesn't hold.
//!
//! A press sends the button's label as the person's own message and does nothing else. A question
//! these rules can't make buttons of ([`ChoiceQuestion::fits_buttons`]) is never lost: it stays in
//! the reply as text.
//!
//! `choice_question_fixtures.json` pins the rules, and Studio's copy (`choiceQuestion.ts`) is
//! tested against the same file.

use serde_json::{json, Map, Value};

use crate::visible_text::is_default_ignorable;

/// The kind of the job artifact that carries the structured copy from the runtime to the
/// controller.
pub const ARTIFACT_KIND: &str = "agent/choice-question";
/// The fewest and the most buttons a question has.
pub const MIN_OPTIONS: usize = 2;
pub const MAX_OPTIONS: usize = 4;
/// The longest question that gets buttons, in characters.
pub const MAX_QUESTION_CHARS: usize = 300;
/// The longest label a button has, in characters.
pub const MAX_LABEL_CHARS: usize = 60;

/// What the text says after the option the AI recommends.
const RECOMMENDED_MARK: &str = " (recommended)";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChoiceOption {
    /// The words on the button, which are the message a press sends.
    pub label: String,
    pub recommended: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChoiceQuestion {
    question: String,
    options: Vec<ChoiceOption>,
}

impl ChoiceQuestion {
    /// Reads a question as the AI wrote it: `{ question, options: [{ label, recommended }] }`.
    /// Each text becomes one line of characters a person can see, an option said twice is kept
    /// once, and where several are recommended none is. `None` without a question.
    pub fn read(value: &Value) -> Option<Self> {
        let question = one_line(value.get("question")?.as_str()?)?;
        let mut options: Vec<ChoiceOption> = Vec::new();
        for option in value
            .get("options")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let written = option.get("label").unwrap_or(option).as_str();
            let Some(written) = written.and_then(one_line) else {
                continue;
            };
            let (label, marked) = without_mark(&written);
            let recommended =
                marked || option.get("recommended").and_then(Value::as_bool) == Some(true);
            match options
                .iter_mut()
                .find(|other| other.label.to_lowercase() == label.to_lowercase())
            {
                Some(other) => other.recommended |= recommended,
                None => options.push(ChoiceOption {
                    label: label.to_string(),
                    recommended,
                }),
            }
        }
        if options.iter().filter(|option| option.recommended).count() > 1 {
            for option in &mut options {
                option.recommended = false;
            }
        }
        Some(Self { question, options })
    }

    /// Reads a structured copy, which has nothing left to clean and fits buttons. `None` for
    /// anything else.
    pub fn from_copy(copy: &Value) -> Option<Self> {
        let question = Self::read(copy)?;
        let written = copy.get("options")?.as_array()?;
        let exact = copy.get("question")?.as_str()? == question.question
            && written.len() == question.options.len()
            && written
                .iter()
                .zip(&question.options)
                .all(|(written, option)| {
                    written.get("label").and_then(Value::as_str) == Some(option.label.as_str())
                        && (written.get("recommended").and_then(Value::as_bool) == Some(true))
                            == option.recommended
                });
        (exact && question.fits_buttons()).then_some(question)
    }

    /// The structured copy: `{ question, options: [{ label, recommended: true }] }`, with
    /// `recommended` only on the recommended option.
    pub fn copy(&self) -> Map<String, Value> {
        let options = self
            .options
            .iter()
            .map(|option| {
                if option.recommended {
                    json!({ "label": option.label, "recommended": true })
                } else {
                    json!({ "label": option.label })
                }
            })
            .collect();
        Map::from_iter([
            ("question".to_string(), Value::String(self.question.clone())),
            ("options".to_string(), Value::Array(options)),
        ])
    }

    /// Whether the question can be shown with buttons: few enough short answers, each of them
    /// words and nothing else. A label that starts with `/` would run a command in Studio's
    /// message box, and one with an `@handle` is for somebody else.
    pub fn fits_buttons(&self) -> bool {
        (MIN_OPTIONS..=MAX_OPTIONS).contains(&self.options.len())
            && self.question.chars().count() <= MAX_QUESTION_CHARS
            && self.options.iter().all(|option| {
                option.label.chars().count() <= MAX_LABEL_CHARS
                    && !option.label.starts_with('/')
                    && !names_someone(&option.label)
            })
    }

    /// The question and its options as plain text: the question on a line, then a numbered list.
    pub fn text(&self) -> String {
        let mut text = self.question.clone();
        for (index, option) in self.options.iter().enumerate() {
            text.push_str(if index == 0 { "\n\n" } else { "\n" });
            text.push_str(&format!("{}. {}", index + 1, option.label));
            if option.recommended {
                text.push_str(RECOMMENDED_MARK);
            }
        }
        text
    }

    /// Ends `reply` with the question's text. A reply that already ends with the question, with or
    /// without its options, keeps it once.
    pub fn end_reply(&self, reply: &mut String) {
        let said = reply.trim_end();
        let before = [self.text().as_str(), self.question.as_str()]
            .into_iter()
            .find_map(|asked| {
                said.strip_suffix(asked)
                    .filter(|before| ends_a_sentence(before))
            })
            .unwrap_or(said);
        reply.truncate(before.trim_end().len());
        if !reply.is_empty() {
            reply.push_str("\n\n");
        }
        reply.push_str(&self.text());
    }

    /// What `reply` says before the question's text, where it ends with exactly that.
    pub fn reply_before<'a>(&self, reply: &'a str) -> Option<&'a str> {
        let before = reply.strip_suffix(self.text().as_str())?;
        (before.is_empty() || before.ends_with("\n\n")).then(|| before.trim_end())
    }
}

/// `text` as one line of characters a person can see: without hidden characters, with every run
/// of spaces and line breaks as one space. `None` when nothing is left to see. The zero-width
/// joiners and the emoji and text presentation selectors stay, because scripts and emoji need
/// them.
fn one_line(text: &str) -> Option<String> {
    let kept = |character: &char| {
        !is_default_ignorable(*character)
            || matches!(character, '\u{200C}' | '\u{200D}' | '\u{FE0E}' | '\u{FE0F}')
    };
    let spaced: String = text
        .chars()
        .filter(kept)
        .map(|character| {
            if character.is_control() {
                ' '
            } else {
                character
            }
        })
        .collect();
    let line = spaced.split_whitespace().collect::<Vec<_>>().join(" ");
    line.chars()
        .any(|character| !character.is_whitespace() && !is_default_ignorable(character))
        .then_some(line)
}

/// `label` without a "(recommended)" the AI wrote into it, and whether it did: the mark is
/// Studio's to show and no part of the answer.
fn without_mark(label: &str) -> (&str, bool) {
    let cut = label.len().checked_sub(RECOMMENDED_MARK.len());
    match cut.and_then(|cut| label.split_at_checked(cut)) {
        Some((rest, mark)) if !rest.is_empty() && mark.eq_ignore_ascii_case(RECOMMENDED_MARK) => {
            (rest, true)
        }
        _ => (label, false),
    }
}

/// Whether `label` holds an `@handle`: an at sign that starts a word. One inside a word, as in an
/// email address, names nobody here.
fn names_someone(label: &str) -> bool {
    let characters: Vec<char> = label.chars().collect();
    characters.windows(2).enumerate().any(|(index, pair)| {
        let inside_a_word = index > 0
            && (characters[index - 1].is_alphanumeric()
                || matches!(characters[index - 1], '.' | '_' | '%' | '+' | '-'));
        pair[0] == '@' && pair[1].is_ascii_alphanumeric() && !inside_a_word
    })
}

/// Whether what stands before a repeated question is a sentence of its own: nothing, a finished
/// sentence, or an earlier line.
fn ends_a_sentence(before: &str) -> bool {
    let said = before.trim_end();
    said.is_empty()
        || before[said.len()..].contains('\n')
        || (said.len() < before.len() && said.ends_with(['.', '!', '?', ':', '\u{2026}']))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixtures() -> Value {
        serde_json::from_str(include_str!("choice_question_fixtures.json")).expect("fixtures")
    }

    fn cases(fixtures: &Value, list: &str) -> Vec<Value> {
        let cases = fixtures[list].as_array().expect(list).clone();
        assert!(!cases.is_empty(), "{list}");
        cases
    }

    #[test]
    fn a_written_question_becomes_clean_text_and_buttons_where_it_fits() {
        for case in cases(&fixtures(), "written") {
            let name = &case["name"];
            let question = ChoiceQuestion::read(&case["action"])
                .unwrap_or_else(|| panic!("{name} should be a question"));
            assert_eq!(
                question.text(),
                case["text"].as_str().expect("text"),
                "{name}"
            );
            assert_eq!(question.fits_buttons(), case["copy"].is_object(), "{name}");
            if question.fits_buttons() {
                assert_eq!(Value::Object(question.copy()), case["copy"], "{name}");
                assert_eq!(
                    ChoiceQuestion::from_copy(&case["copy"]),
                    Some(question),
                    "{name}"
                );
            }
        }
        for case in cases(&fixtures(), "notQuestions") {
            assert_eq!(
                ChoiceQuestion::read(&case["action"]),
                None,
                "{}",
                case["name"]
            );
        }
    }

    #[test]
    fn only_a_clean_copy_that_fits_is_read_back() {
        for case in cases(&fixtures(), "refusedCopies") {
            assert_eq!(
                ChoiceQuestion::from_copy(&case["copy"]),
                None,
                "{}",
                case["name"]
            );
        }
    }

    #[test]
    fn a_reply_shows_buttons_only_where_it_ends_with_the_same_words() {
        for case in cases(&fixtures(), "replies") {
            let name = &case["name"];
            let question = ChoiceQuestion::from_copy(&case["copy"])
                .unwrap_or_else(|| panic!("{name} should have a copy that reads"));
            assert_eq!(
                question.reply_before(case["content"].as_str().expect("content")),
                case["before"].as_str(),
                "{name}"
            );
        }
    }

    #[test]
    fn the_question_ends_the_reply_once() {
        let question = ChoiceQuestion::read(&json!({
            "question": "What would you like?",
            "options": [{ "label": "Every hour", "recommended": true }, { "label": "Just once, now" }],
        }))
        .expect("a question");
        let asked = "What would you like?\n\n1. Every hour (recommended)\n2. Just once, now";
        for (reply, before) in [
            ("", ""),
            (
                "No schedule runs faster than every hour.",
                "No schedule runs faster than every hour.",
            ),
            (
                "Every hour is the fastest. What would you like?",
                "Every hour is the fastest.",
            ),
            (
                "Every hour is the fastest.\n\nWhat would you like?\n",
                "Every hour is the fastest.",
            ),
            (
                "I can't go faster\nWhat would you like?",
                "I can't go faster",
            ),
            ("What would you like?", ""),
            // With its options, as a reply with a question reads in the history the AI gets.
            (asked, ""),
            (
                "Every hour is the fastest.\n\nWhat would you like?\n\n\
                 1. Every hour (recommended)\n2. Just once, now\n",
                "Every hour is the fastest.",
            ),
            (
                "Every hour is the fastest. What would you like?\n\n\
                 1. Every hour (recommended)\n2. Just once, now",
                "Every hour is the fastest.",
            ),
            // Not the same question: the last words of a longer one.
            (
                "And then, What would you like?",
                "And then, What would you like?",
            ),
        ] {
            let mut ended = reply.to_string();
            question.end_reply(&mut ended);
            let expected = if before.is_empty() {
                asked.to_string()
            } else {
                format!("{before}\n\n{asked}")
            };
            assert_eq!(ended, expected, "{reply:?}");
            assert_eq!(question.reply_before(&ended), Some(before), "{reply:?}");
        }
    }
}
