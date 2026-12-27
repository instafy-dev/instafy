import { useCallback, useEffect, useState } from "react";
import type { SubmitMessageFn } from "./useChatSubmitFlow";

type GoalPress = {
  conversationId: string | null;
  command: "/goal pause" | "/goal resume" | "/goal clear";
};

/**
 * The goal bar's buttons, which send their command as if the person typed it.
 * A press while a message is still going out waits for it: the submit flow
 * takes one send at a time and turns another away without a word.
 */
export function useGoalBarCommands({
  conversationId,
  submissionPending,
  submitMessage,
}: {
  conversationId: string | null;
  submissionPending: boolean;
  submitMessage: SubmitMessageFn;
}) {
  const [press, setPress] = useState<GoalPress | null>(null);
  useEffect(() => {
    if (!press) return;
    if (press.conversationId !== conversationId) {
      setPress(null);
    } else if (!submissionPending) {
      setPress(null);
      void submitMessage({ message: press.command, editorState: null }, { allowWhileBusy: true });
    }
  }, [conversationId, press, submissionPending, submitMessage]);
  return {
    pauseGoal: useCallback(() => setPress({ conversationId, command: "/goal pause" }), [conversationId]),
    resumeGoal: useCallback(() => setPress({ conversationId, command: "/goal resume" }), [conversationId]),
    clearGoal: useCallback(() => setPress({ conversationId, command: "/goal clear" }), [conversationId]),
  };
}
