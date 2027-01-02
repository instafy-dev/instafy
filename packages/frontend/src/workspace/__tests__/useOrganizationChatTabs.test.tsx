// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createInitialConversation } from "../../conversations/conversationState";
import { organizationChatId, useOrganizationChatTabs } from "../useOrganizationChatTabs";
import { type WorkspaceTabState } from "../workspaceTabFactories";

type Props = Parameters<typeof useOrganizationChatTabs>[0];
const chat = (title = "Same chat") => ({ ...createInitialConversation({ localId: "same" }), title, controllerId: "remote" });
const tab = () => ({ id: "conversation:same", kind: "conversation", conversationId: "same", title: "Same chat", preview: true, closable: true, dirty: false, draggable: true, badge: null }) as WorkspaceTabState;
const projects = [{ id: "a", name: "Autofix", orgId: "one" }, { id: "b", name: "Design", orgId: "one" }, { id: "c", name: "Private", orgId: "two" }];
let props: Props, result: ReturnType<typeof useOrganizationChatTabs>, root: Root, node: HTMLDivElement;
function Probe() { result = useOrganizationChatTabs(props); return null; }
const render = () => act(async () => root.render(<Probe />));
const ids = () => result.tabs.map(tab => tab.id);
const visit = async (projectId: string, orgKey = "one") => { props = { ...props, projectId, orgKey, tabs: [tab()], conversations: [chat()], activeTab: tab(), ready: true }; await render(); };
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  sessionStorage.clear(); node = document.createElement("div"); root = createRoot(node);
  props = { userId: "user", orgKey: "one", projects, projectId: "a", ready: true, tabs: [tab()], conversations: [chat()], activeTab: tab() };
});
afterEach(async () => { await act(async () => root.unmount()); delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT; });

// A local test: after switching spaces the tab bar kept the other space's 5
// chats beside this one's, 9 tabs from two spaces.
it("lists only the open space's chats, and brings a space's chats back with it", async () => {
  await render(); await visit("b");
  expect(ids()).toEqual([organizationChatId("b", "same")]);
  expect(result.tabs.map(tab => tab.spaceName)).toEqual(["Design"]);
  await visit("c", "two"); expect(ids()).toEqual([organizationChatId("c", "same")]);
  await visit("a"); expect(ids()).toEqual([organizationChatId("a", "same")]);
  expect(result.tabs[0].spaceName).toBe("Autofix");
});
it("reflects only this space's live drafts without copying them into saved shortcuts", async () => {
  props.conversations = [{ ...chat(), draft: "Keep these words private" }];
  await render();
  expect(result.tabs[0].dirty).toBe(true);
  expect(JSON.stringify(result.tabs)).not.toContain("Keep these words private");
  expect(sessionStorage.getItem("instafy:organization-chat-tabs:v1:user")).not.toMatch(/Keep these words private|dirty/);

  props.ready = false;
  await render();
  expect(result.tabs[0].dirty).toBe(false);
  props.ready = true;
  props.conversations = [{ ...chat(), draft: "   ", nextDraft: "Recovered text" }];
  await render();
  expect(result.tabs[0].dirty).toBe(true);
  props.conversations = [{ ...chat(), draft: "   " }];
  await render();
  expect(result.tabs[0].dirty).toBe(false);
});

it("keeps live tab status current without rewriting every space's shortcuts on each edit", async () => {
  await render();
  const writes = vi.spyOn(Storage.prototype, "setItem");
  try {
    props.conversations = [{ ...chat(), draft: "typing" }];
    props.tabs = [tab()];
    await render();
    expect(result.tabs[0].dirty).toBe(true);
    expect(writes).not.toHaveBeenCalled();
    props.conversations = [chat("Renamed")];
    await render();
    expect(result.tabs[0]).toMatchObject({ title: "Renamed", dirty: false });
    expect(writes).toHaveBeenCalledExactlyOnceWith("instafy:organization-chat-tabs:v1:user", expect.stringContaining("Renamed"));
  } finally { writes.mockRestore(); }
});

