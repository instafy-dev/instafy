import { describe, expect, it } from "vitest";

import type { ChatMessage } from "../../screens/studio/types";
import { mapControllerMessageToChat } from "../conversationMessageUtils";
import {
  countNewUnreadAssistantMessages,
  countNewUnreadConversationMessages,
  isUnreadEligibleAssistantMessage,
  isUnreadEligibleConversationMessage,
} from "../unreadCount";
import { GOAL_STEP_OWNER, storedGoalStep } from "./storedGoalStepFixture";

function createMessage(overrides: Partial<ChatMessage>): ChatMessage {
  return {
    id: "message-id",
    role: "assistant",
    authorId: null,
    content: "",
    timestamp: Date.now(),
    files: null,
    messageType: null,
    metadata: null,
    ...overrides,
  };
}

describe("isUnreadEligibleAssistantMessage", () => {
  it("accepts assistant replies and rejects timeline/status messages", () => {
    expect(isUnreadEligibleAssistantMessage(createMessage({ role: "assistant", messageType: null }))).toBe(true);
    expect(isUnreadEligibleAssistantMessage(createMessage({ role: "assistant", messageType: "runtime_switch" }))).toBe(
      false,
    );
    expect(isUnreadEligibleAssistantMessage(createMessage({ role: "user", messageType: null }))).toBe(false);
  });
});

describe("isUnreadEligibleConversationMessage", () => {
  it("accepts messages from a teammate and rejects the current user's messages", () => {
    expect(
      isUnreadEligibleConversationMessage(
        createMessage({ role: "user", authorId: "teammate" }),
        "current-user",
      ),
    ).toBe(true);
    expect(
      isUnreadEligibleConversationMessage(
        createMessage({ role: "user", authorId: "current-user" }),
        "current-user",
      ),
    ).toBe(false);
  });

  // Every step of a teammate's goal counted as a new message of theirs, up to a hundred for one goal.
  it("leaves out a goal's own next step, but not a goal its owner goes on with by hand", () => {
    const step = mapControllerMessageToChat(storedGoalStep());
    expect(step).toMatchObject({ role: "user", authorId: GOAL_STEP_OWNER });
    expect(isUnreadEligibleConversationMessage(step, "teammate")).toBe(false);
    expect(countNewUnreadConversationMessages([], [step], "teammate")).toBe(0);

    const byHand = mapControllerMessageToChat(storedGoalStep({
      promptMetadata: { goalContinuation: { goalId: "goal-1", turn: 2, source: "manual_resume" } },
    }));
    expect(isUnreadEligibleConversationMessage(byHand, "teammate")).toBe(true);
  });

  it.each([
    ["a scheduled run's prompt", { automation: { id: "1", name: "Morning news" } }],
    ["the turn after space approval", { spaceAccessReply: "537f5bff-a66c-4c12-9769-07575c824507", choiceAnswer: { agentHandle: "octo" } }],
    ["the turn that continues a browser card", { browserRequestOf: "job:1", browserAutoStarted: true }],
    ["the turn that hands back what it found", { browserHandBack: { browserJobId: "1" } }],
  ])("leaves out what else nobody wrote: %s", (_what, prompt) => {
    const message = createMessage({ role: "user", authorId: "teammate", content: "Octo went on", metadata: { prompt_metadata: prompt } });
    expect(isUnreadEligibleConversationMessage(message, "current-user")).toBe(false);
  });

  it("does not treat a user message as unread when its ownership is unknown", () => {
    expect(
      isUnreadEligibleConversationMessage(
        createMessage({ role: "user", authorId: null }),
        "current-user",
      ),
    ).toBe(false);
    expect(
      isUnreadEligibleConversationMessage(
        createMessage({ role: "user", authorId: "teammate" }),
        null,
      ),
    ).toBe(false);
  });

  it("preserves assistant eligibility regardless of the current user", () => {
    expect(
      isUnreadEligibleConversationMessage(
        createMessage({ role: "assistant", authorId: null }),
        "current-user",
      ),
    ).toBe(true);
    expect(
      isUnreadEligibleConversationMessage(
        createMessage({
          role: "assistant",
          authorId: null,
          messageType: "runtime_switch",
        }),
        "current-user",
      ),
    ).toBe(false);
  });
});

