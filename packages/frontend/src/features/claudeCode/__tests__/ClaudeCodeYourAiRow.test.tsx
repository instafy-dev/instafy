// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ControllerRuntimeClaudeCode,
  ControllerRuntimeClaudeCodeLogin,
  FetchRuntimeStatusResult,
} from "../../../services/runtimeController/runtimes";
import {
  CLAUDE_CODE_FIRST_USE_NOTE_STORAGE_KEY,
  CLAUDE_CODE_SETTLE_DELAYS_MS,
  ClaudeCodeYourAiRow,
} from "../ClaudeCodeYourAiRow";
import { CLAUDE_CODE_COPY } from "../claudeCodeCopy";
import { forgetClaudeCodeDesktopRefusalForTests } from "../claudeCodeDesktop";
import { claudeCodeLoginsSnapshot, setClaudeCodeLoginsLoaderForTests } from "../claudeCodeLoginsStore";
import { formatUsageLimitResetTime } from "../../../conversations/usageLimitReset";
import { describeDesktopSpaceStartOutcome } from "../../../runtime/desktopSpaceStart";
import { bannedWordIn } from "./claudeCodeBannedWords";

// The person's logins, as GET/POST/PATCH/DELETE /me/claude-code-logins
// answer (docs/Local-Engine-Turns.md 11.19). Nothing reaches a controller.
const loginsClient = vi.hoisted(() => ({
  listClaudeCodeLogins: vi.fn(),
  createClaudeCodeLogin: vi.fn(),
  renameClaudeCodeLogin: vi.fn(),
  deleteClaudeCodeLogin: vi.fn(),
  clearClaudeCodeLoginLimit: vi.fn(),
}));
vi.mock("../../../services/runtimeController/claudeCodeLogins", () => ({
  ...loginsClient,
  normalizeClaudeCodeLoginLabel: (value: unknown) => {
    const label = typeof value === "string" ? value.trim() : "";
    return label.length >= 1 && label.length <= 60 && !/\p{Cc}/u.test(label) ? label : null;
  },
}));
vi.mock("../claudeCodeLoginsViewer", () => ({ watchClaudeCodeLoginsViewer: () => {} }));

// Start on the row starts a space as every other Start does
// (runtime/desktopSpaceStart.ts): only the start itself is replaced, and how
// its outcome reads stays that module's own. Nothing reaches Desktop or a controller.
const spaceStart = vi.hoisted(() => ({ startSpaceOnThisComputer: vi.fn(), showStatus: vi.fn() }));
vi.mock("../../../runtime/desktopSpaceStart", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../runtime/desktopSpaceStart")>()),
  startSpaceOnThisComputer: spaceStart.startSpaceOnThisComputer,
}));
vi.mock("../../../sdk/instafy", () => ({
  controllerClient: {
    core: { resolveRequestContext: async () => ({ baseUrl: "https://controller.example.test", accessToken: "inert" }) },
  },
}));
vi.mock("../../../status/useStatus", () => ({ useStatus: () => ({ showStatus: spaceStart.showStatus }) }));

const CONTROLLER_URL = "https://controller.example.test";
const PROJECT_ID = "11111111-2222-4333-8444-555555555555";
const RUNTIME_ID = "99999999-8888-4777-8666-555555555555";
const CLAUDE = "/opt/homebrew/bin/claude";
const NATIVE_CLAUDE = "/home/sam/.local/bin/claude";
const NOT_MADE =
  "Error invoking remote method 'instafy:desktopExtensionInvoke': DesktopExtensionChangeNotMadeError: Instafy is still working on this computer, so that change was not made.";

// The person's first login, set up here in Claude Code's usual folder.
const LOGIN = "6f1c2a43-7b7e-4c51-9a0e-2d4b1f6a8c01";
const WORK = "0b8e5d27-91a4-4f6c-b3d2-5e7a9c1f4e02";
const ELSEWHERE = "3c9d1e58-2a7b-4f60-8c1d-9e2f3a4b5c03";
const WORK_FOLDER = "/home/sam/.claude-work";
const FIRST = { id: LOGIN, label: "Claude Code", createdAt: "2026-11-01T09:00:00Z" };

type DesktopLogin = { id: string; folder: string | null; problem?: string };

type DesktopStatus = {
  supported: boolean;
  found: boolean;
  consented: boolean;
  path?: string;
  problem?: string;
  candidatePath?: string;
  candidateProblem?: string;
  shellSetting?: string;
  logins?: DesktopLogin[];
};

const SIGNED_IN: ControllerRuntimeClaudeCodeLogin = {
  ready: true,
  reason: null,
  resetsAt: null,
  planSignIn: true,
  signedIn: true,
};

/** This computer's runtime: the program ready, and the first login ready and signed in. */
const READY: ControllerRuntimeClaudeCode = {
  ready: true,
  reason: null,
  cli: "2.1.320",
  verified: true,
  logins: { [LOGIN]: SIGNED_IN },
};

/** The capability with the first login's entry changed. */
function withLogin(overrides: Partial<ControllerRuntimeClaudeCodeLogin>): ControllerRuntimeClaudeCode {
  return { ...READY, logins: { [LOGIN]: { ...SIGNED_IN, ...overrides } } };
}

/** Desktop on, with the first login in the usual folder. */
const ON: DesktopStatus = { supported: true, found: true, consented: true, path: CLAUDE, logins: [{ id: LOGIN, folder: null }] };

let desktopStatus: DesktopStatus;
let desktopRuntime: { running: boolean; projectId?: string; runtimeId?: string };
let invokeDesktopExtension: ReturnType<typeof vi.fn>;
let fetchRuntimeStatus: ReturnType<typeof vi.fn>;
/** The person's logins as the controller lists them, oldest first. */
let personLogins: Array<{ id: string; label: string; createdAt: string; limitResetsAt?: string }>;

function statusAnswer(
  claudeCode: ControllerRuntimeClaudeCode | null,
  { lane = true, listed = true }: { lane?: boolean; listed?: boolean } = {},
): FetchRuntimeStatusResult {
  return {
    runtimes: listed ? [{ runtimeId: RUNTIME_ID, status: "online", claudeCode } as never] : [],
    preferredRuntimeId: null,
    ...(lane ? { claudeCodeLane: true as const } : {}),
  };
}

