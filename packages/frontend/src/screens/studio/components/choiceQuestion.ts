import { promptMetadataRecords } from "../../../conversations/runFailurePresentation";
import type { ChatMessage } from "../types";
import { isRecord } from "../../../utils/isRecord";
import { isBrowserNoticePrompt } from "./browserHandBack";

/**
 * A question with buttons (docs/Chat-Activity.md, "A question with buttons"):
 * the question a reply ends with, its two to four short answers, and at most
 * one of them recommended.
 *
 * The reply's text says the question and its options, and a structured copy
 * comes beside it (`ui.choice`). Studio shows buttons in place of that text
 * only where both say the same, so a button never offers words the text
 * doesn't hold. The rules are `packages/runtime-contracts/src/choice_question.rs`;
 * `choice_question_fixtures.json`, beside that file, pins both copies.
 */
export type ChoiceOption = {
  /** The words on the button, which are the message a press sends. */
  label: string;
  recommended: boolean;
};

export type ChoiceQuestion = {
  question: string;
  options: ChoiceOption[];
};

const MIN_OPTIONS = 2;
const MAX_OPTIONS = 4;
const MAX_QUESTION_CHARS = 300;
const MAX_LABEL_CHARS = 60;
/** What the text says after the option the AI recommends. */
const RECOMMENDED_MARK = " (recommended)";

// Characters that show nothing or turn the text around, but for the joiners
// and presentation selectors that scripts and emoji need.
const HIDDEN = /(?!\u200c|\u200d|\ufe0e|\ufe0f)\p{Default_Ignorable_Code_Point}/u;
// In a `u` pattern only a lone surrogate matches Cs, which no Rust string holds.
const CONTROL_OR_LONE_SURROGATE = /[\p{Cc}\p{Cs}]/u;
// White space that is not one plain space between two words.
const LOOSE_WHITE_SPACE = /^\p{White_Space}|\p{White_Space}$|(?! )\p{White_Space}|\p{White_Space}{2}/u;
const VISIBLE = /(?!\p{Default_Ignorable_Code_Point})\P{White_Space}/u;
// An at sign that starts a word names somebody; one inside a word, as in an
// email address, names nobody here.
const NAMES_SOMEONE = /(?<![\p{Alphabetic}\p{N}._%+-])@[A-Za-z0-9]/u;

/** Whether `text` is one line a person can see all of, as the runtime writes it. */
function isOneCleanLine(text: string): boolean {
  return (
    VISIBLE.test(text) &&
    !HIDDEN.test(text) &&
    !CONTROL_OR_LONE_SURROGATE.test(text) &&
    !LOOSE_WHITE_SPACE.test(text)
  );
}

/** Whether `text` has at most `max` characters, counted as code points. */
function isAtMost(text: string, max: number): boolean {
  return text.length <= max || Array.from(text).length <= max;
}

/**
 * Whether a button may carry `label`: a short line of words and nothing else.
 * One that starts with `/` would run a command, and one with an `@handle` is
 * for somebody else.
 */
function isButtonLabel(label: string): boolean {
  return (
    isOneCleanLine(label) &&
    isAtMost(label, MAX_LABEL_CHARS) &&
    !label.startsWith("/") &&
    !NAMES_SOMEONE.test(label) &&
    !label.toLowerCase().endsWith(RECOMMENDED_MARK)
  );
}

/** Reads the structured copy of a question, or null for anything that gets no buttons. */
export function readChoiceQuestion(copy: unknown): ChoiceQuestion | null {
  if (!isRecord(copy) || typeof copy.question !== "string" || !Array.isArray(copy.options)) {
    return null;
  }
  const { question } = copy;
  if (!isOneCleanLine(question) || !isAtMost(question, MAX_QUESTION_CHARS)) {
    return null;
  }
  if (copy.options.length < MIN_OPTIONS || copy.options.length > MAX_OPTIONS) {
    return null;
  }
  const options: ChoiceOption[] = [];
  for (const written of copy.options) {
    if (!isRecord(written) || typeof written.label !== "string" || !isButtonLabel(written.label)) {
      return null;
    }
    options.push({ label: written.label, recommended: written.recommended === true });
  }
  const isOneOfEach = new Set(options.map(({ label }) => label.toLowerCase())).size === options.length;
  const recommended = options.filter((option) => option.recommended).length;
  return isOneOfEach && recommended <= 1 ? { question, options } : null;
}

