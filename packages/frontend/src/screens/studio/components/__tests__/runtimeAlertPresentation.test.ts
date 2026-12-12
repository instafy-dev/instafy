import { describe, expect, it } from "vitest";

import type { ControllerRuntimeStatusEntry } from "../../../../sdk/instafy";
import type { RunRecord, RunStatus } from "../../../../types";
import { resolveControllerConversationNoticeContent } from "../controllerConversationNotice";
import {
  anotherChatWaitStartsAt,
  isRecoverableRuntimeStartAlert,
  isRuntimeAlertSupersededByStart,
  QUEUED_WAIT_LINE_AFTER_MS,
  RUNTIME_ALERT_SUPERSEDE_GRACE_MS,
  resolveAgentWaitingActivityCopy,
  resolveTurnRuntimeReady,
  resolveWorkspaceStarting,
  WAITING_FOR_ANOTHER_CHAT_LINE,
} from "../runtimeAlertPresentation";

describe("isRecoverableRuntimeStartAlert", () => {
  it("recognizes the legacy queued-runtime copy as recoverable", () => {
    expect(
      isRecoverableRuntimeStartAlert(
        { reason: "runtime_not_ready" },
        "Runtime agent has not connected yet. Start the runtime so queued jobs can proceed.",
      ),
    ).toBe(true);
  });

  // What the controller stores for a notice that is not a start in progress
  // (runtime_alert_fallback_message and RUNTIME_LIMIT_WAIT_MESSAGE in
  // dispatch.rs). A notice with no status is read by its text alone.
  it("reads the controller's stored terminal sentences as terminal", () => {
    for (const stored of [
      "Workspace startup failed. Open Machines to reconnect this space's machine.",
      "No machine is connected to this space. Open Machines to start one.",
      "Instafy couldn't check this space's machine. Open Machines to inspect or reconnect it.",
      "Instafy couldn't reach this space's machine. Open Machines to inspect or reconnect it.",
      "Waiting for a free hosted machine. All of this team’s hosted machines are in use; stop one in Machines and this request will send.",
    ]) {
      expect(isRecoverableRuntimeStartAlert({ reason: "runtime_not_ready" }, stored), stored).toBe(false);
    }
  });
});

describe("isRuntimeAlertSupersededByStart", () => {
  const since = 1_700_000_000_000;

  it("never demotes without a live workspace start", () => {
    expect(
      isRuntimeAlertSupersededByStart({
        alertTimestamp: since - 60 * 60 * 1000,
        waitsOnRuntimeLimit: false,
        workspaceStarting: false,
        workspaceStartingSince: null,
      }),
    ).toBe(false);
    expect(
      isRuntimeAlertSupersededByStart({
        alertTimestamp: since - 60 * 60 * 1000,
        waitsOnRuntimeLimit: false,
        workspaceStarting: false,
        workspaceStartingSince: since,
      }),
    ).toBe(false);
  });

  it("never demotes when the start has no recorded edge", () => {
    expect(
      isRuntimeAlertSupersededByStart({
        alertTimestamp: since - 60 * 60 * 1000,
        waitsOnRuntimeLimit: false,
        workspaceStarting: true,
        workspaceStartingSince: null,
      }),
    ).toBe(false);
  });

  it("keeps an alert produced by the live start itself at full volume", () => {
    expect(
      isRuntimeAlertSupersededByStart({
        alertTimestamp: since + 2_000,
        waitsOnRuntimeLimit: false,
        workspaceStarting: true,
        workspaceStartingSince: since,
      }),
    ).toBe(false);
    expect(
      isRuntimeAlertSupersededByStart({
        alertTimestamp: since - RUNTIME_ALERT_SUPERSEDE_GRACE_MS + 1,
        waitsOnRuntimeLimit: false,
        workspaceStarting: true,
        workspaceStartingSince: since,
      }),
    ).toBe(false);
  });

  it("demotes an alert that clearly predates the live start", () => {
    expect(
      isRuntimeAlertSupersededByStart({
        alertTimestamp: since - RUNTIME_ALERT_SUPERSEDE_GRACE_MS - 1,
        waitsOnRuntimeLimit: false,
        workspaceStarting: true,
        workspaceStartingSince: since,
      }),
    ).toBe(true);
    expect(
      isRuntimeAlertSupersededByStart({
        alertTimestamp: since - 45 * 60 * 1000,
        waitsOnRuntimeLimit: false,
        workspaceStarting: true,
        workspaceStartingSince: since,
      }),
    ).toBe(true);
  });

  // A reload counts the start from the moment the page opened, so the card of
  // a message that has waited for a minute read "Earlier: … A new workspace
  // start is in progress below." while no machine was starting at all.
  it("keeps the card of a message that still waits on the team's runtime limit", () => {
    expect(
      isRuntimeAlertSupersededByStart({
        alertTimestamp: since - 20 * 60 * 1000,
        waitsOnRuntimeLimit: true,
        workspaceStarting: true,
        workspaceStartingSince: since,
      }),
    ).toBe(false);
  });

  it("keeps an alert without a usable timestamp visible", () => {
    expect(
      isRuntimeAlertSupersededByStart({
        alertTimestamp: undefined,
        waitsOnRuntimeLimit: false,
        workspaceStarting: true,
        workspaceStartingSince: since,
      }),
    ).toBe(false);
  });
});

