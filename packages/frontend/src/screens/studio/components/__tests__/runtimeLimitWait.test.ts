import { describe, expect, it } from "vitest";

import type { ControllerRuntimeStatusEntry } from "../../../../sdk/instafy";
import type { RunRecord } from "../../../../types";
import type { ChatMessage } from "../../types";
import { resolveTurnRuntimeLimit, runIdsWaitingOnRuntimeLimit } from "../runtimeLimitWait";

const SENT_AT = "2026-12-11T06:00:00.000Z";
const at = (minutes: number) => new Date(Date.parse(SENT_AT) + minutes * 60_000).toISOString();

// What the controller records when the team's runtime limit refuses the hosted
// machine it asked for at the send: on the run, and as a card in the chat.
const refusal = (updatedAt: string | undefined = at(0)) => ({
  reason: "runtime_not_ready",
  updatedAt,
  reconnect: { status: "failed", code: "runtime_limit_reached" },
});

function run(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id: "run-1",
    projectId: "project-1",
    sessionId: null,
    conversationId: "conversation-1",
    promptId: null,
    runType: "prompt",
    status: "queued",
    progress: 0,
    progressStage: null,
    previewUrl: null,
    lastMessage: null,
    metadata: { aiAccessMode: "managed" },
    createdAt: SENT_AT,
    updatedAt: SENT_AT,
    ...overrides,
  };
}

const card = (runId: string, details: Record<string, unknown> = refusal()): ChatMessage => ({
  id: `card-${runId}`,
  role: "assistant",
  content: "Waiting for a free hosted machine.",
  timestamp: Date.parse(SENT_AT),
  metadata: { source: "controller", kind: "runtime_alert", runId, details },
});

const machine = (overrides: Partial<ControllerRuntimeStatusEntry>): ControllerRuntimeStatusEntry => ({
  runtimeId: "hosted",
  status: "stopped",
  provider: "instafy-cloud",
  idleTtlSeconds: 300,
  createdAt: at(-600),
  launchRequestedAt: at(-600),
  isLocal: false,
  isPreferred: false,
  health: "offline",
  ...overrides,
});
const computer = machine({
  runtimeId: "computer",
  provider: "self-hosted",
  status: "ready",
  health: "online",
  isLocal: true,
  isPrivateSelfHosted: true,
  isPreferred: true,
  launchRequestedAt: undefined,
});

function waiting(overrides: Partial<Parameters<typeof runIdsWaitingOnRuntimeLimit>[0]> = {}) {
  return runIdsWaitingOnRuntimeLimit({
    runs: { "run-1": run() },
    conversationId: "conversation-1",
    messages: [card("run-1")],
    runtimeStatuses: [computer, machine({})],
    ...overrides,
  });
}

describe("runIdsWaitingOnRuntimeLimit", () => {
  it("knows a refused message from its card, and from its run once the page reads that", () => {
    expect(waiting()).toEqual(["run-1"]);
    const refusedRun = { "run-1": run({ metadata: { aiAccessMode: "managed", runtimeAlert: refusal() } }) };
    expect(waiting({ runs: refusedRun, messages: [] })).toEqual(["run-1"]);
    expect(waiting({ messages: [] })).toEqual([]);
  });

  it("ends when a machine is launched after the refusal, or the run no longer waits", () => {
    expect(waiting({ runtimeStatuses: [computer, machine({ status: "requested", launchRequestedAt: at(3) })] })).toEqual([]);
    // Any other hosted machine's earlier launch, or a record without a time, changes nothing.
    expect(waiting({ runtimeStatuses: [] })).toEqual(["run-1"]);
    expect(waiting({ messages: [card("run-1", { ...refusal(), updatedAt: undefined })] })).toEqual(["run-1"]);
    for (const status of ["in_progress", "success", "failed", "canceled"] as const) {
      expect(waiting({ runs: { "run-1": run({ status }) } }), status).toEqual([]);
    }
  });

  it("keeps a message the limit has held for longer than a queued run reads as live", () => {
    // The controller gives it 30 minutes, whatever the page's clock says.
    const longAgo = "2026-01-01T00:00:00.000Z";
    expect(
      waiting({
        runs: { "run-1": run({ createdAt: longAgo, updatedAt: longAgo }) },
        messages: [card("run-1", refusal(longAgo))],
        runtimeStatuses: [computer],
      }),
    ).toEqual(["run-1"]);
  });

  it("is about this chat's own messages and about the limit only", () => {
    expect(waiting({ conversationId: "conversation-2" })).toEqual([]);
    expect(waiting({ conversationId: null })).toEqual([]);
    expect(waiting({ messages: [card("run-2")] })).toEqual([]);
    expect(waiting({ messages: [card("run-1", { reason: "runtime_not_ready", reconnect: { status: "failed" } })] })).toEqual([]);
    // Only the controller writes such a card.
    expect(waiting({ messages: [{ ...card("run-1"), authorId: "user-1" }] })).toEqual([]);
    expect(
      waiting({
        runs: { "run-2": run({ id: "run-2" }), "run-1": run() },
        messages: [card("run-1"), card("run-2")],
      }),
    ).toEqual(["run-1", "run-2"]);
  });
});

describe("resolveTurnRuntimeLimit", () => {
  const ensureLimit = { limitReached: true, blockerProjectLabel: "My other app", blockerRuntimeLabel: "Hosted Runtime" };
  const unnamed = { limitReached: true, blockerProjectLabel: null, blockerRuntimeLabel: null };
  const base = {
    turnRuntimeReady: false,
    ensureLimit: null,
    activeRuns: [{ id: "run-1" }],
    waitingRunIds: new Set(["run-1"]),
  };

  it("is the limit a live turn waits on, also when this page asked for no machine", () => {
    expect(resolveTurnRuntimeLimit(base)).toEqual(unnamed);
    expect(resolveTurnRuntimeLimit({ ...base, waitingRunIds: new Set(["run-2"]) })).toBeNull();
    expect(resolveTurnRuntimeLimit({ ...base, activeRuns: [] })).toBeNull();
  });

  it("names the space in the way when this page's own request was refused", () => {
    expect(resolveTurnRuntimeLimit({ ...base, ensureLimit })).toEqual(ensureLimit);
    expect(resolveTurnRuntimeLimit({ ...base, ensureLimit, waitingRunIds: new Set() })).toEqual(ensureLimit);
    expect(resolveTurnRuntimeLimit({ ...base, ensureLimit: { ...ensureLimit, limitReached: false } })).toEqual(unnamed);
  });

  it("is nothing once the turn's machine is up", () => {
    expect(resolveTurnRuntimeLimit({ ...base, ensureLimit, turnRuntimeReady: true })).toBeNull();
  });
});