/** The question and its options as the reply's text says them. */
export function choiceQuestionText({ question, options }: ChoiceQuestion): string {
  const list = options.map(
    ({ label, recommended }, index) => `${index + 1}. ${label}${recommended ? RECOMMENDED_MARK : ""}`,
  );
  return `${question}\n\n${list.join("\n")}`;
}

/** What `reply` says before the question, where it ends with exactly the question's text, else null. */
export function replyBeforeChoiceQuestion(question: ChoiceQuestion, reply: string): string | null {
  const text = choiceQuestionText(question);
  if (!reply.endsWith(text)) {
    return null;
  }
  const before = reply.slice(0, reply.length - text.length);
  return before === "" || before.endsWith("\n\n") ? before.trimEnd() : null;
}

/** The question a reply ends with, and what the reply says before it, or null where no buttons show. */
export function readReplyChoiceQuestion(
  message: Pick<ChatMessage, "role" | "content" | "metadata">,
): { question: ChoiceQuestion; before: string } | null {
  const ui = message.role === "assistant" && isRecord(message.metadata) ? message.metadata.ui : null;
  const question = isRecord(ui) ? readChoiceQuestion(ui.choice) : null;
  const before = question ? replyBeforeChoiceQuestion(question, message.content) : null;
  return question && before !== null ? { question, before } : null;
}

/** Where a question stands: open, answered with the option `picked`, or passed by. */
export type ChoiceQuestionState = { open: boolean; picked: string | null };

const OPEN: ChoiceQuestionState = { open: true, picked: null };
const PASSED_BY: ChoiceQuestionState = { open: false, picked: null };

/** What saying `text` does to `question`: it picks the option with those words, whatever their case, or passes it by. */
function stateAfter(question: ChoiceQuestion, text: string): ChoiceQuestionState {
  const said = text.trim().toLowerCase();
  const option = question.options.find(({ label }) => label.toLowerCase() === said);
  return option ? { open: false, picked: option.label } : PASSED_BY;
}

// The controller writes a scheduled run's prompt and a goal's next turn in a
// person's name, and Studio sends a browser card's work and a hand-back that
// way. Nobody answered anything with them.
const PROMPTS_NOBODY_WROTE = ["automation", "goalContinuation"];

/** Whether a person wrote this message, as far as its stamps tell. */
export function isPersonsMessage(message: ChatMessage): boolean {
  return (
    message.role === "user" &&
    !isBrowserNoticePrompt(message) &&
    !promptMetadataRecords(message.metadata).some((record) =>
      PROMPTS_NOBODY_WROTE.some((key) => isRecord(record[key])),
    )
  );
}

/**
 * Where each question of a chat stands, by the id of the reply that asks it.
 * The first thing a person says after a question decides, also while it waits
 * in the send queue, and a newer question takes the place of an older one.
 */
export function resolveChoiceQuestionStates({
  messages,
  queuedTexts = [],
  canAnswer = true,
  isUnsent = () => false,
}: {
  messages: readonly ChatMessage[];
  /** What waits in the chat's send queue, next one first. */
  queuedTexts?: readonly string[];
  /** Whether a question nobody answered yet can be answered here. */
  canAnswer?: boolean;
  /** Whether a message never went out, so it answered nothing. */
  isUnsent?: (message: ChatMessage) => boolean;
}): Map<string, ChoiceQuestionState> {
  const states = new Map<string, ChoiceQuestionState>();
  let asked: { id: string; question: ChoiceQuestion } | null = null;
  const settle = (state: (question: ChoiceQuestion) => ChoiceQuestionState) => {
    if (asked) {
      states.set(asked.id, state(asked.question));
      asked = null;
    }
  };
  for (const message of messages) {
    const reply = readReplyChoiceQuestion(message);
    if (reply) {
      settle(() => PASSED_BY);
      asked = { id: message.id, question: reply.question };
    } else if (isPersonsMessage(message) && !isUnsent(message)) {
      settle((question) => stateAfter(question, message.content));
    }
  }
  const [queued] = queuedTexts;
  if (queued !== undefined) {
    settle((question) => stateAfter(question, queued));
  }
  settle(() => (canAnswer ? OPEN : PASSED_BY));
  return states;
}
