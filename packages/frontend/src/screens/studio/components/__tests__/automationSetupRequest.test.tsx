// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "../../types";
import { ActionRequestOrPreviewEntry } from "../ActionRequestOrPreviewEntry";

const tabs = vi.hoisted(() => ({ requestUrlPush: vi.fn(), openPanelTab: vi.fn() }));
const project = vi.hoisted(() => ({ activeProjectId: "space-a" }));
vi.mock("../../../../workspace/WorkspaceTabsProvider", () => ({ useWorkspaceTabs: () => tabs }));
vi.mock("../../../../projects/useProjects", () => ({ useProjects: () => project }));
vi.mock("../MultiAgentPlanEntry", async () => ({
  MultiAgentRunsContext: (await import("react")).createContext({ runs: {} }),
}));
vi.mock("../ActionRequestEntry", () => ({ ActionRequestEntry: () => <div>Generic action</div> }));
vi.mock("../SitePreviewCard", () => ({ SitePreviewCard: () => <div>Site preview</div> }));
vi.mock("../UserInputRequestEntry", () => ({ UserInputRequestEntry: () => <div>Question</div> }));

describe("automation setup from a conversation", () => {
  let root: Root;
  let container: HTMLDivElement;
  const message: ChatMessage = {
    id: "33333333-3333-4333-8333-333333333333", role: "assistant", messageType: "action_request",
    content: "Review automation access.", timestamp: 1,
  };
  const button = () => container.querySelector("button");
  const render = (details: Record<string, unknown>, role: ChatMessage["role"] = "assistant", projectId: string | null = "space-a") =>
    act(async () => {
      root.render(<ActionRequestOrPreviewEntry
        message={{ ...message, role, metadata: { messageType: "action_request", details } }}
        details={details}
        projectId={projectId}
      />);
    });

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.clearAllMocks();
    project.activeProjectId = "space-a";
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("only opens Automations in this space after the person asks", async () => {
    await render({ automationSetup: true });
    expect(button()?.textContent).toBe("Open Automations");
    expect(container.textContent).toContain("Incoming reports");
    expect(container.textContent).toContain("separate event source");
    expect(tabs.openPanelTab).not.toHaveBeenCalled();
    await act(async () => { button()!.click(); });
    expect(tabs.requestUrlPush).toHaveBeenCalledOnce();
    expect(tabs.openPanelTab).toHaveBeenCalledExactlyOnceWith("automations", { activate: true });
  });

  it("keeps the card inert for a different or missing space", async () => {
    await render({ automationSetup: true }, "assistant", null);
    expect(button()).toBeNull();
    await render({ automationSetup: true });
    expect(button()).not.toBeNull();
    project.activeProjectId = "space-b";
    await render({ automationSetup: true });
    expect(button()).toBeNull();
    expect(tabs.openPanelTab).not.toHaveBeenCalled();
  });

  it("never runs model-supplied actions or preselects a target on a space request", async () => {
    for (const extra of [{ targetProjectId: "other" }, { includeReviews: true },
      { pluginSetup: "calendar" }, { actions: [{ eventName: "connect" }] }]) {
      await render({ spaceAccess: true, ...extra });
      expect(button()).toBeNull();
      expect(container.textContent).toContain("unavailable");
    }
    await render({ spaceAccess: true }, "user");
    expect(container.textContent).toContain("unavailable");
  });

  it("refuses user-authored or mixed instructions without falling through to a generic action", async () => {
    await render({ automationSetup: true }, "user");
    expect(button()).toBeNull();
    for (const extra of [
      { automationSetup: "yes" }, { projectId: "space-b" }, { href: "https://example.invalid" },
      { actions: [{ eventName: "instafy:import" }] }, { userInputRequestId: message.id },
    ]) {
      await render({ automationSetup: true, ...extra });
      expect(button()).toBeNull();
      expect(container.textContent).toContain("unavailable");
    }
    await render({ title: "Ordinary request" });
    expect(container.textContent).toBe("Generic action");
  });
});
