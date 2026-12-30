// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ControllerSendQueueEntry } from "../../../../services/runtimeController/sendQueue";
import { resolveChatComposerAffordances } from "../chatComposerAffordances";
import { ChatSendQueueSurface } from "../ChatSendQueueSurface";
import type { QueuedChatSendItem } from "../chatSendQueueStorage";
import { useChatSendQueuePresentation } from "../useChatSendQueuePresentation";
import { mapServerSendQueueEntryToQueuedItem, type ServerQueuedChatSendItem } from "../useChatServerSendQueue";

type SurfaceProps = Parameters<typeof ChatSendQueueSurface>[0];

function buildProps(overrides: Partial<SurfaceProps> = {}): SurfaceProps {
  return {
    totalQueuedCount: 1,
    editingQueuedItem: null,
    chatSendQueueExpanded: false,
    collapsedQueuedMessageSummary: {
      message: "two",
    },
    queueCanSendNow: false,
    chatSendQueueDisplay: [
      {
        id: "queued-1",
        message: "two",
        targetHandles: ["octo"],
      },
    ],
    sendingAttachment: false,
    inputValue: "",
    onToggleExpanded: vi.fn(),
    onSendQueuedMessageNow: vi.fn(),
    onRemoveQueuedItem: vi.fn(),
    onReorderQueuedItem: vi.fn(),
    onEditQueuedMessage: vi.fn(),
    onCancelQueuedEdit: vi.fn(),
    onRequeueEditedMessage: vi.fn(),
    onSendEditedMessageNow: vi.fn(),
    ...overrides,
  };
}

