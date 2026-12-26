import { describe, expect, it } from "vitest";
import type { RunRecord } from "../../../../types";
import type { ChatMessage } from "../../types";
import {
  isThreadPreviewRunInFlight,
  resolveThreadPreviewMessages,
} from "../threadPreviewRunData";

function makeRun(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id: "run-1",
    projectId: "project-1",
    sessionId: null,
    conversationId: "thread-controller-1",
    promptId: null,
    runType: "prompt",
    status: "success",
    progress: 100,
    progressStage: null,
    previewUrl: null,
    lastMessage: "Checked `INSTAFY.md` and finished `/learn`.",
    metadata: null,
    createdAt: "2026-03-11T10:00:00.000Z",
    updatedAt: "2026-03-11T10:00:05.000Z",
    ...overrides,
  };
}

function makeMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: "message-1",
    role: "assistant",
    content: "Starting run…",
    timestamp: Date.parse("2026-03-11T10:00:00.000Z"),
    files: null,
    messageType: "status",
    metadata: {
      source: "agent",
      kind: "update",
      outcome: "in_progress",
      status: "queued",
    },
    ...overrides,
  };
}

describe("threadPreviewRunData", () => {
  it("synthesizes a terminal assistant message from the latest thread run when only in-progress preview data exists", () => {
    const threadMessages = [
      makeMessage({
        id: "placeholder-1",
        content: "Starting run…",
      }),
    ];

    const resolved = resolveThreadPreviewMessages({
      threadMessages,
      conversationControllerId: "thread-controller-1",
      runs: {
        "run-1": makeRun(),
      },
      jobId: "run-1",
    });

    expect(resolved).toHaveLength(2);
    expect(resolved.at(-1)?.content).toBe("Checked `INSTAFY.md` and finished `/learn`.");
    expect(resolved.at(-1)?.metadata?.status).toBe("success");
  });

  it("never ends a thread on the word an agent declined with", () => {
    // An older controller left it in the run's record.
    const declined = { decision: "silent", reason: "agent_declined", enforcedBy: "runtime-controller" };
    const resolved = resolveThreadPreviewMessages({
      threadMessages: [makeMessage()],
      conversationControllerId: "thread-controller-1",
      runs: {
        "run-1": makeRun({
          lastMessage: "NO_RESPONSE",
          metadata: { groupParticipation: declined, automation: { id: "automation-1" } },
        }),
      },
      jobId: "run-1",
    });
    expect(resolved.at(-1)?.content).toBe("Nothing to report.");
  });

  // Dec 25, found by reading: a thread two people write in ended on
  // "Completed." after an agent had read their last message and kept out of it.
  it("does not end a thread on a turn nobody asked for that said nothing", () => {
    const evaluation = { decision: "agent_evaluation", reason: "skill_mode_ambient" };
    const declined = { decision: "silent", reason: "agent_declined", evaluationReason: "skill_mode_ambient" };
    const answer = makeMessage({
      id: "answer", content: "It is the blue one.", messageType: null, metadata: { runId: "run-1" },
    });
    for (const silent of [
      makeRun({ id: "run-2", lastMessage: null, metadata: { groupParticipation: declined } }),
      makeRun({ id: "run-2", lastMessage: "NO_RESPONSE", metadata: { groupParticipation: declined } }),
      makeRun({
        id: "run-2",
        status: "canceled",
        lastMessage: null,
        metadata: { groupParticipation: evaluation, claudeCodeSkipped: { reason: "computer_away" } },
      }),
    ]) {
      silent.updatedAt = "2026-03-11T10:10:00.000Z";
      const resolve = (threadMessages: ChatMessage[], runs: Record<string, RunRecord>) =>
        resolveThreadPreviewMessages({
          threadMessages, conversationControllerId: "thread-controller-1", runs, jobId: "thread:local",
        });
      expect(resolve([answer], { "run-2": silent })).toEqual([answer]);
      // The turn before it still ends the thread.
      expect(resolve([answer], { "run-1": makeRun({ lastMessage: "Done." }), "run-2": silent }).at(-1)?.content).toBe("Done.");
    }
  });

  it("does not duplicate a terminal summary that already exists in the thread messages", () => {
    const threadMessages = [
      makeMessage({
        id: "summary-1",
        role: "assistant",
        content: "Checked `INSTAFY.md` and finished `/learn`.",
        messageType: null,
        metadata: {
          source: "agent",
          kind: "result",
          outcome: "success",
          status: "success",
        },
      }),
    ];

    const resolved = resolveThreadPreviewMessages({
      threadMessages,
      conversationControllerId: "thread-controller-1",
      runs: {
        "run-1": makeRun(),
      },
      jobId: "run-1",
    });

    expect(resolved).toHaveLength(1);
    expect(resolved[0]?.id).toBe("summary-1");
  });

  it("does not let an older runtime alert suppress a newer synthesized success summary", () => {
    const threadMessages = [
      makeMessage({
        id: "runtime-alert-1",
        content: "Runtime is still connecting.",
        timestamp: Date.parse("2026-03-11T10:00:01.000Z"),
        messageType: null,
        metadata: {
          source: "controller",
          kind: "runtime_alert",
          details: {
            reason: "runtime_not_ready",
          },
        },
      }),
    ];

    const resolved = resolveThreadPreviewMessages({
      threadMessages,
      conversationControllerId: "thread-controller-1",
      runs: {
        "run-1": makeRun({
          updatedAt: "2026-03-11T10:00:05.000Z",
          lastMessage: "Finished after the runtime reconnected.",
        }),
      },
      jobId: "run-1",
    });

    expect(resolved).toHaveLength(2);
    expect(resolved.at(-1)?.content).toBe("Finished after the runtime reconnected.");
    expect(resolved.at(-1)?.metadata?.status).toBe("success");
  });

  it("keeps the latest controller cancellation notice instead of synthesizing another terminal message", () => {
    const threadMessages = [
      makeMessage({
        id: "cancellation-1",
        content: "Canceled 1 run.",
        timestamp: Date.parse("2026-03-11T10:00:06.000Z"),
        messageType: null,
        metadata: {
          source: "controller",
          kind: "run_cancellation",
          details: {
            reason: "Canceled",
            runCount: 1,
            finalStatus: "canceled",
          },
        },
      }),
    ];

    const resolved = resolveThreadPreviewMessages({
      threadMessages,
      conversationControllerId: "thread-controller-1",
      runs: {
        "run-1": makeRun({
          status: "canceled",
          updatedAt: "2026-03-11T10:00:05.000Z",
          lastMessage: "Run canceled.",
        }),
      },
      jobId: "run-1",
    });

    expect(resolved).toHaveLength(1);
    expect(resolved[0]?.id).toBe("cancellation-1");
  });

  it("does not treat stale local pending ids as an in-flight thread once the run is already terminal", () => {
    const result = isThreadPreviewRunInFlight({
      jobId: "run-1",
      pendingRunIds: ["run-1"],
      awaitingLeaseRunIds: [],
      pendingRunSubmittedAt: {
        "run-1": Date.parse("2026-03-11T10:00:00.000Z"),
      },
      runs: {
        "run-1": makeRun({ status: "success" }),
      },
      conversationControllerId: "thread-controller-1",
      messages: [],
      matchesRunToJobId: (run, jobId) => run.id === jobId,
      nowMs: Date.parse("2026-03-11T10:05:00.000Z"),
    });

    expect(result).toBe(false);
  });

  it("does not treat old in-progress run records as in-flight without fresh activity", () => {
    const result = isThreadPreviewRunInFlight({
      jobId: "run-1",
      pendingRunIds: ["run-1"],
      awaitingLeaseRunIds: [],
      pendingRunSubmittedAt: {
        "run-1": Date.parse("2026-03-11T10:00:00.000Z"),
      },
      runs: {
        "run-1": makeRun({
          status: "in_progress",
          updatedAt: "2026-03-11T10:00:00.000Z",
        }),
      },
      conversationControllerId: "thread-controller-1",
      messages: [],
      matchesRunToJobId: (run, jobId) => run.id === jobId,
      nowMs: Date.parse("2026-03-11T10:31:00.000Z"),
    });

    expect(result).toBe(false);
  });

  it("keeps a thread in flight while the child conversation still has an active run", () => {
    const result = isThreadPreviewRunInFlight({
      jobId: "thread:local-thread",
      pendingRunIds: [],
      awaitingLeaseRunIds: [],
      pendingRunSubmittedAt: {},
      runs: {
        "run-1": makeRun({ status: "in_progress" }),
      },
      conversationControllerId: "thread-controller-1",
      messages: [],
      matchesRunToJobId: () => false,
      nowMs: Date.parse("2026-03-11T10:00:02.000Z"),
    });

    expect(result).toBe(true);
  });

  it("is not in flight for a turn nobody asked for until its agent says something", () => {
    const inFlight = (messages: ChatMessage[]) =>
      isThreadPreviewRunInFlight({
        jobId: "thread:local-thread",
        pendingRunIds: ["run-1"],
        awaitingLeaseRunIds: [],
        pendingRunSubmittedAt: {},
        runs: {
          "run-1": makeRun({
            status: "in_progress",
            metadata: { groupParticipation: { decision: "agent_evaluation", reason: "skill_mode_ambient" } },
          }),
        },
        conversationControllerId: "thread-controller-1",
        messages,
        matchesRunToJobId: () => false,
        nowMs: Date.parse("2026-03-11T10:00:06.000Z"),
      });

    expect(inFlight([])).toBe(false);
    expect(inFlight([makeMessage({ messageType: null, content: "I'll look.", metadata: { runId: "run-1" } })])).toBe(true);
  });
});
