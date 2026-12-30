import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import type { StatusIntent } from "../../../status/useStatus";
import { withoutChoiceAnswer } from "../../../conversations/choiceAnswer";
import type { RecoveredDraft } from "../../../conversations/conversationState";
import { withUserMentionMetadata } from "../../../conversations/userMentions";
import { generateUUID } from "../../../utils/uuid";
import { queuedComposerDispatchMessage, queuedComposerEditorStateMatches } from "./chatSendQueueComposer";
import type { ChatSubmitOverride } from "./chatSubmitPlanning";
import {
  FIRST_RETRY_MS, queuedItemDue, queuedItemNotSent, queuedItemRetriedSoon, queuedItemSentAs,
  restoreEditedQueueItem, withoutQueuedItemSentAs,
  type EditingQueuedChatItem, type QueuedChatSendItem, type WhyNotSent,
} from "./chatSendQueueStorage";
import { resolveComposerDraftReplaceBlock } from "./messageStashLifecycle";
import {
  isServerQueuedChatSendItem,
  type EnqueueServerSendQueuePayload,
  type ServerQueuedChatSendItem,
} from "./useChatServerSendQueue";
import type { SubmitMessageFn } from "./useChatSubmitFlow";
import type { HeldMessageRetry } from "./useChatSendQueuePresentation";
import { onWorkspaceReconnect } from "./workspaceReconnect";

// A press on a question's button goes to the agent that asked, whatever its
// words say. Once the person has changed them, they are the person's own.
const editedQueueMetadata = (item: QueuedChatSendItem, text: string) =>
  text === item.message.trim() ? item.metadata : withoutChoiceAnswer(item.metadata);

type InterruptConversationRuns = (input: {
  conversationId: string;
  reason?: string | null;
  accessToken: null;
}) => Promise<string[] | null>;

type FocusInput = (options?: { force?: boolean }) => void;

type OnInputChange = (conversationId: string, value: string, editorState: string | null) => void;

type ResolvePromptAgentTargets = (
  input: string,
  options: { useSticky: boolean; updateSticky?: boolean },
) => { targetHandles: string[] };

type ShowStatus = (message: string, intent?: StatusIntent, durationMs?: number) => void;

type UseChatSendQueueActionsOptions = {
  activeProjectId: string | null;
  activeConversationControllerId: string | null;
  activeConversationId: string | null;
  /** The chat's messages from the controller are not here yet. */
  chatHistoryLoading: boolean;
  heldMessageRetry: HeldMessageRetry;
  chatSendQueue: QueuedChatSendItem[];
  dispatchServerSendQueueEntryNow: (entryId: string) => Promise<boolean>;
  editingQueuedItem: EditingQueuedChatItem | null;
  restoreServerSendQueueItem: (entryId: string, payload: EnqueueServerSendQueuePayload, status?: "queued" | "failed") => Promise<boolean>;
  focusInput: FocusInput;
  hostedRuntimeEnsuring: boolean;
  imageAttachmentCount: number;
  inputEditorState: string | null;
  inputValue: string;
  interruptConversationRuns: InterruptConversationRuns;
  invitePromptOpen: boolean;
  isAssistantTyping: boolean;
  latestInputValueRef: MutableRefObject<string>;
  onInputChange: OnInputChange;
  clearAcceptedDraft: (id: string, text: string, editorState: string | null) => void;
  credentialsReady: boolean;
  outOfCredits: boolean;
  queuedTargetHandlesByItemId: Map<string, string[]>;
  recoverDraft: (conversationId: string, recover: RecoveredDraft) => void;
  refreshCredentialRequirements: () => Promise<void>;
  refreshServerSendQueue: () => Promise<boolean>;
  removeServerSendQueueEntry: (entryId: string) => Promise<boolean>;
  resolvePromptAgentTargets: ResolvePromptAgentTargets;
  resolveQueuedItemTargets: (item: QueuedChatSendItem) => string[];
  runtimeReady: boolean;
  sendingAttachment: boolean;
  serverSendQueueItems: ServerQueuedChatSendItem[];
  serverQueueHydrated: boolean;
  setChatSendQueue: Dispatch<SetStateAction<QueuedChatSendItem[]>>;
  setChatSendQueueExpanded: Dispatch<SetStateAction<boolean>>;
  setEditingQueuedItem: Dispatch<SetStateAction<EditingQueuedChatItem | null>>;
  setPendingBrowserLaunchMode: (mode: "new_page" | null) => void;
  showStatus: ShowStatus;
  /** Another message is being sent. */
  submissionPending: boolean;
  submitMessage: SubmitMessageFn;
  targetsOverlapActiveRuns: (targetAgentHandles: string[]) => boolean;
  waitingForPreferredRuntime: boolean;
};

