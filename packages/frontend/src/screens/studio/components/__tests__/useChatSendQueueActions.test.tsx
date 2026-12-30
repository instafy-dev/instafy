// @vitest-environment jsdom

import { act, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { MutableRefObject } from "react";
import { $createLineBreakNode, $createParagraphNode, $createTextNode, $getRoot, createEditor } from "lexical";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chatSendQueueKeys,
  readChatSendQueue,
  writeChatSendQueue,
  type EditingQueuedChatItem,
  type QueuedChatSendItem,
} from "../chatSendQueueStorage";
import { useChatLocalSendQueue } from "../useChatLocalSendQueue";
import { useChatSendQueueActions } from "../useChatSendQueueActions";
import type { ServerQueuedChatSendItem } from "../useChatServerSendQueue";
import { buildServerSendQueuePromptBody, mapServerSendQueueEntryToQueuedItem } from "../useChatServerSendQueue";
import { queuedMentionComposer, QUEUED_MENTION_USER_ID } from "./fixtures/queuedMentionComposer";
import { queuedComposerDispatchMessage } from "../chatSendQueueComposer";

function hydratedPickerItem() {
  const composer = queuedMentionComposer();
  const browserPageTarget = { id: "page-1", url: "https://example.test/", host: "example.test", label: "Example" };
  const body = buildServerSendQueuePromptBody({
    message: queuedComposerDispatchMessage({ message: composer.message, browserLaunchMode: null }),
    composerMessage: composer.message, editorState: composer.editorState, browserPageTarget,
    targetAgentHandles: ["octo"], metadata: { mentionedUserIds: [QUEUED_MENTION_USER_ID] },
  });
  return mapServerSendQueueEntryToQueuedItem({
    id: "entry-1", conversationId: "controller-conversation-1", status: "queued", queuePosition: 10, targetAgentHandles: ["octo"],
    updatedAt: "2026-10-23T12:00:00.123456Z", message: JSON.parse(JSON.stringify(body)), createdAt: new Date().toISOString(), dispatchedAt: null, errorMessage: null,
  })!;
}

type HookOptions = Parameters<typeof useChatSendQueueActions>[0];
type HookResult = ReturnType<typeof useChatSendQueueActions>;

function createServerItem(
  overrides: Partial<ServerQueuedChatSendItem> = {},
): ServerQueuedChatSendItem {
  return {
    id: "entry-1",
    message: "Queued for Octo",
    editorState: null,
    createdAt: Date.now(),
    targetAgentHandles: ["octo"],
    browserPageTarget: null,
    browserLaunchMode: null,
    metadata: null,
    source: "server",
    updatedAt: "2026-10-23T12:00:00.123456Z",
    status: "queued",
    errorMessage: null,
    ...overrides,
  };
}

function createLocalItem(overrides: Partial<QueuedChatSendItem> = {}): QueuedChatSendItem {
  return {
    id: "local-1",
    message: "Queued locally",
    editorState: null,
    createdAt: Date.now(),
    targetAgentHandles: ["octo"],
    browserPageTarget: null,
    browserLaunchMode: null,
    metadata: null,
    ...overrides,
  };
}

function plainEditorState(message: string, format = 0): string {
  const editor = createEditor({ onError: (error) => { throw error; } });
  editor.update(() => {
    const paragraph = $createParagraphNode();
    for (const [index, line] of message.split("\n").entries()) {
      if (index) paragraph.append($createLineBreakNode());
      paragraph.append($createTextNode(line).setFormat(format));
    }
    $getRoot().append(paragraph);
    expect($getRoot().getTextContent()).toBe(message);
  }, { discrete: true });
  return JSON.stringify(editor.getEditorState().toJSON());
}

function createOptions(overrides: Partial<HookOptions> = {}): HookOptions {
  return {
    activeProjectId: "project-1",
    activeConversationControllerId: "controller-conversation-1",
    activeConversationId: "conversation-local",
    chatHistoryLoading: false,
    heldMessageRetry: () => ({ waitReason: null }),
    chatSendQueue: [],
    clearAcceptedDraft: vi.fn(),
    credentialsReady: true,
    dispatchServerSendQueueEntryNow: vi.fn(async () => true),
    editingQueuedItem: null,
    restoreServerSendQueueItem: vi.fn(async () => true),
    focusInput: vi.fn(),
    hostedRuntimeEnsuring: false,
    imageAttachmentCount: 0,
    inputEditorState: null,
    inputValue: "",
    interruptConversationRuns: vi.fn(async () => []),
    invitePromptOpen: false,
    isAssistantTyping: false,
    latestInputValueRef: { current: "" },
    onInputChange: vi.fn(),
    outOfCredits: false,
    queuedTargetHandlesByItemId: new Map<string, string[]>(),
    recoverDraft: vi.fn(),
    refreshCredentialRequirements: vi.fn(async () => undefined),
    refreshServerSendQueue: vi.fn(async () => true),
    removeServerSendQueueEntry: vi.fn(async () => true),
    resolvePromptAgentTargets: vi.fn(() => ({ targetHandles: [] })),
    resolveQueuedItemTargets: (item: QueuedChatSendItem) => item.targetAgentHandles,
    runtimeReady: true,
    sendingAttachment: false,
    serverSendQueueItems: [],
    serverQueueHydrated: true,
    setChatSendQueue: vi.fn(),
    setChatSendQueueExpanded: vi.fn(),
    setEditingQueuedItem: vi.fn(),
    setPendingBrowserLaunchMode: vi.fn(),
    showStatus: vi.fn(),
    submissionPending: false,
    submitMessage: vi.fn(async () => true),
    targetsOverlapActiveRuns: vi.fn(() => false),
    waitingForPreferredRuntime: false,
    ...overrides,
  };
}

function Harness({
  options,
  resultRef,
}: {
  options: HookOptions;
  resultRef: MutableRefObject<HookResult | null>;
}) {
  resultRef.current = useChatSendQueueActions(options);
  return null;
}