describe("resolveAgentWaitingActivityCopy", () => {
  // A local test: "Octo is starting its workspace…", "Octo is waiting for its
  // turn…" and "Thinking…" inside 1.1 s. A turn opens with one label.
  it("says Starting… while the workspace starts, queued or not", () => {
    for (const state of [
      { workspaceStarting: true, queued: true },
      { workspaceStarting: true, queued: false },
    ]) {
      expect(resolveAgentWaitingActivityCopy({ displayNames: ["Octo"], ...state }), JSON.stringify(state)).toEqual({
        label: "Starting…",
        ariaLabel: "Octo is starting",
      });
    }
    expect(
      resolveAgentWaitingActivityCopy({ displayNames: ["Octo", "Reviewer"], workspaceStarting: true, queued: false }),
    ).toEqual({ label: "Starting…", ariaLabel: "Octo, Reviewer are starting" });
  });

  // Every turn used to open with "Starting…", also when the space's machine
  // was already running and nothing started. On a running machine the turn is
  // the model at work from the send, also while it waits for its lease or
  // behind another turn, and before its run state arrives.
  it("says Thinking… on a running machine, whether the turn waits or no run state has arrived", () => {
    for (const state of [
      { workspaceStarting: false, queued: true },
      { workspaceStarting: false, queued: false },
    ]) {
      expect(resolveAgentWaitingActivityCopy({ displayNames: ["Octo"], ...state }), JSON.stringify(state)).toEqual({
        label: "Thinking…",
        ariaLabel: "Octo is thinking",
      });
    }
    expect(
      resolveAgentWaitingActivityCopy({ displayNames: ["Octo", "Reviewer"], workspaceStarting: false, queued: false }),
    ).toEqual({ label: "Thinking…", ariaLabel: "Octo, Reviewer are thinking" });
  });

  // docs/Local-Engine-Turns.md 5.7: a turn a turn engine runs words its own
  // start, for whoever views it (newestTurnEngineStartingLine). It runs on
  // its sender's computer, so a cloud runtime's slot wall is never what it
  // waits on.
  it("says a turn engine's own words for its turn, also over the runtime slot wall", () => {
    const startingLine = "Starting Claude Code on this computer…";
    expect(
      resolveAgentWaitingActivityCopy({
        displayNames: ["Octo"],
        workspaceStarting: false,
        queued: true,
        turnEngineStartingLine: startingLine,
      }),
    ).toEqual({ label: startingLine, ariaLabel: `Octo: ${startingLine}` });
    expect(
      resolveAgentWaitingActivityCopy({
        displayNames: ["Octo"],
        workspaceStarting: true,
        queued: true,
        runtimeLimit: { limitReached: true, blockerProjectLabel: "My other app", blockerRuntimeLabel: null },
        turnEngineStartingLine: startingLine,
      }).label,
    ).toBe(startingLine);
    expect(
      resolveAgentWaitingActivityCopy({
        displayNames: ["Octo"],
        workspaceStarting: false,
        queued: false,
        turnEngineStartingLine: null,
      }).label,
    ).toBe("Thinking…");
    expect(
      resolveAgentWaitingActivityCopy({
        displayNames: ["Octo"],
        workspaceStarting: true,
        queued: false,
        turnEngineStartingLine: null,
      }).label,
    ).toBe("Starting…");
  });
});

