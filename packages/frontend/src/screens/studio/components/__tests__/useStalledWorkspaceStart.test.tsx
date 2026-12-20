// @vitest-environment jsdom

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EnsureHostedRuntimeOptions } from "../../../../runtime/hooks/useHostedRuntimeEnsure";
import type { ControllerRuntimeStatusEntry } from "../../../../sdk/instafy";
import type { RunRecord } from "../../../../types";
import type { ChatMessage } from "../../types";
import { useWorkspaceStartAlerts } from "../useWorkspaceStartAlerts";
import { WorkspaceStartStalledRow } from "../ChatSystemRows";
import { ChatTypingRows } from "../ChatTypingRows";
import { resolveStaleStartingRecoveryKey } from "../staleStartingRecovery";
import {
  resolveStalledWorkspaceStart,
  useStalledWorkspaceStart,
  type StalledWorkspaceStartInput,
} from "../useStalledWorkspaceStart";

const REQUESTED_AT_MS = Date.parse("2026-10-05T12:00:00.000Z");
const MINUTE = 60_000;
const STARTING_LABEL = "Octo is starting its workspace…";
const STALLED_COPY =
  "Octo's workspace is taking longer than usual to start. Your message is kept and will send once it's running.";

const userMessage: ChatMessage = { id: "user-1", role: "user", content: "Hi", timestamp: REQUESTED_AT_MS };

function queuedRun(overrides: Partial<RunRecord> = {}): RunRecord {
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
    metadata: null,
    createdAt: new Date(REQUESTED_AT_MS).toISOString(),
    updatedAt: new Date(REQUESTED_AT_MS).toISOString(),
    ...overrides,
  };
}

function launchingRuntime(overrides: Partial<ControllerRuntimeStatusEntry> = {}): ControllerRuntimeStatusEntry {
  return {
    runtimeId: "runtime-1",
    status: "requested",
    provider: "instafy-cloud",
    idleTtlSeconds: 300,
    createdAt: "2026-10-01T00:00:00.000Z",
    lastSeenAt: null,
    launchRequestedAt: new Date(REQUESTED_AT_MS).toISOString(),
    isLocal: false,
    isPreferred: true,
    health: "offline",
    ...overrides,
  };
}

function input(overrides: Partial<StalledWorkspaceStartInput> = {}): StalledWorkspaceStartInput {
  return {
    runtimeStatuses: [launchingRuntime()],
    runtimeReady: false,
    localRuntime: false,
    conversationId: "conversation-1",
    runs: { "run-1": queuedRun() },
    messages: [userMessage],
    runtimeLimitReached: false,
    outOfCredits: false,
    ...overrides,
  };
}

// The controller's record of a reconnect the team's runtime limit refused.
const limitWaitAlert = {
  reason: "runtime_not_ready",
  reconnect: { status: "failed", code: "runtime_limit_reached" },
};