describe("useChatSendQueueActions", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  async function renderHook(options: HookOptions): Promise<MutableRefObject<HookResult | null>> {
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => {
      root.render(<Harness options={options} resultRef={resultRef} />);
    });
    return resultRef;
  }

  it.each([
    { draft: "Unsent work", attachments: 0, uploading: false },
    { draft: "", attachments: 1, uploading: false },
    { draft: "", attachments: 0, uploading: true },
  ])("protects the existing composer before editing a queued message: %j", async ({ draft, attachments, uploading }) => {
    const options = createOptions({
      serverSendQueueItems: [createServerItem()],
      latestInputValueRef: { current: draft },
      imageAttachmentCount: attachments,
      sendingAttachment: uploading,
    });
    const result = await renderHook(options);
    await act(async () => result.current?.handleEditQueuedMessage("entry-1"));
    expect(options.removeServerSendQueueEntry).not.toHaveBeenCalled();
    expect(options.onInputChange).not.toHaveBeenCalled();
    expect(options.setEditingQueuedItem).not.toHaveBeenCalled();
    expect(options.showStatus).toHaveBeenCalled();
  });

  it.each([true, false])("protects text typed while cancellation is pending (restore succeeds: %s)", async (restored) => {
    let resolveRemoval!: (removed: boolean) => void;
    const options = createOptions({
      serverSendQueueItems: [createServerItem()],
      removeServerSendQueueEntry: vi.fn(() => new Promise<boolean>((resolve) => { resolveRemoval = resolve; })),
      restoreServerSendQueueItem: vi.fn(async () => restored),
    });
    const result = await renderHook(options);
    let editing!: Promise<void>;
    await act(async () => { editing = result.current!.handleEditQueuedMessage("entry-1"); });
    expect(result.current?.queueEditPending).toBe(true);
    await act(async () => result.current?.handleEditQueuedMessage("entry-1"));
    expect(options.removeServerSendQueueEntry).toHaveBeenCalledTimes(1);
    options.latestInputValueRef.current = "Typed during the request";
    await act(async () => { resolveRemoval(true); await editing; });
    expect(options.onInputChange).not.toHaveBeenCalled();
    expect(options.restoreServerSendQueueItem).toHaveBeenCalledWith("entry-1", expect.objectContaining({ composerMessage: "Queued for Octo" }), "queued");
    expect(options.latestInputValueRef.current).toBe("Typed during the request");
    if (restored) {
      const update = vi.mocked(options.setEditingQueuedItem).mock.calls[0][0];
      expect(typeof update).toBe("function");
      if (typeof update === "function") expect(update(null)).toBeNull();
    } else {
      expect(options.setEditingQueuedItem).toHaveBeenCalledWith(expect.objectContaining({ restoreOnly: true }));
    }
  });

  it("does not cancel an entry on an older controller that cannot restore its slot", async () => {
    const options = createOptions({ serverSendQueueItems: [createServerItem({ updatedAt: undefined })] });
    const result = await renderHook(options);
    await act(async () => result.current?.handleEditQueuedMessage("entry-1"));
    expect(options.removeServerSendQueueEntry).not.toHaveBeenCalled();
    expect(options.onInputChange).not.toHaveBeenCalled();
    expect(options.showStatus).toHaveBeenCalledWith(expect.stringContaining("Update the controller"), "warning", 5000);
  });

  it("offers recovery on returning after switching chats during a failed restore", async () => {
    let finishRemoval!: (removed: boolean) => void;
    const options = createOptions({
      serverSendQueueItems: [createServerItem()],
      removeServerSendQueueEntry: vi.fn(() => new Promise<boolean>((resolve) => { finishRemoval = resolve; })),
      restoreServerSendQueueItem: vi.fn(async () => false),
    });
    const result = await renderHook(options);
    let edit!: Promise<void>;
    await act(async () => { edit = result.current!.handleEditQueuedMessage("entry-1"); });
    await renderHook({ ...options, activeConversationId: "other-conversation" });
    await act(async () => { finishRemoval(true); await edit; });
    expect(options.onInputChange).not.toHaveBeenCalled();
    expect(options.setEditingQueuedItem).not.toHaveBeenCalled();
    await renderHook(options);
    expect(options.setEditingQueuedItem).toHaveBeenCalledWith(expect.objectContaining({
      item: expect.objectContaining({ id: "entry-1" }), restoreOnly: true,
    }));
  });

  it("clears recovery if the user returns to the chat before automatic restore succeeds", async () => {
    let finishRemoval!: (removed: boolean) => void;
    let finishRestore!: (restored: boolean) => void;
    let recovery: EditingQueuedChatItem | null = null;
    const options = createOptions({
      serverSendQueueItems: [createServerItem()],
      removeServerSendQueueEntry: vi.fn(() => new Promise<boolean>((resolve) => { finishRemoval = resolve; })),
      restoreServerSendQueueItem: vi.fn(() => new Promise<boolean>((resolve) => { finishRestore = resolve; })),
      setEditingQueuedItem: vi.fn((update) => { recovery = typeof update === "function" ? update(recovery) : update; }),
    });
    const result = await renderHook(options);
    let edit!: Promise<void>;
    await act(async () => { edit = result.current!.handleEditQueuedMessage("entry-1"); });
    await renderHook({ ...options, activeConversationId: "other-conversation" });
    await act(async () => { finishRemoval(true); });
    expect(options.restoreServerSendQueueItem).toHaveBeenCalledTimes(1);

    options.latestInputValueRef.current = "A draft that must stay";
    await renderHook(options);
    expect(recovery).toEqual(expect.objectContaining({ restoreOnly: true, item: expect.objectContaining({ id: "entry-1" }) }));
    await act(async () => { finishRestore(true); await edit; });

    expect(recovery).toBeNull();
    expect(options.latestInputValueRef.current).toBe("A draft that must stay");
    expect(options.onInputChange).not.toHaveBeenCalled();
    expect(options.setPendingBrowserLaunchMode).not.toHaveBeenCalled();
    const clearRecovery = vi.mocked(options.setEditingQueuedItem).mock.calls.at(-1)![0];
    expect(typeof clearRecovery).toBe("function");
    if (typeof clearRecovery === "function") {
      const unrelated = { item: createLocalItem(), targetAgentHandles: [], restoreOnly: true };
      const normalEdit = { item: createServerItem(), targetAgentHandles: [] };
      expect(clearRecovery(unrelated)).toBe(unrelated);
      expect(clearRecovery(normalEdit)).toBe(normalEdit);
    }
    vi.mocked(options.setEditingQueuedItem).mockClear();
    await renderHook({ ...options, activeConversationId: "other-conversation" });
    await renderHook(options);
    expect(options.setEditingQueuedItem).not.toHaveBeenCalled();
  });

  it("keeps failed automatic restore in its original chat after navigation during the request", async () => {
    let finishRemoval!: (removed: boolean) => void;
    let finishRestore!: (restored: boolean) => void;
    const options = createOptions({
      serverSendQueueItems: [createServerItem()],
      removeServerSendQueueEntry: vi.fn(() => new Promise<boolean>((resolve) => { finishRemoval = resolve; })),
      restoreServerSendQueueItem: vi.fn(() => new Promise<boolean>((resolve) => { finishRestore = resolve; })),
    });
    const result = await renderHook(options);
    let edit!: Promise<void>;
    await act(async () => { edit = result.current!.handleEditQueuedMessage("entry-1"); });
    options.latestInputValueRef.current = "Typed during cancellation";
    await act(async () => { finishRemoval(true); });
    expect(options.restoreServerSendQueueItem).toHaveBeenCalledTimes(1);

    await renderHook({ ...options, activeConversationId: "other-conversation" });
    await act(async () => { finishRestore(false); await edit; });
    expect(options.setEditingQueuedItem).not.toHaveBeenCalled();
    expect(options.onInputChange).not.toHaveBeenCalled();

    await renderHook(options);
    expect(options.setEditingQueuedItem).toHaveBeenCalledWith(expect.objectContaining({
      restoreOnly: true, item: expect.objectContaining({ id: "entry-1" }),
    }));
    expect(options.latestInputValueRef.current).toBe("Typed during cancellation");
  });

  it("does not offer to restore an edit already sent while another chat was open", async () => {
    let finishSend!: (sent: boolean) => void;
    const item = createLocalItem();
    const options = createOptions({
      chatSendQueue: [item], runtimeReady: false,
      submitMessage: vi.fn(() => new Promise<boolean>((resolve) => { finishSend = resolve; })),
    });
    const initial = await renderHook(options);
    await act(async () => initial.current?.handleEditQueuedMessage(item.id));
    const editing = vi.mocked(options.setEditingQueuedItem).mock.calls[0][0];
    if (typeof editing === "function" || !editing) throw new Error("expected queued edit");
    const result = await renderHook({ ...options, chatSendQueue: [], editingQueuedItem: editing, inputValue: item.message });
    let sending!: Promise<void>;
    await act(async () => { sending = result.current!.handleSendEditedMessageNow(); });
    await renderHook({ ...options, chatSendQueue: [], activeConversationId: "other-chat" });
    await act(async () => { finishSend(true); await sending; });
    vi.mocked(options.setEditingQueuedItem).mockClear();
    await renderHook({ ...options, chatSendQueue: [] });
    expect(options.setEditingQueuedItem).not.toHaveBeenCalled();
  });

  it.each(["cancel", "save", "save the same words"])("restores the middle local item to its original position on %s", async (action) => {
    const a = createLocalItem({ id: "a", message: "First" });
    const b = createLocalItem({ id: "b", message: "Middle", clientMessageId: "edited-before" });
    const c = createLocalItem({ id: "c", message: "Third" });
    const added = createLocalItem({ id: "added", message: "Added during edit" });
    const options = createOptions({
      chatSendQueue: [a, c, added],
      editingQueuedItem: { item: b, targetAgentHandles: ["octo"], originalQueueOrder: ["a", "b", "c"] },
      inputValue: action === "save" ? "Updated middle" : b.message,
      latestInputValueRef: { current: action === "save" ? "Updated middle" : b.message },
    });
    const result = await renderHook(options);
    await act(async () => action === "cancel" ? result.current?.handleCancelQueuedEdit() : result.current?.handleRequeueEditedMessage());
    const update = vi.mocked(options.setChatSendQueue).mock.calls[0][0];
    const queue = typeof update === "function" ? update([a, c, added]) : update;
    expect(queue.map((item) => item.id)).toEqual(["a", "b", "c", "added"]);
    expect(queue[1].message).toBe(action === "save" ? "Updated middle" : "Middle");
    expect(queue[1].createdAt).toBe(b.createdAt);
    // Under its old id, the controller would refuse other words as a message it knows.
    if (action === "save") expect(queue[1].clientMessageId).toMatch(/^[0-9a-f-]{36}$/);
    else expect(queue[1].clientMessageId).toBe("edited-before");
  });

  it("routes the ordinary composer action to Save queue during an edit", async () => {
    const first = createLocalItem({ id: "first", message: "First" });
    const edited = createLocalItem({ id: "edited", message: "Old second" });
    const options = createOptions({
      chatSendQueue: [first],
      editingQueuedItem: { item: edited, targetAgentHandles: ["octo"], originalQueueOrder: ["first", "edited"] },
      inputValue: "Updated second", latestInputValueRef: { current: "Updated second" },
    });
    const result = await renderHook(options);
    await act(async () => { expect(await result.current?.handleQueuedEditComposerSubmit()).toBe(true); });
    expect(options.submitMessage).not.toHaveBeenCalled();
    expect(options.setEditingQueuedItem).toHaveBeenCalledWith(null);
    const update = vi.mocked(options.setChatSendQueue).mock.calls[0][0];
    const queue = typeof update === "function" ? update([first]) : update;
    expect(queue.map((item) => item.message)).toEqual(["First", "Updated second"]);
  });

  it.each([false, true])("does not intercept independent sends or protected drafts (restore only: %s)", async (restoreOnly) => {
    const options = createOptions({
      editingQueuedItem: { item: createLocalItem(), targetAgentHandles: ["octo"], restoreOnly },
    });
    const result = await renderHook(options);
    expect(result.current?.handleQueuedEditComposerSubmit({ message: "Independent task", editorState: null })).toBeNull();
    if (restoreOnly) expect(result.current?.handleQueuedEditComposerSubmit()).toBeNull();
    expect(options.setChatSendQueue).not.toHaveBeenCalled();
  });

  it("does not drop newly added images when saving a queued text edit", async () => {
    const item = createLocalItem();
    const options = createOptions({
      editingQueuedItem: { item, targetAgentHandles: ["octo"] },
      inputValue: item.message, latestInputValueRef: { current: item.message }, imageAttachmentCount: 1,
    });
    const result = await renderHook(options);
    await act(async () => { expect(await result.current?.handleQueuedEditComposerSubmit()).toBe(false); });
    expect(options.setChatSendQueue).not.toHaveBeenCalled();
    expect(options.setEditingQueuedItem).not.toHaveBeenCalledWith(null);
    expect(options.onInputChange).not.toHaveBeenCalled();
    expect(options.submitMessage).not.toHaveBeenCalled();
    await act(async () => result.current?.handleSendEditedMessageNow());
    expect(options.submitMessage).not.toHaveBeenCalled();
    await act(async () => result.current?.handleCancelQueuedEdit());
    expect(options.setChatSendQueue).toHaveBeenCalledTimes(1);
    expect(options.setEditingQueuedItem).toHaveBeenCalledWith(null);
    expect(options.onInputChange).not.toHaveBeenCalled();
  });

  it.each(["Queued locally", "First line\nSecond line"])("clears an unchanged plain draft after Lexical hydration on Cancel: %s", async (message) => {
    const item = createLocalItem({ message, editorState: null });
    const options = createOptions({
      editingQueuedItem: { item, targetAgentHandles: ["octo"] },
      inputValue: item.message, latestInputValueRef: { current: item.message }, inputEditorState: plainEditorState(message),
    });
    const result = await renderHook(options);
    await act(async () => result.current?.handleCancelQueuedEdit());
    expect(options.setChatSendQueue).toHaveBeenCalledTimes(1);
    expect(options.onInputChange).toHaveBeenCalledWith("conversation-local", "", null);
    expect(options.latestInputValueRef.current).toBe("");
  });

  it("keeps changed formatting when canceling an edit with unchanged display text", async () => {
    const item = createLocalItem();
    const options = createOptions({
      editingQueuedItem: { item, targetAgentHandles: ["octo"] },
      inputValue: item.message, latestInputValueRef: { current: item.message }, inputEditorState: plainEditorState(item.message, 1),
    });
    const result = await renderHook(options);
    await act(async () => result.current?.handleCancelQueuedEdit());
    expect(options.setChatSendQueue).toHaveBeenCalledTimes(1);
    expect(options.onInputChange).not.toHaveBeenCalled();
    expect(options.setPendingBrowserLaunchMode).not.toHaveBeenCalled();
  });

  it("keeps a changed mention identity when canceling an edit with unchanged display text", async () => {
    const composer = queuedMentionComposer();
    const item = createLocalItem(composer);
    const options = createOptions({
      editingQueuedItem: { item, targetAgentHandles: ["octo"] },
      inputValue: item.message, latestInputValueRef: { current: item.message },
      inputEditorState: composer.editorState.replace(QUEUED_MENTION_USER_ID, "aaaaaaaa-bbbb-4ccc-8ddd-ffffffffffff"),
    });
    const result = await renderHook(options);
    await act(async () => result.current?.handleCancelQueuedEdit());
    expect(options.setChatSendQueue).toHaveBeenCalledTimes(1);
    expect(options.onInputChange).not.toHaveBeenCalled();
    expect(options.setPendingBrowserLaunchMode).not.toHaveBeenCalled();
  });

  it("keeps a previously failed server item failed after reload and Save queue", async () => {
    const item = createServerItem({ status: "failed" });
    const options = createOptions({ editingQueuedItem: { item, targetAgentHandles: ["octo"] }, inputValue: "Revised" });
    const result = await renderHook(options);
    await act(async () => { await result.current?.handleRequeueEditedMessage(); });
    expect(options.restoreServerSendQueueItem).toHaveBeenCalledWith(item.id, expect.objectContaining({ composerMessage: "Revised" }), "failed");
  });

  it("keeps a previously failed server item failed when canceling its edit", async () => {
    const item = createServerItem({ status: "failed" });
    const options = createOptions({ editingQueuedItem: { item, targetAgentHandles: ["octo"] } });
    const result = await renderHook(options);
    await act(async () => result.current?.handleCancelQueuedEdit());
    expect(options.restoreServerSendQueueItem).toHaveBeenCalledWith(item.id, expect.objectContaining({ composerMessage: item.message }), "failed");
  });

  it.each(["cancel", "save"])("keeps a refused server edit stopped on %s", async (action) => {
    const item = createServerItem({ needsManualSend: true });
    const options = createOptions({ editingQueuedItem: { item, targetAgentHandles: ["octo"] }, inputValue: "New words" });
    const result = await renderHook(options);
    await act(async () => {
      if (action === "save") await result.current?.handleRequeueEditedMessage();
      else await result.current?.handleCancelQueuedEdit();
    });
    expect(options.restoreServerSendQueueItem).toHaveBeenCalledWith(item.id, expect.objectContaining({
      composerMessage: action === "save" ? "New words" : item.message,
    }), "failed");
    expect(options.setChatSendQueue).not.toHaveBeenCalled();
  });

  it.each(["local", "server"])("a late refusal keeps a %s edit paused after leaving and reopening its chat", async (source) => {
    const server = source === "server" ? createServerItem() : null;
    const item = server ?? createLocalItem();
    let editing: EditingQueuedChatItem | null = null;
    const options = createOptions({
      runtimeReady: false,
      setEditingQueuedItem: update => { editing = typeof update === "function" ? update(editing) : update; },
      submitMessage: vi.fn(async () => false),
    });
    const initial = await renderHook({ ...options, serverSendQueueItems: server ? [server] : [], chatSendQueue: server ? [] : [item] });
    await act(async () => initial.current?.handleEditQueuedMessage(item.id));
    const edit = await renderHook({ ...options, editingQueuedItem: editing, inputValue: item.message });
    await act(async () => edit.current?.handleSendEditedMessageNow());
    // The invite prompt can report a refusal after the edit has become a recovery action.
    await renderHook({ ...options, activeConversationId: "other-chat" });
    await renderHook(options);
    expect(editing).toMatchObject({ restoreOnly: true, item });
    await act(async () => { vi.mocked(options.submitMessage).mock.calls[0][1]?.onNotSent?.("allowance"); });
    expect(editing).toMatchObject({ restoreOnly: true, item: { ...item, needsManualSend: true } });
    expect(options.clearAcceptedDraft).not.toHaveBeenCalled();
    const recovery = await renderHook({ ...options, editingQueuedItem: editing });
    await act(async () => recovery.current?.handleCancelQueuedEdit());
    expect(options.latestInputValueRef.current).toBe(item.message);
    if (server) {
      expect(options.restoreServerSendQueueItem).toHaveBeenCalledWith(item.id, expect.anything(), "failed");
    } else {
      const restore = vi.mocked(options.setChatSendQueue).mock.calls.at(-1)![0];
      expect(typeof restore === "function" && restore([])).toEqual([{ ...item, needsManualSend: true }]);
    }
  });

  it("clears only the original rich draft when Send now finishes after a formatting change", async () => {
    const item = createLocalItem({ needsManualSend: true });
    const text = "  Move it  ";
    const original = plainEditorState(text);
    const changed = plainEditorState(text, 1);
    let finish!: (ok: boolean) => void;
    const options = createOptions({
      editingQueuedItem: { item, targetAgentHandles: ["octo"] }, inputValue: text, inputEditorState: original,
      latestInputValueRef: { current: text },
      submitMessage: vi.fn(() => new Promise<boolean>(resolve => { finish = resolve; })),
    });
    const edit = await renderHook(options);
    let pending!: Promise<void>;
    await act(async () => { pending = edit.current!.handleSendEditedMessageNow(); });
    await renderHook({ ...options, inputEditorState: changed });
    await act(async () => { finish(true); await pending; });
    expect(vi.mocked(options.submitMessage).mock.calls[0][1]?.preserveComposer).toBe(true);
    expect(options.clearAcceptedDraft).toHaveBeenCalledExactlyOnceWith("conversation-local", text, original);
    expect(options.onInputChange).not.toHaveBeenCalled();
  });

  it("closes a rewritten queue edit accepted through an invitation without resurrecting its original", async () => {
    const item = createLocalItem({ needsManualSend: true });
    const options = createOptions({
      runtimeReady: false, inputValue: "Other words", submitMessage: vi.fn(async () => false),
    });
    const initial = await renderHook({ ...options, chatSendQueue: [item] });
    await act(async () => initial.current?.handleEditQueuedMessage(item.id));
    const editing = { item, targetAgentHandles: ["octo"] };
    const edit = await renderHook({ ...options, editingQueuedItem: editing });
    await act(async () => edit.current?.handleSendEditedMessageNow());
    vi.mocked(options.setEditingQueuedItem).mockClear();
    await act(async () => { vi.mocked(options.submitMessage).mock.calls[0][1]?.onInviteSent?.(); });
    const clear = vi.mocked(options.setEditingQueuedItem).mock.calls.at(-1)?.[0];
    const newer = { ...editing, item: { ...item, message: "Later" } };
    expect(typeof clear === "function" && clear(editing)).toBeNull();
    expect(options.clearAcceptedDraft).toHaveBeenCalledExactlyOnceWith("conversation-local", "Other words", null);
    expect(typeof clear === "function" && clear(newer)).toBe(newer);
    await renderHook({ ...options, activeConversationId: "other-chat" });
    await renderHook(options);
    expect(options.setEditingQueuedItem).toHaveBeenCalledTimes(1);
  });

  it("a late refusal cannot replace a newer edit in the same queue slot", async () => {
    const item = createLocalItem();
    const options = createOptions({
      runtimeReady: false, editingQueuedItem: { item, targetAgentHandles: ["octo"] },
      inputValue: item.message, submitMessage: vi.fn(async () => false),
    });
    const edit = await renderHook(options);
    await act(async () => edit.current?.handleSendEditedMessageNow());
    const newer = { ...item, message: "Other words", clientMessageId: "newer" };
    const next = await renderHook({ ...options, editingQueuedItem: null, chatSendQueue: [newer] });
    await act(async () => next.current?.handleEditQueuedMessage(newer.id));
    await act(async () => { vi.mocked(options.submitMessage).mock.calls[0][1]?.onNotSent?.("allowance"); });
    await renderHook({ ...options, editingQueuedItem: null, activeConversationId: "other-chat" });
    await renderHook({ ...options, editingQueuedItem: null });
    expect(options.setEditingQueuedItem).toHaveBeenLastCalledWith(expect.objectContaining({ restoreOnly: true, item: newer }));
  });

  it("preserves the original delivery intent when restoring a server edit", async () => {
    const item = createServerItem({ intent: "terminal_command" });
    const options = createOptions({ editingQueuedItem: { item, targetAgentHandles: ["octo"] } });
    const result = await renderHook(options);
    await act(async () => result.current?.handleCancelQueuedEdit());
    expect(options.restoreServerSendQueueItem).toHaveBeenCalledWith(item.id, expect.objectContaining({ intent: "terminal_command" }), "queued");
  });

  it("keeps edits available when the server cannot save and does not enqueue a fallback", async () => {
    const item = createServerItem();
    const options = createOptions({
      editingQueuedItem: { item, targetAgentHandles: ["octo"] }, inputValue: "Edited text", latestInputValueRef: { current: "Edited text" },
      restoreServerSendQueueItem: vi.fn(async () => false),
    });
    const result = await renderHook(options);
    await act(async () => result.current?.handleRequeueEditedMessage());
    expect(options.onInputChange).not.toHaveBeenCalled();
    expect(options.setEditingQueuedItem).not.toHaveBeenCalledWith(null);
    expect(options.setChatSendQueue).not.toHaveBeenCalled();
  });

  it("serializes Save and Cancel and preserves text typed while saving", async () => {
    let finishRestore!: (restored: boolean) => void;
    const item = createServerItem();
    const options = createOptions({
      editingQueuedItem: { item, targetAgentHandles: ["octo"] }, inputValue: "Saved edit", latestInputValueRef: { current: "Saved edit" },
      restoreServerSendQueueItem: vi.fn(() => new Promise<boolean>((resolve) => { finishRestore = resolve; })),
    });
    const result = await renderHook(options);
    let saving!: Promise<boolean>;
    await act(async () => { saving = result.current!.handleRequeueEditedMessage(); });
    expect(result.current?.queueEditPending).toBe(true);
    await act(async () => {
      await result.current?.handleRequeueEditedMessage();
      await result.current?.handleCancelQueuedEdit();
      await result.current?.handleSendEditedMessageNow();
    });
    expect(options.restoreServerSendQueueItem).toHaveBeenCalledTimes(1);
    expect(options.submitMessage).not.toHaveBeenCalled();
    options.latestInputValueRef.current = "New draft typed during Save";
    await act(async () => { finishRestore(true); await saving; });
    expect(options.onInputChange).not.toHaveBeenCalled();
    expect(options.setEditingQueuedItem).toHaveBeenCalledWith(null);
    expect(result.current?.queueEditPending).toBe(false);
  });

  it("does not save or send a protected draft while an interrupted edit needs restoring", async () => {
    const item = createServerItem();
    const options = createOptions({
      editingQueuedItem: { item, targetAgentHandles: ["octo"], restoreOnly: true },
      inputValue: "My protected draft", latestInputValueRef: { current: "My protected draft" },
    });
    const result = await renderHook(options);
    await act(async () => {
      await result.current?.handleRequeueEditedMessage();
      await result.current?.handleSendEditedMessageNow();
    });
    expect(options.restoreServerSendQueueItem).not.toHaveBeenCalled();
    expect(options.submitMessage).not.toHaveBeenCalled();
    await act(async () => result.current?.handleCancelQueuedEdit());
    expect(options.restoreServerSendQueueItem).toHaveBeenCalledTimes(1);
    expect(options.onInputChange).not.toHaveBeenCalled();
  });

  it("sends server entries now by interrupting runs and dispatching on the controller", async () => {
    const options = createOptions({
      interruptConversationRuns: vi.fn(async () => ["run-1"]),
      serverSendQueueItems: [createServerItem()],
      targetsOverlapActiveRuns: vi.fn(() => true),
    });
    const resultRef = await renderHook(options);

    await act(async () => {
      await resultRef.current?.handleSendQueuedMessageNow("entry-1");
    });

    expect(options.interruptConversationRuns).toHaveBeenCalledWith({
      conversationId: "controller-conversation-1",
      reason: "Interrupted by a new message",
      accessToken: null,
    });
    expect(options.dispatchServerSendQueueEntryNow).toHaveBeenCalledWith("entry-1");
    expect(options.submitMessage).not.toHaveBeenCalled();
  });

  it.each([true, false])("recomputes edited server-queue human mentions (selected mention: %s)", async (hasMention) => {
    const oldId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const newId = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
    const item = createServerItem({ metadata: { mentionedUserIds: [oldId], preserved: true } });
    const options = createOptions({
      editingQueuedItem: { item, targetAgentHandles: ["octo"] },
      inputValue: "Edited @teammate message",
      inputEditorState: JSON.stringify({ root: { children: hasMention ? [{ type: "user-mention", userId: newId, handle: "teammate" }] : [{ type: "text", text: "@teammate" }] } }),
    });
    const resultRef = await renderHook(options);
    await act(async () => resultRef.current?.handleRequeueEditedMessage());
    expect(options.restoreServerSendQueueItem).toHaveBeenCalledWith(item.id, expect.objectContaining({
      metadata: hasMention ? { mentionedUserIds: [newId], preserved: true } : { preserved: true },
    }), "queued");
  });

  it.each(["unchanged", "unrelated word", "removed token"])("preserves selected identities across server hydration, Edit, and requeue: %s", async (edit) => {
    const item = hydratedPickerItem();
    const initialOptions = createOptions({ serverSendQueueItems: [item] });
    const initial = await renderHook(initialOptions);
    await act(async () => { await initial.current?.handleEditQueuedMessage(item.id); });
    expect(initialOptions.onInputChange).toHaveBeenCalledWith("conversation-local", item.message, item.editorState);
    const edited = edit === "unchanged" ? { message: item.message, editorState: item.editorState }
      : queuedMentionComposer(" please check this updated page", edit !== "removed token");
    const options = createOptions({
      editingQueuedItem: { item, targetAgentHandles: ["octo"] },
      inputValue: edited.message, inputEditorState: edited.editorState,
    });
    const result = await renderHook(options);
    await act(async () => result.current?.handleRequeueEditedMessage());
    const payload = vi.mocked(options.restoreServerSendQueueItem).mock.calls[0][1];
    const body = buildServerSendQueuePromptBody(payload);
    expect(body.promptText).toBe(queuedComposerDispatchMessage({ ...item, message: edited.message }));
    const rehydrated = mapServerSendQueueEntryToQueuedItem({
      id: "entry-2", conversationId: "controller-conversation-1", status: "queued", queuePosition: 10, targetAgentHandles: ["octo"],
      message: body, createdAt: new Date().toISOString(), dispatchedAt: null, errorMessage: null,
    });
    expect(rehydrated?.editorState).toBe(edited.editorState);
    expect(rehydrated?.metadata?.mentionedUserIds).toEqual(edit === "removed token" ? undefined : [QUEUED_MENTION_USER_ID]);
    expect(rehydrated?.browserPageTarget).toEqual(item.browserPageTarget);
  });

  it.each([true, false])("forwards the hydrated edited nodes through Send edited now (mention remains: %s)", async (selected) => {
    const item = hydratedPickerItem();
    const edited = queuedMentionComposer(" please check the updated page", selected);
    const options = createOptions({
      editingQueuedItem: { item, targetAgentHandles: ["octo"] }, inputValue: edited.message, inputEditorState: edited.editorState,
    });
    const result = await renderHook(options);
    await act(async () => { await result.current?.handleSendEditedMessageNow(); });
    const payload = vi.mocked(options.submitMessage).mock.calls[0][0];
    expect(payload?.editorState).toBe(edited.editorState);
    expect(payload?.metadata?.mentionedUserIds).toEqual(selected ? [QUEUED_MENTION_USER_ID] : undefined);
    expect(payload?.browserPageTarget).toEqual(item.browserPageTarget);
  });

  it("keeps a failed restore editable instead of creating a duplicate fallback entry", async () => {
    const item = hydratedPickerItem();
    const options = createOptions({
      editingQueuedItem: { item, targetAgentHandles: ["octo"] }, restoreServerSendQueueItem: vi.fn(async () => false),
      inputValue: item.message, latestInputValueRef: { current: item.message },
    });
    const result = await renderHook(options);
    await act(async () => result.current?.handleCancelQueuedEdit());
    expect(options.setChatSendQueue).not.toHaveBeenCalled();
    expect(options.setEditingQueuedItem).not.toHaveBeenCalledWith(null);
    expect(options.onInputChange).not.toHaveBeenCalled();
    expect(options.showStatus).toHaveBeenCalledWith(expect.stringContaining("try Cancel again"), "error", 5000);
  });

  it("sends a press the person rewrote as their own message, and an unchanged one as the press it is", async () => {
    const item = createLocalItem({ message: "Every hour", metadata: { choiceAnswer: { agentHandle: "octo" }, runId: "run-1" } });
    const editing: EditingQueuedChatItem = { item, targetAgentHandles: ["octo"] };
    for (const [inputValue, metadata, unchanged] of [
      ["@maria can you do this instead?", { runId: "run-1" }, false],
      ["Every hour ", { choiceAnswer: { agentHandle: "octo" }, runId: "run-1" }, true],
    ] as const) {
      const options = createOptions({ editingQueuedItem: editing, inputValue, latestInputValueRef: { current: inputValue } });
      const result = await renderHook(options);
      await act(async () => result.current?.handleSendEditedMessageNow());
      expect(vi.mocked(options.submitMessage).mock.calls[0]?.[0]).toMatchObject({ message: inputValue.trim(), metadata });
      expect(vi.mocked(options.submitMessage).mock.calls[0]?.[0]?.metadata).toEqual(metadata);
      // The same words are the same message, which may be out already.
      expect(vi.mocked(options.submitMessage).mock.calls[0]?.[0]?.clientMessageId === "local-1").toBe(unchanged);
      expect(vi.mocked(options.submitMessage).mock.calls[0]?.[0]?.targetAgentHandles).toEqual(unchanged ? ["octo"] : undefined);

      await act(async () => { await result.current?.handleRequeueEditedMessage(); });
      const restore = vi.mocked(options.setChatSendQueue).mock.calls.at(-1)?.[0];
      const [saved] = typeof restore === "function" ? restore([]) : [];
      expect(saved).toMatchObject({ message: inputValue.trim() });
      expect(saved?.metadata).toEqual(metadata);
    }
  });

  it("keeps the local resend path for localStorage fallback entries", async () => {
    const runtimeOverride = {
      runtimeId: "shared-runtime-1",
      runtimeDisplayName: null,
      preferRuntime: true,
    };
    const options = createOptions({
      chatSendQueue: [createLocalItem({ runtimeOverride, clientMessageId: "edited-1" })],
      isAssistantTyping: true,
    });
    const resultRef = await renderHook(options);

    await act(async () => {
      await resultRef.current?.handleSendQueuedMessageNow("local-1");
    });

    expect(options.dispatchServerSendQueueEntryNow).not.toHaveBeenCalled();
    expect(options.submitMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Queued locally",
        runtimeOverride,
        clientMessageId: "edited-1",
      }),
      { allowWhileBusy: true, preserveComposer: true, onNotSent: expect.any(Function) },
    );
    expect(options.setChatSendQueue).toHaveBeenCalled();
  });

  it("does not auto-drain server queue entries (the controller dispatches them)", async () => {
    const options = createOptions({
      serverSendQueueItems: [createServerItem()],
    });
    await renderHook(options);

    await act(async () => {
      await Promise.resolve();
    });

    expect(options.submitMessage).not.toHaveBeenCalled();
    expect(options.dispatchServerSendQueueEntryNow).not.toHaveBeenCalled();
  });

  it("sends a message a stop left unsent only when its sender asks, through the controller", async () => {
    // The controller fails what was queued behind a turn a person stopped
    // once it gives that turn up; send now takes a failed entry.
    const unsent = createServerItem({
      status: "failed",
      errorMessage: "Not sent because the machine was stopped. Send it now if you still need it, or remove it.",
    });
    const options = createOptions({ runtimeReady: true, serverSendQueueItems: [unsent] });
    // A machine that is ready, or comes back, does not send it.
    await renderHook(options);
    await act(async () => {
      await Promise.resolve();
    });
    expect(options.dispatchServerSendQueueEntryNow).not.toHaveBeenCalled();

    // Nor does a stopped machine keep its sender from sending it now.
    const resultRef = await renderHook({ ...options, runtimeReady: false });
    await act(async () => {
      await resultRef.current?.handleSendQueuedMessageNow("entry-1");
    });
    expect(options.dispatchServerSendQueueEntryNow).toHaveBeenCalledWith("entry-1");
    expect(options.submitMessage).not.toHaveBeenCalled();
  });

  it("holds manual sends, including edits, before interrupting another reply", async () => {
    const item = createLocalItem({ needsManualSend: true });
    const options = createOptions({
      chatSendQueue: [item], targetsOverlapActiveRuns: () => true, heldMessageRetry: () => ({ waitReason: "No AI" }),
    });
    const queue = await renderHook(options);
    await act(async () => queue.current?.handleSendQueuedMessageNow(item.id));
    const edit = await renderHook({
      ...options, chatSendQueue: [], inputValue: item.message, editingQueuedItem: { item, targetAgentHandles: ["octo"] },
    });
    await act(async () => edit.current?.handleSendEditedMessageNow());
    expect(options.interruptConversationRuns).not.toHaveBeenCalled();
    expect(options.submitMessage).not.toHaveBeenCalled();
    expect(options.setChatSendQueue).not.toHaveBeenCalled();
    expect(options.clearAcceptedDraft).not.toHaveBeenCalled();
  });

  it("only lets the sender retry a held message for recipients with their own AI", async () => {
    const item = createLocalItem({ needsManualSend: true });
    const other = createLocalItem({ id: "other", needsManualSend: true, targetAgentHandles: ["octo", "missing"] });
    const options = createOptions({
      chatSendQueue: [item, other], credentialsReady: false,
      heldMessageRetry: handles => ({ waitReason: handles.length === 1 && handles[0] === "octo" ? null : "No AI" }),
      targetsOverlapActiveRuns: () => true,
    });
    const queue = await renderHook(options);
    expect(options.submitMessage).not.toHaveBeenCalled();
    await act(async () => queue.current?.handleSendQueuedMessageNow(other.id));
    expect(options.interruptConversationRuns).not.toHaveBeenCalled();
    expect(options.submitMessage).not.toHaveBeenCalled();
    await act(async () => queue.current?.handleSendQueuedMessageNow(item.id));
    expect(options.submitMessage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ targetAgentHandles: ["octo"], clientMessageId: item.id }), expect.anything(),
    );
    const editing = { ...options, chatSendQueue: [], editingQueuedItem: { item, targetAgentHandles: ["octo"] } };
    const changed = await renderHook({
      ...editing, inputValue: "@missing new words",
      resolveQueuedItemTargets: edited => edited.targetAgentHandles.length ? edited.targetAgentHandles : ["missing"],
    });
    expect(changed.current?.editingRetry?.waitReason).toBe("No AI");
    await act(async () => changed.current?.handleSendEditedMessageNow());
    expect(options.submitMessage).toHaveBeenCalledTimes(1);
    const original = await renderHook({ ...editing, inputValue: item.message });
    expect(original.current?.editingRetry?.waitReason).toBeNull();
    await act(async () => original.current?.handleSendEditedMessageNow());
    expect(options.submitMessage).toHaveBeenCalledTimes(2);
  });

  it("keeps a refused message in its own queue across reload and sends only on request", async () => {
    const keys = chatSendQueueKeys("project-1", "chat-a", "server-a", "user-1");
    const item = createLocalItem({ message: "Move it  left", editorState: "rich", clientMessageId: "edited-1" });
    writeChatSendQueue(keys[0], [item]);
    const submit = vi.fn<HookOptions["submitMessage"]>()
      .mockImplementationOnce(async (_message, options) => {
        options?.onNotSent?.("allowance");
        return false;
      })
      .mockResolvedValue(true);
    let actions: HookResult;
    function Panel() {
      const [chatSendQueue, setChatSendQueue] = useChatLocalSendQueue(keys, []);
      actions = useChatSendQueueActions(createOptions({ chatSendQueue, setChatSendQueue, submitMessage: submit }));
      return null;
    }
    await act(async () => root.render(<Panel />));
    expect(readChatSendQueue(keys[0])).toMatchObject([{ ...item, needsManualSend: true }]);
    await act(async () => root.render(<Panel key="reopened" />));
    expect(submit).toHaveBeenCalledTimes(1);
    await act(async () => {
      await Promise.all([actions.handleSendQueuedMessageNow(item.id), actions.handleSendQueuedMessageNow(item.id)]);
    });
    expect(submit).toHaveBeenCalledTimes(2);
    for (const [message] of submit.mock.calls) {
      expect(message).toMatchObject({ message: item.message, editorState: "rich", clientMessageId: "edited-1", targetAgentHandles: ["octo"] });
    }
    expect(readChatSendQueue(keys[0])).toEqual([]);
  });

  describe("a waiting message that can't be sent", () => {
    const keys = chatSendQueueKeys("project-1", "chat-a", "server-a", "user-1");
    let actions: HookResult;
    let editing: EditingQueuedChatItem | null;
    const kept = () => readChatSendQueue(keys[0]);
    const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    /** The chat with its real queue on the device. */
    function Panel({ options }: { options: HookOptions }) {
      const [chatSendQueue, setChatSendQueue] = useChatLocalSendQueue(keys, []);
      const [edit, setEdit] = useState<EditingQueuedChatItem | null>(options.editingQueuedItem ?? null);
      editing = edit;
      actions = useChatSendQueueActions({ ...options, chatSendQueue, setChatSendQueue, editingQueuedItem: edit, setEditingQueuedItem: setEdit });
      return null;
    }
    /** Another `panel` is the chat opened again. The same one only gets other props. */
    async function open(overrides: Partial<HookOptions>, panel = "") {
      const options = createOptions(overrides);
      await act(async () => root.render(<Panel key={panel} options={options} />));
      return options;
    }
    const fails = (why: Parameters<NonNullable<NonNullable<Parameters<HookOptions["submitMessage"]>[1]>["onNotSent"]>>[0]) =>
      vi.fn<HookOptions["submitMessage"]>(async (_message, options) => { options?.onNotSent?.(why); return false; });

    beforeEach(() => {
      vi.useFakeTimers();
      window.localStorage.clear();
      writeChatSendQueue(keys[0], [createLocalItem(), createLocalItem({ id: "local-2", message: "Queued after it" })]);
    });
    afterEach(() => vi.useRealTimers());

    it("stays first in its queue, and goes out by itself after twice the wait each time", async () => {
      const submitMessage = fails("not-sent");
      const { refreshServerSendQueue } = await open({ submitMessage });
      expect(submitMessage).toHaveBeenCalledTimes(1);
      await pass(1_999);
      expect(submitMessage).toHaveBeenCalledTimes(1);
      await pass(1);
      expect(submitMessage).toHaveBeenCalledTimes(2);
      await pass(4_000);
      expect(submitMessage).toHaveBeenCalledTimes(3);
      // While the controller does not even answer, the message stays out of the chat.
      vi.mocked(refreshServerSendQueue).mockResolvedValue(false);
      await pass(8_000 + 16_000);
      expect(submitMessage).toHaveBeenCalledTimes(3);
      expect(kept()[1]).not.toHaveProperty("retry");
      vi.mocked(refreshServerSendQueue).mockResolvedValue(true);
      submitMessage.mockResolvedValue(true);
      await pass(32_000);
      expect(submitMessage.mock.calls.map(([message]) => message?.clientMessageId)).toEqual(["local-1", "local-1", "local-1", "local-1", "local-2"]);
      expect(kept()).toEqual([]);
    });

    it.each(["the server is back", "the device is online", "an AI is connected", "there are credits again", "the chat is opened again"])("goes out soon once %s", async (what) => {
      const submitMessage = fails(what === "an AI is connected" ? "ai" : "credits");
      const before = { submitMessage, credentialsReady: what !== "an AI is connected", outOfCredits: what === "there are credits again" };
      await open(before);
      await pass(2_000 + 4_000 + 8_000 + 16_000);
      const tries = submitMessage.mock.calls.length;
      submitMessage.mockResolvedValue(true);
      if (what === "the server is back") await act(async () => { window.dispatchEvent(new CustomEvent("instafy:controller-stream-reconnected", { detail: { projectId: "project-1" } })); });
      else if (what === "the device is online") await act(async () => { window.dispatchEvent(new Event("online")); });
      else await open({ submitMessage }, what === "the chat is opened again" ? "again" : "");
      await pass(2_000);
      expect(submitMessage).toHaveBeenCalledTimes(tries + 2);
      expect(kept()).toEqual([]);
    });

    it("waits for its sender when only they can change it, and holds up nothing behind it", async () => {
      const why = { reason: "You can only read this space." };
      const submitMessage = fails(why);
      submitMessage.mockImplementation(async (message, options) => {
        if (message?.clientMessageId === "local-2") return true;
        options?.onNotSent?.(why);
        return false;
      });
      await open({ submitMessage });
      await pass(3_600_000);
      await open({ submitMessage }, "again");
      await pass(3_600_000);
      expect(submitMessage.mock.calls.map(([message]) => message?.clientMessageId)).toEqual(["local-1", "local-2"]);
      expect(kept()).toEqual([expect.objectContaining({ id: "local-1", ...why })]);
      // Their Send now lifts that: should it not get through, it goes out by itself.
      submitMessage.mockImplementationOnce(async (_message, options) => { options?.onNotSent?.("not-sent"); return false; });
      await act(async () => actions.handleSendQueuedMessageNow("local-1"));
      expect(kept()[0]).not.toHaveProperty("reason");
      submitMessage.mockResolvedValue(true);
      await pass(2_000);
      expect(kept()).toEqual([]);
    });

    it("holds what is behind it while the allowance is used up, which would stop that too", async () => {
      const submitMessage = fails("allowance");
      await open({ submitMessage });
      await pass(3_600_000);
      expect(submitMessage).toHaveBeenCalledTimes(1);
    });

    it("looks up again whether an AI is connected when that was missing, which an outage can hide", async () => {
      const { refreshCredentialRequirements } = await open({ submitMessage: fails("ai") });
      await pass(2_000 + 4_000);
      expect(refreshCredentialRequirements).toHaveBeenCalledTimes(2);
      const other = await open({ submitMessage: fails("not-sent") }, "again");
      await pass(2_000 + 4_000);
      expect(other.refreshCredentialRequirements).toHaveBeenCalledTimes(1);
    });

    it("sends the words chosen at the invite question from then on, under its own id", async () => {
      const submitMessage = vi.fn<HookOptions["submitMessage"]>(async () => true);
      let answer!: () => void;
      submitMessage.mockImplementationOnce(async (_message, options) => {
        options?.onNotSent?.({ reason: "It mentions someone." });
        answer = () => options?.onNotSent?.("not-sent", { message: "look", editorState: null });
        return false;
      });
      writeChatSendQueue(keys[0], [createLocalItem({ message: "@sam look" })]);
      await open({ submitMessage });
      expect(kept()).toEqual([expect.objectContaining({ message: "@sam look", reason: "It mentions someone." })]);
      await act(async () => answer());
      await pass(2_000);
      expect(submitMessage).toHaveBeenLastCalledWith(expect.objectContaining({ message: "look", clientMessageId: "local-1" }), expect.anything());
      expect(kept()).toEqual([]);
    });

    it("asks for the server's queue again when its first read failed", async () => {
      const submitMessage = vi.fn<HookOptions["submitMessage"]>(async () => true);
      const refreshServerSendQueue = vi.fn(async () => false);
      await open({ submitMessage, refreshServerSendQueue, serverQueueHydrated: false });
      await pass(2_000 + 2_000 + 4_000);
      expect(refreshServerSendQueue).toHaveBeenCalledTimes(3);
      expect(submitMessage).not.toHaveBeenCalled();
      expect(kept()).toHaveLength(2);
    });

    it("is tried again later when nothing says why it was not sent, and by its sender alone when the try broke", async () => {
      const submitMessage = vi.fn<HookOptions["submitMessage"]>(async () => false);
      const options = await open({ submitMessage, isAssistantTyping: true });
      await act(async () => actions.handleSendQueuedMessageNow("local-1"));
      expect(kept()[0]).toMatchObject({ id: "local-1", retry: { wait: 2_000 } });
      submitMessage.mockRejectedValueOnce(new Error("The camera is busy."));
      await act(async () => actions.handleSendQueuedMessageNow("local-1"));
      expect(kept()[0]).toMatchObject({ id: "local-1", reason: "The camera is busy." });
      expect(kept()[0]).not.toHaveProperty("retry");
      expect(options.showStatus).toHaveBeenCalledExactlyOnceWith("The camera is busy.", "error", 5000);
    });

    it("does not stop what runs once it may be this message's own turn", async () => {
      const submitMessage = fails("credits");
      const busy = { submitMessage, isAssistantTyping: true, targetsOverlapActiveRuns: vi.fn(() => true) };
      const options = await open(busy);
      for (const [press, why] of [[1, "credits"], [2, "not-sent"], [2, "not-sent"]] as const) {
        submitMessage.mockImplementationOnce(async (_message, send) => { send?.onNotSent?.(why); return false; });
        await act(async () => actions.handleSendQueuedMessageNow("local-1"));
        expect(options.interruptConversationRuns).toHaveBeenCalledTimes(press);
      }
      expect(submitMessage).toHaveBeenCalledTimes(3);
    });

    it("waits while another message is being sent", async () => {
      const submitMessage = vi.fn<HookOptions["submitMessage"]>(async () => true);
      await open({ submitMessage, submissionPending: true });
      expect(submitMessage).not.toHaveBeenCalled();
      await open({ submitMessage });
      expect(kept()).toEqual([]);
    });

    it.each(["local", "server"])("goes back to its place with its new words and one id after an edited Send now of a %s message", async (source) => {
      const item = source === "server" ? createServerItem() : createLocalItem();
      writeChatSendQueue(keys[0], [createLocalItem({ id: "local-2", message: "Queued after it" })]);
      const submitMessage = fails("not-sent");
      const options = await open({
        submitMessage, isAssistantTyping: true, inputValue: "New words", latestInputValueRef: { current: "New words" },
        editingQueuedItem: { item, targetAgentHandles: ["octo"], originalQueueOrder: [item.id, "local-2"] },
      });
      await act(async () => actions.handleSendEditedMessageNow());
      const [again, after] = kept();
      expect(again).toMatchObject({ id: item.id, message: "New words", targetAgentHandles: ["octo"], retry: { wait: 2_000 } });
      expect(again).not.toHaveProperty("source");
      expect(again.clientMessageId).toBe(submitMessage.mock.calls[0][0]?.clientMessageId);
      expect(after.id).toBe("local-2");
      expect(editing).toBeNull();
      expect(options.clearAcceptedDraft).toHaveBeenCalledExactlyOnceWith("conversation-local", "New words", null);
    });

    it("stays open for editing when its new words were refused, and says why", async () => {
      const item = createLocalItem();
      writeChatSendQueue(keys[0], []);
      const options = await open({
        submitMessage: fails({ reason: "Too long." }), inputValue: "New words", latestInputValueRef: { current: "New words" },
        editingQueuedItem: { item, targetAgentHandles: ["octo"] },
      });
      await act(async () => actions.handleSendEditedMessageNow());
      expect(options.showStatus).toHaveBeenCalledExactlyOnceWith("Too long.", "warning", expect.any(Number));
      // What was refused is the new words. Cancel brings the old ones back as they were.
      expect(editing?.item).toBe(item);
      expect(kept()).toEqual([]);
      expect(options.clearAcceptedDraft).not.toHaveBeenCalled();
    });
  });

  it("a late refusal cannot pause different words under the same queue entry", async () => {
    const item = createLocalItem();
    const options = createOptions({ chatSendQueue: [item], isAssistantTyping: true });
    const result = await renderHook(options);
    vi.mocked(options.submitMessage).mockImplementationOnce(async (_message, send) => {
      send?.onNotSent?.("allowance");
      return false;
    });
    await act(async () => result.current?.handleSendQueuedMessageNow(item.id));
    const pause = vi.mocked(options.setChatSendQueue).mock.calls[0]?.[0];
    const newer = createLocalItem({ message: "Something else", clientMessageId: "new" });
    expect(typeof pause === "function" && pause([item, newer])).toEqual([{ ...item, needsManualSend: true }, newer]);
  });

  it("still auto-drains localStorage fallback entries once the runtime is free", async () => {
    const options = createOptions({
      chatSendQueue: [createLocalItem()],
    });
    await renderHook(options);

    await act(async () => {
      await Promise.resolve();
    });

    expect(options.submitMessage).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Queued locally" }),
      { allowWhileBusy: true, preserveComposer: true, onNotSent: expect.any(Function) },
    );
  });

  it.each(["the same panel", "a panel of its own"])("sends what waits in a chat there and once, with another chat opened meanwhile in %s", async (where) => {
    const queues: Record<string, string[]> = {
      "chat-a": chatSendQueueKeys("project-1", "chat-a", null, "user-1"),
      "chat-b": chatSendQueueKeys("project-1", "chat-b", null, "user-1"),
    };
    window.localStorage.clear();
    writeChatSendQueue(queues["chat-a"][0], [createLocalItem()]);
    let answer!: (sent: boolean) => void;
    const submitMessage = vi.fn(() => new Promise<boolean>((resolve) => { answer = resolve; }));
    function Panel({ chat }: { chat: string }) {
      const [chatSendQueue, setChatSendQueue] = useChatLocalSendQueue(queues[chat], []);
      useChatSendQueueActions(createOptions({ activeConversationId: chat, chatSendQueue, setChatSendQueue, submitMessage }));
      return null;
    }
    const open = (chat: string) => act(async () => root.render(<Panel key={where === "the same panel" ? "" : chat} chat={chat} />));
    await open("chat-a");
    await open("chat-b");
    await act(async () => answer(true));
    expect(readChatSendQueue(queues["chat-a"][0])).toEqual([]);
    await open("chat-a");
    expect(submitMessage).toHaveBeenCalledTimes(1);
  });

  it.each(["by itself", "with Send now"])("keeps words edited while what they were is on its way %s", async (how) => {
    let answer!: (sent: boolean) => void;
    const options = createOptions({
      chatSendQueue: [createLocalItem()],
      isAssistantTyping: how === "with Send now",
      submitMessage: vi.fn(() => new Promise<boolean>((resolve) => { answer = resolve; })),
    });
    const resultRef = await renderHook(options);
    if (how === "with Send now") await act(async () => { void resultRef.current?.handleSendQueuedMessageNow("local-1"); });
    // The tab was left and opened again, so its new panel lets the person edit the message meanwhile.
    const edited = createLocalItem({ message: "Queued locally, and more", clientMessageId: "edited-1" });
    await act(async () => answer(true));
    const settle = vi.mocked(options.setChatSendQueue).mock.calls.at(-1)?.[0];
    expect(typeof settle === "function" && settle([createLocalItem()])).toEqual([]);
    expect(typeof settle === "function" && settle([edited])).toEqual([edited]);
  });

  it("drains a local fallback entry as no new typed message", async () => {
    const options = createOptions({
      chatSendQueue: [
        createLocalItem({ metadata: { input: { kind: "person" }, mentionedUserIds: ["user-1"] } }),
      ],
    });
    await renderHook(options);

    await act(async () => {
      await Promise.resolve();
    });

    const payload = vi.mocked(options.submitMessage).mock.calls[0][0];
    expect(payload?.metadata).toEqual({ input: null, mentionedUserIds: ["user-1"] });
    // One message, however often it is tried: under its own id, or a new one once its words were edited.
    expect(payload?.clientMessageId).toBe("local-1");
    const edited = createOptions({ chatSendQueue: [createLocalItem({ clientMessageId: "edited-1" })] });
    await renderHook(edited);
    await act(async () => { await Promise.resolve(); });
    expect(vi.mocked(edited.submitMessage).mock.calls[0][0]?.clientMessageId).toBe("edited-1");
  });

  it("keeps local fallback entries behind the visible server queue", async () => {
    const options = createOptions({
      chatSendQueue: [createLocalItem()],
      serverSendQueueItems: [createServerItem()],
    });
    await renderHook(options);

    await act(async () => {
      await Promise.resolve();
    });

    expect(options.submitMessage).not.toHaveBeenCalled();
  });

  it.each([
    ["queue", { serverQueueHydrated: false }], ["chat history", { chatHistoryLoading: true }],
  ])("waits for the server's %s, which may have the message, before draining a local fallback", async (_what, unknown) => {
    const options = createOptions({ chatSendQueue: [createLocalItem()], ...unknown });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => {
      root.render(<Harness options={options} resultRef={resultRef} />);
    });
    expect(options.submitMessage).not.toHaveBeenCalled();

    await act(async () => {
      root.render(
        <Harness options={{ ...options, serverQueueHydrated: true, chatHistoryLoading: false }} resultRef={resultRef} />,
      );
      await Promise.resolve();
    });
    expect(options.submitMessage).toHaveBeenCalledTimes(1);
  });

  it("cancels the server entry when steering it into the composer", async () => {
    const serverItem = createServerItem();
    const options = createOptions({
      serverSendQueueItems: [serverItem],
    });
    const resultRef = await renderHook(options);

    await act(async () => {
      await resultRef.current?.handleEditQueuedMessage("entry-1");
    });

    expect(options.removeServerSendQueueEntry).toHaveBeenCalledWith("entry-1");
    expect(options.setEditingQueuedItem).toHaveBeenCalledWith({
      item: serverItem,
      controllerId: "controller-conversation-1",
      targetAgentHandles: ["octo"],
      originalQueueOrder: [serverItem.id],
    });
    expect(options.onInputChange).toHaveBeenCalledWith(
      "conversation-local",
      "Queued for Octo",
      null,
    );
    expect(options.setChatSendQueue).not.toHaveBeenCalled();
  });

  it("does not steer a server entry into the composer when the removal fails", async () => {
    const options = createOptions({
      removeServerSendQueueEntry: vi.fn(async () => false),
      serverSendQueueItems: [createServerItem()],
    });
    const resultRef = await renderHook(options);

    await act(async () => {
      await resultRef.current?.handleEditQueuedMessage("entry-1");
    });

    expect(options.removeServerSendQueueEntry).toHaveBeenCalledWith("entry-1");
    expect(options.showStatus).toHaveBeenCalledWith(
      "Couldn't remove the queued message — it may have already been sent.",
      "warning",
      5000,
    );
    expect(options.refreshServerSendQueue).toHaveBeenCalledTimes(1);
    expect(options.setEditingQueuedItem).not.toHaveBeenCalled();
    expect(options.onInputChange).not.toHaveBeenCalled();
  });

  it("re-enqueues a canceled server edit back onto the controller queue", async () => {
    const serverItem = createServerItem();
    const options = createOptions({
      editingQueuedItem: { item: serverItem, targetAgentHandles: ["octo"] },
    });
    const resultRef = await renderHook(options);

    await act(async () => {
      await resultRef.current?.handleCancelQueuedEdit();
    });

    expect(options.restoreServerSendQueueItem).toHaveBeenCalledWith(serverItem.id, {
      message: "Queued for Octo",
      composerMessage: "Queued for Octo",
      editorState: null,
      browserPageTarget: null,
      browserLaunchMode: null,
      targetAgentHandles: ["octo"],
      metadata: null,
    }, "queued");
    expect(options.setChatSendQueue).not.toHaveBeenCalled();
    expect(options.setEditingQueuedItem).toHaveBeenCalledWith(null);
  });

  // A chat that is gone, or no longer this person's, becomes a new one under
  // its local ID. Nothing can go back in the queue it had.
  describe("in a chat that is lost", () => {
    const lost = { activeConversationControllerId: null, chatSendQueue: [], serverSendQueueItems: [] };
    let editing: EditingQueuedChatItem | null;
    let queue: HookResult;

    /** What ChatPanel does around the hook: it holds the edit, for as long as the chat is open. */
    function Panel({ options }: { options: HookOptions }) {
      const [editingQueuedItem, setEditingQueuedItem] = useState<EditingQueuedChatItem | null>(null);
      useEffect(() => setEditingQueuedItem(null), [options.activeConversationId]);
      editing = editingQueuedItem;
      queue = useChatSendQueueActions({ ...options, editingQueuedItem, setEditingQueuedItem });
      return null;
    }
    const show = (options: HookOptions) => act(async () => root.render(<Panel options={options} />));

    it.each([
      ["the server's queue", { serverSendQueueItems: [createServerItem({ id: "waiting" })] }],
      ["this device's queue", { chatSendQueue: [createLocalItem({ id: "waiting" })], runtimeReady: false }],
    ])("ends the edit of a message from %s, with its words in the box", async (_queue, waiting) => {
      const options = createOptions(waiting);
      await show(options);
      await act(async () => queue.handleEditQueuedMessage("waiting"));
      expect(editing).toMatchObject({ item: { id: "waiting" } });
      expect(options.onInputChange).toHaveBeenCalledTimes(1);

      options.latestInputValueRef.current = "Changed words";
      await show({ ...options, ...lost, inputValue: "Changed words" });
      expect(editing).toBeNull();
      // Enter sends what is in the box, and nothing took it out or put a second copy beside it.
      expect(queue.handleQueuedEditComposerSubmit()).toBeNull();
      expect(options.onInputChange).toHaveBeenCalledTimes(1);
      expect(options.recoverDraft).not.toHaveBeenCalled();

      await show({ ...options, ...lost, activeConversationId: "other-conversation" });
      await show({ ...options, ...lost, inputValue: "Changed words" });
      expect(editing).toBeNull();
    });

    it("gives back a message that still had to go back in the queue", async () => {
      const options = createOptions({ serverSendQueueItems: [createServerItem({ editorState: "in the box" })] });
      await show(options);
      await act(async () => queue.handleEditQueuedMessage("entry-1"));
      await show({ ...options, serverSendQueueItems: [], activeConversationId: "other-conversation" });
      await show({ ...options, serverSendQueueItems: [], inputValue: "Changed words" });
      expect(editing).toMatchObject({ restoreOnly: true });
      expect(options.recoverDraft).not.toHaveBeenCalled();

      await show({ ...options, ...lost, inputValue: "Changed words" });
      expect(editing).toBeNull();
      expect(options.recoverDraft).toHaveBeenCalledExactlyOnceWith(
        "conversation-local", { draft: "Queued for Octo", draftEditorState: "in the box" });
    });

    it.each([
      ["in the box", ""],
      ["beside what is in the box", "Other words"],
    ])("puts a message that was just being taken out of the queue %s", async (_where, box) => {
      let finishRemoval!: (removed: boolean) => void;
      const options = createOptions({
        serverSendQueueItems: [createServerItem()],
        removeServerSendQueueEntry: vi.fn(() => new Promise<boolean>((resolve) => { finishRemoval = resolve; })),
        restoreServerSendQueueItem: vi.fn(async () => false),
      });
      await show(options);
      let edit!: Promise<void>;
      await act(async () => { edit = queue.handleEditQueuedMessage("entry-1"); });
      options.latestInputValueRef.current = box;
      await show({ ...options, ...lost, inputValue: box });
      await act(async () => { finishRemoval(true); await edit; });

      expect(editing).toBeNull();
      if (box) {
        expect(options.onInputChange).not.toHaveBeenCalled();
        expect(options.recoverDraft).toHaveBeenCalledExactlyOnceWith(
          "conversation-local", { draft: "Queued for Octo", draftEditorState: null });
      } else {
        expect(options.onInputChange).toHaveBeenCalledExactlyOnceWith("conversation-local", "Queued for Octo", null);
        expect(options.recoverDraft).not.toHaveBeenCalled();
      }
    });

    it("goes on with an edit when a chat is only now on the server, or another one is opened", async () => {
      const options = createOptions({
        activeConversationControllerId: null, chatSendQueue: [createLocalItem()], runtimeReady: false,
      });
      await show(options);
      await act(async () => queue.handleEditQueuedMessage("local-1"));
      await show({ ...options, chatSendQueue: [], activeConversationControllerId: "controller-conversation-1" });
      expect(editing).toMatchObject({ item: { id: "local-1" } });
      expect(editing?.restoreOnly).toBeUndefined();

      await show({ ...options, ...lost, activeConversationId: "a-new-chat" });
      expect(editing).toBeNull();
      expect(options.recoverDraft).not.toHaveBeenCalled();
      await show({ ...options, chatSendQueue: [], activeConversationControllerId: "controller-conversation-1" });
      expect(editing).toMatchObject({ item: { id: "local-1" }, restoreOnly: true });
    });
  });
});
