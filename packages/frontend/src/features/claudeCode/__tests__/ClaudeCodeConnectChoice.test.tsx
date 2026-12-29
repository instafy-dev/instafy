// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaudeCodeConnectChoice, isClaudeCodeOfferedHere } from "../ClaudeCodeConnectChoice";
import { CLAUDE_CODE_COPY } from "../claudeCodeCopy";
import { forgetClaudeCodeDesktopRefusalForTests } from "../claudeCodeDesktop";
import { setClaudeCodeLoginsLoaderForTests } from "../claudeCodeLoginsStore";
import { bannedWordIn } from "./claudeCodeBannedWords";

// Claude Code among the AIs a chat offers to connect (docs/Local-Engine-Turns.md
// 5.4). Desktop and the controller are the test's own.
const loginsClient = vi.hoisted(() => ({
  listClaudeCodeLogins: vi.fn(),
  createClaudeCodeLogin: vi.fn(),
  deleteClaudeCodeLogin: vi.fn(),
}));
vi.mock("../../../services/runtimeController/claudeCodeLogins", () => ({
  ...loginsClient,
  normalizeClaudeCodeLoginLabel: (label: string) => label,
}));
vi.mock("../claudeCodeLoginsViewer", () => ({ watchClaudeCodeLoginsViewer: () => {} }));

const CONTROLLER_URL = "https://controller.example.test";
const FIRST = { id: "6f1c2a43-7b7e-4c51-9a0e-2d4b1f6a8c01", label: "Claude Code", createdAt: "2026-11-01T09:00:00Z" };
const WORK = { id: "0b8e5d27-91a4-4f6c-b3d2-5e7a9c1f4e02", label: "Work", createdAt: "2026-11-20T09:00:00Z" };

type Login = typeof FIRST;
type DesktopAnswer = {
  supported: boolean;
  found: boolean;
  consented: boolean;
  problem?: string;
  logins?: Array<{ id: string; folder: string | null }>;
};

const OFF: DesktopAnswer = { supported: true, found: true, consented: false, logins: [] };
const onFor = (...logins: Login[]): DesktopAnswer => ({
  ...OFF,
  consented: true,
  logins: logins.map(({ id }) => ({ id, folder: null })),
});

let desktop: DesktopAnswer;
let personLogins: Login[];
let invokeDesktopExtension: ReturnType<typeof vi.fn>;
/** What Desktop's module answers to anything but `status`. */
let answer: (request: { method: string; input?: { login?: { loginId?: string } } }) => DesktopAnswer | Promise<DesktopAnswer>;

function giveDesktop() {
  Object.assign(window, { instafyDesktop: { invokeDesktopExtension } });
}

beforeEach(() => {
  forgetClaudeCodeDesktopRefusalForTests();
  setClaudeCodeLoginsLoaderForTests(null);
  desktop = OFF;
  personLogins = [];
  answer = ({ method }) => {
    throw new Error(`unexpected ${method}`);
  };
  invokeDesktopExtension = vi.fn(async (request) => (request.method === "status" ? desktop : (desktop = await answer(request))));
  loginsClient.listClaudeCodeLogins.mockReset().mockImplementation(async () => ({ success: true, logins: [...personLogins] }));
  loginsClient.createClaudeCodeLogin.mockReset().mockImplementation(async () => {
    personLogins = [...personLogins, FIRST];
    return { success: true, login: FIRST };
  });
  loginsClient.deleteClaudeCodeLogin.mockReset().mockImplementation(async (id: string) => {
    personLogins = personLogins.filter((login) => login.id !== id);
    return { success: true };
  });
  giveDesktop();
});

afterEach(() => {
  delete (window as { instafyDesktop?: unknown }).instafyDesktop;
  setClaudeCodeLoginsLoaderForTests(null);
});

const desktopMethods = () => invokeDesktopExtension.mock.calls.map(([request]) => request.method as string);

