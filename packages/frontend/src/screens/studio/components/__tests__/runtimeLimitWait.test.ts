import { describe, expect, it } from "vitest";

import type { ControllerRuntimeStatusEntry } from "../../../../sdk/instafy";
import type { RunRecord } from "../../../../types";
import type { ChatMessage } from "../../types";
import { resolveTurnRuntimeLimit, runIdsWaitingOnRuntimeLimit, turnRunsOnAnotherMachine } from "../runtimeLimitWait";

const SENT_AT = "2026-12-11T06:00:00.000Z";
const at = (minutes: number) => new Date(Date.parse(SENT_AT) + minutes * 60_000).toISOString();

// What the controller records when the team's runtime limit refuses the hosted
// machine it asked for at the send: on the run, and as a card in the chat.
const refusal = (updatedAt: string | undefined = at(0)) => ({
  reason: "runtime_not_ready",
  updatedAt,
  reconnect: { status: "failed", code: "runtime_limit_reached" },
});
// The same refusal while a machine that takes the message is up (RunsInstead in runtime/picked_runtime.rs).
const refusalButRunsOn = (runsOn: Record<string, unknown>) => ({ ...refusal(), runsOn });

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

  it("is nothing for a message that another machine runs", () => {
    for (const runsOn of [{ kind: "computer", ownerUserId: "user-1" }, { kind: "machine" }]) {
      const alert = refusalButRunsOn(runsOn);
      expect(waiting({ messages: [card("run-1", alert)] }), runsOn.kind).toEqual([]);
      expect(waiting({ runs: { "run-1": run({ metadata: { runtimeAlert: alert } }) }, messages: [] }), runsOn.kind).toEqual([]);
    }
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

// The picked hosted machine is off, so the page itself waits for it. The
// controller leaves the turns to the space's other machines then.
describe("turnRunsOnAnotherMachine", () => {
  const VIEWER = "user-1";
  const onOwnAi = { aiAccessMode: "byoc", initiatingUserId: VIEWER };
  const onInstafyAi = { aiAccessMode: "managed", initiatingUserId: VIEWER };
  const runsOnComputer = refusalButRunsOn({ kind: "computer", ownerUserId: VIEWER });
  const otherHosted = machine({ runtimeId: "other", status: "ready", health: "online" });
  const starting = machine({ status: "requested", launchRequestedAt: at(0), lastSeenAt: null });
  // What a person's Stop leaves on the turn it cut off (readRunInterruption).
  const stopped = (metadata: Record<string, unknown>) =>
    run({
      progressStage: "requeued",
      metadata: { ...metadata, interruption: { reason: "user_stop", jobId: "job-1", interruptedAt: at(1), resumeBy: at(16) } },
    });

  const elsewhere = (
    activeRun: RunRecord,
    runtimeStatuses: ControllerRuntimeStatusEntry[],
    messages: ChatMessage[] = [],
  ) => turnRunsOnAnotherMachine({ activeRuns: [activeRun], messages, runtimeStatuses, viewerUserId: VIEWER });

  it("is a message whose start was refused, as its card says at once and its run later", () => {
    const sent = run({ metadata: onOwnAi });
    expect(elsewhere(sent, [machine({}), computer], [card("run-1", runsOnComputer)])).toBe(true);
    expect(elsewhere(run({ metadata: { ...onOwnAi, runtimeAlert: runsOnComputer } }), [machine({}), computer])).toBe(true);
    // Until the controller has said so, its start may still be accepted, or waits for a free machine.
    expect(elsewhere(sent, [machine({}), computer])).toBe(false);
    expect(elsewhere(sent, [machine({}), computer], [card("run-1")])).toBe(false);
    expect(elsewhere(sent, [machine({}), computer], [card("run-2", runsOnComputer)])).toBe(false);
  });

  it("is a turn the picked machine's stop cut off, before and after it is back in the queue", () => {
    for (const turn of [
      run({ status: "in_progress", metadata: onOwnAi }),
      stopped(onOwnAi),
      run({ status: "awaiting_approval", metadata: onOwnAi }),
    ]) {
      expect(elsewhere(turn, [machine({}), computer]), turn.status).toBe(true);
      // With no machine left the turn waits, and the chat says that it was stopped.
      expect(elsewhere(turn, [machine({})]), turn.status).toBe(false);
    }
  });

  it("waits while a hosted machine is on its way up, which the controller keeps queued turns for", () => {
    const messages = [card("run-1", runsOnComputer)];
    expect(elsewhere(run({ metadata: onOwnAi }), [starting, computer], messages)).toBe(false);
    expect(elsewhere(stopped(onOwnAi), [starting, computer])).toBe(false);
    expect(elsewhere(run({ status: "in_progress", metadata: onOwnAi }), [starting, computer])).toBe(true);
  });

  it("counts only a machine that takes the turn", () => {
    // Instafy AI does not run on a person's own computer.
    expect(elsewhere(stopped(onInstafyAi), [machine({}), computer])).toBe(false);
    expect(elsewhere(run({ status: "in_progress", metadata: onInstafyAi }), [machine({}), computer])).toBe(false);
    expect(elsewhere(stopped(onInstafyAi), [machine({}), computer, otherHosted])).toBe(true);
    // Nor does a teammate's turn on the viewer's.
    const teammates = { ...onOwnAi, initiatingUserId: "user-2" };
    expect(elsewhere(stopped(teammates), [machine({}), computer])).toBe(false);
    expect(elsewhere(stopped(teammates), [machine({}), otherHosted])).toBe(true);
    // A page that has no word yet on whose turn it is takes it for the viewer's.
    expect(elsewhere(stopped({ aiAccessMode: "byoc" }), [machine({}), computer])).toBe(true);
  });

  it("is one of several turns, or none", () => {
    const base = { messages: [], runtimeStatuses: [machine({}), computer], viewerUserId: VIEWER };
    const waitingRun = run({ id: "run-2", metadata: onInstafyAi });
    expect(turnRunsOnAnotherMachine({ ...base, activeRuns: [waitingRun, stopped(onOwnAi)] })).toBe(true);
    expect(turnRunsOnAnotherMachine({ ...base, activeRuns: [waitingRun] })).toBe(false);
    expect(turnRunsOnAnotherMachine({ ...base, activeRuns: [] })).toBe(false);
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
