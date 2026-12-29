// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ControllerRuntimeClaudeCode,
  ControllerRuntimeClaudeCodeLogin,
  ControllerRuntimeStatusEntry,
} from "../../../services/runtimeController/runtimes";
import { ClaudeCodeWaitingNote } from "../ClaudeCodeWaitingNote";
import { DESKTOP_RUNTIME_EXIT_CHECK_MS, forgetClaudeCodeDesktopRefusalForTests } from "../claudeCodeDesktop";
import { forgetClaudeCodeLogins, setClaudeCodeLogins } from "../claudeCodeLoginsStore";
import { bannedWordIn } from "./claudeCodeBannedWords";

// docs/Local-Engine-Turns.md 11.14: what a waiting Claude Code turn's row adds
// for its person, which is what makes the turn run.

const CONTROLLER_URL = "https://controller.example.test";
const PROJECT_ID = "11111111-2222-4333-8444-555555555555";
const OTHER_PROJECT_ID = "22222222-2222-4333-8444-555555555555";
const RUNTIME_ID = "99999999-8888-4777-8666-555555555555";
// Two of the person's Claude Code logins (docs/Local-Engine-Turns.md 11.19).
const WORK = "6f1c2a43-7b7e-4c51-9a0e-2d4b1f6a8c01";
const PERSONAL = "0b8e5d27-91a4-4f6c-b3d2-5e7a9c1f4e02";
const READY_LOGIN: ControllerRuntimeClaudeCodeLogin = { ready: true, reason: null, resetsAt: null, planSignIn: true, signedIn: true };
// The run's stamp, with the login its job runs on.
const RAN_ON_WORK = { aiAccessMode: "claude-code", claudeCode: { version: 1, loginId: WORK } };

type DesktopStatus = {
  supported: boolean;
  found: boolean;
  consented: boolean;
  path?: string;
  logins?: Array<{ id: string; folder: string | null }>;
};

let desktopStatus: DesktopStatus;
let desktopRuntime: { running: boolean; projectId?: string; runtimeId?: string };

/** A runtime of the person's as the controller lists it: up, unless `listed` says otherwise. */
function entry(
  claudeCode: Partial<ControllerRuntimeClaudeCode> | null,
  listed: Partial<ControllerRuntimeStatusEntry> = {},
): ControllerRuntimeStatusEntry {
  return {
    runtimeId: RUNTIME_ID,
    status: "ready",
    health: "online",
    claudeCode: claudeCode
      ? { ready: true, reason: null, cli: "2.1.325", verified: true, logins: { [WORK]: READY_LOGIN }, ...claudeCode }
      : null,
    ...listed,
  } as ControllerRuntimeStatusEntry;
}

// Another runtime of theirs, stopped: it stays listed with what it last
// attested, and Desktop leaves one behind whenever it replaces its runtime (4.4).
const STOPPED: Partial<ControllerRuntimeStatusEntry> = {
  runtimeId: "88888888-8888-4777-8666-555555555555",
  status: "stopped",
  health: "offline",
};