describe("where Claude Code is offered", () => {
  const ask = (lane: boolean | null) => {
    const fetchRuntimeStatus = vi.fn(async () =>
      lane === null ? null : { runtimes: [], preferredRuntimeId: null, ...(lane ? { claudeCodeLane: true as const } : {}) });
    return {
      fetchRuntimeStatus,
      offered: isClaudeCodeOfferedHere({ projectId: "space", fetchRuntimeStatus, resolveControllerUrl: async () => CONTROLLER_URL }),
    };
  };

  it("is offered in Desktop where its module is supported, for a person the lane covers", async () => {
    const { offered, fetchRuntimeStatus } = ask(true);
    expect(await offered).toBe(true);
    expect(fetchRuntimeStatus).toHaveBeenCalledWith(expect.objectContaining({ projectId: "space" }));
    expect(invokeDesktopExtension).toHaveBeenCalledWith(expect.objectContaining({ method: "status", controllerUrl: CONTROLLER_URL }));
    // Found or not, on or off: choosing it is what looks for it and turns it on.
    desktop = { ...OFF, found: false };
    expect(await ask(true).offered).toBe(true);
  });

  it("is not offered to a person the lane doesn't cover, nor while the controller can't say", async () => {
    expect(await ask(false).offered).toBe(false);
    expect(await ask(null).offered).toBe(false);
  });

  it("is not offered where Desktop can't run it, or outside Desktop, and asks the controller nothing then", async () => {
    desktop = { supported: false, found: false, consented: false };
    const unsupported = ask(true);
    expect(await unsupported.offered).toBe(false);
    expect(unsupported.fetchRuntimeStatus).not.toHaveBeenCalled();
    delete (window as { instafyDesktop?: unknown }).instafyDesktop;
    const web = ask(true);
    expect(await web.offered).toBe(false);
    expect(web.fetchRuntimeStatus).not.toHaveBeenCalled();
  });
});

