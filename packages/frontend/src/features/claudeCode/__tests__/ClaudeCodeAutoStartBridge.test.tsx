// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunRecord } from "../../../types";

// docs/Local-Engine-Turns.md 11.14, D44: in Desktop, on a computer where
// Claude Code is set up, opening a space where a turn of the person's waits
// starts it on this computer, once, and only while Desktop runs nothing.
// After that it is started again only when Desktop says its runtime of the
// space exited by itself, never after a stop Desktop made.

const PROJECT_ID = "11111111-2222-4333-8444-555555555555";
const OTHER_PROJECT_ID = "22222222-2222-4333-8444-555555555555";
const USER_ID = "aaaaaaaa-2222-4333-8444-555555555555";
const TEAMMATE_ID = "bbbbbbbb-2222-4333-8444-555555555555";

const mocks = vi.hoisted(() => ({
  projectId: "",
  user: { id: "" } as { id: string } | null,
  runs: {} as Record<string, unknown>,
  showStatus: vi.fn(),
  startSpaceOnThisComputer: vi.fn(),
  canStart: true,
}));

vi.mock("../../../feature-api/runtimeBridge", () => ({ useActiveProjectId: () => mocks.projectId }));
vi.mock("../../../providers/AuthProvider", () => ({ useAuth: () => ({ user: mocks.user }) }));
vi.mock("../../../runtime/RuntimeStateProvider", () => ({ useOptionalRuntimeState: () => ({ runs: mocks.runs }) }));
vi.mock("../../../status/useStatus", () => ({ useStatus: () => ({ showStatus: mocks.showStatus }) }));
vi.mock("../../../sdk/instafy", () => ({
  controllerClient: {
    core: { resolveRequestContext: async () => ({ baseUrl: "https://controller.example.test", accessToken: "inert" }) },
  },
}));
vi.mock("../../../runtime/desktopSpaceStart", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../runtime/desktopSpaceStart")>()),
  canStartSpaceOnThisComputer: () => mocks.canStart,
  startSpaceOnThisComputer: mocks.startSpaceOnThisComputer,
}));

import {
  ClaudeCodeAutoStartBridge,
  DESKTOP_RUNTIME_EXIT_CHECK_MS,
  MAX_STARTS_AFTER_EXIT,
  isWaitingClaudeCodeTurnOf,
  runtimeThatExitedByItself,
} from "../ClaudeCodeAutoStartBridge";
import { forgetClaudeCodeDesktopRefusalForTests } from "../claudeCodeDesktop";

const STAMP = { aiAccessMode: "claude-code", claudeCode: { version: 1 } };

function run(overrides: Partial<RunRecord> = {}, metadata: Record<string, unknown> = {}): RunRecord {
  return {
    id: "run-1",
    projectId: PROJECT_ID,
    sessionId: null,
    conversationId: "conversation-1",
    promptId: null,
    runType: "prompt",
    status: "queued",
    progress: 0,
    progressStage: null,
    previewUrl: null,
    lastMessage: null,
    metadata: { ...STAMP, initiatingUserId: USER_ID, ...metadata },
    createdAt: null,
    updatedAt: null,
    ...overrides,
  } as RunRecord;
}