export function useChatSendQueueActions({
  activeProjectId,
  activeConversationControllerId,
  activeConversationId,
  chatHistoryLoading,
  heldMessageRetry,
  chatSendQueue,
  clearAcceptedDraft,
  credentialsReady,
  dispatchServerSendQueueEntryNow,
  editingQueuedItem,
  restoreServerSendQueueItem,
  focusInput,
  hostedRuntimeEnsuring,
  imageAttachmentCount,
  inputEditorState,
  inputValue,
  interruptConversationRuns,
  invitePromptOpen,
  isAssistantTyping,
  latestInputValueRef,
  onInputChange,
  outOfCredits,
  queuedTargetHandlesByItemId,
  recoverDraft,
  refreshCredentialRequirements,
  refreshServerSendQueue,
  removeServerSendQueueEntry,
  resolvePromptAgentTargets,
  resolveQueuedItemTargets,
  runtimeReady,
  sendingAttachment,
  serverSendQueueItems,
  serverQueueHydrated,
  setChatSendQueue,
  setChatSendQueueExpanded,
  setEditingQueuedItem,
  setPendingBrowserLaunchMode,
  showStatus,
  submissionPending,
  submitMessage,
  targetsOverlapActiveRuns,
  waitingForPreferredRuntime,
}: UseChatSendQueueActionsOptions) {
  const chatSendQueueDrainRef = useRef(false);
  const queuedEditMutationRef = useRef(false);
  const [queueEditPending, setQueueEditPending] = useState(false);
  const interruptedEditsRef = useRef(new Map<string, EditingQueuedChatItem>());
  const currentComposerRef = useRef({ activeConversationId, imageAttachmentCount, sendingAttachment, inputEditorState });
  currentComposerRef.current = { activeConversationId, imageAttachmentCount, sendingAttachment, inputEditorState };

  // A chat that is lost (gone, or no longer this person's) goes on as a new one
  // under its local id, and nothing can go back in the queue it had. So the edit
  // ends: its words stay in the box, and get there if they are not in it.
  useEffect(() => {
    if (!activeConversationId || activeConversationControllerId || queueEditPending) return;
    const interrupted = interruptedEditsRef.current.get(activeConversationId);
    if (!interrupted?.controllerId) return;
    interruptedEditsRef.current.delete(activeConversationId);
    const inBox = editingQueuedItem?.item === interrupted.item && !editingQueuedItem.restoreOnly &&
      latestInputValueRef.current.trim();
    if (!inBox) {
      recoverDraft(activeConversationId, {
        draft: interrupted.item.message, draftEditorState: interrupted.item.editorState,
      });
    }
    setEditingQueuedItem(null);
  }, [activeConversationControllerId, activeConversationId, editingQueuedItem, latestInputValueRef,
    queueEditPending, recoverDraft, setEditingQueuedItem]);

  useEffect(() => {
    if (!activeConversationId) return;
    const interrupted = interruptedEditsRef.current.get(activeConversationId);
    if (interrupted) {
      setEditingQueuedItem({ ...interrupted, restoreOnly: true });
    }
  }, [activeConversationId, setEditingQueuedItem]);

  const restoreQueuedItem = useCallback(async (editing: EditingQueuedChatItem, item: QueuedChatSendItem) => {
    if (isServerQueuedChatSendItem(editing.item)) {
      return restoreServerSendQueueItem(editing.item.id, {
        message: queuedComposerDispatchMessage(item),
        composerMessage: item.message,
        editorState: item.editorState,
        browserPageTarget: item.browserPageTarget,
        browserLaunchMode: item.browserLaunchMode,
        targetAgentHandles: item.targetAgentHandles,
        metadata: item.metadata ?? null,
        ...(editing.item.intent ? { intent: editing.item.intent } : {}),
        ...(item.runtimeOverride ? { runtimeOverride: item.runtimeOverride } : {}),
      }, editing.item.needsManualSend ? "failed" : editing.item.status);
    }
    setChatSendQueue((previous) => restoreEditedQueueItem(previous, item, editing.originalQueueOrder));
    return true;
  }, [restoreServerSendQueueItem, setChatSendQueue]);

  const explainDraftBlock = useCallback(() => {
    const block = resolveComposerDraftReplaceBlock({
      composerText: latestInputValueRef.current,
      attachmentCount: currentComposerRef.current.imageAttachmentCount,
    });
    if (currentComposerRef.current.sendingAttachment || block === "attachments") {
      showStatus("Send or remove the images in your draft before editing a queued message.", "warning", 4500);
      return true;
    }
    if (block === "composer_text") {
      showStatus("Stash, send, or clear your current draft before editing a queued message.", "warning", 4500);
      focusInput({ force: true });
      return true;
    }
    return false;
  }, [focusInput, latestInputValueRef, showStatus]);

  // One try to send a message that waits on this device. It leaves the queue
  // only once it is out. The setter still belongs to the original chat after
  // navigation. A later edit has its own send id and must not inherit an older
  // send's refusal.
  const sendWaitingMessage = useCallback(async (item: QueuedChatSendItem, byItself: boolean) => {
    const sentAs = queuedItemSentAs(item);
    const keep = (why: WhyNotSent, asked: boolean, words?: Partial<QueuedChatSendItem>) => setChatSendQueue(items =>
      items.map(waiting => queuedItemSentAs(waiting) === sentAs ? queuedItemNotSent({ ...waiting, ...words }, why, asked) : waiting));
    let why: WhyNotSent = "not-sent";
    let sent = false;
    let over = false;
    chatSendQueueDrainRef.current = true;
    try {
      sent = await submitMessage(
        {
          message: item.message,
          editorState: item.editorState,
          browserPageTarget: item.browserPageTarget,
          browserLaunchMode: item.browserLaunchMode,
          // One that goes out by itself says nothing of how it was made
          // (`input: null`): the controller cannot tell when it was queued, so
          // it must not count as a message the person types now
          // (useChatSubmitFlow.ts withPersonInput).
          metadata: byItself ? { ...(item.metadata ?? {}), input: null } : item.metadata ?? null,
          runtimeOverride: item.runtimeOverride ?? null,
          clientMessageId: sentAs,
          targetAgentHandles: item.targetAgentHandles.length ? item.targetAgentHandles : undefined,
        },
        {
          allowWhileBusy: true,
          preserveComposer: true,
          onNotSent: (reason, words) => {
            why = reason;
            // Their answer to the invite question sends it later than this try.
            if (over) keep(reason, true, words);
          },
        },
      );
    } catch (error) {
      // It may have begun something on this device, such as a photo.
      why = { reason: error instanceof Error ? error.message : String(error) };
      throw error;
    } finally {
      over = true;
      // Before the queue changes, which is what sends or times the next one.
      chatSendQueueDrainRef.current = false;
      if (sent) setChatSendQueue(items => withoutQueuedItemSentAs(sentAs, items));
      else keep(why, !byItself);
    }
  }, [setChatSendQueue, submitMessage]);

  const handleSendQueuedMessageNow = useCallback(
    async (queuedId: string) => {
      if (!activeConversationId || sendingAttachment || queuedEditMutationRef.current || chatSendQueueDrainRef.current) {
        return;
      }
      const serverItem = serverSendQueueItems.find((entry) => entry.id === queuedId) ?? null;
      const item = serverItem ?? chatSendQueue.find((entry) => entry.id === queuedId) ?? null;
      if (!item) return;
      const itemTargetHandles = queuedTargetHandlesByItemId.get(item.id) ?? resolveQueuedItemTargets(item);
      if (item.needsManualSend && heldMessageRetry(itemTargetHandles).waitReason !== null) return;
      if (!activeConversationControllerId) {
        showStatus("Sync this conversation before interrupting a run.", "warning", 4500);
        return;
      }

      try {
        chatSendQueueDrainRef.current = true;
        try {
          // After a try without an answer, what runs may be this message's turn.
          const mayRun = item.retry && !item.retry.lacks;
          if (!mayRun && targetsOverlapActiveRuns(itemTargetHandles)) {
            const canceledRunIds =
              (await interruptConversationRuns({
                conversationId: activeConversationControllerId,
                reason: "Interrupted by a new message",
                accessToken: null,
              })) ?? [];
            if (canceledRunIds.length > 0) {
              showStatus("Interrupting current reply. Your queued message will send next.", "info", 3500);
            }
          }

          if (serverItem) {
            await dispatchServerSendQueueEntryNow(serverItem.id);
            return;
          }
        } finally {
          chatSendQueueDrainRef.current = false;
        }
        await sendWaitingMessage(item, false);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        showStatus(message, "error", 5000);
      }
    },
    [
      activeConversationControllerId,
      activeConversationId,
      chatSendQueue,
      dispatchServerSendQueueEntryNow,
      heldMessageRetry,
      interruptConversationRuns,
      queuedTargetHandlesByItemId,
      resolveQueuedItemTargets,
      sendWaitingMessage,
      sendingAttachment,
      serverSendQueueItems,
      showStatus,
      targetsOverlapActiveRuns,
    ],
  );

  const handleEditQueuedMessage = useCallback(
    async (queuedId: string) => {
      if (!activeConversationId || editingQueuedItem || queuedEditMutationRef.current || chatSendQueueDrainRef.current || explainDraftBlock()) {
        return;
      }
      const serverItem = serverSendQueueItems.find((entry) => entry.id === queuedId) ?? null;
      const item = serverItem ?? chatSendQueue.find((entry) => entry.id === queuedId) ?? null;
      if (!item) {
        return;
      }
      if (serverItem && !serverItem.updatedAt) {
        showStatus("Update the controller before editing queued messages. Your draft and queue are unchanged.", "warning", 5000);
        return;
      }
      const targetAgentHandles = queuedTargetHandlesByItemId.get(item.id) ?? resolveQueuedItemTargets(item);
      const editing: EditingQueuedChatItem = {
        item,
        controllerId: activeConversationControllerId,
        targetAgentHandles,
        originalQueueOrder: (serverItem ? serverSendQueueItems : chatSendQueue).map((entry) => entry.id),
      };
      queuedEditMutationRef.current = true;
      setQueueEditPending(true);
      try {
        if (serverItem) {
          // Claim the entry before editing so the controller cannot dispatch
          // the old text while the user is changing it.
          const removed = await removeServerSendQueueEntry(serverItem.id);
          if (!removed) {
            showStatus("Couldn't remove the queued message — it may have already been sent.", "warning", 5000);
            void refreshServerSendQueue();
            return;
          }
          interruptedEditsRef.current.set(activeConversationId, editing);
          // A cancellation can take time. Never replace text typed while it
          // was pending, nor install the old conversation's edit in a new one.
          const conversationChanged = currentComposerRef.current.activeConversationId !== activeConversationId;
          if (conversationChanged || explainDraftBlock()) {
            const restored = await restoreQueuedItem(editing, item);
            if (restored) {
              interruptedEditsRef.current.delete(activeConversationId);
              if (currentComposerRef.current.activeConversationId === activeConversationId) {
                // Returning during the request may have shown its recovery action.
                setEditingQueuedItem((current) => current?.restoreOnly && current.item.id === item.id ? null : current);
              }
            } else {
              showStatus("Couldn't return the message to the queue. Your draft is safe; retry restoring the queued message.", "error", 6000);
              if (currentComposerRef.current.activeConversationId === activeConversationId) {
                // Keep a recoverable edit without replacing the current draft.
                setEditingQueuedItem({ ...editing, restoreOnly: true });
              }
            }
            return;
          }
        } else {
          setChatSendQueue((previous) => previous.filter((entry) => entry.id !== queuedId));
          interruptedEditsRef.current.set(activeConversationId, editing);
        }
        setEditingQueuedItem(editing);
        latestInputValueRef.current = item.message;
        onInputChange(activeConversationId, item.message, item.editorState);
        setPendingBrowserLaunchMode(item.browserLaunchMode);
        focusInput({ force: true });
        setChatSendQueueExpanded(false);
      } finally {
        queuedEditMutationRef.current = false;
        setQueueEditPending(false);
      }
    },
    [activeConversationControllerId, activeConversationId, chatSendQueue, editingQueuedItem, explainDraftBlock,
      focusInput, latestInputValueRef, onInputChange, queuedTargetHandlesByItemId, refreshServerSendQueue, removeServerSendQueueEntry,
      resolveQueuedItemTargets, restoreQueuedItem, serverSendQueueItems, setChatSendQueue,
      setChatSendQueueExpanded, setEditingQueuedItem, setPendingBrowserLaunchMode, showStatus],
  );

  const handleCancelQueuedEdit = useCallback(async () => {
    if (!editingQueuedItem || queuedEditMutationRef.current) {
      return;
    }
    const restoredItem = {
      ...editingQueuedItem.item,
      targetAgentHandles: editingQueuedItem.item.targetAgentHandles.length > 0
        ? editingQueuedItem.item.targetAgentHandles : editingQueuedItem.targetAgentHandles,
    };
    queuedEditMutationRef.current = true;
    setQueueEditPending(true);
    try {
      const restored = await restoreQueuedItem(editingQueuedItem, restoredItem);
      if (!restored) {
        showStatus("Couldn't restore the queued message. Your edit is still here; try Cancel again.", "error", 5000);
        return;
      }
      if (activeConversationId) interruptedEditsRef.current.delete(activeConversationId);
      if (currentComposerRef.current.activeConversationId !== activeConversationId) {
        return;
      }
      if (!editingQueuedItem.restoreOnly && activeConversationId &&
          currentComposerRef.current.imageAttachmentCount === 0 && !currentComposerRef.current.sendingAttachment &&
          queuedComposerEditorStateMatches(editingQueuedItem.item, currentComposerRef.current.inputEditorState) &&
          latestInputValueRef.current.trim() === editingQueuedItem.item.message.trim()) {
        latestInputValueRef.current = "";
        onInputChange(activeConversationId, "", null);
        setPendingBrowserLaunchMode(null);
      }
      setEditingQueuedItem(null);
    } finally {
      queuedEditMutationRef.current = false;
      setQueueEditPending(false);
    }
  }, [activeConversationId, editingQueuedItem, latestInputValueRef, onInputChange,
    restoreQueuedItem, setEditingQueuedItem, setPendingBrowserLaunchMode, showStatus]);

  /** The message being edited as the box has it now. Null if that can't be sent. */
  const readEditedMessage = useCallback((editing: EditingQueuedChatItem): QueuedChatSendItem | null => {
    const { item } = editing;
    const trimmed = inputValue.trim();
    if (!trimmed) {
      focusInput({ force: true });
      return null;
    }
    let metadata: Record<string, unknown>;
    try {
      metadata = withUserMentionMetadata(editedQueueMetadata(item, trimmed), inputEditorState);
    } catch (error) {
      showStatus(error instanceof Error ? error.message : String(error), "error", 4500);
      return null;
    }
    const selection = resolvePromptAgentTargets(trimmed, {
      useSticky: true,
      updateSticky: false,
    });
    const unchanged = trimmed === item.message.trim();
    return {
      id: item.id,
      ...(item.needsManualSend ? { needsManualSend: true } : {}),
      message: trimmed,
      editorState: inputEditorState ?? null,
      createdAt: item.createdAt,
      targetAgentHandles: unchanged && item.targetAgentHandles.length
        ? item.targetAgentHandles
        : selection.targetHandles.length ? selection.targetHandles : editing.targetAgentHandles,
      browserPageTarget: item.browserPageTarget,
      browserLaunchMode: item.browserLaunchMode,
      metadata,
      // Other words are another message, which the controller would refuse
      // under the id of one it may have already.
      clientMessageId: unchanged ? item.clientMessageId : generateUUID(),
      ...(item.runtimeOverride ? { runtimeOverride: item.runtimeOverride } : {}),
    };
  }, [focusInput, inputEditorState, inputValue, resolvePromptAgentTargets, showStatus]);

  const handleRequeueEditedMessage = useCallback(async (): Promise<boolean> => {
    if (!editingQueuedItem || editingQueuedItem.restoreOnly || !activeConversationId || queuedEditMutationRef.current) {
      return false;
    }
    if (currentComposerRef.current.imageAttachmentCount > 0 || currentComposerRef.current.sendingAttachment) {
      showStatus("Remove the images before saving this queued text message.", "warning", 4500);
      return false;
    }
    const updatedItem = readEditedMessage(editingQueuedItem);
    if (!updatedItem) return false;
    queuedEditMutationRef.current = true;
    setQueueEditPending(true);
    try {
      if (!await restoreQueuedItem(editingQueuedItem, updatedItem)) {
        showStatus("Couldn't save the queued message. Your edit is still here; try Save queue again.", "error", 5000);
        return false;
      }
      interruptedEditsRef.current.delete(activeConversationId);
      if (currentComposerRef.current.activeConversationId !== activeConversationId) {
        return true;
      }
      // Preserve new text typed while the save was in flight.
      if (latestInputValueRef.current.trim() === updatedItem.message && currentComposerRef.current.inputEditorState === inputEditorState) {
        latestInputValueRef.current = "";
        onInputChange(activeConversationId, "", null);
        setPendingBrowserLaunchMode(null);
      }
      setEditingQueuedItem(null);
      setChatSendQueueExpanded(false);
      return true;
    } finally {
      queuedEditMutationRef.current = false;
      setQueueEditPending(false);
    }
  }, [activeConversationId, editingQueuedItem, inputEditorState, latestInputValueRef, onInputChange,
    readEditedMessage, restoreQueuedItem, setChatSendQueueExpanded, setEditingQueuedItem,
    setPendingBrowserLaunchMode, showStatus]);

  const handleQueuedEditComposerSubmit = useCallback((override?: ChatSubmitOverride): Promise<boolean> | null => {
    if (!editingQueuedItem || editingQueuedItem.restoreOnly || override) return null;
    return handleRequeueEditedMessage();
  }, [editingQueuedItem, handleRequeueEditedMessage]);

  // An unchanged message keeps its saved recipients. Changed words can name
  // different agents, so never use the original connection to unlock them.
  const heldEdit = editingQueuedItem?.item.needsManualSend ? editingQueuedItem.item : null;
  const editingRetry = heldEdit ? heldMessageRetry(resolveQueuedItemTargets(
    heldEdit.message.trim() === inputValue.trim() ? heldEdit : {
      ...heldEdit, message: inputValue.trim(), metadata: editedQueueMetadata(heldEdit, inputValue.trim()), targetAgentHandles: [],
    },
  )) : undefined;

  const handleSendEditedMessageNow = useCallback(async () => {
    if (!editingQueuedItem || editingQueuedItem.restoreOnly || queuedEditMutationRef.current) {
      return;
    }
    if (editingRetry?.waitReason) return;
    if (currentComposerRef.current.imageAttachmentCount > 0 || currentComposerRef.current.sendingAttachment) {
      showStatus("Remove the images before sending this queued text message.", "warning", 4500);
      return;
    }
    const edited = readEditedMessage(editingQueuedItem);
    if (!edited) return;
    queuedEditMutationRef.current = true;
    setQueueEditPending(true);
    try {
      const { item } = editingQueuedItem;
      const unchanged = edited.message === item.message.trim();
      const finishEdit = () => {
        if (!activeConversationId) return;
        const pending = interruptedEditsRef.current.get(activeConversationId);
        if (pending && pending.item !== item) return;
        interruptedEditsRef.current.delete(activeConversationId);
        // Keep any newer draft, even one whose mention looks identical.
        clearAcceptedDraft(activeConversationId, inputValue, inputEditorState);
        if (currentComposerRef.current.activeConversationId === activeConversationId &&
            currentComposerRef.current.inputEditorState === inputEditorState && latestInputValueRef.current === inputValue) {
          setPendingBrowserLaunchMode(null);
        }
        setEditingQueuedItem(current => current?.item === item ? null : current);
      };
      const ok = await submitMessage(
        {
          message: edited.message,
          editorState: edited.editorState,
          browserPageTarget: edited.browserPageTarget,
          browserLaunchMode: edited.browserLaunchMode,
          metadata: edited.metadata,
          runtimeOverride: edited.runtimeOverride ?? null,
          clientMessageId: queuedItemSentAs(edited),
          targetAgentHandles: unchanged && item.targetAgentHandles.length ? item.targetAgentHandles : undefined,
        },
        {
          allowWhileBusy: true,
          preserveComposer: true,
          onInviteSent: finishEdit,
          onNotSent: (why, words) => {
            if (typeof why === "object") {
              // The edit is still open, and nothing sends it by itself.
              showStatus(why.reason, "warning", 6000);
              return;
            }
            if (why !== "allowance") {
              // The controller may have it, so it goes on waiting as it was
              // sent: with these words, and under the same id.
              setChatSendQueue(items =>
                restoreEditedQueueItem(items, queuedItemNotSent({ ...edited, ...words }, why, true), editingQueuedItem.originalQueueOrder));
              finishEdit();
              return;
            }
            // Reopening the chat wraps the same item in a restore-only edit.
            // A newer edit in the same slot has a different item.
            const held = queuedItemNotSent(item, why);
            if (activeConversationId && interruptedEditsRef.current.get(activeConversationId)?.item === item) {
              interruptedEditsRef.current.set(activeConversationId, { ...editingQueuedItem, item: held });
            }
            setEditingQueuedItem(current => current?.item === item ? { ...current, item: held } : current);
          },
        },
      );
      if (ok) finishEdit();
    } finally {
      queuedEditMutationRef.current = false;
      setQueueEditPending(false);
    }
  }, [
    activeConversationId,
    clearAcceptedDraft,
    editingQueuedItem,
    editingRetry,
    inputEditorState,
    inputValue,
    latestInputValueRef,
    readEditedMessage,
    setChatSendQueue,
    setEditingQueuedItem,
    setPendingBrowserLaunchMode,
    showStatus,
    submitMessage,
  ]);

  // Client auto-drain only covers the localStorage fallback queue. Entries in
  // the controller send queue are dispatched server-side when the target agents
  // go idle, so draining them here would double-send. As there, one that waits
  // for its sender for a reason of its own holds up nothing behind it.
  const next = chatSendQueue.find((item) => !item.reason);
  useEffect(() => {
    if (chatSendQueueDrainRef.current || queuedEditMutationRef.current || queueEditPending || editingQueuedItem || !activeConversationId) {
      return;
    }
    // The server may have the message already, in its queue or in the chat.
    if (!serverQueueHydrated || serverSendQueueItems.length > 0 || chatHistoryLoading) {
      return;
    }
    if (invitePromptOpen || sendingAttachment || submissionPending) {
      return;
    }
    if (waitingForPreferredRuntime || hostedRuntimeEnsuring || !runtimeReady || isAssistantTyping) {
      return;
    }
    if (!next || next.needsManualSend || next.retry?.at) {
      return;
    }
    const draftTrimmed = inputValue.trim();
    if (imageAttachmentCount > 0) {
      return;
    }
    if (draftTrimmed.length > 0 && draftTrimmed !== next.message.trim()) {
      return;
    }

    void sendWaitingMessage(next, true);
  }, [
    activeConversationId,
    chatHistoryLoading,
    editingQueuedItem,
    hostedRuntimeEnsuring,
    imageAttachmentCount,
    inputValue,
    invitePromptOpen,
    isAssistantTyping,
    next,
    queueEditPending,
    runtimeReady,
    sendWaitingMessage,
    sendingAttachment,
    serverQueueHydrated,
    serverSendQueueItems.length,
    submissionPending,
    waitingForPreferredRuntime,
  ]);

  // A message that could not be sent waits for its next try. When that is due,
  // the server's queue is asked for first, and whether an AI is connected if
  // that was missing: an outage can hide both. While no answer comes there is
  // no try, and none can be made before that queue was read once.
  useEffect(() => {
    if (!next || next.needsManualSend || (serverQueueHydrated && !next.retry?.at)) return;
    const timer = window.setTimeout(async () => {
      const [answered] = await Promise.all([
        refreshServerSendQueue(), next.retry?.lacks === "ai" ? refreshCredentialRequirements() : null,
      ]);
      setChatSendQueue((items) => items.map((item) => item !== next ? item
        : answered ? queuedItemDue(item) : queuedItemNotSent(item, "not-sent")));
    }, next.retry?.at ? Math.min(next.retry.at - Date.now(), next.retry.wait) : FIRST_RETRY_MS);
    return () => window.clearTimeout(timer);
  }, [next, refreshCredentialRequirements, refreshServerSendQueue, serverQueueHydrated, setChatSendQueue]);

  // What held a message up may be over once the chat is opened again, an AI is
  // connected, credits are there or the connection is back. The first, short
  // wait starts over: a page that was cut off learns meanwhile who is at work.
  const waitingRef = useRef(chatSendQueue);
  waitingRef.current = chatSendQueue;
  useEffect(() => {
    const retrySoon = () => {
      if (waitingRef.current.some((item) => item.retry)) setChatSendQueue((items) => items.map(queuedItemRetriedSoon));
    };
    retrySoon();
    return onWorkspaceReconnect(activeProjectId, retrySoon);
  }, [activeProjectId, credentialsReady, outOfCredits, setChatSendQueue]);

  return {
    queueEditPending,
    editingRetry,
    handleCancelQueuedEdit,
    handleEditQueuedMessage,
    handleRequeueEditedMessage,
    handleQueuedEditComposerSubmit,
    handleSendEditedMessageNow,
    handleSendQueuedMessageNow,
  };
}
