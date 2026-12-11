import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { ChatMessage } from "../../types";
import { BROWSER_HAND_BACK_CLAIM_KEY } from "../browserHandBack";
import { BROWSER_REQUEST_OF_METADATA_KEY } from "../browserRequest";
import {
  choiceQuestionText,
  readChoiceQuestion,
  readReplyChoiceQuestion,
  replyBeforeChoiceQuestion,
  resolveChoiceQuestionStates,
} from "../choiceQuestion";

// Studio's copy of the rules. The list is runtime-contracts' own file, so a
// rule changed on one side and not the other fails here and in its Rust test.
const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../../../../../../..");
const FIXTURES = JSON.parse(
  readFileSync(resolve(repo, "packages/runtime-contracts/src/choice_question_fixtures.json"), "utf8"),
) as {
  written: Array<{ name: string; text: string; copy: unknown }>;
  refusedCopies: Array<{ name: string; copy: unknown }>;
  replies: Array<{ name: string; content: string; copy: unknown; before: string | null }>;
};

const COPY = {
  question: "What would you like?",
  options: [{ label: "Every hour", recommended: true }, { label: "Just once, now" }],
};
const TEXT = "What would you like?\n\n1. Every hour (recommended)\n2. Just once, now";

describe("the rules of a question with buttons", () => {
  const withButtons = FIXTURES.written.filter(({ copy }) => copy !== null);

  it("reads the shared list", () => {
    expect(withButtons.length).toBeGreaterThan(5);
    expect(FIXTURES.refusedCopies.length).toBeGreaterThan(10);
    expect(FIXTURES.replies.length).toBeGreaterThan(5);
  });

  it.each(withButtons)("reads a copy and says it as the reply does: $name", ({ copy, text }) => {
    const question = readChoiceQuestion(copy);
    expect(question).not.toBeNull();
    expect(choiceQuestionText(question!)).toBe(text);
  });

  it.each(FIXTURES.refusedCopies)("gives no buttons: $name", ({ copy }) => {
    expect(readChoiceQuestion(copy)).toBeNull();
  });

  it.each(FIXTURES.replies)("reads a reply: $name", ({ content, copy, before }) => {
    const question = readChoiceQuestion(copy);
    expect(question).not.toBeNull();
    expect(replyBeforeChoiceQuestion(question!, content)).toBe(before);
  });

  it("refuses half a character, which only a script can hold", () => {
    expect(readChoiceQuestion({ ...COPY, options: [{ label: "A\uD83D" }, { label: "B" }] })).toBeNull();
  });
});

describe("the question a reply ends with", () => {
  const reply = (content: string, metadata: Record<string, unknown> | null, role: "assistant" | "user" = "assistant") =>
    readReplyChoiceQuestion({ role, content, metadata });

  it("is read from the reply's record", () => {
    expect(reply(`Every hour is the fastest.\n\n${TEXT}`, { ui: { choice: COPY } })).toEqual({
      question: {
        question: "What would you like?",
        options: [
          { label: "Every hour", recommended: true },
          { label: "Just once, now", recommended: false },
        ],
      },
      before: "Every hour is the fastest.",
    });
  });

  it("stays text without a copy, with other words, or in a person's own message", () => {
    expect(reply(TEXT, null)).toBeNull();
    expect(reply(TEXT, { ui: "choice" })).toBeNull();
    expect(reply(TEXT, { ui: { suggestedReplies: ["Every hour"] } })).toBeNull();
    expect(reply(`${TEXT}\n\nNothing was saved.`, { ui: { choice: COPY } })).toBeNull();
    expect(reply(TEXT, { ui: { choice: COPY } }, "user")).toBeNull();
  });
});

describe("where a question stands", () => {
  let written = 0;
  const message = (
    id: string,
    role: "assistant" | "user",
    content: string,
    metadata: Record<string, unknown> | null = null,
  ): ChatMessage => ({ id, role, content, metadata, timestamp: (written += 1) });
  const asks = (id: string) => message(id, "assistant", TEXT, { ui: { choice: COPY } });
  const says = (id: string, content: string, metadata: Record<string, unknown> | null = null) =>
    message(id, "user", content, metadata);
  const stateOf = (id: string, input: Parameters<typeof resolveChoiceQuestionStates>[0]) =>
    resolveChoiceQuestionStates(input).get(id);

  const OPEN = { open: true, picked: null };
  const PASSED_BY = { open: false, picked: null };
  const PICKED = { open: false, picked: "Just once, now" };

  it("stays open until a person says something", () => {
    expect(stateOf("q", { messages: [says("u1", "Flip a coin"), asks("q")] })).toEqual(OPEN);
    expect(stateOf("q", { messages: [asks("q"), message("a", "assistant", "By the way…")] })).toEqual(OPEN);
  });

  it("shows the answer pressed or typed in the same words", () => {
    expect(stateOf("q", { messages: [asks("q"), says("u", "Just once, now")] })).toEqual(PICKED);
    expect(stateOf("q", { messages: [asks("q"), says("u", " just ONCE, now\n")] })).toEqual(PICKED);
  });

  it("is passed by once a person writes something else, and no later message answers it", () => {
    const messages = [asks("q"), says("u1", "Every two hours, please"), says("u2", "Just once, now")];
    expect(stateOf("q", { messages })).toEqual(PASSED_BY);
  });

  it("gives way to a newer question", () => {
    const states = resolveChoiceQuestionStates({ messages: [asks("q1"), asks("q2")] });
    expect([...states]).toEqual([
      ["q1", PASSED_BY],
      ["q2", OPEN],
    ]);
  });

  it("counts the next message waiting to be sent", () => {
    expect(stateOf("q", { messages: [asks("q")], queuedTexts: ["Just once, now"] })).toEqual(PICKED);
    expect(stateOf("q", { messages: [asks("q")], queuedTexts: ["Wait", "Just once, now"] })).toEqual(PASSED_BY);
  });

  it("is open again when the answer never went out", () => {
    const messages = [asks("q"), says("u", "Just once, now")];
    expect(stateOf("q", { messages, isUnsent: ({ id }) => id === "u" })).toEqual(OPEN);
  });

  it("waits through a prompt nobody wrote", () => {
    const run = { prompt_metadata: { automation: { id: "a-1", name: "Coin flip" } } };
    expect(stateOf("q", { messages: [asks("q"), says("u", "Flip a coin", run)] })).toEqual(OPEN);
    const turn = { goalContinuation: { turn: 2 } };
    expect(stateOf("q", { messages: [asks("q"), says("u", "Carry on", turn)] })).toEqual(OPEN);
    // Studio sends these two itself, for a browser card and once it is done.
    const card = { [BROWSER_REQUEST_OF_METADATA_KEY]: "job-1" };
    expect(stateOf("q", { messages: [asks("q"), says("u", "Open example.com", card)] })).toEqual(OPEN);
    const handBack = { [BROWSER_HAND_BACK_CLAIM_KEY]: "job-1" };
    expect(stateOf("q", { messages: [asks("q"), says("u", "Carry on from the browser", handBack)] })).toEqual(OPEN);
  });

  it("is open for nobody where it can't be answered, and still shows the answer it got", () => {
    expect(stateOf("q", { messages: [asks("q")], canAnswer: false })).toEqual(PASSED_BY);
    const answered = { messages: [asks("q"), says("u", "Just once, now")], canAnswer: false };
    expect(stateOf("q", answered)).toEqual(PICKED);
  });

  it("knows no other reply", () => {
    expect(resolveChoiceQuestionStates({ messages: [message("a", "assistant", TEXT)] }).size).toBe(0);
  });
});