describe("Studio's start of a space where a Claude Code turn waits", () => {
  let container: HTMLDivElement;
  let root: Root;
  let desktopStatus: { supported: boolean; found: boolean; consented: boolean };
  let desktopRuntime: InstafyDesktopRuntimeStatus | null;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    forgetClaudeCodeDesktopRefusalForTests();
    mocks.projectId = PROJECT_ID;
    mocks.user = { id: USER_ID };
    mocks.runs = { "run-1": run() };
    mocks.canStart = true;
    mocks.showStatus.mockReset();
    mocks.startSpaceOnThisComputer.mockReset();
    mocks.startSpaceOnThisComputer.mockResolvedValue({ kind: "started", status: { running: true } });
    desktopStatus = { supported: true, found: true, consented: true };
    desktopRuntime = { running: false };
    Object.assign(window, {
      instafyDesktop: {
        invokeDesktopExtension: vi.fn(async () => desktopStatus),
        desktopRuntimeStatus: vi.fn(async () => desktopRuntime),
        startDesktopRuntime: vi.fn(),
      },
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    delete (window as { instafyDesktop?: unknown }).instafyDesktop;
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  async function render() {
    await act(async () => {
      root.render(<ClaudeCodeAutoStartBridge />);
    });
    // The checks Desktop answers, and the start.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  it("starts the open space on this computer once, as the Start action does, and says so", async () => {
    await render();
    expect(mocks.startSpaceOnThisComputer).toHaveBeenCalledExactlyOnceWith(PROJECT_ID);
    expect(mocks.showStatus).toHaveBeenCalledWith("Started this space on this computer.", "success", 3200);

    // The same visit never starts it again: not when the runs change, nor
    // after the person stopped it.
    mocks.runs = { "run-1": run(), "run-2": run({ id: "run-2" }) };
    desktopRuntime = { running: false };
    await render();
    expect(mocks.startSpaceOnThisComputer).toHaveBeenCalledTimes(1);
  });

  it("starts it again on the next visit to the space", async () => {
    await render();
    mocks.projectId = OTHER_PROJECT_ID;
    mocks.runs = {};
    await render();
    mocks.projectId = PROJECT_ID;
    mocks.runs = { "run-1": run() };
    await render();
    expect(mocks.startSpaceOnThisComputer).toHaveBeenCalledTimes(2);
  });

  it("never replaces a runtime Desktop runs, whatever its space, nor starts when Desktop can't say", async () => {
    desktopRuntime = { running: true, projectId: OTHER_PROJECT_ID };
    await render();
    desktopRuntime = null;
    mocks.projectId = OTHER_PROJECT_ID;
    mocks.runs = { "run-1": run({ projectId: OTHER_PROJECT_ID }) };
    await render();
    expect(mocks.startSpaceOnThisComputer).not.toHaveBeenCalled();
  });

  it("starts nothing where Claude Code isn't set up, or can't run", async () => {
    desktopStatus = { supported: true, found: true, consented: false };
    await render();
    desktopStatus = { supported: false, found: false, consented: false };
    mocks.projectId = OTHER_PROJECT_ID;
    mocks.runs = { "run-1": run({ projectId: OTHER_PROJECT_ID }) };
    await render();
    expect(mocks.startSpaceOnThisComputer).not.toHaveBeenCalled();
  });

  it("starts nothing outside Desktop, or in a Desktop that can't start a space", async () => {
    mocks.canStart = false;
    await render();
    expect(mocks.startSpaceOnThisComputer).not.toHaveBeenCalled();
  });

  it("starts nothing for a turn that is no waiting Claude Code turn of the person's", async () => {
    for (const runs of [
      {},
      { teammate: run({}, { initiatingUserId: TEAMMATE_ID }) },
      { taken: run({ status: "in_progress" }) },
      { unstamped: run({}, { aiAccessMode: "managed", claudeCode: undefined }) },
      { recorded: run({}, { claudeCode: { version: 2 } }) },
      { elsewhere: run({ projectId: OTHER_PROJECT_ID }) },
    ]) {
      mocks.runs = runs;
      await render();
    }
    expect(mocks.startSpaceOnThisComputer).not.toHaveBeenCalled();
  });

  describe("once the visit has decided", () => {
    const exited = (runtimeId: string): InstafyDesktopRuntimeStatus => ({
      running: false,
      projectId: PROJECT_ID,
      runtimeId,
      stoppedReason: "exited",
    });
    const runsHere = (runtimeId: string): InstafyDesktopRuntimeStatus => ({
      running: true,
      projectId: PROJECT_ID,
      runtimeId,
    });

    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    // Renders, then lets Studio ask Desktop as often as it does in that time.
    async function renderAndWait(checks = 0) {
      await act(async () => {
        root.render(<ClaudeCodeAutoStartBridge />);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(checks * DESKTOP_RUNTIME_EXIT_CHECK_MS);
      });
    }

    // The visit's own start, after which Desktop runs the space here.
    async function startedOnOpening() {
      mocks.startSpaceOnThisComputer.mockImplementationOnce(async () => {
        desktopRuntime = runsHere("runtime-1");
        return { kind: "started", status: desktopRuntime };
      });
      await renderAndWait();
      expect(mocks.startSpaceOnThisComputer).toHaveBeenCalledTimes(1);
    }

    it("starts the space again for a turn sent after its runtime exited by itself, without a reload", async () => {
      await startedOnOpening();
      // The turn ran. Later the runtime is killed, and nothing waits.
      mocks.runs = { "run-1": run({ status: "success" }) };
      await renderAndWait(2);
      desktopRuntime = exited("runtime-1");
      await renderAndWait(2);
      expect(mocks.startSpaceOnThisComputer).toHaveBeenCalledTimes(1);

      // The person's next message waits: Studio starts the space at once.
      mocks.showStatus.mockClear();
      mocks.runs = { "run-2": run({ id: "run-2" }), "run-3": run({ id: "run-3" }) };
      await renderAndWait();
      expect(mocks.startSpaceOnThisComputer).toHaveBeenCalledTimes(2);
      expect(mocks.startSpaceOnThisComputer).toHaveBeenLastCalledWith(PROJECT_ID);
      expect(mocks.showStatus).toHaveBeenCalledExactlyOnceWith("Started this space on this computer.", "success", 3200);
    });

    it("starts it again for a turn that already waits, the next time it asks Desktop", async () => {
      await startedOnOpening();
      await renderAndWait(3);
      expect(mocks.startSpaceOnThisComputer).toHaveBeenCalledTimes(1);

      desktopRuntime = exited("runtime-1");
      await renderAndWait(1);
      expect(mocks.startSpaceOnThisComputer).toHaveBeenCalledTimes(2);
    });

    it("starts nothing again after the person's Stop, or for anything but this space's runtime exiting by itself", async () => {
      await startedOnOpening();
      for (const stopped of [
        // What Desktop says after a stop it made: the person's Stop, a quit.
        { running: false },
        { running: false, projectId: PROJECT_ID, runtimeId: "runtime-1", stoppedReason: "space_deleted" },
        // A runtime of another space exited, Desktop runs another space, or it can't say.
        { ...exited("runtime-1"), projectId: OTHER_PROJECT_ID },
        { running: true, projectId: OTHER_PROJECT_ID, runtimeId: "runtime-9" },
        null,
      ] as const) {
        desktopRuntime = stopped;
        mocks.runs = {};
        await renderAndWait(2);
        mocks.runs = { "run-2": run({ id: "run-2" }) };
        await renderAndWait(2);
      }
      expect(mocks.startSpaceOnThisComputer).toHaveBeenCalledTimes(1);
    });

    it("starts the space again once the runtime Desktop already ran when the person opened it exits", async () => {
      desktopRuntime = runsHere("runtime-1");
      await renderAndWait(1);
      expect(mocks.startSpaceOnThisComputer).not.toHaveBeenCalled();

      desktopRuntime = exited("runtime-1");
      await renderAndWait(1);
      expect(mocks.startSpaceOnThisComputer).toHaveBeenCalledTimes(1);
    });

    it("starts nothing for an exit the person's own Start or Stop settled while Studio was checking", async () => {
      await startedOnOpening();
      const invoke = vi.mocked(window.instafyDesktop!.invokeDesktopExtension!);
      for (const settled of [runsHere("runtime-2"), { running: false }]) {
        desktopRuntime = exited("runtime-1");
        // Desktop answers whether Claude Code is set up only once that start or stop is done.
        invoke.mockImplementationOnce(async () => {
          desktopRuntime = settled;
          return desktopStatus;
        });
        await renderAndWait(1);
        await renderAndWait(1);
      }
      expect(mocks.startSpaceOnThisComputer).toHaveBeenCalledTimes(1);
    });

    it("answers each exit once: a start that fails says why, as Start does, and is left to the person", async () => {
      await startedOnOpening();
      mocks.showStatus.mockClear();
      mocks.startSpaceOnThisComputer.mockResolvedValue({ kind: "failed", message: "Controller is not reachable." });
      desktopRuntime = exited("runtime-1");
      await renderAndWait(6);
      // Nor does the person's next message start it for the same exit.
      mocks.runs = {};
      await renderAndWait(1);
      mocks.runs = { "run-2": run({ id: "run-2" }) };
      await renderAndWait(6);
      expect(mocks.startSpaceOnThisComputer).toHaveBeenCalledTimes(2);
      expect(mocks.showStatus).toHaveBeenCalledExactlyOnceWith(
        "Couldn't start this space on this computer: Controller is not reachable.",
        "error",
        5000,
      );
    });

    it("starts once on opening a space whose runtime had exited, also when that start fails", async () => {
      desktopRuntime = exited("runtime-0");
      mocks.startSpaceOnThisComputer.mockResolvedValue({ kind: "failed", message: "Controller is not reachable." });
      await renderAndWait(6);
      expect(mocks.startSpaceOnThisComputer).toHaveBeenCalledTimes(1);
      expect(mocks.showStatus).toHaveBeenCalledTimes(1);
    });

    it("stops starting a runtime that keeps exiting, and leaves it to the person", async () => {
      let started = 0;
      mocks.startSpaceOnThisComputer.mockImplementation(async () => {
        started += 1;
        // It comes up, and is gone again before Studio next asks.
        desktopRuntime = exited(`runtime-${started}`);
        return { kind: "started", status: runsHere(`runtime-${started}`) };
      });
      await renderAndWait(MAX_STARTS_AFTER_EXIT + 6);
      expect(mocks.startSpaceOnThisComputer).toHaveBeenCalledTimes(1 + MAX_STARTS_AFTER_EXIT);

      // The visit stays decided: the person's next message starts nothing either.
      mocks.runs = {};
      await renderAndWait(1);
      mocks.runs = { "run-2": run({ id: "run-2" }) };
      await renderAndWait(3);
      expect(mocks.startSpaceOnThisComputer).toHaveBeenCalledTimes(1 + MAX_STARTS_AFTER_EXIT);
    });

    it("starts nothing again where Claude Code was turned off since", async () => {
      await startedOnOpening();
      desktopStatus = { supported: true, found: true, consented: false };
      desktopRuntime = exited("runtime-1");
      await renderAndWait(2);
      // Turning it on again does not bring back an exit Studio already answered.
      desktopStatus = { supported: true, found: true, consented: true };
      await renderAndWait(2);
      expect(mocks.startSpaceOnThisComputer).toHaveBeenCalledTimes(1);
    });

    it("waits for Desktop's answer before it asks again, however long that takes", async () => {
      let answer: (status: InstafyDesktopRuntimeStatus) => void = () => undefined;
      vi.mocked(window.instafyDesktop!.desktopRuntimeStatus!).mockImplementationOnce(
        () => new Promise((resolve) => (answer = resolve)),
      );
      await renderAndWait(3);
      expect(mocks.startSpaceOnThisComputer).not.toHaveBeenCalled();

      answer({ running: false });
      await renderAndWait();
      expect(mocks.startSpaceOnThisComputer).toHaveBeenCalledTimes(1);
      expect(mocks.showStatus).toHaveBeenCalledTimes(1);
    });

    it("asks Desktop only while a turn of the person's waits", async () => {
      await startedOnOpening();
      const asked = vi.mocked(window.instafyDesktop!.desktopRuntimeStatus!);
      asked.mockClear();
      await renderAndWait(3);
      expect(asked).toHaveBeenCalledTimes(3);

      mocks.runs = {};
      await renderAndWait(3);
      expect(asked).toHaveBeenCalledTimes(3);
    });
  });
});

describe("runtimeThatExitedByItself", () => {
  it("names only a runtime of the space that Desktop says exited by itself", () => {
    const exited = { running: false, projectId: PROJECT_ID, runtimeId: "runtime-1", stoppedReason: "exited" } as const;
    expect(runtimeThatExitedByItself(exited, PROJECT_ID)).toBe("runtime-1");
    for (const status of [
      null,
      undefined,
      // The person's Stop, a replaced runtime, a quit, and an older Desktop.
      { running: false },
      { running: false, projectId: PROJECT_ID, runtimeId: "runtime-1" },
      { ...exited, stoppedReason: "space_deleted" },
      { ...exited, projectId: OTHER_PROJECT_ID },
      { ...exited, runtimeId: undefined },
      { ...exited, runtimeId: " " },
      { ...exited, running: true },
    ] as const) {
      expect(runtimeThatExitedByItself(status, PROJECT_ID)).toBeNull();
    }
  });
});

describe("isWaitingClaudeCodeTurnOf", () => {
  it("reads only the controller's stamp and its initiating person", () => {
    expect(isWaitingClaudeCodeTurnOf(run(), PROJECT_ID, USER_ID)).toBe(true);
    expect(isWaitingClaudeCodeTurnOf(run({ projectId: null }), PROJECT_ID, USER_ID)).toBe(true);
    expect(isWaitingClaudeCodeTurnOf(run(), PROJECT_ID, TEAMMATE_ID)).toBe(false);
    expect(isWaitingClaudeCodeTurnOf(run({ metadata: null }), PROJECT_ID, USER_ID)).toBe(false);
    expect(isWaitingClaudeCodeTurnOf(run({}, { initiatingUserId: undefined }), PROJECT_ID, USER_ID)).toBe(false);
  });
});
