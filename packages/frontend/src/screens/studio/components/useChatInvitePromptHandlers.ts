import { useCallback, useState } from "react";
import { replaceUserMentionsWithPlainText, type UserMentionToken } from "../../../conversations/userMentions";
import type { ControllerConversationParticipant } from "../../../services/runtimeController/conversations";
import type { StatusIntent } from "../../../status/useStatus";
import type { BrowserSessionPageTarget } from "./browserSessionPages";
import { buildNewBrowserSessionMessage } from "./browserSessionPages";
import type { ChatSubmitDispatchPayload } from "./useChatSubmitDispatch";

export type PendingConversationInvitePrompt = {
  conversationId: string | null;
  controllerId: string;
  message: string;
  editorState: string | null;
  missingUsers: UserMentionToken[];
  imageFiles: File[];
  browserPageTarget: BrowserSessionPageTarget | null;
  browserLaunchMode: "new_page" | null;
  expectedLaneIdle: boolean;
  /** That of a message that waited to go out (chatSendQueueStorage.ts queuedItemSentAs). */
  clientMessageId?: string;
  onNotSent?: ChatSubmitDispatchPayload["onNotSent"];
  runtimeRecovery?: ChatSubmitDispatchPayload["runtimeRecovery"];
  preserveComposer?: boolean;
  onInviteSent?: () => void;
  targetAgentHandles?: ChatSubmitDispatchPayload["targetAgentHandles"];
  workspaceMetadata?: { artifactContext?: unknown; artifactAwareness?: unknown };
};

type ShowStatus = (message: string, intent?: StatusIntent, durationMs?: number) => void;

type UseChatInvitePromptHandlersOptions = {
  addConversationParticipant: (input: {
    conversationId: string;
    userId: string;
    role: "member";
    accessToken: null;
  }) => Promise<ControllerConversationParticipant[] | null>;
  performSubmit: (payload: ChatSubmitDispatchPayload) => Promise<boolean>;
  /** A message that waited to go out is out, under this client message id. */
  onWaitingMessageSent: (clientMessageId: string) => void;
  showStatus: ShowStatus;
};

function resolveInvitePromptDispatchMessage(prompt: PendingConversationInvitePrompt, message: string) {
  return prompt.browserLaunchMode === "new_page" ? buildNewBrowserSessionMessage(message) : message;
}

export function useChatInvitePromptHandlers({
  addConversationParticipant,
  performSubmit,
  onWaitingMessageSent,
  showStatus,
}: UseChatInvitePromptHandlersOptions) {
  const [invitePrompt, setInvitePrompt] = useState<PendingConversationInvitePrompt | null>(null);
  const [invitePromptBusy, setInvitePromptBusy] = useState(false);

  const handleInvitePromptClose = useCallback(() => {
    setInvitePrompt(null);
    setInvitePromptBusy(false);
  }, []);

  const send = useCallback(async (prompt: PendingConversationInvitePrompt, message: string, editorState: string | null) => {
    const { onNotSent } = prompt;
    const sent = await performSubmit({
      message: resolveInvitePromptDispatchMessage(prompt, message),
      composerMessage: onNotSent ? message : prompt.message,
      editorState,
      imageFiles: prompt.imageFiles,
      metadata: prompt.workspaceMetadata,
      expectedLaneIdle: prompt.expectedLaneIdle,
      clientMessageId: prompt.clientMessageId,
      onNotSent: onNotSent && ((why) => onNotSent(why, { message, editorState })),
      runtimeRecovery: prompt.runtimeRecovery,
      preserveComposer: prompt.preserveComposer,
      targetAgentHandles: prompt.targetAgentHandles,
    });
    if (!sent) return;
    if (prompt.clientMessageId) onWaitingMessageSent(prompt.clientMessageId);
    prompt.onInviteSent?.();
  }, [onWaitingMessageSent, performSubmit]);

  const handleInvitePromptSendWithout = useCallback(async () => {
    if (!invitePrompt) {
      return;
    }
    const includeIds = new Set(invitePrompt.missingUsers.map((user) => user.userId));
    const transformed = replaceUserMentionsWithPlainText(invitePrompt.editorState, {
      includeUserIds: includeIds,
    });
    const message = transformed.text.trim();
    if (!message) {
      showStatus("Message can't be empty.", "error", 3000);
      handleInvitePromptClose();
      return;
    }
    handleInvitePromptClose();
    await send(invitePrompt, message, transformed.editorState);
  }, [handleInvitePromptClose, invitePrompt, send, showStatus]);

  const handleInvitePromptInviteAndSend = useCallback(async () => {
    if (!invitePrompt || invitePromptBusy) {
      return;
    }
    setInvitePromptBusy(true);
    try {
      const uniqueUserIds = Array.from(new Set(invitePrompt.missingUsers.map((user) => user.userId)));
      const results = await Promise.all(
        uniqueUserIds.map((userId) =>
          addConversationParticipant({
            conversationId: invitePrompt.controllerId,
            userId,
            role: "member",
            accessToken: null,
          }),
        ),
      );
      if (results.some((result) => result === null)) {
        showStatus("Couldn't add everyone to this chat. Try again.", "error", 4000);
        return;
      }
      const message = invitePrompt.message.trim();
      if (!message) {
        handleInvitePromptClose();
        return;
      }
      handleInvitePromptClose();
      await send(invitePrompt, message, invitePrompt.editorState);
    } finally {
      setInvitePromptBusy(false);
    }
  }, [
    addConversationParticipant,
    handleInvitePromptClose,
    invitePrompt,
    invitePromptBusy,
    send,
    showStatus,
  ]);

  return {
    handleInvitePromptClose,
    handleInvitePromptInviteAndSend,
    handleInvitePromptSendWithout,
    invitePrompt,
    invitePromptBusy,
    openInvitePrompt: setInvitePrompt,
  };
}
