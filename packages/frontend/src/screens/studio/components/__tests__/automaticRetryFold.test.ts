import { describe, expect, it } from "vitest";

import { mapControllerMessageToChat } from "../../../../conversations/conversationMessageUtils";
import { buildRunFailureRetryMetadata } from "../../../../conversations/runFailurePresentation";
import type { ChatMessage } from "../../types";
import {
  agentJobThreadAcknowledgementIds,
  collapseLifecycleMessages,
  shouldDisplayChatMessage,
  synthesizeAgentJobThreadMessages,
} from "../chatMessagePresentation";
import { isAutomaticRetryPending, readEarlierAttempts } from "../automaticRetryFold";

// Local Studio, Oct 28: a turn failed, Studio sent its prompt again by itself,
// and the chat showed the prompt twice, the failure with "Retried", and then
// the second turn. It now reads as one turn.
const PROMPT_TEXT =
  "roborock.com doesn't load, try www.roborock.com instead, then build the comparison page with what you can verify.";
const FAILED_JOB = "a00e3297-00b0-42d2-b168-40115fccf8ea";
const FAILED_RUN = "746e45cc-088e-42f0-8781-24d319e19d3c";
const RETRY_JOB = "9176f4c6-d088-4402-ad7f-9492aaf376e2";
const RETRY_RUN = "75a86477-9264-40a5-ac33-afe0f640dba7";
const RAW_FAILURE = "Codex did not apply any workspace changes for a file-modifying request.";

function message(overrides: Partial<ChatMessage>): ChatMessage {
  return {
    id: "message",
    role: "assistant",
    authorId: null,
    content: "",
    timestamp: 0,
    files: null,
    messageType: null,
    metadata: null,
    ...overrides,
  };
}

function step(id: string, jobId: string, runId: string, timestamp: number): ChatMessage {
  return message({
    id,
    content: "/bin/bash -lc pwd",
    timestamp,
    messageType: "command_execution",
    metadata: {
      jobId,
      runId,
      source: "agent",
      kind: "update",
      outcome: "in_progress",
      messageType: "command_execution",
      details: { itemId: `item-${id}`, command: "/bin/bash -lc pwd", status: "completed", exitCode: 0 },
    },
  });
}

const prompt = message({ id: "prompt", role: "user", content: PROMPT_TEXT, timestamp: 1, metadata: { runId: FAILED_RUN } });
const retryStatus = message({
  id: "retry-status",
  content: "Retrying: accepted execution evidence is still missing.",
  timestamp: 2,
  messageType: "status",
  metadata: { jobId: FAILED_JOB, runId: FAILED_RUN, source: "agent", messageType: "status", kind: "codex_retry" },
});
const failure = message({
  id: "failure",
  content: RAW_FAILURE,
  timestamp: 4,
  messageType: "error",
  metadata: { jobId: FAILED_JOB, runId: FAILED_RUN, source: "agent", outcome: "failed", messageType: "error" },
});
const failedAttempt = [retryStatus, step("failed-pwd", FAILED_JOB, FAILED_RUN, 3), failure];

function resend(overrides: { automatic: boolean; runId?: string; content?: string }): ChatMessage {
  return message({
    id: "resend",
    role: "user",
    content: overrides.content ?? PROMPT_TEXT,
    timestamp: 5,
    metadata: {
      ...(overrides.runId ? { runId: overrides.runId } : {}),
      prompt_metadata: buildRunFailureRetryMetadata(failure, { automatic: overrides.automatic }),
    },
  });
}

const retryReply = message({
  id: "retry-reply",
  content: "I can't try www.roborock.com in this run, so I left the comparison page unbuilt.",
  timestamp: 7,
  metadata: { jobId: RETRY_JOB, runId: RETRY_RUN, source: "agent", outcome: "succeeded" },
});

function transcript(messages: ChatMessage[]): ChatMessage[] {
  const all = collapseLifecycleMessages(messages);
  return synthesizeAgentJobThreadMessages(all, all.filter((candidate) => shouldDisplayChatMessage(candidate)));
}

function threadIds(row: ChatMessage | undefined): string[] {
  const threadMessages = (row?.metadata as Record<string, unknown> | null)?.threadMessages;
  return Array.isArray(threadMessages) ? (threadMessages as ChatMessage[]).map((entry) => entry.id) : [];
}

