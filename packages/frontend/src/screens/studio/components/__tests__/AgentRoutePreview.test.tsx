// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolvePromptAgentSelection } from "../../../../conversations/assistantMentions";
import { AgentRoutePreview } from "../AgentRoutePreview";
import type { AgentRoute } from "../agentRoute";

const builder: AgentRoute = {
  handle: "build", primary: "Codex", provider: "Codex", engine: false, backup: false, resetsAt: null,
};
const reviewer: AgentRoute = {
  ...builder, handle: "review", primary: "Claude Code", provider: "Claude Code", engine: true,
};

describe("agent routing before send", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const onDraft = vi.fn();
  const onManage = vi.fn();
  const onWait = vi.fn();
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  function render(draft: string, nextDraft?: string, sticky?: string, review = reviewer) {
    const routes = new Map([["build", builder], ["review", review]]);
    const selection = resolvePromptAgentSelection({
      prompt: draft, assistantEnabled: true, extraAgentHandles: [],
      configuredAgentHandles: routes.keys(), stickyMentionedAgent: sticky,
    });
    act(() => root.render(
      <AgentRoutePreview
        selection={selection} draft={draft} nextDraft={nextDraft} routes={routes}
        handoff={null} onDraft={onDraft} onManage={onManage} onWait={onWait}
        canEdit disabled={false} busy={false}
      />,
    ));
  }
  function press(label: string) {
    const button = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === label);
    expect(button).toBeDefined();
    act(() => button!.click());
  }

  it("explains repeated assignments, can undo a split and only restores into an empty composer", () => {
    const both = "@build fix, then @review test";
    const next = "@build summarize";
    const original = both + ", then " + next;
    render(original);
    expect(host.textContent).toContain("@build runs once");
    press("Split into drafts");
    expect(onDraft).toHaveBeenLastCalledWith(both, next);
    render(both, next);
    press("Undo split");
    expect(onDraft).toHaveBeenLastCalledWith(original);
    render("my edits", next);
    expect(host.textContent).not.toContain("Use draft");
    render("", next);
    expect(onDraft).toHaveBeenCalledTimes(2);
    press("Use draft");
    expect(onDraft).toHaveBeenLastCalledWith(next);
  });

  it("leaves a normal prompt alone and lets a follow-up explicitly override its recipient", () => {
    render("what changed?");
    expect(host.childElementCount).toBe(0);
    render("what changed?", undefined, "review");
    const select = host.querySelector("select")!;
    expect(select.value).toBe("review");
    select.value = "build";
    act(() => { select.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(onDraft).toHaveBeenCalledWith("@build what changed?", undefined);
  });

  it("previews the backup and opens only the limited agent's settings", () => {
    render("@build fix, then @review test", undefined, undefined, {
      ...reviewer, resetsAt: Date.now() + 60000, backup: true, engine: false, provider: "Codex",
    });
    expect(host.textContent).toContain("Both agents would use Codex.");
    press("Change AI");
    expect(onManage).toHaveBeenCalledWith("review");
    press("Stash for later");
    expect(onWait).toHaveBeenCalledOnce();
    expect(onDraft).not.toHaveBeenCalled();
  });
});