describe("choosing Claude Code", () => {
  let container: HTMLDivElement;
  let root: Root;
  const onReady = vi.fn(async () => {});
  const onBusyChange = vi.fn();

  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    onReady.mockClear();
    onBusyChange.mockClear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () =>
      root.render(
        <ClaudeCodeConnectChoice
          agentName="Octo"
          isDisabled={false}
          resolveControllerUrl={async () => CONTROLLER_URL}
          onBusyChange={onBusyChange}
          onReady={onReady}
        />,
      ),
    );
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  const row = () => container.querySelector<HTMLElement>('[data-testid="credentials-connect-choice-claude-code"]')!;
  const press = () => act(async () => row().click());
  const problem = () => container.querySelector('[role="alert"]')?.textContent ?? null;

  it("says whose sign-in it uses and for which agent, and promises nothing about price", () => {
    expect(row().textContent).toContain("Claude Code on this computer");
    expect(row().textContent).toContain("Octo uses your own Claude Code sign-in here, under Anthropic's current terms.");
    expect(bannedWordIn(row().textContent ?? "")).toBeNull();
  });

  it("turns it on through Desktop's dialog for a new person, with a first login, and hands it over", async () => {
    answer = ({ method }) => {
      expect(method).toBe("enable");
      return onFor(FIRST);
    };
    await press();
    expect(desktopMethods()).toEqual(["status", "enable"]);
    expect(loginsClient.createClaudeCodeLogin).toHaveBeenCalledExactlyOnceWith("Claude Code");
    // Their first login is the one an agent that names none runs on.
    expect(onReady).toHaveBeenCalledExactlyOnceWith({ claudeCodeLoginId: null });
    expect(problem()).toBeNull();
    expect(onBusyChange.mock.calls).toEqual([[true], [false]]);
  });

  it("changes nothing when the person says no to the dialog", async () => {
    answer = () => OFF;
    await press();
    expect(onReady).not.toHaveBeenCalled();
    expect(loginsClient.deleteClaudeCodeLogin).toHaveBeenCalledExactlyOnceWith(FIRST.id);
    expect(personLogins).toEqual([]);
    expect(problem()).toBeNull();
    expect(row().textContent).toContain("Use");
  });

  it("looks for the program first where Desktop hasn't found it", async () => {
    desktop = { ...OFF, found: false };
    answer = ({ method }) => (method === "detect" ? OFF : onFor(FIRST));
    await press();
    expect(desktopMethods()).toEqual(["status", "detect", "enable"]);
    expect(onReady).toHaveBeenCalledOnce();
  });

  it("says what to do when this computer has no Claude Code, and asks for no consent", async () => {
    desktop = { ...OFF, found: false };
    answer = () => ({ ...OFF, found: false, problem: "not_found" });
    await press();
    expect(desktopMethods()).toEqual(["status", "detect"]);
    expect(problem()).toBe(CLAUDE_CODE_COPY.connect.notFound);
    expect(loginsClient.createClaudeCodeLogin).not.toHaveBeenCalled();
    expect(onReady).not.toHaveBeenCalled();
  });

  it("gives Desktop's reason for a copy it won't use, and where Find and Locate are", async () => {
    desktop = { ...OFF, found: false };
    answer = () => ({ ...OFF, found: false, problem: "writable_by_others" });
    await press();
    expect(problem()).toMatch(/ Find and Locate… are in Your AI, under Claude Code on this computer\.$/u);
    expect(problem()).not.toContain(CLAUDE_CODE_COPY.connect.notFound);
  });

  it("asks nothing where it is on already, and names a login that isn't the person's first", async () => {
    personLogins = [FIRST, WORK];
    desktop = onFor(WORK);
    await press();
    expect(desktopMethods()).toEqual(["status"]);
    expect(onReady).toHaveBeenCalledExactlyOnceWith({ claudeCodeLoginId: WORK.id });
    desktop = onFor(FIRST, WORK);
    await press();
    expect(onReady).toHaveBeenLastCalledWith({ claudeCodeLoginId: null });
  });

  it("sends the person to Your AI when none of their logins is set up here", async () => {
    personLogins = [WORK];
    desktop = onFor(FIRST);
    await press();
    expect(problem()).toBe(CLAUDE_CODE_COPY.connect.noLoginHere);
    expect(onReady).not.toHaveBeenCalled();
  });

  it("says so when the person's logins can't be read, and works on the next press", async () => {
    loginsClient.listClaudeCodeLogins.mockResolvedValueOnce({ success: false, error: "offline" });
    answer = () => onFor(FIRST);
    await press();
    expect(problem()).toBe(CLAUDE_CODE_COPY.yourAi.logins.errors.listFailed);
    expect(onBusyChange).toHaveBeenLastCalledWith(false);
    await press();
    expect(problem()).toBeNull();
    expect(onReady).toHaveBeenCalledOnce();
  });

  it("gives Desktop's own words for a refusal, and a sentence of its own when Desktop gives none", async () => {
    const refuse = (words: string) => () => {
      throw new Error(`Error invoking remote method 'instafy:desktopExtensionInvoke': Error: ${words}`);
    };
    answer = refuse("Instafy is still working on this computer.");
    await press();
    expect(problem()).toBe("Instafy is still working on this computer.");
    answer = refuse('{"code":"E_FAIL"}');
    await press();
    expect(problem()).toBe(CLAUDE_CODE_COPY.yourAi.actionFailed);
    // The login made for a set-up that failed is gone again.
    expect(personLogins).toEqual([]);
    expect(onReady).not.toHaveBeenCalled();
  });

  it("takes no second press while it is being set up", async () => {
    let settle: (value: DesktopAnswer) => void = () => {};
    answer = () => new Promise<DesktopAnswer>((resolve) => { settle = resolve; });
    await press();
    expect(row().textContent).toContain("Setting up…");
    expect(onBusyChange.mock.calls).toEqual([[true]]);
    await press();
    expect(desktopMethods()).toEqual(["status", "enable"]);
    await act(async () => settle(onFor(FIRST)));
    expect(onReady).toHaveBeenCalledOnce();
  });
});