describe("an automatic retry reads as one turn", () => {
  it("leaves out the resent prompt and moves the failed attempt into the retry's Details", () => {
    const rows = transcript([
      prompt,
      ...failedAttempt,
      resend({ automatic: true, runId: RETRY_RUN }),
      step("retry-pwd", RETRY_JOB, RETRY_RUN, 6),
      retryReply,
    ]);

    expect(rows.map((row) => row.id)).toEqual(["prompt", `agent-job-thread:${RETRY_JOB}`]);
    expect(threadIds(rows[1])).toEqual(["retry-pwd", "retry-reply"]);
    expect(readEarlierAttempts(rows[1]).map((attempt) => attempt.map((entry) => entry.id))).toEqual([
      ["retry-status", "failed-pwd", "failure"],
    ]);
    expect(isAutomaticRetryPending(rows[1])).toBe(false);
    // Reading the turn acknowledges the folded failure as well.
    expect(agentJobThreadAcknowledgementIds(rows[1])).toEqual(["retry-reply", "failure", "retry-status"]);
  });

  it("makes a retry that only replied a turn of its own, so its Details can hold the first try", () => {
    const rows = transcript([prompt, ...failedAttempt, resend({ automatic: true, runId: RETRY_RUN }), retryReply]);

    expect(rows.map((row) => row.id)).toEqual(["prompt", `agent-job-thread:${RETRY_JOB}`]);
    expect(threadIds(rows[1])).toEqual(["retry-reply"]);
    expect(readEarlierAttempts(rows[1])).toHaveLength(1);
  });

  it("marks the failed turn as trying again until the retry shows something", () => {
    const rows = transcript([prompt, ...failedAttempt, resend({ automatic: true, runId: RETRY_RUN })]);

    expect(rows.map((row) => row.id)).toEqual(["prompt", `agent-job-thread:${FAILED_JOB}`]);
    expect(isAutomaticRetryPending(rows[1])).toBe(true);
  });

  it("keeps the failed turn trying again while the retry has written only what the chat hides", () => {
    const usage = message({
      id: "retry-usage",
      content: "Token usage — input: 134669, cached: 132352, output: 165",
      timestamp: 6,
      messageType: "token_usage",
      metadata: { jobId: RETRY_JOB, runId: RETRY_RUN, source: "agent", messageType: "token_usage" },
    });
    const rows = transcript([prompt, ...failedAttempt, resend({ automatic: true, runId: RETRY_RUN }), usage]);

    expect(rows.map((row) => row.id)).toEqual(["prompt", `agent-job-thread:${FAILED_JOB}`]);
    expect(isAutomaticRetryPending(rows[1])).toBe(true);
  });

  it.each([
    { steps: [] as ChatMessage[] },
    { steps: [step("retry-pwd", RETRY_JOB, RETRY_RUN, 6)] },
  ])("ends on the line of an agent that has nothing to add after all ($steps.length steps)", ({ steps }) => {
    const line = message({
      id: "line",
      content: "Nothing to add.",
      timestamp: 7,
      messageType: "status",
      metadata: {
        jobId: RETRY_JOB,
        runId: RETRY_RUN,
        messageType: "status",
        kind: "result",
        outcome: "succeeded",
        presentation: { hidden: true },
        details: { kind: "nothing_to_report" },
      },
    });
    const rows = transcript([prompt, ...failedAttempt, resend({ automatic: true, runId: RETRY_RUN }), ...steps, line]);

    expect(rows.map((row) => row.id)).toEqual(["prompt", `agent-job-thread:${RETRY_JOB}`]);
    expect(threadIds(rows[1])).toEqual([...steps.map((entry) => entry.id), "line"]);
    expect(isAutomaticRetryPending(rows[1])).toBe(false);
    expect(readEarlierAttempts(rows[1])).toHaveLength(1);
  });

  it("leaves a resend the controller has not taken to the page that sent it", () => {
    // No run yet: the page that sent it shows "Trying again…" while it goes
    // out, and its failure block again if it never does.
    const rows = transcript([prompt, ...failedAttempt, resend({ automatic: true })]);

    expect(rows.map((row) => row.id)).toEqual(["prompt", `agent-job-thread:${FAILED_JOB}`]);
    expect(isAutomaticRetryPending(rows[1])).toBe(false);
  });

  // The chat leaves out only a resend it can see repeats the failed turn's
  // own prompt: a message marked automatic is anyone's to send, and it must
  // never hide words no one else has read.
  it("shows a message marked automatic that does not repeat the failed turn's prompt", () => {
    const rows = transcript([
      prompt,
      ...failedAttempt,
      resend({ automatic: true, runId: RETRY_RUN, content: "Also delete the pricing page." }),
      step("retry-pwd", RETRY_JOB, RETRY_RUN, 6),
      retryReply,
    ]);

    expect(rows.map((row) => row.id)).toEqual([
      "prompt",
      `agent-job-thread:${FAILED_JOB}`,
      "resend",
      `agent-job-thread:${RETRY_JOB}`,
    ]);
    expect(readEarlierAttempts(rows[3])).toEqual([]);
  });

  it("shows a resend whose failure is not in the loaded transcript", () => {
    // Only the newest page is loaded: the failed turn is out of view.
    const rows = transcript([
      resend({ automatic: true, runId: RETRY_RUN }),
      step("retry-pwd", RETRY_JOB, RETRY_RUN, 6),
      retryReply,
    ]);

    expect(rows.map((row) => row.id)).toEqual(["resend", `agent-job-thread:${RETRY_JOB}`]);
  });

  it("stops trying again once the resend failed before any job started", () => {
    // The controller refused the resend (here: no credits left) and wrote its
    // failure for the resend's run; no job ever ran it.
    const refused = message({
      id: "refused",
      content: "Paused: out of credits",
      timestamp: 6,
      messageType: "error",
      metadata: { runId: RETRY_RUN, source: "controller", outcome: "failed", messageType: "error" },
    });
    const rows = transcript([prompt, ...failedAttempt, resend({ automatic: true, runId: RETRY_RUN }), refused]);

    expect(rows.map((row) => row.id)).toEqual(["prompt", `agent-job-thread:${FAILED_JOB}`, "refused"]);
    expect(isAutomaticRetryPending(rows[1])).toBe(false);
  });

});

