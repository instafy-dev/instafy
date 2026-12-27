// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  forgetPromptsSentFromThisPageForTests,
  recordSendFailedForPromptSentFromThisPage,
  rememberPromptSentFromThisPage,
} from "../../../../conversations/sentPromptRegistry";
import type { ChatMessage } from "../../types";
import { ChoiceQuestionCard } from "../ChoiceQuestionCard";
import { readReplyChoiceQuestion } from "../choiceQuestion";
import {
  ANSWER_OUT_OF_SIGHT_MS,
  ChoiceQuestionHostContext,
  useChoiceQuestionHost,
  type ChoiceQuestionHost,
} from "../choiceQuestionHost";
import type { QueuedChatSendItem } from "../chatSendQueueStorage";
import type { ServerQueuedChatSendItem } from "../useChatServerSendQueue";
import type { SubmitMessageFn } from "../useChatSubmitFlow";

// jsdom has no PointerEvent, so React Aria takes its mouse fallback there. With
// this one it takes the path real browsers do, and tells a finger from a mouse.
class TestPointerEvent extends MouseEvent {
  readonly pointerId = 1;
  readonly pointerType: string;
  readonly width = 20;
  readonly height = 20;
  readonly pressure = 0.5;
  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerType = init.pointerType ?? "mouse";
  }
}

const REPLY: ChatMessage = {
  id: "reply-1",
  role: "assistant",
  authorId: null,
  content:
    "A coin can't be flipped every minute.\n\nThe fastest repeat is every hour. What would you like?\n\n" +
    "1. Every hour (recommended)\n2. Just once, now\n3. Don't set it up",
  timestamp: 1,
  files: null,
  metadata: {
    agent: { handle: "octo" },
    ui: {
      choice: {
        question: "The fastest repeat is every hour. What would you like?",
        options: [{ label: "Every hour", recommended: true }, { label: "Just once, now" }, { label: "Don't set it up" }],
      },
    },
  },
};
const QUESTION = readReplyChoiceQuestion(REPLY)!.question;

const says = (id: string, content: string): ChatMessage => ({
  id, role: "user", authorId: "user-1", content, timestamp: 2, files: null, metadata: null,
});
const queued = (message: string): QueuedChatSendItem => ({
  id: "queued-1", message, editorState: null, createdAt: 2, targetAgentHandles: ["octo"],
  browserPageTarget: null, browserLaunchMode: null,
});

