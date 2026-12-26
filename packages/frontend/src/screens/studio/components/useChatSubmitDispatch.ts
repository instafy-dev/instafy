import { Capacitor } from "@capacitor/core";
import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { ReviewRefused, type AgentReview } from "../../../conversations/agentReview";
import { isTurnEngineSendRefusedError } from "../../../conversations/turnEngineSendRefusal";
import type { RecoveredDraft } from "../../../conversations/conversationState";
import type { SubmitConversationOptions } from "../../../conversations/useConversation";
import { isChatAttachmentUploadError } from "../../../lib/chatAttachments";
import type { QueuedChatSendItem, WhyNotSent } from "./chatSendQueueStorage";

/**
 * The composer's text once `draft` goes back into it: above whatever the
 * person typed since, or null when the composer holds that draft already.
 */
export function composerTextWithDraftRestored(draft: string, current: string): string | null {
  if (current.trim() === draft.trim()) {
    return null;
  }
  return current.trim() ? `${draft}\n\n${current}` : draft;
}

export type ChatSubmitDispatchPayload = {
  message: string;
  composerMessage?: string | null;
  editorState: string | null;
  imageFiles: File[];
  metadata?: Record<string, unknown> | null;
  runtimeOverride?: SubmitConversationOptions["runtimeOverride"];
  runtimeRecovery?: SubmitConversationOptions["runtimeRecovery"];
  targetAgentHandles?: SubmitConversationOptions["targetAgentHandles"];
  recoverDraft?: boolean;
  /**
   * For a message that waited on this device: it was not sent, and why
   * (chatSendQueueStorage.ts). After the invite question, also the words that
   * the person chose to send.
   */
  onNotSent?: (why: WhyNotSent, words?: Pick<QueuedChatSendItem, "message" | "editorState">) => void;
  /** Preflight already cleared and focused the editor. Even identical text is now a new draft. */
  composerReleased?: boolean;
  expectedLaneIdle?: boolean;
  clientMessageId?: string;
  /**
   * Sent by the app on the person's behalf (an automatic retry): the composer,
   * its staged attachments, focus and the scroll position are left as they are.
   */
  automatic?: boolean;
  /** Retries and queued messages can match an unrelated, unsent composer draft. */
  preserveComposer?: boolean;
  /** The reader scrolled up while the send was being checked. */
  preserveReadingPosition?: boolean;
};

type UseChatSubmitDispatchOptions = {
  activeConversationId: string | null;
  composerDraftKey?: string;
  reviewDraft?: AgentReview;
  inputValue?: string;
  clearInputEditor?: () => void;
  /**
   * For a chat that is no longer open in this panel: empties its saved draft
   * while that still says `text`, or gives words back beside any newer ones.
   * Required, so a caller that stops passing them fails to compile.
   */
  clearDraft: (id: string, text: string) => void;
  recoverDraft: (id: string, recover: RecoveredDraft) => void;
  /** Compare against the originating draft even if the person left this tab. */
  clearAcceptedImageDraft?: (id: string, text: string, editorState: string | null) => void;
  /**
   * Marks the staged images a send carries while they upload, and unmarks
   * them when the send fails, so the tray shows they are on their way.
   */
  markImageAttachmentsSending?: (files: File[], sending: boolean) => void;
  /**
   * Takes the images a send carried out of the tray after the send.
   * Images staged after the send began stay for the next message.
   */
  removeSentImageAttachments: (files: File[]) => void;
  focusInput: (options?: { force?: boolean }) => void;
  isChatInputFocused: () => boolean;
  latestInputValueRef: MutableRefObject<string>;
  mentionableAgentHandles: string[];
  goalAgentHandle?: string | null;
  onInputChange: (conversationId: string | null, value: string, editorState?: string | null) => void;
  onSubmit: (conversationId: string | null, input: string, options?: SubmitConversationOptions) => Promise<void>;
  scrollToBottom: () => void;
  setSendingAttachment: (value: boolean) => void;
  shouldAutoScrollRef: MutableRefObject<boolean>;
};

