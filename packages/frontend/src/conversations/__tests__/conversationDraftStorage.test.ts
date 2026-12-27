// @vitest-environment jsdom
import { Capacitor } from "@capacitor/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { conversationsReducer, createInitialConversation, type ConversationsState } from "../conversationState";
import { restoreConversationDrafts, saveConversationDrafts } from "../conversationDraftStorage";

function state(projectKey = "space-a"): ConversationsState {
  return { projectKey, conversations: [createInitialConversation({ localId: "new-chat" })],
    activeId: "new-chat", sequence: 2, runMap: {} };
}
beforeEach(() => { localStorage.clear(); sessionStorage.clear(); vi.restoreAllMocks(); });

describe("conversation draft reloads", () => {
  it.each(["desktop", "mobile"])("restores unsent text across a full %s restart", (platform) => {
    if (platform === "mobile") vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
    else vi.stubGlobal("instafyDesktop", {});
    try {
      const original = state();
      original.conversations[0].draft = "Picnic in the rain?";
      saveConversationDrafts("user-a", original);
      sessionStorage.clear();
      expect(restoreConversationDrafts("user-b", state()).conversations[0].draft).toBe("");
      expect(restoreConversationDrafts("user-a", state("space-b")).conversations[0].draft).toBe("");
      expect(restoreConversationDrafts("user-a", state()).conversations[0].draft).toBe("Picnic in the rain?");
      saveConversationDrafts("user-a", state());
      expect(localStorage.length).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("carries an open app session through the update without reviving sent text", () => {
    const original = state();
    original.conversations[0].draft = "From the old session";
    saveConversationDrafts("user-a", original);
    vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
    const restored = restoreConversationDrafts("user-a", state());
    expect(restored.conversations[0].draft).toBe("From the old session");
    saveConversationDrafts("user-a", restored);
    expect(sessionStorage.length).toBe(0);
    saveConversationDrafts("user-a", state());
    expect(restoreConversationDrafts("user-a", state()).conversations[0].draft).toBe("");
  });

  it("keeps web drafts in their original tab", () => {
    const original = state();
    original.conversations[0].draft = "This tab only";
    saveConversationDrafts("user-a", original);
    sessionStorage.clear();
    expect(restoreConversationDrafts("user-a", state()).conversations[0].draft).toBe("");
  });

  it.each(["request", "review"])("keeps the private %s draft's choice across a reload without account details", (mode) => {
    const original = state();
    const review = { mode, requireDifferentAi: true,
      sourceMessageId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" };
    Object.assign(original.conversations[0], { draft: "@sky review", reviewDraft: { ...review, accountLabel: "Work" } });
    saveConversationDrafts("user-a", original);
    expect(restoreConversationDrafts("user-a", state()).conversations[0].reviewDraft).toEqual(review);
    expect(restoreConversationDrafts("user-b", state()).conversations[0].reviewDraft).toBeUndefined();
    expect(sessionStorage.getItem(sessionStorage.key(0)!)).not.toContain("Work");
  });

  it("keeps a split follow-up after the first draft is sent, scoped to this user and project", () => {
    const original = state();
    original.conversations[0].nextDraft = "@review check totals.js";
    saveConversationDrafts("user-a", original);
    expect(restoreConversationDrafts("user-a", state()).conversations[0].nextDraft).toBe("@review check totals.js");
    expect(restoreConversationDrafts("user-b", state()).conversations[0].nextDraft).toBeUndefined();
    expect(restoreConversationDrafts("user-a", state("space-b")).conversations[0].nextDraft).toBeUndefined();
    original.conversations[0].nextDraft = undefined;
    saveConversationDrafts("user-a", original);
    expect(restoreConversationDrafts("user-a", state()).conversations[0].nextDraft).toBeUndefined();
  });
  it("restores both a never-sent chat and an established chat without persisting history", () => {
    const original = state();
    original.conversations[0].draft = "Keep my first draft";
    original.conversations[0].draftEditorState = '{"root":{}}';
    original.conversations.push({ ...createInitialConversation({ localId: "saved-chat",
      controllerId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" }), draft: "Next message", title: "Shopping" });
    original.sequence = 3;
    saveConversationDrafts("user-a", original);
    const reloaded = restoreConversationDrafts("user-a", state());
    expect(reloaded.conversations.map(c => [c.localId, c.draft])).toEqual([
      ["new-chat", "Keep my first draft"], ["saved-chat", "Next message"],
    ]);
    expect(reloaded.conversations[0].draftEditorState).toBe('{"root":{}}');
    expect(reloaded.conversations[1].controllerId).toBe("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
    expect(reloaded.sequence).toBe(3);
    expect(sessionStorage.getItem(sessionStorage.key(0)!)).not.toMatch(/messages|runtime|runMap/);
  });

  it("marks a controller chat rebuilt from a saved draft until the chat list confirms it", () => {
    const original = state();
    original.conversations[0].draft = "Never sent";
    original.conversations.push({ ...createInitialConversation({ localId: "saved-chat",
      controllerId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" }), draft: "Next message" });
    saveConversationDrafts("user-a", original);
    const reloaded = restoreConversationDrafts("user-a", state());
    expect(reloaded.conversations.map(c => [c.localId, c.remoteSummaryPending ?? false])).toEqual([
      ["new-chat", false], ["saved-chat", true],
    ]);
    // A chat already loaded with its controller identity keeps what it has.
    const loaded = state();
    loaded.conversations.push({ ...createInitialConversation({ localId: "saved-chat",
      controllerId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" }), title: "Shopping" });
    const merged = restoreConversationDrafts("user-a", loaded);
    expect(merged.conversations[1]).toMatchObject({ draft: "Next message", title: "Shopping" });
    expect(merged.conversations[1].remoteSummaryPending).toBeUndefined();
  });

  it("keeps a private chat's draft private when only its address is known", () => {
    const controllerId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const original = state();
    original.conversations = [{ ...createInitialConversation({ localId: "saved-chat", controllerId }),
      draft: "Between us", title: "Salaries", visibility: "private" }];
    saveConversationDrafts("user-a", original);
    // A reload: the address gives the chat's ID, and nothing else of it.
    const reloaded = state();
    reloaded.conversations = [{ ...createInitialConversation({ localId: "saved-chat", controllerId }), remoteSummaryPending: true }];
    expect(restoreConversationDrafts("user-a", reloaded).conversations).toEqual([
      expect.objectContaining({ controllerId, draft: "Between us", title: "Salaries", visibility: "private", remoteSummaryPending: true }),
    ]);
  });

  it("remembers which chat a draft was left by, until its address links it again", () => {
    const controllerId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const original = conversationsReducer(
      { ...state(), conversations: [{ ...createInitialConversation({ localId: "new-chat", controllerId }), draft: "Between us" }] },
      { type: "SET_CONTROLLER", id: "new-chat", controllerId: null },
    );
    saveConversationDrafts("user-a", original);
    expect(restoreConversationDrafts("user-a", state()).conversations[0])
      .toMatchObject({ controllerId: null, unavailableControllerId: controllerId, draft: "Between us" });

    const linked = state();
    linked.conversations = [{ ...createInitialConversation({ localId: "new-chat", controllerId }), remoteSummaryPending: true }];
    const restored = restoreConversationDrafts("user-a", linked).conversations[0];
    expect(restored).toMatchObject({ controllerId, draft: "Between us" });
    expect(restored.unavailableControllerId).toBeUndefined();
  });

  it.each([true, false])("keeps a private draft separate when a link reuses its local ID (lost: %s)", (lost) => {
    const original = state();
    const id = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    Object.assign(original.conversations[0], { controllerId: id, visibility: "private", draft: "Between us" });
    saveConversationDrafts("user-a", lost
      ? conversationsReducer(original, { type: "SET_CONTROLLER", id: original.conversations[0].localId, controllerId: null })
      : original);

    const opened = state();
    const other = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
    Object.assign(opened.conversations[0], { controllerId: other, remoteSummaryPending: true });
    const restored = restoreConversationDrafts("user-a", opened);
    expect(restored.conversations[0]).toEqual(opened.conversations[0]);
    expect(restored.conversations[1]).toMatchObject({
      draft: "Between us", visibility: "private", controllerId: lost ? null : id,
    });
    expect(restored.conversations[1].localId).not.toBe(opened.activeId);
    if (lost) expect(restored.conversations[1].unavailableControllerId).toBe(id);
  });

  it("isolates accounts and spaces, and removes a sent or cleared draft", () => {
    const original = state(); original.conversations[0].draft = "Private draft";
    saveConversationDrafts("user-a", original);
    expect(restoreConversationDrafts("user-b", state()).conversations[0].draft).toBe("");
    expect(restoreConversationDrafts("user-a", state("space-b")).conversations[0].draft).toBe("");
    original.conversations[0].draft = "";
    saveConversationDrafts("user-a", original);
    expect(restoreConversationDrafts("user-a", state()).conversations[0].draft).toBe("");
    expect(sessionStorage.length).toBe(0);
  });

  it("restores a private controller identity onto the URL's empty placeholder", () => {
    const original = state();
    Object.assign(original.conversations[0], { draft: "Private", visibility: "private",
      controllerId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" });
    saveConversationDrafts("user-a", original);
    expect(restoreConversationDrafts("user-a", state()).conversations[0]).toMatchObject({
      draft: "Private", visibility: "private", controllerId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    });
  });

  it("keeps a newer mounted draft and tolerates blocked or malformed storage", () => {
    const original = state(); original.conversations[0].draft = "Old text";
    saveConversationDrafts("user-a", original);
    const mounted = state(); mounted.conversations[0].draft = "New text";
    expect(restoreConversationDrafts("user-a", mounted).conversations[0].draft).toBe("New text");
    sessionStorage.setItem(sessionStorage.key(0)!, "{broken");
    expect(restoreConversationDrafts("user-a", mounted)).toBe(mounted);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked"); });
    expect(() => saveConversationDrafts("user-a", mounted)).not.toThrow();
  });

  it("keeps closed drafts closed and removes deleted drafts", () => {
    const original = state();
    Object.assign(original.conversations[0], { draft: "Keep closed", lifecycleStatus: "hidden" });
    saveConversationDrafts("user-a", original);
    expect(restoreConversationDrafts("user-a", state()).conversations[0].lifecycleStatus).toBe("hidden");
    original.conversations[0].lifecycleStatus = "deleted";
    saveConversationDrafts("user-a", original);
    expect(sessionStorage.length).toBe(0);
  });
});
