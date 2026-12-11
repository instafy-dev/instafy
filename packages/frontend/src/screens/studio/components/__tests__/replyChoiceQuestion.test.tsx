// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mapControllerMessageToChat } from "../../../../conversations/conversationMessageUtils";
import type { ChatMessage } from "../../types";
import { AssistantMessageEntry } from "../ChatMessageEntries";
import { AgentJobThreadPreviewLayout } from "../AgentJobThreadPreviewLayout";
import { resolveChoiceQuestionStates } from "../choiceQuestion";
import { ChoiceQuestionHostContext, type ChoiceQuestionHost } from "../choiceQuestionHost";
import { useAgentJobThreadPreviewState } from "../useAgentJobThreadPreviewState";

// A reply that ends with a question shows it as a card, last in the reply and
// in place of the same words. Where nobody can answer, the words stay.

const JOB_ID = "4b6f0a1c-2d3e-4f50-8a1b-2c3d4e5f6a7b";
const BEFORE = "A coin can't be flipped every minute.";
const QUESTION = "The fastest repeat is every hour. What would you like?";
const IN_WORDS = `${QUESTION}\n\n1. Every hour (recommended)\n2. Just once, now`;

vi.mock("../../../../conversations/ConversationsProvider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../conversations/ConversationsProvider")>()),
  useConversations: () => ({ activeConversation: null, conversations: [] }),
}));
vi.mock("../../../../conversations/ConversationMessageMetadata", () => ({
  useConversationMessageMetadata: () => ({ resolveConversationLocalId: () => null, extraAgentHandles: [] }),
}));
vi.mock("../../../../runtime/useRuntime", () => ({
  useRuntime: () => ({ runs: {}, effectiveRuntimeId: null, runtimeReady: false }),
}));
vi.mock("../../../../workspace/WorkspaceTabsProvider", () => ({
  useWorkspaceTabs: () => ({ openJobThreadTab: vi.fn(), openConversationTab: vi.fn(), openPanelTab: vi.fn(), requestUrlPush: vi.fn() }),
}));
vi.mock("../../../../status/useStatus", () => ({ useStatus: () => ({ showStatus: vi.fn() }) }));

/** A reply that ends with the question, as the controller stores it. */
function asks(before: string): ChatMessage {
  return mapControllerMessageToChat({
    id: "16161616-1616-4616-8616-161616161616",
    conversationId: "44444444-4444-4444-8444-444444444444",
    projectId: "55555555-5555-4555-8555-555555555555",
    sessionId: null,
    createdBy: null,
    promptId: null,
    runId: null,
    role: "assistant",
    content: before ? `${before}\n\n${IN_WORDS}` : IN_WORDS,
    metadata: {
      jobId: JOB_ID,
      source: "agent",
      kind: "result",
      outcome: "succeeded",
      agent: { handle: "octo" },
      ui: { choice: { question: QUESTION, options: [{ label: "Every hour", recommended: true }, { label: "Just once, now" }] } },
    },
    createdAt: "2026-12-11T09:00:00.000Z",
  });
}

function command(at: number): ChatMessage {
  return {
    id: "step",
    role: "assistant",
    authorId: null,
    content: "/bin/zsh -lc 'instafy automations list'",
    timestamp: at,
    files: null,
    messageType: "command_execution",
    metadata: {
      source: "agent", outcome: "in_progress", kind: "update", jobId: JOB_ID, messageType: "command_execution",
      details: { kind: "command_execution", command: "instafy automations list", status: "completed", exitCode: 0 },
    },
  };
}

function note(at: number): ChatMessage {
  return {
    id: "note",
    role: "assistant",
    authorId: null,
    content: "Not saved: .env (ignored by .gitignore).",
    timestamp: at,
    files: null,
    messageType: "status",
    metadata: {
      source: "agent", outcome: "in_progress", kind: "update", jobId: JOB_ID, messageType: "status",
      details: { kind: "save_not_saved", presentation: { placement: "reply_note" } },
    },
  };
}

function Turn({ threadMessages }: { threadMessages: ChatMessage[] }) {
  const state = useAgentJobThreadPreviewState({
    message: {
      id: `agent-job-thread:${JOB_ID}`,
      role: "assistant",
      content: "",
      timestamp: threadMessages[0]?.timestamp ?? 0,
      messageType: "agent_job_thread",
      metadata: { messageType: "agent_job_thread", jobId: JOB_ID, agent: { handle: "octo" }, threadMessages },
    },
    projectId: "project-1",
  });
  return state ? (
    <AgentJobThreadPreviewLayout
      {...state}
      branchThreads={[]}
      onOpenBranchThread={() => {}}
      MessageContent={({ content }: { content: string }) => <div data-testid="reply">{content}</div>}
      ChatFileChangeList={() => <div data-testid="files" />}
    />
  ) : null;
}

