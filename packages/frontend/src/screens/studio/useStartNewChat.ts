import { useCallback } from "react";
import { useConversations } from "../../conversations/ConversationsProvider";
import { findReusableBlankConversation, isReusableBlankConversation } from "../../conversations/conversationAutoTitle";
import { NEW_CHAT_TITLE } from "../../conversations/conversationState";
import { controllerClient } from "../../sdk/instafy";
import { isUUID } from "../../utils/uuid";
import { focusChatAfterClick } from "../../workspace/focusChatComposer";
import { useWorkspaceTabs } from "../../workspace/WorkspaceTabsProvider";

/** What the empty chat New chat makes says before the person writes. */
export const NEW_CHAT_GREETING = "How can I help with your space?";

/**
 * New chat, from the sidebar, the tab bar or the phone's menu. In an empty
 * chat this person started it stays in that chat, and with such a chat open
 * elsewhere it goes there, instead of making another: the space's first empty
 * "New chat" stayed in the tab bar beside the chats made after it. A chat is
 * empty only when its whole history is known to be (isReusableBlankConversation):
 * never one with history on the server, a teammate's or a tool's. Otherwise it
 * makes a chat at once and opens it.
 *
 * Either way the chat, its tab and the screen change in one update. With the
 * tab a render behind the chat, the address was written in between: it still
 * named the screen New chat was pressed on, and led back there.
 */
export function useStartNewChat({
  activeProjectId,
  beforeOpen,
}: {
  activeProjectId: string | null;
  /** Runs first: history, and the phone's drawer. */
  beforeOpen: () => void;
}): () => void {
  const {
    conversations,
    activeConversationId,
    createConversation,
    setConversationControllerId,
  } = useConversations();
  const { openConversationTab } = useWorkspaceTabs();

  return useCallback(() => {
    focusChatAfterClick();
    beforeOpen();
    const active = conversations.find((conversation) => conversation.localId === activeConversationId) ?? null;
    const blank = isReusableBlankConversation(active) ? active : findReusableBlankConversation(conversations);
    if (blank) {
      openConversationTab(blank.localId);
      return;
    }
    const projectId = activeProjectId && isUUID(activeProjectId) ? activeProjectId : null;
    const conversation = createConversation({
      title: NEW_CHAT_TITLE,
      messages: [
        {
          id: `assistant-${Date.now()}-${Math.random().toString(16).slice(2)}`,
          role: "assistant",
          content: NEW_CHAT_GREETING,
          timestamp: Date.now(),
          files: null,
          messageType: "status",
          metadata: null,
        },
      ],
      select: true,
    });
    openConversationTab(conversation.localId, { fallbackConversation: conversation });
    if (!projectId) {
      return;
    }
    void (async () => {
      const response = await controllerClient.conversations.createBlank({
        projectId,
        metadata: { title: NEW_CHAT_TITLE, localId: conversation.localId },
      });
      if (!response?.conversationId) {
        return;
      }
      setConversationControllerId(conversation.localId, response.conversationId);
    })();
  }, [
    activeConversationId,
    activeProjectId,
    beforeOpen,
    conversations,
    createConversation,
    openConversationTab,
    setConversationControllerId,
  ]);
}