// A message sent while another chat's turn was at work read "Thinking…", with
// Stop, for 6 min 23 s of waiting in the queue. Past its first few seconds
// there, a turn says what it waits for.
describe("a turn queued behind another chat's turn", () => {
  const SENT_AT = Date.parse("2026-11-25T10:02:43.500Z");
  const run = (id: string, conversationId: string, status: RunStatus, at = SENT_AT): RunRecord => ({
    id,
    projectId: "project-1",
    sessionId: null,
    conversationId,
    promptId: null,
    runType: "prompt",
    status,
    progress: 0,
    progressStage: null,
    previewUrl: null,
    lastMessage: null,
    metadata: null,
    createdAt: new Date(at).toISOString(),
    updatedAt: new Date(at).toISOString(),
  });
  const queued = run("run-queued", "chat-2", "queued");
  const otherChatAtWork = run("run-other", "chat-1", "in_progress");

  it("waits a few seconds in the queue before it says so", () => {
    const runs = { [queued.id]: queued, [otherChatAtWork.id]: otherChatAtWork };
    expect(anotherChatWaitStartsAt(queued, runs, SENT_AT + 1_000)).toBe(SENT_AT + QUEUED_WAIT_LINE_AFTER_MS);
    expect(QUEUED_WAIT_LINE_AFTER_MS).toBe(5_000);
    expect(
      anotherChatWaitStartsAt(queued, { ...runs, "run-other": run("run-other", "chat-1", "awaiting_approval") }, SENT_AT),
    ).toBe(SENT_AT + QUEUED_WAIT_LINE_AFTER_MS);
  });

  it("says nothing of a wait while no other chat's turn is at work", () => {
    for (const [name, runs] of [
      ["no other run", { [queued.id]: queued }],
      ["a turn of the same chat", { [queued.id]: queued, other: run("other", "chat-2", "in_progress") }],
      ["another chat's turn that ended", { [queued.id]: queued, other: run("other", "chat-1", "success") }],
      ["another chat's turn still queued", { [queued.id]: queued, other: run("other", "chat-1", "queued") }],
      [
        "another chat's turn that went silent long ago",
        { [queued.id]: queued, other: run("other", "chat-1", "in_progress", SENT_AT - 2 * 60 * 60 * 1000) },
      ],
    ] as const) {
      expect(anotherChatWaitStartsAt(queued, runs, SENT_AT + 60_000), name).toBeNull();
    }
    const runs = { [otherChatAtWork.id]: otherChatAtWork };
    expect(anotherChatWaitStartsAt(run("run-1", "chat-2", "in_progress"), runs, SENT_AT)).toBeNull();
    expect(anotherChatWaitStartsAt(null, runs, SENT_AT)).toBeNull();
  });

  it("reads the waiting line, below Starting… and the runtime slot wall", () => {
    expect(
      resolveAgentWaitingActivityCopy({
        displayNames: ["Octo"],
        workspaceStarting: false,
        queued: true,
        waitingForAnotherChat: true,
      }),
    ).toEqual({
      label: "Waiting for another chat's reply to finish…",
      ariaLabel: "Octo is waiting for another chat's reply to finish",
    });
    expect(WAITING_FOR_ANOTHER_CHAT_LINE).toBe("Waiting for another chat's reply to finish…");
    expect(
      resolveAgentWaitingActivityCopy({
        displayNames: ["Octo"],
        workspaceStarting: false,
        queued: true,
        waitingForAnotherChat: false,
      }).label,
    ).toBe("Thinking…");
    expect(
      resolveAgentWaitingActivityCopy({
        displayNames: ["Octo"],
        workspaceStarting: true,
        queued: true,
        waitingForAnotherChat: true,
      }).label,
    ).toBe("Starting…");
    expect(
      resolveAgentWaitingActivityCopy({
        displayNames: ["Octo"],
        workspaceStarting: false,
        queued: true,
        runtimeLimit: { limitReached: true, blockerProjectLabel: null, blockerRuntimeLabel: null },
        waitingForAnotherChat: true,
      }).wraps,
    ).toBe(true);
  });
});

// A turn on the viewer's own AI that waits for their own computer says so
// where the waiting sign is (computerWait), in a line that wraps, never
// "Starting…": no start brings a sleeping computer back.
describe("resolveAgentWaitingActivityCopy computer wait", () => {
  const line = "Waiting for your computer to come back.";

  it("says the computer's wait in place of Starting… and Thinking…", () => {
    for (const workspaceStarting of [true, false]) {
      expect(
        resolveAgentWaitingActivityCopy({
          displayNames: ["Octo"],
          workspaceStarting,
          queued: true,
          computerWaitLine: line,
        }),
      ).toEqual({ label: line, ariaLabel: `Octo: ${line}`, wraps: true });
    }
  });

  // A turn can wait for its computer while another chat's turn is at work
  // (anotherChatWaitStartsAt): only the computer's return lets it start.
  it("says the computer's wait over the wait for another chat's turn", () => {
    expect(
      resolveAgentWaitingActivityCopy({
        displayNames: ["Octo"],
        workspaceStarting: false,
        queued: true,
        waitingForAnotherChat: true,
        computerWaitLine: line,
      }),
    ).toEqual({ label: line, ariaLabel: `Octo: ${line}`, wraps: true });
  });

  it("gives way to a turn engine's words and to the runtime slot wall", () => {
    const startingLine = "Starting Claude Code on this computer…";
    expect(
      resolveAgentWaitingActivityCopy({
        displayNames: ["Octo"],
        workspaceStarting: false,
        queued: true,
        turnEngineStartingLine: startingLine,
        computerWaitLine: line,
      }).label,
    ).toBe(startingLine);
    expect(
      resolveAgentWaitingActivityCopy({
        displayNames: ["Octo"],
        workspaceStarting: true,
        queued: true,
        runtimeLimit: { limitReached: true, blockerProjectLabel: null, blockerRuntimeLabel: null },
        computerWaitLine: line,
      }),
    ).toMatchObject({ label: expect.stringContaining("Waiting for a free hosted machine."), wraps: true });
  });
});