describe("a reply that ends with a question", () => {
  let container: HTMLDivElement;
  let root: Root;
  const answer = vi.fn<ChoiceQuestionHost["answer"]>(async () => {});

  beforeEach(() => {
    answer.mockClear();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await act(async () => root.unmount());
    container.remove();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  async function render(row: ReactNode, chat: ChatMessage[] | null) {
    const host: ChoiceQuestionHost | null = chat && {
      states: resolveChoiceQuestionStates({ messages: chat }),
      answer,
      focusComposer: () => {},
    };
    await act(async () => {
      root.render(<ChoiceQuestionHostContext.Provider value={host}>{row}</ChoiceQuestionHostContext.Provider>);
    });
  }

  const all = (testId: string) => [...container.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`)];
  const buttons = () => all("choice-question-option").map((button) => button.getAttribute("aria-label"));
  const BUTTONS = ["Every hour, recommended", "Just once, now"];

  describe("in a turn's row", () => {
    const base = Date.now() - 10_000;
    const turn = (reply: ChatMessage) => [command(base), note(base + 1_000), { ...reply, timestamp: base + 2_000 }];

    it("says what comes before the question, and ends with the card", async () => {
      const reply: ChatMessage = {
        ...asks(BEFORE),
        files: [{ path: "notes.md", workspacePath: "notes.md", label: "notes.md", changeType: "created", lineRanges: [] }],
      };
      await render(<Turn threadMessages={turn(reply)} />, [reply]);
      expect(all("reply").map((node) => node.textContent)).toEqual([BEFORE]);
      expect(buttons()).toEqual(BUTTONS);
      const [card] = all("choice-question");
      for (const above of [all("reply")[0], all("files")[0], all("turn-reply-notes")[0]]) {
        expect(above && card ? above.compareDocumentPosition(card) : 0).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      }
    });

    it("is the card alone when the question is all it says", async () => {
      const reply = asks("");
      await render(<Turn threadMessages={[command(base), { ...reply, timestamp: base + 2_000 }]} />, [reply]);
      expect(all("reply")).toEqual([]);
      expect(buttons()).toEqual(BUTTONS);
      expect(container.textContent).toContain("Ran a command");
    });

    it("keeps the question as words where nobody can answer it", async () => {
      const reply = asks(BEFORE);
      await render(<Turn threadMessages={turn(reply)} />, null);
      expect(all("reply").map((node) => node.textContent)).toEqual([`${BEFORE}\n\n${IN_WORDS}`]);
      expect(all("choice-question")).toEqual([]);
      // Nor in another chat's row, whose questions this chat doesn't hold.
      await render(<Turn threadMessages={turn(reply)} />, []);
      expect(all("reply").map((node) => node.textContent)).toEqual([`${BEFORE}\n\n${IN_WORDS}`]);
      expect(all("choice-question")).toEqual([]);
    });
  });

  describe("with no steps before it", () => {
    const entry = (reply: ChatMessage) => <AssistantMessageEntry message={reply} conversationMessages={[reply]} />;

    it("says what comes before the question, then shows the card", async () => {
      const reply = asks(BEFORE);
      await render(entry(reply), [reply]);
      expect(buttons()).toEqual(BUTTONS);
      const [card] = all("choice-question");
      const words = container.textContent?.replace(card?.textContent ?? "", "");
      expect(words).toContain(BEFORE);
      expect(words).not.toContain(QUESTION);
      expect(words).not.toContain("Every hour");
    });

    it("is the card alone when the question is all it says", async () => {
      const reply = asks("");
      await render(entry(reply), [reply]);
      expect(buttons()).toEqual(BUTTONS);
      expect(container.textContent).toBe(all("choice-question")[0]?.textContent);
    });

    it("takes the first tap on an answer after a long press on the reply's words", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const openMenu = vi.fn();
      const reply = asks(BEFORE);
      await render(
        <AssistantMessageEntry message={reply} conversationMessages={[reply]} onRequestActionsAtPoint={openMenu} />,
        [reply],
      );
      const touch = (target: Element, type: string) => {
        const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 });
        Object.defineProperties(event, { pointerType: { value: "touch" }, pointerId: { value: 3 } });
        return act(async () => { target.dispatchEvent(event); });
      };
      const words = all("choice-question")[0]!.closest('[data-testid="chat-bubble-assistant"]')!;
      await touch(words, "pointerdown");
      await act(async () => { vi.advanceTimersByTime(600); });
      expect(openMenu).toHaveBeenCalledTimes(1);
      // The menu's backdrop takes the click that ends the long press.
      await touch(words, "pointerup");

      const [everyHour] = all("choice-question-option");
      await touch(everyHour!, "pointerdown");
      await touch(everyHour!, "pointerup");
      await act(async () => everyHour!.click());
      expect(answer).toHaveBeenCalledExactlyOnceWith(reply, "Every hour");
    });

    it("keeps the question as words where nobody can answer it", async () => {
      const reply = asks(BEFORE);
      await render(entry(reply), null);
      expect(all("choice-question")).toEqual([]);
      for (const words of [BEFORE, QUESTION, "Every hour (recommended)", "Just once, now"]) {
        expect(container.textContent).toContain(words);
      }
    });
  });
});
