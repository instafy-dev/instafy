// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationState } from "../../../../conversations/conversationState";
import { mapControllerMessageToChat, mergeAndSortMessages } from "../../../../conversations/conversationMessageUtils";
import { GOAL_STEP_OWNER, storedGoalStep } from "../../../../conversations/__tests__/storedGoalStepFixture";
import {
  forgetPromptsSentFromThisPageForTests,
  recordSendFailedForPromptSentFromThisPage,
  rememberPromptSentFromThisPage,
} from "../../../../conversations/sentPromptRegistry";
import * as runtimeMenu from "../../../../runtime/runtimeMenuShared";
import type { ChatMessage } from "../../types";
import { placeReplyDrafts } from "../../../../conversations/replyDrafts";
import { ConversationMessageRows } from "../ConversationMessageRows";
import { RunFailureRetryProvider } from "../RunFailureNotice";
import { ControllerNoticeActionsProvider } from "../ControllerNoticeActions";
import { collapseLifecycleMessages, shouldDisplayChatMessage, synthesizeAgentJobThreadMessages } from "../chatMessagePresentation";
import {
  CHAT_SPEAKER_MARKER_SELECTOR,
} from "../chatSpeakerMarker";
import {
  BrowserRequestHostContext,
  browserRequestContinuedKeys,
  newestBrowserRequestKey,
  type BrowserRequestCardState,
  type BrowserRequestHost,
} from "../browserRequest";
import { routedBrowserWaitingKeys } from "../routedBrowserFold";

const workspaceTabsMocks = vi.hoisted(() => ({
  openConversationTab: vi.fn(),
  openJobThreadTab: vi.fn(),
  requestUrlPush: vi.fn(),
}));

const userInputRequests = vi.hoisted(() => ({ getUserInputRequest: vi.fn(), answerUserInputRequest: vi.fn() }));
vi.mock("../../../../services/runtimeController/userInputRequests", () => userInputRequests);

// A thread preview card reads its linked thread from this list.
const conversationsMocks = vi.hoisted(() => ({
  conversations: [] as Array<Partial<ConversationState>>,
}));

vi.mock("../../../../conversations/ConversationsProvider", () => ({
  useConversations: () => ({
    activeConversation: null,
    conversations: conversationsMocks.conversations,
  }),
}));

vi.mock("../../../../projects/useProject", () => ({
  useProject: () => ({ activeProjectId: "project-1" }),
}));

vi.mock("../../../../runtime/useRuntimeMenu", () => ({
  useRuntimeMenuOptions: () => ({
    runtime: { effectiveRuntimeId: null, preferredRuntimeId: null },
  }),
}));

vi.mock("../../../../conversations/useConversation", () => ({
  useConversation: () => ({
    activeConversationId: "conversation-local",
    agentHandles: [],
  }),
}));

vi.mock("../../../../workspace/WorkspaceTabsProvider", () => ({
  useWorkspaceTabs: () => ({
    openConversationTab: workspaceTabsMocks.openConversationTab,
    openJobThreadTab: workspaceTabsMocks.openJobThreadTab,
    requestUrlPush: workspaceTabsMocks.requestUrlPush,
  }),
}));

// A site preview card checks its status on mount; here it stays "Checking".
vi.mock("../../../../services/runtimeController/previews", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../services/runtimeController/previews")>()),
  getSitePreview: () => new Promise(() => {}),
}));

vi.mock("../../../../runtime/useRuntime", () => ({
  useRuntime: () => ({
    runs: [],
  }),
}));

function createMessage(overrides: Partial<ChatMessage>): ChatMessage {
  return {
    id: "message",
    role: "assistant",
    authorId: null,
    content: "",
    timestamp: 0,
    files: null,
    messageType: null,
    metadata: null,
    ...overrides,
  };
}

function findTextNodeOrNull(root: Node, value: string): Text | null {
  const children = Array.from(root.childNodes);
  for (const child of children) {
    if (child.nodeType === Node.TEXT_NODE && child.textContent?.includes(value)) {
      return child as Text;
    }
    const nested = findTextNodeOrNull(child, value);
    if (nested) {
      return nested;
    }
  }
  return null;
}

function findTextNode(root: Node, value: string): Text {
  const textNode = findTextNodeOrNull(root, value);
  if (textNode) {
    return textNode;
  }
  throw new Error(`Text node not found: ${value}`);
}

/** The speaker a row's marker names, from its data attributes. */
function readSpeakerMarker(marker: Element | null) {
  if (!(marker instanceof HTMLElement)) return null;
  if (marker.dataset.chatSpeakerKind === "assistant") {
    return { kind: "assistant", handle: marker.dataset.agentHandle, avatarSeed: marker.dataset.agentAvatarSeed };
  }
  if (marker.dataset.chatSpeakerKind === "human") {
    return { kind: "human", label: marker.dataset.humanLabel, avatarSeed: marker.dataset.humanAvatarSeed ?? null };
  }
  return null;
}

