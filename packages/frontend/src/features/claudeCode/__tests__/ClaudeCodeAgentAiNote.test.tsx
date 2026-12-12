// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FrontendTurnEngineAgentAiNoteProps } from "../../frontendFeatureModule";
import type { ControllerRuntimeStatusEntry } from "../../../services/runtimeController/runtimes";
import { ClaudeCodeAgentAiNote } from "../ClaudeCodeAgentAiNote";
import { forgetClaudeCodeDesktopRefusalForTests } from "../claudeCodeDesktop";
import { bannedWordIn } from "./claudeCodeBannedWords";

// docs/Local-Engine-Turns.md 11.14: in Desktop, on a computer where Claude
// Code isn't set up, the agent editor says where to set it up.

const CONTROLLER_URL = "https://controller.example.test";

describe("the agent editor's note under Claude Code", () => {
  let container: HTMLDivElement;
  let root: Root;
  let invokeDesktopExtension: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    forgetClaudeCodeDesktopRefusalForTests();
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
    expect(container.querySelector("summary")?.textContent).toBe("Show setup steps");
    expect(container.textContent).toContain("Use Claude Code on this computer");
    expect(invokeDesktopExtension).not.toHaveBeenCalled();
  });

  it("names only a computer reporting the chosen login signed out, and defers to a ready one", async () => {
    delete (window as { instafyDesktop?: unknown }).instafyDesktop;
    const signInId = "83aed935-ec8b-48c0-b896-98a008352419";
    const computer = (displayName: string, signedIn: boolean): ControllerRuntimeStatusEntry => ({
      runtimeId: displayName, displayName, status: "online", provider: "local", idleTtlSeconds: 0,
      health: "online", isLocal: true, isPreferred: false,
      claudeCode: {
        ready: true, reason: null, cli: "2.1.320", verified: true,
        logins: { [signInId]: { ready: true, signedIn, planSignIn: false, resetsAt: null, reason: null } },
      },
    });
    const runtimeStatus = {
      preferredRuntimeId: null, runtimes: [computer("Studio Mac", false)], claudeCodeLane: true as const,
    };
    await render({ runtimeStatus, signInId });
    expect(note()).toContain("Sign in to Claude Code on Studio Mac");
    await render({ runtimeStatus, signInId: "other" });
    expect(container.textContent).toBe("");
    await render({ runtimeStatus: { ...runtimeStatus, claudeCodeLane: undefined }, signInId });
    expect(container.textContent).toBe("");
    runtimeStatus.runtimes.push(computer("Laptop", true));
    await render({ runtimeStatus, signInId });
    expect(note()).toBeNull();
  });

  it("says nothing where it is set up, where Desktop can't run it, or outside Desktop", async () => {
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