describe("ChatSendQueueSurface", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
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

  it("keeps the collapsed queue behind a counted icon with a complete accessible name", async () => {
    const onToggleExpanded = vi.fn();
    const onEditQueuedMessage = vi.fn();

    await act(async () => {
      root.render(<ChatSendQueueSurface {...buildProps({ onToggleExpanded, onEditQueuedMessage })} />);
    });

    expect(container.textContent).not.toContain("two");
    expect(container.textContent).not.toContain("Reply in progress");
    expect(container.textContent).not.toContain("@octo");
    const summary = container.querySelector('[data-testid="chat-send-queue-agent-summary"]');
    expect(summary?.getAttribute("aria-label")).toBe("Queued messages (1): two");
    expect(summary?.getAttribute("title")).toBe("Queued messages (1): two");
    expect(summary?.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector(`#${summary?.getAttribute("aria-controls")}`)).not.toBeNull();
    expect(summary?.textContent).toBe("1");
    expect(summary?.querySelector('[data-testid="chat-send-queue-icon"]')?.getAttribute("aria-hidden")).toBe("true");

    await act(async () => {
      (summary as HTMLButtonElement).click();
    });

    expect(onToggleExpanded).toHaveBeenCalledTimes(1);
    expect(onEditQueuedMessage).not.toHaveBeenCalled();
  });

  it("caps the visible count without losing the exact accessible count", async () => {
    await act(async () => {
      root.render(<ChatSendQueueSurface {...buildProps({ totalQueuedCount: 137, collapsedQueuedMessageSummary: null })} />);
    });

    const summary = container.querySelector('[data-testid="chat-send-queue-agent-summary"]');
    expect(summary?.textContent).toBe("99+");
    expect(summary?.getAttribute("aria-label")).toBe("Queued messages (137)");
    expect(summary?.getAttribute("title")).toBe("Queued messages (137)");
  });

  it("offers to edit or remove a message only while none is on its way", async () => {
    for (const sendingAttachment of [false, true]) {
      await act(async () => root.render(<ChatSendQueueSurface {...buildProps({
        chatSendQueueExpanded: true, chatSendQueueDisplay: [{ id: "a", message: "Move it", targetHandles: [] }], sendingAttachment,
      })} />));
      for (const control of ["steer", "remove"]) {
        expect(container.querySelector<HTMLButtonElement>(`[data-testid="chat-send-queue-${control}"]`)?.disabled).toBe(sendingAttachment);
      }
    }
  });

  it("says why a message still waits, and calls for action only when there is something to do", async () => {
    const soon = { at: Date.now() + 2_000, wait: 2_000 };
    function Waiting({ item, ...gates }: { item: Partial<QueuedChatSendItem>; aiMissing?: boolean; outOfCredits?: boolean }) {
      const presentation = useChatSendQueuePresentation({
        activeConversationControllerId: "chat", activeConversationRun: null,
        chatSendQueue: [{
          id: "a", message: "Move it", editorState: null, targetAgentHandles: ["octo"],
          browserPageTarget: null, browserLaunchMode: null, createdAt: 0, ...item,
        }],
        currentRuntime: null, hostedRuntimeEnsuring: false, isAssistantTyping: false,
        resolvePromptAgentTargets: () => ({ targetHandles: [] }), runtimeControllerEnabled: true,
        runtimeEnsureError: null, runtimeReady: true, sendingAttachment: false, waitingForPreferredRuntime: false,
        heldMessageRetry: () => ({ waitReason: null }), aiMissing: false, outOfCredits: false, ...gates,
      });
      return <ChatSendQueueSurface {...buildProps({ ...presentation, chatSendQueueExpanded: true, queueCanSendNow: true })} />;
    }
    const trying = "Couldn’t send this yet. Trying again soon.";
    for (const [props, line, action] of [
      [{ item: {} }, null, false],
      [{ item: { retry: soon } }, trying, false],
      // It is on its way, or waits for the agent as any other.
      [{ item: { retry: { ...soon, at: 0 } } }, null, false],
      [{ item: { retry: { ...soon, lacks: "ai" } }, aiMissing: true }, "No AI is set up to send this.", true],
      [{ item: { retry: { ...soon, lacks: "ai" } } }, trying, false],
      [{ item: { retry: { ...soon, lacks: "credits" } }, outOfCredits: true }, "No credits left to send this.", true],
      [{ item: { reason: "You can only read this space." } }, "You can only read this space.", true],
    ] as const) {
      await act(async () => root.render(<Waiting {...props} />));
      const row = container.querySelector('[data-testid="chat-send-queue-item"]')!;
      expect(row.textContent).toBe(`Queued 1 of 1Move it${line ?? ""}Edit`);
      expect(container.querySelector('[data-testid="chat-send-queue-warning"]') !== null).toBe(action);
    }
  });

  it("offers a visible action for a held message only after renewal, leaving other rows alone", async () => {
    const send = vi.fn();
    const waiting = "No Instafy AI prompts left. More are available at noon.";
    function HeldQueue({ reason }: { reason: string | null }) {
      const item = {
        id: "a", message: "Move it", editorState: null, targetAgentHandles: ["octo"],
        browserPageTarget: null, browserLaunchMode: null, createdAt: 0,
      };
      const presentation = useChatSendQueuePresentation({
        activeConversationControllerId: "chat", activeConversationRun: null,
        chatSendQueue: [{ ...item, needsManualSend: true }, { ...item, id: "b" },
          { ...item, id: "personal", targetAgentHandles: ["personal"], needsManualSend: true }],
        currentRuntime: null, hostedRuntimeEnsuring: false, isAssistantTyping: false,
        resolvePromptAgentTargets: () => ({ targetHandles: [] }), runtimeControllerEnabled: true,
        runtimeEnsureError: null, runtimeReady: true, sendingAttachment: false, waitingForPreferredRuntime: false,
        heldMessageRetry: handles => ({ waitReason: handles[0] === "personal" ? null : reason }),
        aiMissing: false, outOfCredits: false,
      });
      return <ChatSendQueueSurface {...buildProps({
        ...presentation, chatSendQueueExpanded: true, queueCanSendNow: true, onSendQueuedMessageNow: send,
      })} />;
    }
    const row = () => container.querySelectorAll('[data-testid="chat-send-queue-item"]');
    const action = (index: number) => row()[index].querySelector<HTMLButtonElement>('[data-testid="chat-send-queue-send-now"]');
    await act(async () => root.render(<HeldQueue reason={waiting} />));
    expect(row()[0].textContent).toContain(waiting);
    expect(action(0)).toBeNull();
    expect(action(1)?.disabled).toBe(false);
    expect(action(2)?.textContent).toBe("Send now");
    expect(row()[2].textContent).not.toContain(waiting);
    await act(async () => root.render(<HeldQueue reason={null} />));
    expect(container.textContent).not.toContain(waiting);
    expect(container.querySelector('[data-testid="chat-send-queue-warning"]')).toBeNull();
    expect(action(0)?.textContent).toBe("Send now");
    expect(action(0)?.disabled).toBe(false);
    expect(send).not.toHaveBeenCalled();
    await act(async () => action(0)?.click());
    expect(send).toHaveBeenCalledExactlyOnceWith("a");
  });

  it("can recheck an unknown allowance without trying to send", async () => {
    const checkAgain = vi.fn();
    const props = buildProps({
      chatSendQueueExpanded: true,
      queueCanSendNow: true,
      chatSendQueueDisplay: [{
        id: "a", message: "Move it", targetHandles: [],
        manualSend: { waitReason: "Message saved.", checkAgain },
      }],
    });
    await act(async () => root.render(<ChatSendQueueSurface {...props} />));
    expect(container.querySelector('[data-testid="chat-send-queue-send-now"]')).toBeNull();
    const refresh = Array.from(container.querySelectorAll("button")).find(el => el.textContent === "Check again");
    // A rapid second tap must not land on the newly enabled send control.
    const edit = container.querySelector('[data-testid="chat-send-queue-steer"]');
    expect(refresh?.parentElement).not.toBe(edit?.parentElement);
    await act(async () => refresh?.click());
    expect(checkAgain).toHaveBeenCalledOnce();
    expect(props.onSendQueuedMessageNow).not.toHaveBeenCalled();
  });

  it("allows saving an edit while its explicit send waits", async () => {
    const props = buildProps({
      editingQueuedItem: { targetAgentHandles: ["octo"] }, inputValue: "A new detail", editingRetry: { waitReason: "Checking AI availability…" },
    });
    await act(async () => root.render(<ChatSendQueueSurface {...props} />));
    expect(container.textContent).toContain("Checking AI availability");
    expect(container.textContent).toContain("Save queue");
    expect(container.textContent).not.toContain("Send now");
    await act(async () => root.render(<ChatSendQueueSurface {...props} editingRetry={{ waitReason: null }} />));
    expect(container.textContent).toContain("Send now");
    expect(props.onSendEditedMessageNow).not.toHaveBeenCalled();
  });

  it("does not leave an empty queue trigger in the toolbar", async () => {
    await act(async () => {
      root.render(<ChatSendQueueSurface {...buildProps({ totalQueuedCount: 0, chatSendQueueDisplay: [] })} />);
    });

    expect(container.querySelector('[data-testid="chat-send-queue-agent-summary"]')).toBeNull();
    expect(container.querySelector('[data-testid="chat-send-queue-icon"]')).toBeNull();
  });

  it("opens the queued list when editing a collapsed multi-message queue", async () => {
    const onToggleExpanded = vi.fn();
    const onEditQueuedMessage = vi.fn();

    await act(async () => {
      root.render(
        <ChatSendQueueSurface
          {...buildProps({
            totalQueuedCount: 2,
            collapsedQueuedMessageSummary: null,
            chatSendQueueDisplay: [
              {
                id: "queued-1",
                message: "one",
                targetHandles: ["octo"],
              },
              {
                id: "queued-2",
                message: "two",
                targetHandles: ["octo"],
              },
            ],
            onToggleExpanded,
            onEditQueuedMessage,
          })}
        />,
      );
    });

    const editButton = container.querySelector('[data-testid="chat-send-queue-steer-collapsed"]');
    expect(editButton).toBeNull();
    expect(container.textContent).toBe("2");
    expect(container.querySelector('[data-testid="chat-send-queue-agent-summary"]')?.getAttribute("aria-label"))
      .toBe("Queued messages (2)");

    await act(async () => {
      (container.querySelector('[data-testid="chat-send-queue-agent-summary"]') as HTMLButtonElement).click();
    });

    expect(onEditQueuedMessage).not.toHaveBeenCalled();
    expect(onToggleExpanded).toHaveBeenCalledTimes(1);
  });

  it("names the expanded list while omitting runtime status and a duplicate count", async () => {
    await act(async () => {
      root.render(
        <ChatSendQueueSurface
          {...buildProps({
            totalQueuedCount: 2,
            chatSendQueueExpanded: true,
            collapsedQueuedMessageSummary: null,
            chatSendQueueDisplay: [
              {
                id: "queued-1",
                message: "how",
                targetHandles: ["octo"],
              },
              {
                id: "queued-2",
                message: "are",
                targetHandles: ["octo"],
              },
            ],
          })}
        />,
      );
    });

    expect(container.textContent).toContain("how");
    expect(container.textContent).toContain("are");
    expect(
      container.querySelector('[data-testid="chat-send-queue-agent-summary"]')?.getAttribute("aria-expanded"),
    ).toBe("true");
    expect(container.textContent).not.toContain("Machine not ready");
    expect(container.textContent).not.toContain("Reconnect");
    expect(container.querySelector('[data-testid="chat-send-queue-runtime-action-expanded"]')).toBeNull();
    expect(container.textContent).not.toContain("@octo");
    expect(container.querySelector('[data-testid="chat-send-queue-panel-header"] h3')?.textContent?.trim()).toBe(
      "Queued messages",
    );
    const panel = container.querySelector('[aria-label="Queued messages"][role="region"]');
    expect(panel?.className).toContain("basis-full");
    expect(panel?.firstElementChild?.className).toContain("max-w-sm");
  });

  it("shows queue editing without a misleading queue toggle", async () => {
    await act(async () => {
      root.render(
        <ChatSendQueueSurface
          {...buildProps({
            totalQueuedCount: 2,
            editingQueuedItem: { targetAgentHandles: ["octo"] },
            chatSendQueueDisplay: [
              {
                id: "queued-1",
                message: "one",
                targetHandles: ["octo"],
              },
              {
                id: "queued-2",
                message: "two",
                targetHandles: ["octo"],
              },
            ],
            collapsedQueuedMessageSummary: null,
          })}
        />,
      );
    });

    expect(container.textContent).toContain("Editing queued message");
    expect(container.querySelector('[data-testid="chat-send-queue-agent-summary"]')).toBeNull();
    expect(container.querySelector('[data-testid="chat-send-queue-icon"]')).toBeNull();
    expect(container.querySelector('[aria-label="Queued messages"][role="region"]')).not.toBeNull();
  });

  it("keeps a preserved draft separate from a queued message awaiting restoration", async () => {
    const onCancelQueuedEdit = vi.fn();
    await act(async () => root.render(<ChatSendQueueSurface {...buildProps({
      editingQueuedItem: { targetAgentHandles: ["octo"], restoreOnly: true },
      inputValue: "Keep this new draft",
      onCancelQueuedEdit,
    })} />));
    expect(container.textContent).toContain("Restore queued message");
    expect(container.textContent).not.toContain("Save queue");
    expect(container.textContent).not.toContain("Send now");
    const retry = Array.from(container.querySelectorAll<HTMLButtonElement>("button"))
      .find(button => button.textContent === "Retry restore")!;
    await act(async () => retry.click());
    expect(onCancelQueuedEdit).toHaveBeenCalledOnce();
  });

  it("disables edit actions during an in-flight queue mutation", async () => {
    await act(async () => root.render(<ChatSendQueueSurface {...buildProps({
      editingQueuedItem: { targetAgentHandles: ["octo"] },
      inputValue: "Updated message", mutationDisabled: true,
    })} />));
    for (const button of container.querySelectorAll<HTMLButtonElement>("button")) {
      expect(button.disabled).toBe(true);
    }
  });

  it("bounds long queued-message previews in the trigger name", async () => {
    const message = "a".repeat(400);
    await act(async () => {
      root.render(
        <ChatSendQueueSurface
          {...buildProps({
            collapsedQueuedMessageSummary: { message },
            chatSendQueueDisplay: [
              {
                id: "queued-1",
                message,
                targetHandles: ["octo"],
              },
            ],
          })}
        />,
      );
    });

    const name = container
      .querySelector('[data-testid="chat-send-queue-agent-summary"]')
      ?.getAttribute("aria-label");
    expect(name).toBe(`Queued messages (1): ${"a".repeat(119)}…`);
    expect(name).not.toContain(message);
  });
});