describe("ConversationMessageRows", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const globalWithCss = globalThis as { CSS?: { escape?: (value: string) => string } };
    globalWithCss.CSS = {
      ...globalWithCss.CSS,
      escape: globalWithCss.CSS?.escape ?? ((value: string) => value.replace(/[^a-zA-Z0-9_-]/g, "\\$&")),
    };
    workspaceTabsMocks.openConversationTab.mockReset();
    workspaceTabsMocks.openJobThreadTab.mockReset();
    workspaceTabsMocks.requestUrlPush.mockReset();
    userInputRequests.getUserInputRequest.mockReset();
    userInputRequests.answerUserInputRequest.mockReset();
    conversationsMocks.conversations = [];
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  async function renderSpeakerBoundaryMessages(messages: ChatMessage[], target?: string, highlight: string | undefined = target, identityLayout: "solo" | "participants" = "participants") {
    await act(async () => {
      root.render(
        <ConversationMessageRows
          identityLayout={identityLayout}
          messages={messages}
          targetedMessageId={target}
          highlightedMessageId={highlight}
          currentUserId="user-1"
          chatClientSessionId="session-1"
          projectId="project-1"
          runtimeId={null}
          conversationLocalId="conversation-local"
          conversationControllerId="conversation-controller"
          firstPlanMessageId={null}
          humanLabelByUserId={new Map()}
          runAgentIdentityByRunId={new Map()}
          runAgentHandleByRunId={new Map()}
          renderAssistantAvatar={() => <span data-testid="assistant-avatar" />}
          assistantAvatarPlaceholder={<span aria-hidden="true" className="h-8 w-8" />}
          onRequestActions={vi.fn()}
          onRequestActionsAtPoint={vi.fn()}
          onCancelTerminalCommand={null}
          onMessageContextMenu={vi.fn()}
        />,
      );
    });
  }

  it("keeps the same rows and keyboard focus across group boundaries when history grows", async () => {
    const history = Array.from({ length: 133 }, (_, i) => createMessage({
      id: "saved-" + i, timestamp: 100 + i, content: "Answer " + i,
    }));
    const target = history[63].id;
    const shells = () => [...container.querySelectorAll<HTMLElement>("[data-chat-scroll-message-id]")];
    await renderSpeakerBoundaryMessages(history, target);
    const original = shells();
    expect(container.querySelectorAll(".chat-row-group").length).toBeGreaterThan(1);
    original[63].focus();
    expect(document.activeElement).toBe(original[63]);

    const earlier = createMessage({ id: "earlier", timestamp: 1, content: "Before" });
    const inserted = createMessage({ id: "inserted", timestamp: 130, content: "Inserted" });
    const latest = createMessage({ id: "latest", timestamp: 300, content: "Last" });
    const changed = [earlier, ...history.slice(0, 30), inserted, ...history.slice(30), latest];
    await renderSpeakerBoundaryMessages(changed, target);
    const result = shells();
    expect(result.map(node => node.dataset.chatScrollMessageId)).toEqual(changed.map(message => message.id));
    expect(document.activeElement).toBe(original[63]);
    original.forEach((node, i) => expect(result[i + (i < 30 ? 1 : 2)]).toBe(node));
  });

  it("keeps a focused job and surrounding rows mounted when an earlier step moves the job", async () => {
    const history = Array.from({ length: 133 }, (_, i) => createMessage({
      id: "saved-" + i, timestamp: 100 + i, content: "Answer " + i,
    }));
    history[70] = createMessage({
      id: "agent-job-thread:job-1", timestamp: 170,
      metadata: { messageType: "agent_job_thread", jobId: "job-1", threadMessages: [history[70]] },
    });
    const target = history[70].id;
    const shells = () => [...container.querySelectorAll<HTMLElement>("[data-chat-scroll-message-id]")];
    await renderSpeakerBoundaryMessages(history, target);
    const original = shells();
    original[70].focus();

    const moved = { ...history[70], timestamp: 1 };
    const changed = [moved, ...history.filter(message => message.id !== moved.id)];
    await renderSpeakerBoundaryMessages(changed, target);
    const result = shells();
    expect(result.map(node => node.dataset.chatScrollMessageId)).toEqual(changed.map(message => message.id));
    expect(document.activeElement).toBe(original[70]);
    original.forEach((node, i) => {
      expect(result[i === 70 ? 0 : i < 70 ? i + 1 : i]).toBe(node);
    });
  });

  it("keeps keyboard focus on an ordinary row when a job splits its group", async () => {
    const history = Array.from({ length: 76 }, (_, i) => createMessage({
      id: "saved-" + i, timestamp: 100 + i, content: "Answer " + i,
    }));
    const target = history[55].id;
    const job = createMessage({
      id: "agent-job-thread:job-1", timestamp: 200, messageType: "agent_job_thread",
      metadata: { messageType: "agent_job_thread", jobId: "job-1", threadMessages: [history[70]] },
    });
    const shells = () => [...container.querySelectorAll<HTMLElement>("[data-chat-scroll-message-id]")];
    await renderSpeakerBoundaryMessages([...history, job], target);
    const original = shells();
    original[55].focus();
    await renderSpeakerBoundaryMessages([
      ...history.slice(0, 30), { ...job, timestamp: 130 }, ...history.slice(30),
    ], target);
    const result = shells();
    expect(result[30]).toBe(original[76]);
    expect(result[56]).toBe(original[55]);
    expect(document.activeElement).toBe(original[55]);
  });

  it("bounds layout groups when clearing a sparse history filter", async () => {
    const history = Array.from({ length: 270 }, (_, i) => createMessage({
      id: "saved-" + i, timestamp: 100 + i, content: "Answer " + i,
    }));
    await renderSpeakerBoundaryMessages([history[0], history[269]]);
    await renderSpeakerBoundaryMessages(history);
    const groups = [...container.querySelectorAll(".chat-row-group")];
    expect(Math.max(...groups.map(group => group.childElementCount))).toBeLessThanOrEqual(128);
    const rows = [...container.querySelectorAll<HTMLElement>("[data-chat-scroll-message-id]")];
    expect(rows.map(node => node.dataset.chatScrollMessageId)).toEqual(history.map(message => message.id));
  });

  it("reuses unchanged transcript rows during composer updates and shows edited text", async () => {
    const renderAssistantAvatar = vi.fn(() => <span />);
    const props = {
      currentUserId: "owner", chatClientSessionId: "session", projectId: "project", runtimeId: null,
      conversationLocalId: "local", conversationControllerId: "chat", firstPlanMessageId: null,
      humanLabelByUserId: new Map(), runAgentIdentityByRunId: new Map(), runAgentHandleByRunId: new Map(),
      renderAssistantAvatar, assistantAvatarPlaceholder: <span />, onRequestActions: vi.fn(),
      onRequestActionsAtPoint: vi.fn(), onMessageContextMenu: vi.fn(),
    };
    const messages = [createMessage({ content: "First answer" })];
    const owner = () => null;
    const render = (draft: string, rows = messages, turnEngineOwnerOf = owner) => act(async () => root.render(
      <RunFailureRetryProvider value={{ requestRetry: vi.fn(), pendingRetryKey: null, autoRetryingKey: null, turnEngineOwnerOf }}>
        <ConversationMessageRows {...props} messages={rows} />
        <output>{draft}</output>
      </RunFailureRetryProvider>,
    ));
    await render("");
    expect(renderAssistantAvatar).toHaveBeenCalled();
    renderAssistantAvatar.mockClear();
    await render("While writing");
    expect(renderAssistantAvatar).not.toHaveBeenCalled();
    // A changed owner resolver must still update Undo on existing rows.
    await render("While writing", messages, () => null);
    expect(renderAssistantAvatar).toHaveBeenCalled();
    await render("While writing", [{ ...messages[0], content: "Updated answer" }]);
    expect(container.textContent).toContain("Updated answer");
    expect(container.textContent).not.toContain("First answer");
  });

  it("shows a rejected Steer until applied, even when older events arrive last", async () => {
    const steer = (state: string) => createMessage({
      role: "user", authorId: "user-1", content: "Try a smaller font.",
      metadata: { sendIntent: { mode: "steer", commandId: "command-1", state } },
    });
    const status = () => container.querySelector('[data-testid="chat-bubble-user"] [role="status"]');
    await renderSpeakerBoundaryMessages([steer("pending")]);
    expect(status()?.textContent).toContain("Waiting");
    const rejected = mergeAndSortMessages([steer("rejected"), steer("pending")]);
    await renderSpeakerBoundaryMessages(rejected);
    expect(status()?.textContent).toContain("didn’t reach");
    expect(container.textContent).toContain("Copy message");
    const copy = vi.spyOn(runtimeMenu, "writeClipboardText").mockResolvedValue(undefined);
    try {
      await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="chat-bubble-user"] button')!.click());
      expect(copy).toHaveBeenCalledExactlyOnceWith("Try a smaller font.");
    } finally {
      copy.mockRestore();
    }
    await renderSpeakerBoundaryMessages(mergeAndSortMessages([...rejected, steer("applied"), ...rejected]));
    expect(status()).toBeNull();
    expect(container.textContent).not.toContain("Copy message");
    await renderSpeakerBoundaryMessages([{ ...steer("rejected"), authorId: "another" }]);
    expect(status()).toBeNull();
  });

  it("folds a linked duplicate only for the sender and leaves the instructions visible", async () => {
    const reply = createMessage({
      id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", content: "Update the example.", timestamp: 1000,
      metadata: { agent: { id: "h", handle: "honey" } },
    });
    const request = createMessage({
      id: "request", role: "user", authorId: "user-1", timestamp: 2000,
      content: "@alpha Check this.\n> From honey\n> Update the example.",
      metadata: { agentReview: { sourceMessageId: reply.id, mode: "feedback" } },
    });
    const bubble = () => container.querySelector('[data-testid="chat-bubble-user"]')!;
    const toggle = () => bubble().querySelector<HTMLButtonElement>('[data-testid="chat-repeated-quote-toggle"]');
    await renderSpeakerBoundaryMessages([reply, request]);
    expect(toggle()?.getAttribute("aria-expanded")).toBe("false");
    expect(bubble().textContent).toContain("Check this.");
    expect(bubble().textContent).not.toContain(reply.content);
    await act(async () => toggle()!.click());
    expect(toggle()?.getAttribute("aria-expanded")).toBe("true");
    expect(bubble().textContent).toContain(reply.content);
    await renderSpeakerBoundaryMessages([reply, request], request.id);
    expect(toggle()).toBeNull();
    expect(bubble().textContent).toContain(reply.content);
    await renderSpeakerBoundaryMessages([reply, { ...request, authorId: "another" }]);
    expect(toggle()).toBeNull();
    expect(bubble().textContent).toContain(reply.content);
  });

  it("omits repeated solo reply headings while preserving speaker semantics and message actions", async () => {
    const message = createMessage({ content: "The route is ready.", timestamp: Date.UTC(2026, 10, 2, 10), metadata: { agent: { handle: "octo" } } });
    await renderSpeakerBoundaryMessages([message], undefined, undefined, "solo");
    expect(container.querySelector('[data-testid="chat-speaker-inline"]')).toBeNull();
    expect(container.querySelector('.chat-message-row time')).toBeNull();
    expect(container.querySelector('[role="article"][aria-label="Octo"]')?.textContent).toContain("The route is ready.");
    expect(container.querySelector('[aria-label="Message actions"]')).not.toBeNull();
    await renderSpeakerBoundaryMessages([message], undefined, undefined, "participants");
    expect(container.querySelector('[data-testid="chat-speaker-name"]')?.textContent).toBe("Octo");
    expect(container.querySelector('.chat-message-row time')).not.toBeNull();
  });

  it("places day and hour-gap landmarks outside message content and cached rows", async () => {
    const stamp = (day: number, hour: number, minute: number) => new Date(2026, 10, day, hour, minute).getTime();
    const messages = [
      createMessage({ id: "yesterday", content: "The garden closes at six.", timestamp: stamp(1, 18, 10) }),
      createMessage({ id: "yesterday-reply", role: "user", authorId: "user-1", content: "Thanks.", timestamp: stamp(1, 18, 11) }),
      createMessage({ id: "today", role: "user", authorId: "user-1", content: "Let's continue.", timestamp: stamp(2, 9, 0) }),
      createMessage({ id: "today-reply", content: "The route is ready.", timestamp: stamp(2, 9, 1) }),
      createMessage({ id: "later", content: "Here are the updated hours.", timestamp: stamp(2, 10, 1) }),
    ];
    await renderSpeakerBoundaryMessages(messages, undefined, undefined, "solo");
    const dividers = Array.from(container.querySelectorAll('[data-testid="chat-time-divider"]'));
    expect(dividers.map(divider => divider.getAttribute("data-before-message-id"))).toEqual(["yesterday", "today", "later"]);
    for (const divider of dividers) {
      expect(divider.nextElementSibling?.getAttribute("data-chat-scroll-message-id")).toBe(divider.getAttribute("data-before-message-id"));
      expect(divider.closest('[data-chat-scroll-message-id], [data-chat-message-copy-root]')).toBeNull();
      expect(divider.querySelector("time")?.getAttribute("datetime")).toBe(new Date(messages.find(message => message.id === divider.getAttribute("data-before-message-id"))!.timestamp).toISOString());
    }
    expect(container.querySelectorAll('.chat-message-row time')).toHaveLength(0);
    expect(container.querySelectorAll('[data-chat-scroll-message-id]')).toHaveLength(messages.length);
  });

  it("moves the initial landmark when earlier same-session messages load without remounting the existing row", async () => {
    const timestamp = new Date(2026, 10, 2, 10).getTime();
    const current = createMessage({ id: "current", content: "A current reply.", timestamp });
    await renderSpeakerBoundaryMessages([current]);
    const row = container.querySelector('[data-chat-scroll-message-id="current"]');
    await renderSpeakerBoundaryMessages([createMessage({ id: "earlier", content: "An earlier reply.", timestamp: timestamp - 5 * 60_000 }), current]);
    expect(container.querySelector('[data-chat-scroll-message-id="current"]')).toBe(row);
    expect(Array.from(container.querySelectorAll('[data-testid="chat-time-divider"]')).map(divider => divider.getAttribute("data-before-message-id"))).toEqual(["earlier"]);
  });

  it("restores participant attribution at the beginning of a later session", async () => {
    const timestamp = new Date(2026, 10, 2, 9).getTime();
    const messages = [0, 5, 65].map((minute, index) => createMessage({ id: `reply-${index}`, content: `Reply ${index}`, timestamp: timestamp + minute * 60_000, metadata: { agent: { handle: "octo" } } }));
    await renderSpeakerBoundaryMessages(messages);
    expect(container.querySelector('[data-chat-scroll-message-id="reply-0"] [data-testid="chat-speaker-name"]')).not.toBeNull();
    expect(container.querySelector('[data-chat-scroll-message-id="reply-1"] [data-testid="chat-speaker-name"]')).toBeNull();
    expect(container.querySelector('[data-chat-scroll-message-id="reply-2"] [data-testid="chat-speaker-name"]')).not.toBeNull();
  });

  it("keeps solo search attribution and explicit in-progress or failed reply headings", async () => {
    const message = createMessage({ content: "The route is ready.", timestamp: Date.UTC(2026, 10, 2, 10), metadata: { agent: { handle: "octo" } } });
    await renderSpeakerBoundaryMessages([message], message.id, message.id, "solo");
    expect(container.querySelector('.chat-message-row time')).not.toBeNull();
    for (const status of ["in_progress", "failed"]) {
      await renderSpeakerBoundaryMessages([{ ...message, metadata: { ...message.metadata, status } }], undefined, undefined, "solo");
      expect(container.querySelector('[data-testid="chat-speaker-inline"]')).not.toBeNull();
    }
  });

  it("reveals a matched runtime event's canonical text with attribution and a target marker", async () => {
    const target = createMessage({ id: "matched-event", content: "Recovered the missing report", messageType: "status", timestamp: Date.UTC(2026, 8, 10, 12, 30),
      metadata: { messageType: "status", agent: { handle: "octo" } } });
    await renderSpeakerBoundaryMessages([target], target.id);
    const matched = container.querySelector('[data-testid="chat-matched-message-content"]');
    expect(matched?.textContent).toContain("Recovered the missing report");
    // Known by its ID like any other row: its words can be quoted, and it counts as read.
    expect(matched?.getAttribute("data-chat-message-id")).toBe(target.id);
    expect(container.querySelector('[data-chat-message-target="true"]')?.getAttribute("data-chat-scroll-message-id")).toBe(target.id);
    expect(container.querySelector(CHAT_SPEAKER_MARKER_SELECTOR)).not.toBeNull();
    expect(container.querySelector('.chat-message-row time')).not.toBeNull();
  });

  it("opens an answer in its turn's own row, drawn as it always is", async () => {
    const answer = createMessage({ id: "answer", content: "All of them pass.", timestamp: 2,
      metadata: { source: "agent", jobId: "job-1", outcome: "succeeded" } });
    const turn = createMessage({ id: "agent-job-thread:job-1", timestamp: 1, messageType: "agent_job_thread",
      metadata: { messageType: "agent_job_thread", jobId: "job-1", agent: { handle: "octo" }, threadMessages: [answer] } });
    await renderSpeakerBoundaryMessages([turn]);
    const asEver = container.querySelector('[data-testid="agent-job-thread-preview"]')?.textContent;
    expect(asEver).toContain("All of them pass.");

    await renderSpeakerBoundaryMessages([turn], turn.id);
    const row = container.querySelector<HTMLElement>('[data-chat-message-target="true"]')!;
    expect(row.getAttribute("data-chat-scroll-message-id")).toBe(turn.id);
    expect(row.tabIndex).toBe(-1);
    expect(row.querySelector('[data-testid="agent-job-thread-preview"]')?.textContent).toBe(asEver);
    expect(container.querySelector('[data-testid="chat-matched-message-content"]')).toBeNull();
    // The scroll finds the answer by the messages its turn's row says it shows.
    expect(row.querySelector('[data-chat-message-ids~="answer"] [data-chat-reply-body]')?.textContent).toBe(answer.content);
  });

  it("keeps the search destination focusable after its temporary highlight clears", async () => {
    const target = createMessage({ id: "search-destination", content: "Matched history" });
    await renderSpeakerBoundaryMessages([target], target.id);
    const row = container.querySelector<HTMLElement>('[data-chat-scroll-message-id="search-destination"]')!;
    expect(row.tabIndex).toBe(-1);
    expect(row.getAttribute("role")).toBe("article");
    expect(row.getAttribute("aria-label")).toBe("Search result");
    row.focus();
    await renderSpeakerBoundaryMessages([target], target.id, "");
    expect(document.activeElement).toBe(row);
    expect(row.getAttribute("data-chat-message-target")).toBeNull();
    expect(row.getAttribute("aria-label")).toBe("Search result");
  });

  it("leaves reasoning and status parts out of a thread card's fallback preview", async () => {
    const command = createMessage({
      id: "thread-command",
      content: "pnpm vitest run src/whitespace.test.ts",
      messageType: "command_execution",
      metadata: { messageType: "command_execution" },
    });
    const reasoning = createMessage({
      id: "thread-reasoning",
      content: "**Clarifying whitespace handling**\n\nThe user seems to mean whitespace generally, not just tabs.",
      messageType: "reasoning",
      metadata: { messageType: "reasoning" },
    });
    const status = createMessage({
      id: "thread-status",
      content: "Retrying: upstream timeout",
      messageType: "status",
      metadata: { messageType: "status" },
    });
    const thread = (messages: ChatMessage[]): Partial<ConversationState> => ({
      localId: "thread-local",
      controllerId: "thread-controller",
      parentConversationId: null,
      title: "Whitespace fix",
      messages,
      pendingRunIds: [],
      awaitingLeaseRunIds: [],
    });
    const threadCard = () =>
      createMessage({
        id: "conversation-thread-preview:thread-local",
        messageType: "conversation_thread",
        metadata: { messageType: "conversation_thread", threadLocalId: "thread-local" },
      });
    const previewText = () =>
      container.querySelector('[data-testid="conversation-thread-preview"]')?.textContent ?? "";

    // No reply or user text qualifies, so the card falls back to the newest
    // activity. That is the command, not the status or reasoning after it.
    conversationsMocks.conversations = [thread([command, status, reasoning])];
    await renderSpeakerBoundaryMessages([threadCard()]);
    expect(previewText()).toContain("pnpm vitest run src/whitespace.test.ts");
    expect(previewText()).not.toContain("**");
    expect(previewText()).not.toContain("Clarifying whitespace handling");
    expect(previewText()).not.toContain("The user seems");
    expect(previewText()).not.toContain("Retrying");

    // With only a reasoning part, the card reads as empty, as the expanded
    // thread does, instead of showing the model's deliberation.
    conversationsMocks.conversations = [thread([reasoning])];
    await renderSpeakerBoundaryMessages([threadCard()]);
    expect(previewText()).toContain("No messages yet.");
    expect(previewText()).not.toContain("The user seems");
  });

  async function renderWithNoticeActions(
    messages: ChatMessage[],
    actions: {
      onOpenMachines: () => void;
      onShowSelfHostHelp: () => void;
      onOpenCredits: () => void;
      onRunAutomation?: (automationId: string) => void;
      viewerUserId?: string | null;
      canChangeSpace?: boolean;
    },
  ) {
    await act(async () => {
      root.render(
        <ControllerNoticeActionsProvider
          value={{
            onRunAutomation: vi.fn(),
            viewerUserId: null,
            canChangeSpace: true,
            ...actions,
          }}
        >
          <ConversationMessageRows
            messages={messages}
            currentUserId="user-1"
            chatClientSessionId="session-1"
            projectId="project-1"
            runtimeId={null}
            conversationLocalId="conversation-local"
            conversationControllerId="conversation-controller"
            firstPlanMessageId={null}
            humanLabelByUserId={new Map()}
            runAgentIdentityByRunId={new Map()}
            runAgentHandleByRunId={new Map()}
            renderAssistantAvatar={() => <span data-testid="assistant-avatar" />}
            assistantAvatarPlaceholder={<span aria-hidden="true" className="h-8 w-8" />}
            onRequestActions={vi.fn()}
            onRequestActionsAtPoint={vi.fn()}
            onCancelTerminalCommand={null}
            onMessageContextMenu={vi.fn()}
          />
        </ControllerNoticeActionsProvider>,
      );
    });
  }

  it("gives a scheduled-run failure a working way out", async () => {
    // The reported bug: this card was text-only, so a reader told to "start or
    // repair the runtime" had nothing to click.
    const onOpenMachines = vi.fn();
    const onShowSelfHostHelp = vi.fn();
    const notice = createMessage({
      id: "automation-launch-failed",
      role: "assistant",
      authorId: null,
      content:
        "This scheduled run couldn't start: no self-hosted runtime was online for this space; " +
        "this schedule is pinned to a self-hosted machine, so start Instafy on that machine and " +
        "the next scheduled run will pick it up",
      metadata: {
        source: "controller",
        kind: "runtime_alert",
        details: { reason: "automation_launch_failed", automationId: "automation-1" },
      },
    });

    await renderWithNoticeActions([notice], {
      onOpenMachines,
      onShowSelfHostHelp,
      onOpenCredits: vi.fn(),
    });

    const action = container.querySelector<HTMLButtonElement>(
      '[data-testid="chat-controller-notice-action"]',
    );
    expect(action).not.toBeNull();
    expect(action?.textContent).toContain("How to start it");
    await act(async () => {
      action?.click();
    });
    expect(onShowSelfHostHelp).toHaveBeenCalledTimes(1);
    expect(onOpenMachines).not.toHaveBeenCalled();
  });

  it("tells only someone who can change the space to start a machine in Machines", async () => {
    // Machines offers a viewer no start, so the card a viewer reads says what
    // happened and keeps the same way in, without the instruction.
    const notice = createMessage({
      id: "runtime-unavailable",
      role: "assistant",
      authorId: null,
      content: "Runtime is unavailable.",
      metadata: { source: "controller", kind: "runtime_alert", details: { reason: "runtime_unavailable" } },
    });
    const noticeText = () =>
      container.querySelector('[data-testid="chat-controller-notice"]')?.textContent ?? "";
    const handlers = { onOpenMachines: vi.fn(), onShowSelfHostHelp: vi.fn(), onOpenCredits: vi.fn() };

    await renderWithNoticeActions([notice], { ...handlers, canChangeSpace: true });
    expect(noticeText()).toContain("No machine is connected to this space. Open Machines to start one.");

    await renderWithNoticeActions([notice], { ...handlers, canChangeSpace: false });
    expect(noticeText()).toContain("No machine is connected to this space.");
    expect(noticeText()).not.toContain("to start one");
    expect(container.querySelector('[data-testid="chat-controller-notice-action"]')).not.toBeNull();
  });

  it("says whose computer took a message over by who reads the card", async () => {
    const sender = "11111111-1111-4111-8111-111111111111";
    const notice = createMessage({
      id: "runs-instead",
      role: "assistant",
      authorId: null,
      content: "The hosted machine couldn't start, so the sender's computer runs this while it's on.",
      metadata: {
        source: "controller",
        kind: "runtime_alert",
        details: { reason: "runtime_not_ready", runsOn: { kind: "computer", ownerUserId: sender } },
      },
    });
    const noticeText = () =>
      container.querySelector('[data-testid="chat-controller-notice"]')?.textContent ?? "";
    const handlers = { onOpenMachines: vi.fn(), onShowSelfHostHelp: vi.fn(), onOpenCredits: vi.fn() };

    await renderWithNoticeActions([notice], { ...handlers, viewerUserId: sender });
    expect(noticeText()).toBe("Your computer is handling this request. Keep it on.");
    expect(container.querySelector('[data-testid="chat-controller-notice-action"]')).toBeNull();

    await renderWithNoticeActions([notice], { ...handlers, viewerUserId: "22222222-2222-4222-8222-222222222222" });
    expect(noticeText()).toBe("The sender’s computer is handling this request.");
    expect(noticeText()).not.toContain("your computer");
  });

  it("routes an out-of-credits failure to credits rather than Machines", async () => {
    const onOpenMachines = vi.fn();
    const onOpenCredits = vi.fn();
    const notice = createMessage({
      id: "automation-out-of-credits",
      role: "assistant",
      authorId: null,
      content: "This scheduled run couldn't start: this team is out of credits for today",
      metadata: {
        source: "controller",
        kind: "runtime_alert",
        details: {
          reason: "automation_launch_failed",
          automationId: "automation-1",
          failureCode: "insufficient_credits",
        },
      },
    });

    await renderWithNoticeActions([notice], {
      onOpenMachines,
      onShowSelfHostHelp: vi.fn(),
      onOpenCredits,
    });

    const action = container.querySelector<HTMLButtonElement>(
      '[data-testid="chat-controller-notice-action"]',
    );
    expect(action?.textContent).toContain("Open credits");
    await act(async () => {
      action?.click();
    });
    expect(onOpenCredits).toHaveBeenCalledTimes(1);
    expect(onOpenMachines).not.toHaveBeenCalled();
  });

  it("leaves the notice button-free when no action provider is mounted", async () => {
    // Thread previews and other hosts render this card without the provider;
    // it must degrade to its old shape rather than throw.
    const notice = createMessage({
      id: "runtime-unavailable",
      role: "assistant",
      authorId: null,
      content: "Runtime is unavailable.",
      metadata: {
        source: "controller",
        kind: "runtime_alert",
        details: { reason: "runtime_unavailable" },
      },
    });

    await renderSpeakerBoundaryMessages([notice]);

    expect(container.querySelector('[data-testid="chat-controller-notice"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="chat-controller-notice-action"]')).toBeNull();
  });

  it("routes a site preview action request to its card and other action requests to the generic card", async () => {
    const metadata = (extra: Record<string, unknown>) => ({ messageType: "action_request", details: { messageType: "action_request", details: {
      testId: "generic-action-card", icon: "preview", title: "Site preview",
      actions: [{ id: "open-preview", label: "Open", variant: "primary", event: "instafy:open-preview", testId: "preview-ready-open" }],
      ...extra,
    } } });
    const preview = createMessage({ id: "preview-card", content: "Site preview is ready to preview.", messageType: "action_request",
      metadata: metadata({ preview: { previewId: "11111111-1111-4111-8111-111111111111", port: 4173, path: "/" } }) });
    // A URL where the id belongs is not a preview: the generic card draws it,
    // with no preview behaviour and none of the card's own actions, so it
    // offers no Open that goes nowhere.
    const generic = createMessage({ id: "generic-card", content: "Site preview is ready to preview.", messageType: "action_request",
      metadata: metadata({ preview: { previewId: "https://p-x--y.preview.test/", port: 4173 } }) });
    // A card that declares no preview keeps its actions.
    const other = createMessage({ id: "other-card", content: "Pick one.", messageType: "action_request",
      metadata: { messageType: "action_request", details: { messageType: "action_request", details: {
        testId: "other-action-card", title: "Pick one",
        actions: [{ id: "go", label: "Go", event: "instafy:something-else", testId: "other-action-go" }],
      } } } });
    await renderSpeakerBoundaryMessages([preview, generic, other]);
    const rowOf = (element: Element | null | undefined) =>
      element?.closest("[data-chat-scroll-message-id]")?.getAttribute("data-chat-scroll-message-id");
    const cards = container.querySelectorAll('[data-testid="preview-ready-card"]');
    expect(cards).toHaveLength(1);
    expect(rowOf(cards[0])).toBe("preview-card");
    expect(cards[0].querySelector<HTMLElement>('[data-testid="preview-ready-status"]')?.dataset.state).toBe("checking");
    expect(rowOf(container.querySelector('[data-testid="generic-action-card"]'))).toBe("generic-card");
    expect(container.querySelector('[data-testid="generic-action-card"] button')).toBeNull();
    expect(rowOf(container.querySelector('[data-testid="other-action-go"]'))).toBe("other-card");
  });

  it.each([false, true])("keeps the UUID-bound worker question visible once in the owning chat with worker role known=%s", async (knownRole) => {
    const requestId = "11111111-1111-4111-8111-111111111111";
    const messageId = "33333333-3333-4333-8333-333333333333";
    userInputRequests.getUserInputRequest.mockResolvedValue({ requestId, messageId, status: "pending", canAnswer: true, agentHandle: "@poet",
      questions: [{ id: "tone", header: "Tone", question: "Which tone?" }] });
    const worker = { jobId: "worker-job", ...(knownRole ? { multiAgentPlan: { role: "worker", parentJobId: "parent-job", groupId: "group" } } : {}) };
    const question = (id: string, reference: unknown) => createMessage({
      id, timestamp: 2, messageType: "action_request", metadata: { ...worker, messageType: "action_request", details: {
        messageType: "action_request", details: { userInputRequestId: reference, title: "Untrusted question text",
          actions: [{ id: "wrong", label: "Wrong target", event: "instafy:send-prompt", testId: "wrong-target" }] },
      } },
    });
    const messages = [
      createMessage({ id: "worker-tool", timestamp: 1, content: "Working on the poem", messageType: "command_execution",
        metadata: { ...worker, messageType: "command_execution" } }),
      question(messageId, requestId),
    ];
    const all = collapseLifecycleMessages(messages);
    const rows = synthesizeAgentJobThreadMessages(all, all.filter(shouldDisplayChatMessage));
    expect(rows.filter(row => row.id === messageId)).toHaveLength(1);
    const nested = rows.flatMap(row => row.metadata?.threadMessages as ChatMessage[] ?? []);
    expect(nested.map(row => row.id)).not.toContain(messageId);
    await renderSpeakerBoundaryMessages([...rows, { ...question("invalid-question", "../jobs/other"), metadata: {
      messageType: "action_request", details: { userInputRequestId: "../jobs/other", actions: [{ id: "wrong", label: "Wrong target", event: "instafy:send-prompt", testId: "wrong-target" }] },
    } }]);
    const card = container.querySelector('[data-testid="user-input-request-message"]');
    expect(card?.closest("[data-chat-scroll-message-id]")?.getAttribute("data-chat-scroll-message-id")).toBe(messageId);
    expect(card?.textContent).toContain("Which tone?");
    expect(container.querySelectorAll('[data-testid="user-input-request-message"]')).toHaveLength(1);
    expect(container.textContent).toContain("This question is unavailable.");
    expect(container.textContent).not.toContain("Untrusted question text");
    expect(container.querySelector('[data-testid="wrong-target"]')).toBeNull();
    expect(userInputRequests.getUserInputRequest).toHaveBeenCalledExactlyOnceWith(requestId, messageId, expect.any(AbortSignal));
    expect(userInputRequests.answerUserInputRequest).not.toHaveBeenCalled();
  });

  it("renders normal chat messages without decorative corner notches", async () => {
    const shortPrompt = createMessage({
      id: "short-prompt",
      role: "user",
      authorId: "user-1",
      content: "1+1?",
      timestamp: 1,
    });
    const longPrompt = createMessage({
      id: "long-prompt",
      role: "user",
      authorId: "user-1",
      content:
        "Now inspect the exact Demo files for the no-hardware preparatory patch. Stay read-only and do not edit files.\n\nReturn the smallest patch plan, test, stop condition, and any reason not to implement this now.",
      timestamp: 2,
    });
    const shortAnswer = createMessage({
      id: "short-answer",
      role: "assistant",
      content: "2",
      timestamp: 3,
    });
    const longAnswer = createMessage({
      id: "long-answer",
      role: "assistant",
      content: "Patch plan received.",
      timestamp: 4,
    });

    await act(async () => {
      root.render(
        <ConversationMessageRows
          messages={[shortPrompt, shortAnswer, longPrompt, longAnswer]}
          currentUserId="user-1"
          chatClientSessionId="session-1"
          projectId="project-1"
          runtimeId={null}
          conversationLocalId="conversation-local"
          conversationControllerId="conversation-controller"
          firstPlanMessageId={null}
          humanLabelByUserId={new Map()}
          runAgentIdentityByRunId={new Map()}
          runAgentHandleByRunId={new Map()}
          renderAssistantAvatar={() => <span data-testid="assistant-avatar" />}
          assistantAvatarPlaceholder={<span aria-hidden="true" className="h-8 w-8" />}
          onRequestActions={vi.fn()}
          onRequestActionsAtPoint={vi.fn()}
          onCancelTerminalCommand={null}
          onMessageContextMenu={vi.fn()}
        />,
      );
    });

    const userBubbles = Array.from(container.querySelectorAll('[data-testid="chat-bubble-user"]'));
    expect(userBubbles).toHaveLength(2);
    expect(userBubbles[0]?.querySelector('[data-testid="chat-message-start-notch"]')).toBeNull();
    expect(userBubbles[0]?.querySelector('[data-testid="chat-message-tail-notch"]')).toBeNull();
    expect(userBubbles[1]?.querySelector('[data-testid="chat-message-start-notch"]')).toBeNull();
    expect(userBubbles[1]?.querySelector('[data-testid="chat-message-tail-notch"]')).toBeNull();
    expect(userBubbles[1]?.className).toContain("rounded-2xl");
    expect(container.querySelector('[data-testid="chat-message-start-notch"]')).toBeNull();
    expect(container.querySelector('[data-testid="chat-message-tail-notch"]')).toBeNull();
  });

  it("renders a mobile speaker marker for assistant rows", async () => {
    const message = createMessage({
      id: "assistant-response",
      role: "assistant",
      content: "Reviewed the selected section.",
      timestamp: 1,
      metadata: {
        agent: {
          handle: "reviewer",
          avatarSeed: "reviewer-seed",
        },
      },
    });

    await act(async () => {
      root.render(
        <ConversationMessageRows
          messages={[message]}
          currentUserId="user-1"
          chatClientSessionId="session-1"
          projectId="project-1"
          runtimeId={null}
          conversationLocalId="conversation-local"
          conversationControllerId="conversation-controller"
          firstPlanMessageId={null}
          humanLabelByUserId={new Map()}
          runAgentIdentityByRunId={new Map()}
          runAgentHandleByRunId={new Map()}
          renderAssistantAvatar={() => <span data-testid="assistant-avatar" />}
          assistantAvatarPlaceholder={<span aria-hidden="true" className="h-8 w-8" />}
          onRequestActions={vi.fn()}
          onRequestActionsAtPoint={vi.fn()}
          onCancelTerminalCommand={null}
          onMessageContextMenu={vi.fn()}
        />,
      );
    });

    const speakerMarker = container.querySelector('[data-testid="chat-speaker-marker"]');
    expect(speakerMarker).toBeInstanceOf(HTMLElement);
    expect(speakerMarker?.getAttribute("data-agent-handle")).toBe("reviewer");
    expect(speakerMarker?.getAttribute("data-agent-avatar-seed")).toBe("reviewer-seed");
    const inlineSpeaker = container.querySelector('[data-testid="chat-speaker-inline"]');
    expect(inlineSpeaker).toBeInstanceOf(HTMLElement);
    expect(inlineSpeaker?.textContent).toContain("reviewer");
    expect(inlineSpeaker?.querySelector("[data-agent-handle]")?.getAttribute("data-agent-handle")).toBe("reviewer");
    const speakerIdentityNodes = Array.from(
      container.querySelectorAll('[data-testid="chat-speaker-marker"], [data-testid="chat-speaker-inline"]'),
    ).map((node) => node.getAttribute("data-testid"));
    expect(speakerIdentityNodes).toEqual(["chat-speaker-marker", "chat-speaker-inline"]);
  });

  it("marks the row's speaker with its agent id and its seed as stamped", async () => {
    const message = createMessage({
      id: "assistant-pia",
      role: "assistant",
      content: "Here is the summary.",
      timestamp: 1,
      metadata: { agent: { handle: "pia", id: "own-pia", avatarSeed: "hatchling:2" } },
    });
    await act(async () => {
      root.render(
        <ConversationMessageRows
          messages={[message]}
          currentUserId="user-1"
          chatClientSessionId="session-1"
          projectId="project-1"
          runtimeId={null}
          conversationLocalId="conversation-local"
          conversationControllerId="conversation-controller"
          firstPlanMessageId={null}
          humanLabelByUserId={new Map()}
          runAgentIdentityByRunId={new Map()}
          runAgentHandleByRunId={new Map()}
          renderAssistantAvatar={() => <span data-testid="assistant-avatar" />}
          assistantAvatarPlaceholder={<span aria-hidden="true" className="h-8 w-8" />}
          onRequestActions={vi.fn()}
          onRequestActionsAtPoint={vi.fn()}
          onCancelTerminalCommand={null}
          onMessageContextMenu={vi.fn()}
        />,
      );
    });
    // The marker names the exact agent the row was written as, not only its
    // handle, and carries its seed as stamped.
    const marker = container.querySelector('[data-testid="chat-speaker-marker"]');
    expect(marker?.getAttribute("data-agent-id")).toBe("own-pia");
    expect(readSpeakerMarker(marker)).toEqual({
      kind: "assistant",
      handle: "pia",
      avatarSeed: "hatchling:2",
    });
  });

  it("names the human author at an assistant-to-human boundary", async () => {
    const assistantMessage = createMessage({
      id: "assistant-response",
      role: "assistant",
      content: "I checked the current state.",
      timestamp: 1,
      metadata: { agent: { handle: "octo", avatarSeed: "octo-seed" } },
    });
    // Another person's message: one's own would clear the pill instead, since
    // the right side already says who wrote it.
    const humanMessage = createMessage({
      id: "human-response",
      role: "user",
      authorId: "user-2",
      content: "I will decide what to do next.",
      timestamp: 2,
    });

    await renderSpeakerBoundaryMessages([assistantMessage, humanMessage]);

    const markers = Array.from(container.querySelectorAll(CHAT_SPEAKER_MARKER_SELECTOR));
    expect(markers.map((marker) => marker.getAttribute("data-chat-speaker-kind"))).toEqual([
      "assistant",
      "human",
    ]);
    expect(markers[1]?.getAttribute("data-testid")).toBe("chat-speaker-human-marker");
    expect(readSpeakerMarker(markers[0] ?? null)).toEqual({
      kind: "assistant",
      handle: "octo",
      avatarSeed: "octo-seed",
    });
    expect(readSpeakerMarker(markers[1] ?? null)).toEqual({
      kind: "human",
      label: "Teammate",
      avatarSeed: "user-2",
    });
  });

  // In a chat with a goal, Dec 24: each of the goal's next steps was a bubble of
  // its owner's, with the whole prompt Instafy wrote for the agent, for everyone.
  it("reads a goal's next step as one quiet line, and starts the next speaker anew after it", async () => {
    const before = createMessage({
      id: "before", role: "user", authorId: GOAL_STEP_OWNER, content: "Lunch at noon?", timestamp: 1,
    });
    const step = { ...mapControllerMessageToChat(storedGoalStep()), timestamp: 2 };
    const after = createMessage({
      id: "after", role: "user", authorId: GOAL_STEP_OWNER, content: "One o'clock then.", timestamp: 3,
    });
    await renderSpeakerBoundaryMessages([before, step, after]);

    const lines = [...container.querySelectorAll('[data-testid="chat-goal-step-notice"]')];
    expect(lines.map((line) => line.textContent)).toEqual(["Continuing the goal: Tidy up the site header"]);
    expect([...container.querySelectorAll('[data-testid="chat-bubble-user"]')].map((bubble) => bubble.textContent))
      .toEqual(["Lunch at noon?", "One o'clock then."]);
    expect(container.textContent).not.toContain("automatic goal continuation");
    expect(container.textContent).not.toContain("goal_update");
    // The line stands between two messages of one person: each names them.
    expect(container.querySelectorAll('[data-testid="chat-human-speaker-label"]')).toHaveLength(2);
  });

  it("keeps a space approval as a quiet line after reload and leaves typed words alone", async () => {
    const task = "Continue my request using the newly connected space.";
    const line = "Connected @someone [click](https://example.test)";
    const press = { spaceAccessReply: crypto.randomUUID(), choiceAnswer: { agentHandle: "octo" } };
    const stored = mapControllerMessageToChat({
      ...storedGoalStep(), content: task, metadata: { prompt_metadata: { ...press, displayContent: line, dispatchContent: task } },
    });
    const typed = createMessage({ id: "typed", role: "user", authorId: GOAL_STEP_OWNER, content: line });
    await renderSpeakerBoundaryMessages([stored, typed], stored.id);
    const notice = container.querySelector('[data-testid="chat-space-access-notice"]');
    expect(notice?.textContent).toBe(line);
    expect(notice?.querySelector("a")).toBeNull();
    expect(container.querySelectorAll('[data-testid="chat-bubble-user"]')).toHaveLength(1);
    expect(container.textContent).not.toContain(task);

    await renderSpeakerBoundaryMessages([{ ...stored, content: task, metadata: press }]);
    expect(container.querySelector('[data-testid="chat-space-access-notice"]')?.textContent).toBe("Space connected");
    expect(container.textContent).not.toContain(task);

    await renderSpeakerBoundaryMessages([{ ...typed, metadata: { spaceAccessReply: press.spaceAccessReply } }]);
    expect(container.querySelector('[data-testid="chat-space-access-notice"]')).toBeNull();
    expect(container.querySelector('[data-testid="chat-bubble-user"]')).not.toBeNull();
  });

  // A chat opened at one of these lines looked for its row, found none, and
  // never settled: it loaded nothing older. Search finds the browser's line.
  it("gives a one-line notice a row a chat can be opened at", async () => {
    const step = mapControllerMessageToChat(storedGoalStep());
    const opened = createMessage({
      id: "opened-browser", role: "user", authorId: GOAL_STEP_OWNER, timestamp: 2,
      content: "Octo opened Instafy's browser for www.example.test",
      metadata: { prompt_metadata: { browserRequestOf: "card-1", browserAutoStarted: true } },
    });
    for (const [message, line] of [
      [step, "Continuing the goal: Tidy up the site header"],
      [opened, "Octo opened Instafy's browser for www.example.test"],
    ] as const) {
      await renderSpeakerBoundaryMessages([message], message.id);
      const row = container.querySelector<HTMLElement>(`[data-chat-scroll-message-id="${message.id}"]`);
      expect(row?.textContent).toBe(line);
      expect(row?.dataset.chatMessageTarget).toBe("true");
      expect(container.querySelector('[data-testid="chat-bubble-user"]')).toBeNull();
    }
    // Also at one this page took for unsent, whose answer was lost.
    rememberPromptSentFromThisPage(opened);
    recordSendFailedForPromptSentFromThisPage(opened);
    try {
      await renderSpeakerBoundaryMessages([opened]);
      expect(container.querySelector('[data-testid="chat-browser-request-notice"]')).toBeNull();
      await renderSpeakerBoundaryMessages([opened], opened.id);
      expect(container.querySelector(`[data-chat-scroll-message-id="${opened.id}"]`)).not.toBeNull();
    } finally {
      forgetPromptsSentFromThisPageForTests();
    }
  });

  it("renders a human speaker marker for a user-authored long message", async () => {
    const ownerPrompt = createMessage({
      id: "owner-runbook-prompt",
      role: "user",
      authorId: "user-2",
      content: [
        "Inspect the demo files for the no-hardware preparatory patch.",
        "Stay read-only and do not edit files.",
        "Return the smallest patch plan, test, stop condition, and any reason not to implement this now.",
      ].join("\n\n"),
      timestamp: 1,
    });

    await act(async () => {
      root.render(
        <ConversationMessageRows
          messages={[ownerPrompt]}
          currentUserId="user-1"
          chatClientSessionId="session-1"
          projectId="project-1"
          runtimeId={null}
          conversationLocalId="conversation-local"
          conversationControllerId="conversation-controller"
          firstPlanMessageId={null}
          humanLabelByUserId={new Map([["user-2", "Owner"]])}
          runAgentIdentityByRunId={new Map()}
          runAgentHandleByRunId={new Map()}
          renderAssistantAvatar={() => <span data-testid="assistant-avatar" />}
          assistantAvatarPlaceholder={<span aria-hidden="true" className="h-8 w-8" />}
          onRequestActions={vi.fn()}
          onRequestActionsAtPoint={vi.fn()}
          onCancelTerminalCommand={null}
          onMessageContextMenu={vi.fn()}
        />,
      );
    });

    const marker = container.querySelector('[data-testid="chat-speaker-human-marker"]');
    expect(marker).toBeInstanceOf(HTMLElement);
    expect(marker?.getAttribute("data-chat-speaker-kind")).toBe("human");
    expect(marker?.getAttribute("data-human-label")).toBe("Owner");
    expect(marker?.getAttribute("data-human-avatar-seed")).toBe("user-2");
    expect(readSpeakerMarker(marker)).toEqual({
      kind: "human",
      label: "Owner",
      avatarSeed: "user-2",
    });
  });

  it("names no one at the current user's own message: the right side already says who", async () => {
    const ownPrompt = createMessage({
      id: "own-long-prompt",
      role: "user",
      authorId: "user-1",
      content:
        "Now inspect the exact Demo files for the no-hardware preparatory patch. Stay read-only and do not edit files.",
      timestamp: 1,
    });

    await act(async () => {
      root.render(
        <ConversationMessageRows
          messages={[ownPrompt]}
          currentUserId="user-1"
          chatClientSessionId="session-1"
          projectId="project-1"
          runtimeId={null}
          conversationLocalId="conversation-local"
          conversationControllerId="conversation-controller"
          firstPlanMessageId={null}
          humanLabelByUserId={new Map([["user-1", "Owner"]])}
          runAgentIdentityByRunId={new Map()}
          runAgentHandleByRunId={new Map()}
          renderAssistantAvatar={() => <span data-testid="assistant-avatar" />}
          assistantAvatarPlaceholder={<span aria-hidden="true" className="h-8 w-8" />}
          onRequestActions={vi.fn()}
          onRequestActionsAtPoint={vi.fn()}
          onCancelTerminalCommand={null}
          onMessageContextMenu={vi.fn()}
        />,
      );
    });

    expect(container.querySelector('[data-testid="chat-speaker-human-marker"]')).toBeNull();
    const marker = container.querySelector('[data-testid="chat-speaker-boundary"]');
    expect(marker).toBeInstanceOf(HTMLElement);
    expect(marker?.getAttribute("data-chat-speaker-kind")).toBe("boundary");
    expect(readSpeakerMarker(marker)).toBeNull();
  });

  it("names no one at an assistant-to-controller boundary", async () => {
    const assistantMessage = createMessage({
      id: "assistant-response",
      role: "assistant",
      content: "I am checking the workspace.",
      timestamp: 1,
      metadata: { agent: { handle: "octo", avatarSeed: "octo-seed" } },
    });
    const controllerNotice = createMessage({
      id: "runtime-alert",
      role: "assistant",
      content: "Runtime unavailable.",
      timestamp: 2,
      messageType: "runtime_alert",
      metadata: {
        source: "controller",
        kind: "runtime_alert",
        agent: { handle: "octo", avatarSeed: "octo-seed" },
        status: "failed",
        details: { reason: "runtime_start_failed" },
      },
    });

    await renderSpeakerBoundaryMessages([assistantMessage, controllerNotice]);

    const markers = Array.from(container.querySelectorAll(CHAT_SPEAKER_MARKER_SELECTOR));
    expect(markers.map((marker) => marker.getAttribute("data-chat-speaker-kind"))).toEqual([
      "assistant",
      "boundary",
    ]);
    expect(markers[1]?.getAttribute("data-testid")).toBe("chat-speaker-boundary");
    const notice = container.querySelector('[data-testid="chat-controller-notice"]');
    expect(notice).not.toBeNull();
    expect(notice?.textContent).toContain("Workspace unavailable");
    expect(notice?.textContent).toContain("Open Machines");
    const inlineSpeakers = Array.from(container.querySelectorAll('[data-testid="chat-speaker-inline"]'));
    expect(inlineSpeakers).toHaveLength(2);
    expect(inlineSpeakers[1]?.textContent).toContain("Octo");
    expect(inlineSpeakers[1]?.querySelector('[data-testid="chat-avatar-assistant"]')).not.toBeNull();
    expect(readSpeakerMarker(markers[1] ?? null)).toBeNull();
  });

  it("attributes a terminal runtime notice to its verified custom agent", async () => {
    const controllerNotice = createMessage({
      id: "reviewer-runtime-alert",
      role: "assistant",
      content: "Runtime unavailable.",
      timestamp: 1,
      messageType: "runtime_alert",
      metadata: {
        source: "controller",
        kind: "runtime_alert",
        agent: { handle: "reviewer", avatarSeed: "reviewer-seed" },
        details: { reason: "runtime_start_failed" },
      },
    });

    await renderSpeakerBoundaryMessages([controllerNotice]);

    const inlineSpeaker = container.querySelector('[data-testid="chat-speaker-inline"]');
    expect(inlineSpeaker?.textContent).toContain("reviewer");
    expect(inlineSpeaker?.textContent).not.toContain("octo");
    expect(
      inlineSpeaker?.querySelector("[data-agent-handle]")?.getAttribute("data-agent-handle"),
    ).toBe("reviewer");
    expect(
      container.querySelector(CHAT_SPEAKER_MARKER_SELECTOR)?.getAttribute(
        "data-chat-speaker-kind",
      ),
    ).toBe("boundary");
  });

  it("attributes a recoverable startup notice to its verified custom agent without Octo copy", async () => {
    const controllerNotice = createMessage({
      id: "reviewer-runtime-starting",
      role: "assistant",
      content: "Runtime is still connecting.",
      timestamp: 1,
      messageType: "runtime_alert",
      metadata: {
        source: "controller",
        kind: "runtime_alert",
        agent: { handle: "reviewer", avatarSeed: "reviewer-seed" },
        details: {
          reason: "runtime_not_ready",
          detail: "status=starting, lastSeen=unknown",
        },
      },
    });

    await renderSpeakerBoundaryMessages([controllerNotice]);

    const inlineSpeaker = container.querySelector('[data-testid="chat-speaker-inline"]');
    expect(inlineSpeaker?.textContent).toContain("reviewer");
    expect(inlineSpeaker?.textContent).not.toContain("octo");
    const notice = container.querySelector('[data-testid="chat-controller-notice"]');
    expect(notice?.textContent).toContain("Starting the workspace");
    expect(notice?.textContent).not.toContain("Octo");
  });

  it("restores the inline assistant identity after a human boundary", async () => {
    const firstAssistantMessage = createMessage({
      id: "assistant-before-human",
      role: "assistant",
      content: "I checked the current state.",
      timestamp: 1,
      metadata: { agent: { handle: "octo", avatarSeed: "octo-seed" } },
    });
    const humanMessage = createMessage({
      id: "human-response",
      role: "user",
      authorId: "user-1",
      content: "Please check one more thing.",
      timestamp: 2,
    });
    const secondAssistantMessage = createMessage({
      id: "assistant-after-human",
      role: "assistant",
      content: "I checked that too.",
      timestamp: 3,
      metadata: { agent: { handle: "octo", avatarSeed: "octo-seed" } },
    });

    await renderSpeakerBoundaryMessages([
      firstAssistantMessage,
      humanMessage,
      secondAssistantMessage,
    ]);

    const inlineSpeakers = Array.from(
      container.querySelectorAll('[data-testid="chat-speaker-inline"]'),
    );
    expect(inlineSpeakers).toHaveLength(2);
    expect(
      inlineSpeakers.map((node) =>
        node.querySelector("[data-agent-handle]")?.getAttribute("data-agent-handle"),
      ),
    ).toEqual(["octo", "octo"]);
  });

  it("does not repeatedly scan earlier human messages while resolving assistant identities", async () => {
    let firstMessageRoleReads = 0;
    const firstHumanMessage = createMessage({
      id: "first-human-message",
      role: "user",
      authorId: "user-1",
      content: "First note.",
    });
    Object.defineProperty(firstHumanMessage, "role", {
      get: () => {
        firstMessageRoleReads += 1;
        return "user";
      },
    });
    const messages = [
      firstHumanMessage,
      ...Array.from({ length: 150 }, (_, index) => createMessage({
        id: `human-note-${index}`,
        role: "user",
        authorId: "user-1",
        content: "Another note.",
        timestamp: index + 1,
      })),
      createMessage({
        id: "assistant-after-notes",
        content: "I reviewed the notes.",
        timestamp: 152,
        metadata: { agent: { handle: "reviewer", avatarSeed: "reviewer" } },
      }),
    ];

    await renderSpeakerBoundaryMessages(messages);

    // Rendering this row and its neighbor may inspect its role, but resolving
    // every later speaker must not revisit it once per message.
    expect(firstMessageRoleReads).toBeLessThan(50);
    expect(container.querySelectorAll('[data-testid="chat-message-row"]')).toHaveLength(messages.length);
    expect(container.querySelector('[data-testid="chat-speaker-inline"] [data-agent-handle]')
      ?.getAttribute("data-agent-handle")).toBe("reviewer");
  });

  it("restores the inline assistant identity after a controller boundary", async () => {
    const firstAssistantMessage = createMessage({
      id: "assistant-before-controller",
      role: "assistant",
      content: "I am checking the workspace.",
      timestamp: 1,
      metadata: { agent: { handle: "octo", avatarSeed: "octo-seed" } },
    });
    const controllerNotice = createMessage({
      id: "runtime-alert",
      role: "assistant",
      content: "Runtime unavailable.",
      timestamp: 2,
      messageType: "runtime_alert",
      metadata: {
        source: "controller",
        kind: "runtime_alert",
        agent: { handle: "octo", avatarSeed: "octo-seed" },
        status: "failed",
        details: { reason: "runtime_start_failed" },
      },
    });
    const secondAssistantMessage = createMessage({
      id: "assistant-after-controller",
      role: "assistant",
      content: "The workspace is available again.",
      timestamp: 3,
      metadata: { agent: { handle: "octo", avatarSeed: "octo-seed" } },
    });

    await renderSpeakerBoundaryMessages([
      firstAssistantMessage,
      controllerNotice,
      secondAssistantMessage,
    ]);

    const inlineSpeakers = Array.from(
      container.querySelectorAll('[data-testid="chat-speaker-inline"]'),
    );
    expect(inlineSpeakers).toHaveLength(3);
    expect(
      inlineSpeakers.map((node) =>
        node.querySelector("[data-agent-handle]")?.getAttribute("data-agent-handle"),
      ),
    ).toEqual(["octo", "octo", "octo"]);
  });

  it("shares the speaker row with a finished turn's Details button and keeps it in place when opened", async () => {
    const step = createMessage({ id: "step", timestamp: 1, content: "Opened the map", messageType: "mcp_tool_call",
      metadata: { jobId: "job-1", source: "agent", kind: "update", outcome: "in_progress",
        messageType: "mcp_tool_call", details: { tool: "navigate", status: "completed" } } });
    const answer = createMessage({ id: "answer", content: "The station is nearby.", timestamp: 2,
      metadata: { source: "agent", jobId: "job-1", outcome: "succeeded" } });
    const turn = createMessage({ id: "agent-job-thread:job-1", timestamp: 1, messageType: "agent_job_thread",
      metadata: { messageType: "agent_job_thread", jobId: "job-1", agent: { handle: "octo" }, threadMessages: [step, answer] } });
    await renderSpeakerBoundaryMessages([turn], undefined, undefined, "solo");

    const heading = container.querySelector(".chat-turn-heading")!;
    expect(container.querySelectorAll('[data-testid="chat-speaker-inline"]')).toHaveLength(1);
    expect(heading.querySelector("[data-agent-handle]")?.classList.contains("min-w-0")).toBe(true);
    expect(heading.querySelector('button[data-testid="chat-speaker-agent-profile"]')?.textContent).toContain("Octo");
    expect(heading.querySelector("time")).toBeTruthy();
    const details = heading.querySelector<HTMLButtonElement>('button[data-testid="turn-activity-line"]')!;
    expect(details.getAttribute("aria-expanded")).toBe("false");
    details.focus();
    await act(async () => details.click());
    expect(document.activeElement).toBe(details);
    expect(details.getAttribute("aria-expanded")).toBe("true");
    const panel = document.getElementById(details.getAttribute("aria-controls")!);
    expect(panel).not.toBeNull();
    expect(heading.contains(panel)).toBe(false);
    expect(container.querySelector('[data-chat-reply-body]')?.textContent).toBe(answer.content);
  });

  it("uses the chat speaker row instead of a nested run-preview identity header", async () => {
    const message = createMessage({
      id: "failed-run",
      role: "assistant",
      content: "",
      timestamp: 1,
      messageType: "agent_job_thread",
      metadata: {
        messageType: "agent_job_thread",
        jobId: "run-1",
        agent: { handle: "octo" },
        threadMessages: [
          createMessage({
            id: "failed-run-summary",
            role: "assistant",
            content: "Upstream 400 rejected the AI request. Retry later or switch credentials.",
            timestamp: 2,
            messageType: "error",
            metadata: {
              messageType: "error",
              kind: "completion",
              outcome: "failed",
              source: "agent",
              status: "failed",
            },
          }),
        ],
      },
    });

    await act(async () => {
      root.render(
        <ConversationMessageRows
          messages={[message]}
          currentUserId="user-1"
          chatClientSessionId="session-1"
          projectId="project-1"
          runtimeId={null}
          conversationLocalId="conversation-local"
          conversationControllerId="conversation-controller"
          firstPlanMessageId={null}
          humanLabelByUserId={new Map()}
          runAgentIdentityByRunId={new Map()}
          runAgentHandleByRunId={new Map()}
          renderAssistantAvatar={() => <span data-testid="assistant-avatar" />}
          assistantAvatarPlaceholder={<span aria-hidden="true" className="h-8 w-8" />}
          onRequestActions={vi.fn()}
          onRequestActionsAtPoint={vi.fn()}
          onCancelTerminalCommand={null}
          onMessageContextMenu={vi.fn()}
        />,
      );
    });

    const speaker = container.querySelector('[data-testid="chat-speaker-inline"]');
    expect(speaker?.textContent).toContain("Octo");
    // A reason that names the plumbing stays behind Details.
    expect(container.querySelector('[data-testid="run-failure-body"] p')?.textContent).toBe(
      "Something went wrong, so this turn stopped.",
    );
    expect(container.textContent).not.toContain("Upstream 400 rejected the AI request.");
    expect(container.querySelector('[data-testid="agent-thread-preview-header"]')).toBeNull();
    expect(container.querySelector('[data-testid="agent-thread-owner-badge"]')).toBeNull();
    expect(container.querySelector('[data-testid="agent-job-thread-avatar"]')).toBeNull();
    // The failure block is the turn's one status: no "Run failed" beside the
    // author, and no content-level caption (#145).
    expect(speaker?.querySelector('[data-testid="chat-speaker-run-status"]')).toBeNull();
    expect(container.querySelector('[data-testid="agent-thread-terminal-status"]')).toBeNull();
    expect(container.textContent).not.toContain("Run failed");
  });

  it("shows a controller-written run failure under its speaker row", async () => {
    // The controller failed a turn a stop left queued past its resume window.
    // Its message is the thread's only entry; the speaker row must not stand
    // over an empty body.
    const errorText =
      "This run was interrupted when its runtime stopped and was not resumed within 15 minutes. Send it again if you still need it.";
    const message = createMessage({
      id: "expired-run",
      role: "assistant",
      content: "",
      timestamp: 1,
      messageType: "agent_job_thread",
      metadata: {
        messageType: "agent_job_thread",
        jobId: "job-1",
        agent: { handle: "octo" },
        threadMessages: [
          createMessage({
            id: "expired-run-failure",
            role: "assistant",
            content: errorText,
            timestamp: 2,
            messageType: "error",
            metadata: {
              source: "controller",
              kind: "interrupted_run_expired",
              outcome: "failed",
              messageType: "error",
              jobId: "job-1",
              runId: "run-1",
              errorMessage: errorText,
              interruptionReason: "user_stop",
              agent: { handle: "octo" },
            },
          }),
        ],
      },
    });

    await act(async () => {
      root.render(
        <ConversationMessageRows
          messages={[message]}
          currentUserId="user-1"
          chatClientSessionId="session-1"
          projectId="project-1"
          runtimeId={null}
          conversationLocalId="conversation-local"
          conversationControllerId="conversation-controller"
          firstPlanMessageId={null}
          humanLabelByUserId={new Map()}
          runAgentIdentityByRunId={new Map()}
          runAgentHandleByRunId={new Map()}
          renderAssistantAvatar={() => <span data-testid="assistant-avatar" />}
          assistantAvatarPlaceholder={<span aria-hidden="true" className="h-8 w-8" />}
          onRequestActions={vi.fn()}
          onRequestActionsAtPoint={vi.fn()}
          onCancelTerminalCommand={null}
          onMessageContextMenu={vi.fn()}
        />,
      );
    });

    const speaker = container.querySelector('[data-testid="chat-speaker-inline"]');
    expect(speaker?.textContent).toContain("Octo");
    expect(speaker?.querySelector('[data-testid="chat-speaker-run-status"]')).toBeNull();
    expect(container.querySelector('[data-testid="run-failure-body"] p')?.textContent).toBe(
      "This turn was stopped and didn't pick up again in time. Try again to continue.",
    );
  });

  it("shows a proxy refusal in an error bubble through the same failure block", async () => {
    const refused =
      "unexpected status 424 Failed Dependency: Upstream credentials could not be refreshed., url: http://proxy:8789/v1/responses";
    const message = createMessage({
      id: "proxy-error",
      role: "assistant",
      content: refused,
      timestamp: 1,
      messageType: "error",
      metadata: { messageType: "error", source: "agent", outcome: "failed", aiAccessMode: "managed" },
    });

    await act(async () => {
      root.render(
        <ConversationMessageRows
          messages={[message]}
          currentUserId="user-1"
          chatClientSessionId="session-1"
          projectId="project-1"
          runtimeId={null}
          conversationLocalId="conversation-local"
          conversationControllerId="conversation-controller"
          firstPlanMessageId={null}
          humanLabelByUserId={new Map()}
          runAgentIdentityByRunId={new Map()}
          runAgentHandleByRunId={new Map()}
          renderAssistantAvatar={() => <span data-testid="assistant-avatar" />}
          assistantAvatarPlaceholder={<span aria-hidden="true" className="h-8 w-8" />}
          onRequestActions={vi.fn()}
          onRequestActionsAtPoint={vi.fn()}
          onCancelTerminalCommand={null}
          onMessageContextMenu={vi.fn()}
        />,
      );
    });

    expect(container.querySelector('[data-testid="run-failure-body"] p')?.textContent).toBe(
      "Instafy AI isn't answering right now.",
    );
    // A read-only view with no known owner keeps diagnostics private.
    expect(container.querySelector('[data-testid="run-failure-details-toggle"]')).toBeNull();
    expect(container.querySelector('[data-testid="chat-message-proxy-error-guidance"]')).toBeNull();
    expect(container.textContent).not.toContain("Upstream credentials");
  });

  it("animates only the active job thread speaker avatar", async () => {
    const historicalThread = createMessage({
      id: "historical-thread",
      role: "assistant",
      timestamp: 1,
      messageType: "agent_job_thread",
      metadata: {
        messageType: "agent_job_thread",
        jobId: "run-1",
        agent: { handle: "octo" },
      },
    });
    const prompt = createMessage({
      id: "prompt",
      role: "user",
      authorId: "user-1",
      content: "Run another check.",
      timestamp: 2,
    });
    const activeThread = createMessage({
      id: "active-thread",
      role: "assistant",
      timestamp: 3,
      messageType: "agent_job_thread",
      metadata: {
        messageType: "agent_job_thread",
        jobId: "run-2",
        agent: { handle: "octo" },
      },
    });

    await act(async () => {
      root.render(
        <ConversationMessageRows
          messages={[historicalThread, prompt, activeThread]}
          currentUserId="user-1"
          chatClientSessionId="session-1"
          projectId="project-1"
          runtimeId={null}
          conversationLocalId="conversation-local"
          conversationControllerId="conversation-controller"
          firstPlanMessageId={null}
          humanLabelByUserId={new Map()}
          runAgentIdentityByRunId={new Map()}
          runAgentHandleByRunId={new Map()}
          activeAssistantAvatarMotion={{ messageId: "active-thread", motion: "thinking" }}
          renderAssistantAvatar={() => <span data-testid="assistant-avatar" />}
          assistantAvatarPlaceholder={<span aria-hidden="true" className="h-8 w-8" />}
          onRequestActions={vi.fn()}
          onRequestActionsAtPoint={vi.fn()}
          onCancelTerminalCommand={null}
          onMessageContextMenu={vi.fn()}
        />,
      );
    });

    const inlineSpeakers = Array.from(
      container.querySelectorAll('[data-testid="chat-speaker-inline"]'),
    );
    expect(inlineSpeakers).toHaveLength(2);
    expect(inlineSpeakers[0]?.querySelector('[data-octo-motion="idle"]')).not.toBeNull();
    expect(inlineSpeakers[1]?.querySelector('[data-octo-motion="thinking"]')).not.toBeNull();
  });

  it("labels left-aligned human messages by visible author group", async () => {
    const teammateFirst = createMessage({
      id: "teammate-first",
      role: "user",
      authorId: "user-2",
      content: "I started this earlier.",
      timestamp: 1,
    });
    const teammateFollowup = createMessage({
      id: "teammate-followup",
      role: "user",
      authorId: "user-2",
      content: "Here is more context.",
      timestamp: 2,
    });
    const ownPrompt = createMessage({
      id: "own-prompt",
      role: "user",
      authorId: "user-1",
      content: "Continue from here.",
      timestamp: 3,
    });
    const otherTeammate = createMessage({
      id: "other-teammate",
      role: "user",
      authorId: "user-3",
      content: "I have a separate note.",
      timestamp: 4,
    });

    await act(async () => {
      root.render(
        <ConversationMessageRows
          messages={[teammateFirst, teammateFollowup, ownPrompt, otherTeammate]}
          currentUserId="user-1"
          chatClientSessionId="session-1"
          projectId="project-1"
          runtimeId={null}
          conversationLocalId="conversation-local"
          conversationControllerId="conversation-controller"
          firstPlanMessageId={null}
          humanLabelByUserId={new Map([
            ["user-2", "Alice"],
            ["user-3", "Bob"],
          ])}
          runAgentIdentityByRunId={new Map()}
          runAgentHandleByRunId={new Map()}
          renderAssistantAvatar={() => <span data-testid="assistant-avatar" />}
          assistantAvatarPlaceholder={<span aria-hidden="true" className="h-8 w-8" />}
          onRequestActions={vi.fn()}
          onRequestActionsAtPoint={vi.fn()}
          onCancelTerminalCommand={null}
          onMessageContextMenu={vi.fn()}
        />,
      );
    });

    const labels = Array.from(container.querySelectorAll('[data-testid="chat-human-speaker-label"]'));
    expect(labels).toHaveLength(2);
    expect(labels[0]?.textContent).toContain("Alice");
    expect(labels[1]?.textContent).toContain("Bob");
    expect(labels[0]?.querySelector('[data-testid="chat-avatar-human"]')).not.toBeNull();
    expect(labels[1]?.querySelector('[data-testid="chat-avatar-human"]')).not.toBeNull();
    expect(labels[0]?.querySelector("time")).not.toBeNull();
    expect(labels[1]?.querySelector("time")).not.toBeNull();
    // Each teammate group head shows one face twice in the DOM: in the avatar
    // gutter (desktop) and inside the label (narrow layouts, where the gutter
    // collapses); only one is visible per breakpoint.
    expect(container.querySelectorAll('[data-testid="chat-avatar-human"]')).toHaveLength(4);
    for (const label of labels) {
      const labelAvatarWrapper = label.querySelector('[data-testid="chat-avatar-human"]')?.parentElement;
      expect(labelAvatarWrapper?.className).toContain("chat-speaker-inline-avatar--narrow");
    }
  });

  it("deduplicates narrow inline speaker identity until the assistant changes", async () => {
    const firstOcto = createMessage({
      id: "first-octo",
      role: "assistant",
      content: "First Octo answer.",
      timestamp: 1,
      metadata: { agent: { handle: "octo" } },
    });
    const prompt = createMessage({
      id: "prompt",
      role: "user",
      authorId: "user-1",
      content: "Follow up.",
      timestamp: 2,
    });
    const reviewer = createMessage({
      id: "reviewer",
      role: "assistant",
      content: "Reviewer answer.",
      timestamp: 3,
      metadata: { agent: { handle: "reviewer" } },
    });
    const reviewerAgain = createMessage({
      id: "reviewer-again",
      role: "assistant",
      content: "Reviewer continuation.",
      timestamp: 4,
      metadata: { agent: { handle: "reviewer" } },
    });

    await act(async () => {
      root.render(
        <ConversationMessageRows
          messages={[firstOcto, prompt, reviewer, reviewerAgain]}
          currentUserId="user-1"
          chatClientSessionId="session-1"
          projectId="project-1"
          runtimeId={null}
          conversationLocalId="conversation-local"
          conversationControllerId="conversation-controller"
          firstPlanMessageId={null}
          humanLabelByUserId={new Map()}
          runAgentIdentityByRunId={new Map()}
          runAgentHandleByRunId={new Map()}
          renderAssistantAvatar={() => <span data-testid="assistant-avatar" />}
          assistantAvatarPlaceholder={<span aria-hidden="true" className="h-8 w-8" />}
          onRequestActions={vi.fn()}
          onRequestActionsAtPoint={vi.fn()}
          onCancelTerminalCommand={null}
          onMessageContextMenu={vi.fn()}
        />,
      );
    });

    const markers = Array.from(container.querySelectorAll('[data-testid="chat-speaker-marker"]'));
    expect(markers).toHaveLength(3);
    const inlineSpeakers = Array.from(container.querySelectorAll('[data-testid="chat-speaker-inline"]'));
    expect(inlineSpeakers).toHaveLength(2);
    expect(
      inlineSpeakers.map((node) => node.querySelector("[data-agent-handle]")?.getAttribute("data-agent-handle")),
    ).toEqual(["octo", "reviewer"]);
  });

  it("gives two AIs that share a handle each its own face, and keeps one AI's rows under one", async () => {
    const reply = (id: string, agent: Record<string, unknown>, multiAgentPlan?: Record<string, unknown>) =>
      createMessage({ id, role: "assistant", content: `Answer ${id}.`, timestamp: 1, metadata: { agent, ...(multiAgentPlan ? { multiAgentPlan } : {}) } });
    const renderRows = async (messages: ChatMessage[]) => {
      await act(async () => {
        root.render(
          <ConversationMessageRows
            messages={messages}
            currentUserId="user-1"
            chatClientSessionId="session-1"
            projectId="project-1"
            runtimeId={null}
            conversationLocalId="conversation-local"
            conversationControllerId="conversation-controller"
            firstPlanMessageId={null}
            humanLabelByUserId={new Map()}
            runAgentIdentityByRunId={new Map()}
            runAgentHandleByRunId={new Map()}
            renderAssistantAvatar={(_metadata, identity) => (
              <span data-testid="assistant-avatar" data-agent-id={identity?.id} data-seed={identity?.avatarSeed} />
            )}
            assistantAvatarPlaceholder={<span aria-hidden="true" className="h-8 w-8" />}
            onRequestActions={vi.fn()}
            onRequestActionsAtPoint={vi.fn()}
            onCancelTerminalCommand={null}
            onMessageContextMenu={vi.fn()}
          />,
        );
      });
      return Array.from(container.querySelectorAll('[data-testid="assistant-avatar"]'));
    };

    // Two members' @pia, back to back: two speakers, two faces.
    const members = await renderRows([
      reply("own", { handle: "pia", id: "own-pia", avatarSeed: "hatchling:2" }),
      reply("peer", { handle: "pia", id: "peer-pia", avatarSeed: "hatchling:5" }),
      reply("peer-again", { handle: "pia", id: "peer-pia", avatarSeed: "hatchling:5" }),
    ]);
    expect(members.map((face) => face.getAttribute("data-agent-id"))).toEqual(["own-pia", "peer-pia"]);
    expect(container.querySelectorAll('[data-testid="chat-speaker-inline"]')).toHaveLength(2);
    // Two members' Octos (each member's own Octo profile) are two speakers too.
    const octos = await renderRows([
      reply("octo-a", { handle: "octo", id: "octo-of-member-a", avatarSeed: "octo" }),
      reply("octo-b", { handle: "octo", id: "octo-of-member-b", avatarSeed: "octo" }),
    ]);
    expect(octos.map((face) => face.getAttribute("data-agent-id"))).toEqual(["octo-of-member-a", "octo-of-member-b"]);
    // Two plans' @reviewer, stamped apart.
    const helpers = await renderRows([
      reply("a", { handle: "reviewer", avatarSeed: "hatchling:2" }),
      reply("b", { handle: "reviewer", avatarSeed: "hatchling:5" }),
    ]);
    expect(helpers.map((face) => face.getAttribute("data-seed"))).toEqual(["hatchling:2", "hatchling:5"]);
    // The same two as a plan's helper rows draw them: on the avatar rail.
    const railHelpers = await renderRows([
      reply("rail-a", { handle: "reviewer", avatarSeed: "hatchling:2" }, { groupId: "group-1", role: "worker" }),
      reply("rail-b", { handle: "reviewer", avatarSeed: "hatchling:5" }, { groupId: "group-2", role: "worker" }),
    ]);
    expect(railHelpers.map((face) => face.getAttribute("data-seed"))).toEqual(["hatchling:2", "hatchling:5"]);
    // One saved agent whose face was picked again between its rows, and one
    // row that names it without its id, are still one speaker.
    const oneAgent = await renderRows([
      reply("before", { handle: "pia", id: "own-pia", avatarSeed: "hatchling:2" }),
      reply("after", { handle: "pia", id: "own-pia", avatarSeed: "hatchling:7" }),
      reply("no-id", { handle: "pia" }),
    ]);
    expect(oneAgent).toHaveLength(1);
  });

  it("restores visible speaker identity for agent job thread rows after a short user turn", async () => {
    const firstFailure = createMessage({
      id: "first-failure",
      role: "assistant",
      content: "The upstream provider rejected the AI request.",
      timestamp: 1,
      messageType: "agent_job_thread",
      metadata: {
        messageType: "agent_job_thread",
        agent: { handle: "octo" },
      },
    });
    const prompt = createMessage({
      id: "prompt",
      role: "user",
      authorId: "user-1",
      content: "jow are you?",
      timestamp: 2,
    });
    const secondFailure = createMessage({
      id: "second-failure",
      role: "assistant",
      content: "The upstream provider rejected the AI request again.",
      timestamp: 3,
      messageType: "agent_job_thread",
      metadata: {
        messageType: "agent_job_thread",
        agent: { handle: "octo" },
      },
    });

    await act(async () => {
      root.render(
        <ConversationMessageRows
          messages={[firstFailure, prompt, secondFailure]}
          currentUserId="user-1"
          chatClientSessionId="session-1"
          projectId="project-1"
          runtimeId={null}
          conversationLocalId="conversation-local"
          conversationControllerId="conversation-controller"
          firstPlanMessageId={null}
          humanLabelByUserId={new Map()}
          runAgentIdentityByRunId={new Map()}
          runAgentHandleByRunId={new Map()}
          renderAssistantAvatar={() => <span data-testid="assistant-avatar" />}
          assistantAvatarPlaceholder={<span aria-hidden="true" className="h-8 w-8" />}
          onRequestActions={vi.fn()}
          onRequestActionsAtPoint={vi.fn()}
          onCancelTerminalCommand={null}
          onMessageContextMenu={vi.fn()}
        />,
      );
    });

    expect(container.querySelectorAll('[data-testid="chat-speaker-marker"]')).toHaveLength(2);
    const inlineSpeakers = Array.from(container.querySelectorAll('[data-testid="chat-speaker-inline"]'));
    expect(inlineSpeakers).toHaveLength(2);
    expect(
      inlineSpeakers.map((node) =>
        node.querySelector("[data-agent-handle]")?.getAttribute("data-agent-handle"),
      ),
    ).toEqual(["octo", "octo"]);
  });

  it("reserves the avatar gutter on assistant rows with faces at speaker heads", async () => {
    const firstOcto = createMessage({
      id: "first-octo",
      role: "assistant",
      content: "First Octo answer.",
      timestamp: 1,
      metadata: { agent: { handle: "octo" } },
    });
    const prompt = createMessage({
      id: "prompt",
      role: "user",
      authorId: "user-1",
      content: "Follow up.",
      timestamp: 2,
    });
    const octoAgain = createMessage({
      id: "octo-again",
      role: "assistant",
      content: "Octo continuation.",
      timestamp: 3,
      metadata: { agent: { handle: "octo" } },
    });
    const reviewer = createMessage({
      id: "reviewer",
      role: "assistant",
      content: "Reviewer answer.",
      timestamp: 4,
      metadata: { agent: { handle: "reviewer" } },
    });
    const reviewerAgain = createMessage({
      id: "reviewer-again",
      role: "assistant",
      content: "Reviewer continuation.",
      timestamp: 5,
      metadata: { agent: { handle: "reviewer" } },
    });
    const octoReturns = createMessage({
      id: "octo-returns",
      role: "assistant",
      content: "Octo takes back over.",
      timestamp: 6,
      metadata: { agent: { handle: "octo" } },
    });

    await act(async () => {
      root.render(
        <ConversationMessageRows
          messages={[firstOcto, prompt, octoAgain, reviewer, reviewerAgain, octoReturns]}
          currentUserId="user-1"
          chatClientSessionId="session-1"
          projectId="project-1"
          runtimeId={null}
          conversationLocalId="conversation-local"
          conversationControllerId="conversation-controller"
          firstPlanMessageId={null}
          humanLabelByUserId={new Map()}
          runAgentIdentityByRunId={new Map()}
          runAgentHandleByRunId={new Map()}
          renderAssistantAvatar={(_metadata, identity) => (
            <span data-testid="assistant-avatar" data-agent-handle={identity?.handle ?? "assistant"} />
          )}
          assistantAvatarPlaceholder={<span data-testid="assistant-avatar-placeholder" className="h-8 w-8" />}
          onRequestActions={vi.fn()}
          onRequestActionsAtPoint={vi.fn()}
          onCancelTerminalCommand={null}
          onMessageContextMenu={vi.fn()}
        />,
      );
    });

    // Slack-style grammar (#177): speaker heads carry the face in the gutter,
    // continuation rows keep an empty spacer so header, body, and chip rows
    // all share one left alignment line.
    const gutterAvatars = Array.from(container.querySelectorAll('[data-testid="assistant-avatar"]'));
    expect(gutterAvatars.map((node) => node.getAttribute("data-agent-handle"))).toEqual([
      "octo",
      "octo",
      "reviewer",
      "octo",
    ]);
    expect(container.querySelectorAll('[data-testid="assistant-avatar-placeholder"]')).toHaveLength(1);
    const inlineSpeakers = Array.from(container.querySelectorAll('[data-testid="chat-speaker-inline"]'));
    expect(
      inlineSpeakers.map((node) => node.querySelector("[data-agent-handle]")?.getAttribute("data-agent-handle")),
    ).toEqual([
      "octo",
      "octo",
      "reviewer",
      "octo",
    ]);
    // The label's own avatar follows the pane's compact layout. The name
    // remains a profile target when the avatar is hidden.
    for (const inlineSpeaker of inlineSpeakers) {
      const profileDoor = inlineSpeaker.querySelector('[data-testid="chat-speaker-agent-profile"]');
      expect(profileDoor?.querySelector(".chat-speaker-inline-avatar--narrow")).not.toBeNull();
      expect(profileDoor?.querySelector('[data-testid="chat-speaker-name"]')).not.toBeNull();
    }
  });

  it("trims layout-only trailing blank lines when copying selected bubble text from document copy", async () => {
    const message = createMessage({
      id: "prompt",
      role: "user",
      authorId: "user-1",
      content: "create a goal to count to 3",
      timestamp: 1,
    });

    await act(async () => {
      root.render(
        <ConversationMessageRows
          messages={[message]}
          currentUserId="user-1"
          chatClientSessionId="session-1"
          projectId="project-1"
          runtimeId={null}
          conversationLocalId="conversation-local"
          conversationControllerId="conversation-controller"
          firstPlanMessageId={null}
          humanLabelByUserId={new Map()}
          runAgentIdentityByRunId={new Map()}
          runAgentHandleByRunId={new Map()}
          renderAssistantAvatar={() => <span data-testid="assistant-avatar" />}
          assistantAvatarPlaceholder={<span aria-hidden="true" className="h-8 w-8" />}
          onRequestActions={vi.fn()}
          onRequestActionsAtPoint={vi.fn()}
          onCancelTerminalCommand={null}
          onMessageContextMenu={vi.fn()}
        />,
      );
    });

    const bubble = container.querySelector('[data-testid="chat-bubble-user"]');
    expect(bubble).not.toBeNull();
    const textNode = findTextNode(bubble!, "create a goal to count to 3");
    const selection = {
      anchorNode: textNode,
      focusNode: textNode,
      rangeCount: 1,
      isCollapsed: false,
      getRangeAt: () => ({ commonAncestorContainer: textNode }),
      toString: () => "create a goal to count to 3\n\n\n",
    };
    const getSelectionSpy = vi.spyOn(window, "getSelection").mockReturnValue(selection as unknown as Selection);
    const setData = vi.fn();
    const event = new Event("copy", { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(event, "clipboardData", {
      value: { setData },
    });

    document.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    expect(setData).toHaveBeenCalledWith("text/plain", "create a goal to count to 3");
    getSelectionSpy.mockRestore();
  });

  it("trims layout-only trailing blank lines when copying selected assistant response text", async () => {
    const message = createMessage({
      id: "assistant-response",
      role: "assistant",
      content: "Counted to 3: 1, 2, 3.",
      timestamp: 1,
    });

    await act(async () => {
      root.render(
        <ConversationMessageRows
          messages={[message]}
          currentUserId="user-1"
          chatClientSessionId="session-1"
          projectId="project-1"
          runtimeId={null}
          conversationLocalId="conversation-local"
          conversationControllerId="conversation-controller"
          firstPlanMessageId={null}
          humanLabelByUserId={new Map()}
          runAgentIdentityByRunId={new Map()}
          runAgentHandleByRunId={new Map()}
          renderAssistantAvatar={() => <span data-testid="assistant-avatar" />}
          assistantAvatarPlaceholder={<span aria-hidden="true" className="h-8 w-8" />}
          onRequestActions={vi.fn()}
          onRequestActionsAtPoint={vi.fn()}
          onCancelTerminalCommand={null}
          onMessageContextMenu={vi.fn()}
        />,
      );
    });

    const bubble = container.querySelector('[data-testid="chat-bubble-assistant"]');
    expect(bubble).not.toBeNull();
    const textNode = findTextNode(bubble!, "Counted to 3: 1, 2, 3.");
    const selection = {
      anchorNode: textNode,
      focusNode: textNode,
      rangeCount: 1,
      isCollapsed: false,
      getRangeAt: () => ({ commonAncestorContainer: textNode }),
      toString: () => "Counted to 3: 1, 2, 3.\n\n",
    };
    const getSelectionSpy = vi.spyOn(window, "getSelection").mockReturnValue(selection as unknown as Selection);
    const setData = vi.fn();
    const event = new Event("copy", { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(event, "clipboardData", {
      value: { setData },
    });

    document.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    expect(setData).toHaveBeenCalledWith("text/plain", "Counted to 3: 1, 2, 3.");
    getSelectionSpy.mockRestore();
  });

  it("bridges the workflow spine between a team plan and its lead continuation", async () => {
    const planMessage = createMessage({
      id: "plan-message",
      content: "I'm splitting this into workstreams.",
      messageType: "multi_agent_plan",
      metadata: {
        messageType: "multi_agent_plan",
        jobId: "plan-job-1",
        details: {
          mode: "read_only",
          agents: [
            {
              handle: "runtime",
              label: "Runtime/tool boundaries",
              scopeSummary: "Runtime boundary inspection",
              writeScope: { mode: "read_only" },
            },
          ],
          lead: {
            leadHandle: "octo",
            expectedReportFormat: "Final report.",
          },
        },
      },
    });
    const workerMessage = createMessage({
      id: "worker-message",
      content: "Worker evidence.",
      metadata: {
        jobId: "worker-job-1",
        agent: { handle: "runtime" },
        multiAgentPlan: {
          role: "worker",
          parentJobId: "plan-job-1",
          groupId: "group-1",
        },
      },
    });
    const leadMessage = createMessage({
      id: "lead-message",
      content: "Severity-ranked findings.",
      metadata: {
        jobId: "lead-job-1",
        agent: { handle: "octo" },
        outcome: "succeeded",
        multiAgentPlan: {
          role: "lead_continuation",
          groupId: "group-1",
        },
      },
    });
    await act(async () => {
      root.render(
        <ConversationMessageRows
          messages={[planMessage, leadMessage]}
          allConversationMessages={[planMessage, workerMessage, leadMessage]}
          currentUserId={null}
          chatClientSessionId="session-1"
          projectId="project-1"
          runtimeId={null}
          conversationLocalId="conversation-local"
          conversationControllerId="conversation-controller"
          firstPlanMessageId={null}
          humanLabelByUserId={new Map()}
          runAgentIdentityByRunId={new Map()}
          runAgentHandleByRunId={new Map()}
          renderAssistantAvatar={() => <span data-testid="assistant-avatar" />}
          assistantAvatarPlaceholder={<span aria-hidden="true" className="h-8 w-8" />}
          onRequestActions={vi.fn()}
          onRequestActionsAtPoint={vi.fn()}
          onCancelTerminalCommand={null}
          onMessageContextMenu={vi.fn()}
        />,
      );
    });

    expect(container.querySelector('[data-testid="multi-agent-inline-status"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="multi-agent-plan-card"]')).toBeNull();
    expect(container.textContent).toContain("Severity-ranked findings.");
    expect(container.textContent).toContain("I'm splitting this into workstreams.");
    expect(container.querySelectorAll('[data-testid="chat-workflow-spine"]')).toHaveLength(2);
    expect(container.querySelectorAll('[data-testid="assistant-avatar"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-testid="chat-speaker-marker"]')).toHaveLength(2);
    expect(container.querySelectorAll('[data-testid="chat-speaker-inline"]')).toHaveLength(1);
    expect(container.querySelector('[data-message-type="multi_agent_plan"] [data-testid="thread-spine"]')).toBeNull();
  });

  it("keeps worker trace and details actions behind the team chip menu", async () => {
    const planMessage = createMessage({
      id: "plan-message",
      content: "I'm splitting this into workstreams.",
      messageType: "multi_agent_plan",
      metadata: {
        messageType: "multi_agent_plan",
        jobId: "plan-job-1",
        details: {
          mode: "read_only",
          agents: [
            {
              handle: "runtime",
              label: "Runtime/tool boundaries",
              scopeSummary: "Runtime boundary inspection",
              writeScope: { mode: "read_only" },
            },
          ],
          lead: {
            leadHandle: "octo",
            expectedReportFormat: "Final report.",
          },
        },
      },
    });
    const workerCommand = createMessage({
      id: "worker-command",
      content: "Running command...",
      messageType: "command_execution",
      metadata: {
        jobId: "worker-job-1",
        messageType: "command_execution",
      },
    });
    const workerMessage = createMessage({
      id: "worker-message",
      content: "Worker evidence.",
      metadata: {
        jobId: "worker-job-1",
        agent: { handle: "runtime" },
        outcome: "succeeded",
        leaseMetrics: {
          queuedAt: "2026-05-12T10:00:00Z",
          leasedAt: "2026-05-12T10:00:02.250Z",
          completedAt: "2026-05-12T10:00:06.500Z",
          queueWaitMs: 2250,
          wallTimeMs: 4250,
          leaseAttempts: 2,
          leasedByRuntimeId: "11111111-1111-4111-8111-111111111111",
          agentHandle: "runtime",
        },
        multiAgentPlan: {
          role: "worker",
          parentJobId: "plan-job-1",
          groupId: "group-1",
        },
      },
    });
    await act(async () => {
      root.render(
        <ConversationMessageRows
          messages={[planMessage]}
          allConversationMessages={[planMessage, workerCommand, workerMessage]}
          currentUserId={null}
          chatClientSessionId="session-1"
          projectId="project-1"
          runtimeId={null}
          conversationLocalId="conversation-local"
          conversationControllerId="conversation-controller"
          firstPlanMessageId={null}
          humanLabelByUserId={new Map()}
          runAgentIdentityByRunId={new Map()}
          runAgentHandleByRunId={new Map()}
          renderAssistantAvatar={() => <span data-testid="assistant-avatar" />}
          assistantAvatarPlaceholder={<span aria-hidden="true" className="h-8 w-8" />}
          onRequestActions={vi.fn()}
          onRequestActionsAtPoint={vi.fn()}
          onCancelTerminalCommand={null}
          onMessageContextMenu={vi.fn()}
        />,
      );
    });

    const evidenceRow = container.querySelector<HTMLButtonElement>('[data-testid="multi-agent-evidence-row"]');
    expect(evidenceRow).not.toBeNull();
    const teamChip = container.querySelector<HTMLElement>('[data-testid="multi-agent-team-chip"]');
    expect(teamChip?.textContent).toBe("Machine");
    expect(teamChip?.getAttribute("aria-label")).toContain("1 task on 1 machine");
    expect(container.querySelector('[data-testid="multi-agent-open-run"]')).toBeNull();
    expect(container.querySelector('[data-testid="multi-agent-runtime-metrics"]')).toBeNull();
    expect(evidenceRow?.getAttribute("aria-label")).toBe("Open run trace for Runtime/tool boundaries (@runtime); status done");
    expect(evidenceRow?.getAttribute("aria-expanded")).toBeNull();
    expect(evidenceRow?.getAttribute("title")).toContain("Machine: 11111111-1111-4111-8111-111111111111");
    expect(evidenceRow?.getAttribute("title")).toContain("Started: 2026-05-12T10:00:02.250Z");
    expect(evidenceRow?.getAttribute("title")).toContain("Attempts: 2");
    expect(evidenceRow?.getAttribute("title")).not.toMatch(/lease/i);
    expect(evidenceRow?.getAttribute("title")).toContain("Tool updates: 1");
    expect(container.textContent).not.toContain("Copy metrics");

    const chipShell = container.querySelector<HTMLElement>('[data-testid="multi-agent-chip-shell"]');
    expect(chipShell?.className).toContain("relative");
    expect(chipShell?.className).not.toContain("gap-");

    const menuButton = container.querySelector<HTMLButtonElement>('[data-testid="multi-agent-chip-menu-button"]');
    expect(menuButton).not.toBeNull();
    expect(menuButton?.parentElement?.className).toContain("absolute");

    await act(async () => {
      menuButton?.click();
    });

    const menu = document.body.querySelector('[data-testid="multi-agent-chip-menu"]');
    expect(menu?.textContent).toContain("Open run trace");
    expect(menu?.textContent).toContain("Show details");
    expect(menu?.textContent).toContain("Copy reference");
    expect(menu?.textContent).toContain("Copy metrics");

    const showDetailsItem = Array.from(document.body.querySelectorAll('[role="menuitem"]')).find((entry) =>
      entry.textContent?.includes("Show details"),
    ) as HTMLElement | undefined;
    expect(showDetailsItem).toBeTruthy();

    await act(async () => {
      showDetailsItem?.click();
    });

    expect(workspaceTabsMocks.requestUrlPush).not.toHaveBeenCalled();
    expect(workspaceTabsMocks.openJobThreadTab).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="multi-agent-evidence-detail"]')?.textContent).toContain(
      "Worker evidence.",
    );
    expect(container.querySelector('[data-testid="multi-agent-runtime-metrics"]')?.textContent).toBe(
      "machine 11111111 · wait 2.3s · ran 4.3s · try 2 · 1 tool update",
    );

    await act(async () => {
      evidenceRow?.click();
    });

    expect(workspaceTabsMocks.requestUrlPush).toHaveBeenCalledTimes(1);
    expect(workspaceTabsMocks.openJobThreadTab).toHaveBeenCalledWith({
      conversationId: "conversation-local",
      jobId: "worker-job-1",
      title: "Runtime/tool boundaries run",
    });
    expect(evidenceRow?.getAttribute("aria-expanded")).toBeNull();
    expect(container.querySelector('[data-testid="multi-agent-evidence-detail"]')?.textContent).toContain(
      "Worker evidence.",
    );
  });

  it("uses durable lease metric tool counts when worker trace rows are not loaded", async () => {
    const planMessage = createMessage({
      id: "plan-message",
      content: "I'm splitting this into workstreams.",
      messageType: "multi_agent_plan",
      metadata: {
        messageType: "multi_agent_plan",
        jobId: "plan-job-1",
        details: {
          mode: "read_only",
          agents: [
            {
              handle: "runtime",
              label: "Runtime/tool boundaries",
              scopeSummary: "Runtime boundary inspection",
              writeScope: { mode: "read_only" },
            },
          ],
          lead: {
            leadHandle: "octo",
            expectedReportFormat: "Final report.",
          },
        },
      },
    });
    const workerMessage = createMessage({
      id: "worker-message",
      content: "Worker evidence.",
      metadata: {
        jobId: "worker-job-1",
        agent: { handle: "runtime" },
        outcome: "succeeded",
        leaseMetrics: {
          queuedAt: "2026-05-12T10:00:00Z",
          leasedAt: "2026-05-12T10:00:02.250Z",
          completedAt: "2026-05-12T10:00:06.500Z",
          queueWaitMs: 2250,
          wallTimeMs: 4250,
          leaseAttempts: 1,
          leasedByRuntimeId: "11111111-1111-4111-8111-111111111111",
          agentHandle: "runtime",
          toolUpdateCount: 3,
        },
        multiAgentPlan: {
          role: "worker",
          parentJobId: "plan-job-1",
          groupId: "group-1",
        },
      },
    });

    await act(async () => {
      root.render(
        <ConversationMessageRows
          messages={[planMessage]}
          allConversationMessages={[planMessage, workerMessage]}
          currentUserId={null}
          chatClientSessionId="session-1"
          projectId="project-1"
          runtimeId={null}
          conversationLocalId="conversation-local"
          conversationControllerId="conversation-controller"
          firstPlanMessageId={null}
          humanLabelByUserId={new Map()}
          runAgentIdentityByRunId={new Map()}
          runAgentHandleByRunId={new Map()}
          renderAssistantAvatar={() => <span data-testid="assistant-avatar" />}
          assistantAvatarPlaceholder={<span aria-hidden="true" className="h-8 w-8" />}
          onRequestActions={vi.fn()}
          onRequestActionsAtPoint={vi.fn()}
          onCancelTerminalCommand={null}
          onMessageContextMenu={vi.fn()}
        />,
      );
    });

    const evidenceRow = container.querySelector<HTMLButtonElement>('[data-testid="multi-agent-evidence-row"]');
    expect(evidenceRow?.getAttribute("title")).toContain("Tool updates: 3");

    const menuButton = container.querySelector<HTMLButtonElement>('[data-testid="multi-agent-chip-menu-button"]');
    await act(async () => {
      menuButton?.click();
    });
    const showDetailsItem = Array.from(document.body.querySelectorAll('[role="menuitem"]')).find((entry) =>
      entry.textContent?.includes("Show details"),
    ) as HTMLElement | undefined;
    await act(async () => {
      showDetailsItem?.click();
    });

    expect(container.querySelector('[data-testid="multi-agent-runtime-metrics"]')?.textContent).toBe(
      "machine 11111111 · wait 2.3s · ran 4.3s · 3 tool updates",
    );
  });

  describe("a touch long-press in a plan message", () => {
    // A one-lane plan in the real message bubble, whose own touch long-press
    // opens the message's actions.
    const onRequestActionsAtPoint = vi.fn();
    const onMessageContextMenu = vi.fn();
    const lane = () => container.querySelector<HTMLButtonElement>('[data-testid="multi-agent-evidence-row"]')!;
    const text = () => findTextNode(container, "I'm splitting this into workstreams.").parentElement!;
    const pointer = (target: Element, type: string, pointerType = "touch", pointerId = 3) => {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: 30, clientY: 20 });
      Object.defineProperties(event, { pointerType: { value: pointerType }, pointerId: { value: pointerId } });
      return target.dispatchEvent(event);
    };
    const hold = async (target: Element) => {
      await act(async () => {
        pointer(target, "pointerdown");
      });
      await act(async () => {
        vi.advanceTimersByTime(600);
      });
    };
    const tap = (target: HTMLElement, pointerType = "touch") =>
      act(async () => {
        pointer(target, "pointerdown", pointerType, 5);
        pointer(target, "pointerup", pointerType, 5);
        target.click();
      });

    beforeEach(async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      onRequestActionsAtPoint.mockReset();
      onMessageContextMenu.mockReset();
      const planMessage = createMessage({
        id: "plan-message",
        content: "I'm splitting this into workstreams.",
        messageType: "multi_agent_plan",
        metadata: {
          messageType: "multi_agent_plan",
          jobId: "plan-job-1",
          details: {
            mode: "read_only",
            agents: [{ handle: "runtime", label: "Runtime/tool boundaries", writeScope: { mode: "read_only" } }],
            lead: { leadHandle: "octo", expectedReportFormat: "Final report." },
          },
        },
      });
      const workerMessage = createMessage({
        id: "worker-message",
        content: "Worker evidence.",
        metadata: {
          jobId: "worker-job-1",
          agent: { handle: "runtime" },
          outcome: "succeeded",
          multiAgentPlan: { role: "worker", parentJobId: "plan-job-1", groupId: "group-1" },
        },
      });
      await act(async () => {
        root.render(
          <ConversationMessageRows
            messages={[planMessage]}
            allConversationMessages={[planMessage, workerMessage]}
            currentUserId={null}
            chatClientSessionId="session-1"
            projectId="project-1"
            runtimeId={null}
            conversationLocalId="conversation-local"
            conversationControllerId="conversation-controller"
            firstPlanMessageId={null}
            humanLabelByUserId={new Map()}
            runAgentIdentityByRunId={new Map()}
            runAgentHandleByRunId={new Map()}
            renderAssistantAvatar={() => <span data-testid="assistant-avatar" />}
            assistantAvatarPlaceholder={<span aria-hidden="true" className="h-8 w-8" />}
            onRequestActions={vi.fn()}
            onRequestActionsAtPoint={onRequestActionsAtPoint}
            onCancelTerminalCommand={null}
            onMessageContextMenu={onMessageContextMenu}
          />,
        );
      });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("opens a plan lane's menu on a touch long-press without the message's own actions or the lane's run trace", async () => {
      // Touch has no hover, so a lane's "…" never shows there; the long-press
      // that opens a message's actions opens the lane's menu instead.
      await hold(lane());
      const menu = document.body.querySelector('[data-testid="multi-agent-chip-menu"]');
      expect(menu?.textContent).toContain("Copy reference");
      expect(onRequestActionsAtPoint).not.toHaveBeenCalled();
      // Nor does Android's long-press contextmenu open the message's menu,
      // whether it lands on the chip or, once the menu is open, on the menu
      // (as a right-click there does too).
      for (const target of [lane(), menu!.querySelector('[role="menuitem"]')!, menu!]) {
        expect(target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }))).toBe(false);
      }
      expect(onMessageContextMenu).not.toHaveBeenCalled();
      // Nor the click that ends the gesture the run trace.
      await act(async () => {
        pointer(lane(), "pointerup");
        lane().click();
      });
      expect(workspaceTabsMocks.openJobThreadTab).not.toHaveBeenCalled();

      // Anywhere else in the message, the long-press still opens its actions.
      await hold(text());
      expect(onRequestActionsAtPoint).toHaveBeenCalledExactlyOnceWith("plan-message", 30, 20);
    });

    it("lets the next tap or click on a lane through after a long-press on the message", async () => {
      // The message's menu takes the click that ends its long-press (it lands
      // on the menu's backdrop, outside the bubble), and Android sends none.
      // The lane stops its own touch presses, yet the bubble's latch must not
      // swallow the next one.
      const opened = { jobId: "worker-job-1", conversationId: "conversation-local", title: "Runtime/tool boundaries run" };
      await hold(text());
      await act(async () => {
        pointer(text(), "pointerup");
      });
      expect(onRequestActionsAtPoint).toHaveBeenCalledTimes(1);
      await tap(lane());
      expect(workspaceTabsMocks.openJobThreadTab).toHaveBeenCalledExactlyOnceWith(opened);

      await hold(text());
      await act(async () => {
        pointer(text(), "pointerup");
      });
      await tap(lane(), "mouse");
      expect(workspaceTabsMocks.openJobThreadTab).toHaveBeenCalledTimes(2);
    });
  });

  it("summarizes the workstreams' machines on their chip without adding visible metric badges", async () => {
    const planMessage = createMessage({
      id: "plan-message",
      content: "I'm splitting this into workstreams.",
      messageType: "multi_agent_plan",
      metadata: {
        messageType: "multi_agent_plan",
        jobId: "plan-job-1",
        details: {
          mode: "read_only",
          agents: [
            { handle: "alpha", label: "Alpha", scopeSummary: "Alpha scope" },
            { handle: "beta", label: "Beta", scopeSummary: "Beta scope" },
          ],
          lead: { leadHandle: "octo", expectedReportFormat: "Final report." },
        },
      },
    });
    const workerAlpha = createMessage({
      id: "worker-alpha",
      content: "Alpha evidence.",
      timestamp: 1,
      metadata: {
        jobId: "worker-alpha-job",
        agent: { handle: "alpha" },
        outcome: "succeeded",
        leaseMetrics: {
          queueWaitMs: 100,
          wallTimeMs: 4300,
          leaseAttempts: 1,
          leasedByRuntimeId: "aaaaaaaa-1111-4111-8111-111111111111",
          agentHandle: "alpha",
        },
        multiAgentPlan: { role: "worker", parentJobId: "plan-job-1", groupId: "group-1" },
      },
    });
    const workerBeta = createMessage({
      id: "worker-beta",
      content: "Beta evidence.",
      timestamp: 2,
      metadata: {
        jobId: "worker-beta-job",
        agent: { handle: "beta" },
        outcome: "succeeded",
        leaseMetrics: {
          queueWaitMs: 1400,
          wallTimeMs: 980,
          leaseAttempts: 1,
          leasedByRuntimeId: "bbbbbbbb-2222-4222-8222-222222222222",
          agentHandle: "beta",
        },
        multiAgentPlan: { role: "worker", parentJobId: "plan-job-1", groupId: "group-1" },
      },
    });

    await act(async () => {
      root.render(
        <ConversationMessageRows
          messages={[planMessage]}
          allConversationMessages={[planMessage, workerAlpha, workerBeta]}
          currentUserId={null}
          chatClientSessionId="session-1"
          projectId="project-1"
          runtimeId={null}
          conversationLocalId="conversation-local"
          conversationControllerId="conversation-controller"
          firstPlanMessageId={null}
          humanLabelByUserId={new Map()}
          runAgentIdentityByRunId={new Map()}
          runAgentHandleByRunId={new Map()}
          renderAssistantAvatar={() => <span data-testid="assistant-avatar" />}
          assistantAvatarPlaceholder={<span aria-hidden="true" className="h-8 w-8" />}
          onRequestActions={vi.fn()}
          onRequestActionsAtPoint={vi.fn()}
          onCancelTerminalCommand={null}
          onMessageContextMenu={vi.fn()}
        />,
      );
    });

    const status = container.querySelector('[data-testid="multi-agent-inline-status"]');
    await act(async () => status!.querySelector<HTMLButtonElement>('[data-testid="multi-agent-progress"]')!.click());
    const teamChip = container.querySelector<HTMLElement>('[data-testid="multi-agent-team-chip"]');
    expect(status?.getAttribute("aria-label")).toContain("2 tasks on 2 machines");
    expect(teamChip?.tagName).toBe("BUTTON");
    expect(teamChip?.getAttribute("aria-label")).toContain("2 tasks on 2 machines");
    expect(container.textContent).not.toContain("2 tasks on 2 machines");

    await act(async () => {
      teamChip?.click();
    });

    const teamMenu = document.body.querySelector('[data-testid="multi-agent-team-menu"]');
    const teamRuntimeSummary = document.body.querySelector('[data-testid="multi-agent-team-runtime-summary"]');
    // The heading once, above one line per workstream, and no runtime wording.
    expect(teamRuntimeSummary?.textContent?.split("2 tasks on 2 machines")).toHaveLength(2);
    expect(teamRuntimeSummary?.textContent).not.toMatch(/runtime|lane/i);
    expect(teamRuntimeSummary?.textContent).toContain("Alpha · machine aaaaaaaa · wait 100ms · ran 4.3s");
    expect(teamRuntimeSummary?.textContent).toContain("Beta · machine bbbbbbbb · wait 1.4s · ran 980ms");
    expect(teamMenu?.textContent).toContain("Copy summary");
  });

  it("does not draw a nested run spine through an attached workflow continuation", async () => {
    const planMessage = createMessage({
      id: "plan-message",
      content: "I'm splitting this into workstreams.",
      messageType: "multi_agent_plan",
      metadata: {
        messageType: "multi_agent_plan",
        jobId: "plan-job-1",
        details: {
          mode: "read_only",
          agents: [
            {
              handle: "runtime",
              label: "Runtime/tool boundaries",
              scopeSummary: "Runtime boundary inspection",
              writeScope: { mode: "read_only" },
            },
          ],
          lead: {
            leadHandle: "octo",
            expectedReportFormat: "Final report.",
          },
        },
      },
    });
    const workerMessage = createMessage({
      id: "worker-message",
      content: "Worker evidence.",
      metadata: {
        jobId: "worker-job-1",
        agent: { handle: "runtime" },
        multiAgentPlan: {
          role: "worker",
          parentJobId: "plan-job-1",
          groupId: "group-1",
        },
      },
    });
    const leadThreadMessage = createMessage({
      id: "lead-thread-message",
      content: "Severity-ranked findings.",
      metadata: {
        messageType: "agent_job_thread",
        jobId: "lead-job-1",
        agent: { handle: "octo" },
        threadMessages: [
          createMessage({
            id: "lead-summary",
            content: "Severity-ranked findings.",
            metadata: {
              source: "agent",
              kind: "completion",
              status: "completed",
              agent: { handle: "octo" },
              outcome: "succeeded",
              multiAgentPlan: {
                role: "lead_continuation",
                groupId: "group-1",
              },
            },
          }),
        ],
      },
    });

    await act(async () => {
      root.render(
        <ConversationMessageRows
          messages={[planMessage, leadThreadMessage]}
          allConversationMessages={[planMessage, workerMessage, leadThreadMessage]}
          currentUserId={null}
          chatClientSessionId="session-1"
          projectId="project-1"
          runtimeId={null}
          conversationLocalId="conversation-local"
          conversationControllerId="conversation-controller"
          firstPlanMessageId={null}
          humanLabelByUserId={new Map()}
          runAgentIdentityByRunId={new Map()}
          runAgentHandleByRunId={new Map()}
          renderAssistantAvatar={() => <span data-testid="assistant-avatar" />}
          assistantAvatarPlaceholder={<span aria-hidden="true" className="h-8 w-8" />}
          onRequestActions={vi.fn()}
          onRequestActionsAtPoint={vi.fn()}
          onCancelTerminalCommand={null}
          onMessageContextMenu={vi.fn()}
        />,
      );
    });

    expect(container.textContent).toContain("Severity-ranked findings.");
    expect(container.querySelectorAll('[data-testid="chat-workflow-spine"]')).toHaveLength(2);
    expect(container.querySelector('[data-message-type="multi_agent_plan"] [data-testid="thread-spine"]')).toBeNull();
    expect(container.querySelector('[data-message-type="agent_job_thread"] [data-testid="thread-spine"]')).toBeNull();
    expect(container.querySelector('[data-message-type="agent_job_thread"] [data-workflow-spine-notch-anchor="true"]')).not.toBeNull();
  });

  it("folds independent findings but keeps the answer, normal replies and search results visible", async () => {
    const reading = createMessage({
      id: "reader", content: "The updated timetable lists Friday.",
      metadata: { source: "agent", jobId: "first", outcome: "succeeded", evidenceCheck: "reading" },
    });
    const answer = createMessage({
      id: "answer", content: "Use the holiday timetable.",
      metadata: { source: "agent", jobId: "last", outcome: "succeeded", evidenceCheck: "answer" },
    });
    const normal = createMessage({
      id: "normal", content: "Regular reply",
      metadata: { source: "agent", outcome: "succeeded", details: { evidenceCheck: "reading" } },
    });
    const messages = [reading, answer, normal];
    await renderSpeakerBoundaryMessages(messages);
    const details = container.querySelector<HTMLDetailsElement>('[data-testid="chat-evidence-reading"]')!;
    expect(details.open).toBe(false);
    expect(details.classList.contains("chat-evidence-inline")).toBe(true);
    expect(details.textContent).toContain(reading.content);
    for (const reply of [answer, normal]) {
      expect(findTextNode(container, reply.content).parentElement?.closest("details")).toBeNull();
    }
    await act(async () => details.querySelector("summary")!.click());
    expect(details.open).toBe(true);
    await renderSpeakerBoundaryMessages(messages, reading.id);
    expect(findTextNode(container, reading.content).parentElement?.closest("details")).toBeNull();
  });

  it("folds a missed helper start but leaves other controller failures visible", async () => {
    const failure = (kind: string) => createMessage({
      id: kind, content: "The turn could not start.", messageType: "error",
      metadata: {
        source: "controller", messageType: "error", jobId: kind, outcome: "failed",
        evidenceCheck: "reading", kind,
      },
    });
    await renderSpeakerBoundaryMessages([failure("evidence_helper_unavailable"), failure("dependency_failed")]);
    const disclosures = container.querySelectorAll('[data-testid="chat-evidence-reading"]');
    expect(disclosures).toHaveLength(1);
    expect(disclosures[0]?.querySelector("summary")?.textContent).toContain("Couldn’t check");
    const bodies = container.querySelectorAll('[data-testid="run-failure-body"]');
    expect(bodies).toHaveLength(2);
    expect(bodies[0]?.closest("details")).toBe(disclosures[0]);
    expect(bodies[1]?.closest("details")).toBeNull();
  });

  it("keeps activity and a final failure visible when the helper could not check the evidence", async () => {
    const step = createMessage({
      id: "search", messageType: "web_search", content: "Find the exception",
      metadata: { source: "agent", jobId: "first", messageType: "web_search", outcome: "in_progress" },
    });
    const reading = createMessage({
      id: "reader", content: "The holiday notice applies.",
      metadata: { source: "agent", jobId: "first", outcome: "succeeded", evidenceCheck: "reading" },
    });
    const failure = (id: string, evidenceCheck: string) => createMessage({
      id, messageType: "error", content: "Connection lost.",
      metadata: { source: "agent", jobId: id, messageType: "error", outcome: "failed", evidenceCheck },
    });
    const messages = [step, reading, failure("second", "reading"), failure("last", "answer")];
    const rows = synthesizeAgentJobThreadMessages(messages, messages.filter(shouldDisplayChatMessage));
    await renderSpeakerBoundaryMessages(rows);
    const disclosures = container.querySelectorAll<HTMLDetailsElement>('[data-testid="chat-evidence-reading"]');
    expect(disclosures).toHaveLength(2);
    expect(disclosures[0]?.textContent).toContain(reading.content);
    expect(disclosures[0]?.classList.contains("chat-evidence-inline")).toBe(false);
    expect(disclosures[0]?.querySelector('[data-testid="turn-activity-line"]')).toBeNull();
    expect(disclosures[1]?.querySelector("summary")?.textContent).toContain("Couldn’t check");
    expect(disclosures[1]?.classList.contains("chat-evidence-inline")).toBe(true);
    const failures = container.querySelectorAll('[data-testid="run-failure-body"]');
    expect(failures).toHaveLength(2);
    expect(failures[0]?.closest("details")).toBe(disclosures[1]);
    expect(failures[1]?.closest("details")).toBeNull();
  });

  it("renders failed-run error bubbles with a friendly body, details toggle, and retry", async () => {
    const rawFailure =
      "Codex completed without returning a final assistant message after retry. The run trace contains the raw Codex events for debugging.";
    const promptMessage = createMessage({
      id: "user-prompt",
      role: "user",
      authorId: "user-1",
      content: "Build me a landing page",
      timestamp: 1,
    });
    const failureMessage = createMessage({
      id: "run-failure",
      role: "assistant",
      content: rawFailure,
      timestamp: 2,
      messageType: "error",
      metadata: {
        source: "agent",
        outcome: "failed",
        messageType: "error",
        errorMessage: rawFailure,
      },
    });
    const requestRetry = vi.fn();

    await act(async () => {
      root.render(
        <RunFailureRetryProvider value={{ pendingRetryKey: null, requestRetry, autoRetryingKey: null, turnEngineOwnerOf: () => ({ isViewer: true, name: null }) }}>
          <ConversationMessageRows
            messages={[promptMessage, failureMessage]}
            currentUserId="user-1"
            chatClientSessionId="session-1"
            projectId="project-1"
            runtimeId={null}
            conversationLocalId="conversation-local"
            conversationControllerId="conversation-controller"
            firstPlanMessageId={null}
            humanLabelByUserId={new Map()}
            runAgentIdentityByRunId={new Map()}
            runAgentHandleByRunId={new Map()}
            renderAssistantAvatar={() => <span data-testid="assistant-avatar" />}
            assistantAvatarPlaceholder={<span aria-hidden="true" className="h-8 w-8" />}
            onRequestActions={vi.fn()}
            onRequestActionsAtPoint={vi.fn()}
            onCancelTerminalCommand={null}
            onMessageContextMenu={vi.fn()}
          />
        </RunFailureRetryProvider>,
      );
    });

    expect(container.textContent).toContain(
      "The reply didn't come through. This is usually temporary.",
    );
    expect(container.textContent).not.toContain(rawFailure);
    expect(container.querySelector('[data-testid="run-failure-details"]')).toBeNull();
    expect(container.querySelector('[data-testid="run-failure-auto-retrying"]')).toBeNull();

    const detailsToggle = container.querySelector(
      '[data-testid="run-failure-details-toggle"]',
    ) as HTMLButtonElement | null;
    expect(detailsToggle).not.toBeNull();
    await act(async () => {
      detailsToggle?.click();
    });
    expect(container.querySelector('[data-testid="run-failure-details"]')?.textContent).toBe(rawFailure);

    const retryButton = container.querySelector(
      '[data-testid="run-failure-retry"]',
    ) as HTMLButtonElement | null;
    expect(retryButton).not.toBeNull();
    await act(async () => {
      retryButton?.click();
    });
    expect(requestRetry).toHaveBeenCalledTimes(1);
    expect(requestRetry.mock.calls[0]?.[0]?.id).toBe("run-failure");
  });

  it("shows the calm auto-retry state for the failure being re-dispatched automatically", async () => {
    const rawFailure =
      "Codex completed without returning a final assistant message after retry. The run trace contains the raw Codex events for debugging.";
    const promptMessage = createMessage({
      id: "user-prompt",
      role: "user",
      authorId: "user-1",
      content: "Build me a landing page",
      timestamp: 1,
    });
    const failureMessage = createMessage({
      id: "run-failure",
      role: "assistant",
      content: rawFailure,
      timestamp: 2,
      messageType: "error",
      metadata: {
        source: "agent",
        outcome: "failed",
        messageType: "error",
        errorMessage: rawFailure,
      },
    });
    const requestRetry = vi.fn();

    await act(async () => {
      root.render(
        <RunFailureRetryProvider
          value={{ pendingRetryKey: null, requestRetry, autoRetryingKey: "run-failure" }}
        >
          <ConversationMessageRows
            messages={[promptMessage, failureMessage]}
            currentUserId="user-1"
            chatClientSessionId="session-1"
            projectId="project-1"
            runtimeId={null}
            conversationLocalId="conversation-local"
            conversationControllerId="conversation-controller"
            firstPlanMessageId={null}
            humanLabelByUserId={new Map()}
            runAgentIdentityByRunId={new Map()}
            runAgentHandleByRunId={new Map()}
            renderAssistantAvatar={() => <span data-testid="assistant-avatar" />}
            assistantAvatarPlaceholder={<span aria-hidden="true" className="h-8 w-8" />}
            onRequestActions={vi.fn()}
            onRequestActionsAtPoint={vi.fn()}
            onCancelTerminalCommand={null}
            onMessageContextMenu={vi.fn()}
          />
        </RunFailureRetryProvider>,
      );
    });

    // While Instafy tries the turn again by itself it is one quiet line: no
    // failure sentence, no status, no actions.
    expect(container.querySelector('[data-testid="run-failure-auto-retrying"]')?.textContent).toContain(
      "Trying again…",
    );
    expect(container.textContent).not.toContain("The reply didn't come through.");
    expect(container.textContent).not.toContain("Run failed");
    expect(container.querySelector('[data-testid="run-failure-retry"]')).toBeNull();
    expect(container.querySelector('[data-testid="run-failure-details-toggle"]')).toBeNull();
  });

  // A local test, Nov 2: a map turn ended asking for Instafy's browser, and
  // Studio opened it by itself. Under the map's card the chat kept a full card
  // titled "Continue in Instafy's browser" that only said "Opened", and
  // "Octo opened Instafy's browser" under the turn said it again.
  describe("a browser card a building turn posted", () => {
    const TASK = "Find a first-visit Seville itinerary on https://www.visitasevilla.es and verify the key places.";
    const MAP_JOB = "77777777-7777-4777-8777-777777777777";
    const MAP_RUN = "88888888-8888-4888-8888-888888888888";
    const LOOKUP_JOB = "99999999-9999-4999-8999-999999999999";
    const LOOKUP_RUN = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const LATER_JOB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const CARD_KEY = `job:${MAP_JOB}`;

    const ask = createMessage({ id: "ask", role: "user", authorId: "user-1", content: "Plan 3 days in Seville.",
      timestamp: 1, metadata: { runId: MAP_RUN } });
    const step = (jobId: string, id: string, timestamp: number) => createMessage({ id, content: "uw add-point",
      timestamp, messageType: "command_execution", metadata: { jobId, runId: MAP_RUN, source: "agent", kind: "update",
        outcome: "in_progress", messageType: "command_execution", details: { status: "completed" } } });
    // The card the runtime sends for request_browser (browser_request.rs).
    const card = (jobId: string, id: string, timestamp: number) => createMessage({ id,
      content: "Continue this task in Instafy's browser.", timestamp, messageType: "action_request",
      metadata: { messageType: "action_request", jobId, runId: MAP_RUN, source: "agent", kind: "update",
        details: { testId: "browser-request-card", title: "Continue in Instafy's browser",
          browserRequest: { task: TASK, location: "auto", continueBuilding: true },
          actions: [{ id: "continue-browser", label: "Open browser and continue", variant: "primary",
            event: "instafy:request-browser", busyLabel: "Opening browser…", testId: "browser-request-continue" }] } } });
    const reply = (jobId: string, id: string, timestamp: number) => createMessage({ id,
      content: "I made the Seville map and asked for a check of the sights.", timestamp,
      metadata: { jobId, runId: MAP_RUN, source: "agent", outcome: "succeeded" } });
    const mapTurn = [ask, step(MAP_JOB, "map-step", 2), card(MAP_JOB, "map-card", 3), reply(MAP_JOB, "map-reply", 4)];
    const lookup = (by: "studio" | "press" | "reload") => {
      const prompt = { browserRequestOf: CARD_KEY, browserTransport: "shared", browserHandsBack: true,
        ...(by === "press" ? { browserCardSites: ["www.visitasevilla.es"] } : { browserAutoStarted: true }) };
      return createMessage({ id: "lookup", role: "user", authorId: "user-1", timestamp: 5,
        content: `${by === "press" ? "Opened" : "Octo opened"} Instafy's browser for www.visitasevilla.es`,
        metadata: by === "reload" ? { runId: LOOKUP_RUN, prompt_metadata: prompt } : { runId: LOOKUP_RUN, ...prompt } });
    };
    const lookupReply = createMessage({ id: "lookup-reply", content: "The official site lists the Cathedral and the Alcázar.",
      timestamp: 7, metadata: { jobId: LOOKUP_JOB, runId: LOOKUP_RUN, source: "agent", outcome: "succeeded" } });
    const lookupTurn = [createMessage({ id: "lookup-step", content: "Opened visitasevilla.es", timestamp: 6,
      messageType: "mcp_tool_call", metadata: { jobId: LOOKUP_JOB, runId: LOOKUP_RUN, source: "agent", kind: "update",
        outcome: "in_progress", messageType: "mcp_tool_call", details: { tool: "navigate", status: "completed" } } }), lookupReply];

    /** The chat as ChatPanel draws it: its rows, and the card's host. */
    async function renderChat(messages: ChatMessage[], cardStates: ReadonlyMap<string, BrowserRequestCardState> = new Map()) {
      const all = collapseLifecycleMessages(messages);
      const host: BrowserRequestHost = {
        transport: "shared",
        personalAvailable: false,
        sharedUnavailable: false,
        cardStates,
        continuedKeys: browserRequestContinuedKeys(messages),
        routedWaitingKeys: routedBrowserWaitingKeys(messages),
        newestCardKey: newestBrowserRequestKey(messages),
      };
      await act(async () => {
        root.render(
          <BrowserRequestHostContext.Provider value={host}>
            <ConversationMessageRows
              messages={synthesizeAgentJobThreadMessages(all, all.filter(shouldDisplayChatMessage))}
              allConversationMessages={all}
              currentUserId="user-1"
              chatClientSessionId="session-1"
              projectId="project-1"
              runtimeId={null}
              conversationLocalId="conversation-local"
              conversationControllerId="conversation-controller"
              firstPlanMessageId={null}
              humanLabelByUserId={new Map()}
              runAgentIdentityByRunId={new Map()}
              runAgentHandleByRunId={new Map()}
              renderAssistantAvatar={() => <span data-testid="assistant-avatar" />}
              assistantAvatarPlaceholder={<span aria-hidden="true" className="h-8 w-8" />}
              onRequestActions={vi.fn()}
              onRequestActionsAtPoint={vi.fn()}
              onCancelTerminalCommand={null}
              onMessageContextMenu={vi.fn()}
            />
          </BrowserRequestHostContext.Provider>,
        );
      });
      const cards = [...container.querySelectorAll('[data-testid="browser-request-card"]')];
      return {
        cards: cards.length,
        button: container.querySelector<HTMLButtonElement>('[data-testid="browser-request-continue"]'),
        site: container.querySelector('[data-testid="browser-request-destination"]')?.textContent ?? null,
        reason: container.querySelector('[data-testid="browser-request-reason"]')?.textContent ?? null,
        line: container.querySelector('[data-testid="browser-request-opening"]')?.textContent ?? null,
        notices: [...container.querySelectorAll('[data-testid="chat-browser-request-notice"]')].map((row) => row.textContent?.trim()),
        text: container.textContent ?? "",
      };
    }

    it("shows the card, with its button, site and reason, only until the person's press opened the browser", async () => {
      let chat = await renderChat(mapTurn, new Map([[CARD_KEY, { kind: "button", reason: "Someone else is using Instafy's browser right now." }]]));
      expect(chat.cards).toBe(1);
      expect(chat.button?.disabled).toBe(false);
      expect(chat.site).toBe("For www.visitasevilla.es");
      expect(chat.reason).toBe("Someone else is using Instafy's browser right now.");
      expect(chat.notices).toEqual([]);
      // The press went out: its one line is the record, and then the browser turn.
      chat = await renderChat([...mapTurn, lookup("press"), ...lookupTurn], new Map([[CARD_KEY, { kind: "opened" }]]));
      expect(chat.cards).toBe(0);
      expect(chat.button).toBeNull();
      expect(chat.notices).toEqual(["Opened Instafy's browser for www.visitasevilla.es"]);
      expect(chat.text).toContain(lookupReply.content);
    });

    it("reads as one line, with no card, while Studio opens the browser by itself", async () => {
      const chat = await renderChat(mapTurn, new Map([[CARD_KEY, { kind: "opening", note: null }]]));
      expect(chat.cards).toBe(0);
      expect(chat.button).toBeNull();
      expect(chat.line).toBe("Opening Instafy's browser…");
    });

    it("leaves the chat once Studio opened the browser for it: one line, then the browser turn", async () => {
      for (const messages of [[...mapTurn, lookup("studio")], [...mapTurn, lookup("studio"), ...lookupTurn]]) {
        const chat = await renderChat(messages, new Map([[CARD_KEY, { kind: "opened" }]]));
        expect(chat.cards).toBe(0);
        expect(chat.line).toBeNull();
        expect(chat.notices).toEqual(["Octo opened Instafy's browser for www.visitasevilla.es"]);
        expect(chat.text).not.toContain("Continue in Instafy's browser");
      }
      expect((await renderChat([...mapTurn, lookup("studio"), ...lookupTurn])).text).toContain(lookupReply.content);
    });

    it("stays gone after a reload, and is never offered again", async () => {
      const chat = await renderChat([...mapTurn, lookup("reload"), ...lookupTurn]);
      expect(chat.cards).toBe(0);
      expect(chat.button).toBeNull();
      expect(chat.notices).toEqual(["Octo opened Instafy's browser for www.visitasevilla.es"]);
    });

    it("leaves the chat once a newer card followed it", async () => {
      const chat = await renderChat([...mapTurn, step(LATER_JOB, "later-step", 8), card(LATER_JOB, "later-card", 9),
        reply(LATER_JOB, "later-reply", 10)]);
      expect(chat.cards).toBe(1);
      expect(container.querySelector('[data-testid="browser-request-card"]')?.closest("[data-chat-message-ids]")
        ?.getAttribute("data-chat-message-ids")).toContain("later-reply");
      expect(chat.text).not.toContain("Not opened");
    });
  });

  it("updates standalone and in-turn drafts without rebuilding unchanged history, then replaces them on save", async () => {
    const renderAssistantAvatar = vi.fn(() => <span />);
    const props = {
      currentUserId: "owner", chatClientSessionId: "session", projectId: "project", runtimeId: null,
      conversationLocalId: "local", conversationControllerId: "chat", firstPlanMessageId: null,
      humanLabelByUserId: new Map(), runAgentIdentityByRunId: new Map(), runAgentHandleByRunId: new Map(),
      renderAssistantAvatar, assistantAvatarPlaceholder: <span />, onRequestActions: vi.fn(),
      onRequestActionsAtPoint: vi.fn(), onMessageContextMenu: vi.fn(),
    };
    const first = createMessage({ id: "earlier", content: "Earlier answer" });
    const turn = createMessage({ id: "turn", messageType: "agent_job_thread", timestamp: 1,
      metadata: { messageType: "agent_job_thread", jobId: "job-1", threadMessages: [
        createMessage({ id: "step", timestamp: 1, content: "Opening the page", messageType: "mcp_tool_call",
          metadata: { messageType: "mcp_tool_call", kind: "update", jobId: "job-1", source: "agent", outcome: "in_progress" } }),
      ] } });
    const history = [first, turn];
    const draft = (id: string, content: string) => createMessage({
      id: "reply-draft:" + id, content, timestamp: 2,
      metadata: { source: "agent", replyDraft: true, jobId: id, runId: "run-" + id },
    });
    const show = (source: ChatMessage[], drafts: ChatMessage[]) =>
      act(async () => root.render(<ConversationMessageRows {...props} messages={placeReplyDrafts(source, drafts)}
        draftSource={drafts.length ? source : null} allConversationMessages={source} />));
    await show(history, [draft("job-1", "First partial"), draft("job-2", "Second partial")]);
    expect(container.textContent).toContain("First partial");
    expect(container.textContent).toContain("Second partial");
    expect(renderAssistantAvatar).toHaveBeenCalled();
    renderAssistantAvatar.mockClear();
    await show(history, [draft("job-1", "First **revised**"), draft("job-2", "Second revised")]);
    expect(renderAssistantAvatar).not.toHaveBeenCalled();
    expect(container.textContent).toContain("First revised");
    expect(container.textContent).toContain("Second revised");
    expect(container.textContent).not.toContain("partial");
    await show([{ ...first, content: "Edited history" }, turn], [draft("job-2", "One left")]);
    expect(container.textContent).toContain("Edited history");
    expect(container.textContent).toContain("One left");
    expect(container.textContent).not.toContain("revised");
    await show([first, createMessage({ id: "saved", content: "Durable answer" })], []);
    expect(container.textContent).toContain("Durable answer");
    expect(container.querySelector('[data-testid="chat-reply-draft"]')).toBeNull();
  });

  it("renders a growing reply as provisional prose without stored-message actions", async () => {
    await renderSpeakerBoundaryMessages([createMessage({
      id: "reply-draft:job-1", role: "assistant", content: "**Update**\n\nThe report is growing", timestamp: 1,
      metadata: { source: "agent", replyDraft: true, jobId: "job-1", runId: "run-1" },
    })]);
    const draft = container.querySelector('[data-testid="chat-reply-draft"]');
    expect(draft?.textContent).toContain("The report is growing");
    expect(draft?.querySelector("strong")?.textContent).toBe("Update");
    expect(draft?.querySelector(".chat-reply-tail")?.textContent).toBe("The report is growing");
    expect(draft?.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(draft?.querySelector("button")).toBeNull();
  });

});
