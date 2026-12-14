// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_CONVERSATION_SURFACES as empty, chooseConversationArtifact, closeConversationFile,
  conversationSurfaceScope, openConversationFile, openConversationPreview, selectConversationView,
  showPromptView, updatePreviewPageTitle, useConversationSurfacesOwner,
} from "../conversationSurfaces";
import {
  forgetWorkspaceTabsForProjects, loadConversationLayout, pendingConversationLayoutKey, saveConversationLayout,
} from "../workspaceTabPersistence";

const notes = { path: "walk.md", id: "file:walk.md", markdownView: "edit" as const, line: 7 };
const model = { path: "marker.glb", id: "file:marker.glb" };
const map = { previewId: "12345678-9abc-4def-bcde-123456789abc", title: "Waterfront" };
const files = openConversationFile(openConversationFile(empty, notes), model);
const views = openConversationPreview(files, map);
const chat = { localId: "local", controllerId: "saved", lifecycleStatus: "active" as const };
const account = { userId: "user", projectId: "space", conversations: [chat] };
const scope = conversationSurfaceScope("user", "space", "local")!;
const saved = "controller:" + conversationSurfaceScope("user", "space", "saved");
type History = NonNullable<Parameters<typeof useConversationSurfacesOwner>[0]>;

describe("returning to a saved conversation", () => {
  let root: Root;
  let owner: ReturnType<typeof useConversationSurfacesOwner>;
  function Owner({ history }: { history: History }) {
    owner = useConversationSurfacesOwner(history);
    return null;
  }
  function render(history: History = account) {
    act(() => root.render(<Owner history={history} />));
  }
  function newWindow(history: History = account) {
    act(() => root.unmount());
    sessionStorage.clear();
    root = createRoot(document.createElement("div"));
    render(history);
  }
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    root = createRoot(document.createElement("div"));
  });
  afterEach(() => {
    act(() => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    sessionStorage.clear();
    localStorage.clear();
  });

  it("recovers the open tabs, pane and automatic target under a new local chat id", () => {
    render();
    act(() => owner.update(scope, () => ({ ...chooseConversationArtifact(views, model.id), split: false, ratio: 0.63 })));
    for (const storage of [sessionStorage, localStorage]) {
      expect(JSON.stringify(storage)).not.toMatch(/user|saved|controller:/);
      expect(JSON.stringify(storage)).toContain("marker.glb");
    }
    newWindow({ ...account, conversations: [{ ...chat, localId: "rebuilt" }] });
    const restored = owner.read(conversationSurfaceScope("user", "space", "rebuilt"));
    expect(restored).toEqual({ activeId: model.id, resourceId: model.id, artifactId: model.id,
      split: false, ratio: 0.63, files: [notes, model], previews: views.previews });
  });

  it("separates users, spaces and controllers without evicting missing or unconfirmed history", () => {
    render();
    expect(owner.savedScope(scope)).toBe(saved);
    expect(owner.savedScope(null)).toBeNull();
    expect(owner.savedScope(conversationSurfaceScope("other", "space", "local"))).toBeNull();
    act(() => owner.update(scope, () => views));
    const pending = owner;
    render({ ...account, historyResolved: false });
    act(() => pending.forgetSaved(scope, saved));
    expect(owner.savedScope(scope)).toBeNull();
    expect(owner.read(scope)).toBe(views);
    render({ ...account, conversations: [] });
    expect(owner.savedScope(scope)).toBeNull();
    for (const other of [{ controllerId: null }, { controllerId: "other" }, { remoteSummaryPending: true }]) {
      render({ ...account, conversations: [{ ...chat, ...other }] });
      expect(owner.read(scope)).toBe(empty);
      expect(owner.savedScope(scope)).not.toBe(saved);
    }
    newWindow({ ...account, userId: "other" });
    expect(owner.read(conversationSurfaceScope("other", "space", "local"))).toBe(empty);
    render({ ...account, projectId: "other" });
    expect(owner.read(conversationSurfaceScope("user", "other", "local"))).toBe(empty);
    render();
    expect(owner.read(scope).files).toEqual(files.files);
  });

  it("forgets a denied chat in all stores and rejects delayed updates without touching a draft", () => {
    const draft = { ...chat, localId: "new", controllerId: null };
    const draftScope = conversationSurfaceScope("user", "space", "new")!;
    const history = { ...account, conversations: [chat, draft] };
    render(history);
    act(() => {
      owner.update(scope, () => views);
      owner.update(draftScope, () => openConversationFile(empty, notes));
    });
    const late = owner;
    sessionStorage.setItem(pendingConversationLayoutKey(saved), "1");
    act(() => owner.forgetSaved(scope, saved));
    render({ ...history, conversations: [{ ...chat }, draft] });
    act(() => late.update(scope, () => views));
    expect(owner.savedScope(scope)).toBeNull();
    expect(owner.read(scope)).toBe(empty);
    expect(loadConversationLayout(saved)).toBeNull();
    expect(sessionStorage.getItem(pendingConversationLayoutKey(saved))).toBeNull();
    expect(JSON.stringify(sessionStorage)).not.toContain("marker.glb");
    expect(owner.read(draftScope).files).toEqual([notes]);
    expect(JSON.stringify(sessionStorage)).toContain("walk.md");
    render({ ...account, conversations: [draft] });
    render(history);
    expect(owner.savedScope(scope)).toBe(saved);
    expect(owner.read(scope)).toBe(empty);
    act(() => {
      owner.update(scope, () => files);
      late.forgetSaved(scope, saved);
    });
    expect(owner.read(scope)).toBe(files);
  });

  it("ignores access responses after a controller or account change, and after unmount", () => {
    render();
    act(() => owner.update(scope, () => views));
    const first = owner;
    render({ ...account, conversations: [{ ...chat, controllerId: "other" }] });
    act(() => {
      owner.update(scope, () => files);
      owner.forgetSaved(scope, saved);
      first.forgetSaved(scope, saved);
      first.update(scope, () => empty);
    });
    expect(owner.read(scope)).toBe(files);
    render({ ...account, userId: "other" });
    act(() => first.forgetSaved(scope, saved));
    newWindow();
    act(() => first.forgetSaved(scope, saved));
    expect(owner.read(scope).previews).toEqual(views.previews);
  });

  it.each([
    { ...chat, lifecycleStatus: "deleted" as const },
    { ...chat, lifecycleStatus: "hidden" as const },
    { ...chat, controllerId: null, lifecycleStatus: "deleted" as const },
    { ...chat, controllerId: null, createdAt: 123 },
  ])("purges a confirmed lifecycle change or history denial ($lifecycleStatus, $controllerId)", lost => {
    render({ ...account, conversations: [{ ...chat, createdAt: 123 }] });
    act(() => owner.update(scope, () => views));
    const late = owner;
    sessionStorage.setItem(pendingConversationLayoutKey(saved), "1");
    render({ ...account, conversations: [lost] });
    act(() => late.update(scope, () => views));
    expect(owner.savedScope(scope)).toBeNull();
    expect(loadConversationLayout(saved)).toBeNull();
    expect(sessionStorage.getItem(pendingConversationLayoutKey(saved))).toBeNull();
    expect(JSON.stringify(sessionStorage)).not.toContain("marker.glb");
    render();
    expect(owner.read(scope)).toBe(empty);
  });

  it("does not mistake a replacement placeholder or pending draft for revocation", () => {
    render({ ...account, conversations: [{ ...chat, createdAt: 123 }] });
    act(() => owner.update(scope, () => views));
    render({ ...account, conversations: [{ ...chat, controllerId: null, createdAt: 456 }] });
    render({ ...account, conversations: [{ ...chat, lifecycleStatus: "hidden", remoteSummaryPending: true }] });
    newWindow();
    expect(owner.read(scope).files).toEqual(files.files);
  });

  it("moves a draft's live views on first send without reviving closed tabs", () => {
    const draft = { ...account, conversations: [{ ...chat, controllerId: null }] };
    render(draft);
    act(() => owner.update(scope, () => files));
    expect(localStorage.length).toBe(0);
    act(() => root.unmount());
    root = createRoot(document.createElement("div"));
    render(draft);
    expect(owner.read(scope).files).toEqual(files.files);
    render();
    newWindow();
    expect(owner.read(scope).artifactId).toBe(model.id);
    act(() => owner.update(scope, state => closeConversationFile(state, model.id, false)));
    newWindow();
    expect(owner.read(scope).files).toEqual([notes]);
    expect(owner.read(scope).artifactId).toBeUndefined();
    act(() => owner.update(scope, state => closeConversationFile(state, notes.id, false)));
    expect(localStorage.length).toBe(0);
    sessionStorage.setItem("instafy:conversation-views:" + scope, JSON.stringify(files));
    render({ ...account, conversations: [{ ...chat, controllerId: "different" }] });
    expect(owner.read(scope)).toBe(empty);
  });

  it("can uncover a waiting prompt before the person first visits that chat in this window", () => {
    render();
    act(() => owner.update(scope, () => views));
    newWindow({ ...account, conversations: [{ ...chat, localId: "second", controllerId: "second" }, chat] });
    act(() => owner.update(scope, showPromptView));
    expect(owner.read(scope)).toMatchObject({ activeId: "chat", resourceId: views.activeId, previews: views.previews });
  });

  it("remembers a pause but never resumes browser control in a new window", () => {
    render();
    act(() => owner.update(scope, () => chooseConversationArtifact(files, null)));
    newWindow();
    expect(owner.read(scope).artifactId).toBeNull();
    act(() => owner.update(scope, state => chooseConversationArtifact(selectConversationView(state, "browser"), "browser")));
    newWindow();
    expect(owner.read(scope).activeId).toBe("chat");
    expect(owner.read(scope).artifactId).toBeUndefined();
  });

  it("keeps live titles out of storage and avoids replacing another window's newer selection", () => {
    render();
    act(() => owner.update(scope, () => views));
    const savedScope = "controller:" + conversationSurfaceScope("user", "space", chat.controllerId);
    saveConversationLayout(savedScope, "space", JSON.stringify(files));
    const latest = JSON.stringify(localStorage);
    act(() => owner.update(scope, state => updatePreviewPageTitle(state, map.previewId, "Lisbon"), { transient: true }));
    expect(JSON.stringify(localStorage)).toBe(latest);
    act(() => owner.update(scope, state => openConversationPreview(state, map)));
    expect(owner.read(scope).previews[0].pageTitle).toBe("Lisbon");
    act(() => owner.update(scope, state => openConversationFile(state, { id: "file:.env", path: ".env" })));
    for (const storage of [sessionStorage, localStorage]) {
      expect(JSON.stringify(storage)).not.toMatch(/Lisbon|\.env|recentViews|artifactPicked/);
    }
    newWindow();
    expect(owner.read(scope).previews).toEqual(views.previews);
    expect(owner.read(scope).activeId).toBe("chat");
  });

  it("bounds saved history and forgets deleted spaces even on a late write", () => {
    render();
    act(() => owner.update(scope, () => views));
    sessionStorage.setItem(pendingConversationLayoutKey(saved), "1");
    for (let i = 0; i <= 50; i++) saveConversationLayout(String(i), "space", "layout");
    expect(loadConversationLayout("0")).toBeNull();
    expect(loadConversationLayout("1")).toBe("layout");
    saveConversationLayout("keep", "other", "another");
    saveConversationLayout(saved, "space", JSON.stringify(views));
    forgetWorkspaceTabsForProjects(["space"]);
    expect(sessionStorage.getItem(pendingConversationLayoutKey(saved))).toBeNull();
    expect(JSON.stringify(sessionStorage)).not.toContain("marker.glb");
    saveConversationLayout("50", "space", "late");
    expect(loadConversationLayout("50")).toBeNull();
    expect(loadConversationLayout("keep")).toBe("another");
  });

  it("retains live tabs when storage is disabled", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked"); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked"); });
    render();
    act(() => owner.update(scope, () => files));
    expect(owner.read(scope)).toBe(files);
  });
});
