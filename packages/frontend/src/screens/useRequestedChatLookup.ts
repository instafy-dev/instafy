import { useEffect, useLayoutEffect, useRef } from "react";
import type { ConversationState } from "../conversations/conversationState";
import { isUUID } from "../utils/uuid";

/** How soon after its look-up a chat that is not here again counts as unavailable. */
const SETTLED_MS = 10_000;

/**
 * Looks up the chat the address names when this page does not hold it: one
 * older than the chats its list loads, opened from search or a link, one made
 * somewhere else a moment ago, or one whose messages could not be read. Once
 * the chat is here, the workspace routing opens it
 * (useStudioLayoutWorkspaceRouting).
 */
export function useRequestedChatLookup({
  search,
  ready,
  conversations,
  findConversation,
  onUnavailable,
}: {
  search: string;
  /** The chats loaded are those of the address's space. */
  ready: boolean;
  conversations: readonly Pick<ConversationState, "controllerId">[];
  /** Adds the chat; resolves to whether this person can open it. */
  findConversation: (controllerId: string) => Promise<boolean>;
  onUnavailable: () => void;
}): void {
  const onUnavailableRef = useRef(onUnavailable);
  useLayoutEffect(() => {
    onUnavailableRef.current = onUnavailable;
  });
  const lastFoundRef = useRef<{ id: string; at: number } | null>(null);
  const params = new URLSearchParams(search);
  const panel = params.get("panel");
  const requestedId = !panel || panel === "chat" ? params.get("conversationControllerId")?.trim() ?? "" : "";
  const unknownId = ready && isUUID(requestedId) && !conversations.some((chat) => chat.controllerId === requestedId)
    ? requestedId
    : null;
  useEffect(() => {
    if (!unknownId) return;
    const lastFound = lastFoundRef.current;
    if (lastFound?.id === unknownId && Date.now() - lastFound.at < SETTLED_MS) {
      // Listed, but its messages cannot be read: asking again would go on for good.
      onUnavailableRef.current();
      return;
    }
    let requested = true;
    void findConversation(unknownId).then((found) => {
      if (found) lastFoundRef.current = { id: unknownId, at: Date.now() };
      else if (requested) onUnavailableRef.current();
    });
    return () => {
      requested = false;
    };
  }, [findConversation, unknownId]);
}