describe("the note under a waiting Claude Code turn", () => {
  let container: HTMLDivElement;
  let root: Root;
  let startOnThisComputer: ReturnType<typeof vi.fn<() => void>>;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    forgetClaudeCodeDesktopRefusalForTests();
    desktopStatus = {
      supported: true,
      found: true,
      consented: true,
      path: "/opt/homebrew/bin/claude",
      logins: [{ id: WORK, folder: null }],
    };
    desktopRuntime = { running: false };
    startOnThisComputer = vi.fn<() => void>();
    Object.assign(window, {
      instafyDesktop: {
        invokeDesktopExtension: vi.fn(async () => desktopStatus),
        desktopRuntimeStatus: async () => desktopRuntime,
      },
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    forgetClaudeCodeLogins();
    delete (window as { instafyDesktop?: unknown }).instafyDesktop;
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  async function render({
    runtimes = [],
    start = startOnThisComputer,
    starting = false,
    runMetadata = RAN_ON_WORK,
  }: {
    runtimes?: ControllerRuntimeStatusEntry[];
    start?: (() => void) | null;
    starting?: boolean;
    runMetadata?: Record<string, unknown> | null;
  } = {}) {
    await act(async () => {
      root.render(
        <ClaudeCodeWaitingNote
          projectId={PROJECT_ID}
          runtimes={runtimes}
          startOnThisComputer={start}
          starting={starting}
          resolveControllerUrl={async () => CONTROLLER_URL}
          runMetadata={runMetadata}
        />,
      );
    });
  }

  const note = () => container.querySelector('[data-testid="claude-code-waiting-note"]')?.textContent ?? null;
  const startButton = () => container.querySelector<HTMLButtonElement>('[data-testid="claude-code-waiting-start"]');

  it("in Desktop, where Claude Code is set up and this space isn't running here, offers to start it", async () => {
    await render();
    expect(note()).toContain("Start this space on this computer to run it.");
    expect(startButton()?.textContent).toBe("Start");
    await act(async () => startButton()?.click());
    expect(startOnThisComputer).toHaveBeenCalledTimes(1);
  });

  it("offers Start also when Desktop runs another space, which Desktop asks about before it replaces it", async () => {
    desktopRuntime = { running: true, projectId: OTHER_PROJECT_ID, runtimeId: "other-runtime" };
    await render();
    expect(note()).toContain("Start this space on this computer to run it.");
    expect(startButton()).not.toBeNull();
  });

  // A new person's first message starts their space by itself (D44): the note
  // asked them to press Start for as long as that took.
  it("says the space is starting, with nothing to press, until it is up on this computer", async () => {
    await render({ starting: true });
    expect(note()).toBe("Starting this space on this computer…");
    expect(startButton()).toBeNull();

    // Desktop has started it; it comes up in the space's list a little later.
    desktopRuntime = { running: true, projectId: PROJECT_ID, runtimeId: RUNTIME_ID };
    await render({ starting: false, runtimes: [] });
    expect(note()).toBe("Starting this space on this computer…");
    await render({ runtimes: [entry(null)] });
    expect(container.innerHTML).toBe("");
  });

  it("offers Start again when the space exits before it is up", async () => {
    vi.useFakeTimers();
    try {
      desktopRuntime = { running: true, projectId: PROJECT_ID, runtimeId: RUNTIME_ID };
      await render();
      expect(note()).toBe("Starting this space on this computer…");
      desktopRuntime = { running: false };
      await act(async () => {
        await vi.advanceTimersByTimeAsync(DESKTOP_RUNTIME_EXIT_CHECK_MS);
      });
      expect(note()).toContain("Start this space on this computer to run it.");
      expect(startButton()).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("offers Start again after a start that failed", async () => {
    await render({ starting: true });
    await render({ starting: false });
    expect(note()).toContain("Start this space on this computer to run it.");
    expect(startButton()).not.toBeNull();
  });

  it("says where to set Claude Code up when this computer hasn't been", async () => {
    desktopStatus = { supported: true, found: false, consented: false };
    await render();
    expect(note()).toBe("Set up Claude Code on this computer in Your AI to run it here.");
    expect(startButton()).toBeNull();
  });

  it("outside Desktop, or on a Desktop that can't run it, says what runs it", async () => {
    delete (window as { instafyDesktop?: unknown }).instafyDesktop;
    await render({ start: null });
    expect(note()).toBe("It runs when Instafy Desktop on your Mac runs this space.");

    Object.assign(window, {
      instafyDesktop: {
        invokeDesktopExtension: vi.fn(async () => ({ supported: false, found: false, consented: false })),
        desktopRuntimeStatus: async () => desktopRuntime,
      },
    });
    await act(async () => root.unmount());
    root = createRoot(container);
    await render();
    expect(note()).toBe("It runs when Instafy Desktop on your Mac runs this space.");
  });

  it("says nothing more while this computer runs the space and its Claude Code is ready, or still reporting", async () => {
    desktopRuntime = { running: true, projectId: PROJECT_ID, runtimeId: RUNTIME_ID };
    await render({ runtimes: [entry({})] });
    expect(container.innerHTML).toBe("");
    await render({ runtimes: [entry(null)] });
    expect(container.innerHTML).toBe("");
  });

  it("offers Start again once this computer no longer runs the space, as after its runtime stopped or exited", async () => {
    desktopRuntime = { running: true, projectId: PROJECT_ID, runtimeId: RUNTIME_ID };
    await render({ runtimes: [entry({})] });
    expect(container.innerHTML).toBe("");

    // Desktop tells Studio nothing when its runtime stops: the space's list
    // of machines, where that runtime stays, now says it is off.
    desktopRuntime = { running: false };
    await render({ runtimes: [{ ...entry(null), status: "stopped" }] });
    expect(note()).toContain("Start this space on this computer to run it.");
    expect(startButton()?.textContent).toBe("Start");
  });

  it("says what keeps this computer's Claude Code from taking it", async () => {
    desktopRuntime = { running: true, projectId: PROJECT_ID, runtimeId: RUNTIME_ID };
    await render({ runtimes: [entry({ ready: false, reason: "binary_missing" })] });
    expect(note()).toBe("Instafy Desktop can't find Claude Code on this computer. Set it up again in Your AI.");
  });

  it("leaves a plan's limit to the line, which says when it resets", async () => {
    const resetsAt = new Date(Date.now() + 60 * 60_000).toISOString();
    const held = { ...READY_LOGIN, ready: false, reason: "plan_limit" as const, resetsAt };
    await render({ runtimes: [entry({ logins: { [WORK]: held } })] });
    expect(container.innerHTML).toBe("");
    // As the line does, the note reads the turn's own login: another one held
    // isn't what this turn waits for.
    await render({ runtimes: [entry({ logins: { [WORK]: READY_LOGIN, [PERSONAL]: held } })] });
    expect(note()).toContain("Start this space on this computer to run it.");
  });

  it("leaves the limit to the line also beside a stopped runtime that last said the login was ready", async () => {
    const resetsAt = new Date(Date.now() + 60 * 60_000).toISOString();
    const held = { ...READY_LOGIN, ready: false, reason: "plan_limit" as const, resetsAt };
    // This computer runs the space and holds the login. The runtime it
    // replaced, last heard from before the limit, takes no turn.
    desktopRuntime = { running: true, projectId: PROJECT_ID, runtimeId: RUNTIME_ID };
    await render({ runtimes: [entry({ logins: { [WORK]: held } }), entry({}, STOPPED)] });
    expect(container.innerHTML).toBe("");
  });

  it("says what makes the turn run when only a stopped runtime last held its login for a limit", async () => {
    const resetsAt = new Date(Date.now() + 60 * 60_000).toISOString();
    const held = { ...READY_LOGIN, ready: false, reason: "plan_limit" as const, resetsAt };
    // No computer runs the space, and a restart forgets the hold (11.11).
    await render({ runtimes: [entry({ logins: { [WORK]: held } }, STOPPED)] });
    expect(note()).toContain("Start this space on this computer to run it.");
    expect(startButton()).not.toBeNull();
  });

  // 11.20: the controller holds the login on every computer, also one that has
  // it ready since Instafy Desktop restarted: starting or running the space
  // here runs nothing before the reset, which the line names.
  it("leaves a limit the controller recorded to the line, wherever the space runs", async () => {
    const limited = (limitResetsAt?: string) =>
      setClaudeCodeLogins([
        { id: WORK, label: "Work", createdAt: "2026-11-01T09:00:00Z", ...(limitResetsAt ? { limitResetsAt } : {}) },
      ]);
    const ahead = new Date(Date.now() + 60 * 60_000).toISOString();
    limited(ahead);
    // Desktop doesn't run the space, runs it here with the login ready, or is on another computer.
    await render({ runtimes: [entry({})] });
    expect(container.innerHTML).toBe("");
    desktopRuntime = { running: true, projectId: PROJECT_ID, runtimeId: RUNTIME_ID };
    await render({ runtimes: [entry({})], starting: true });
    expect(container.innerHTML).toBe("");
    delete (window as { instafyDesktop?: unknown }).instafyDesktop;
    await act(async () => root.unmount());
    root = createRoot(container);
    await render({ runtimes: [entry({})], start: null });
    expect(container.innerHTML).toBe("");

    // The note comes back by itself once the list says the login has room.
    await act(async () => limited());
    expect(note()).toBe("It runs when Instafy Desktop on your Mac runs this space.");
    // Another login's limit is not this turn's.
    await act(async () =>
      setClaudeCodeLogins([
        { id: WORK, label: "Work", createdAt: "2026-11-01T09:00:00Z" },
        { id: PERSONAL, label: "Personal", createdAt: "2026-11-02T09:00:00Z", limitResetsAt: ahead },
      ]),
    );
    expect(note()).toBe("It runs when Instafy Desktop on your Mac runs this space.");
  });

  // 11.19: a computer runs a turn only on a login set up there.
  it("says the turn's login isn't set up here, rather than offering a start that wouldn't run it", async () => {
    desktopStatus = { ...desktopStatus, logins: [{ id: PERSONAL, folder: "/home/sam/.claude-personal" }] };
    await render();
    expect(note()).toBe(
      "The Claude Code login this turn runs on isn't set up on this computer. Set it up in Your AI to run it here.",
    );
    expect(startButton()).toBeNull();
    // A stamp without a login says nothing of one.
    await render({ runMetadata: { aiAccessMode: "claude-code", claudeCode: { version: 1 } } });
    expect(note()).toContain("Start this space on this computer to run it.");
  });

  it("says what keeps the turn's login on this computer from taking it", async () => {
    desktopRuntime = { running: true, projectId: PROJECT_ID, runtimeId: RUNTIME_ID };
    const unsafe = { ...READY_LOGIN, ready: false, reason: "binary_unsafe" as const };
    await render({ runtimes: [entry({ logins: { [WORK]: unsafe, [PERSONAL]: READY_LOGIN } })] });
    expect(note()).toContain("Instafy Desktop won't start this copy of Claude Code");
    // Another login's trouble is not this turn's.
    await render({ runtimes: [entry({ logins: { [WORK]: READY_LOGIN, [PERSONAL]: unsafe } })] });
    expect(container.innerHTML).toBe("");
  });

  it("never uses a word the banned-word fixture lists", async () => {
    for (const status of [
      { supported: true, found: true, consented: true },
      { supported: true, found: false, consented: false },
      { supported: false, found: false, consented: false },
    ]) {
      desktopStatus = status;
      await act(async () => root.unmount());
      root = createRoot(container);
      await render();
      expect(bannedWordIn(container.textContent ?? ""), container.textContent ?? "").toBeNull();
    }
  });
});