describe("Claude Code in Your AI", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    // jsdom has no CSS.escape, which the folder choice's list box uses.
    vi.stubGlobal("CSS", { escape: (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, "\\$&") });
    forgetClaudeCodeDesktopRefusalForTests();
    setClaudeCodeLoginsLoaderForTests(null);
    window.localStorage.clear();
    personLogins = [FIRST];
    loginsClient.listClaudeCodeLogins.mockReset().mockImplementation(async () => ({ success: true, logins: [...personLogins] }));
    loginsClient.createClaudeCodeLogin.mockReset().mockImplementation(async (label: string) => {
      const login = { id: personLogins.length === 0 ? LOGIN : WORK, label, createdAt: "2026-11-22T10:00:00Z" };
      personLogins = [...personLogins, login];
      return { success: true, login };
    });
    loginsClient.renameClaudeCodeLogin.mockReset().mockImplementation(async (id: string, label: string) => {
      personLogins = personLogins.map((login) => (login.id === id ? { ...login, label } : login));
      return { success: true, login: personLogins.find((login) => login.id === id) };
    });
    loginsClient.deleteClaudeCodeLogin.mockReset().mockImplementation(async (id: string) => {
      personLogins = personLogins.filter((login) => login.id !== id);
      return { success: true };
    });
    loginsClient.clearClaudeCodeLoginLimit.mockReset().mockImplementation(async (id: string) => {
      personLogins = personLogins.map((login) => (login.id === id ? { ...login, limitResetsAt: undefined } : login));
      return { success: true, login: personLogins.find((login) => login.id === id) };
    });
    spaceStart.startSpaceOnThisComputer.mockReset();
    spaceStart.showStatus.mockReset();
    desktopStatus = ON;
    desktopRuntime = { running: true, projectId: PROJECT_ID, runtimeId: RUNTIME_ID };
    invokeDesktopExtension = vi.fn(async (options: { method: string }) => {
      if (options.method === "status") {
        return desktopStatus;
      }
      throw new Error(`unexpected ${options.method}`);
    });
    fetchRuntimeStatus = vi.fn(async () => statusAnswer(READY));
    Object.assign(window, {
      instafyDesktop: { invokeDesktopExtension, desktopRuntimeStatus: async () => desktopRuntime },
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    delete (window as { instafyDesktop?: unknown }).instafyDesktop;
    delete (window as { __INSTAFY_ACTIVE_PROJECT_ID__?: unknown }).__INSTAFY_ACTIVE_PROJECT_ID__;
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  // Each render mounts the row anew: it reads Desktop and the controller when
  // it mounts, and again when the window gets focus.
  async function render(
    renderLoginAgents?: React.ComponentProps<typeof ClaudeCodeYourAiRow>["renderLoginAgents"],
    onSignInsChanged?: () => void,
  ) {
    await act(async () => root.unmount());
    root = createRoot(container);
    await act(async () => {
      root.render(
        <ClaudeCodeYourAiRow
          renderLoginAgents={renderLoginAgents}
          onSignInsChanged={onSignInsChanged}
          fetchRuntimeStatus={fetchRuntimeStatus as never}
          resolveControllerUrl={async () => CONTROLLER_URL}
        />,
      );
    });
  }

  const text = (testId: string) => container.querySelector(`[data-testid="${testId}"]`)?.textContent ?? null;
  const button = (testId: string) => container.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);

  async function press(testId: string) {
    await act(async () => {
      button(testId)?.click();
    });
  }

  async function type(testId: string, value: string) {
    const input = container.querySelector<HTMLInputElement>(`[data-testid="${testId}"]`);
    expect(input, testId).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
      input?.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  async function choose(testId: string, label: string) {
    await press(testId);
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent === label);
    expect(option, label).toBeDefined();
    await act(async () => option?.click());
  }

  const desktopCalls = (method: string) =>
    invokeDesktopExtension.mock.calls.map(([request]) => request).filter((request) => request.method === method);
  const login = (id: string, part?: string) => text(`credentials-claude-code-login-${id}${part ? `-${part}` : ""}`);

  it("refreshes agent routing when logins appear or disappear, skipping the initial read and renames", async () => {
    const changed = vi.fn();
    const refresh = () => act(async () => { window.dispatchEvent(new Event("focus")); });
    personLogins = [];
    await render(undefined, changed);
    expect(changed).not.toHaveBeenCalled();
    personLogins = [FIRST];
    await refresh();
    expect(changed).toHaveBeenCalledTimes(1);
    personLogins = [{ ...FIRST, label: "Renamed" }];
    await refresh();
    expect(changed).toHaveBeenCalledTimes(1);
    personLogins = [];
    await refresh();
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it("offers the exact signed-in login's agents only from an enabled row", async () => {
    const renderAgents = vi.fn(() => <span data-testid="agent-links">New agent</span>);
    desktopStatus = ON;
    await render(renderAgents);
    expect(renderAgents).toHaveBeenCalledWith(expect.objectContaining({ id: LOGIN }), { claudeCodeLoginId: LOGIN });
    expect(container.querySelector('[data-testid="agent-links"]')?.closest("details")).toBeNull();
    desktopStatus = { ...ON, consented: false };
    await render(renderAgents);
    expect(text("agent-links")).toBeNull();
  });

  it("shows only in Desktop, where it is supported, for a person the lane covers", async () => {
    delete (window as { instafyDesktop?: unknown }).instafyDesktop;
    await render();
    expect(container.innerHTML).toBe("");
    expect(fetchRuntimeStatus).not.toHaveBeenCalled();

    Object.assign(window, { instafyDesktop: { invokeDesktopExtension, desktopRuntimeStatus: async () => desktopRuntime } });
    desktopStatus = { supported: false, found: false, consented: false };
    await render();
    expect(container.innerHTML).toBe("");

    desktopStatus = ON;
    fetchRuntimeStatus.mockResolvedValue(statusAnswer(READY, { lane: false }));
    await render();
    expect(container.innerHTML).toBe("");
    // Nobody the lane doesn't cover has logins to list.
    expect(loginsClient.listClaudeCodeLogins).not.toHaveBeenCalled();

    fetchRuntimeStatus.mockResolvedValue(statusAnswer(READY));
    await render();
    expect(text("credentials-claude-code-row")).toContain("Claude Code on this computer");
    // Desktop is asked about the controller Studio talks to; the controller about this computer's space.
    expect(invokeDesktopExtension).toHaveBeenCalledWith(
      expect.objectContaining({ extensionId: "claude-code", method: "status", controllerUrl: CONTROLLER_URL }),
    );
    expect(fetchRuntimeStatus).toHaveBeenCalledWith(expect.objectContaining({ projectId: PROJECT_ID }));
  });

  it("is never a connection to make the default, and promises nothing about price", async () => {
    await render();
    const row = text("credentials-claude-code-row") ?? "";
    expect(row).not.toMatch(/default/i);
    expect(row).not.toMatch(/\bincluded\b/i);
    expect(row).toContain("Anthropic's current terms");
    expect(bannedWordIn(row)).toBeNull();
  });

  it("names the plan only when this computer's runtime found a Claude plan sign-in", async () => {
    await render();
    expect(text("credentials-claude-code-sign-in")).toBe("Runs on your own Claude plan, under Anthropic's current terms.");
    fetchRuntimeStatus.mockResolvedValue(statusAnswer(withLogin({ planSignIn: false })));
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(text("credentials-claude-code-sign-in")).toBe(
      "Uses your own Claude Code sign-in, under Anthropic's current terms.",
    );
  });

  it("says where Claude Code was found and whether this computer can take a turn, with a remedy when not", async () => {
    await render();
    expect(text("credentials-claude-code-path")).toBe(`Found at ${CLAUDE}`);
    expect(text("credentials-claude-code-status")).toBe("Ready on this computer.");

    fetchRuntimeStatus.mockResolvedValue(statusAnswer({ ...READY, ready: false, reason: "unsupported_version" }));
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(text("credentials-claude-code-status")).toBe(
      "This version of Claude Code can't take turns from Instafy. Update Claude Code.",
    );

    fetchRuntimeStatus.mockResolvedValue(statusAnswer(null));
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(text("credentials-claude-code-status")).toBe(
      "Claude Code isn't ready on this computer yet. It's checked again when this space starts.",
    );
  });

  // docs/Local-Engine-Turns.md 11.20: the controller holds a login at its
  // limit on every computer. This one forgets its own hold when Instafy
  // Desktop restarts, and another of the person's never had it.
  it("says a login is at its plan's limit while the controller holds it, also where this computer has it ready", async () => {
    const at = Date.now() + 2 * 60 * 60_000;
    const until = (resetsAt: number) =>
      `Reached its Claude plan's limit. Ready again at ${formatUsageLimitResetTime(resetsAt)}.`;
    personLogins = [{ ...FIRST, limitResetsAt: new Date(at).toISOString() }];
    await render();
    expect(text("credentials-claude-code-status")).toBe(until(at));
    expect(login(LOGIN, "status")).toBe(until(at));

    // This computer holds it too, for longer: no turn runs on it here before then.
    const later = at + 30 * 60_000;
    fetchRuntimeStatus.mockResolvedValue(
      statusAnswer(withLogin({ ready: false, reason: "plan_limit", resetsAt: new Date(later).toISOString() })),
    );
    const focus = () => act(async () => { window.dispatchEvent(new Event("focus")); });
    await focus();
    expect(text("credentials-claude-code-status")).toBe(until(later));

    // What the person has to do first comes first: sign in, or fix the folder.
    fetchRuntimeStatus.mockResolvedValue(statusAnswer(withLogin({ signedIn: false })));
    await focus();
    expect(text("credentials-claude-code-status")).toBe(
      "Not signed in yet. In a terminal, run claude and sign in with /login.",
    );
    fetchRuntimeStatus.mockResolvedValue(statusAnswer(withLogin({ ready: false, reason: "binary_unsafe" })));
    await focus();
    expect(login(LOGIN, "status")).toContain("Instafy Desktop can't use this folder.");

    // Where this computer can say nothing of the login, the limit still holds it.
    desktopRuntime = { running: false };
    Object.assign(window, { __INSTAFY_ACTIVE_PROJECT_ID__: PROJECT_ID });
    fetchRuntimeStatus.mockResolvedValue(statusAnswer(null, { listed: false }));
    await focus();
    expect(text("credentials-claude-code-status")).toBe("Start this space on this computer to check it here.");
    expect(login(LOGIN, "status")).toBe(until(at));

    // Reset, or listed by an older controller, it reads as this computer says.
    desktopRuntime = { running: true, projectId: PROJECT_ID, runtimeId: RUNTIME_ID };
    fetchRuntimeStatus.mockResolvedValue(statusAnswer(READY));
    personLogins = [{ ...FIRST, limitResetsAt: new Date(Date.now() - 1_000).toISOString() }];
    await focus();
    expect(login(LOGIN, "status")).toBe("Ready.");
    personLogins = [FIRST];
    await focus();
    expect(text("credentials-claude-code-status")).toBe("Ready on this computer.");
  });

  it("asks to start the open space here when this computer runs none", async () => {
    desktopRuntime = { running: false };
    Object.assign(window, { __INSTAFY_ACTIVE_PROJECT_ID__: PROJECT_ID });
    fetchRuntimeStatus.mockResolvedValue(statusAnswer(null, { listed: false }));
    await render();
    expect(text("credentials-claude-code-status")).toBe("Start this space on this computer to check it here.");
  });

  it("finds Claude Code, then turns it on through Desktop's own consent dialog", async () => {
    desktopStatus = { supported: true, found: false, consented: false };
    personLogins = [];
    invokeDesktopExtension.mockImplementation(async (options: { method: string; controllerUrl?: string }) => {
      if (options.method === "status") return desktopStatus;
      if (options.method === "detect") return { supported: true, found: true, consented: false, path: CLAUDE };
      if (options.method === "enable") return { supported: true, found: true, consented: true, path: CLAUDE };
      throw new Error("unexpected");
    });
    await render();
    // Nothing was looked for yet, which is not the same as nothing found.
    expect(text("credentials-claude-code-path")).toBe("Not looked for yet");

    // Find under Manage still finds it by itself, and asks nothing.
    await press("credentials-claude-code-detect");
    expect(desktopCalls("enable")).toEqual([]);
    expect(loginsClient.createClaudeCodeLogin).not.toHaveBeenCalled();
    expect(invokeDesktopExtension).toHaveBeenCalledWith(
      expect.objectContaining({ extensionId: "claude-code", method: "detect", controllerUrl: CONTROLLER_URL }),
    );
    expect(text("credentials-claude-code-path")).toBe(`Found at ${CLAUDE}`);
    expect(text("credentials-claude-code-status")).toBe(
      "Claude Code found. Allow your agents to use it here.",
    );
    expect(button("credentials-claude-code-enable")?.textContent).toBe("Use Claude Code on this computer");
    expect(button("credentials-claude-code-enable")?.disabled).toBe(false);

    invokeDesktopExtension.mockImplementation(async (options: { method: string; payload?: { loginId?: string } }) => {
      if (options.method === "status") return desktopStatus;
      if (options.method === "enable") {
        desktopStatus = { ...ON, logins: [{ id: options.payload?.loginId ?? "", folder: null }] };
        return desktopStatus;
      }
      throw new Error("unexpected");
    });
    await press("credentials-claude-code-enable");
    // docs/Local-Engine-Turns.md 11.19: a login named "Claude Code" first,
    // then Desktop's dialog for that login, by its id and name only.
    expect(loginsClient.createClaudeCodeLogin).toHaveBeenCalledWith("Claude Code");
    expect(desktopCalls("enable")).toEqual([
      expect.objectContaining({ extensionId: "claude-code", payload: { loginId: LOGIN, label: "Claude Code" } }),
    ]);
    expect(loginsClient.deleteClaudeCodeLogin).not.toHaveBeenCalled();
    expect(text("credentials-claude-code-status")).toBe("Ready on this computer.");
    expect(button("credentials-claude-code-disable")?.textContent).toBe("Turn off");
    expect(login(LOGIN, "label")).toBe("Claude Code");
    expect(login(LOGIN, "folder")).toBe("Claude Code's usual folder");
    expect(login(LOGIN, "status")).toBe("Ready.");
  });

  // docs/Settings-UI.md (Your AI): a first-time person sets it up with one
  // press. Desktop looks for claude only when the person asks
  // (docs/Local-Engine-Turns.md 4.1), so before that nothing is "not found".
  describe("setting it up for the first time", () => {
    /** Desktop before any Find or Locate: no copy to offer, and no reason to give. */
    const NEVER_LOOKED: DesktopStatus = { supported: true, found: false, consented: false };
    const FOUND: DesktopStatus = { supported: true, found: true, consented: false, path: CLAUDE };
    const USE = "credentials-claude-code-enable";
    const STATUS = "credentials-claude-code-status";
    const HINT = "credentials-claude-code-manage-hint";
    const methods = () => invokeDesktopExtension.mock.calls.map(([request]) => request.method);

    /** Desktop answering Find with `found`, and the consent dialog as OK or Cancel. */
    function desktopFinds(found: DesktopStatus, { cancel = false }: { cancel?: boolean } = {}) {
      invokeDesktopExtension.mockImplementation(async (options: { method: string; payload?: { loginId?: string } }) => {
        switch (options.method) {
          case "status":
            return desktopStatus;
          case "detect":
            desktopStatus = found;
            return desktopStatus;
          case "enable":
            if (!cancel) {
              desktopStatus = { ...ON, logins: [{ id: options.payload?.loginId ?? "", folder: null }] };
            }
            return desktopStatus;
          default:
            throw new Error(`unexpected ${options.method}`);
        }
      });
    }

    beforeEach(() => {
      desktopStatus = NEVER_LOOKED;
      personLogins = [];
    });

    it("says it isn't set up yet and what its button does, never that Claude Code was not found", async () => {
      await render();
      expect(text(STATUS)).toBe(
        "Not set up yet. Choose Use Claude Code on this computer to find the claude program and allow your agents to use it.",
      );
      expect(text("credentials-claude-code-path")).toBe("Not looked for yet");
      expect(text("credentials-claude-code-row")).not.toMatch(/not found|didn't find/i);
      expect(text(HINT)).toBeNull();
      expect(button(USE)?.textContent).toBe("Use Claude Code on this computer");
      expect(button(USE)?.disabled).toBe(false);
      // Nothing looks until the person asks.
      expect(methods()).toEqual(["status"]);
      expect(bannedWordIn(text("credentials-claude-code-row") ?? "")).toBeNull();

      // Turn off in a Desktop that holds no find leaves the same state.
      desktopStatus = ON;
      invokeDesktopExtension.mockImplementation(async (options: { method: string }) => {
        if (options.method === "disable") desktopStatus = NEVER_LOOKED;
        return desktopStatus;
      });
      await render();
      await press("credentials-claude-code-disable");
      expect(text(STATUS)).toContain("Not set up yet.");
      expect(button(USE)?.disabled).toBe(false);
    });

    it("looks for Claude Code on one press, as Find does, and goes straight on to Desktop's consent dialog", async () => {
      desktopFinds(FOUND);
      await render();
      await press(USE);
      // The same Find, then the same Use: nothing was made before a copy was found.
      expect(methods()).toEqual(["status", "detect", "enable"]);
      expect(desktopCalls("detect")).toEqual([
        expect.objectContaining({ extensionId: "claude-code", controllerUrl: CONTROLLER_URL }),
      ]);
      expect(desktopCalls("detect")[0]).not.toHaveProperty("payload");
      expect(loginsClient.createClaudeCodeLogin).toHaveBeenCalledExactlyOnceWith("Claude Code");
      expect(loginsClient.createClaudeCodeLogin.mock.invocationCallOrder[0]).toBeGreaterThan(
        invokeDesktopExtension.mock.invocationCallOrder[1] ?? Infinity,
      );
      // Desktop's own dialog for that login, by its id and name only (11.19).
      expect(desktopCalls("enable")).toEqual([
        expect.objectContaining({ extensionId: "claude-code", payload: { loginId: LOGIN, label: "Claude Code" } }),
      ]);
      expect(loginsClient.deleteClaudeCodeLogin).not.toHaveBeenCalled();
      expect(text("credentials-claude-code-error")).toBeNull();
      expect(text("credentials-claude-code-path")).toBe(`Found at ${CLAUDE}`);
      expect(text(STATUS)).toBe("Ready on this computer.");
      expect(login(LOGIN, "label")).toBe("Claude Code");
    });

    it("leaves a copy it found ready to use when the person cancels Desktop's dialog", async () => {
      desktopFinds(FOUND, { cancel: true });
      await render();
      await press(USE);
      expect(methods()).toEqual(["status", "detect", "enable"]);
      // The login made for the dialog was set up nowhere: it is deleted again.
      expect(loginsClient.deleteClaudeCodeLogin).toHaveBeenCalledExactlyOnceWith(LOGIN);
      expect(text("credentials-claude-code-error")).toBeNull();
      expect(text(STATUS)).toBe("Claude Code found. Allow your agents to use it here.");
      expect(text("credentials-claude-code-path")).toBe(`Found at ${CLAUDE}`);

      // The next press asks again without looking again.
      await press(USE);
      expect(methods()).toEqual(["status", "detect", "enable", "enable"]);
    });

    it("asks nothing when Find turns up nothing, and says so with where Find and Locate… are", async () => {
      desktopFinds({ supported: true, found: false, consented: false, problem: "not_found" });
      await render();
      await press(USE);
      expect(methods()).toEqual(["status", "detect"]);
      expect(loginsClient.createClaudeCodeLogin).not.toHaveBeenCalled();
      expect(text(STATUS)).toBe("Instafy Desktop didn't find Claude Code. Install it, or Locate the claude program.");
      expect(text(HINT)).toBe("Find and Locate… are under Manage.");
      expect(text("credentials-claude-code-path")).toBe("Not found");
      expect(text("credentials-claude-code-error")).toBeNull();
      expect(button("credentials-claude-code-disable")).toBeNull();
      expect(bannedWordIn(text("credentials-claude-code-row") ?? "")).toBeNull();

      // Once Claude Code is installed, the same press looks again and goes on.
      expect(button(USE)?.disabled).toBe(false);
      desktopFinds(FOUND);
      await press(USE);
      expect(methods()).toEqual(["status", "detect", "detect", "enable"]);
      expect(text(HINT)).toBeNull();
      expect(text(STATUS)).toBe("Ready on this computer.");
    });

    it("asks nothing for a copy Desktop won't use, and gives Desktop's reason for it", async () => {
      desktopFinds({ supported: true, found: false, consented: false, path: CLAUDE, problem: "writable_by_others" });
      await render();
      await press(USE);
      expect(methods()).toEqual(["status", "detect"]);
      expect(loginsClient.createClaudeCodeLogin).not.toHaveBeenCalled();
      expect(text(STATUS)).toBe(
        "Other accounts on this computer can change this file, so Instafy Desktop won't use it. Locate a copy only you can change.",
      );
      expect(text(HINT)).toBe("Find and Locate… are under Manage.");
      expect(text("credentials-claude-code-error")).toBeNull();
      // Desktop names a copy it won't use: the button waits, as it did before.
      expect(button(USE)?.disabled).toBe(true);

      // A login-shell setting Desktop can't use is named the same way (D26).
      desktopStatus = NEVER_LOOKED;
      desktopFinds({
        supported: true,
        found: false,
        consented: false,
        path: CLAUDE,
        problem: "shell_setting_unusable",
        shellSetting: "CLAUDE_CONFIG_DIR",
      });
      await render();
      await press(USE);
      expect(desktopCalls("enable")).toEqual([]);
      expect(loginsClient.createClaudeCodeLogin).not.toHaveBeenCalled();
      expect(text(STATUS)).toBe(
        "Your login shell sets CLAUDE_CONFIG_DIR to something Instafy Desktop can't use. It must be the full path of a folder that only you can change. Fix it, then choose Find.",
      );
      expect(text(HINT)).toBe("Find and Locate… are under Manage.");
      expect(button(USE)?.disabled).toBe(true);
      // Find and Locate… are there, as the line says.
      const manage = container.querySelector<HTMLDetailsElement>('[data-testid="credentials-claude-code-manage"]')!;
      expect(manage.contains(button("credentials-claude-code-detect"))).toBe(true);
      expect(manage.contains(button("credentials-claude-code-locate"))).toBe(true);
    });

    it("says what Desktop refused when it couldn't look, and asks nothing", async () => {
      invokeDesktopExtension.mockImplementation(async (options: { method: string }) => {
        if (options.method === "status") return desktopStatus;
        throw new Error(
          "Error invoking remote method 'instafy:desktopExtensionInvoke': Error: Sign in to Instafy in this window, then try again.",
        );
      });
      await render();
      await press(USE);
      expect(text("credentials-claude-code-error")).toBe("Sign in to Instafy in this window, then try again.");
      expect(desktopCalls("enable")).toEqual([]);
      expect(loginsClient.createClaudeCodeLogin).not.toHaveBeenCalled();
      expect(text(STATUS)).toContain("Not set up yet.");
    });

    it("asks nothing more of a person who left the row while it looked", async () => {
      let answerFind = null as ((status: DesktopStatus) => void) | null;
      invokeDesktopExtension.mockImplementation((options: { method: string }) => {
        if (options.method === "status") return Promise.resolve(desktopStatus);
        if (options.method === "detect") {
          return new Promise<DesktopStatus>((resolve) => {
            answerFind = resolve;
          });
        }
        return Promise.reject(new Error(`unexpected ${options.method}`));
      });
      await render();
      await press(USE);
      expect(methods()).toEqual(["status", "detect"]);

      // Your AI closes while Desktop looks, and then Desktop finds a copy.
      await act(async () => root.unmount());
      await act(async () => {
        answerFind?.(FOUND);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(methods()).toEqual(["status", "detect"]);
      expect(loginsClient.createClaudeCodeLogin).not.toHaveBeenCalled();
      root = createRoot(container);
    });

    it("goes on to the login the person already has once a copy is found, and makes no other", async () => {
      personLogins = [{ id: ELSEWHERE, label: "Laptop", createdAt: "2026-11-03T09:00:00Z" }];
      desktopFinds(FOUND);
      await render();
      await press(USE);
      expect(methods()).toEqual(["status", "detect", "enable"]);
      expect(desktopCalls("enable")).toEqual([
        expect.objectContaining({ payload: { loginId: ELSEWHERE, label: "Laptop" } }),
      ]);
      expect(loginsClient.createClaudeCodeLogin).not.toHaveBeenCalled();
      expect(text(STATUS)).not.toContain("Not set up yet.");
      expect(login(ELSEWHERE, "folder")).toBe("Claude Code's usual folder");

      // With nothing found there is no login to ask about.
      desktopStatus = NEVER_LOOKED;
      desktopFinds({ supported: true, found: false, consented: false, problem: "not_found" });
      await render();
      await press(USE);
      expect(desktopCalls("enable")).toHaveLength(1);
      expect(loginsClient.createClaudeCodeLogin).not.toHaveBeenCalled();
    });

    // Turn off removes only what this computer knows, and a new consent text
    // or another computer starts without it: the person set it up once.
    it("says it is off, not that it isn't set up yet, to a person who has a login", async () => {
      personLogins = [FIRST];
      desktopStatus = ON;
      invokeDesktopExtension.mockImplementation(async (options: { method: string }) => {
        if (options.method === "disable") desktopStatus = NEVER_LOOKED;
        return desktopStatus;
      });
      await render();
      await press("credentials-claude-code-disable");
      expect(text(STATUS)).toBe(
        "Off on this computer. Choose Use Claude Code on this computer to find the claude program and allow your agents to use it.",
      );
      expect(text("credentials-claude-code-row")).not.toMatch(/not found|didn't find/i);
      expect(button(USE)?.disabled).toBe(false);
      expect(bannedWordIn(text("credentials-claude-code-row") ?? "")).toBeNull();

      // Nor when their logins couldn't be read: they may have one.
      loginsClient.listClaudeCodeLogins.mockResolvedValue({ success: false, error: "503", code: null });
      setClaudeCodeLoginsLoaderForTests(null);
      await render();
      expect(text(STATUS)).toContain("Off on this computer.");
    });

    it("looks for Claude Code first from a login's own Set up on this computer, as from the row's button", async () => {
      personLogins = [FIRST, { id: ELSEWHERE, label: "Laptop", createdAt: "2026-11-03T09:00:00Z" }];
      const setUp = `credentials-claude-code-login-${ELSEWHERE}-set-up`;
      desktopFinds({ supported: true, found: false, consented: false, problem: "not_found" });
      await render();
      expect(button(setUp)?.disabled).toBe(false);
      await press(setUp);
      // Nothing found: nothing asked, and the row says why. Pressed again, it looks again.
      expect(methods()).toEqual(["status", "detect"]);
      expect(text(STATUS)).toBe("Instafy Desktop didn't find Claude Code. Install it, or Locate the claude program.");
      expect(button(setUp)?.disabled).toBe(false);

      desktopFinds(FOUND);
      await press(setUp);
      expect(methods()).toEqual(["status", "detect", "detect", "enable"]);
      // The login whose button it is, and no other.
      expect(desktopCalls("enable")).toEqual([
        expect.objectContaining({ payload: { loginId: ELSEWHERE, label: "Laptop" } }),
      ]);
      expect(loginsClient.createClaudeCodeLogin).not.toHaveBeenCalled();
      expect(login(ELSEWHERE, "folder")).toBe("Claude Code's usual folder");
      expect(login(LOGIN, "status")).toBe("Not set up on this computer");
    });

    it("looks for Claude Code first for a new login too, and makes none without a copy to use", async () => {
      personLogins = [FIRST];
      desktopFinds({ supported: true, found: false, consented: false, problem: "not_found" });
      await render();
      await press("credentials-claude-code-login-add");
      await type("credentials-claude-code-login-add-name", "Desk");
      await press("credentials-claude-code-login-add-form-submit");
      expect(methods()).toEqual(["status", "detect"]);
      expect(loginsClient.createClaudeCodeLogin).not.toHaveBeenCalled();
      // The name they typed stays for the next try.
      expect(container.querySelector<HTMLInputElement>('[data-testid="credentials-claude-code-login-add-name"]')?.value).toBe("Desk");

      desktopFinds(FOUND);
      await press("credentials-claude-code-login-add-form-submit");
      expect(loginsClient.createClaudeCodeLogin).toHaveBeenCalledExactlyOnceWith("Desk");
      expect(desktopCalls("enable")).toEqual([expect.objectContaining({ payload: { loginId: WORK, label: "Desk" } })]);
      expect(text("credentials-claude-code-login-add-form")).toBeNull();
    });

    it("holds a login's Set up and Add a login only while Desktop names a copy it won't use", async () => {
      personLogins = [FIRST];
      desktopStatus = { supported: true, found: false, consented: false, path: CLAUDE, problem: "writable_by_others" };
      await render();
      for (const control of [USE, `credentials-claude-code-login-${LOGIN}-set-up`, "credentials-claude-code-login-add"]) {
        expect(button(control)?.disabled, control).toBe(true);
      }
    });
  });

  // Once it is on with no space running here, the row's own sentence asks for
  // a start: it comes with the Start a waiting turn has
  // (docs/Local-Engine-Turns.md 11.14, runtime/desktopSpaceStart.ts).
  describe("where it asks to start this space on this computer", () => {
    const STATUS = "credentials-claude-code-status";
    const START = "credentials-claude-code-start";
    const KEPT = "Instafy kept the work on this computer running, so it did not start again.";

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      // It is on, this computer runs nothing, and Studio has this space open.
      desktopRuntime = { running: false };
      Object.assign(window, { __INSTAFY_ACTIVE_PROJECT_ID__: PROJECT_ID });
      fetchRuntimeStatus.mockResolvedValue(statusAnswer(null, { listed: false }));
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    async function wait(ms: number) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
        // Let the read the last timer started finish before the test looks.
        for (let i = 0; i < 5; i += 1) {
          await vi.advanceTimersByTimeAsync(0);
        }
      });
    }

    it("offers Start, which starts the open space here as a waiting turn's Start does, then checks it", async () => {
      spaceStart.startSpaceOnThisComputer.mockImplementation(async () => {
        desktopRuntime = { running: true, projectId: PROJECT_ID, runtimeId: RUNTIME_ID };
        return { kind: "started", status: desktopRuntime };
      });
      await render();
      expect(text(STATUS)).toBe("Start this space on this computer to check it here.");
      expect(button(START)?.textContent).toBe("Start");
      expect(spaceStart.startSpaceOnThisComputer).not.toHaveBeenCalled();

      await press(START);
      expect(spaceStart.startSpaceOnThisComputer).toHaveBeenCalledExactlyOnceWith(PROJECT_ID);
      expect(spaceStart.showStatus).toHaveBeenCalledExactlyOnceWith("Started this space on this computer.", "success", 3200);
      // Desktop runs it now, and the controller lists it once it has registered.
      expect(text(STATUS)).toBe("Checking this computer…");
      expect(button(START)).toBeNull();
      expect(text("credentials-claude-code-error")).toBeNull();

      fetchRuntimeStatus.mockResolvedValue(statusAnswer(READY));
      await wait(1_000);
      expect(text(STATUS)).toBe("Ready on this computer.");
      expect(button(START)).toBeNull();
      const reads = fetchRuntimeStatus.mock.calls.length;
      await wait(60_000);
      expect(fetchRuntimeStatus.mock.calls.length).toBe(reads);
    });

    it("says why the space didn't start, as that Start does, and offers Start again", async () => {
      spaceStart.startSpaceOnThisComputer.mockResolvedValue({ kind: "failed", message: KEPT });
      await render();
      await press(START);
      expect(spaceStart.startSpaceOnThisComputer).toHaveBeenCalledExactlyOnceWith(PROJECT_ID);
      const failed = describeDesktopSpaceStartOutcome({ kind: "failed", message: KEPT });
      expect(failed.message).toBe(`Couldn't start this space on this computer: ${KEPT}`);
      expect(spaceStart.showStatus).toHaveBeenCalledExactlyOnceWith(failed.message, failed.intent, failed.durationMs);
      // Nothing started, so nothing is checked.
      expect(text(STATUS)).toBe("Start this space on this computer to check it here.");
      expect(button(START)?.disabled).toBe(false);
      const reads = fetchRuntimeStatus.mock.calls.length;
      await wait(60_000);
      expect(fetchRuntimeStatus.mock.calls.length).toBe(reads);

      // A session that ended reads as it does for that Start too.
      spaceStart.startSpaceOnThisComputer.mockResolvedValue({ kind: "signed_out" });
      await press(START);
      expect(spaceStart.showStatus).toHaveBeenLastCalledWith("Sign in again to start this space on this computer.", "error", 4500);
      expect(text("credentials-claude-code-error")).toBeNull();

      // The page itself failing reads as any action that failed, and checks nothing.
      spaceStart.startSpaceOnThisComputer.mockRejectedValue(new Error("unexpected"));
      await press(START);
      expect(text("credentials-claude-code-error")).toBe("Instafy Desktop couldn't do that. Try again.");
      expect(text(STATUS)).toBe("Start this space on this computer to check it here.");
      expect(button(START)?.disabled).toBe(false);
    });

    it("goes on checking the space it started through a later action, as after any change", async () => {
      spaceStart.startSpaceOnThisComputer.mockImplementation(async () => {
        desktopRuntime = { running: true, projectId: PROJECT_ID, runtimeId: RUNTIME_ID };
        return { kind: "started", status: desktopRuntime };
      });
      invokeDesktopExtension.mockImplementation(async (options: { method: string }) => {
        if (options.method === "status" || options.method === "detect") return desktopStatus;
        throw new Error(`unexpected ${options.method}`);
      });
      await render();
      await press(START);
      expect(text(STATUS)).toBe("Checking this computer…");

      // Find while it checks: Desktop keeps the runtime Start just started.
      await press("credentials-claude-code-detect");
      expect(text(STATUS)).toBe("Checking this computer…");
      expect(button(START)).toBeNull();

      fetchRuntimeStatus.mockResolvedValue(statusAnswer(READY));
      await wait(1_000);
      expect(text(STATUS)).toBe("Ready on this computer.");
    });

    it("goes back to asking when the space it started isn't listed after about 30 seconds", async () => {
      spaceStart.startSpaceOnThisComputer.mockImplementation(async () => {
        desktopRuntime = { running: true, projectId: PROJECT_ID, runtimeId: RUNTIME_ID };
        return { kind: "started", status: desktopRuntime };
      });
      await render();
      await press(START);
      await wait(29_000);
      expect(text(STATUS)).toBe("Checking this computer…");
      await wait(1_000);
      expect(text(STATUS)).toBe("Start this space on this computer to check it here.");
      expect(button(START)?.disabled).toBe(false);
    });

    it("offers Start only for a space Studio has open, and only beside that sentence", async () => {
      // Desktop runs a space the controller doesn't list, and Studio shows none:
      // the words stay, with nothing to start.
      delete (window as { __INSTAFY_ACTIVE_PROJECT_ID__?: unknown }).__INSTAFY_ACTIVE_PROJECT_ID__;
      desktopRuntime = { running: true, projectId: PROJECT_ID, runtimeId: RUNTIME_ID };
      await render();
      expect(text(STATUS)).toBe("Start this space on this computer to check it here.");
      expect(button(START)).toBeNull();

      // With a space open, the same words come with Start.
      Object.assign(window, { __INSTAFY_ACTIVE_PROJECT_ID__: PROJECT_ID });
      await render();
      expect(text(STATUS)).toBe("Start this space on this computer to check it here.");
      expect(button(START)?.textContent).toBe("Start");

      // On, with this computer's runtime listed: its readiness, and no Start.
      fetchRuntimeStatus.mockResolvedValue(statusAnswer(null));
      await render();
      expect(text(STATUS)).toBe("Claude Code isn't ready on this computer yet. It's checked again when this space starts.");
      expect(button(START)).toBeNull();

      // Off: the row asks to allow it, not to start anything.
      desktopStatus = { supported: true, found: true, consented: false, path: CLAUDE };
      await render();
      expect(text(STATUS)).toBe("Claude Code found. Allow your agents to use it here.");
      expect(button(START)).toBeNull();
      expect(spaceStart.startSpaceOnThisComputer).not.toHaveBeenCalled();
    });
  });

  it("shows the login's remedy instead of Ready for a signed-out login on a working installation", async () => {
    fetchRuntimeStatus.mockResolvedValue(statusAnswer(withLogin({ signedIn: false, planSignIn: false })));
    await render();
    expect(text("credentials-claude-code-status")).toBe(CLAUDE_CODE_COPY.yourAi.logins.notSignedInUsualFolder);
    expect(text("credentials-claude-code-first-use")).toBeNull();
    expect(text("credentials-claude-code-row")).not.toContain("Ready on this computer.");
    const manage = container.querySelector<HTMLDetailsElement>('[data-testid="credentials-claude-code-manage"]')!;
    expect(manage.open).toBe(false);
    for (const action of ["detect", "locate", "disable", `login-${LOGIN}-remove`, `login-${LOGIN}-delete`]) {
      expect(manage.contains(button(`credentials-claude-code-${action}`))).toBe(true);
    }
    await act(async () => manage.querySelector("summary")!.click());
    expect(manage.open).toBe(true);
  });

  it("recognizes a signed-in login even when the probe did not identify a Claude plan", async () => {
    fetchRuntimeStatus.mockResolvedValue(statusAnswer(withLogin({ planSignIn: false })));
    await render();
    expect(text("credentials-claude-code-status")).toBe("Ready on this computer.");
    expect(text("credentials-claude-code-first-use")).toBeNull();
  });

  it("shows the one-time note once it is on, until it is read", async () => {
    // No status has been reported for this computer yet.
    fetchRuntimeStatus.mockResolvedValue(statusAnswer(null));
    await render();
    // The row can't tell yet whether the person is signed in, so the note is
    // a tip for someone who never ran claude, and never says they aren't.
    expect(text("credentials-claude-code-first-use")).toBe(
      "If you've never run claude on this computer, run it in a terminal once and sign in.Got it",
    );
    expect(text("credentials-claude-code-first-use")).not.toMatch(/^sign in|not signed in|first:/i);
    expect(button("credentials-claude-code-first-use-dismiss")?.textContent).toBe("Got it");
    await press("credentials-claude-code-first-use-dismiss");
    expect(text("credentials-claude-code-first-use")).toBeNull();
    expect(window.localStorage.getItem(CLAUDE_CODE_FIRST_USE_NOTE_STORAGE_KEY)).toBe("1");
    await render();
    expect(text("credentials-claude-code-first-use")).toBeNull();
  });

  it("leaves the note out once this computer's runtime found the Claude plan sign-in it asks for", async () => {
    // Before the runtime has reported, the note shows; not beside "Ready" for someone signed in.
    fetchRuntimeStatus.mockResolvedValue(statusAnswer(null));
    await render();
    expect(text("credentials-claude-code-first-use")).not.toBeNull();

    fetchRuntimeStatus.mockResolvedValue(statusAnswer(READY));
    await render();
    expect(text("credentials-claude-code-status")).toBe("Ready on this computer.");
    expect(text("credentials-claude-code-first-use")).toBeNull();
    // Not read, only not needed: it isn't marked as read.
    expect(window.localStorage.getItem(CLAUDE_CODE_FIRST_USE_NOTE_STORAGE_KEY)).toBeNull();
  });

  it("turns it off, and says what Desktop refused in Desktop's own words", async () => {
    invokeDesktopExtension.mockImplementation(async (options: { method: string }) => {
      if (options.method === "status") return desktopStatus;
      if (options.method === "disable") return { supported: true, found: true, consented: false, path: CLAUDE };
      throw new Error(
        "Error invoking remote method 'instafy:desktopExtensionInvoke': Error: Sign in to Instafy in this window, then try again.",
      );
    });
    await render();
    await press("credentials-claude-code-locate");
    expect(text("credentials-claude-code-error")).toBe("Sign in to Instafy in this window, then try again.");
    await press("credentials-claude-code-disable");
    expect(invokeDesktopExtension).toHaveBeenCalledWith(expect.objectContaining({ method: "disable" }));
    expect(text("credentials-claude-code-error")).toBeNull();
    expect(button("credentials-claude-code-enable")).not.toBeNull();
  });

  it("says why Desktop won't use the program it has", async () => {
    desktopStatus = { supported: true, found: false, consented: false, path: CLAUDE, problem: "writable_by_others" };
    await render();
    expect(text("credentials-claude-code-path")).toBe("Not found");
    expect(text("credentials-claude-code-status")).toBe(
      "Other accounts on this computer can change this file, so Instafy Desktop won't use it. Locate a copy only you can change.",
    );
  });

  // D26: Desktop checks a login-shell CLAUDE_CONFIG_DIR or NODE_EXTRA_CA_CERTS
  // as runtime-agent does before every turn, and names the one it can't use.
  it("names the login-shell setting Desktop can't use, and the copy itself is not blamed", async () => {
    desktopStatus = {
      supported: true,
      found: false,
      consented: false,
      path: CLAUDE,
      problem: "shell_setting_unusable",
      shellSetting: "NODE_EXTRA_CA_CERTS",
    };
    await render();
    // Desktop checks the settings only once the program passed: it was found.
    expect(text("credentials-claude-code-path")).toBe(`Found at ${CLAUDE}`);
    expect(text("credentials-claude-code-status")).toBe(
      "Your login shell sets NODE_EXTRA_CA_CERTS to something Instafy Desktop can't use. It must be the full path of a file that only you can change. Fix it, then choose Find.",
    );
    expect(button("credentials-claude-code-enable")?.disabled).toBe(true);

    // Once it is on, a folder that changed after consent shows the same way.
    desktopStatus = {
      supported: true,
      found: false,
      consented: true,
      path: CLAUDE,
      problem: "shell_setting_unusable",
      shellSetting: "CLAUDE_CONFIG_DIR",
    };
    await render();
    expect(text("credentials-claude-code-path")).toBe(`Found at ${CLAUDE}`);
    expect(text("credentials-claude-code-status")).toBe(
      "Your login shell sets CLAUDE_CONFIG_DIR to something Instafy Desktop can't use. It must be the full path of a folder that only you can change. Fix it, then choose Find.",
    );

    // A Desktop that names no setting still gets a sentence about settings.
    desktopStatus = { supported: true, found: false, consented: false, path: CLAUDE, problem: "shell_setting_unusable" };
    await render();
    expect(text("credentials-claude-code-status")).toContain("CLAUDE_CONFIG_DIR or NODE_EXTRA_CA_CERTS");
    expect(bannedWordIn(text("credentials-claude-code-row") ?? "")).toBeNull();
  });

  // docs/Local-Engine-Turns.md 4.1: while it is on, Find and Locate answer
  // the path in use, with what they turned up beside it.
  it("shows what Find turned up beside the copy in use, and uses it only once the person confirms it", async () => {
    const on = ON;
    desktopStatus = on;
    invokeDesktopExtension.mockImplementation(async (options: { method: string }) => {
      if (options.method === "status") return desktopStatus;
      if (options.method === "detect") return { ...on, candidatePath: NATIVE_CLAUDE };
      if (options.method === "enable") return { ...on, path: NATIVE_CLAUDE };
      throw new Error("unexpected");
    });
    await render();
    expect(text("credentials-claude-code-candidate")).toBeNull();
    expect(button("credentials-claude-code-enable")).toBeNull();

    await press("credentials-claude-code-detect");
    // Turns keep the copy in use, and so does the row.
    expect(text("credentials-claude-code-path")).toBe(`Found at ${CLAUDE}`);
    expect(text("credentials-claude-code-status")).toBe("Ready on this computer.");
    expect(text("credentials-claude-code-candidate-path")).toBe(`Also found at ${NATIVE_CLAUDE}`);
    expect(text("credentials-claude-code-candidate-status")).toBe("Choose Use Claude Code on this computer to use it instead.");
    expect(button("credentials-claude-code-disable")?.textContent).toBe("Turn off");
    expect(button("credentials-claude-code-enable")?.textContent).toBe("Use Claude Code on this computer");

    // Desktop's own consent dialog confirms it, with no login: a confirm never adds one.
    await press("credentials-claude-code-enable");
    expect(invokeDesktopExtension).toHaveBeenCalledWith(expect.objectContaining({ method: "enable" }));
    expect(desktopCalls("enable")[0]).not.toHaveProperty("payload");
    expect(loginsClient.createClaudeCodeLogin).not.toHaveBeenCalled();
    expect(text("credentials-claude-code-path")).toBe(`Found at ${NATIVE_CLAUDE}`);
    expect(text("credentials-claude-code-candidate")).toBeNull();
    expect(button("credentials-claude-code-enable")).toBeNull();
  });

  // D26: a recorded NODE_EXTRA_CA_CERTS whose file went away after consent
  // makes every turn refuse. Once the person fixes their login shell, Find
  // reads new settings for the copy in use, and only Use Claude Code on this
  // computer, through Desktop's consent dialog, puts them in use (4.1). The
  // answers are Desktop's own (packages/desktop-app/test/claude-code-desktop.test.mjs).
  it("offers new login-shell settings Find read for the copy in use, once the recorded ones no longer work", async () => {
    const on = ON;
    const stale = { ...on, found: false, problem: "shell_setting_unusable", shellSetting: "NODE_EXTRA_CA_CERTS" };
    const renewed = { ...stale, candidatePath: CLAUDE };
    desktopStatus = stale;
    fetchRuntimeStatus.mockResolvedValue(statusAnswer({ ...READY, ready: false, reason: "binary_unsafe" }));
    invokeDesktopExtension.mockImplementation(async (options: { method: string }) => {
      if (options.method === "status") return desktopStatus;
      if (options.method === "detect") return renewed;
      if (options.method === "enable") return on;
      throw new Error("unexpected");
    });
    await render();
    expect(text("credentials-claude-code-path")).toBe(`Found at ${CLAUDE}`);
    expect(text("credentials-claude-code-status")).toBe(
      "Your login shell sets NODE_EXTRA_CA_CERTS to something Instafy Desktop can't use. It must be the full path of a file that only you can change. Fix it, then choose Find.",
    );
    expect(text("credentials-claude-code-candidate")).toBeNull();
    expect(button("credentials-claude-code-enable")).toBeNull();

    await press("credentials-claude-code-detect");
    // Turns keep the recorded settings, and the row keeps the copy in use,
    // with no second path: the new settings are for that same copy.
    expect(text("credentials-claude-code-path")).toBe(`Found at ${CLAUDE}`);
    expect(text("credentials-claude-code-candidate-path")).toBeNull();
    // The shell no longer sets the recorded value, and choosing Find is done:
    // the status line says what the runtime says, and the candidate what is left.
    expect(text("credentials-claude-code-status")).not.toContain("Your login shell sets");
    expect(text("credentials-claude-code-row")).not.toContain("Fix it, then choose Find.");
    expect(text("credentials-claude-code-status")).toBe(CLAUDE_CODE_COPY.yourAi.notReady.binary_unsafe);
    expect(text("credentials-claude-code-candidate-status")).toBe(
      "Find read new settings from your login shell that Instafy Desktop can use with this copy. Choose Use Claude Code on this computer to use them.",
    );
    expect(button("credentials-claude-code-disable")?.textContent).toBe("Turn off");
    expect(button("credentials-claude-code-enable")?.textContent).toBe("Use Claude Code on this computer");
    expect(button("credentials-claude-code-enable")?.disabled).toBe(false);
    expect(bannedWordIn(text("credentials-claude-code-row") ?? "")).toBeNull();

    // Desktop's own consent dialog confirms them, and the runtime it starts
    // with the new grant is ready.
    fetchRuntimeStatus.mockResolvedValue(statusAnswer(READY));
    await press("credentials-claude-code-enable");
    expect(invokeDesktopExtension).toHaveBeenCalledWith(
      expect.objectContaining({ extensionId: "claude-code", method: "enable", controllerUrl: CONTROLLER_URL }),
    );
    expect(text("credentials-claude-code-path")).toBe(`Found at ${CLAUDE}`);
    expect(text("credentials-claude-code-status")).toBe("Ready on this computer.");
    expect(text("credentials-claude-code-candidate")).toBeNull();
    expect(button("credentials-claude-code-enable")).toBeNull();
  });

  it("keeps the copy in use when Find turns up nothing, or one Desktop won't use", async () => {
    const on = ON;
    desktopStatus = on;
    let found: DesktopStatus = { ...on, candidateProblem: "not_found" };
    invokeDesktopExtension.mockImplementation(async (options: { method: string }) => {
      if (options.method === "status") return desktopStatus;
      if (options.method === "detect") return found;
      throw new Error("unexpected");
    });
    await render();
    await press("credentials-claude-code-detect");
    expect(text("credentials-claude-code-path")).toBe(`Found at ${CLAUDE}`);
    expect(text("credentials-claude-code-status")).toBe("Ready on this computer.");
    expect(text("credentials-claude-code-candidate-path")).toBeNull();
    expect(text("credentials-claude-code-candidate-status")).toBe(
      "Find didn't turn up any other copy, so this one stays in use.",
    );
    expect(button("credentials-claude-code-enable")).toBeNull();

    found = {
      ...on,
      candidatePath: NATIVE_CLAUDE,
      candidateProblem: "shell_setting_unusable",
      shellSetting: "CLAUDE_CONFIG_DIR",
    };
    await press("credentials-claude-code-detect");
    expect(text("credentials-claude-code-path")).toBe(`Found at ${CLAUDE}`);
    expect(text("credentials-claude-code-candidate-path")).toBe(`Also found at ${NATIVE_CLAUDE}`);
    expect(text("credentials-claude-code-candidate-status")).toBe(
      "Your login shell sets CLAUDE_CONFIG_DIR to something Instafy Desktop can't use. It must be the full path of a folder that only you can change. Fix it, then choose Find.",
    );
    expect(button("credentials-claude-code-enable")).toBeNull();

    found = { ...on, candidatePath: NATIVE_CLAUDE, candidateProblem: "not_executable" };
    await press("credentials-claude-code-detect");
    expect(text("credentials-claude-code-candidate-status")).toBe(
      "Instafy Desktop can't run the file at this path. Locate the claude program.",
    );
    expect(button("credentials-claude-code-enable")).toBeNull();
  });

  it("shows only Desktop's words for a change it didn't make, whatever its error's name", async () => {
    desktopStatus = { supported: true, found: true, consented: false, path: CLAUDE };
    invokeDesktopExtension.mockImplementation(async (options: { method: string }) => {
      if (options.method === "status") return desktopStatus;
      throw new Error(NOT_MADE);
    });
    personLogins = [];
    await render();
    await press("credentials-claude-code-enable");
    expect(text("credentials-claude-code-error")).toBe(
      "Instafy is still working on this computer, so that change was not made.",
    );
    // The login made for it was set up nowhere: it is deleted again.
    expect(loginsClient.createClaudeCodeLogin).toHaveBeenCalledWith("Claude Code");
    expect(loginsClient.deleteClaudeCodeLogin).toHaveBeenCalledWith(LOGIN);
  });

  // Desktop puts a refused change back after the person chose Keep working. A
  // status read that began before that (a focus while Desktop asked) must not
  // show the change beside the words that say it wasn't made.
  it("reads the status again after a refused change, so an older read never shows it as made", async () => {
    const off = { supported: true, found: true, consented: false, path: CLAUDE };
    desktopStatus = off;
    personLogins = [];
    let heldStatus = null as { resolve: (status: DesktopStatus) => void } | null;
    let holdNextStatus = false;
    let rejectEnable = null as ((error: Error) => void) | null;
    invokeDesktopExtension.mockImplementation((options: { method: string }) => {
      if (options.method === "status") {
        if (holdNextStatus) {
          holdNextStatus = false;
          return new Promise<DesktopStatus>((resolve) => {
            heldStatus = { resolve };
          });
        }
        return Promise.resolve(desktopStatus);
      }
      if (options.method === "enable") {
        // Desktop wrote the record, then shows its "still working" sheet.
        desktopStatus = { ...off, consented: true, logins: [{ id: LOGIN, folder: null }] };
        return new Promise((_, reject) => {
          rejectEnable = reject;
        });
      }
      return Promise.reject(new Error("unexpected"));
    });
    await render();
    const methods = () => invokeDesktopExtension.mock.calls.map(([request]) => request.method);

    await press("credentials-claude-code-enable");
    expect(methods()).toEqual(["status", "enable"]);
    // The window gets focus while the sheet is open: that read sees the record.
    holdNextStatus = true;
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(heldStatus).not.toBeNull();

    // Keep working: Desktop puts the store back and refuses the change. The
    // row reads the status again.
    desktopStatus = off;
    await act(async () => {
      rejectEnable?.(new Error(NOT_MADE));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(methods()).toEqual(["status", "enable", "status", "status"]);

    // The read from before the refusal answers last, and changes nothing.
    await act(async () => {
      heldStatus?.resolve({ ...off, consented: true });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(text("credentials-claude-code-error")).toBe(
      "Instafy is still working on this computer, so that change was not made.",
    );
    expect(text("credentials-claude-code-status")).toBe(
      "Claude Code found. Allow your agents to use it here.",
    );
    expect(button("credentials-claude-code-disable")).toBeNull();
    expect(button("credentials-claude-code-enable")?.textContent).toBe("Use Claude Code on this computer");
  });

  // docs/Local-Engine-Turns.md 11.19, docs/Settings-UI.md (Your AI): each
  // login is a Claude Code folder the person signed in to themselves.
  describe("the person's Claude Code logins", () => {
    const WORK_LOGIN = { id: WORK, label: "Work", createdAt: "2026-11-02T09:00:00Z" };
    // Added on another computer, not set up on this one.
    const LAPTOP_LOGIN = { id: ELSEWHERE, label: "Laptop", createdAt: "2026-11-03T09:00:00Z" };
    const BOTH_HERE: DesktopStatus = { ...ON, logins: [{ id: LOGIN, folder: null }, { id: WORK, folder: WORK_FOLDER }] };

    /** Desktop answering the login methods as its module does, each with the status after it. */
    function desktopSetsUp({ cancel = false }: { cancel?: boolean } = {}) {
      invokeDesktopExtension.mockImplementation(
        async (options: { method: string; payload?: { loginId?: string; folder?: string } }) => {
          const loginId = options.payload?.loginId ?? "";
          switch (options.method) {
            case "status":
              return desktopStatus;
            case "enable":
              if (!cancel) {
                desktopStatus = { ...ON, logins: [{ id: loginId, folder: null }] };
              }
              return desktopStatus;
            case "addLogin":
              if (!cancel) {
                const folder = options.payload?.folder === "choose" ? WORK_FOLDER : null;
                desktopStatus = { ...desktopStatus, logins: [...(desktopStatus.logins ?? []), { id: loginId, folder }] };
              }
              return desktopStatus;
            case "disable":
              desktopStatus = { ...desktopStatus, consented: false, logins: [] };
              return desktopStatus;
            case "removeLogin": {
              const logins = (desktopStatus.logins ?? []).filter((entry) => entry.id !== loginId);
              desktopStatus = logins.length > 0 ? { ...desktopStatus, logins } : { ...desktopStatus, consented: false, logins };
              return desktopStatus;
            }
            default:
              throw new Error(`unexpected ${options.method}`);
          }
        },
      );
    }

    it("lists each login with its folder on this computer and what this computer says of it", async () => {
      const resetsAt = new Date(Date.now() + 2 * 60 * 60_000);
      personLogins = [FIRST, WORK_LOGIN, LAPTOP_LOGIN];
      desktopStatus = BOTH_HERE;
      fetchRuntimeStatus.mockResolvedValue(
        statusAnswer({
          ...READY,
          logins: {
            [LOGIN]: { ...SIGNED_IN, signedIn: false },
            [WORK]: { ...SIGNED_IN, ready: false, reason: "plan_limit", resetsAt: resetsAt.toISOString() },
          },
        }),
      );
      await render();
      expect(text("credentials-claude-code-logins")).toContain("Logins");
      expect(text("credentials-claude-code-status")).toBe("0 of 2 logins ready on this computer.");
      expect(login(LOGIN, "label")).toBe("Claude Code");
      expect(login(LOGIN, "folder")).toBe("Claude Code's usual folder");
      // A sign-out never makes a login not ready, so the row says it first.
      expect(login(LOGIN, "status")).toBe("Not signed in yet. In a terminal, run claude and sign in with /login.");
      expect(login(WORK, "label")).toBe("Work");
      expect(login(WORK, "folder")).toBe(WORK_FOLDER);
      expect(login(WORK, "status")).toBe(
        `Reached its Claude plan's limit. Ready again at ${formatUsageLimitResetTime(resetsAt.getTime())}.`,
      );
      // One the controller holds is not ready either, whatever this computer attests.
      fetchRuntimeStatus.mockResolvedValue(
        statusAnswer({ ...READY, logins: { [LOGIN]: SIGNED_IN, [WORK]: SIGNED_IN } }),
      );
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      expect(text("credentials-claude-code-status")).toBe("2 of 2 logins ready on this computer.");
      personLogins = [FIRST, { ...WORK_LOGIN, limitResetsAt: resetsAt.toISOString() }, LAPTOP_LOGIN];
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      expect(text("credentials-claude-code-status")).toBe("1 of 2 logins ready on this computer.");
      expect(login(LOGIN, "status")).toBe("Ready.");
      expect(login(WORK, "status")).toBe(
        `Reached its Claude plan's limit. Ready again at ${formatUsageLimitResetTime(resetsAt.getTime())}.`,
      );
      // A login added on another computer has no folder here.
      expect(login(ELSEWHERE, "folder")).toBeNull();
      expect(login(ELSEWHERE, "status")).toBe("Not set up on this computer");
      expect(button(`credentials-claude-code-login-${ELSEWHERE}-set-up`)?.textContent).toBe("Set up on this computer");
      expect(button(`credentials-claude-code-login-${ELSEWHERE}-remove`)).toBeNull();
      expect(button(`credentials-claude-code-login-${LOGIN}-set-up`)).toBeNull();
      for (const id of [LOGIN, WORK]) {
        expect(button(`credentials-claude-code-login-${id}-rename`)?.textContent).toBe("Rename");
        expect(button(`credentials-claude-code-login-${id}-remove`)?.textContent).toBe("Remove from this computer");
        expect(button(`credentials-claude-code-login-${id}-delete`)?.textContent).toBe("Delete");
      }
      expect(button("credentials-claude-code-login-add")?.textContent).toBe("Add a login");
      // Not every login here reports a Claude plan sign-in: the plan isn't named.
      fetchRuntimeStatus.mockResolvedValue(
        statusAnswer({ ...READY, logins: { [LOGIN]: SIGNED_IN, [WORK]: { ...SIGNED_IN, planSignIn: false } } }),
      );
      await render();
      expect(text("credentials-claude-code-sign-in")).toBe(
        "Uses your own Claude Code sign-in, under Anthropic's current terms.",
      );
      expect(login(LOGIN, "status")).toBe("Ready.");
      expect(bannedWordIn(text("credentials-claude-code-row") ?? "")).toBeNull();
    });

    it("says when a login's folder is refused, not checked yet, signed out, or the program can't take turns", async () => {
      personLogins = [FIRST, WORK_LOGIN];
      desktopStatus = { ...ON, logins: [{ id: LOGIN, folder: null }, { id: WORK, folder: WORK_FOLDER, problem: "writable_by_others" }] };
      fetchRuntimeStatus.mockResolvedValue(statusAnswer({ ...READY, logins: { [WORK]: { ...SIGNED_IN, ready: false, reason: "binary_unsafe" } } }));
      await render();
      expect(login(WORK, "status")).toBe(CLAUDE_CODE_COPY.yourAi.logins.folderUnusable);
      // Set up here, and this computer's runtime doesn't report it yet.
      expect(login(LOGIN, "status")).toBe("Not checked on this computer yet. It's checked again when this space starts.");

      // The runtime refuses the folder though Desktop didn't say.
      desktopStatus = BOTH_HERE;
      await render();
      expect(login(WORK, "status")).toBe(CLAUDE_CODE_COPY.yourAi.logins.folderUnusable);

      fetchRuntimeStatus.mockResolvedValue(
        statusAnswer({ ...READY, logins: { [LOGIN]: SIGNED_IN, [WORK]: { ...SIGNED_IN, signedIn: false } } }),
      );
      await render();
      expect(login(WORK, "status")).toBe(
        "Not signed in yet. In a terminal, run claude with CLAUDE_CONFIG_DIR set to this folder and sign in with /login.",
      );

      // The program can't take turns: the row says why, once, for every login.
      const notReady = { ...SIGNED_IN, ready: false, reason: "unsupported_version" as const };
      fetchRuntimeStatus.mockResolvedValue(
        statusAnswer({ ...READY, ready: false, reason: "unsupported_version", logins: { [LOGIN]: notReady, [WORK]: notReady } }),
      );
      await render();
      expect(text("credentials-claude-code-status")).toBe(
        "This version of Claude Code can't take turns from Instafy. Update Claude Code.",
      );
      expect(login(LOGIN, "status")).toBeNull();
      expect(login(WORK, "status")).toBeNull();
      expect(bannedWordIn(text("credentials-claude-code-row") ?? "")).toBeNull();
    });

    it("deletes the login it made for Use Claude Code on this computer when the person cancels Desktop's dialog", async () => {
      personLogins = [];
      desktopStatus = { supported: true, found: true, consented: false, path: CLAUDE };
      desktopSetsUp({ cancel: true });
      await render();
      expect(text("credentials-claude-code-logins")).toBeNull();
      await press("credentials-claude-code-enable");
      expect(loginsClient.createClaudeCodeLogin).toHaveBeenCalledWith("Claude Code");
      expect(desktopCalls("enable")).toEqual([
        expect.objectContaining({ payload: { loginId: LOGIN, label: "Claude Code" } }),
      ]);
      expect(loginsClient.deleteClaudeCodeLogin).toHaveBeenCalledWith(LOGIN);
      // Cancelling is no error.
      expect(text("credentials-claude-code-error")).toBeNull();
      expect(text("credentials-claude-code-status")).toBe("Claude Code found. Allow your agents to use it here.");
      expect(claudeCodeLoginsSnapshot()).toEqual([]);
    });

    it("sets up a login from another computer here, while nothing is set up here, without making another", async () => {
      personLogins = [LAPTOP_LOGIN];
      desktopStatus = { supported: true, found: true, consented: false, path: CLAUDE };
      desktopSetsUp();
      await render();
      expect(login(ELSEWHERE, "status")).toBe("Not set up on this computer");
      // The first login here takes the folder Desktop reads from the login shell, or the usual one.
      await press(`credentials-claude-code-login-${ELSEWHERE}-set-up`);
      expect(desktopCalls("enable")).toEqual([
        expect.objectContaining({ payload: { loginId: ELSEWHERE, label: "Laptop" } }),
      ]);
      expect(desktopCalls("addLogin")).toEqual([]);
      expect(loginsClient.createClaudeCodeLogin).not.toHaveBeenCalled();
      expect(login(ELSEWHERE, "folder")).toBe("Claude Code's usual folder");
      expect(login(ELSEWHERE, "status")).toBe("Not checked on this computer yet. It's checked again when this space starts.");
      expect(button("credentials-claude-code-disable")?.textContent).toBe("Turn off");
    });

    // A second login would leave the person's agents waiting for the first,
    // which they run on (docs/Local-Engine-Turns.md 11.19).
    describe("Use Claude Code on this computer, for a person who has a login", () => {
      const USE = "credentials-claude-code-enable";
      const STATUS = "credentials-claude-code-status";
      const FOUND: DesktopStatus = { supported: true, found: true, consented: false, path: CLAUDE };

      it("sets up the login they have again after Turn off, and makes no other", async () => {
        desktopSetsUp();
        await render();
        expect(text(STATUS)).toBe("Ready on this computer.");
        await press("credentials-claude-code-disable");
        expect(text(STATUS)).toBe("Claude Code found. Allow your agents to use it here.");
        expect(login(LOGIN, "status")).toBe("Not set up on this computer");

        await press(USE);
        // Desktop's own dialog for that login, by its id and name, and no name to type first.
        expect(desktopCalls("enable")).toEqual([
          expect.objectContaining({ extensionId: "claude-code", payload: { loginId: LOGIN, label: "Claude Code" } }),
        ]);
        expect(desktopCalls("addLogin")).toEqual([]);
        expect(loginsClient.createClaudeCodeLogin).not.toHaveBeenCalled();
        expect(text("credentials-claude-code-error")).toBeNull();
        expect(text(STATUS)).toBe("Ready on this computer.");
        expect(claudeCodeLoginsSnapshot()).toEqual([FIRST]);
      });

      it("leaves the login as it is when they cancel Desktop's dialog", async () => {
        desktopStatus = FOUND;
        desktopSetsUp({ cancel: true });
        await render();
        await press(USE);
        expect(desktopCalls("enable")).toHaveLength(1);
        expect(loginsClient.createClaudeCodeLogin).not.toHaveBeenCalled();
        // Only a login made for the dialog is deleted again: their agents run on this one.
        expect(loginsClient.deleteClaudeCodeLogin).not.toHaveBeenCalled();
        expect(text("credentials-claude-code-error")).toBeNull();
        expect(text(STATUS)).toBe("Claude Code found. Allow your agents to use it here.");
        expect(button(USE)?.disabled).toBe(false);
      });

      it("lets them say which login this computer is, when they have several, their first one unless they choose", async () => {
        const CHOICE = "credentials-claude-code-enable-login";
        personLogins = [FIRST, WORK_LOGIN, LAPTOP_LOGIN];
        desktopStatus = FOUND;
        desktopSetsUp({ cancel: true });
        await render();
        // Beside the button, not under Manage: it says what the button asks about.
        expect(button(CHOICE)?.closest("details")).toBeNull();
        expect(text(CHOICE)).toContain("Claude Code (first login)");
        await press(USE);
        expect(desktopCalls("enable")).toEqual([
          expect.objectContaining({ payload: { loginId: LOGIN, label: "Claude Code" } }),
        ]);

        // Another computer may have the first one, and this one the person's Work login.
        desktopSetsUp();
        await choose(CHOICE, "Work");
        await press(USE);
        expect(desktopCalls("enable")[1]).toEqual(
          expect.objectContaining({ payload: { loginId: WORK, label: "Work" } }),
        );
        expect(loginsClient.createClaudeCodeLogin).not.toHaveBeenCalled();
        expect(login(WORK, "folder")).toBe("Claude Code's usual folder");
        expect(login(LOGIN, "status")).toBe("Not set up on this computer");
        // On: the others are set up under Manage, each with its folder.
        expect(button(CHOICE)).toBeNull();
        expect(button(`credentials-claude-code-login-${LOGIN}-set-up`)?.disabled).toBe(false);
        expect(bannedWordIn(text("credentials-claude-code-row") ?? "")).toBeNull();

        // With one login there is nothing to choose.
        personLogins = [FIRST];
        desktopStatus = FOUND;
        await render();
        expect(button(CHOICE)).toBeNull();
      });

      it("starts that choice from the login this computer had until Turn off, which may not be their first", async () => {
        personLogins = [FIRST, WORK_LOGIN];
        desktopStatus = { ...ON, logins: [{ id: WORK, folder: null }] };
        desktopSetsUp();
        await render();
        await press("credentials-claude-code-disable");
        expect(text("credentials-claude-code-enable-login")).toContain("Work");
        await press(USE);
        expect(desktopCalls("enable")).toEqual([
          expect.objectContaining({ payload: { loginId: WORK, label: "Work" } }),
        ]);
      });

      it("waits on its own button while Desktop asks, and on no other", async () => {
        desktopStatus = FOUND;
        let answer = null as ((status: DesktopStatus) => void) | null;
        invokeDesktopExtension.mockImplementation((options: { method: string }) => {
          if (options.method === "status") return Promise.resolve(desktopStatus);
          return new Promise<DesktopStatus>((resolve) => {
            answer = resolve;
          });
        });
        await render();
        await press(USE);
        expect(button(USE)?.hasAttribute("data-pending")).toBe(true);
        expect(button(`credentials-claude-code-login-${LOGIN}-set-up`)?.hasAttribute("data-pending")).toBe(false);
        expect(button(`credentials-claude-code-login-${LOGIN}-set-up`)?.disabled).toBe(true);
        desktopStatus = ON;
        await act(async () => answer?.(ON));
        expect(text(STATUS)).toBe("Ready on this computer.");
      });

      it("reads their logins again before it makes one, when the list never loaded or was read empty", async () => {
        desktopStatus = FOUND;
        desktopSetsUp();
        // The list never loaded: the row can't tell whether they have a login.
        loginsClient.listClaudeCodeLogins.mockResolvedValue({ success: false, error: "503", code: null });
        await render();
        await press(USE);
        expect(text("credentials-claude-code-error")).toBe("Instafy couldn't load your Claude Code logins. Try again.");
        expect(desktopCalls("enable")).toEqual([]);
        expect(loginsClient.createClaudeCodeLogin).not.toHaveBeenCalled();
        // Once it loads, the same press sets up the one they have.
        loginsClient.listClaudeCodeLogins.mockImplementation(async () => ({ success: true, logins: [...personLogins] }));
        await press(USE);
        expect(desktopCalls("enable")).toEqual([
          expect.objectContaining({ payload: { loginId: LOGIN, label: "Claude Code" } }),
        ]);
        expect(text("credentials-claude-code-error")).toBeNull();

        // Read empty, and since then they added one on another computer.
        personLogins = [];
        desktopStatus = FOUND;
        await render();
        personLogins = [LAPTOP_LOGIN];
        await press(USE);
        expect(desktopCalls("enable")[1]).toEqual(
          expect.objectContaining({ payload: { loginId: ELSEWHERE, label: "Laptop" } }),
        );
        expect(loginsClient.createClaudeCodeLogin).not.toHaveBeenCalled();
      });

      it("makes a new login here only when they add one under Manage, by a name of their own", async () => {
        personLogins = [LAPTOP_LOGIN];
        desktopStatus = FOUND;
        desktopSetsUp({ cancel: true });
        await render();
        const manage = container.querySelector<HTMLDetailsElement>('[data-testid="credentials-claude-code-manage"]')!;
        expect(manage.contains(button("credentials-claude-code-login-add"))).toBe(true);
        await press("credentials-claude-code-login-add");
        // Never a name another login may have, and no folder to choose: the
        // first login here takes the one Desktop reads, or the usual one.
        expect(container.querySelector<HTMLInputElement>('[data-testid="credentials-claude-code-login-add-name"]')?.value).toBe("");
        expect(button("credentials-claude-code-login-add-folder")).toBeNull();
        expect(button("credentials-claude-code-login-add-form-submit")?.disabled).toBe(true);
        await type("credentials-claude-code-login-add-name", "  Desk ");
        await press("credentials-claude-code-login-add-form-submit");
        expect(loginsClient.createClaudeCodeLogin).toHaveBeenCalledExactlyOnceWith("Desk");
        expect(desktopCalls("enable")).toEqual([expect.objectContaining({ payload: { loginId: WORK, label: "Desk" } })]);
        expect(desktopCalls("addLogin")).toEqual([]);
        // Cancelled: the login made for the dialog goes, and the one they had stays.
        expect(loginsClient.deleteClaudeCodeLogin).toHaveBeenCalledExactlyOnceWith(WORK);
        expect(login(ELSEWHERE, "status")).toBe("Not set up on this computer");

        desktopSetsUp();
        await press("credentials-claude-code-login-add");
        await type("credentials-claude-code-login-add-name", "Desk");
        await press("credentials-claude-code-login-add-form-submit");
        expect(text("credentials-claude-code-login-add-form")).toBeNull();
        expect(login(WORK, "label")).toBe("Desk");
        expect(login(WORK, "folder")).toBe("Claude Code's usual folder");
        expect(login(ELSEWHERE, "status")).toBe("Not set up on this computer");
      });
    });

    it("adds a login with its name and folder through Desktop's dialog, and deletes it again when the person cancels", async () => {
      desktopSetsUp({ cancel: true });
      await render();
      await press("credentials-claude-code-login-add");
      // The first login uses the usual folder here, which Desktop refuses for another.
      expect(text("credentials-claude-code-login-add-folder")).toContain("Choose a folder…");
      await type("credentials-claude-code-login-add-name", "Work");
      await press("credentials-claude-code-login-add-form-submit");
      expect(loginsClient.createClaudeCodeLogin).toHaveBeenCalledWith("Work");
      expect(desktopCalls("addLogin")).toEqual([
        expect.objectContaining({ extensionId: "claude-code", payload: { loginId: WORK, label: "Work", folder: "choose" } }),
      ]);
      // Studio never passes a path.
      expect(JSON.stringify(desktopCalls("addLogin").map((request) => request.payload))).not.toContain("/");
      expect(loginsClient.deleteClaudeCodeLogin).toHaveBeenCalledWith(WORK);
      expect(login(WORK)).toBeNull();

      desktopSetsUp();
      fetchRuntimeStatus.mockResolvedValue(statusAnswer({ ...READY, logins: { [LOGIN]: SIGNED_IN, [WORK]: SIGNED_IN } }));
      await press("credentials-claude-code-login-add");
      await type("credentials-claude-code-login-add-name", "Work");
      await choose("credentials-claude-code-login-add-folder", "Choose a folder…");
      await press("credentials-claude-code-login-add-form-submit");
      expect(desktopCalls("addLogin")).toHaveLength(2);
      expect(loginsClient.deleteClaudeCodeLogin).toHaveBeenCalledTimes(1);
      expect(text("credentials-claude-code-login-add-form")).toBeNull();
      expect(login(WORK, "folder")).toBe(WORK_FOLDER);
      expect(login(WORK, "status")).toBe("Ready.");
    });

    it("deletes a new login Desktop refused to set up, in Desktop's own words", async () => {
      invokeDesktopExtension.mockImplementation(async (options: { method: string }) => {
        if (options.method === "status") return desktopStatus;
        throw new Error(
          "Error invoking remote method 'instafy:desktopExtensionInvoke': Error: Another of your Claude Code logins on this computer already uses Claude Code's usual folder.",
        );
      });
      await render();
      await press("credentials-claude-code-login-add");
      await type("credentials-claude-code-login-add-name", "Work");
      await press("credentials-claude-code-login-add-form-submit");
      expect(text("credentials-claude-code-error")).toBe(
        "Another of your Claude Code logins on this computer already uses Claude Code's usual folder.",
      );
      expect(loginsClient.deleteClaudeCodeLogin).toHaveBeenCalledWith(WORK);
      // The form stays, for another folder.
      expect(text("credentials-claude-code-login-add-form")).not.toBeNull();
    });

    it("words the controller's refusals of a new login plainly, and keeps the form", async () => {
      desktopSetsUp();
      await render();
      await press("credentials-claude-code-login-add");
      await type("credentials-claude-code-login-add-name", "claude code");
      const refuse = (code: string | null, error = "409 Conflict") =>
        loginsClient.createClaudeCodeLogin.mockResolvedValueOnce({ success: false, error, code });
      const submit = () => press("credentials-claude-code-login-add-form-submit");

      refuse("claude_code_login_label_taken");
      await submit();
      expect(text("credentials-claude-code-error")).toBe("You already have a login with this name. Choose another.");
      refuse("claude_code_turn_not_allowed", "403 Forbidden");
      await submit();
      expect(text("credentials-claude-code-error")).toBe("Claude Code turns aren't on for your account.");
      refuse("claude_code_login_limit");
      await submit();
      expect(text("credentials-claude-code-error")).toBe("You have 10 Claude Code logins, the most you can have.");
      refuse(null, "Unable to add a Claude Code login: upstream request failed");
      await submit();
      expect(text("credentials-claude-code-error")).toBe("Instafy couldn't change your Claude Code logins. Try again.");
      expect(desktopCalls("addLogin")).toEqual([]);
      expect(text("credentials-claude-code-login-add-form")).not.toBeNull();

      // A name that is not one never reaches the controller.
      await type("credentials-claude-code-login-add-name", "Work\u0007");
      await submit();
      expect(text("credentials-claude-code-error")).toBe("A login's name is 1 to 60 characters on one line, and can't hold double quotes or invisible characters.");
      expect(loginsClient.createClaudeCodeLogin).toHaveBeenCalledTimes(4);
      expect(bannedWordIn(text("credentials-claude-code-row") ?? "")).toBeNull();
    });

    it("sets up here a login added on another computer, in the folder the person picks, and never deletes it", async () => {
      personLogins = [FIRST, LAPTOP_LOGIN];
      desktopSetsUp({ cancel: true });
      await render();
      await press(`credentials-claude-code-login-${ELSEWHERE}-set-up`);
      await choose(`credentials-claude-code-login-${ELSEWHERE}-folder`, "Choose a folder…");
      await press(`credentials-claude-code-login-${ELSEWHERE}-set-up-form-submit`);
      expect(desktopCalls("addLogin")).toEqual([
        expect.objectContaining({ payload: { loginId: ELSEWHERE, label: "Laptop", folder: "choose" } }),
      ]);
      expect(desktopCalls("enable")).toEqual([]);
      expect(loginsClient.createClaudeCodeLogin).not.toHaveBeenCalled();
      // Cancelled: the login stays the person's, for the computers that have it.
      expect(loginsClient.deleteClaudeCodeLogin).not.toHaveBeenCalled();
      expect(login(ELSEWHERE, "status")).toBe("Not set up on this computer");

      // With no login in the usual folder here, that folder is the one offered first.
      desktopStatus = { ...ON, logins: [{ id: LOGIN, folder: "/home/sam/.claude-personal" }] };
      desktopSetsUp();
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      await press(`credentials-claude-code-login-${ELSEWHERE}-set-up`);
      expect(text(`credentials-claude-code-login-${ELSEWHERE}-folder`)).toContain("Claude Code's usual folder");
      await press(`credentials-claude-code-login-${ELSEWHERE}-set-up-form-submit`);
      expect(desktopCalls("addLogin")[1]).toEqual(
        expect.objectContaining({ payload: { loginId: ELSEWHERE, label: "Laptop", folder: "usual" } }),
      );
      expect(login(ELSEWHERE, "folder")).toBe("Claude Code's usual folder");
    });

    it("renames a login, and says why the controller refused a name", async () => {
      personLogins = [FIRST, WORK_LOGIN];
      loginsClient.renameClaudeCodeLogin.mockResolvedValueOnce({
        success: false,
        error: "409 Conflict",
        code: "claude_code_login_label_taken",
      });
      await render();
      await press(`credentials-claude-code-login-${LOGIN}-rename`);
      expect(
        container.querySelector<HTMLInputElement>(`[data-testid="credentials-claude-code-login-${LOGIN}-rename-name"]`)?.value,
      ).toBe("Claude Code");
      await type(`credentials-claude-code-login-${LOGIN}-rename-name`, "Work");
      await press(`credentials-claude-code-login-${LOGIN}-rename-form-submit`);
      expect(loginsClient.renameClaudeCodeLogin).toHaveBeenCalledWith(LOGIN, "Work");
      expect(text("credentials-claude-code-error")).toBe("You already have a login with this name. Choose another.");

      await type(`credentials-claude-code-login-${LOGIN}-rename-name`, "  Personal ");
      await press(`credentials-claude-code-login-${LOGIN}-rename-form-submit`);
      expect(loginsClient.renameClaudeCodeLogin).toHaveBeenLastCalledWith(LOGIN, "Personal");
      expect(text("credentials-claude-code-error")).toBeNull();
      expect(login(LOGIN, "label")).toBe("Personal");
      // Everything else that names the login reads its new name.
      expect(claudeCodeLoginsSnapshot()?.[0]?.label).toBe("Personal");
      // A name is the controller's alone: nothing changes on this computer.
      expect(invokeDesktopExtension.mock.calls.every(([request]) => request.method === "status")).toBe(true);
    });

    it("removes a login from this computer only, and the last one turns Claude Code off here", async () => {
      personLogins = [FIRST, WORK_LOGIN];
      desktopStatus = BOTH_HERE;
      desktopSetsUp();
      await render();
      await press(`credentials-claude-code-login-${WORK}-remove`);
      expect(desktopCalls("removeLogin")).toEqual([expect.objectContaining({ payload: { loginId: WORK } })]);
      expect(loginsClient.deleteClaudeCodeLogin).not.toHaveBeenCalled();
      expect(login(WORK, "status")).toBe("Not set up on this computer");
      expect(login(WORK, "folder")).toBeNull();

      await press(`credentials-claude-code-login-${LOGIN}-remove`);
      expect(text("credentials-claude-code-status")).toBe("Claude Code found. Allow your agents to use it here.");
      expect(login(LOGIN, "status")).toBe("Not set up on this computer");
    });

    it("deletes a login everywhere only after saying what happens to its agents", async () => {
      personLogins = [FIRST, WORK_LOGIN, LAPTOP_LOGIN];
      desktopStatus = BOTH_HERE;
      desktopSetsUp();
      const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValue(true);
      await render();
      await press(`credentials-claude-code-login-${WORK}-delete`);
      expect(confirm).toHaveBeenCalledWith('Delete "Work"? Agents that use it switch to your first login.');
      expect(loginsClient.deleteClaudeCodeLogin).not.toHaveBeenCalled();
      expect(desktopCalls("removeLogin")).toEqual([]);

      // Set up here: removed from this computer first, then deleted.
      await press(`credentials-claude-code-login-${WORK}-delete`);
      expect(desktopCalls("removeLogin")).toEqual([expect.objectContaining({ payload: { loginId: WORK } })]);
      expect(loginsClient.deleteClaudeCodeLogin).toHaveBeenCalledWith(WORK);
      expect(login(WORK)).toBeNull();

      // Not set up here: only deleted.
      await press(`credentials-claude-code-login-${ELSEWHERE}-delete`);
      expect(loginsClient.deleteClaudeCodeLogin).toHaveBeenLastCalledWith(ELSEWHERE);
      expect(desktopCalls("removeLogin")).toHaveLength(1);
      expect(login(ELSEWHERE)).toBeNull();
    });

    it("deletes nothing when Desktop keeps the login because a turn is running", async () => {
      personLogins = [FIRST, WORK_LOGIN];
      desktopStatus = BOTH_HERE;
      invokeDesktopExtension.mockImplementation(async (options: { method: string }) => {
        if (options.method === "status") return desktopStatus;
        throw new Error(NOT_MADE);
      });
      vi.spyOn(window, "confirm").mockReturnValue(true);
      await render();
      await press(`credentials-claude-code-login-${WORK}-delete`);
      expect(text("credentials-claude-code-error")).toBe(
        "Instafy is still working on this computer, so that change was not made.",
      );
      expect(loginsClient.deleteClaudeCodeLogin).not.toHaveBeenCalled();
      expect(login(WORK, "folder")).toBe(WORK_FOLDER);
    });

    it("shows a login this computer still has that the person deleted, to remove from here", async () => {
      personLogins = [FIRST];
      desktopStatus = BOTH_HERE;
      await render();
      expect(login(WORK, "label")).toBe("A login you deleted");
      expect(login(WORK, "folder")).toBe(WORK_FOLDER);
      expect(button(`credentials-claude-code-login-${WORK}-remove`)).not.toBeNull();
      expect(button(`credentials-claude-code-login-${WORK}-rename`)).toBeNull();
      expect(button(`credentials-claude-code-login-${WORK}-delete`)).toBeNull();
    });

    it("says so in place of Add a login once the person has ten", async () => {
      personLogins = [
        FIRST,
        ...Array.from({ length: 9 }, (_, index) => ({
          id: `aaaaaaaa-bbbb-4ccc-8ddd-${String(index).padStart(12, "0")}`,
          label: `Login ${index + 2}`,
          createdAt: "2026-11-05T09:00:00Z",
        })),
      ];
      await render();
      expect(button("credentials-claude-code-login-add")).toBeNull();
      expect(text("credentials-claude-code-login-limit")).toBe("You have 10 Claude Code logins, the most you can have.");
    });

    it("says it couldn't load the logins, and keeps the row's own actions", async () => {
      loginsClient.listClaudeCodeLogins.mockResolvedValue({ success: false, error: "503", code: null });
      await render();
      expect(text("credentials-claude-code-logins-error")).toBe("Instafy couldn't load your Claude Code logins. Try again.");
      expect(button("credentials-claude-code-login-add")).toBeNull();
      expect(button("credentials-claude-code-disable")?.textContent).toBe("Turn off");
      // The list comes back with the next read.
      loginsClient.listClaudeCodeLogins.mockImplementation(async () => ({ success: true, logins: [...personLogins] }));
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      expect(text("credentials-claude-code-logins-error")).toBeNull();
      expect(login(LOGIN, "status")).toBe("Ready.");
    });
  });

  // docs/Local-Engine-Turns.md 11.20: the limit can be lifted before the reset
  // it gave, by an upgrade or another account in that folder. The controller
  // would hold the login all the same, and so would this computer (11.11).
  describe("Try now, beside a login at its plan's limit", () => {
    const TRY = "credentials-claude-code-try-now";
    const HINT =
      "If this login works again, such as after an upgrade, try it now. Its waiting turns will run, and any that still reach the limit will stop and have to be sent again.";
    const LIMIT_AGAIN = "It was still at its limit when tried. Any other waiting turns run once it resets.";
    const STILL_HELD =
      "This computer hasn't tried it yet. It does once its current work ends, or when Instafy Desktop restarts.";
    const resetsAt = new Date(Date.now() + 4 * 24 * 60 * 60_000).toISOString();
    const LIMITED = `Reached its Claude plan's limit. Ready again at ${formatUsageLimitResetTime(Date.parse(resetsAt))}.`;
    const HELD = withLogin({ ready: false, reason: "plan_limit", resetsAt });

    async function wait(ms: number) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
        // Let the read the last timer started finish before the test looks.
        for (let i = 0; i < 5; i += 1) {
          await vi.advanceTimersByTimeAsync(0);
        }
      });
    }

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      personLogins = [{ ...FIRST, limitResetsAt: resetsAt }];
      fetchRuntimeStatus.mockResolvedValue(statusAnswer(HELD));
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("has the login tried again, and says so once this computer has let go of it", async () => {
      const changed = vi.fn();
      await render(undefined, changed);
      expect(text("credentials-claude-code-status")).toBe(LIMITED);
      expect(text(TRY)).toBe(`${HINT}Try now`);
      expect(container.querySelector(`[data-testid="${TRY}"]`)?.closest("details")).toBeNull();
      expect(bannedWordIn(text(TRY) ?? "")).toBeNull();

      await press(`${TRY}-press`);
      expect(loginsClient.clearClaudeCodeLoginLimit).toHaveBeenCalledExactlyOnceWith(LOGIN);
      // The composer's warning about the agents on this login goes by it too.
      expect(changed).toHaveBeenCalledTimes(1);
      // The controller let go. This computer does at its next poll, so until
      // it says so the row says what it did, and that the login is being tried.
      await wait(0);
      expect(text("credentials-claude-code-status")).toBe(LIMITED);
      expect(text(`${TRY}-press`)).toBe("Trying…");
      expect(button(`${TRY}-press`)?.disabled).toBe(true);
      // Nothing else of the row waits for it.
      expect(button(`credentials-claude-code-login-${LOGIN}-rename`)?.disabled).toBe(false);
      await wait(1_000);
      expect(text(`${TRY}-press`)).toBe("Trying…");
      fetchRuntimeStatus.mockResolvedValue(statusAnswer(READY));
      await wait(2_000);
      expect(text("credentials-claude-code-status")).toBe("Ready on this computer.");
      expect(login(LOGIN, "status")).toBe("Ready.");
      expect(text(TRY)).toBeNull();
      // It reads on for a while, since a waiting turn may reach the limit again, and then no more.
      const reads = 1 + 1 + CLAUDE_CODE_SETTLE_DELAYS_MS.length;
      await wait(60_000);
      expect(fetchRuntimeStatus).toHaveBeenCalledTimes(reads);
      await wait(60_000);
      expect(fetchRuntimeStatus).toHaveBeenCalledTimes(reads);
      expect(text("credentials-claude-code-status")).toBe("Ready on this computer.");
    });

    // The computer lets go of the login, a waiting turn starts, reaches the same
    // limit and has it held again, all between two reads.
    it("says that a turn reached the limit again, though this computer always held the login when it was read", async () => {
      await render();
      await press(`${TRY}-press`);
      await wait(0);
      expect(text(`${TRY}-press`)).toBe("Trying…");
      personLogins = [{ ...FIRST, limitResetsAt: resetsAt }];
      await wait(1_000);
      expect(text("credentials-claude-code-status")).toBe(LIMITED);
      expect(text(TRY)).toBe(`${LIMIT_AGAIN}Try now`);
      expect(bannedWordIn(LIMIT_AGAIN)).toBeNull();
      expect(button(`${TRY}-press`)?.disabled).toBe(false);
      const reads = fetchRuntimeStatus.mock.calls.length;
      await wait(60_000);
      expect(fetchRuntimeStatus).toHaveBeenCalledTimes(reads);
      expect(text(TRY)).toBe(`${LIMIT_AGAIN}Try now`);
    });

    it("says so too when the login was ready for a moment, and forgets that at the next limit", async () => {
      await render();
      await press(`${TRY}-press`);
      fetchRuntimeStatus.mockResolvedValue(statusAnswer(READY));
      await wait(1_000);
      expect(text("credentials-claude-code-status")).toBe("Ready on this computer.");
      expect(text(TRY)).toBeNull();
      personLogins = [{ ...FIRST, limitResetsAt: resetsAt }];
      fetchRuntimeStatus.mockResolvedValue(statusAnswer(HELD));
      await wait(9_000);
      expect(text("credentials-claude-code-status")).toBe(LIMITED);
      expect(text(TRY)).toBe(`${LIMIT_AGAIN}Try now`);

      const later = new Date(Date.parse(resetsAt) + 60 * 60_000).toISOString();
      personLogins = [{ ...FIRST, limitResetsAt: later }];
      fetchRuntimeStatus.mockResolvedValue(
        statusAnswer(withLogin({ ready: false, reason: "plan_limit", resetsAt: later })),
      );
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      expect(text(TRY)).toBe(`${HINT}Try now`);
    });

    it("never takes logins it couldn't list for a limit reached again", async () => {
      await render();
      loginsClient.listClaudeCodeLogins.mockResolvedValue({ success: false, error: "503", code: null });
      await press(`${TRY}-press`);
      await wait(1_000);
      expect(text(`${TRY}-press`)).toBe("Trying…");
    });

    it("needs only the controller where this computer has the login ready, as after a restart", async () => {
      fetchRuntimeStatus.mockResolvedValue(statusAnswer(READY));
      await render();
      expect(text("credentials-claude-code-status")).toBe(LIMITED);
      await press(`${TRY}-press`);
      await wait(0);
      expect(text("credentials-claude-code-status")).toBe("Ready on this computer.");
      expect(text(TRY)).toBeNull();
      expect(text("credentials-claude-code-error")).toBeNull();
    });

    it("is there too where only this computer holds the login", async () => {
      personLogins = [FIRST];
      await render();
      expect(text("credentials-claude-code-status")).toBe(LIMITED);
      await press(`${TRY}-press`);
      expect(loginsClient.clearClaudeCodeLoginLimit).toHaveBeenCalledExactlyOnceWith(LOGIN);
    });

    it("says so when this computer still holds the login after a while, and forgets that at the next limit", async () => {
      await render();
      await press(`${TRY}-press`);
      await wait(CLAUDE_CODE_SETTLE_DELAYS_MS.reduce((total, delay) => total + delay, 0));
      expect(text("credentials-claude-code-status")).toBe(LIMITED);
      expect(text(TRY)).toBe(`${STILL_HELD}Try now`);
      expect(bannedWordIn(STILL_HELD)).toBeNull();
      expect(button(`${TRY}-press`)?.disabled).toBe(false);

      // It let go meanwhile, and a turn reached the limit since: that is another one to try.
      const later = new Date(Date.parse(resetsAt) + 60 * 60_000).toISOString();
      personLogins = [{ ...FIRST, limitResetsAt: later }];
      fetchRuntimeStatus.mockResolvedValue(
        statusAnswer(withLogin({ ready: false, reason: "plan_limit", resetsAt: later })),
      );
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      expect(text(TRY)).toBe(`${HINT}Try now`);
    });

    it("gives the controller's refusal in words, and leaves the limit as it is", async () => {
      loginsClient.clearClaudeCodeLoginLimit.mockResolvedValue({ success: false, error: "refused", code: "not_found" });
      await render();
      await press(`${TRY}-press`);
      await wait(0);
      expect(text("credentials-claude-code-error")).toBe("That login is gone. It may have been deleted on another computer.");
      expect(text("credentials-claude-code-status")).toBe(LIMITED);
      expect(text(`${TRY}-press`)).toBe("Try now");
    });

    it("stands beside each of several logins that says it, and no other", async () => {
      const PERSONAL_FOLDER = "/home/sam/.claude-personal";
      const work = { id: WORK, label: "Work", createdAt: "2026-11-02T09:00:00Z", limitResetsAt: resetsAt };
      personLogins = [FIRST, work, { id: ELSEWHERE, label: "Laptop", createdAt: "2026-11-03T09:00:00Z", limitResetsAt: resetsAt }];
      desktopStatus = { ...ON, logins: [{ id: LOGIN, folder: null }, { id: WORK, folder: WORK_FOLDER }] };
      fetchRuntimeStatus.mockResolvedValue(
        statusAnswer({ ...READY, logins: { [LOGIN]: SIGNED_IN, [WORK]: SIGNED_IN } }),
      );
      await render();
      const beside = (id: string) => text(`credentials-claude-code-login-${id}-try-now`);
      expect(text("credentials-claude-code-status")).toBe("1 of 2 logins ready on this computer.");
      expect(text(TRY)).toBeNull();
      expect(beside(LOGIN)).toBeNull();
      expect(beside(WORK)).toBe(`${HINT}Try now`);
      // One set up on another computer alone says that first.
      expect(login(ELSEWHERE, "status")).toBe("Not set up on this computer");
      expect(beside(ELSEWHERE)).toBeNull();
      await press(`credentials-claude-code-login-${WORK}-try-now-press`);
      expect(loginsClient.clearClaudeCodeLoginLimit).toHaveBeenCalledExactlyOnceWith(WORK);
      await wait(0);
      expect(text("credentials-claude-code-status")).toBe("2 of 2 logins ready on this computer.");
      expect(beside(WORK)).toBeNull();

      // A login the person deleted is nobody's to try, though this computer still holds it.
      personLogins = [FIRST];
      desktopStatus = { ...ON, logins: [{ id: LOGIN, folder: null }, { id: WORK, folder: PERSONAL_FOLDER }] };
      fetchRuntimeStatus.mockResolvedValue(
        statusAnswer({
          ...READY,
          logins: { [LOGIN]: SIGNED_IN, [WORK]: { ...SIGNED_IN, ready: false, reason: "plan_limit", resetsAt } },
        }),
      );
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      expect(login(WORK, "label")).toBe("A login you deleted");
      expect(login(WORK, "status")).toBe(LIMITED);
      expect(beside(WORK)).toBeNull();
    });

    it("stops reading once the row has gone", async () => {
      await render();
      await press(`${TRY}-press`);
      await wait(0);
      const reads = fetchRuntimeStatus.mock.calls.length;
      await act(async () => root.unmount());
      root = createRoot(container);
      await wait(60_000);
      expect(fetchRuntimeStatus).toHaveBeenCalledTimes(reads);
    });
  });

  // Turning it on alters the running runtime's grant, so Desktop replaces that
  // runtime before it answers (docs/Local-Engine-Turns.md 4.3); the new one is
  // listed only once it has registered with the controller.
  describe("while Desktop replaces this computer's runtime after a change", () => {
    const replacementId = (n: number) => `aaaaaaaa-bbbb-4ccc-8ddd-${String(n).padStart(12, "0")}`;
    const NEW_RUNTIME_ID = replacementId(1);
    const STATUS = "credentials-claude-code-status";
    let replacements = 0;

    function listing(runtimeId: string, claudeCode: ControllerRuntimeClaudeCode | null): FetchRuntimeStatusResult {
      return {
        runtimes: [{ runtimeId, status: "online", claudeCode } as never],
        preferredRuntimeId: null,
        claudeCodeLane: true,
      };
    }

    async function wait(ms: number) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
        // Let the read the last timer started finish before the test looks.
        for (let i = 0; i < 5; i += 1) {
          await vi.advanceTimersByTimeAsync(0);
        }
      });
    }

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      replacements = 0;
      personLogins = [];
      desktopStatus = { supported: true, found: true, consented: false, path: CLAUDE };
      // The running runtime was started with no grant: listed, reporting nothing.
      fetchRuntimeStatus.mockResolvedValue(listing(RUNTIME_ID, null));
      invokeDesktopExtension.mockImplementation(async (options: { method: string }) => {
        if (options.method === "status") return desktopStatus;
        if (options.method === "enable") {
          // Desktop records the consent, and has replaced the runtime when it answers.
          desktopStatus = { ...desktopStatus, consented: true, logins: [{ id: LOGIN, folder: null }] };
          if (desktopRuntime.running) {
            replacements += 1;
            desktopRuntime = { running: true, projectId: PROJECT_ID, runtimeId: replacementId(replacements) };
          }
          return desktopStatus;
        }
        throw new Error("unexpected");
      });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("says it is checking this computer, then the new runtime's readiness, and stops reading", async () => {
      await render();
      expect(text(STATUS)).toBe("Claude Code found. Allow your agents to use it here.");

      await press("credentials-claude-code-enable");
      // Not "Start this space on this computer": the space runs, on a runtime not listed yet.
      expect(text(STATUS)).toBe("Checking this computer…");
      // Nor the sign-in note yet: the new runtime may report the sign-in it asks for.
      expect(text("credentials-claude-code-first-use")).toBeNull();
      await wait(1_000);
      expect(text(STATUS)).toBe("Checking this computer…");

      fetchRuntimeStatus.mockResolvedValue(listing(NEW_RUNTIME_ID, READY));
      await wait(2_000);
      expect(text(STATUS)).toBe("Ready on this computer.");
      expect(text("credentials-claude-code-first-use")).toBeNull();
      const reads = fetchRuntimeStatus.mock.calls.length;
      await wait(60_000);
      expect(fetchRuntimeStatus.mock.calls.length).toBe(reads);
      expect(text(STATUS)).toBe("Ready on this computer.");
    });

    it("checks a runtime started since the row last read, as one started while Your AI is open", async () => {
      // The row read when this computer ran no runtime.
      desktopRuntime = { running: false };
      Object.assign(window, { __INSTAFY_ACTIVE_PROJECT_ID__: PROJECT_ID });
      fetchRuntimeStatus.mockResolvedValue(statusAnswer(null, { listed: false }));
      await render();
      expect(text(STATUS)).toBe("Claude Code found. Allow your agents to use it here.");

      // The space starts on this computer, and nothing makes the row read again.
      desktopRuntime = { running: true, projectId: PROJECT_ID, runtimeId: RUNTIME_ID };
      fetchRuntimeStatus.mockResolvedValue(listing(RUNTIME_ID, null));
      await press("credentials-claude-code-enable");
      expect(text(STATUS)).toBe("Checking this computer…");

      fetchRuntimeStatus.mockResolvedValue(listing(NEW_RUNTIME_ID, READY));
      await wait(1_000);
      expect(text(STATUS)).toBe("Ready on this computer.");
    });

    it("goes on checking through a later action that replaces nothing, until the new runtime is listed", async () => {
      await render();
      await press("credentials-claude-code-enable");
      expect(text(STATUS)).toBe("Checking this computer…");

      // Find while it checks: Desktop keeps the runtime it just started.
      invokeDesktopExtension.mockImplementation(async (options: { method: string }) => {
        if (options.method === "status") return desktopStatus;
        if (options.method === "detect") return desktopStatus;
        throw new Error("unexpected");
      });
      await press("credentials-claude-code-detect");
      expect(text(STATUS)).toBe("Checking this computer…");

      fetchRuntimeStatus.mockResolvedValue(listing(NEW_RUNTIME_ID, READY));
      await wait(1_000);
      expect(text(STATUS)).toBe("Ready on this computer.");
    });

    it("goes on checking after a change Desktop refused, while the new runtime registers", async () => {
      await render();
      await press("credentials-claude-code-enable");
      expect(text(STATUS)).toBe("Checking this computer…");

      // Locate while it checks, and the person keeps the work going.
      invokeDesktopExtension.mockImplementation(async (options: { method: string }) => {
        if (options.method === "status") return desktopStatus;
        if (options.method === "locate") throw new Error(NOT_MADE);
        throw new Error("unexpected");
      });
      await press("credentials-claude-code-locate");
      expect(text("credentials-claude-code-error")).toBe(
        "Instafy is still working on this computer, so that change was not made.",
      );
      expect(text(STATUS)).toBe("Checking this computer…");

      fetchRuntimeStatus.mockResolvedValue(listing(NEW_RUNTIME_ID, READY));
      await wait(1_000);
      expect(text(STATUS)).toBe("Ready on this computer.");
    });

    it("doesn't wait when a read after the change fails but Desktop kept its runtime", async () => {
      invokeDesktopExtension.mockImplementation(async (options: { method: string }) => {
        if (options.method === "status") return desktopStatus;
        if (options.method === "enable") {
          desktopStatus = { ...desktopStatus, consented: true, logins: [{ id: LOGIN, folder: null }] };
          return desktopStatus;
        }
        throw new Error("unexpected");
      });
      await render();
      const before = fetchRuntimeStatus.mock.calls.length;
      fetchRuntimeStatus.mockRejectedValueOnce(new Error("offline"));
      await press("credentials-claude-code-enable");
      expect(text(STATUS)).not.toBe("Checking this computer…");
      await wait(60_000);
      expect(fetchRuntimeStatus.mock.calls.length - before).toBe(1);
    });

    it("stops after about 30 seconds when no new runtime is listed", async () => {
      await render();
      const before = fetchRuntimeStatus.mock.calls.length;
      await press("credentials-claude-code-enable");
      expect(text(STATUS)).toBe("Checking this computer…");
      await wait(29_000);
      expect(text(STATUS)).toBe("Checking this computer…");
      await wait(1_000);
      expect(text(STATUS)).toBe("Start this space on this computer to check it here.");
      // The read with Desktop's answer, then one after each wait.
      expect(fetchRuntimeStatus.mock.calls.length - before).toBe(1 + 7);
      await wait(60_000);
      expect(fetchRuntimeStatus.mock.calls.length - before).toBe(1 + 7);
    });

    it("doesn't wait when Desktop kept its runtime, as it keeps a Personal Browser one", async () => {
      invokeDesktopExtension.mockImplementation(async (options: { method: string }) => {
        if (options.method === "status") return desktopStatus;
        if (options.method === "enable") {
          desktopStatus = { ...desktopStatus, consented: true, logins: [{ id: LOGIN, folder: null }] };
          return desktopStatus;
        }
        throw new Error("unexpected");
      });
      await render();
      const before = fetchRuntimeStatus.mock.calls.length;
      await press("credentials-claude-code-enable");
      expect(text(STATUS)).toBe(
        "Claude Code isn't ready on this computer yet. It's checked again when this space starts.",
      );
      await wait(60_000);
      expect(fetchRuntimeStatus.mock.calls.length - before).toBe(1);
    });

    it("doesn't wait when the runtime Desktop was to start in its place didn't start", async () => {
      invokeDesktopExtension.mockImplementation(async (options: { method: string }) => {
        if (options.method === "status") return desktopStatus;
        if (options.method === "enable") {
          // The change was made, and the replacement didn't start.
          desktopStatus = { ...desktopStatus, consented: true, logins: [{ id: LOGIN, folder: null }] };
          desktopRuntime = { running: false };
          return desktopStatus;
        }
        throw new Error("unexpected");
      });
      Object.assign(window, { __INSTAFY_ACTIVE_PROJECT_ID__: PROJECT_ID });
      await render();
      const before = fetchRuntimeStatus.mock.calls.length;
      await press("credentials-claude-code-enable");
      expect(text(STATUS)).toBe("Start this space on this computer to check it here.");
      await wait(60_000);
      expect(fetchRuntimeStatus.mock.calls.length - before).toBe(1);
    });

    it("reads once when this computer runs no runtime, since nothing starts until the space does", async () => {
      desktopRuntime = { running: false };
      Object.assign(window, { __INSTAFY_ACTIVE_PROJECT_ID__: PROJECT_ID });
      fetchRuntimeStatus.mockResolvedValue(statusAnswer(null, { listed: false }));
      await render();
      const before = fetchRuntimeStatus.mock.calls.length;
      await press("credentials-claude-code-enable");
      expect(text(STATUS)).toBe("Start this space on this computer to check it here.");
      await wait(60_000);
      expect(fetchRuntimeStatus.mock.calls.length - before).toBe(1);
    });

    it("ends the reads when the row goes away, or another action begins", async () => {
      await render();
      await press("credentials-claude-code-enable");
      expect(text(STATUS)).toBe("Checking this computer…");
      // Turn off while it checks: that change leaves it off, so nothing more is read for the first one.
      invokeDesktopExtension.mockImplementation(async (options: { method: string }) => {
        if (options.method === "status") return desktopStatus;
        if (options.method === "disable") {
          desktopStatus = { ...desktopStatus, consented: false, logins: [] };
          return desktopStatus;
        }
        throw new Error("unexpected");
      });
      await press("credentials-claude-code-disable");
      expect(text(STATUS)).toBe("Claude Code found. Allow your agents to use it here.");
      const afterOff = fetchRuntimeStatus.mock.calls.length;
      await wait(60_000);
      expect(fetchRuntimeStatus.mock.calls.length).toBe(afterOff);

      // Unmounted while checking: no read after it.
      desktopStatus = { ...desktopStatus, consented: false, logins: [] };
      personLogins = [];
      invokeDesktopExtension.mockImplementation(async (options: { method: string }) => {
        if (options.method === "status") return desktopStatus;
        if (options.method === "enable") {
          desktopStatus = { ...desktopStatus, consented: true, logins: [{ id: LOGIN, folder: null }] };
          replacements += 1;
          desktopRuntime = { running: true, projectId: PROJECT_ID, runtimeId: replacementId(replacements) };
          return desktopStatus;
        }
        throw new Error("unexpected");
      });
      await render();
      await press("credentials-claude-code-enable");
      expect(text(STATUS)).toBe("Checking this computer…");
      await act(async () => root.unmount());
      const atUnmount = fetchRuntimeStatus.mock.calls.length;
      await wait(60_000);
      expect(fetchRuntimeStatus.mock.calls.length).toBe(atUnmount);
      root = createRoot(container);
    });
  });
});