describe("countNewUnreadAssistantMessages", () => {
  it("counts only new non-timeline assistant messages", () => {
    const previous = [
      createMessage({ id: "u-1", role: "user", content: "hi", timestamp: 1 }),
      createMessage({ id: "a-1", role: "assistant", messageType: "runtime_switch", content: "switching", timestamp: 2 }),
    ];
    const next = [
      ...previous,
      createMessage({ id: "a-2", role: "assistant", content: "Here is your poem", timestamp: 3 }),
      createMessage({ id: "a-3", role: "assistant", messageType: "todo_list", content: "plan", timestamp: 4 }),
    ];

    expect(countNewUnreadAssistantMessages(previous, next)).toBe(1);
  });

  it("does not recount messages with the same id", () => {
    const previous = [createMessage({ id: "a-1", content: "existing", timestamp: 1 })];
    const next = [...previous, createMessage({ id: "a-1", content: "existing", timestamp: 1 })];
    expect(countNewUnreadAssistantMessages(previous, next)).toBe(0);
  });

  it("uses fallback signature when id is missing", () => {
    const previous = [createMessage({ id: "", content: "same", timestamp: 10 })];
    const next = [
      ...previous,
      createMessage({ id: "", content: "same", timestamp: 10 }),
      createMessage({ id: "", content: "new", timestamp: 11 }),
    ];
    expect(countNewUnreadAssistantMessages(previous, next)).toBe(1);
  });
});

describe("countNewUnreadConversationMessages", () => {
  it("counts a new teammate message and assistant reply, but not the current user's message", () => {
    const previous = [
      createMessage({
        id: "existing",
        role: "user",
        authorId: "teammate",
        content: "Existing",
        timestamp: 1,
      }),
    ];
    const next = [
      ...previous,
      createMessage({
        id: "teammate-new",
        role: "user",
        authorId: "teammate",
        content: "From the other phone",
        timestamp: 2,
      }),
      createMessage({
        id: "own-new",
        role: "user",
        authorId: "current-user",
        content: "From this account",
        timestamp: 3,
      }),
      createMessage({
        id: "assistant-new",
        role: "assistant",
        content: "Assistant reply",
        timestamp: 4,
      }),
    ];

    expect(
      countNewUnreadConversationMessages(previous, next, "current-user"),
    ).toBe(2);
  });
});

// A local test, Nov 3: the line an Undo leaves in a chat's history is kept out
// of the transcript, so nobody can read it; in a chat not on screen it still
// counted as an unread reply, and the chat's tab showed a badge for it.
describe("a line kept out of the transcript", () => {
  const undoLine = createMessage({
    id: "undo-line",
    role: "assistant",
    content: "The person undid the change from “Add a short section to that page.”",
    metadata: { source: "controller", kind: "change_undone", presentation: { hidden: true } },
  });

  it("is never unread", () => {
    expect(isUnreadEligibleAssistantMessage(undoLine)).toBe(false);
    expect(isUnreadEligibleConversationMessage(undoLine, "current-user")).toBe(false);
    expect(countNewUnreadAssistantMessages([], [undoLine])).toBe(0);
    expect(countNewUnreadConversationMessages([], [undoLine], "current-user")).toBe(0);
    const hiddenUnderDetails = createMessage({
      role: "user",
      authorId: "teammate",
      content: "Continue building with what the browser turn found.",
      metadata: { details: { presentation: { hidden: true } } },
    });
    expect(isUnreadEligibleConversationMessage(hiddenUnderDetails, "current-user")).toBe(false);
    // A reply the chat shows still counts.
    expect(countNewUnreadConversationMessages([], [createMessage({ id: "reply", content: "Done." })], "current-user")).toBe(1);
  });
});