describe("a question with buttons", () => {
  let container: HTMLDivElement;
  let root: Root;
  let host: ChoiceQuestionHost;
  let answerNeedsAi: boolean;
  let settle: (accepted: boolean) => void;
  const submit = vi.fn<SubmitMessageFn>();
  const onAnswer = vi.fn();
  const focusComposer = vi.fn();
  const openMessageMenu = vi.fn();

  type ChatProps = { messages: ChatMessage[]; queuedSends: QueuedChatSendItem[]; canAnswer: boolean };
  let chat: ChatProps;

  function Chat(props: ChatProps) {
    ({ host, answerNeedsAi } = useChoiceQuestionHost({ ...props, submitMessage: submit, onAnswer, focusComposer }));
    return (
      <ChoiceQuestionHostContext.Provider value={host}>
        <div onContextMenu={openMessageMenu}>
          <ChoiceQuestionCard reply={REPLY} question={QUESTION} />
        </div>
      </ChoiceQuestionHostContext.Provider>
    );
  }

  async function render(next: Partial<ChatProps> = {}) {
    chat = { ...chat, ...next };
    await act(async () => root.render(<Chat {...chat} />));
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("PointerEvent", TestPointerEvent);
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    chat = { messages: [REPLY], queuedSends: [], canAnswer: true };
    onAnswer.mockReset();
    focusComposer.mockReset();
    openMessageMenu.mockReset();
    submit.mockReset().mockImplementation(() => new Promise((resolve) => { settle = resolve; }));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    forgetPromptsSentFromThisPageForTests();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  const card = () => container.querySelector<HTMLElement>('[data-testid="choice-question"]');
  const buttons = () => [...container.querySelectorAll<HTMLButtonElement>('[data-testid="choice-question-option"]')];
  const names = () => buttons().map((button) => button.getAttribute("aria-label"));
  const isOpen = () => buttons().length === 3 && buttons().every((button) => !button.disabled);
  const isOff = () => buttons().length === 3 && buttons().every((button) => button.disabled);

  async function press(index: number, pointerType: "mouse" | "touch" = "mouse") {
    for (const type of ["pointerdown", "pointerup", "click"]) {
      await act(async () => {
        buttons()[index]?.dispatchEvent(
          new TestPointerEvent(type, { bubbles: true, cancelable: true, button: 0, detail: 1, pointerType }),
        );
      });
    }
  }

  it("asks in one group named by the question, with each answer on its own button", async () => {
    await render();
    expect(card()?.getAttribute("role")).toBe("group");
    expect(document.getElementById(card()?.getAttribute("aria-labelledby") ?? "")?.textContent).toBe(
      "The fastest repeat is every hour. What would you like?",
    );
    // The recommendation is written out, not only shown by the colour.
    expect(buttons().map((button) => button.textContent)).toEqual([
      "Every hourRecommended", "Just once, now", "Don't set it up",
    ]);
    expect(names()).toEqual(["Every hour, recommended", "Just once, now", "Don't set it up"]);
    expect(isOpen()).toBe(true);
    expect(document.activeElement).toBe(document.body);
  });

  it("sends exactly the button's words to the agent that asked, and leaves the composer's draft alone", async () => {
    await render();
    await press(1);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith(
      { message: "Just once, now", editorState: null, metadata: { choiceAnswer: { agentHandle: "octo" } } },
      expect.objectContaining({ automatic: true }),
    );
    expect(onAnswer).toHaveBeenCalledTimes(1);
  });

  it("shows the answer at once, switches the others off and sends no second one", async () => {
    await render();
    await press(1);
    expect(names()).toEqual(["Every hour, recommended", "Just once, now, picked", "Don't set it up"]);
    expect(isOff()).toBe(true);
    await act(async () => host.answer(REPLY, "Every hour"));
    expect(submit).toHaveBeenCalledTimes(1);

    // Sent, and then in the chat, however long the turn takes.
    await act(async () => settle(true));
    await render({ messages: [REPLY, says("user-2", "Just once, now")] });
    await act(async () => vi.advanceTimersByTimeAsync(ANSWER_OUT_OF_SIGHT_MS * 2));
    expect(names()[1]).toBe("Just once, now, picked");
    expect(isOff()).toBe(true);
  });

  it("gives the cursor back to the message box, but opens no keyboard under a finger", async () => {
    await render();
    await press(0);
    expect(focusComposer).toHaveBeenCalledTimes(1);

    await act(async () => settle(false));
    focusComposer.mockReset();
    await press(0, "touch");
    expect(submit).toHaveBeenCalledTimes(2);
    expect(focusComposer).not.toHaveBeenCalled();
  });

  it("is answered from the keyboard too", async () => {
    await render();
    await act(async () => buttons()[2]?.focus());
    for (const type of ["keydown", "keyup"]) {
      await act(async () => {
        document.activeElement?.dispatchEvent(new KeyboardEvent(type, { key: "Enter", bubbles: true, cancelable: true }));
      });
    }
    expect(submit.mock.calls[0]?.[0]?.message).toBe("Don't set it up");
    expect(focusComposer).toHaveBeenCalledTimes(1);
  });

  it("can be answered again when the message was refused", async () => {
    await render();
    await press(0);
    await act(async () => settle(false));
    expect(names()[0]).toBe("Every hour, recommended");
    expect(isOpen()).toBe(true);
  });

  it("asks for an AI while a press that found none can still be picked again", async () => {
    await render();
    expect(answerNeedsAi).toBe(false);
    submit.mockImplementationOnce(async (_override, options) => {
      options?.onNeedsAi?.();
      return false;
    });
    await press(0);
    expect(answerNeedsAi).toBe(true);
    expect(isOpen()).toBe(true);

    // It stays while the answer is tried again, and goes with the question.
    await press(0);
    expect(answerNeedsAi).toBe(true);
    await render({ messages: [REPLY, says("user-2", "Leave it, thanks")] });
    expect(answerNeedsAi).toBe(false);
  });

  it("asks for no AI when the answer was not sent for another reason, or was sent", async () => {
    await render();
    submit.mockImplementationOnce(async (_override, options) => {
      options?.onNeedsAi?.();
      return false;
    });
    await press(0);
    await press(0);
    await act(async () => settle(false));
    expect(isOpen()).toBe(true);
    expect(answerNeedsAi).toBe(false);
  });

  it("can be answered again when the send broke", async () => {
    submit.mockRejectedValueOnce(new Error("offline"));
    await render();
    await act(async () => expect(host.answer(REPLY, "Every hour")).rejects.toThrow("offline"));
    expect(isOpen()).toBe(true);
  });

  it("stays answered while the press waits in the send queue and moves from there into the chat", async () => {
    submit.mockImplementation(async (_override, options) => {
      options?.onQueued?.();
      return false;
    });
    await render();
    await press(1);
    expect(isOff()).toBe(true);
    await render({ queuedSends: [queued("Just once, now")] });
    await act(async () => vi.advanceTimersByTimeAsync(ANSWER_OUT_OF_SIGHT_MS * 2));
    expect(isOff()).toBe(true);
    // Out of the queue, and not in the chat yet.
    await render({ queuedSends: [] });
    expect(names()[1]).toBe("Just once, now, picked");
    expect(isOff()).toBe(true);
    await render({ messages: [REPLY, says("user-2", "Just once, now")] });
    await act(async () => vi.advanceTimersByTimeAsync(ANSWER_OUT_OF_SIGHT_MS * 2));
    expect(isOff()).toBe(true);
  });

  it("can be answered again once a queued press is taken out of the queue", async () => {
    submit.mockImplementation(async (_override, options) => {
      options?.onQueued?.();
      return false;
    });
    await render();
    await press(1);
    await render({ queuedSends: [queued("Just once, now")] });
    await render({ queuedSends: [] });
    await act(async () => vi.advanceTimersByTimeAsync(ANSWER_OUT_OF_SIGHT_MS + 1));
    expect(isOpen()).toBe(true);
  });

  it("is not answered by a message that could not be sent and is left in the queue", async () => {
    const left: ServerQueuedChatSendItem = {
      ...queued("Every hour"),
      source: "server",
      status: "failed",
      errorMessage: "Not sent because the machine was stopped.",
    };
    await render({ queuedSends: [left] });
    expect(isOpen()).toBe(true);
    await render({ queuedSends: [{ ...left, status: "queued", errorMessage: null }] as ServerQueuedChatSendItem[] });
    expect(names()[0]).toBe("Every hour, recommended, picked");
    expect(isOff()).toBe(true);
    for (const held of [{ needsManualSend: true }, { reason: "You can only read this space." }]) {
      await render({ queuedSends: [{ ...queued("Every hour"), ...held }] });
      expect(isOpen()).toBe(true);
    }
  });

  it("can be answered again once the message that answered it failed to send", async () => {
    const answer = says("user-2", "Just once, now");
    rememberPromptSentFromThisPage(answer);
    await render({ messages: [REPLY, answer] });
    expect(isOff()).toBe(true);
    await act(async () => recordSendFailedForPromptSentFromThisPage(answer));
    expect(isOpen()).toBe(true);
  });

  it("keeps the message's menu away from a finger on an answer, and leaves it to a right-click", async () => {
    await render();
    const contextMenu = async (pointerType: "mouse" | "touch") => {
      const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
      await act(async () => {
        buttons()[0]?.dispatchEvent(new TestPointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerType }));
        buttons()[0]?.dispatchEvent(event);
      });
      return event.defaultPrevented;
    };
    // Android sends one for a long press.
    expect(await contextMenu("touch")).toBe(true);
    expect(openMessageMenu).not.toHaveBeenCalled();
    expect(await contextMenu("mouse")).toBe(false);
    expect(openMessageMenu).toHaveBeenCalledTimes(1);
  });

  it("is switched off for someone who can only read the chat", async () => {
    await render({ canAnswer: false });
    expect(isOff()).toBe(true);
    expect(names()).toEqual(["Every hour, recommended", "Just once, now", "Don't set it up"]);
  });

  it("switches off when anyone writes something else, with no answer shown as picked", async () => {
    await render({ messages: [REPLY, says("user-2", "Every two hours, please")] });
    expect(isOff()).toBe(true);
    expect(names()).toEqual(["Every hour, recommended", "Just once, now", "Don't set it up"]);
  });

  it("tells the chat's rows nothing new while a reply is being written", async () => {
    await render();
    const before = host;
    await render({ messages: [REPLY, { ...REPLY, id: "reply-2", content: "Wor", metadata: null }] });
    await render({ messages: [REPLY, { ...REPLY, id: "reply-2", content: "Working", metadata: null }] });
    expect(host).toBe(before);
  });
});
