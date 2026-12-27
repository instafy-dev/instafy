import { useCallback, useLayoutEffect, useRef } from "react";
import { beginAccountNavigation } from "../../../navigation/accountNavigation";
import type { StudioDestination } from "../../../navigation/studioNavigation";
import { useAuth } from "../../../providers/AuthProvider";
import { homeAccount, verifyConnectedChat } from "../../../services/runtimeController/home";
import { useStatus } from "../../../status/useStatus";
import { isUUID } from "../../../utils/uuid";
import type { ConnectedChatReference } from "../../../workspace/ConversationMessageContext";

// Recheck an explicit reference when clicked, without fetching any excerpts
// or subscribing every message row to the session and navigation providers.
export function useConnectedChatOpener(
  activeProjectId: string | null | undefined,
  conversationsProjectKey: string,
  activeConversationId: string | null | undefined,
  visit: string,
  navigate: (destination: StudioDestination) => void,
) {
  const { user, session } = useAuth();
  const { showStatus } = useStatus();
  const userId = user?.id;
  const accessToken = session?.user?.id === userId ? session?.access_token : null;
  const generation = useRef(0);
  useLayoutEffect(() => () => { generation.current++; }, [
    userId, activeProjectId, conversationsProjectKey, activeConversationId, visit,
  ]);

  return useCallback(({ projectId, connectedProjectId: target, conversationControllerId: chat }: ConnectedChatReference) => {
    if (!userId || !accessToken || !isUUID(projectId) || !isUUID(target) || !isUUID(chat) ||
      projectId !== activeProjectId || projectId !== conversationsProjectKey || target === projectId) return false;
    const latest = beginAccountNavigation();
    const started = generation.current;
    const account = homeAccount(userId, accessToken, () => latest() && started === generation.current);
    if (!account.isCurrent()) return false;
    void verifyConnectedChat(account, projectId, target, chat).then(() => {
      if (!account.isCurrent()) return;
      navigate({ kind: "conversation", projectId: target, conversationControllerId: chat });
    }).catch(() => {
      if (account.isCurrent()) {
        showStatus("Couldn’t open this chat. Check the space connection and try again.", "info", 4000, { forceVisible: true });
      }
    });
    return true;
  }, [accessToken, activeProjectId, conversationsProjectKey, navigate, showStatus, userId]);
}
