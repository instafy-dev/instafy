import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { choiceAnswerMetadata } from "../../../conversations/choiceAnswer";
import {
  didSendFailForPromptSentFromThisPage,
  usePromptSendFailureVersion,
} from "../../../conversations/sentPromptRegistry";
import type { ChatMessage } from "../types";
import { extractAgentIdentityFromMetadata } from "./chatAssistantIdentity";
import { queuedItemHeld, type QueuedChatSendItem } from "./chatSendQueueStorage";
import {
  readReplyChoiceQuestion,
  resolveChoiceQuestionStates,
  type ChoiceQuestion,
  type ChoiceQuestionState,
} from "./choiceQuestion";
import { isServerQueuedChatSendItem } from "./useChatServerSendQueue";
import type { SubmitMessageFn } from "./useChatSubmitFlow";

/**
 * How long a question stays answered on this page with no answer in sight: a
 * queued press leaves the queue a moment before its message is in the chat.
 * Longer, and the press never went out, so the question is open again.
 */
export const ANSWER_OUT_OF_SIGHT_MS = 4_000;

export type ChoiceQuestionHost = {
  /** The open chat's questions and where each stands, by the id of the reply that asks it. */
  states: ReadonlyMap<string, ChoiceQuestionState>;
  /** Sends `label` as the person's own message, to the agent that asked. */
  answer: (reply: ChatMessage, label: string) => Promise<void>;
  /** Puts the cursor in the message box. */
  focusComposer: () => void;
};

/**
 * Null where nobody can answer, such as a run's trace or another chat's
 * preview: there a reply keeps its question as the text it holds.
 */
export const ChoiceQuestionHostContext = createContext<ChoiceQuestionHost | null>(null);

/** The question a reply ends with, for a reply of the open chat, or null where its text stays as it is. */
export function useReplyChoiceQuestion(
  message: ChatMessage | null,
): { question: ChoiceQuestion; before: string } | null {
  const host = useContext(ChoiceQuestionHostContext);
  const answerable = message !== null && host?.states.has(message.id) === true;
  return useMemo(() => (answerable && message ? readReplyChoiceQuestion(message) : null), [answerable, message]);
}

// A message that could not be sent stays in the queue until the person sends or
// removes it, and nothing else sends it, so it is no answer on its way.
const isOnItsWay = (item: QueuedChatSendItem) =>
  !queuedItemHeld(item) && !(isServerQueuedChatSendItem(item) && item.status === "failed");

/** ChatPanel's side: where the chat's questions stand, and what a press on an answer does. */
export function useChoiceQuestionHost({
  messages,
  canAnswer,
  queuedSends,
  submitMessage,
  onAnswer,
  focusComposer,
}: {
  messages: readonly ChatMessage[];
  /** Whether this person can send here, and nothing newer is out of sight that may be an answer. */
  canAnswer: boolean;
  queuedSends: readonly QueuedChatSendItem[];
  submitMessage: SubmitMessageFn;
  /** Runs as an answer is pressed, before it is sent. */
  onAnswer: () => void;
  focusComposer: () => void;
}): {
  host: ChoiceQuestionHost;
  /** Whether a press found no AI to read it, and its question is still open. */
  answerNeedsAi: boolean;
} {
  const sendFailures = usePromptSendFailureVersion();
  // The same map for as long as it says the same: the chat reads its messages
  // again with every step of a running turn, and no question changes by that.
  const said = useMemo(
    () => {
      void sendFailures;
      return JSON.stringify([
        ...resolveChoiceQuestionStates({
          messages,
          canAnswer,
          queuedTexts: queuedSends.filter(isOnItsWay).map((item) => item.message),
          isUnsent: didSendFailForPromptSentFromThisPage,
        }),
      ]);
    },
    [canAnswer, messages, queuedSends, sendFailures],
  );
  const inChat = useMemo(() => new Map(JSON.parse(said) as [string, ChoiceQuestionState][]), [said]);

  // A press shows at once, before its message is in the chat or the queue.
  const [pressed, setPressed] = useState<{ id: string; label: string; sending: boolean } | null>(null);
  const outOfSight = pressed !== null && !pressed.sending && inChat.get(pressed.id)?.open === true;
  useEffect(() => {
    if (!outOfSight) {
      return;
    }
    const timer = window.setTimeout(() => setPressed(null), ANSWER_OUT_OF_SIGHT_MS);
    return () => window.clearTimeout(timer);
  }, [outOfSight]);

  const [needsAiFor, setNeedsAiFor] = useState<string | null>(null);

  const latest = useRef({ submitMessage, onAnswer });
  latest.current = { submitMessage, onAnswer };
  const sendingRef = useRef(false);
  const answer = useCallback(async (reply: ChatMessage, label: string) => {
    if (sendingRef.current) {
      return;
    }
    sendingRef.current = true;
    setPressed({ id: reply.id, label, sending: true });
    latest.current.onAnswer();
    let accepted = false;
    let needsAi = false;
    try {
      const sent = await latest.current.submitMessage(
        {
          message: label,
          editorState: null,
          metadata: choiceAnswerMetadata(extractAgentIdentityFromMetadata(reply.metadata)?.handle ?? null),
        },
        // It leaves the composer's draft, images and browser as they are.
        { automatic: true, onQueued: () => { accepted = true; }, onNeedsAi: () => { needsAi = true; } },
      );
      accepted = sent || accepted;
    } finally {
      sendingRef.current = false;
      // Not taken (no AI connected, say), so the question is open again.
      setPressed(accepted ? { id: reply.id, label, sending: false } : null);
      setNeedsAiFor(needsAi ? reply.id : null);
    }
  }, []);

  const states = useMemo(
    () =>
      pressed && inChat.get(pressed.id)?.open
        ? new Map(inChat).set(pressed.id, { open: false, picked: pressed.label })
        : inChat,
    [inChat, pressed],
  );
  const host = useMemo(() => ({ states, answer, focusComposer }), [answer, focusComposer, states]);
  return { host, answerNeedsAi: needsAiFor !== null && inChat.get(needsAiFor)?.open === true };
}