describe("resolveStalledWorkspaceStart", () => {
  const at = (minutes: number) => REQUESTED_AT_MS + minutes * MINUTE;

  it("waits five minutes from the controller's launch time, then shows the notice", () => {
    expect(resolveStalledWorkspaceStart({ ...input(), nowMs: at(4) })).toEqual({
      showNotice: false,
      nextCheckAtMs: at(5),
    });
    expect(resolveStalledWorkspaceStart({ ...input(), nowMs: at(5) })).toEqual({
      showNotice: true,
      nextCheckAtMs: null,
    });
    // An in-progress run waits on the workspace just the same.
    expect(
      resolveStalledWorkspaceStart({
        ...input({ runs: { "run-1": queuedRun({ status: "in_progress" }) } }),
        nowMs: at(6),
      }).showNotice,
    ).toBe(true);
  });

  it("never stalls when the controller does not report the launch time", () => {
    const state = resolveStalledWorkspaceStart({
      ...input({ runtimeStatuses: [launchingRuntime({ launchRequestedAt: undefined })] }),
      nowMs: at(60),
    });
    expect(state).toEqual({ showNotice: false, nextCheckAtMs: null });
  });

  it("leaves a runtime limit wait and an empty credit balance to their own messages", () => {
    const late = at(10);
    expect(resolveStalledWorkspaceStart({ ...input({ runtimeLimitReached: true }), nowMs: late }).showNotice).toBe(false);
    expect(resolveStalledWorkspaceStart({ ...input({ outOfCredits: true }), nowMs: late }).showNotice).toBe(false);
    const limitWait = resolveStalledWorkspaceStart({
      ...input({ runs: { "run-1": queuedRun({ metadata: { runtimeAlert: limitWaitAlert } }) } }),
      nowMs: late,
    });
    expect(limitWait).toEqual({ showNotice: false, nextCheckAtMs: null });
    // A refusal recorded at or after the launch still holds the message.
    const refusedAfterLaunch = resolveStalledWorkspaceStart({
      ...input({
        runs: {
          "run-1": queuedRun({
            metadata: { runtimeAlert: { ...limitWaitAlert, updatedAt: new Date(at(1)).toISOString() } },
          }),
        },
      }),
      nowMs: late,
    });
    expect(refusedAfterLaunch.showNotice).toBe(false);
  });

  it("knows a limit wait from the message's card before its run is read again", () => {
    const card: ChatMessage = {
      id: "limit-card",
      role: "assistant",
      content: "Waiting for a free hosted machine.",
      timestamp: at(1),
      metadata: {
        source: "controller",
        kind: "runtime_alert",
        runId: "run-1",
        details: { ...limitWaitAlert, updatedAt: new Date(at(1)).toISOString() },
      },
    };
    const waiting = input({ messages: [userMessage, card] });
    expect(resolveStalledWorkspaceStart({ ...waiting, nowMs: at(10) }).showNotice).toBe(false);
    expect(resolveStalledWorkspaceStart({ ...input(), nowMs: at(10) }).showNotice).toBe(true);
  });

  it("does not let a limit refusal from before the launch hide the notice", () => {
    // The message once waited on the team's runtime limit; a slot freed, a
    // new launch was requested, and that launch never came up.
    const state = resolveStalledWorkspaceStart({
      ...input({
        runs: {
          "run-1": queuedRun({
            metadata: { runtimeAlert: { ...limitWaitAlert, updatedAt: new Date(at(-20)).toISOString() } },
          }),
        },
      }),
      nowMs: at(14),
    });
    expect(state).toEqual({ showNotice: true, nextCheckAtMs: null });
  });

  it("does not take a stop's release for a stalled launch", () => {
    // Production, Oct 10: Machines > Stop at 10:58:43. While the provider
    // released the machine the runtime read requested, offline, never seen,
    // on the launch it had been running since, and the turn the stop cut off
    // waited queued. Every status field reads like a launch that stalled.
    const stopAtMs = at(30);
    const releasing = launchingRuntime();
    const cutOffTurn = { "run-1": queuedRun({ progressStage: "requeued" }) };
    const late = at(31);
    // This tab's Stop, or a person's stop the turn records.
    expect(
      resolveStalledWorkspaceStart({
        ...input({ runs: cutOffTurn, hostedRuntimeStopAtMs: stopAtMs }),
        nowMs: late,
      }),
    ).toEqual({ showNotice: false, nextCheckAtMs: null });
    // The controller's own mark on the stopping runtime.
    for (const marker of [
      { stopRequestedAt: new Date(stopAtMs).toISOString(), stopReason: "user_stop" },
      { stopReason: "user_stop" },
    ]) {
      expect(
        resolveStalledWorkspaceStart({
          ...input({ runtimeStatuses: [launchingRuntime(marker)], runs: cutOffTurn }),
          nowMs: late,
        }).showNotice,
      ).toBe(false);
    }

    // The same fields with no stop known: a launch that never came up.
    expect(resolveStalledWorkspaceStart({ ...input({ runtimeStatuses: [releasing] }), nowMs: late }).showNotice).toBe(
      true,
    );
    // A launch requested after the stop is a launch again.
    expect(
      resolveStalledWorkspaceStart({
        ...input({ hostedRuntimeStopAtMs: at(-1) }),
        nowMs: late,
      }).showNotice,
    ).toBe(true);
    expect(
      resolveStalledWorkspaceStart({
        ...input({
          runtimeStatuses: [
            launchingRuntime({ stopRequestedAt: new Date(at(-1)).toISOString(), stopReason: "user_stop" }),
          ],
        }),
        nowMs: late,
      }).showNotice,
    ).toBe(true);
  });

  it("still offers Try again when the release of a lost machine is overdue", () => {
    // The machine crashed with this message queued and its provider release
    // failed. The controller keeps its mark on the runtime until it retries
    // the release, up to 15 minutes later; Try again has it retry now.
    const crashed = launchingRuntime({
      stopRequestedAt: new Date(at(1)).toISOString(),
      stopReason: "heartbeat_timeout",
    });
    expect(
      resolveStalledWorkspaceStart({ ...input({ runtimeStatuses: [crashed] }), nowMs: at(20) }).showNotice,
    ).toBe(true);
  });

  it("shows for a message on Instafy AI while the person's own computer is up", () => {
    // The computer is the machine the chat uses, and Octo's turn waits for the
    // hosted one all the same, whose launch never came up.
    const computer = launchingRuntime({
      runtimeId: "computer",
      provider: "self-hosted",
      status: "ready",
      health: "online",
      lastSeenAt: new Date(at(6)).toISOString(),
      isPrivateSelfHosted: true,
    });
    const runtimeStatuses = [computer, launchingRuntime({ isPreferred: false })];
    const onInstafyAi = { "run-1": queuedRun({ metadata: { aiAccessMode: "managed" } }) };
    for (const onComputer of [{ runtimeReady: true }, { localRuntime: true }, { runtimeReady: true, localRuntime: true }]) {
      const waiting = input({ ...onComputer, runtimeStatuses, runs: onInstafyAi });
      expect(resolveStalledWorkspaceStart({ ...waiting, nowMs: at(4) })).toEqual({
        showNotice: false,
        nextCheckAtMs: at(5),
      });
      expect(resolveStalledWorkspaceStart({ ...waiting, nowMs: at(6) }).showNotice).toBe(true);
      // A limit or an empty balance has its own message there too.
      expect(resolveStalledWorkspaceStart({ ...waiting, runtimeLimitReached: true, nowMs: at(6) }).showNotice).toBe(false);

      // A turn the computer runs, one at work, and one a hosted machine can
      // take by now do not wait for that launch.
      for (const other of [
        input({ ...onComputer, runtimeStatuses, runs: { "run-1": queuedRun({ metadata: { aiAccessMode: "byoc" } }) } }),
        input({ ...onComputer, runtimeStatuses, runs: { "run-1": queuedRun() } }),
        input({
          ...onComputer,
          runtimeStatuses,
          runs: { "run-1": queuedRun({ status: "in_progress", metadata: { aiAccessMode: "managed" } }) },
        }),
        input({
          ...onComputer,
          runtimeStatuses: [...runtimeStatuses, launchingRuntime({ runtimeId: "hosted-2", status: "ready", health: "online" })],
          runs: onInstafyAi,
        }),
      ]) {
        expect(resolveStalledWorkspaceStart({ ...other, nowMs: at(6) })).toEqual({ showNotice: false, nextCheckAtMs: null });
      }
    }
  });

  it("learns of a launch the controller made from the list read again while the turn waits", () => {
    // With the person's computer up the page asks for no machine at the send:
    // the controller starts the hosted one, and no event tells the page. Its
    // list is still from before that launch.
    const computer = launchingRuntime({
      runtimeId: "computer",
      provider: "self-hosted",
      status: "ready",
      health: "online",
      lastSeenAt: new Date(at(0)).toISOString(),
      launchRequestedAt: undefined,
      isPrivateSelfHosted: true,
    });
    const hostedBefore = launchingRuntime({
      status: "stopped",
      isPreferred: false,
      launchRequestedAt: new Date(at(-600)).toISOString(),
      lastSeenAt: new Date(at(-500)).toISOString(),
    });
    const waiting = input({
      runtimeReady: true,
      localRuntime: true,
      runtimeStatuses: [computer, hostedBefore],
      runs: { "run-1": queuedRun({ metadata: { aiAccessMode: "managed" } }) },
    });
    // Nothing in that list ever stalls, and nothing here looks again.
    expect(resolveStalledWorkspaceStart({ ...waiting, nowMs: at(6) })).toEqual({ showNotice: false, nextCheckAtMs: null });

    // The check of a start that takes long reads it again. It goes by the
    // machine the chat uses, the computer, and so it runs here.
    expect(
      resolveStaleStartingRecoveryKey({
        isAssistantTyping: true,
        typingPhase: "waiting",
        runtimeControllerEnabled: true,
        runtimeReady: waiting.runtimeReady,
        waitingForPreferredRuntime: false,
        hostedRuntimeEnsuring: false,
        runtimeEnsureError: null,
        activeConversationId: "local-conv",
        activeConversationControllerId: waiting.conversationId,
        pendingRunIds: ["run-1"],
      }),
    ).toBe("conversation-1:run-1");
    const readAgain = { ...waiting, runtimeStatuses: [computer, launchingRuntime({ isPreferred: false })] };
    expect(resolveStalledWorkspaceStart({ ...readAgain, nowMs: at(1) })).toEqual({ showNotice: false, nextCheckAtMs: at(5) });
    expect(resolveStalledWorkspaceStart({ ...readAgain, nowMs: at(5) }).showNotice).toBe(true);
  });

  it("is quiet when the workspace is ready, local, or no message of this conversation waits", () => {
    const late = at(10);
    expect(resolveStalledWorkspaceStart({ ...input({ runtimeReady: true }), nowMs: late }).showNotice).toBe(false);
    expect(resolveStalledWorkspaceStart({ ...input({ localRuntime: true }), nowMs: late }).showNotice).toBe(false);

    // A run that failed for good: the AI provider refused it.
    const failedRunError: ChatMessage = {
      id: "error-1",
      role: "assistant",
      content: "insufficient_quota",
      timestamp: REQUESTED_AT_MS + 1,
      metadata: { messageType: "error", runId: "run-1" },
    };
    for (const waiting of [
      input({ runs: {} }),
      input({ runs: { "run-1": queuedRun({ conversationId: "conversation-2" }) } }),
      input({ runs: { "run-1": queuedRun({ status: "success" }) } }),
      input({ conversationId: null }),
      input({ messages: [userMessage, failedRunError] }),
      input({
        runs: {
          "run-1": queuedRun({
            // A silent skill-mode evaluation that has not spoken.
            metadata: { groupParticipation: { decision: "agent_evaluation" } },
          }),
        },
      }),
    ]) {
      const state = resolveStalledWorkspaceStart({ ...waiting, nowMs: late });
      expect(state).toEqual({ showNotice: false, nextCheckAtMs: null });
    }
  });
});

