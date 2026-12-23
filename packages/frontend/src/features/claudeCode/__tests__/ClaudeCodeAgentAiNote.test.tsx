// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FrontendTurnEngineAgentAiNoteProps } from "../../frontendFeatureModule";
import type { ControllerRuntimeClaudeCodeLogin, ControllerRuntimeStatusEntry } from "../../../services/runtimeController/runtimes";
import { ClaudeCodeAgentAiNote } from "../ClaudeCodeAgentAiNote";
import { forgetClaudeCodeDesktopRefusalForTests, forgetClaudeCodeRuntimesHereForTests } from "../claudeCodeDesktop";
import { bannedWordIn } from "./claudeCodeBannedWords";

// docs/Local-Engine-Turns.md 11.14: in Desktop, on a computer where Claude
// Code isn't set up, the agent editor says where to set it up.

const CONTROLLER_URL = "https://controller.example.test";
const signInId = "83aed935-ec8b-48c0-b896-98a008352419";
const computer = (displayName: string, login: Partial<ControllerRuntimeClaudeCodeLogin>): ControllerRuntimeStatusEntry => ({
  runtimeId: displayName,
  displayName,
  status: "online",
  provider: "local",
  idleTtlSeconds: 0,
  health: "online",
  isLocal: true,
  isPreferred: false,
  claudeCode: {
    ready: true,
    reason: null,
    cli: "2.1.320",
    verified: true,
    logins: { [signInId]: { ready: true, signedIn: null, planSignIn: false, resetsAt: null, reason: null, ...login } },
  },
});