export function useChatSubmitDispatch({
  activeConversationId,
  composerDraftKey,
  reviewDraft,
  inputValue,
  clearInputEditor,
  clearDraft,
  recoverDraft,
  clearAcceptedImageDraft,
  markImageAttachmentsSending,
  removeSentImageAttachments,
  focusInput,
  isChatInputFocused,
  latestInputValueRef,
  mentionableAgentHandles,
  goalAgentHandle,
  onInputChange,
  onSubmit,
  scrollToBottom,
  setSendingAttachment,
  shouldAutoScrollRef,
}: UseChatSubmitDispatchOptions) {
  // The chat the composer shows now, which may differ from the one a slow
  // attachment upload started in.
  const activeConversationIdRef = useRef(activeConversationId);
  activeConversationIdRef.current = activeConversationId;
  const closedRef = useRef(false);
  useEffect(() => {
    closedRef.current = false;
    return () => { closedRef.current = true; };
  }, []);
  // If not, it may be open again by now in a panel of its own, with newer words.
  const isOpenHere = useCallback((id: string) => !closedRef.current && activeConversationIdRef.current === id, []);
  // A refusal belongs only to that version of this person's draft. Even a
  // switch away and back to the same words invalidates a late response.
  const reviewText = reviewDraft ? inputValue : undefined;
  const version = useMemo(() => ({ composerDraftKey, activeConversationId, reviewDraft, reviewText }),
    [composerDraftKey, activeConversationId, reviewDraft, reviewText]);
  const attempt = useRef(0);
  const [refusal, setRefusal] = useState<{ version: typeof version; message: string }>();

  // Nothing was sent (an attachment upload failed, or the controller refused
  // it because a turn engine can't take it): the draft goes back into the
  // composer it came from. Text the person has typed since is kept below it.
  // A recoverable composer send keeps its images staged until acceptance.
  const restoreUnsentDraft = useCallback(
    (conversationId: string, draft: string, editorState: string | null) => {
      if (!isOpenHere(conversationId)) {
        recoverDraft(conversationId, { draft, draftEditorState: editorState });
        return;
      }
      const current = latestInputValueRef.current ?? "";
      const restored = composerTextWithDraftRestored(draft, current);
      if (restored === null) {
        return;
      }
      latestInputValueRef.current = restored;
      onInputChange(conversationId, restored, current.trim() ? null : editorState);
    },
    [isOpenHere, latestInputValueRef, onInputChange, recoverDraft],
  );

  const clearComposerIfUnchanged = useCallback(
    (conversationId: string, expectedDraft: string) => {
      if (!isOpenHere(conversationId)) {
        clearDraft(conversationId, expectedDraft);
        return;
      }
      const current = latestInputValueRef.current ?? "";
      if (current.trim() !== expectedDraft.trim()) {
        return;
      }
      latestInputValueRef.current = "";
      onInputChange(conversationId, "", null);
      clearInputEditor?.();
    },
    [clearDraft, clearInputEditor, isOpenHere, latestInputValueRef, onInputChange],
  );

  const clearComposerAfterQueue = useCallback(
    (conversationId: string, expectedDraft: string) => {
      clearComposerIfUnchanged(conversationId, expectedDraft);
      if (typeof window === "undefined") {
        return;
      }
      window.setTimeout(() => {
        clearComposerIfUnchanged(conversationId, expectedDraft);
      }, 0);
    },
    [clearComposerIfUnchanged],
  );

  /** A failed send restores the draft and resolves false. */
  const performSubmit = useCallback(
    async (payload: ChatSubmitDispatchPayload): Promise<boolean> => {
      // The person may be writing their next message or reading further up
      // while an automatic send goes out, so it changes none of that.
      const touchComposer = !payload.automatic && !payload.preserveComposer;
      const shouldRefocus = touchComposer && !payload.composerReleased && isChatInputFocused();
      // Only the send itself starts following. The reader can scroll up or
      // switch chats before the next frame or the server's acknowledgement.
      const stillFollowing = () => activeConversationIdRef.current === activeConversationId && shouldAutoScrollRef.current;
      const composerMessage = payload.composerMessage ?? payload.message;
      const carriedImages = touchComposer ? payload.imageFiles : [];
      // Keep both the draft and its routing requirement until acceptance.
      const review = !!payload.metadata?.agentReview;
      // Do not invite a second, unrelated draft while its predecessor's
      // photos are still in the tray. Edits belong to the visible draft.
      const holdImageDraft = !review && payload.recoverDraft && carriedImages.length > 0;
      const holdDraft = review || holdImageDraft;
      const reviewAttempt = touchComposer && review ? ++attempt.current : undefined;
      if (reviewAttempt) setRefusal(undefined);
      if (touchComposer && !payload.preserveReadingPosition) {
        shouldAutoScrollRef.current = true;
        scrollToBottom();
        if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
          window.requestAnimationFrame(() => {
            if (stillFollowing()) scrollToBottom();
          });
        }
      }
      if (touchComposer && !payload.composerReleased && !holdDraft && activeConversationId) {
        clearComposerIfUnchanged(activeConversationId, composerMessage);
      }
      setSendingAttachment(true);
      markImageAttachmentsSending?.(carriedImages, true);
      try {
        try {
          let failed = false;
          await onSubmit(activeConversationId, composerMessage, {
            onDispatchFailed: payload.recoverDraft && touchComposer && !review ? () => { failed = true; } : undefined,
            onWaitingMessageNotSent: payload.onNotSent ? why => {
              failed = true;
              payload.onNotSent?.(why);
            } : undefined,
            dispatchInput: payload.message !== composerMessage ? payload.message : null,
            imageFiles: payload.imageFiles,
            onAttachmentsStored:
              !holdDraft && carriedImages.length > 0
                ? () => removeSentImageAttachments(carriedImages) : undefined,
            editorState: payload.editorState,
            agentHandles: mentionableAgentHandles,
            targetAgentHandles: payload.targetAgentHandles,
            goalAgentHandle,
            metadata: payload.metadata ?? null,
            runtimeOverride: payload.runtimeOverride ?? null,
            runtimeRecovery: payload.runtimeRecovery,
            expectedLaneIdle: payload.expectedLaneIdle,
            clientMessageId: payload.clientMessageId,
          });
          if (failed) return false;
        } catch (error) {
          // The submit flow has already said why in plain copy.
          if (error instanceof ReviewRefused) {
            if (reviewAttempt && attempt.current === reviewAttempt &&
                activeConversationIdRef.current === activeConversationId &&
                latestInputValueRef.current.trim() === composerMessage.trim()) {
              setRefusal({ version, message: error.message });
            }
            return false;
          }
          if (!isChatAttachmentUploadError(error) && !isTurnEngineSendRefusedError(error)) {
            throw error;
          }
          if (!holdDraft && touchComposer && activeConversationId) {
            restoreUnsentDraft(activeConversationId, composerMessage, payload.editorState);
          }
          return false;
        }
        if (touchComposer) {
          if (holdImageDraft && activeConversationId && clearAcceptedImageDraft) {
            clearAcceptedImageDraft(activeConversationId, composerMessage, payload.editorState);
          } else if (holdDraft && activeConversationId) {
            clearComposerIfUnchanged(activeConversationId, composerMessage);
          }
          removeSentImageAttachments(carriedImages);
          if (stillFollowing()) {
            if (shouldRefocus && !Capacitor.isNativePlatform()) focusInput({ force: true });
            scrollToBottom();
          }
        }
        return true;
      } finally {
        // Images still in the tray (a failed send) can be removed again.
        markImageAttachmentsSending?.(carriedImages, false);
        setSendingAttachment(false);
      }
    },
    [
      activeConversationId,
      clearAcceptedImageDraft,
      clearComposerIfUnchanged,
      focusInput,
      goalAgentHandle,
      isChatInputFocused,
      latestInputValueRef,
      markImageAttachmentsSending,
      mentionableAgentHandles,
      onSubmit,
      removeSentImageAttachments,
      restoreUnsentDraft,
      scrollToBottom,
      setSendingAttachment,
      shouldAutoScrollRef,
      version,
    ],
  );

  return {
    clearComposerAfterQueue,
    clearComposerIfUnchanged,
    performSubmit,
    reviewRefusal: refusal?.version === version ? refusal.message : undefined,
  };
}