describe("a message queued behind a turn a person's Stop cut off", () => {
  // What the controller records when it gives the stopped turn up: the
  // messages queued behind it are failed, not sent, with this reason.
  const REASON = "Not sent because the machine was stopped. Send it now if you still need it, or remove it.";
  const entry: ControllerSendQueueEntry = {
    id: "entry-1",
    conversationId: "controller-conversation-1",
    status: "failed",
    queuePosition: 1,
    targetAgentHandles: ["octo"],
    message: { promptText: "Now add a due date to each todo" },
    errorMessage: REASON,
    createdAt: "2026-10-08T12:01:00.000Z",
    dispatchedAt: null,
  };

  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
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

  /** ChatPanel's path from the controller's queue to the open queue panel, with the machine stopped. */
  function StoppedSpaceQueue({
    onSendQueuedMessageNow,
    onRemoveQueuedItem,
    queued = entry,
  }: {
    onSendQueuedMessageNow: (id: string) => void;
    onRemoveQueuedItem: (id: string) => void;
    queued?: ControllerSendQueueEntry;
  }) {
    const chatSendQueue = [queued]
      .map(mapServerSendQueueEntryToQueuedItem)
      .filter((item): item is ServerQueuedChatSendItem => Boolean(item));
    const presentation = useChatSendQueuePresentation({
      activeConversationControllerId: entry.conversationId,
      heldMessageRetry: () => ({ waitReason: null }),
      activeConversationRun: null,
      chatSendQueue,
      aiMissing: false,
      currentRuntime: null,
      hostedRuntimeEnsuring: false,
      isAssistantTyping: false,
      outOfCredits: false,
      resolvePromptAgentTargets: () => ({ targetHandles: [] }),
      runtimeControllerEnabled: true,
      runtimeEnsureError: null,
      runtimeReady: false,
      sendingAttachment: false,
      waitingForPreferredRuntime: false,
    });
    const { queueCanSendNow } = resolveChatComposerAffordances({
      composerGhostSuggestionRemainder: null,
      credentialsReady: true,
      activeConversationControllerId: entry.conversationId,
      imageAttachmentCount: 0,
      deferAiGatesForAmbientParticipation: false,
      inputRequiresAi: false,
      inputValue: "",
      onboardingInputLocked: false,
      outOfCredits: false,
      runtimeControllerEnabled: true,
      queueStatusLabel: presentation.queueStatusLabel,
      sendingAttachment: false,
      sharedBrowserSendBlocked: false,
      submissionPending: false,
      totalQueuedCount: presentation.totalQueuedCount,
      voiceHoldActive: false,
      voiceInputListening: false,
      voiceInputStarting: false,
      voiceInputTranscribing: false,
    });
    return (
      <ChatSendQueueSurface
        {...buildProps({
          totalQueuedCount: presentation.totalQueuedCount,
          chatSendQueueExpanded: true,
          collapsedQueuedMessageSummary: presentation.collapsedQueuedMessageSummary,
          queueCanSendNow,
          chatSendQueueDisplay: presentation.chatSendQueueDisplay,
          onSendQueuedMessageNow,
          onRemoveQueuedItem,
        })}
      />
    );
  }

  it("shows the message with the reason, and lets its sender send it now or remove it", async () => {
    const onSendQueuedMessageNow = vi.fn();
    const onRemoveQueuedItem = vi.fn();
    await act(async () => {
      root.render(
        <StoppedSpaceQueue onSendQueuedMessageNow={onSendQueuedMessageNow} onRemoveQueuedItem={onRemoveQueuedItem} />,
      );
    });

    const row = container.querySelector('[data-testid="chat-send-queue-item"]');
    expect(row?.textContent).toContain("Now add a due date to each todo");
    expect(row?.textContent).toContain(REASON);
    // The reason is cut to one line in the row, so it is the row's tooltip too.
    expect(row?.querySelector(`[title="${REASON}"]`)).not.toBeNull();

    const sendNow = container.querySelector<HTMLButtonElement>('[data-testid="chat-send-queue-send-now"]');
    const remove = container.querySelector<HTMLButtonElement>('[data-testid="chat-send-queue-remove"]');
    expect(sendNow?.getAttribute("aria-label")).toBe("Send queued message 1 now: Now add a due date to each todo");
    expect(sendNow?.disabled).toBe(false);
    expect(remove?.disabled).toBe(false);

    await act(async () => {
      sendNow?.click();
    });
    expect(onSendQueuedMessageNow).toHaveBeenCalledWith("entry-1");
    await act(async () => {
      remove?.click();
    });
    expect(onRemoveQueuedItem).toHaveBeenCalledWith("entry-1");
    expect(container.querySelector('[data-testid="chat-send-queue-steer"]')).not.toBeNull();
  });

  it("shows a goal's waiting turn as the command that started it, with nothing to edit", async () => {
    const goalTurn: ControllerSendQueueEntry = {
      ...entry,
      status: "queued",
      errorMessage: null,
      message: {
        // What the agent is told. The row read all of it, with an Edit button.
        promptText: "Start the active goal: Tidy up the header\n\nWork toward the goal now.",
        metadata: {
          command: { type: "goal" },
          displayContent: "/goal Tidy up the header",
          goal: { id: "goal-1", status: "active", objective: "Tidy up the header" },
        },
      },
    };
    const [onSendQueuedMessageNow, onRemoveQueuedItem] = [vi.fn(), vi.fn()];
    await act(async () => {
      root.render(
        <StoppedSpaceQueue
          queued={goalTurn}
          onSendQueuedMessageNow={onSendQueuedMessageNow}
          onRemoveQueuedItem={onRemoveQueuedItem}
        />,
      );
    });

    const row = container.querySelector('[data-testid="chat-send-queue-item"]');
    expect(row?.textContent).toContain("/goal Tidy up the header");
    expect(row?.textContent).not.toContain("Start the active goal");
    expect(row?.querySelector('[data-testid="chat-send-queue-steer"]')).toBeNull();
    expect(row?.querySelector('[data-testid="chat-send-queue-send-now"]')).not.toBeNull();
    expect(row?.querySelector('[data-testid="chat-send-queue-remove"]')).not.toBeNull();
  });
});