describe("the agent editor's note under Claude Code", () => {
  let container: HTMLDivElement;
  let root: Root;
  let invokeDesktopExtension: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    forgetClaudeCodeDesktopRefusalForTests();
    forgetClaudeCodeRuntimesHereForTests();
    invokeDesktopExtension = vi.fn(async () => ({ supported: true, found: false, consented: false }));
    Object.assign(window, { instafyDesktop: { invokeDesktopExtension } });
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

  async function render(props: Partial<FrontendTurnEngineAgentAiNoteProps> = {}) {
    await act(async () => root.unmount());
    root = createRoot(container);
    await act(async () => {
      root.render(<ClaudeCodeAgentAiNote {...props} resolveControllerUrl={async () => CONTROLLER_URL} />);
    });
  }

  const note = () => container.querySelector('[data-testid="agent-profile-claude-code-set-up"]')?.textContent ?? null;

  it("points to Your AI's row where this computer hasn't set Claude Code up", async () => {
    await render();
    expect(note()).toBe(
      "Claude Code isn't set up on this computer yet. Set it up in Connections, under Claude Code on this computer.",
    );
    expect(bannedWordIn(note() ?? "")).toBeNull();
    // Desktop is asked about the controller Studio talks to.
    expect(invokeDesktopExtension).toHaveBeenCalledWith(
      expect.objectContaining({ extensionId: "claude-code", method: "status", controllerUrl: CONTROLLER_URL }),
    );
  });

  it("explains desktop setup on a phone only after confirming the login list is empty", async () => {
    delete (window as { instafyDesktop?: unknown }).instafyDesktop;
    const runtimeStatus = { preferredRuntimeId: null, runtimes: [], claudeCodeLane: true as const };
    await render({ runtimeStatus });
    expect(note()).toBeNull();
    await render({ runtimeStatus, signInId: null });
    expect(note()).toContain("No Claude Code login yet");
    expect(note()).toContain("Instafy Desktop on your Mac");
    expect(container.querySelector("summary")?.textContent).toBe("Show setup steps");
    expect(container.textContent).toContain("Use Claude Code on this computer");
    expect(invokeDesktopExtension).not.toHaveBeenCalled();
  });

  it("shows a phone how to use an existing login without creating another or naming an offline Mac", async () => {
    delete (window as { instafyDesktop?: unknown }).instafyDesktop;
    const runtimes: ControllerRuntimeStatusEntry[] = [];
    const runtimeStatus = { preferredRuntimeId: null, runtimes, claudeCodeLane: true as const };
    await render({ runtimeStatus, signInId });
    expect(note()).toContain("start this space in Instafy Desktop on your Mac");
    const details = container.querySelector("details");
    expect(details?.open).toBe(false);
    details?.querySelector("summary")?.click();
    expect(details?.open).toBe(true);
    expect(details?.textContent).toContain("Your AI → Connections → Claude Code on this computer → Manage");
    expect(details?.textContent).toContain("Set up on this computer");
    expect(details?.textContent).not.toContain("Use Claude Code on this computer");
    runtimes.push({ ...computer("Office Mac", { signedIn: false }), health: "offline" });
    await render({ runtimeStatus, signInId });
    expect(note()).toContain("start this space");
    expect(container.textContent).not.toContain("Office Mac");
    expect(invokeDesktopExtension).not.toHaveBeenCalled();
  });

  it("distinguishes a setup problem from a plan limit on a phone", async () => {
    delete (window as { instafyDesktop?: unknown }).instafyDesktop;
    const runtimeStatus = {
      preferredRuntimeId: null,
      runtimes: [computer("Studio Mac", { ready: false, reason: "binary_unsafe" })],
      claudeCodeLane: true as const,
    };
    await render({ runtimeStatus, signInId });
    expect(note()).toContain("Check this login in Instafy Desktop");
    expect(container.textContent).toContain("Manage");
    runtimeStatus.runtimes = [computer("Studio Mac", { ready: false, reason: "plan_limit", resetsAt: "2099-01-01T00:00:00Z" })];
    await render({ runtimeStatus, signInId });
    expect(note()).toContain("usage limit");
    expect(container.querySelector("details")).toBeNull();
  });

  it("names only a computer reporting the chosen login signed out, and defers to a ready one", async () => {
    delete (window as { instafyDesktop?: unknown }).instafyDesktop;
    const runtimeStatus = {
      preferredRuntimeId: null,
      runtimes: [computer("Studio Mac", { signedIn: false })],
      claudeCodeLane: true as const,
    };
    await render({ runtimeStatus, signInId });
    expect(note()).toContain("Sign in to Claude Code on Studio Mac");
    expect(container.textContent).toContain("Follow the sign-in instructions for this login");
    await render({ runtimeStatus, signInId: "other" });
    expect(note()).toContain("start this space");
    expect(container.textContent).not.toContain("Studio Mac");
    await render({ runtimeStatus: { ...runtimeStatus, claudeCodeLane: undefined }, signInId });
    expect(container.textContent).toBe("");
    runtimeStatus.runtimes.push(computer("Laptop", { signedIn: true }));
    await render({ runtimeStatus, signInId });
    expect(note()).toBeNull();
    runtimeStatus.runtimes = [computer("Laptop", { signedIn: null })];
    await render({ runtimeStatus, signInId });
    expect(note()).toBeNull();
  });

  // Studio names every runtime Desktop starts "Instafy Desktop"
  // (runtime/desktopSpaceStart.ts): the app, never a computer to sign in on.
  it("names this computer to a person at it, and never Instafy Desktop as a computer", async () => {
    const mac = computer("Instafy Desktop", { signedIn: false });
    const runtimeStatus = { preferredRuntimeId: null, runtimes: [mac], claudeCodeLane: true as const };
    invokeDesktopExtension.mockResolvedValue({ supported: true, found: true, consented: true });
    Object.assign(window, {
      instafyDesktop: {
        invokeDesktopExtension,
        desktopRuntimeStatus: async () => ({ running: true, projectId: "project-1", runtimeId: mac.runtimeId }),
      },
    });
    await render({ runtimeStatus, signInId });
    expect(note()).toBe("Sign in to Claude Code on this computer to use this login.");
    expect(container.querySelector("details")?.textContent).toContain(
      "Open Your AI → Connections → Claude Code on this computer → Manage.",
    );
    expect(container.textContent).not.toMatch(/that Mac|Instafy Desktop/);

    // On a phone, or at another computer.
    forgetClaudeCodeRuntimesHereForTests();
    delete (window as { instafyDesktop?: unknown }).instafyDesktop;
    await render({ runtimeStatus, signInId });
    expect(note()).toBe("Sign in to Claude Code on your computer to use this login.");
    expect(container.querySelector("details")?.textContent).toContain("On that Mac, open Instafy Desktop");
    expect(bannedWordIn(container.textContent ?? "")).toBeNull();
  });

  // Claude Code runs only in Instafy Desktop on a Mac (docs/Local-Engine-Turns.md
  // D18): Desktop on Windows or Linux says so, and Your AI has no row there.
  it("tells a person in Instafy Desktop on Windows or Linux what the web does, since it can't run Claude Code", async () => {
    invokeDesktopExtension.mockResolvedValue({ supported: false, found: false, consented: false });
    const runtimeStatus = { preferredRuntimeId: null, runtimes: [] as ControllerRuntimeStatusEntry[], claudeCodeLane: true as const };
    await render({ runtimeStatus, signInId });
    expect(invokeDesktopExtension).toHaveBeenCalled();
    expect(note()).toBe("To use this login, start this space in Instafy Desktop on your Mac.");
    // They are in Instafy Desktop: the steps say which one.
    expect(container.querySelector("details")?.textContent).toContain("In Instafy Desktop on your Mac, open Your AI");

    runtimeStatus.runtimes = [computer("Studio Mac", { ready: false, reason: "binary_unsafe" })];
    await render({ runtimeStatus, signInId });
    expect(note()).toBe("Claude Code isn’t ready. Check this login in Instafy Desktop on your Mac.");
    runtimeStatus.runtimes = [computer("Studio Mac", { ready: false, reason: "plan_limit", resetsAt: "2099-01-01T00:00:00Z" })];
    await render({ runtimeStatus, signInId });
    expect(note()).toContain("usage limit");
    expect(bannedWordIn(container.textContent ?? "")).toBeNull();
  });

  it("shows that advice on no Mac: not where Claude Code is set up, nor before Desktop answered, nor when it gave no answer", async () => {
    const runtimeStatus = { preferredRuntimeId: null, runtimes: [], claudeCodeLane: true as const };
    let answer = null as ((status: unknown) => void) | null;
    invokeDesktopExtension.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    await render({ runtimeStatus, signInId });
    expect(container.innerHTML).toBe("");
    await act(async () => answer?.({ supported: true, found: true, consented: true }));
    expect(container.innerHTML).toBe("");

    // A Desktop without the module refuses the read.
    invokeDesktopExtension.mockRejectedValue(new Error("unknown extension"));
    await render({ runtimeStatus, signInId });
    expect(container.innerHTML).toBe("");
  });

  it("shows no remote advice without an account status", async () => {
    invokeDesktopExtension.mockResolvedValue({ supported: true, found: true, consented: true });
    await render();
    expect(container.innerHTML).toBe("");

    invokeDesktopExtension.mockResolvedValue({ supported: false, found: false, consented: false });
    await render();
    expect(container.innerHTML).toBe("");

    delete (window as { instafyDesktop?: unknown }).instafyDesktop;
    await render();
    expect(container.innerHTML).toBe("");
  });
});