/**
 * ChatPanel's wiring of the notice, on its own: the hook, the typing status it
 * replaces and the notice row. ChatPanel cannot be mounted in jsdom (see
 * chatPanelRunTraceAutoRetry.test.ts), so the last test reads its source.
 */
function Harness({
  ensureHostedRuntime,
  showStatus = () => {},
  drafts = [],
  ...overrides
}: Partial<StalledWorkspaceStartInput> & {
  drafts?: ChatMessage[];
  ensureHostedRuntime: ((options?: EnsureHostedRuntimeOptions) => Promise<boolean>) | null;
  showStatus?: (message: string, intent: "info" | "success" | "warning" | "error") => void;
}) {
  const current = input(overrides);
  const stall = useStalledWorkspaceStart({ ...current, ensureHostedRuntime, showStatus });
  const alerts = useWorkspaceStartAlerts(current.messages, Object.values(current.runs ?? {}), drafts, current.runtimeReady);
  return (
    <>
      {current.messages.filter((row) => !alerts.hidden.has(row.id)).map((row) => row.content)}
      <ChatTypingRows
        peerTypingLabel={null}
        isAssistantTyping
        isAssistantTypingCoveredByJobThreadPreview={false}
        typingAgents={[]}
        hasMultipleTypingAgents={false}
        typingAgentHandle="octo"
        typingAgentAvatarSeed="octo"
        typingIndicatorState={{ phase: "waiting", label: null }}
        typingStatusLabel={STARTING_LABEL}
        typingStatusAriaLabel="Octo is starting its workspace"
        suppressAssistantStatus={stall.showNotice || alerts.suppressTyping}
        isThinkingLabelExpanded={false}
        onToggleThinkingLabel={() => undefined}
        latestDisplayedMessageId={userMessage.id}
        renderAssistantAvatar={() => <span />}
      />
      {stall.showNotice ? (
        <WorkspaceStartStalledRow
          agentDisplayName="Octo"
          onRetry={stall.retry}
          retryPending={stall.retryPending}
        />
      ) : null}
    </>
  );
}