// The send that found the space's machine stopped read nothing for 3 s and
// then "Starting…", and every other turn read "Starting…" too. The chat now
// knows from its own machine status which word is true, before the
// controller answers the send.
describe("resolveWorkspaceStarting", () => {
  const base = {
    hostedRuntimeEnsuring: false,
    runtimeReady: true,
    activeRunStatus: null,
    turnPending: true,
  };

  it("is false on a running machine, from the send to the reply", () => {
    for (const activeRunStatus of [null, "queued", "in_progress"]) {
      expect(resolveWorkspaceStarting({ ...base, activeRunStatus }), String(activeRunStatus)).toBe(false);
    }
  });

  it("is true while a send or a queued run waits for a machine that is not up", () => {
    // The send is still on its way, or its run's record has not arrived.
    expect(resolveWorkspaceStarting({ ...base, runtimeReady: false })).toBe(true);
    expect(resolveWorkspaceStarting({ ...base, runtimeReady: false, activeRunStatus: "queued" })).toBe(true);
    // A queued run says so also for a viewer whose page sent nothing.
    expect(resolveWorkspaceStarting({ ...base, runtimeReady: false, activeRunStatus: "queued", turnPending: false })).toBe(true);
    // A start this page asked for, whatever the machine status still says.
    expect(resolveWorkspaceStarting({ ...base, hostedRuntimeEnsuring: true })).toBe(true);
  });

  it("is false once the run is at work, or when no turn waits at all", () => {
    for (const activeRunStatus of ["in_progress", "awaiting_approval"]) {
      expect(resolveWorkspaceStarting({ ...base, runtimeReady: false, activeRunStatus }), activeRunStatus).toBe(false);
    }
    expect(resolveWorkspaceStarting({ ...base, runtimeReady: false, turnPending: false })).toBe(false);
  });
});

// Desktop connects and is selected by itself. A message to Octo, which is on
// Instafy AI, goes to the space's hosted machine, and while that one started
// the row read "Thinking…": the machine the page called ready was the computer.
describe("resolveTurnRuntimeReady", () => {
  const machine = (overrides: Partial<ControllerRuntimeStatusEntry>): ControllerRuntimeStatusEntry => ({
    runtimeId: "machine",
    status: "ready",
    provider: "instafy-cloud",
    idleTtlSeconds: 300,
    createdAt: "2026-12-11T06:00:00.000Z",
    isLocal: false,
    isPreferred: false,
    health: "online",
    ...overrides,
  });
  const computer = machine({ runtimeId: "computer", provider: "self-hosted", isPrivateSelfHosted: true, isPreferred: true });
  const startingHosted = machine({ runtimeId: "hosted", status: "requested", health: "offline", isPrivateSelfHosted: false });
  const readyHosted = machine({ runtimeId: "hosted", isPrivateSelfHosted: false });
  const run = (status: RunStatus, aiAccessMode: string | null) => ({
    status,
    metadata: aiAccessMode ? { aiAccessMode } : null,
  });
  const onInstafyAi = run("queued", "managed");
  const onOwnAi = run("queued", "byoc");

  it("is false for a turn on Instafy AI while only the person's computer is up", () => {
    for (const runtimeStatuses of [[computer], [computer, startingHosted]]) {
      const runtimeReady = resolveTurnRuntimeReady({ runtimeReady: true, activeRuns: [onInstafyAi], runtimeStatuses });
      expect(runtimeReady).toBe(false);
      expect(
        resolveWorkspaceStarting({
          hostedRuntimeEnsuring: false,
          runtimeReady,
          activeRunStatus: onInstafyAi.status,
          turnPending: true,
        }),
      ).toBe(true);
    }
  });

  it("is true once a hosted machine is up, or the turn is at work", () => {
    expect(
      resolveTurnRuntimeReady({ runtimeReady: true, activeRuns: [onInstafyAi], runtimeStatuses: [computer, readyHosted] }),
    ).toBe(true);
    expect(
      resolveTurnRuntimeReady({
        runtimeReady: true,
        activeRuns: [run("in_progress", "managed")],
        runtimeStatuses: [computer, startingHosted],
      }),
    ).toBe(true);
  });

  it("leaves every other turn on the machine the chat uses", () => {
    const runtimeStatuses = [computer, startingHosted];
    for (const activeRuns of [
      // Nothing runs, or the page has no word yet on which AI does.
      [],
      [run("queued", null)],
      [onOwnAi],
      [run("queued", "claude-code")],
      // A message to two agents, one of them on the person's own AI.
      [onInstafyAi, onOwnAi],
    ]) {
      expect(resolveTurnRuntimeReady({ runtimeReady: true, activeRuns, runtimeStatuses })).toBe(true);
      expect(resolveTurnRuntimeReady({ runtimeReady: false, activeRuns, runtimeStatuses })).toBe(false);
    }
  });
});

