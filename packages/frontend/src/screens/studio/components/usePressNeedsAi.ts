import { useCallback, useRef, useState } from "react";
import type { SubmitMessageFn } from "./useChatSubmitFlow";

type SendOptions = Parameters<SubmitMessageFn>[1];

/**
 * Whether the last thing a button sent for the person (Retry, Undo, Resume on
 * the goal bar) found no AI to read it. The "Connect AI" row goes by the words
 * in the message box, and a button leaves those as they are, so the press calls
 * for the row itself: in its own chat, until the next send.
 */
export function usePressNeedsAi(conversationId: string | null, followChat: () => void) {
  // `undefined` for no such press: a new chat has no ID yet.
  const [foundNoAiIn, setFoundNoAiIn] = useState<string | null | undefined>(undefined);
  const openConversation = useRef(conversationId);
  openConversation.current = conversationId;
  const watchSend = useCallback(
    (options: SendOptions, byButton: boolean): SendOptions => {
      // The app's own retry is no press, and a pressed answer keeps its own count.
      if (options?.automatic) {
        return options;
      }
      setFoundNoAiIn(undefined);
      if (!byButton || options?.onNeedsAi) {
        return options;
      }
      return {
        ...options,
        onNeedsAi: () => {
          setFoundNoAiIn(conversationId);
          if (openConversation.current === conversationId) {
            followChat();
          }
        },
      };
    },
    [conversationId, followChat],
  );
  return { pressNeedsAi: foundNoAiIn === conversationId, watchSend };
}