it("lists no chats when no space is open", async () => {
  await render();
  props = { ...props, projectId: null, ready: false, tabs: [], conversations: [] }; await render();
  expect(result.tabs).toEqual([]);
});
it("does not overwrite references with an old or incomplete destination history", async () => {
  await render(); await visit("b"); await visit("a");
  props = { ...props, ready: false, tabs: [], conversations: [] }; await render();
  expect(ids()).toEqual([organizationChatId("a", "same")]);
  props = { ...props, ready: true, tabs: [tab()], conversations: [chat("Renamed")] }; await render();
  expect(result.tabs[0].title).toBe("Renamed");
  props = { ...props, tabs: [] }; await render(); expect(result.tabs).toEqual([]);
});
it("keeps references per user through remount", async () => {
  await render(); await visit("b");
  await act(async () => root.unmount()); root = createRoot(node); await render();
  expect(ids()).toEqual([organizationChatId("b", "same")]);
  props = { ...props, userId: "different", ready: false }; await render(); expect(result.tabs).toEqual([]);
  props = { ...props, userId: "user" }; await render(); expect(ids()).toEqual([organizationChatId("b", "same")]);
});
it.each(["deleted", "hidden"] as const)("hides inaccessible or moved spaces and does not retain a %s chat", async lifecycleStatus => {
  await render(); await visit("b");
  props = { ...props, projects: projects.filter(item => item.id !== "b") }; await render(); expect(result.tabs).toEqual([]);
  props = { ...props, projects: projects.map(item => item.id === "b" ? { ...item, orgId: "two" } : item), ready: false }; await render(); expect(result.tabs).toEqual([]);
  props = { ...props, projects, ready: true, conversations: [{ ...chat(), lifecycleStatus }] }; await render(); expect(result.tabs).toEqual([]);
});
it("remembers only matching owned views, and clears a view when Chat is explicitly selected", async () => {
  props.activeTab = { id: "diff-a", kind: "gitDiff", workspaceOwner: { userId: "user", projectId: "a", conversationId: "same" } } as WorkspaceTabState;
  await render(); expect(result.tabs[0].viewTabId).toBe("diff-a");
  await visit("b"); expect(result.tabs[0].viewTabId).toBeUndefined();
  props = { ...props, projectId: "a", ready: false }; await render(); expect(result.tabs[0].viewTabId).toBe("diff-a");
  await visit("a"); expect(result.tabs[0].viewTabId).toBeUndefined();
});
it("recovers from malformed session storage without trusting stored IDs or extra data", async () => {
  await act(async () => root.unmount()); root = createRoot(node);
  sessionStorage.setItem("instafy:organization-chat-tabs:v1:user", JSON.stringify({ a: [{ id: "bad", projectId: "a", orgKey: "one", conversationId: "same", title: "Saved", content: "not a navigation reference" }, null] }));
  props.ready = false; await render();
  expect(ids()).toEqual([organizationChatId("a", "same")]); expect(JSON.stringify(result.tabs)).not.toContain("content");
});

const run = { id: "job", conversationId: "remote", projectId: "a", status: "in_progress", runType: "prompt",
  sessionId: null, promptId: null, progress: 0, progressStage: null, previewUrl: null, lastMessage: null,
  metadata: {}, createdAt: null, updatedAt: new Date().toISOString() } as const;

it("derives tab activity from live runs in the current space without saving it", async () => {
  props.runs = { job: run };
  await render();
  expect(result.tabs[0].running).toBe(true);
  expect(sessionStorage.getItem("instafy:organization-chat-tabs:v1:user")).not.toContain("running");
  await visit("b");
  expect(result.tabs[0].running).toBe(false);
  await visit("a");
  for (const status of ["success", "awaiting_approval", "failed"] as const) {
    props.runs = { job: { ...run, status } };
    await render();
    expect(result.tabs[0].running).toBe(false);
  }
});

// A local test: a teammate's "Lunch at noon?" kept a background tab spinning for an agent that said nothing.
it("shows no activity for an agent that may stay silent until it speaks", async () => {
  const evaluation = { ...run, metadata: { groupParticipation: { decision: "agent_evaluation" } } };
  for (const metadata of [evaluation.metadata, null]) {
    props.runs = { job: { ...run, metadata } };
    await render();
    expect(result.tabs[0].running).toBe(false);
  }
  props.runs = { job: evaluation };
  props.conversations = [{ ...chat(), messages: [{ id: "reply", role: "assistant", content: "Noon works.", timestamp: 0,
    metadata: { runId: "job" } } as unknown as ReturnType<typeof chat>["messages"][number]] }];
  await render();
  expect(result.tabs[0].running).toBe(true);
});

it("shows a turn behind another through that one, and for itself once that one ended", async () => {
  const earlier = new Date(Date.now() - 6 * 60_000).toISOString();
  const first = { ...run, id: "first", status: "queued", createdAt: earlier, updatedAt: earlier } as const;
  const behind = { ...run, status: "queued", createdAt: earlier, updatedAt: earlier,
    metadata: { takesTurns: { version: 1, after: [{ runId: "first", agent: "claudy" }] } } } as const;
  // Both have waited past the limit, as when a computer is off: nobody is replying.
  props.runs = { first, job: behind };
  await render();
  expect(result.tabs[0].running).toBe(false);
  for (const status of ["in_progress", "success"] as const) {
    props.runs = { first: { ...first, status, updatedAt: new Date().toISOString() }, job: behind };
    await render();
    expect(result.tabs[0].running).toBe(true);
  }
});