describe("resolveAgentWaitingActivityCopy runtime slot wall", () => {
  it("names the blocking project instead of pretending to start", () => {
    const copy = resolveAgentWaitingActivityCopy({
      displayNames: ["Octo"],
      workspaceStarting: true,
      queued: true,
      runtimeLimit: {
        limitReached: true,
        blockerProjectLabel: "My other app",
        blockerRuntimeLabel: null,
      },
    });
    expect(copy.label).toBe(
      'Waiting for a free hosted machine. Stop one in "My other app" and this message sends. It waits up to 30 minutes.',
    );
    expect(copy.label).not.toContain("Starting");
  });

  // The chat's "Waiting for a machine" card opens with the same sentence, in
  // the words the controller stores for it (RUNTIME_LIMIT_WAIT_MESSAGE).
  it("opens with the sentence of the chat's card and says machine, never runtime", () => {
    const card = resolveControllerConversationNoticeContent({
      id: "limit-wait",
      role: "assistant",
      content: "",
      timestamp: 0,
      metadata: {
        source: "controller",
        kind: "runtime_alert",
        details: { reason: "runtime_not_ready", reconnect: { status: "failed", code: "runtime_limit_reached" } },
      },
    });
    const cardOpening = card.slice(0, card.indexOf(".") + 1);
    expect(cardOpening).toBe("Waiting for a free hosted machine.");
    for (const blockerProjectLabel of ["My other app", null]) {
      const copy = resolveAgentWaitingActivityCopy({
        displayNames: ["Octo"],
        workspaceStarting: true,
        queued: true,
        runtimeLimit: { limitReached: true, blockerProjectLabel, blockerRuntimeLabel: "Hosted Runtime" },
      });
      expect(copy.label.startsWith(cardOpening)).toBe(true);
      expect(copy.label).not.toMatch(/runtime|instafy cloud|project/i);
    }
  });

  it("promises the send with the controller's give-up bound", () => {
    const copy = resolveAgentWaitingActivityCopy({
      displayNames: ["Octo"],
      workspaceStarting: false,
      queued: true,
      runtimeLimit: {
        limitReached: true,
        blockerProjectLabel: "My other app",
        blockerRuntimeLabel: null,
      },
    });
    expect(copy.label).toContain("this message sends");
    expect(copy.label).toContain("waits up to 30 minutes");
    expect(copy.ariaLabel).toBe(copy.label);
  });

  // The machine holding the slot can be in this same space, so an unnamed
  // blocker gets no place, and a machine's own name is no place to stop it in.
  it("points to Machines when the blocker's space is unnamed", () => {
    for (const blockerRuntimeLabel of [null, "Hosted Runtime"]) {
      const copy = resolveAgentWaitingActivityCopy({
        displayNames: ["Octo"],
        workspaceStarting: false,
        queued: true,
        runtimeLimit: {
          limitReached: true,
          blockerProjectLabel: null,
          blockerRuntimeLabel,
        },
      });
      expect(copy.label).toBe(
        "Waiting for a free hosted machine. Stop one in Machines and this message sends. It waits up to 30 minutes.",
      );
      expect(copy.label).not.toContain("another");
    }
  });

  it("keeps the ordinary copy when no limit is reached", () => {
    const copy = resolveAgentWaitingActivityCopy({
      displayNames: ["Octo"],
      workspaceStarting: true,
      queued: false,
      runtimeLimit: null,
    });
    expect(copy.label).toBe("Starting…");
  });
});
