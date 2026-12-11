import { useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { ChatColumn } from "../../../src/screens/studio/components/ChatColumn";
import { ChatMessageAvatar } from "../../../src/screens/studio/components/ChatMessageAvatar";
import {
  collapseLifecycleMessages,
  shouldDisplayChatMessage,
  synthesizeAgentJobThreadMessages,
} from "../../../src/screens/studio/components/chatMessagePresentation";
import { ChatTranscriptViewport } from "../../../src/screens/studio/components/ChatTranscriptViewport";
import { ChatTypingRows } from "../../../src/screens/studio/components/ChatTypingRows";
import { choiceQuestionText, type ChoiceQuestion } from "../../../src/screens/studio/components/choiceQuestion";
import { ChoiceQuestionHostContext, useChoiceQuestionHost } from "../../../src/screens/studio/components/choiceQuestionHost";
import { ConversationMessageRows } from "../../../src/screens/studio/components/ConversationMessageRows";
import { useChatRunStop } from "../../../src/screens/studio/components/useChatRunStop";
import type { ChatMessage } from "../../../src/screens/studio/types";
import { Composer } from "../run-stop-control/Composer";
import "../../../src/styles/tailwind.css";

const VIEWER = "11111111-1111-4111-8111-111111111111";
const SESSION = "fixture-session";
const JOB = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OCTO = { handle: "octo", displayName: "Octo", avatarSeed: "octo" };
const NOW = Date.now();
const NONE: ReadonlyMap<string, never> = new Map<string, never>();

const COIN_FLIP: ChoiceQuestion = {
  question: "The fastest repeat is every hour. What would you like?",
  options: [
    { label: "Every hour", recommended: true },
    { label: "Just once, now", recommended: false },
    { label: "Don't set it up", recommended: false },
  ],
};
// As long as a question and its answers may be.
const LONGEST: ChoiceQuestion = {
  question: "The older numbers live in another file, which nobody has changed since the spring, and its columns are not the ones this "
    + "quarter's file has: the regions are written out there and shortened here, and the totals leave out the returns. "
    + "Which of these should the report cover on Monday morning?",
  options: ["Only this quarter, as the file that is open in the chat has", "Both quarters, with the older one read from its own file now",
    "Every quarter since the start, whatever the files are called", "Nothing yet, I want to look through the older numbers first"]
    .map((label, index) => ({ label, recommended: index === 1 })),
};

const params = new URLSearchParams(location.search);
document.documentElement.classList.toggle("dark", params.get("theme") === "dark");
const question = params.get("question") === "longest" ? LONGEST : COIN_FLIP;
const before = params.has("alone") ? "" : "I can't flip a coin every minute, so I haven't set anything up yet.\n\n";

const step: ChatMessage = {
  id: "step", role: "assistant", authorId: null, content: "instafy automations list", timestamp: NOW - 50_000, files: null,
  messageType: "command_execution",
  metadata: {
    source: "agent", jobId: JOB, messageType: "command_execution", outcome: "in_progress", kind: "update",
    details: { kind: "codex_command_execution", itemId: "step", command: "instafy automations list", status: "completed", exitCode: 0 },
  },
};
const CHAT: ChatMessage[] = [
  {
    id: "asked", role: "user", authorId: VIEWER, content: "flip a coin every minute and tell me heads or tails",
    timestamp: NOW - 60_000, files: null, metadata: { client: { userId: VIEWER, sessionId: SESSION }, runId: JOB },
  },
  // A turn with steps is a row of its own; without one, the reply is a plain message.
  ...(params.has("plain") ? [] : [step]),
  {
    id: "reply", role: "assistant", authorId: null, content: before + choiceQuestionText(question), timestamp: NOW - 40_000, files: null,
    metadata: {
      source: "agent", kind: "result", outcome: "succeeded", jobId: JOB, agent: OCTO,
      ui: { choice: { question: question.question, options: question.options.map(({ label, recommended }) => recommended ? { label, recommended } : { label }) } },
    },
  },
];

const avatar = () => <ChatMessageAvatar kind="assistant" agent={OCTO} />;
const focusComposer = () => document.querySelector<HTMLElement>('[data-testid="composer-preview"] [contenteditable="true"]')?.focus();

function Chat() {
  const [messages, setMessages] = useState(CHAT);
  const [sent, setSent] = useState<unknown[]>([]);
  const scroll = useRef<HTMLDivElement>(null);
  const { host } = useChoiceQuestionHost({
    messages, canAnswer: true, queuedSends: [], focusComposer, onAnswer: () => {},
    submitMessage: async (override) => {
      setSent((current) => [...current, { message: override?.message, metadata: override?.metadata }]);
      setMessages((current) => [...current, {
        id: `said-${current.length}`, role: "user", authorId: VIEWER, content: override?.message ?? "", timestamp: Date.now(), files: null,
        metadata: { ...override?.metadata, client: { userId: VIEWER, sessionId: SESSION } },
      }]);
      return true;
    },
  });
  const rows = useMemo(() => {
    const collapsed = collapseLifecycleMessages(messages);
    return synthesizeAgentJobThreadMessages(collapsed, collapsed.filter(shouldDisplayChatMessage));
  }, [messages]);
  const runStop = useChatRunStop({ conversationId: "chat", targets: [], viewerUserId: VIEWER, canStop: false });
  const working = messages.length > CHAT.length;
  return (
    <ChoiceQuestionHostContext.Provider value={host}>
      <main className="flex h-dvh flex-col bg-white text-slate-900 dark:bg-[var(--color-studio-dark-panel)] dark:text-slate-200">
        <ChatTranscriptViewport scrollContainerRef={scroll} ariaLabel="Messages">
          <ChatColumn className="space-y-2.5">
            <ConversationMessageRows
              messages={rows} allConversationMessages={messages} currentUserId={VIEWER} chatClientSessionId={SESSION}
              projectId="fixture-project" runtimeId={null} conversationLocalId="chat" conversationControllerId="chat"
              firstPlanMessageId={null} humanLabelByUserId={NONE} runAgentIdentityByRunId={NONE} runAgentHandleByRunId={NONE}
              renderAssistantAvatar={avatar} assistantAvatarPlaceholder={<span />} onRequestActions={() => {}}
              onRequestActionsAtPoint={() => {}} onCancelTerminalCommand={null} onMessageContextMenu={() => {}}
            />
            <ChatTypingRows
              peerTypingLabel={null} isAssistantTyping={working} isAssistantTypingCoveredByJobThreadPreview={false}
              typingAgents={[{ ...OCTO, isThinking: true }]} hasMultipleTypingAgents={false} typingAgentHandle="octo"
              typingAgentAvatarSeed="octo" typingIndicatorState={{ phase: "thinking", label: "Working…" }} typingStatusLabel="Working…"
              typingStatusAriaLabel="Octo is working" isThinkingLabelExpanded={false} onToggleThinkingLabel={() => {}}
              latestDisplayedMessageId="reply" renderAssistantAvatar={avatar}
            />
          </ChatColumn>
        </ChatTranscriptViewport>
        <Composer controller={runStop} readOnly={false} recording={false} />
        <output hidden data-testid="sent">{JSON.stringify(sent)}</output>
      </main>
    </ChoiceQuestionHostContext.Provider>
  );
}

createRoot(document.getElementById("root")!).render(<Chat />);