// A local test: a turn failed (the AI didn't answer), the person
// pressed Try again, and the chat showed their message twice. Their resend now
// folds as Instafy's own does; it is still their turn (billing reads only
// `retryAutomatic`, which it does not carry).
describe("a resend the person asked for with Try again reads as one turn", () => {
  it("leaves out the repeated prompt and moves the failed attempt into the retry's Details", () => {
    const personResend = resend({ automatic: false, runId: RETRY_RUN });
    expect(JSON.stringify(personResend.metadata)).not.toContain("retryAutomatic");
    const rows = transcript([
      prompt,
      ...failedAttempt,
      personResend,
      step("retry-pwd", RETRY_JOB, RETRY_RUN, 6),
      retryReply,
    ]);

    expect(rows.map((row) => row.id)).toEqual(["prompt", `agent-job-thread:${RETRY_JOB}`]);
    expect(readEarlierAttempts(rows[1]).map((attempt) => attempt.map((entry) => entry.id))).toEqual([
      ["retry-status", "failed-pwd", "failure"],
    ]);
  });

  it("marks the failed turn as trying again until the retry shows something", () => {
    const rows = transcript([prompt, ...failedAttempt, resend({ automatic: false, runId: RETRY_RUN })]);

    expect(rows.map((row) => row.id)).toEqual(["prompt", `agent-job-thread:${FAILED_JOB}`]);
    expect(isAutomaticRetryPending(rows[1])).toBe(true);
  });

  // A local test, Nov 8: a note's browser part, which Studio opened by
  // itself, failed; Try again worked, and the chat showed both turns, with
  // the resend's "Opened Instafy's browser" between them. The two prompts
  // sent the same task for the same card, as stored below; only their notices
  // differ, as they name who opened the browser.
  it("folds Try again on a browser part Studio opened by itself, though their notices differ", () => {
    const CARD_JOB = "3a5b3d44-0000-4000-8000-000000000001";
    const TASK = 'Add a note to day 1: book the Alcázar tickets ahead.\n\nWhat this carries on: "Add “book the Alcázar tickets ahead” to day 1 of the map."';
    const browserTask = (id: string, runId: string, timestamp: number, promptMetadata: Record<string, unknown>) =>
      mapControllerMessageToChat({
        id,
        conversationId: "conversation-1",
        projectId: "project-1",
        sessionId: null,
        promptId: null,
        runId,
        role: "user",
        createdBy: "person-1",
        createdAt: new Date(timestamp * 1_000).toISOString(),
        content: TASK,
        metadata: {
          prompt_metadata: {
            dispatchContent: TASK,
            browserRequestOf: `job:${CARD_JOB}`,
            browserTransport: "shared",
            browserHandsBack: true,
            ...promptMetadata,
          },
        },
      });
    const note = message({ id: "note", role: "user", authorId: "person-1", content: "Add a note to day 1: book the Alcázar tickets ahead.", timestamp: 0.5 });
    // The routing turn's card, which Studio opened the browser for by itself.
    const card = mapControllerMessageToChat({
      id: "card",
      conversationId: "conversation-1",
      projectId: "project-1",
      sessionId: null,
      promptId: null,
      runId: "3a5b3d44-0000-4000-8000-000000000002",
      role: "assistant",
      createdAt: new Date(700).toISOString(),
      content: "Continue this task in Instafy's browser.",
      metadata: {
        kind: "update",
        jobId: CARD_JOB,
        source: "agent",
        outcome: "in_progress",
        messageType: "action_request",
        details: {
          kind: "runtime_selection",
          runtimeId: "runtime-1",
          displayName: "Hosted Runtime",
          messageType: "action_request",
          details: { browserRequest: { task: TASK, routed: true, location: "auto", continueBuilding: true } },
        },
      },
    });
    const opened = browserTask("opened", FAILED_RUN, 1, {
      displayContent: "Octo opened Instafy's browser",
      browserAutoStarted: true,
      browserCardTurn: { routed: true, version: 1, cardJobId: CARD_JOB },
    });
    const noPage = message({
      id: "failure",
      content: "Octo didn't open a page in the browser.",
      timestamp: 4,
      metadata: { jobId: FAILED_JOB, runId: FAILED_RUN, source: "agent", outcome: "failed" },
    });
    const tryAgain = browserTask("try-again", RETRY_RUN, 5, {
      displayContent: "Opened Instafy's browser",
      ...buildRunFailureRetryMetadata(noPage),
    });
    expect([opened.content, tryAgain.content]).toEqual(["Octo opened Instafy's browser", "Opened Instafy's browser"]);

    const rows = transcript([note, card, opened, step("failed-pwd", FAILED_JOB, FAILED_RUN, 3), noPage, tryAgain, step("retry-pwd", RETRY_JOB, RETRY_RUN, 6), retryReply]);

    expect(rows.map((row) => row.id)).toEqual(["note", `agent-job-thread:${RETRY_JOB}`]);
    expect(readEarlierAttempts(rows[1]).map((attempt) => attempt.map((entry) => entry.id))).toEqual([["failed-pwd", "failure"]]);

    // Another card's task, or another task, is not the same prompt.
    for (const other of [
      browserTask("try-again", RETRY_RUN, 5, { browserRequestOf: "job:another-card", ...buildRunFailureRetryMetadata(noPage) }),
      { ...tryAgain, metadata: { ...tryAgain.metadata, prompt_metadata: { ...(tryAgain.metadata as { prompt_metadata: object }).prompt_metadata, dispatchContent: "Open the ticket page." } } },
    ]) {
      const shown = transcript([note, card, opened, step("failed-pwd", FAILED_JOB, FAILED_RUN, 3), noPage, other, step("retry-pwd", RETRY_JOB, RETRY_RUN, 6), retryReply]);
      expect(shown.map((row) => row.id)).toContain(`agent-job-thread:${FAILED_JOB}`);
    }
  });

  it("shows a resend with other words, or from someone else, as sent", () => {
    for (const other of [
      resend({ automatic: false, runId: RETRY_RUN, content: "Try roborock.de instead." }),
      { ...resend({ automatic: false, runId: RETRY_RUN }), authorId: "someone-else" },
    ]) {
      const rows = transcript([prompt, ...failedAttempt, other, step("retry-pwd", RETRY_JOB, RETRY_RUN, 6), retryReply]);

      expect(rows.map((row) => row.id)).toEqual([
        "prompt",
        `agent-job-thread:${FAILED_JOB}`,
        "resend",
        `agent-job-thread:${RETRY_JOB}`,
      ]);
      expect(readEarlierAttempts(rows[3])).toEqual([]);
    }
  });

  // Try again stays on an older failure, and a resend can wait behind a busy
  // turn: folded, the answer would sit under a later, unrelated message, and
  // the first prompt would have no answer.
  it("shows a resend that went out after another turn, and keeps the failed turn in place", () => {
    const OTHER_JOB = "c7a1b2d3-0000-4000-8000-000000000001";
    const OTHER_RUN = "c7a1b2d3-0000-4000-8000-000000000002";
    const otherPrompt = message({
      id: "other",
      role: "user",
      content: "Never mind, what's the weather in Porto?",
      timestamp: 4.2,
      metadata: { runId: OTHER_RUN },
    });
    const otherReply = message({
      id: "other-reply",
      content: "Sunny, 21 degrees.",
      timestamp: 4.4,
      metadata: { jobId: OTHER_JOB, runId: OTHER_RUN, source: "agent", outcome: "succeeded" },
    });
    for (const between of [[otherPrompt, otherReply], [otherReply]]) {
      for (const automatic of [false, true]) {
        const rows = transcript([
          prompt,
          ...failedAttempt,
          ...between,
          resend({ automatic, runId: RETRY_RUN }),
          step("retry-pwd", RETRY_JOB, RETRY_RUN, 6),
          retryReply,
        ]);

        expect(rows.map((row) => row.id)).toEqual([
          "prompt",
          `agent-job-thread:${FAILED_JOB}`,
          ...between.map((entry) => entry.id),
          "resend",
          `agent-job-thread:${RETRY_JOB}`,
        ]);
        expect(isAutomaticRetryPending(rows[1])).toBe(false);
        expect(readEarlierAttempts(rows.at(-1) as ChatMessage)).toEqual([]);
      }
    }
    // The retry's own first step stored just before its prompt is no other turn.
    const rows = transcript([
      prompt,
      ...failedAttempt,
      step("retry-pwd", RETRY_JOB, RETRY_RUN, 4.5),
      resend({ automatic: false, runId: RETRY_RUN }),
      retryReply,
    ]);
    expect(rows.map((row) => row.id)).toEqual(["prompt", `agent-job-thread:${RETRY_JOB}`]);
  });

  // Pressing Try again on a retry that failed too: the turn carries every try
  // before the one that answered, oldest first.
  it("carries every earlier try when a retry failed and was tried again", () => {
    const THIRD_JOB = "5b0c7d1e-0000-4000-8000-000000000003";
    const THIRD_RUN = "5b0c7d1e-0000-4000-8000-000000000004";
    const secondFailure = message({
      id: "failure-2",
      content: RAW_FAILURE,
      timestamp: 6.5,
      messageType: "error",
      metadata: { jobId: RETRY_JOB, runId: RETRY_RUN, source: "agent", outcome: "failed", messageType: "error" },
    });
    const secondResend = message({
      id: "resend-2",
      role: "user",
      content: PROMPT_TEXT,
      timestamp: 7,
      metadata: {
        runId: THIRD_RUN,
        prompt_metadata: buildRunFailureRetryMetadata(secondFailure, { automatic: false }),
      },
    });
    const thirdReply = message({
      id: "third-reply",
      content: "Built the comparison page.",
      timestamp: 9,
      metadata: { jobId: THIRD_JOB, runId: THIRD_RUN, source: "agent", outcome: "succeeded" },
    });
    const head = [
      prompt,
      ...failedAttempt,
      resend({ automatic: false, runId: RETRY_RUN }),
      step("retry-pwd", RETRY_JOB, RETRY_RUN, 6),
      secondFailure,
      secondResend,
    ];

    const pending = transcript(head);
    expect(pending.map((row) => row.id)).toEqual(["prompt", `agent-job-thread:${RETRY_JOB}`]);
    expect(isAutomaticRetryPending(pending[1])).toBe(true);

    const rows = transcript([...head, step("third-pwd", THIRD_JOB, THIRD_RUN, 8), thirdReply]);
    expect(rows.map((row) => row.id)).toEqual(["prompt", `agent-job-thread:${THIRD_JOB}`]);
    expect(readEarlierAttempts(rows[1]).map((attempt) => attempt.map((entry) => entry.id))).toEqual([
      ["retry-status", "failed-pwd", "failure"],
      ["retry-pwd", "failure-2"],
    ]);
    expect(agentJobThreadAcknowledgementIds(rows[1])).toEqual(
      expect.arrayContaining(["failure", "failure-2", "third-reply"]),
    );
  });
});
