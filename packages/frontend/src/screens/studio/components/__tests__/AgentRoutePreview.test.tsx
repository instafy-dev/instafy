// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolvePromptAgentSelection } from "../../../../conversations/assistantMentions";
import { reviewRequest } from "../agentHandoffDraft";
import { AgentRoutePreview, savedChangeAction } from "../AgentRoutePreview";
import { preferredReviewers, rememberReviewer, suggestCreatedReviewer } from "../reviewerPreference";
import type { AgentRoute } from "../agentRoute";
import { useAutomaticPartner } from "../useAutomaticPartner";

// The component tests in Chromium and WebKit exercise the real popover and Lexical tag.
vi.mock("../../../../components/aria/StudioPopover", () => ({
  StudioPopover: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

function openTag(handle: string) {
  return { target: { handle, anchor: document.createElement("span"), key: "draft", edit: vi.fn() }, close: vi.fn(), trigger: undefined };
}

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
  const onPartnerRequest = vi.fn();
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => {
    localStorage.clear();
    sessionStorage.clear();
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

  const savedEdit = {
    id: "save", handle: "build", paths: ["totals.js"], revision: "a1b2c3d4",
    partial: false, reply: "", quoted: "", shortened: false, savedLater: false, feedbackTo: null,
  };
  const connect = vi.fn();
  const edit = vi.fn();
  function PartnerDraft({ draft, scope = "one", id = "help", disabled = false, only,
    primaryCredential = "private", helperLogin = "local", writerCredential = "other" }: {
    draft: string; scope?: string; id?: string; disabled?: boolean; only?: string[];
    primaryCredential?: string; helperLogin?: string; writerCredential?: string;
  }) {
    const agents = [
      { handle: "build", id: "lead", credentialId: primaryCredential, reasoningEffort: null },
      { handle: "review", id, credentialId: null, reasoningEffort: null },
      { handle: "write", id: "author", credentialId: writerCredential, reasoningEffort: "high" },
      { handle: "same", id: "same", credentialId: "private", reasoningEffort: null },
      { handle: "disconnected", id: "offline", credentialId: null, reasoningEffort: null },
      { handle: "default", id: "default", credentialId: null, reasoningEffort: null },
      { handle: "managed", id: "managed", credentialId: null, reasoningEffort: null },
      { handle: "long", id: "long", credentialId: "third", reasoningEffort: "persistent" },
    ].filter(agent => !only || only.includes(agent.handle));
    const routes = new Map(agents.map(({ handle }) => [handle, handle === "review" ? { ...reviewer, connectionKey: helperLogin }
      : handle === "default" ? { ...builder, handle, connectionKey: "inherited" }
      : handle === "managed" ? { ...builder, handle, provider: "Instafy AI" }
      : handle === "disconnected" ? { ...reviewer, handle } : { ...builder, handle }]));
    const selection = resolvePromptAgentSelection({
      prompt: draft, assistantEnabled: true, extraAgentHandles: [], configuredAgentHandles: routes.keys(),
      stickyMentionedAgent: "build",
    });
    const partnerPicker = useAutomaticPartner({ draft, selection, routes, agents, draftKey: scope, disabled });
    onPartnerRequest(partnerPicker?.choice?.request);
    const menu = openTag(selection.targetHandles[0]!);
    menu.target.edit = edit;
    return <AgentRoutePreview menu={menu} draft={draft} routes={routes} onOpenConnections={connect}
      handoff={null} onDraft={onDraft} onManage={onManage} selection={selection} partnerPicker={partnerPicker}
      canEdit disabled={false} busy={false} />;
  }

  it.each([
    ["managed", "separate AI connections", "Open Your AI"],
    ["review", "can help another agent", "Open Your AI"],
    ["disconnected", "Check this agent’s sign-in", "Open Your AI"],
    ["default", "follows your default", "Edit @default"],
    ["long", "persistent mode", "Edit @long"],
    ["same", "separate sign-in", "Open Your AI"],
  ])("offers setup for @%s without adding consent or touching the draft", (handle, hint, action) => {
    const only = handle === "same" ? ["build", "same"] : [handle];
    act(() => root.render(<PartnerDraft draft={`@${handle} Check the timetable`} only={only} />));
    expect(host.textContent).toContain(hint);
    expect(host.querySelector('[data-testid="agent-route-preview"]')).toBeNull();
    expect(host.textContent).not.toContain("Ask for help if useful");
    press(action);
    if (action.startsWith("Edit")) expect(onManage).toHaveBeenCalledWith(handle);
    else expect(connect).toHaveBeenCalledOnce();
    expect(onPartnerRequest).toHaveBeenLastCalledWith(undefined);
    expect(onDraft).not.toHaveBeenCalled();
    expect(edit).not.toHaveBeenCalled();
  });

  it("does not offer to switch when there would still be no helper", () => {
    act(() => root.render(<PartnerDraft draft="@default Check this" only={["default", "build"]} />));
    expect(host.textContent).not.toContain("Use @build");
    expect(host.textContent).toContain("separate sign-in");
    act(() => root.render(<PartnerDraft draft="@long Check this" only={["long", "build"]} />));
    expect(host.textContent).toContain("Edit @long");
    act(() => root.render(<PartnerDraft draft="@review Check this" only={["review", "build"]} />));
    expect(host.textContent).toContain("Use @build");
    expect(onPartnerRequest).toHaveBeenLastCalledWith(undefined);
  });

  it("offers an existing lead only when editing a single tag keeps a single recipient", () => {
    act(() => root.render(<PartnerDraft draft="@review First. @review Second." />));
    expect(host.textContent).not.toContain("Use @build");
    expect(host.querySelector('[aria-label="Change recipient"]')).toBeNull();
    act(() => root.render(<PartnerDraft draft={'@review Explain `@review`'} />));
    press("Use @build");
    expect(edit).toHaveBeenCalledExactlyOnceWith({ recipient: "build" });
    expect(onPartnerRequest).toHaveBeenLastCalledWith(undefined);
    expect(connect).not.toHaveBeenCalled();
  });

  it("offers a helper only inside the primary tag, without adding a recipient or altering the draft", () => {
    const draft = "@build Finish this order";
    act(() => root.render(<PartnerDraft draft={draft} />));
    const select = Array.from(host.querySelectorAll("select")).find(option =>
      option.labels?.[0]?.textContent === "Ask for help if useful")!;
    expect(Array.from(select.options, o => o.text)).toEqual(["No helper", "@review", "@write"]);
    expect(select.value).toBe("");
    expect(onPartnerRequest).toHaveBeenLastCalledWith(undefined);
    const pick = (id: string) => {
      select.value = id;
      act(() => { select.dispatchEvent(new Event("change", { bubbles: true })); });
    };
    pick("help");
    expect(onPartnerRequest).toHaveBeenLastCalledWith({
      primaryId: "lead", partnerId: "help", partnerHandle: "review", research: true,
    });
    const indication = () => host.querySelector('[data-testid="agent-route-preview"]');
    expect(indication()?.textContent).toContain("@review can help");
    act(() => root.render(<PartnerDraft draft={draft + " please"} />));
    expect(select.value).toBe("help");
    pick("author");
    expect(indication()?.textContent).toContain("@write can help");
    press("@write can help");
    expect(onPartnerRequest).toHaveBeenLastCalledWith(undefined);
    expect(select.value).toBe("");
    expect(indication()).toBeNull();
    expect(onDraft).not.toHaveBeenCalled();
  });

  it.each([
    ["help", { primaryCredential: "another" }],
    ["help", { helperLogin: "another" }],
    ["author", { writerCredential: "another" }],
  ] as const)("clears %s when a sign-in changes on the same agents (%j)", (id, changed) => {
    const draft = "@build Finish this order";
    const select = () => host.querySelector<HTMLSelectElement>('select[aria-describedby$="-partner-note"]')!;
    act(() => root.render(<PartnerDraft draft={draft} />));
    select().value = id;
    act(() => { select().dispatchEvent(new Event("change", { bubbles: true })); });
    expect(select().value).toBe(id);
    act(() => root.render(<PartnerDraft draft={draft} {...changed} />));
    expect(select().value).toBe("");
    act(() => root.render(<PartnerDraft draft={draft} />));
    expect(select().value).toBe("");
  });

  it("drops consent on a scope or recipient change, a reused handle, or an ineligible draft", () => {
    const draft = "@build Finish this order";
    for (const other of [
      { scope: "two" }, { id: "replacement" }, { disabled: true }, { draft: "@write Another task" },
      { draft: "@review Other task" }, { draft: "@build and @review both" }, { draft: "Follow up" },
      { draft: "@build [[conversation:other]]" }, { draft: "@build\n> From review\n> Earlier text" },
    ]) {
      act(() => root.render(<PartnerDraft draft={draft} />));
      const select = host.querySelector<HTMLSelectElement>('select[aria-describedby$="-partner-note"]')!;
      select.value = "help";
      act(() => { select.dispatchEvent(new Event("change", { bubbles: true })); });
      expect(select.value).toBe("help");
      act(() => root.render(<PartnerDraft draft={draft} {...other} />));
      expect(host.textContent).not.toContain("@review can help");
      act(() => root.render(<PartnerDraft draft={draft} />));
      expect(host.querySelector<HTMLSelectElement>('select[aria-describedby$="-partner-note"]')?.value).toBe("");
    }
  });

  it("keeps the empty composer clear after a save or feedback, even for a sticky recipient", () => {
    const routes = new Map([["build", builder], ["review", reviewer]]);
    for (const handoff of [savedEdit, { ...savedEdit, handle: "review", feedbackTo: "build", revision: null }]) {
      for (const stickyMentionedAgent of [null, "review"]) {
        const selection = resolvePromptAgentSelection({
          prompt: "", assistantEnabled: true, extraAgentHandles: [], configuredAgentHandles: routes.keys(), stickyMentionedAgent,
        });
        act(() => root.render(<AgentRoutePreview draft="" routes={routes} selection={selection} handoff={handoff}
          onDraft={onDraft} onManage={onManage} canEdit disabled={false} busy={false} />));
        expect(host.childElementCount).toBe(0);
      }
    }
    expect(onDraft).not.toHaveBeenCalled();
    render("Continue", undefined, "review");
    expect(host.querySelector("select")?.value).toBe("review");
  });

  it("offers feedback only for complete saves, falling back to the author when no other agent can review", () => {
    const routes = new Map<string, AgentRoute>([
      ["build", builder],
      ["review", { ...reviewer, blocked: true, issue: "limited" }],
      ["offline", { ...builder, handle: "offline", provider: null }],
    ]);
    expect(savedChangeAction(routes, { ...savedEdit, partial: true })).toBeNull();
    expect(savedChangeAction(routes, { ...savedEdit, revision: null })).toBeNull();
    expect(savedChangeAction(routes, savedEdit)).toEqual({ handle: "build", label: "Ask @build for feedback…" });
    expect(savedChangeAction(new Map([["build", { ...builder, blocked: true }]]), savedEdit)?.label)
      .toBe("Ask @build (unavailable)");
    routes.set("backup", { ...builder, handle: "backup", backup: true, issue: "limited", blocked: false });
    expect(savedChangeAction(routes, savedEdit)).toEqual({ handle: "backup", label: "Ask @backup for feedback…" });
  });

  it("uses the last sent reviewer in this space ahead of a new agent and follows the profile across renames", () => {
    const routes = new Map([["build", builder], ["review", reviewer], ["new", { ...reviewer, handle: "new" }],
      ["sky", { ...reviewer, handle: "sky" }]]);
    const profiles = new Map([["1", { handle: "new" }], ["2", { handle: "sky" }]]);
    const suggestion = (user = "me", space = "pier") =>
      savedChangeAction(routes, savedEdit, preferredReviewers(user, space, profiles))?.handle;
    suggestCreatedReviewer("me", "pier", "1");
    expect(suggestion()).toBe("new");
    rememberReviewer("me", "pier", "2");
    suggestCreatedReviewer("me", "pier", "1");
    expect(suggestion()).toBe("sky");
    expect(suggestion("someone")).toBe("review");
    expect(suggestion("me", "beach")).toBe("review");
    profiles.set("2", { handle: "renamed" });
    routes.set("renamed", { ...reviewer, handle: "renamed" });
    expect(suggestion()).toBe("renamed");
    routes.set("renamed", { ...reviewer, handle: "renamed", blocked: true });
    expect(suggestion()).toBe("new");
    profiles.delete("1");
    profiles.set("3", { handle: "new" });
    expect(suggestion()).toBe("review");
    expect(savedChangeAction(routes, savedEdit, ["build", "missing"])?.handle).toBe("review");
  });

  it("never redirects quoted feedback or an excerpt to an unrelated agent", () => {
    const routes = new Map([["build", builder], ["review", reviewer]]);
    const feedback = { ...savedEdit, handle: "review", revision: null, feedbackTo: "build" };
    expect(savedChangeAction(routes, feedback, ["review"])).toEqual({ handle: "build", label: "Draft with feedback…" });
    expect(savedChangeAction(routes, { ...feedback, shortened: true })?.label).toBe("Draft with excerpt…");
    expect(savedChangeAction(routes, { ...feedback, partial: true })).toBeNull();
    routes.set("another", { ...builder, handle: "another" });
    routes.set("build", { ...builder, blocked: true });
    expect(savedChangeAction(routes, feedback)).toBeNull();
    routes.delete("build");
    expect(savedChangeAction(routes, feedback)).toBeNull();
  });

  it("chooses a handle, allows a second agent on the same connection and shares no reply until asked", () => {
    const honey = { ...builder, handle: "honey", connectionKey: "private", providerKey: "openai", accountLabel: "Work" };
    const sage = { ...honey, handle: "sage" };
    const sky = { ...reviewer, handle: "sky", providerKey: "local" };
    const handoff = {
      id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", handle: "honey", paths: ["totals.js"], revision: "a1b2c3d4",
      partial: false, reply: "> private reply", quoted: "> private reply", shortened: false, savedLater: false, feedbackTo: null,
    };
    const routes = new Map([["honey", honey], ["sage", sage], ["sky", sky]]);
    const onReviewChange = vi.fn();
    const props = { routes, handoff, onDraft, onManage, onReviewChange, canEdit: true, disabled: false, busy: false };
    const selection = (prompt: string) => resolvePromptAgentSelection({
      prompt, assistantEnabled: true, extraAgentHandles: [], configuredAgentHandles: routes.keys(),
    });
    const recipient = savedChangeAction(routes, handoff)!;
    expect(recipient.handle).toBe("sage");
    const draft = reviewRequest(recipient.handle, handoff);
    const reviewDraft = { mode: "request" as const, sourceMessageId: handoff.id };
    expect(draft).toBe("@sage What would you improve in `totals.js` (version a1b2c3d4)?");
    expect(draft).not.toMatch(/private|Work/);
    act(() => root.render(<AgentRoutePreview {...props} selection={selection(draft)} draft={draft} reviewDraft={reviewDraft}
      reviewRefusal="Choose another agent." />));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Choose another agent.");
    expect(host.textContent).not.toMatch(/Work|Codex|Review only|Read only|No publishing|Different provider required|Switch to regular message/);
    expect(host.querySelector("input")).toBeNull();
    const menu = openTag("sage");
    act(() => root.render(<AgentRoutePreview {...props} selection={selection(draft)} draft={draft} menu={menu}
      reviewDraft={reviewDraft} />));
    expect(host.querySelector('[data-testid="agent-route-preview"]')).toBeNull();
    press("Add @honey’s reply");
    expect(menu.close).toHaveBeenCalledOnce();
    expect(menu.target.edit).toHaveBeenCalledWith({ quote: "> private reply" });
    expect(host.textContent).toContain("Codex · Work");
    expect(host.textContent).not.toContain("private");
    const [readOnly, check] = host.querySelectorAll("input");
    expect(readOnly.checked).toBe(false);
    expect(readOnly.labels?.[0].textContent).toBe("Read only");
    act(() => readOnly.click());
    expect(onReviewChange).toHaveBeenLastCalledWith({ ...reviewDraft, mode: "review" });
    expect(check.checked).toBe(false);
    expect(check.labels?.[0].textContent).toBe("Require a different provider");
    expect(document.getElementById(check.getAttribute("aria-describedby")!)?.textContent).toContain("the draft stays open");
    act(() => check.click());
    expect(onReviewChange).toHaveBeenCalledWith({ ...reviewDraft, requireDifferentAi: true });
    const feedback = { ...handoff, handle: "sky", feedbackTo: "honey", revision: null };
    const reply = reviewRequest(savedChangeAction(routes, feedback)!.handle, feedback);
    const feedbackDraft = { mode: "request" as const, sourceMessageId: feedback.id };
    expect(reply).toBe("@honey Follow up on this feedback.\n> private reply");
    act(() => root.render(<AgentRoutePreview {...props} handoff={feedback} selection={selection(reply)}
      draft={reply} reviewDraft={feedbackDraft} />));
    expect(host.childElementCount).toBe(0);
    expect(host.textContent).not.toMatch(/Switch to regular message|No publishing|Apply feedback/);
    act(() => root.render(<AgentRoutePreview {...props} handoff={feedback} selection={selection(reply)}
      draft={reply} menu={openTag("honey")} reviewDraft={{ ...feedbackDraft, mode: "feedback" }} />));
    press("Switch to regular message");
    expect(onReviewChange).toHaveBeenLastCalledWith();
  });

  it("keeps warnings visible, with account and restrictions on the tag", () => {
    const accountLabel = "Editorial".repeat(12);
    const routes = new Map<string, AgentRoute>([["build", builder], ["review", {
      ...reviewer, issue: "limited", backup: true, provider: "Alternative", accountLabel,
    }]]);
    const draft = "@review Review the saved edit.";
    const selection = resolvePromptAgentSelection({
      prompt: draft, assistantEnabled: true, extraAgentHandles: [], configuredAgentHandles: routes.keys(),
    });
    const reviewDraft = { mode: "review", sourceMessageId: "source", targetAgentId: "recipient", requireDifferentAi: true } as const;
    const onReviewChange = vi.fn();
    const show = (sourceMessageId: string, menu?: ReturnType<typeof openTag>) => act(() => root.render(
      <AgentRoutePreview routes={routes} selection={selection} draft={draft} handoff={null} onDraft={onDraft}
        onManage={onManage} menu={menu} canEdit disabled={false} busy={false} reviewDraft={{ ...reviewDraft, sourceMessageId }}
        onReviewChange={onReviewChange} reviewRefusal="Choose another agent." />,
    ));
    show(reviewDraft.sourceMessageId);
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(host.textContent).not.toContain("Read only");
    expect(host.textContent).not.toContain(accountLabel);
    expect(host.textContent).toContain("@review would use Alternative.");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Choose another agent.");
    const menu = openTag("review");
    show(reviewDraft.sourceMessageId, menu);
    const panel = host.querySelector('[role="dialog"]')!;
    expect(panel.textContent).toContain(`Alternative (backup) · ${accountLabel}`);
    const [readOnly, check] = panel.querySelectorAll("input");
    expect(readOnly.checked).toBe(true);
    act(() => readOnly.click());
    expect(onReviewChange).toHaveBeenCalledWith({ ...reviewDraft, mode: "request" });
    expect(check.checked).toBe(true);
    act(() => check.click());
    expect(onReviewChange).toHaveBeenCalledWith({ ...reviewDraft, requireDifferentAi: false });
    expect(onReviewChange).toHaveBeenCalledTimes(2);
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="Change recipient"]')!;
    select.value = "build";
    act(() => { select.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(menu.target.edit).toHaveBeenCalledWith({ recipient: "build" });
    expect(menu.close).toHaveBeenCalledOnce();
    press("Change AI");
    expect(onManage).toHaveBeenCalledWith("review");
    show("another-source");
    expect(host.querySelector("input")).toBeNull();
  });

  it("avoids a second row for parallel tags and only shows an arrow with a dependency", () => {
    render("@build and @review fix");
    expect(host.childElementCount).toBe(0);
    render("Please @build fix, then @review test");
    expect(host.textContent).toContain("Each agent gets the whole message");
    expect(host.textContent).not.toContain("→");
    render("@build fix, then @review test");
    expect(host.textContent).toContain("→");
  });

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
    render("@build fix it, then @build test it");
    expect(host.childElementCount).toBe(0);
    render("@build fix, then @review ask @build about the change");
    expect(host.textContent).not.toContain("runs once");
    render("what changed?");
    expect(host.childElementCount).toBe(0);
    render("what changed?", undefined, "review");
    const select = host.querySelector("select")!;
    expect(select.value).toBe("review");
    select.value = "build";
    act(() => { select.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(onDraft).toHaveBeenCalledWith("@build what changed?", undefined);
  });

  it("says that an agent can't take an attachment before any words are typed", () => {
    render("", undefined, "review", reviewer);
    expect(host.textContent).toBe("");
    render("", undefined, "review", { ...reviewer, issue: "attachments", blocked: true });
    expect(host.textContent).toContain(
      "@review runs on Claude Code, which can’t take attachments yet. Remove it or change AI.",
    );
    press("Change AI");
    expect(onManage).toHaveBeenCalledWith("review");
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