describe("stalled workspace start in the chat", () => {
  let container: HTMLDivElement;
  let root: Root;

  const notice = () => container.querySelector('[data-testid="chat-workspace-start-stalled"]');
  const retryButton = () =>
    container.querySelector<HTMLButtonElement>('[data-testid="chat-workspace-start-retry"]');
  const typingStatus = () => container.querySelector('[data-testid="assistant-typing-indicator"]');

  async function render(element: ReactElement) {
    await act(async () => {
      root.render(element);
    });
  }

  async function advance(ms: number) {
    await act(async () => {
      vi.advanceTimersByTime(ms);
    });
  }

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers({ now: REQUESTED_AT_MS + 1_000 });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    vi.useRealTimers();
    container.remove();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  const failedStart: ChatMessage = {
    id: "alert", role: "assistant", content: "Workspace startup failed.", timestamp: REQUESTED_AT_MS,
    metadata: {
      source: "controller", kind: "runtime_alert", runId: "run-1",
      details: { reason: "runtime_not_ready", detail: "status=requested, lastSeen=unknown", reconnect: { status: "failed" } },
    },
  };

  it("lets a starting machine take the queued run, then shows the action alone if it never connects", async () => {
    const props = { messages: [failedStart], ensureHostedRuntime: null };
    await render(<Harness {...props} />);
    expect(typingStatus()).not.toBeNull();
    expect(container.textContent).not.toContain(failedStart.content);
    await advance(19_000);
    expect(typingStatus()).toBeNull();
    expect(container.textContent).toContain(failedStart.content);

    // Its machine connected after all, before the first reply.
    await render(<Harness {...props} runtimeReady />);
    expect(container.textContent).not.toContain(failedStart.content);
    expect(typingStatus()).not.toBeNull();
  });

  it("allows for a controller clock just ahead of the phone without extending the wait on rerender", async () => {
    const alert = { ...failedStart, timestamp: Date.now() + 100 };
    await render(<Harness messages={[alert]} ensureHostedRuntime={null} />);
    expect(container.textContent).not.toContain(alert.content);
    await advance(19_000);
    await render(<Harness messages={[alert]} ensureHostedRuntime={null} />);
    await advance(1_100);
    expect(container.textContent).toContain(alert.content);
    expect(typingStatus()).toBeNull();
  });

  it("clears only the leased turn's warning while the machine list still says offline", async () => {
    const earlier = { ...failedStart, id: "old", content: "Earlier", metadata: { ...failedStart.metadata, runId: "other" } };
    const messages = [failedStart, earlier];
    await advance(MINUTE);
    await render(<Harness messages={messages} ensureHostedRuntime={null} runs={{ "run-1": queuedRun({ status: "in_progress" }) }} />);
    expect(container.textContent).not.toContain(failedStart.content);
    expect(container.textContent).toContain("Earlier");
  });

  it("uses the draft's run id when an answer arrives before the run list catches up", async () => {
    const draft = { ...failedStart, id: "reply", content: "Here", metadata: { runId: "run-1", replyDraft: true } };
    await advance(MINUTE);
    await render(<Harness messages={[failedStart]} ensureHostedRuntime={null} drafts={[draft]} />);
    expect(container.textContent).not.toContain(failedStart.content);
  });

  it("keeps the machine limit and alternative machine notices", async () => {
    for (const extra of [limitWaitAlert, { runsOn: { kind: "machine" } }]) {
      const row = { ...failedStart, content: "Other notice", metadata: { ...failedStart.metadata, details: {
        reason: "runtime_not_ready", detail: "status=requested", ...extra,
      } } };
      await render(<Harness messages={[row]} ensureHostedRuntime={null} />);
      expect(container.textContent).toContain(row.content);
      expect(typingStatus()).not.toBeNull();
    }
  });

  it("replaces the starting row with a notice once the launch passes five minutes, on a quiet tab", async () => {
    await render(<Harness ensureHostedRuntime={vi.fn(async () => true)} />);

    expect(typingStatus()?.textContent).toContain(STARTING_LABEL);
    expect(notice()).toBeNull();

    await advance(4 * MINUTE);
    expect(notice()).toBeNull();
    expect(typingStatus()?.textContent).toContain(STARTING_LABEL);

    // No new props: only the hook's own timer can bring the notice up.
    await advance(MINUTE);
    expect(notice()?.textContent).toContain(STALLED_COPY);
    expect(notice()?.textContent).not.toContain("\u2014");
    expect(notice()?.querySelector('[role="status"]')?.textContent).toBe(STALLED_COPY);
    expect(retryButton()?.textContent).toBe("Try again");
    // Not stacked under the starting row.
    expect(typingStatus()).toBeNull();
  });

  it("checks again when its timer fires before the wall clock reaches the bound", async () => {
    await render(<Harness ensureHostedRuntime={vi.fn(async () => true)} />);
    // The wall clock falls behind the timer clock after the timer was armed,
    // as it can during a clock adjustment.
    const timerNow = Date.now.bind(Date);
    const wallClock = vi.spyOn(Date, "now").mockImplementation(() => timerNow() - 200);
    try {
      await advance(5 * MINUTE - 1_000);
      expect(notice()).toBeNull();
      await advance(200);
      expect(notice()?.textContent).toContain(STALLED_COPY);
    } finally {
      wallClock.mockRestore();
    }
  });

  it("asks for a replacement launch on Try again, pending until the request settles", async () => {
    let settle!: (value: boolean) => void;
    const ensureHostedRuntime = vi.fn<(options?: EnsureHostedRuntimeOptions) => Promise<boolean>>(
      () =>
        new Promise<boolean>((resolve) => {
          settle = resolve;
        }),
    );
    const showStatus = vi.fn();
    await render(<Harness ensureHostedRuntime={ensureHostedRuntime} showStatus={showStatus} />);
    await advance(5 * MINUTE);

    await act(async () => {
      retryButton()?.click();
    });
    expect(ensureHostedRuntime).toHaveBeenCalledTimes(1);
    expect(ensureHostedRuntime).toHaveBeenCalledWith({ force: true, replaceStalledLaunch: true });
    // The pressed button stays, pending, so keyboard focus is not dropped,
    // and a second press is ignored.
    expect(retryButton()?.getAttribute("aria-disabled")).toBe("true");
    await act(async () => {
      retryButton()?.click();
    });
    expect(ensureHostedRuntime).toHaveBeenCalledTimes(1);

    await act(async () => {
      settle(true);
    });
    expect(retryButton()?.getAttribute("aria-disabled")).toBeNull();
    expect(showStatus).not.toHaveBeenCalled();

    // The new lease's start time is fresh, so the next status refresh clears
    // the notice without any clock of the client's own.
    await render(
      <Harness
        ensureHostedRuntime={ensureHostedRuntime}
        runtimeStatuses={[launchingRuntime({ launchRequestedAt: new Date(Date.now()).toISOString() })]}
      />,
    );
    expect(notice()).toBeNull();
    expect(typingStatus()?.textContent).toContain(STARTING_LABEL);
  });

  it("says so in plain words when the retry itself throws", async () => {
    const showStatus = vi.fn();
    const ensureHostedRuntime = vi.fn(async () => {
      throw new Error("network down");
    });
    await render(<Harness ensureHostedRuntime={ensureHostedRuntime} showStatus={showStatus} />);
    await advance(5 * MINUTE);

    await act(async () => {
      retryButton()?.click();
    });

    expect(showStatus).toHaveBeenCalledWith(
      "Couldn't restart the workspace yet. Try again in a minute.",
      "warning",
      5000,
    );
    expect(retryButton()?.getAttribute("aria-disabled")).toBeNull();
  });

  it("shows a read-only member the notice without a button or a claim about their message", async () => {
    await render(<Harness ensureHostedRuntime={null} />);
    await advance(5 * MINUTE);

    expect(notice()?.textContent).toContain(
      "Octo's workspace is taking longer than usual to start. Queued messages will send once it's running.",
    );
    expect(notice()?.textContent).not.toContain("Your message");
    expect(retryButton()).toBeNull();
  });

  it("shows no notice for a runtime limit wait, an empty credit balance or an older controller", async () => {
    for (const overrides of [
      { runtimeLimitReached: true },
      { runs: { "run-1": queuedRun({ metadata: { runtimeAlert: limitWaitAlert } }) } },
      { outOfCredits: true },
      { runtimeStatuses: [launchingRuntime({ launchRequestedAt: undefined })] },
    ] satisfies Partial<StalledWorkspaceStartInput>[]) {
      await render(<Harness ensureHostedRuntime={vi.fn(async () => true)} {...overrides} />);
      await advance(30 * MINUTE);
      expect(notice()).toBeNull();
      expect(typingStatus()?.textContent).toContain(STARTING_LABEL);
    }
  });

  it("is wired into ChatPanel the same way", () => {
    const componentsDir = path.dirname(fileURLToPath(import.meta.url)) + "/..";
    const chatPanel = fs.readFileSync(path.resolve(componentsDir, "ChatPanel.tsx"), "utf8");

    expect(chatPanel).toContain("useStalledWorkspaceStart({");
    expect(chatPanel).toContain("runtimeLimitReached: Boolean(runtimeEnsureLimit?.limitReached),");
    expect(chatPanel).toMatch(/useStalledWorkspaceStart\(\{[^}]*\bhostedRuntimeStopAtMs,/);
    expect(chatPanel).toContain("ensureHostedRuntime: projectWriteDisabled ? null : ensureHostedRuntime,");
    expect(chatPanel).toContain(
      "showOutOfCreditsNotice || workspaceStartStall.showNotice || stoppedTurnNotice !== null",
    );
    expect(chatPanel).toContain("onRetry={workspaceStartStall.retry}");
    // The notice takes the typing status's place, right after it.
    const typingRows = chatPanel.indexOf("<ChatTypingRows");
    const stalledRow = chatPanel.indexOf("<WorkspaceStartStalledRow");
    expect(typingRows).toBeGreaterThan(-1);
    expect(stalledRow).toBeGreaterThan(typingRows);
    expect(chatPanel.slice(typingRows, stalledRow)).not.toContain("</ChatColumn>");
  });
});
