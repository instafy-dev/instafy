// @vitest-environment jsdom

import { forwardRef, useState, type ComponentProps } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatComposerSurface, type ContinuousTypingControl } from "../ChatComposerSurface";
import { ChatNewMessagesButton } from "../ChatNewMessagesButton";
import { MobileChatDock } from "../MobileChatDock";
import type { ChatRunStopController } from "../useChatRunStop";
import { ConversationSurfaceTabs } from "../../../../workspace/ConversationSurfaceLayout";
import { CHAT_COMPOSER_COLUMN_CLASS_NAME } from "../ChatColumn";
import { deriveChatVoiceComposerViewState } from "../chatVoiceComposerViewState";
import {
  TOUCH_SEND_MODE_HOLD_DELAY_MS,
  createTouchSendModePickerLayout,
  type TouchSendMode,
} from "../touchSendModePicker";

// The mock exposes the folded actions as labelled buttons so "no action
// lost" can be checked by accessible name alone, across inline and menu.
vi.mock("../ComposerActionMenu", () => ({
  ComposerActionMenu: (props: Record<string, unknown>) => (
    <div
      data-testid="mock-composer-action-menu"
      data-upload-image={String(typeof props.onUploadImage === "function")}
      data-upload-image-unavailable={String(props.uploadImageUnavailableReason ?? "")}
      data-insert-suggestion={String(typeof props.onInsertSuggestion === "function")}
      data-trigger-class={String(props.triggerClassName ?? "")}
      data-trigger-icon-class={String(props.triggerIconClassName ?? "")}
    >
      <button type="button" aria-label="Open composer actions" className="mock-menu-trigger" />
      {typeof props.onExpandDraft === "function" ? (
        <button type="button" aria-label="Expand draft" onClick={props.onExpandDraft as () => void} />
      ) : null}
      {typeof props.onUploadImage === "function" ? (
        <button type="button" aria-label="Upload image" data-testid="mock-menu-upload-image" disabled={props.uploadImageDisabled === true} onClick={props.onUploadImage as () => void} />
      ) : null}
      {typeof props.onStartVoiceInput === "function" ? (
        <button type="button" aria-label="Dictate message" data-testid="mock-menu-start-voice" disabled={props.voiceInputDisabled === true} onClick={props.onStartVoiceInput as () => void} />
      ) : null}
      {typeof props.onInsertSuggestion === "function" ? (
        <button type="button" aria-label="Insert suggestion" data-testid="mock-menu-insert-suggestion" />
      ) : null}
    </div>
  ),
}));

vi.mock("../ComposerInviteModal", () => ({
  ComposerInviteModal: () => null,
}));


vi.mock("../ConversationRoster", () => ({
  ConversationRoster: () => <div data-testid="mock-conversation-roster" />,
}));

// Expose microphone identity and styling without invoking speech providers.
vi.mock("../VoiceConversationActionStrip", () => ({
  VoiceConversationActionStrip: (props: Record<string, unknown>) => (
    <div
      data-testid="mock-voice-action-strip"
      data-voice-input-testid={String(props.voiceInputTestId ?? "chat-voice-input-button")}
      data-voice-replies-toggle={String(props.showVoiceRepliesToggle === true)}
      data-voice-interaction-mode={String(props.voiceInteractionMode ?? "hold")}
      data-action-class={String(props.actionClassName ?? "")}
      data-icon-class={String(props.actionIconClassName ?? "")}
    >
      <button type="button" data-testid="mock-voice-tap" onClick={props.onVoiceTap as () => void} />
    </div>
  ),
}));

vi.mock("../../../extensions/ProviderTriggerNotice", () => ({
  ProviderTriggerNotice: () => <div data-testid="mock-provider-trigger-notice" />,
}));

vi.mock("../chat-input/ChatInput", () => ({
  ChatInput: forwardRef(function MockChatInput(_props: Record<string, unknown>, _ref) {
    void _ref;
    return (
      <div
        data-compact={String(_props.compact === true)}
        data-compact-viewport={String(_props.compactViewport === true)}
        data-expanded={String(_props.expanded === true)}
        data-read-only={String(_props.readOnly === true)}
        data-pending-prefix={_props.pendingPrefix as string | undefined}
        data-testid="chat-input"
        onKeyDown={() => {
          if (_props.readOnly) (_props.onReadOnlyKeyDown as (() => void) | undefined)?.();
        }}
      >
        Ask for something…
      </div>
    );
  }),
}));

type ComposerQueueSurfaceProps = ComponentProps<
  typeof ChatComposerSurface
>["queueSurfaceProps"];

function createQueueSurfaceProps(
  overrides: Partial<ComposerQueueSurfaceProps> = {},
): ComposerQueueSurfaceProps {
  return {
    totalQueuedCount: 0,
    editingQueuedItem: null,
    chatSendQueueExpanded: false,
    collapsedQueuedMessageSummary: null,
    queueCanSendNow: false,
    chatSendQueueDisplay: [],
    sendingAttachment: false,
    inputValue: "",
    onToggleExpanded: () => undefined,
    onSendQueuedMessageNow: () => undefined,
    onRemoveQueuedItem: () => undefined,
    onReorderQueuedItem: () => undefined,
    onEditQueuedMessage: () => undefined,
    onCancelQueuedEdit: () => undefined,
    onRequeueEditedMessage: () => undefined,
    onSendEditedMessageNow: () => undefined,
    ...overrides,
  };
}

function SavedMessagesHarness({
  queueCount = 2,
  stashCount = 1,
  initialQueueExpanded = false,
  onQueueExpandedChange,
  onQueueReorder,
  editOnRequest = false,
  chatInputRef,
}: {
  queueCount?: number;
  stashCount?: number;
  initialQueueExpanded?: boolean;
  onQueueExpandedChange?: (expanded: boolean) => void;
  onQueueReorder?: (id: string, targetIndex: number) => void;
  editOnRequest?: boolean;
  chatInputRef?: ComponentProps<typeof ChatComposerSurface>["chatInputRef"];
}) {
  const [queueExpanded, setQueueExpanded] = useState(initialQueueExpanded);
  const [editingQueuedItem, setEditingQueuedItem] = useState<
    ComposerQueueSurfaceProps["editingQueuedItem"]
  >(null);
  const queueItems = Array.from({ length: queueCount }, (_, index) => ({
    id: `queued-${index + 1}`,
    message: `Queued message ${index + 1}`,
    targetHandles: ["octo"],
  }));
  return (
    <ChatComposerSurface
      {...createProps({
        queueSurfaceProps: createQueueSurfaceProps({
          totalQueuedCount: queueCount,
          editingQueuedItem,
          chatSendQueueExpanded: queueExpanded,
          collapsedQueuedMessageSummary:
            queueCount === 1 ? { message: queueItems[0]?.message ?? "Queued message" } : null,
          chatSendQueueDisplay: queueItems,
          onToggleExpanded: () => {
            setQueueExpanded((current) => {
              const next = !current;
              onQueueExpandedChange?.(next);
              return next;
            });
          },
          onEditQueuedMessage: () => {
            if (editOnRequest) {
              setEditingQueuedItem({ targetAgentHandles: ["octo"] });
            }
          },
          onReorderQueuedItem: onQueueReorder ?? (() => undefined),
        }),
        chatInputRef: chatInputRef ?? { current: null },
        stashTrayProps:
          stashCount > 0
            ? ({
                stashes: Array.from({ length: stashCount }, (_, index) => ({
                  id: `stash-${index + 1}`,
                  text: `Saved draft ${index + 1}`,
                })),
                restoredStashId: null,
                onRestore: () => undefined,
                onDelete: () => undefined,
              } as never)
            : null,
      })}
    />
  );
}

function createProps(
  overrides: Partial<ComponentProps<typeof ChatComposerSurface>> = {},
): ComponentProps<typeof ChatComposerSurface> {
  return {
    composerOverlayRef: { current: null },
    composerAutoHidden: false,
    compactBrowserViewport: false,
    onSubmit: (event) => event.preventDefault(),
    queueSurfaceProps: createQueueSurfaceProps(),
    activeGoal: null,
    activeGoalHealth: null,
    onPauseGoal: () => undefined,
    onResumeGoal: () => undefined,
    onClearGoal: () => undefined,
    onHelpUnblockGoal: () => undefined,
    goalDetailsCollapseToken: 0,
    nativeKeyboardOpen: false,
    onboardingInputLocked: false,
    onDragOver: () => undefined,
    onDrop: () => undefined,
    chatInputRef: { current: null },
    chatInputProps: {
      value: "",
      editorState: null,
      placeholder: "Ask for something…",
      agentHandles: [],
      onChange: () => undefined,
      onKeyDown: () => undefined,
    } as never,
    imageInputRef: { current: null },
    onImageInputChange: () => undefined,
    imageAttachments: [],
    onOpenImage: () => undefined,
    onRemoveImageAttachment: () => undefined,
    showVoiceStatus: false,
    voiceStatusMessage: "",
    providerTriggerNoticeProps: null,
    showComposerNavigationButton: false,
    onOpenNavigation: () => undefined,
    hasUnreadChats: false,
    composerActionMenuProps: {} as never,
    onOpenImagePicker: () => undefined,
    sendingAttachment: false,
    showMobileGhostSuggestionAcceptButton: false,
    onAcceptGhostSuggestion: () => undefined,
    showVoicePrimaryAction: true,
    showVoiceSecondaryAction: false,
    voiceConversationActionStripProps: {} as never,
    sendButtonDisabled: false,
    sendButtonVariant: "primary",
    onSendButtonPress: () => undefined,
    composerActionIconClass: "icon",
    inviteModalProps: {} as never,
    ...overrides,
  };
}

function createBlockedGoalProps(): Partial<ComponentProps<typeof ChatComposerSurface>> {
  return {
    activeGoal: {
      id: "goal-1",
      objective: "count to 3",
      status: "blocked",
      doneWhen: null,
      stopWhen: null,
      progressSummary: "Run failed before the goal completed.",
      parentGoalId: null,
      createdAt: "2026-05-26T00:00:00.000Z",
      updatedAt: "2026-05-26T00:00:01.000Z",
      createdBy: "user-1",
      updatedBy: "user-1",
    },
    activeGoalHealth: {
      turnCount: 1,
      maxTurns: 100,
      label: "Blocked",
      detail: "Run failed before the goal completed.",
      tone: "blocked",
      progressRatio: 0.01,
      stagnation: {
        level: "none",
        reason: "none",
        summary: null,
      },
    },
  };
}

function createRunStopController(overrides: Partial<ChatRunStopController> = {}): ChatRunStopController {
  const target = { jobId: "job-1", runId: "run-1", agentHandle: "octo", agentDisplayName: "Octo", initiatingUserId: "viewer" };
  return {
    visible: true, phase: "idle", feedbackId: "stop-feedback", escapeStops: true, targets: [target],
    groups: [{ handle: "octo", label: "Octo", targets: [target] }],
    error: null, confirmationTargets: null,
    requestStop: vi.fn(), confirmStop: vi.fn(), dismissConfirmation: vi.fn(), retry: vi.fn(),
    ...overrides,
  };
}

const touchSendAnchor = {
  left: 268,
  top: 568,
  right: 312,
  bottom: 612,
};

function touchSendTargetCenter(mode: TouchSendMode) {
  const layout = createTouchSendModePickerLayout({
    anchor: touchSendAnchor,
    viewport: { left: 0, top: 0, right: 1024, bottom: 768 },
    primaryMode: mode === "steer" ? "steer" : "send",
    targetSize: 64,
    targetGap: 6,
  });
  const target = layout.targets.find((candidate) => candidate.mode === mode);
  if (!target) {
    throw new Error(`Missing ${mode} touch target`);
  }
  return {
    x: (target.rect.left + target.rect.right) / 2,
    y: (target.rect.top + target.rect.bottom) / 2,
  };
}

function touchPointerEvent(
  type: string,
  {
    pointerId = 7,
    x = 290,
    y = 590,
  }: { pointerId?: number; x?: number; y?: number } = {},
) {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button: 0,
    clientX: x,
    clientY: y,
  });
  Object.defineProperties(event, {
    pointerId: { configurable: true, value: pointerId },
    pointerType: { configurable: true, value: "touch" },
    isPrimary: { configurable: true, value: true },
  });
  return event;
}

describe("ChatComposerSurface", () => {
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
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("keeps the Auto-send button beside the editor and announces the preview without a second visible copy", async () => {
    const onToggleHold = vi.fn();
    const onToggle = vi.fn();
    const prefix = "Switch to navy.";
    const props = createProps({ compactBrowserViewport: true, showVoicePrimaryAction: false });
    props.chatInputProps.value = prefix + " Also check the";
    const renderMode = async (overrides: Partial<ContinuousTypingControl>) => {
      const continuousTyping: ContinuousTypingControl = {
        enabled: true, phase: "pending", prefix, onToggle, onToggleHold, ...overrides,
      };
      await act(async () => root.render(<ChatComposerSurface {...props} continuousTyping={continuousTyping} />));
    };
    const status = () => container.querySelector('[data-testid="chat-continuous-typing"]');
    const input = () => container.querySelector('[data-testid="chat-input"]');
    const hold = () => container.querySelector<HTMLButtonElement>('button[data-testid="chat-continuous-typing-hold"]')!;
    const preview = () => container.querySelector('[data-testid="chat-continuous-typing-prefix"]');
    await renderMode({ enabled: false });
    const editor = input();
    expect(status()).toBeNull();
    await renderMode({});
    expect(preview()?.textContent?.trim()).toBe(prefix);
    expect(preview()?.closest(".sr-only")).not.toBeNull();
    expect(editor!.compareDocumentPosition(status()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(status()?.closest('[data-testid="chat-composer-trailing-controls"]')).not.toBeNull();
    expect(status()?.textContent).not.toContain("Also check");
    expect(hold().textContent).toBe("Auto");
    expect(hold().type).toBe("button");
    expect(hold().getAttribute("aria-label")).toBe("Pause auto-send");
    await renderMode({ recipient: "sage" });
    expect(hold().textContent).toBe("@sage");
    expect(hold().getAttribute("aria-label")).toBe("Pause auto-send to @sage");
    expect(status()?.querySelector('[role="status"]')?.textContent).toContain("@sage");
    await act(async () => hold().click());
    expect(onToggleHold).toHaveBeenCalledTimes(1);
    await renderMode({ phase: "held" });
    expect(status()?.getAttribute("data-state")).toBe("paused");
    expect(preview()).toBeNull();
    expect(hold().textContent).toBe("Auto");
    expect(hold().getAttribute("aria-label")).toBe("Resume auto-send");
    await act(async () => hold().click());
    expect(onToggleHold).toHaveBeenCalledTimes(2);
    await renderMode({ phase: "sending" });
    expect(hold().getAttribute("aria-disabled")).toBe("true");
    await act(async () => hold().click());
    expect(onToggleHold).toHaveBeenCalledTimes(2);
    await renderMode({ phase: "sent" });
    expect(preview()).toBeNull();
    expect(hold().getAttribute("aria-disabled")).toBe("false");
    await renderMode({ phase: "held", message: "Review this request before sending." });
    expect(status()?.getAttribute("data-state")).toBe("attention");
    expect(hold().getAttribute("aria-label")).toBe("Auto-send needs attention");
    expect(hold().getAttribute("aria-haspopup")).toBe("dialog");
    expect(hold().getAttribute("aria-expanded")).toBe("false");
    expect(status()?.querySelector('[role="status"]')?.textContent).toContain("Review this request before sending.");
    expect(container.querySelector(".chat-continuous-notice")).toBeNull();
    await renderMode({ phase: "idle" });
    expect(status()?.getAttribute("data-state")).toBe("active");
    expect(hold().hasAttribute("aria-describedby")).toBe(false);
    expect(preview()).toBeNull();
    await renderMode({ enabled: false });
    expect(status()).toBeNull();
    expect(input()).toBe(editor);
  });

  it("keeps the typed prefix in the editor and announces it only during review", async () => {
    const prefix = "@sage make teh buton blue";
    const props = createProps({ compactBrowserViewport: true, showVoicePrimaryAction: false });
    props.chatInputProps.value = prefix + " then center";
    const renderMode = async (phase: ContinuousTypingControl["phase"]) => {
      const continuousTyping: ContinuousTypingControl = {
        enabled: true, phase, prefix, onToggle: vi.fn(), onToggleHold: vi.fn(),
      };
      await act(async () => root.render(<ChatComposerSurface {...props} continuousTyping={continuousTyping} />));
    };
    const preview = () => container.querySelector('[data-testid="chat-continuous-typing-prefix"]');
    await renderMode("checking");
    const input = container.querySelector<HTMLElement>('[data-testid="chat-input"]')!;
    expect(preview()).toBeNull();
    expect(input.dataset.pendingPrefix).toBeUndefined();
    await renderMode("pending");
    expect(input.dataset.pendingPrefix).toBe(prefix);
    expect(preview()?.textContent).toBe(prefix);
    // jsdom also exercises the fallback for browsers without the Highlight API.
    expect(document.body.textContent).toContain("Sending soon · " + prefix);
    expect(container.textContent).not.toContain("then center");
    await renderMode("sending");
    expect(input.dataset.pendingPrefix).toBe(prefix);
    expect(preview()).toBeNull();
    expect(container.textContent).not.toContain("Sending soon");
    await renderMode("sent");
    expect(input.dataset.pendingPrefix).toBeUndefined();
    expect(container.querySelector('[data-testid="chat-input"]')).toBe(input);
  });

  it("uses one icon Stop for an empty live composer without submitting, losing dictation, or remounting its editor", async () => {
    const controller = createRunStopController();
    const onSubmit = vi.fn((event) => event.preventDefault());
    const onVoiceTap = vi.fn();
    const props = createProps({ composerRunStopController: controller, onSubmit,
      voiceConversationActionStripProps: { onVoiceTap } as never });
    await act(async () => root.render(<ChatComposerSurface {...props} />));
    const input = container.querySelector('[data-testid="chat-input"]');
    const stop = container.querySelector<HTMLButtonElement>('[data-testid="chat-run-stop-button"]')!;
    expect(stop.getAttribute("aria-label")).toBe("Stop");
    expect(stop.title).toBe("Stop (Esc)");
    expect(stop.type).toBe("button");
    expect(stop.textContent).toBe("");
    expect(stop.querySelector("svg rect")).not.toBeNull();
    expect(container.querySelectorAll('[data-testid="chat-run-stop-button"]')).toHaveLength(1);
    expect(container.querySelector('[data-testid="chat-send-button"]')).toBeNull();
    expect(container.querySelector('[data-testid="mock-voice-action-strip"]')).toBeNull();
    expect(container.querySelector('[data-testid="chat-primary-action-status"]')?.textContent).toContain("Stop is available");
    await act(async () => stop.click());
    expect(controller.requestStop).toHaveBeenCalledOnce();
    expect(onSubmit).not.toHaveBeenCalled();
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Dictate message"]')!.click());
    expect(onVoiceTap).toHaveBeenCalledOnce();
    await act(async () => root.render(<ChatComposerSurface {...props}
      chatInputProps={{ ...props.chatInputProps, value: "A follow-up" }} />));
    expect(container.querySelector('[data-testid="chat-input"]')).toBe(input);
    expect(container.querySelector('[data-testid="chat-send-button"]')).not.toBeNull();
    expect(container.querySelectorAll('[data-testid="chat-run-stop-button"]')).toHaveLength(1);
  });

  // The chat's Browser view keeps Escape for the browser (useChatRunStop's `escapeStops`).
  it("leaves Escape out of Stop's words where Escape stops nothing", async () => {
    const status = () => container.querySelector('[data-testid="chat-primary-action-status"]')?.textContent;
    const stop = () => container.querySelector<HTMLButtonElement>('[data-testid="chat-run-stop-button"]')!;
    await act(async () => root.render(<ChatComposerSurface {...createProps({ composerRunStopController: createRunStopController({ escapeStops: false }) })} />));
    expect(status()).toBe("A reply is in progress. Stop is available.");
    expect(stop().title).toBe("Stop");
    await act(async () => root.render(<ChatComposerSurface {...createProps({ composerRunStopController: createRunStopController() })} />));
    expect(status()).toBe("A reply is in progress. Stop is available, or press Escape.");
    expect(stop().title).toBe("Stop (Esc)");
  });

  it("keeps Send beside Stop for an attachment-only draft even while Send is disabled", async () => {
    const props = createProps({ composerRunStopController: createRunStopController(), sendButtonDisabled: true,
      imageAttachments: [{ id: "image-1", previewUrl: "data:image/png;base64,AA==", file: new File(["image"], "photo.png") }] as never });
    await act(async () => root.render(<ChatComposerSurface {...props} />));
    const controls = container.querySelector('[data-testid="chat-composer-trailing-controls"]')!;
    const stop = controls.querySelector('[data-testid="chat-run-stop-button"]')!;
    const send = controls.querySelector<HTMLButtonElement>('[data-testid="chat-send-button"]')!;
    expect(send.disabled).toBe(true);
    expect(stop.compareDocumentPosition(send) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await act(async () => root.render(<ChatComposerSurface {...props} imageAttachments={[]}
      chatInputProps={{ ...props.chatInputProps, value: "  \n " }} />));
    expect(container.querySelector('[data-testid="chat-send-button"]')).toBeNull();
    expect(container.querySelectorAll('[data-testid="chat-run-stop-button"]')).toHaveLength(1);
  });

  it.each(["voiceActionActive", "voiceStarting", "voiceListening", "voiceTranscribing"])(
    "preserves the voice action node with %s when a run starts and a transcript arrives", async (signal) => {
      const props = createProps({ voiceConversationActionStripProps: {
        voiceInteractionMode: "hold", [signal]: true,
      } as never });
      await act(async () => root.render(<ChatComposerSurface {...props} />));
      const microphone = container.querySelector('[data-testid="mock-voice-action-strip"]');
      expect(microphone).not.toBeNull();
      await act(async () => root.render(<ChatComposerSurface {...props}
        composerRunStopController={createRunStopController()}
        chatInputProps={{ ...props.chatInputProps, value: "Partial transcript" }} />));
      expect(container.querySelector('[data-testid="mock-voice-action-strip"]')).toBe(microphone);
      expect(container.querySelectorAll('[data-testid="chat-run-stop-button"]')).toHaveLength(1);
      expect(container.querySelector('[data-testid="chat-send-button"]')).toBeNull();
    },
  );

  it("puts one Stop beside expanded voice controls without replacing recording", async () => {
    const props = createProps({ showVoiceStatus: true, voiceStatusMessage: "Listening…",
      voiceConversationActionStripProps: { voiceInteractionMode: "tap", voiceListening: true } as never });
    await act(async () => root.render(<ChatComposerSurface {...props} />));
    const microphone = container.querySelector('[data-testid="mock-voice-action-strip"]');
    await act(async () => root.render(<ChatComposerSurface {...props} composerRunStopController={createRunStopController()} />));
    expect(container.querySelector('[data-testid="mock-voice-action-strip"]')).toBe(microphone);
    expect(container.querySelector('[data-testid="chat-voice-active-strip"] [data-testid="chat-run-stop-button"]')).not.toBeNull();
    expect(container.querySelectorAll('[data-testid="chat-run-stop-button"]')).toHaveLength(1);
  });

  it.each([
    { controller: createRunStopController({ visible: false }), mutationDisabled: false, accessChecking: false },
    { controller: createRunStopController(), mutationDisabled: true, accessChecking: false },
    { controller: createRunStopController(), mutationDisabled: false, accessChecking: true },
  ])("hides Stop when unavailable or composer access is blocked: %#", async ({ controller, mutationDisabled, accessChecking }) => {
    await act(async () => root.render(<ChatComposerSurface {...createProps({ composerRunStopController: controller, mutationDisabled, accessChecking })} />));
    expect(container.querySelector('[data-testid="chat-run-stop-button"]')).toBeNull();
    expect(container.querySelector('[data-testid="mock-voice-action-strip"]')).not.toBeNull();
  });

  it("keeps pending, requested and retry feedback inside the composer without visible button text", async () => {
    const controller = createRunStopController({ phase: "stopping" });
    const props = createProps({ composerRunStopController: controller });
    await act(async () => root.render(<ChatComposerSurface {...props} />));
    expect(container.querySelector('[data-testid="chat-run-stop-button"]')?.getAttribute("aria-label")).toBe("Stopping…");
    expect(container.querySelector('[data-testid="chat-run-stop-button"]')?.hasAttribute("data-pending")).toBe(true);
    await act(async () => root.render(<ChatComposerSurface {...props} composerRunStopController={{ ...controller, phase: "requested" }} />));
    const requested = container.querySelector<HTMLButtonElement>('[data-testid="chat-run-stop-button"]')!;
    expect(requested.disabled).toBe(true);
    expect(requested.getAttribute("aria-label")).toBe("Stop requested");
    expect(requested.querySelector("svg rect")).not.toBeNull();
    const failed = { ...controller, phase: "error" as const, error: "The stop request timed out. The agent may still be working." };
    await act(async () => root.render(<ChatComposerSurface {...props} composerRunStopController={failed} />));
    const retry = container.querySelector<HTMLButtonElement>('[data-testid="chat-run-stop-button"]')!;
    const feedback = container.querySelector('[data-testid="chat-run-stop-error"]')!;
    expect(retry.getAttribute("aria-label")).toBe("Retry stop");
    expect(retry.textContent).toBe("");
    expect(feedback.closest("form")).not.toBeNull();
    expect(retry.getAttribute("aria-describedby")).toBe(feedback.id);
    await act(async () => retry.click());
    expect(controller.retry).toHaveBeenCalledOnce();
  });

  it("keeps view navigation reachable above the input without submitting or replacing the composer", async () => {
    const onSelect = vi.fn();
    const onSubmit = vi.fn(event => event.preventDefault());
    const props = createProps({ composerAutoHidden: true, compactBrowserViewport: true, onSubmit });
    await act(async () => root.render(<ChatComposerSurface {...props} viewNavigation={<ConversationSurfaceTabs
      presentation="composer" chatPanelId="chat" resources={[{ id: "browser", label: "Browser", panelId: "browser" }]}
      activeId="chat" resourceId="browser" split={false} wide={false} ratio={.55} onSelect={onSelect} onSplitChange={vi.fn()}
    />} />));
    const overlay = container.querySelector<HTMLElement>('[data-testid="chat-composer-overlay"]')!;
    const input = container.querySelector('[data-testid="chat-input"]');
    const tablist = overlay.querySelector('[role="tablist"]')!;
    expect(overlay.className).toContain("translate-y-0");
    expect(overlay.style.transform).toBe("");
    expect(tablist.compareDocumentPosition(input!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    await act(async () => overlay.querySelector<HTMLButtonElement>('[data-testid="conversation-subtab-browser"]')!.click());
    expect(onSelect).toHaveBeenCalledWith("browser");
    expect(onSubmit).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="chat-input"]')).toBe(input);
    await act(async () => root.render(<ChatComposerSurface {...props} />));
    expect(container.querySelector('[role="tablist"]')).toBeNull();
    expect(overlay.className).toContain("translate-y-full");
    expect(overlay.style.transform).toBe("");
  });

  it("shows no browser page strip, whatever browser state its caller once passed", async () => {
    // The chat used to repeat the browser's tabs above the composer. The
    // view selector's Browser tab and the pane's own tab picker cover it.
    const legacyDock = {
      browserDockProps: {
        renderModal: false, browserSessionOpen: true, showBrowserSessionPageStrip: true, hasHiddenBrowserSession: false,
        browserSessionPages: [{ id: "page-1", url: "https://www.visitlisboa.com/", host: "www.visitlisboa.com",
          label: "Results for Belém Tower", title: "Results for Belém Tower", lastReferencedAt: 1, isActive: true }],
        pendingBrowserLaunchMode: null, onSelectBrowserSessionPage: vi.fn(), onToggleBrowserSession: vi.fn(),
        onClearPendingNewBrowserSession: vi.fn(), onBrowserSessionOpenChange: vi.fn(), onBrowserRuntimeIdResolved: vi.fn(),
        projectId: null, preferredRuntimeId: null, browserSessionExpandRequestToken: 0,
      },
    };
    await act(async () => root.render(<ChatComposerSurface {...createProps(legacyDock as never)} />));
    expect(container.querySelector('[data-testid="browser-session-page-strip"]')).toBeNull();
    expect(container.querySelector('[data-testid="browser-session-page-chip"]')).toBeNull();
    expect(container.textContent).not.toContain("Results for Belém Tower");
  });

  it("names a pending new tab as one removable token in the composer's own row", async () => {
    const onCancel = vi.fn();
    const onSubmit = vi.fn((event) => event.preventDefault());
    const props = createProps({ onSubmit, replyContext: <div data-testid="reply-context" /> });
    await act(async () => root.render(<ChatComposerSurface {...props} pendingNewTab={{ onCancel }} />));
    const token = container.querySelector<HTMLElement>('[data-testid="composer-new-tab-token"]')!;
    expect(token).not.toBeNull();
    expect(token.textContent).toBe("New tab for the next message");
    // It sits in the composer's own row, after the reply recipient and above the input.
    expect(container.querySelector('[data-testid="chat-composer-joined-toolbar"]')!.contains(token)).toBe(true);
    const form = container.querySelector("form")!;
    expect(form.contains(token)).toBe(true);
    expect(container.querySelector('[data-testid="reply-context"]')!.compareDocumentPosition(token))
      .toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(token.compareDocumentPosition(container.querySelector('[data-testid="chat-input"]')!))
      .toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    const cancel = token.querySelector<HTMLButtonElement>('button[aria-label="Cancel new tab"]')!;
    expect(cancel.type).toBe("button");
    expect(cancel.className).toContain("pointer-coarse:min-h-11");
    await act(async () => cancel.click());
    expect(onCancel).toHaveBeenCalledOnce();
    expect(onSubmit).not.toHaveBeenCalled();
    await act(async () => root.render(<ChatComposerSurface {...props} pendingNewTab={null} />));
    expect(container.querySelector('[data-testid="composer-new-tab-token"]')).toBeNull();
  });

  it("hides a wide composer with the class alone, without an inline transform", async () => {
    const props = createProps({ composerAutoHidden: true, compactBrowserViewport: false });
    await act(async () => root.render(<ChatComposerSurface {...props} />));
    const overlay = container.querySelector<HTMLElement>('[data-testid="chat-composer-overlay"]')!;
    expect(overlay.className).toContain("translate-y-full");
    expect(overlay.style.transform).toBe("");
  });

  it("offers Expand draft only once there is a draft to expand", async () => {
    const props = createProps();
    await act(async () => root.render(<ChatComposerSurface {...props} />));
    expect(container.querySelector('[aria-label="Expand draft"]')).toBeNull();
    await act(async () => root.render(<ChatComposerSurface {...props} chatInputProps={{ ...props.chatInputProps, value: "  \n " }} />));
    expect(container.querySelector('[aria-label="Expand draft"]')).toBeNull();
    await act(async () => root.render(<ChatComposerSurface {...props} chatInputProps={{ ...props.chatInputProps, value: "A longer plan" }} />));
    expect(container.querySelector('[aria-label="Expand draft"]')).not.toBeNull();
    // Pictures alone are a draft too.
    await act(async () => root.render(<ChatComposerSurface {...props}
      imageAttachments={[{ id: "image-1", previewUrl: "data:image/png;base64,AA==", file: new File(["image"], "photo.png") }] as never} />));
    expect(container.querySelector('[aria-label="Expand draft"]')).not.toBeNull();
  });

  it("expands in place and collapses with Escape without remounting the editor or attachments", async () => {
    const base = createProps({ imageAttachments: [{ id: "image-1", previewUrl: "data:image/png;base64,AA==", file: new File(["image"], "photo.png") }] as never });
    const props = { ...base, chatInputProps: { ...base.chatInputProps, value: "A longer plan" } };
    await act(async () => root.render(<ChatComposerSurface {...props} />));
    const input = container.querySelector('[data-testid="chat-input"]');
    const preview = container.querySelector('[data-testid="chat-image-upload-preview"]');
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Expand draft"]')!.click());
    expect(input?.getAttribute("data-expanded")).toBe("true");
    expect(container.querySelector('[data-testid="chat-input"]')).toBe(input);
    expect(container.querySelector('[data-testid="chat-image-upload-preview"]')).toBe(preview);
    await act(async () => input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect(input?.getAttribute("data-expanded")).toBe("false");
    expect(container.querySelector('[data-testid="chat-input"]')).toBe(input);
    expect(container.querySelector('[data-testid="chat-image-upload-preview"]')).toBe(preview);
  });

  it("keeps a jump to the latest reply inside the expanded draft and collapses without submitting", async () => {
    const jump = vi.fn();
    const onSubmit = vi.fn();
    const base = createProps({ onSubmit, aboveComposer: collapseDraft => (
      <ChatNewMessagesButton onPress={() => { collapseDraft(); jump(); }} />
    ) });
    await act(async () => root.render(<ChatComposerSurface {...base}
      chatInputProps={{ ...base.chatInputProps, value: "Keep my draft" }} />));
    const input = container.querySelector('[data-testid="chat-input"]');
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Expand draft"]')!.click());
    const action = container.querySelector<HTMLButtonElement>('[data-testid="chat-new-messages"]')!;
    expect(action.closest("form")).not.toBeNull();
    await act(async () => action.click());
    expect(jump).toHaveBeenCalledOnce();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="chat-input"]')).toBe(input);
    expect(input?.getAttribute("data-expanded")).toBe("false");
  });

  it("keeps expansion scoped to the current draft", async () => {
    const base = createProps();
    const props = { ...base, chatInputProps: { ...base.chatInputProps, value: "A longer plan" } };
    await act(async () => root.render(<ChatComposerSurface {...props} />));
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Expand draft"]')!.click());
    expect(container.querySelector('[aria-label="Collapse draft"]')).not.toBeNull();
    await act(async () => root.render(<ChatComposerSurface {...props} chatInputProps={{ ...props.chatInputProps, draftKey: "another-chat" }} />));
    expect(container.querySelector('[aria-label="Collapse draft"]')).toBeNull();
  });

  // The voice flags come from the real view state so the layout tests run
  // through the gate the founder hits: on a voice-capable client (web speech
  // in Chromium) the mic is the "primary action" while the draft is empty and
  // steps back to "secondary" once there is a payload; on a client without
  // voice both flags are false throughout. Explicit overrides still win.
  function voiceFlagsFor(voiceInputSupported: boolean, value: string) {
    const state = deriveChatVoiceComposerViewState({
      chatVoiceInteractionMode: "hold",
      composerHasSendPayload: value.trim().length > 0,
      continuousAwaitingAssistantReply: false,
      continuousConversationActive: false,
      continuousPauseMessage: null,
      continuousVoiceResolving: false,
      voiceHoldActive: false,
      voiceInputListening: false,
      voiceInputStarting: false,
      voiceInputSupported,
      voiceInputTranscript: "",
      voiceInputTranscribing: false,
    });
    return {
      showVoicePrimaryAction: state.showVoicePrimaryAction,
      showVoiceSecondaryAction: state.showVoiceSecondaryAction,
    };
  }

  function renderLayout(
    overrides: Partial<ComponentProps<typeof ChatComposerSurface>> = {},
    { voiceInputSupported = true }: { voiceInputSupported?: boolean } = {},
  ) {
    const base = createProps();
    const value = (overrides.chatInputProps as { value?: string } | undefined)?.value ?? "";
    return root.render(
      <ChatComposerSurface
        {...base}
        {...voiceFlagsFor(voiceInputSupported, value)}
        {...overrides}
        chatInputProps={{ ...base.chatInputProps, ...(overrides.chatInputProps ?? {}) }}
      />,
    );
  }

  function layoutNodes() {
    return {
      textRow: container.querySelector('[data-testid="chat-composer-text-row"]'),
      leading: container.querySelector('[data-testid="chat-composer-leading-controls"]'),
      trailing: container.querySelector('[data-testid="chat-composer-trailing-controls"]'),
      menu: container.querySelector('[data-testid="mock-composer-action-menu"]'),
      navigation: container.querySelector('[data-testid="chat-composer-navigation-button"]'),
      send: container.querySelector('[data-testid="chat-send-button"]'),
      image: container.querySelector('[data-testid="chat-image-upload-button"]'),
      wand: container.querySelector('[data-testid="chat-accept-suggestion-button"]'),
      voice: container.querySelector('[data-testid="mock-voice-action-strip"]'),
    };
  }

  it.each([
    { viewport: "wide", compactBrowserViewport: false },
    { viewport: "narrow", compactBrowserViewport: true },
  ])("keeps image upload in the + menu and one microphone at rest on $viewport layouts", async ({ compactBrowserViewport }) => {
    const onOpenImagePicker = vi.fn();
    await act(async () => renderLayout({ compactBrowserViewport, onOpenImagePicker }));
    const nodes = layoutNodes();
    expect(nodes.textRow?.className.split(" ")).toContain("items-end");
    expect(nodes.leading?.contains(nodes.menu)).toBe(true);
    expect(nodes.image).toBeNull();
    expect(nodes.menu?.getAttribute("data-upload-image")).toBe("true");
    expect(nodes.trailing?.contains(nodes.voice)).toBe(true);
    expect(nodes.send).toBeNull();
    expect(nodes.wand).toBeNull();
    expect(container.querySelector('[data-testid="chat-image-upload-input"]')).not.toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="mock-menu-upload-image"]')?.click());
    expect(onOpenImagePicker).toHaveBeenCalledTimes(1);
  });

  it("offers only the image types Storage takes, and turns uploads off when it can't store them", async () => {
    await act(async () => renderLayout());
    const input = container.querySelector<HTMLInputElement>('[data-testid="chat-image-upload-input"]');
    expect(input?.accept).toBe("image/png,image/jpeg,image/webp,image/gif");
    expect(input?.disabled).toBe(false);

    await act(async () => renderLayout({ imageUploadUnavailableReason: "This server can't store attachments." }));
    const menu = layoutNodes().menu;
    expect(menu?.getAttribute("data-upload-image-unavailable")).toBe("This server can't store attachments.");
    expect(container.querySelector<HTMLButtonElement>('[data-testid="mock-menu-upload-image"]')?.disabled).toBe(true);
    expect(container.querySelector<HTMLInputElement>('[data-testid="chat-image-upload-input"]')?.disabled).toBe(true);
  });

  it("says a send is on its way and keeps its images in place until they are stored", async () => {
    const uploading = { id: "image-1", file: new File(["image"], "shot.png", { type: "image/png" }), previewUrl: "blob:shot", sending: true };
    const later = { id: "image-2", file: new File([new Uint8Array(3 * 1024 * 1024)], "later.png", { type: "image/png" }), previewUrl: "blob:later" };
    const onRemoveImageAttachment = vi.fn();
    await act(async () => renderLayout({ imageAttachments: [uploading, later], onRemoveImageAttachment, sendingAttachment: true }));

    const tray = container.querySelector('[data-testid="chat-image-upload-preview"]');
    expect(tray?.getAttribute("aria-busy")).toBe("true");
    const status = container.querySelector('[data-testid="chat-image-upload-status"]');
    expect(status?.getAttribute("role")).toBe("status");
    expect(status?.getAttribute("aria-live")).toBe("polite");
    expect(status?.textContent).toBe("Sending your message with 1 image\u2026");
    const [first, second] = [...container.querySelectorAll<HTMLButtonElement>('[data-testid="chat-image-upload-remove"]')];
    expect(first.disabled).toBe(true);
    // An image staged after the send began can still be removed.
    expect(second.disabled).toBe(false);
    expect(tray?.textContent).toContain("3.0 MB");
    await act(async () => second.click());
    expect(onRemoveImageAttachment).toHaveBeenCalledExactlyOnceWith("image-2");

    // The status region stays mounted (and quiet) between sends.
    await act(async () => renderLayout({ imageAttachments: [later] }));
    const idle = container.querySelector('[data-testid="chat-image-upload-status"]');
    expect(idle?.textContent).toBe("");
    expect(container.querySelector('[data-testid="chat-image-upload-preview"]')?.hasAttribute("aria-busy")).toBe(false);
  });

  function createPageAttachment(
    overrides: Partial<ComponentProps<typeof ChatComposerSurface>["imageAttachments"][number]> = {},
  ): ComponentProps<typeof ChatComposerSurface>["imageAttachments"][number] {
    return {
      id: "page-1",
      file: new File(["# Release notes"], "page-docs.example.md", { type: "text/markdown" }),
      previewUrl: "",
      page: {
        url: "https://docs.example/releases",
        host: "docs.example",
        title: "Release notes",
        readAt: "2026-10-26T10:00:00.000Z",
        viewer: "personal",
      },
      ...overrides,
    };
  }

  it.each(["personal", "shared"] as const)("keeps a %s browser page above the input without treating it as an image", async (viewer) => {
    const page = createPageAttachment();
    page.page = { ...page.page!, viewer, title: viewer === "shared" ? "" : "Release notes" };
    const onRemoveImageAttachment = vi.fn();
    const onOpenImage = vi.fn();
    await act(async () => renderLayout({ imageAttachments: [page], onRemoveImageAttachment, onOpenImage }));

    const trays = container.querySelectorAll('[data-testid="chat-image-upload-preview"]');
    expect(trays).toHaveLength(1);
    const tray = trays[0];
    const input = container.querySelector('[data-testid="chat-input"]')!;
    expect(tray.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const row = tray.querySelector('[data-testid="chat-sent-page-attachment"]')!;
    expect(row.textContent).toContain(viewer === "shared" ? "docs.example" : "Release notes");
    expect(row.textContent).toContain(`Page from docs.example · ${viewer === "personal" ? "This device" : "This space"}'s browser · 1 KB`);
    expect(row.querySelector('[title="https://docs.example/releases"]')).not.toBeNull();
    expect(tray.querySelector("img")).toBeNull();
    expect(tray.querySelector('[data-testid^="chat-image-upload-preview-item-"]')).toBeNull();
    expect(layoutNodes().send).not.toBeNull();
    const remove = row.querySelector<HTMLButtonElement>('[aria-label="Remove page"]')!;
    expect(remove.disabled).toBe(false);
    await act(async () => remove.click());
    expect(onRemoveImageAttachment).toHaveBeenCalledExactlyOnceWith("page-1");
    expect(onOpenImage).not.toHaveBeenCalled();
  });

  it.each([false, true])("shares one tray for pages and images without losing preview or remove actions (compact=%s)", async (compactBrowserViewport) => {
    const image = { id: "image-1", file: new File(["image"], "shot.png", { type: "image/png" }), previewUrl: "blob:shot" };
    const onRemoveImageAttachment = vi.fn();
    const onOpenImage = vi.fn();
    await act(async () => renderLayout({
      compactBrowserViewport,
      imageAttachments: [createPageAttachment(), image],
      onRemoveImageAttachment,
      onOpenImage,
    }));

    expect(container.querySelectorAll('[data-testid="chat-image-upload-preview"]')).toHaveLength(1);
    const tray = container.querySelector('[data-testid="chat-image-upload-preview"]')!;
    expect(tray.compareDocumentPosition(container.querySelector('[data-testid="chat-input"]')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(tray.querySelectorAll('[data-testid="chat-sent-page-attachment"]')).toHaveLength(1);
    expect(tray.querySelectorAll("img")).toHaveLength(1);
    expect(tray.querySelector("img")?.getAttribute("alt")).toBe("shot.png");
    await act(async () => tray.querySelector<HTMLButtonElement>('[data-testid^="chat-image-upload-preview-item-"]')!.click());
    expect(onOpenImage).toHaveBeenCalledExactlyOnceWith("blob:shot", "shot.png");
    await act(async () => {
      tray.querySelector<HTMLButtonElement>('[aria-label="Remove page"]')!.click();
      tray.querySelector<HTMLButtonElement>('[aria-label="Remove image"]')!.click();
    });
    expect(onRemoveImageAttachment.mock.calls).toEqual([["page-1"], ["image-1"]]);
  });

  it.each([
    { sendingPages: 1, sendingImage: false, statusText: "Sending your message with 1 page…" },
    { sendingPages: 2, sendingImage: false, statusText: "Sending your message with 2 pages…" },
    { sendingPages: 1, sendingImage: true, statusText: "Sending your message with 2 attachments…" },
  ])("announces $statusText while keeping later attachments removable", async ({ sendingPages, sendingImage, statusText }) => {
    const pages = Array.from({ length: sendingPages }, (_, index) => createPageAttachment({ id: `page-${index + 1}`, sending: true }));
    const image = { id: "image-1", file: new File(["image"], "shot.png", { type: "image/png" }), previewUrl: "blob:shot", sending: sendingImage };
    const later = createPageAttachment({ id: "later-page" });
    const onRemoveImageAttachment = vi.fn();
    await act(async () => renderLayout({ imageAttachments: [...pages, image, later], sendingAttachment: true, onRemoveImageAttachment }));

    const tray = container.querySelector('[data-testid="chat-image-upload-preview"]')!;
    expect(tray.getAttribute("aria-busy")).toBe("true");
    expect(container.querySelectorAll('[data-testid="chat-image-upload-preview"]')).toHaveLength(1);
    const status = tray.querySelector('[data-testid="chat-image-upload-status"]')!;
    expect(status.textContent).toBe(statusText);
    expect(status.getAttribute("role")).toBe("status");
    expect(status.getAttribute("aria-live")).toBe("polite");
    expect(tray.querySelector('[data-testid="chat-image-upload-list"]')?.contains(status)).toBe(false);
    const removePages = [...tray.querySelectorAll<HTMLButtonElement>('[aria-label="Remove page"]')];
    expect(removePages.slice(0, sendingPages).every((button) => button.disabled)).toBe(true);
    expect(tray.querySelector<HTMLButtonElement>('[aria-label="Remove image"]')?.disabled).toBe(sendingImage);
    expect(removePages[sendingPages].disabled).toBe(false);
    await act(async () => removePages[sendingPages].click());
    expect(onRemoveImageAttachment).toHaveBeenCalledExactlyOnceWith("later-page");

    await act(async () => renderLayout({ imageAttachments: [later] }));
    expect(container.querySelector('[data-testid="chat-image-upload-status"]')).toBe(status);
    expect(status.textContent).toBe("");
    expect(tray.hasAttribute("aria-busy")).toBe(false);
  });

  it("keeps composer height stable when the chat panel reserves the iPhone safe area", async () => {
    await act(async () => renderLayout({ panelOwnsSafeArea: true, nativeKeyboardOpen: true }));
    const form = layoutNodes().textRow!.closest("form")!;
    expect(form.style.paddingBottom).toBe("0.5rem");
    await act(async () => renderLayout({ panelOwnsSafeArea: true, nativeKeyboardOpen: false }));
    expect(form.style.paddingBottom).toBe("0.5rem");
  });

  it("owns the chat safe area and retains composer controls across keyboard transitions", async () => {
    await act(async () => renderLayout({ compactBrowserViewport: true }));
    const before = layoutNodes();
    const input = container.querySelector('[data-testid="chat-input"]');
    const editorWrapper = input?.parentElement;
    const surface = layoutNodes().textRow!.closest("form")!;
    expect(surface.style.paddingBottom).toContain("--instafy-safe-area-inset-bottom");
    await act(async () => renderLayout({ compactBrowserViewport: true, nativeKeyboardOpen: true }));
    expect(layoutNodes().textRow!.closest("form")).toBe(surface);
    expect(surface.style.paddingBottom).toBe("0.5rem");
    expect(layoutNodes()).toEqual(before);
    expect(container.querySelector('[data-testid="chat-input"]')).toBe(input);
    expect(input?.parentElement).toBe(editorWrapper);
    await act(async () => renderLayout({ compactBrowserViewport: true, nativeKeyboardOpen: false }));
    expect(surface.style.paddingBottom).toContain("--instafy-safe-area-inset-bottom");
    expect(layoutNodes()).toEqual(before);
  });

  describe.each([
    { client: "a voice-capable client", voiceInputSupported: true },
    { client: "a client without voice", voiceInputSupported: false },
  ])("on $client", ({ voiceInputSupported }) => {
    it.each([
      { viewport: "wide", compactBrowserViewport: false },
      { viewport: "narrow", compactBrowserViewport: true },
    ])("preserves the editor and control groups while the primary slot changes on $viewport layouts", async ({ compactBrowserViewport }) => {
      const renderDraft = (value: string) => renderLayout({
        compactBrowserViewport,
        showComposerNavigationButton: true,
        chatInputProps: { value } as never,
        sendButtonVariant: value.trim() ? "primary" : "ghost",
      }, { voiceInputSupported });
      await act(async () => renderDraft(""));
      const idle = layoutNodes();
      const input = container.querySelector('[data-testid="chat-input"]');
      const wrapper = input?.parentElement;
      expect(idle.send === null).toBe(voiceInputSupported);
      expect(idle.voice !== null).toBe(voiceInputSupported);

      let previousSend = idle.send;
      for (const value of ["a", "a\nb\nc", "", "   "]) {
        await act(async () => renderDraft(value));
        const nodes = layoutNodes();
        const hasPayload = value.trim().length > 0;
        expect(container.querySelector('[data-testid="chat-input"]')).toBe(input);
        expect(input?.parentElement).toBe(wrapper);
        expect(nodes.textRow).toBe(idle.textRow);
        expect(nodes.leading).toBe(idle.leading);
        expect(nodes.trailing).toBe(idle.trailing);
        expect(nodes.menu).toBe(idle.menu);
        expect(nodes.navigation).toBe(idle.navigation);
        expect(nodes.image).toBeNull();
        expect(nodes.send !== null).toBe(hasPayload || !voiceInputSupported);
        expect(nodes.voice !== null).toBe(!hasPayload && voiceInputSupported);
        expect(Number(nodes.send !== null) + Number(nodes.voice !== null)).toBe(1);
        if (previousSend && nodes.send) expect(nodes.send).toBe(previousSend);
        previousSend = nodes.send;
        if (nodes.send) expect(nodes.send.getAttribute("data-send-rest")).toBe(hasPayload ? "false" : "true");
      }
    });
  });

  it("offers Send for an image-only draft and returns to the microphone after removal", async () => {
    const attachment = { id: "image-1", file: new File(["image"], "mock.png", { type: "image/png" }), previewUrl: "blob:mock-image" };
    await act(async () => renderLayout());
    const input = container.querySelector('[data-testid="chat-input"]');
    await act(async () => renderLayout({ imageAttachments: [attachment], sendButtonVariant: "primary" }));
    expect(layoutNodes().send).not.toBeNull();
    expect(layoutNodes().voice).toBeNull();
    expect(container.querySelector('[data-testid="chat-image-upload-preview"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="chat-input"]')).toBe(input);
    await act(async () => renderLayout());
    expect(layoutNodes().send).toBeNull();
    expect(layoutNodes().voice).not.toBeNull();
    expect(container.querySelector('[data-testid="chat-input"]')).toBe(input);
  });

  it.each([false, true])("keeps image upload and suggestion acceptance in the menu (compact=%s)", async (compactBrowserViewport) => {
    await act(async () => renderLayout({
      compactBrowserViewport,
      showMobileGhostSuggestionAcceptButton: true,
      chatInputProps: { value: "Hel" } as never,
      sendButtonVariant: "primary",
    }));
    const nodes = layoutNodes();
    expect(nodes.image).toBeNull();
    expect(nodes.wand).toBeNull();
    expect(nodes.menu?.getAttribute("data-upload-image")).toBe("true");
    expect(nodes.menu?.getAttribute("data-insert-suggestion")).toBe("true");
    expect(nodes.trailing?.contains(nodes.send)).toBe(true);
    expect(nodes.voice).toBeNull();
  });

  it.each(["voiceActionActive", "voiceListening", "voiceStarting", "voiceTranscribing"])(
    "retains the held microphone when %s is the remaining capture signal",
    async (captureSignal) => {
      const renderCapture = (value: string, active: boolean) => renderLayout({
        chatInputProps: { value } as never,
        showVoiceStatus: active,
        voiceStatusMessage: "Listening. Speak now and release to stop.",
        voiceConversationActionStripProps: {
          voiceInteractionMode: "hold",
          [captureSignal]: active,
        } as never,
      });
      await act(async () => renderCapture("", false));
      const mic = layoutNodes().voice;
      const trailing = layoutNodes().trailing;
      const input = container.querySelector('[data-testid="chat-input"]');
      expect(mic).not.toBeNull();
      await act(async () => renderCapture("", true));
      await act(async () => renderCapture("transcribed words", true));
      expect(layoutNodes().voice).toBe(mic);
      expect(layoutNodes().trailing).toBe(trailing);
      expect(layoutNodes().send).toBeNull();
      expect(container.querySelector('[data-testid="chat-voice-active-strip"]')).toBeNull();
      expect(container.querySelector('[data-testid="chat-input"]')).toBe(input);
      await act(async () => renderCapture("", true));
      expect(layoutNodes().voice).toBe(mic);
      expect(layoutNodes().trailing).toBe(trailing);
      expect(layoutNodes().send).toBeNull();
      expect(container.querySelector('[data-testid="chat-input"]')).toBe(input);
      await act(async () => renderCapture("transcribed words", false));
      expect(layoutNodes().voice).toBeNull();
      expect(layoutNodes().send).not.toBeNull();
      expect(container.querySelector('[data-testid="chat-input"]')).toBe(input);
    },
  );

  it("keeps Send available when continuous voice is paused with a status notice and a draft", async () => {
    const paused = deriveChatVoiceComposerViewState({
      chatVoiceInteractionMode: "continuous",
      composerHasSendPayload: true,
      continuousAwaitingAssistantReply: false,
      continuousConversationActive: false,
      continuousPauseMessage: "Continuous voice paused. Start again when ready.",
      continuousVoiceResolving: false,
      voiceHoldActive: false,
      voiceInputListening: false,
      voiceInputStarting: false,
      voiceInputSupported: true,
      voiceInputTranscript: "",
      voiceInputTranscribing: false,
    });
    await act(async () => renderLayout({
      chatInputProps: { value: "My unfinished message" } as never,
      showVoicePrimaryAction: paused.showVoicePrimaryAction,
      showVoiceSecondaryAction: paused.showVoiceSecondaryAction,
      showVoiceStatus: paused.showVoiceStatus,
      voiceStatusMessage: paused.voiceStatusMessage,
      voiceConversationActionStripProps: {
        voiceInteractionMode: "continuous",
        voiceActionActive: paused.voiceActionActive,
        voiceListening: false,
        voiceStarting: false,
        voiceTranscribing: false,
      } as never,
    }));
    expect(paused.showVoiceStatus).toBe(true);
    expect(layoutNodes().send).not.toBeNull();
    expect(layoutNodes().voice).toBeNull();
    expect(container.querySelector('[data-testid="chat-voice-active-strip"]')).toBeNull();
    expect(container.querySelector('[data-testid="chat-voice-input-status"]')?.textContent).toBe(paused.voiceStatusMessage);
  });

  it("lets menu-started dictation stop by tapping without changing the default hold gesture", async () => {
    let capturePhase: "idle" | "starting" | "listening" | "transcribing" = "idle";
    let draft = "An existing draft";
    const onVoicePressStart = vi.fn();
    const onVoicePressEnd = vi.fn();
    const onVoiceTap = vi.fn(async () => {
      capturePhase = capturePhase === "idle" ? "starting" : "transcribing";
      renderCapture();
    });
    const renderCapture = () => renderLayout({
      chatInputProps: { value: draft, draftKey: "test" } as never,
      showVoiceStatus: capturePhase !== "idle",
      voiceStatusMessage: capturePhase === "listening"
        ? "Recording. Heard: some additional words"
        : capturePhase === "transcribing"
          ? "Transcribing voice input…"
          : "Starting voice input. Keep holding.",
      voiceConversationActionStripProps: {
        voiceInteractionMode: "hold",
        voiceActionActive: capturePhase !== "idle",
        voiceStarting: capturePhase === "starting",
        voiceListening: capturePhase === "listening",
        voiceTranscribing: capturePhase === "transcribing",
        onVoiceTap,
        onVoicePressStart,
        onVoicePressEnd,
      } as never,
    });

    await act(async () => renderCapture());
    const input = container.querySelector('[data-testid="chat-input"]');
    expect(layoutNodes().send).not.toBeNull();
    const dictate = container.querySelector<HTMLButtonElement>('[data-testid="mock-menu-start-voice"]');
    expect(dictate).not.toBeNull();
    await act(async () => dictate?.click());
    expect(onVoiceTap).toHaveBeenCalledTimes(1);
    const microphone = layoutNodes().voice;
    expect(microphone).not.toBeNull();
    expect(microphone?.getAttribute("data-voice-interaction-mode")).toBe("tap");
    expect(layoutNodes().send).toBeNull();
    expect(container.querySelector('[data-testid="chat-voice-input-status"]')?.textContent).toBe("Starting dictation. Tap the microphone to stop.");

    capturePhase = "listening";
    await act(async () => renderCapture());
    expect(layoutNodes().voice).toBe(microphone);
    expect(container.querySelector('[data-testid="chat-voice-input-status"]')?.textContent).toContain("Tap the microphone to stop.");
    await act(async () => microphone?.querySelector<HTMLButtonElement>('[data-testid="mock-voice-tap"]')?.click());
    expect(onVoiceTap).toHaveBeenCalledTimes(2);
    expect(onVoicePressStart).not.toHaveBeenCalled();
    expect(onVoicePressEnd).not.toHaveBeenCalled();
    expect(layoutNodes().voice).toBe(microphone);
    expect(container.querySelector('[data-testid="chat-voice-input-status"]')?.textContent).toBe("Transcribing dictation…");

    capturePhase = "idle";
    draft = "An existing draft with some additional words";
    await act(async () => renderCapture());
    expect(layoutNodes().voice).toBeNull();
    expect(layoutNodes().send).not.toBeNull();
    expect(container.querySelector('[data-testid="chat-input"]')).toBe(input);
    draft = "";
    await act(async () => renderCapture());
    expect(layoutNodes().voice?.getAttribute("data-voice-interaction-mode")).toBe("hold");
  });

  it("disables menu dictation when voice input is unavailable for the current draft", async () => {
    const onVoiceTap = vi.fn();
    await act(async () => renderLayout({
      chatInputProps: { value: "My draft" } as never,
      voiceConversationActionStripProps: { disabled: true, onVoiceTap } as never,
    }));
    const dictate = container.querySelector<HTMLButtonElement>('[data-testid="mock-menu-start-voice"]');
    expect(dictate?.disabled).toBe(true);
    await act(async () => dictate?.click());
    expect(onVoiceTap).not.toHaveBeenCalled();
    expect(layoutNodes().send).not.toBeNull();
  });

  it("renders the composer navigation button once, as a ghost, first in the row, regardless of the draft", async () => {
    const renderNavigation = (value: string) =>
      renderLayout({
        showComposerNavigationButton: true,
        hasUnreadChats: true,
        chatInputProps: { value } as never,
        sendButtonVariant: value ? "primary" : "ghost",
      });

    await act(async () => renderNavigation(""));
    const navigation = layoutNodes().navigation;
    expect(layoutNodes().leading?.contains(navigation)).toBe(true);
    expect(layoutNodes().leading?.firstElementChild).toBe(navigation);
    expect(navigation?.getAttribute("aria-label")).toBe("Open navigation");
    expect(navigation?.className.split(" ")).toContain("bg-transparent");
    expect(navigation?.querySelector('[data-testid="chat-composer-navigation-badge"]')?.textContent).toBe("");
    const navigationClass = navigation?.className;

    await act(async () => renderNavigation("Ship it"));
    expect(layoutNodes().navigation).toBe(navigation);
    expect(layoutNodes().leading?.firstElementChild).toBe(navigation);
    expect(navigation?.className).toBe(navigationClass);
    expect(navigation?.querySelector('[data-testid="chat-composer-navigation-badge"]')?.textContent).toBe("");
    expect(container.querySelectorAll('[data-testid="chat-composer-navigation-button"]')).toHaveLength(1);
  });

  it("opens navigation without submitting or changing the editor", async () => {
    const onOpenNavigation = vi.fn();
    const onSubmit = vi.fn((event: { preventDefault: () => void }) => event.preventDefault());
    await act(async () => renderLayout({
      showComposerNavigationButton: true,
      onOpenNavigation,
      onSubmit,
      chatInputProps: { value: "Keep this draft" } as never,
    }));
    const editor = container.querySelector('[data-testid="chat-input"]');
    const navigation = layoutNodes().navigation as HTMLButtonElement;
    expect(navigation.type).toBe("button");
    await act(async () => navigation.click());
    expect(onOpenNavigation).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="chat-input"]')).toBe(editor);
  });

  it("keeps the compact pointer switcher when there is no touch dock", async () => {
    const onOpenNavigation = vi.fn();
    const onSubmit = vi.fn();
    for (const keyboardOpen of [false, true]) {
      await act(async () => renderLayout({
        showComposerNavigationButton: true, composerNavigationDestination: "sheet",
        compactBrowserViewport: true, nativeKeyboardOpen: keyboardOpen,
        chatInputProps: { value: "Keep this draft" } as never,
        onOpenNavigation, onSubmit,
      }));
      const navigation = layoutNodes().navigation as HTMLButtonElement;
      expect(navigation.getAttribute("aria-label")).toBe("Switch chats");
      expect(navigation.getAttribute("aria-haspopup")).toBe("dialog");
      expect(layoutNodes().leading?.firstElementChild).toBe(navigation);
      expect(layoutNodes().trailing?.contains(layoutNodes().menu)).toBe(true);
      await act(async () => navigation.click());
    }
    expect(onOpenNavigation).toHaveBeenCalledTimes(2);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("puts Home, Recent and Space chats below the editor and keeps the same draft and leading + while typing", async () => {
    const onOpenHome = vi.fn();
    const onOpenChatNavigation = vi.fn();
    const onSubmit = vi.fn();
    const renderDock = (chatDockMode: "visible" | "typing" | "reading", nativeKeyboardOpen = false, panelOwnsSafeArea = false) => renderLayout({
      panelOwnsSafeArea,
      showComposerNavigationButton: true, composerNavigationDestination: "sheet",
      touchLikeInput: true, compactBrowserViewport: true, chatDockMode, nativeKeyboardOpen,
      chatInputProps: { value: "Keep this draft" } as never,
      onSubmit,
      mobileChatDock: <MobileChatDock onOpenHome={onOpenHome} onOpenChatNavigation={onOpenChatNavigation} hasUnreadChats />,
    });
    await act(async () => renderDock("visible"));
    const editor = container.querySelector('[data-testid="chat-input"]');
    const { navigation, menu, leading, textRow } = layoutNodes();
    expect(leading?.firstElementChild).toBe(menu);
    expect(textRow?.contains(navigation)).toBe(false);
    expect(navigation?.getAttribute("aria-label")).toBe("Recent, unread chats");
    const dock = container.querySelector('[data-testid="mobile-chat-dock"]')!;
    expect(dock.querySelectorAll('[data-testid="chat-composer-navigation-badge"]')).toHaveLength(1);
    const buttons = Array.from(dock.querySelectorAll("button"));
    expect(buttons.map(button => button.textContent)).toEqual(["Home", "Recent", "Space chats"]);
    for (const button of buttons) await act(async () => button.click());
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onOpenHome).toHaveBeenCalledOnce();
    expect(onOpenChatNavigation.mock.calls).toEqual([["recent"], ["space"]]);
    await act(async () => renderDock("reading"));
    expect(dock.closest(".invisible")).not.toBeNull();
    await act(async () => renderDock("typing", true, true));
    expect(container.querySelector('[data-testid="mobile-chat-dock"]')).toBe(dock);
    await act(async () => renderDock("typing"));
    expect(layoutNodes().navigation).toBeNull();
    await act(async () => renderDock("typing", true));
    expect(layoutNodes().navigation).toBeNull();
    await act(async () => renderDock("visible"));
    expect(layoutNodes().navigation?.textContent).toBe("Recent");
    expect(layoutNodes().leading?.firstElementChild).toBe(menu);
    expect(container.querySelector('[data-testid="chat-input"]')).toBe(editor);
  });

  it("keeps an icon-only Chats destination in the writing row through keyboard and draft changes", async () => {
    const onOpenNavigation = vi.fn();
    const onSubmit = vi.fn((event: { preventDefault: () => void }) => event.preventDefault());
    const renderMobile = (value: string, nativeKeyboardOpen: boolean) => renderLayout({
      showComposerNavigationButton: true,
      composerNavigationDestination: "chats",
      compactBrowserViewport: true,
      nativeKeyboardOpen,
      onOpenNavigation,
      onSubmit,
      hasUnreadChats: true,
      chatInputProps: { value } as never,
    });
    await act(async () => renderMobile("", false));
    const navigation = layoutNodes().navigation as HTMLButtonElement;
    const editor = container.querySelector('[data-testid="chat-input"]');
    expect(navigation.getAttribute("aria-label")).toBe("Back to chats");
    expect(navigation.getAttribute("title")).toBe("Back to chats");
    expect(navigation.hasAttribute("aria-haspopup")).toBe(false);
    expect(navigation.textContent).toBe("");
    expect(container.querySelector('[data-testid="chat-composer-navigation-badge"]')).toBeNull();
    expect(layoutNodes().leading?.firstElementChild).toBe(navigation);
    expect(layoutNodes().trailing?.contains(layoutNodes().menu)).toBe(true);

    await act(async () => renderMobile("Keep this draft", true));
    expect(layoutNodes().navigation).toBe(navigation);
    expect(container.querySelector('[data-testid="chat-input"]')).toBe(editor);
    expect(layoutNodes().textRow?.contains(navigation)).toBe(true);
    expect(layoutNodes().textRow?.contains(layoutNodes().send)).toBe(true);
    await act(async () => navigation.click());
    expect(onOpenNavigation).toHaveBeenCalledOnce();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it.each(["Back to Home", "Back to results"])("names the actual return destination %s without adding visible text", async label => {
    await act(async () => renderLayout({ showComposerNavigationButton: true, composerNavigationDestination: "chats", composerNavigationLabel: label }));
    const button = layoutNodes().navigation!;
    expect(button.getAttribute("aria-label")).toBe(label);
    expect(button.getAttribute("title")).toBe(label);
    expect(button.textContent).toBe("");
    expect(layoutNodes().leading?.firstElementChild).toBe(button);
  });

  it("omits composer navigation when the wide sidebar owns switching", async () => {
    await act(async () => renderLayout({ showComposerNavigationButton: false }));
    expect(layoutNodes().navigation).toBeNull();
    expect(layoutNodes().leading?.firstElementChild).toBe(layoutNodes().menu);
  });

  it("keeps the same composer geometry and control positions when a draft appears", async () => {
    const renderSurface = (value: string) =>
      root.render(
        <ChatComposerSurface
          {...createProps({
            chatInputProps: {
              ...createProps().chatInputProps,
              value,
            },
          })}
        />,
      );

    await act(async () => renderSurface(""));
    expect(container.querySelector('[data-browser-composer-condensed="true"]')).toBeNull();
    expect(container.querySelector("form")?.className).toContain(CHAT_COMPOSER_COLUMN_CLASS_NAME);
    const menuNode = layoutNodes().menu;
    expect(layoutNodes().textRow?.contains(menuNode)).toBe(true);
    expect(container.querySelector('[data-testid="chat-input"]')?.getAttribute("data-compact")).toBe(
      "false",
    );
    expect(layoutNodes().image).toBeNull();
    expect(layoutNodes().menu?.getAttribute("data-upload-image")).toBe("true");
    // Both the browser and chat composer use the microphone for an empty draft.
    expect(container.querySelector('[data-testid="mock-voice-action-strip"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="chat-send-button"]')).toBeNull();
    const inputNode = container.querySelector('[data-testid="chat-input"]');

    await act(async () => renderSurface("Tell Octo what to do on this page"));
    expect(container.querySelector('[data-browser-composer-condensed="true"]')).toBeNull();
    expect(container.querySelector('[data-testid="chat-send-button"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="chat-input"]')?.getAttribute("data-compact")).toBe(
      "false",
    );
    expect(container.querySelector('[data-testid="chat-input"]')).toBe(inputNode);
    expect(layoutNodes().menu).toBe(menuNode);
    expect(layoutNodes().textRow?.contains(menuNode)).toBe(true);
  });

  it("shows only the microphone while keeping the action announcement mounted at rest", async () => {
    await act(async () => renderLayout({ sendButtonVariant: "ghost" }));
    expect(layoutNodes().voice).not.toBeNull();
    expect(layoutNodes().send).toBeNull();
    const status = container.querySelector('[data-testid="chat-primary-action-status"]');
    expect(status).not.toBeNull();
    await act(async () => renderLayout({ chatInputProps: { value: "Refine it" } as never, primaryActionMode: "steer" }));
    expect(container.querySelector('[data-testid="chat-primary-action-status"]')).toBe(status);
    expect(status?.textContent).toBe("Enter steers the current reply.");
  });

  it("shows and enforces the read-only composer state", async () => {
    await act(async () => {
      root.render(
        <ChatComposerSurface
          {...createProps({
            mutationDisabled: true,
            accessNotice: "Read-only access — ask an admin for edit access.",
            showVoicePrimaryAction: false,
          })}
        />,
      );
    });

    expect(container.querySelector('[data-testid="project-read-only-notice"]')?.textContent).toContain(
      "Read-only access",
    );
    expect(container.querySelector('[data-testid="chat-input"]')?.getAttribute("data-read-only")).toBe(
      "true",
    );
    expect(container.querySelector<HTMLButtonElement>('[data-testid="chat-send-button"]')?.disabled).toBe(true);
    expect(container.querySelector<HTMLButtonElement>('[data-testid="mock-menu-upload-image"]')?.disabled).toBe(true);
  });

  it("renders the access check as a quiet pending notice, not the read-only warning", async () => {
    await act(async () => {
      root.render(
        <ChatComposerSurface
          {...createProps({
            accessChecking: true,
            showVoicePrimaryAction: false,
          })}
        />,
      );
    });

    const checking = container.querySelector('[data-testid="project-access-checking-notice"]');
    expect(checking?.textContent).toContain("Checking your access");
    expect(container.querySelector('[data-testid="project-read-only-notice"]')).toBeNull();
    expect(container.querySelector('[data-testid="chat-input"]')?.getAttribute("data-read-only")).toBe(
      "true",
    );
  });

  it("keeps a slow access check announced without changing the blocked draft", async () => {
    vi.useFakeTimers();
    await act(async () => root.render(<ChatComposerSurface {...createProps({ accessChecking: true })} />));
    const notice = container.querySelector('[data-testid="project-access-checking-notice"]');
    const input = container.querySelector('[data-testid="chat-input"]');
    expect(notice?.getAttribute("role")).toBe("status");
    expect(notice?.getAttribute("aria-live")).toBe("polite");
    expect(notice?.querySelector(".instafy-status-sweep")?.textContent).toBe("Checking your access…");

    await act(async () => { vi.advanceTimersByTime(10_000); });
    expect(notice?.textContent).toBe("Still checking your access. The workspace may be slow to respond.");
    expect(container.querySelector('[data-testid="chat-input"]')).toBe(input);
    expect(input?.getAttribute("data-read-only")).toBe("true");

    await act(async () => root.render(<ChatComposerSurface {...createProps({ accessChecking: false })} />));
    expect(container.querySelector('[data-testid="project-access-checking-notice"]')).toBeNull();
    expect(container.querySelector('[data-testid="chat-input"]')).toBe(input);
    expect(input?.getAttribute("data-read-only")).toBe("false");
  });

  it.each(["checking", "read-only"] as const)("briefly highlights the %s notice when input is blocked", async (state) => {
    vi.useFakeTimers();
    await act(async () => root.render(<ChatComposerSurface {...createProps({
      accessChecking: state === "checking",
      mutationDisabled: state === "read-only",
      accessNotice: state === "read-only" ? "Read-only access — ask an admin for edit access." : null,
    })} />));
    const notice = container.querySelector(`[data-testid="project-${state === "checking" ? "access-checking" : "read-only"}-notice"]`);
    const input = container.querySelector('[data-testid="chat-input"]');
    expect(notice?.classList.contains("ring-2")).toBe(false);
    await act(async () => { input?.dispatchEvent(new KeyboardEvent("keydown", { key: "x", bubbles: true })); });
    expect(notice?.classList.contains("ring-2")).toBe(true);
    await act(async () => { vi.advanceTimersByTime(650); });
    expect(notice?.classList.contains("ring-2")).toBe(false);
    expect(input?.getAttribute("data-read-only")).toBe("true");
  });

  it.each(["tap", "continuous"] as const)("keeps the integrated active %s voice strip", async (voiceInteractionMode) => {
    await act(async () => {
      root.render(
        <ChatComposerSurface
          {...createProps({
            showVoiceStatus: true,
            voiceStatusMessage: "Listening. Speak now and release to stop.",
            voiceConversationActionStripProps: { voiceInteractionMode } as never,
          })}
        />,
      );
    });

    expect(container.querySelector('[data-testid="chat-hands-free-notice"]')).toBeNull();
    expect(container.querySelector('[data-testid="chat-voice-active-strip-status"]')?.textContent).toContain(
      "Listening. Speak now and release to stop.",
    );
    expect(container.querySelector('[data-testid="chat-voice-active-strip"]')).not.toBeNull();
    expect(container.textContent).not.toContain("Continuous");
    expect(container.textContent).not.toContain("Tap");
    expect(container.textContent).not.toContain("Hold");
  });

  it("keeps voice capture inline on mobile instead of opening a separate voice mode", async () => {
    await act(async () => {
      root.render(
        <ChatComposerSurface
          {...createProps({
            compactBrowserViewport: true,
            showVoicePrimaryAction: true,
          })}
        />,
      );
    });

    expect(container.querySelector('[data-testid="chat-open-voice-mode-button"]')).toBeNull();
    expect(container.querySelector('[data-testid="mock-voice-action-strip"]')).not.toBeNull();
  });

  it("caps the desktop composer width using the shared composer column class", async () => {
    await act(async () => {
      root.render(<ChatComposerSurface {...createProps()} />);
    });

    const form = container.querySelector("form");
    expect(form?.className).toContain(CHAT_COMPOSER_COLUMN_CLASS_NAME);
  });

  it("reserves the transcript scrollbar space without remounting the editor", async () => {
    const props = createProps({ scrollbarInset: 15 });
    await act(async () => root.render(<ChatComposerSurface {...props} />));
    const form = container.querySelector("form")!;
    const editor = container.querySelector('[data-testid="chat-input"]');
    expect(editor).not.toBeNull();
    expect(form.parentElement?.style.paddingInlineEnd).toBe("15px");
    await act(async () => root.render(<ChatComposerSurface {...props} scrollbarInset={0} />));
    expect(Number.parseFloat(form.parentElement!.style.paddingInlineEnd)).toBe(0);
    expect(container.querySelector("form")).toBe(form);
    expect(container.querySelector('[data-testid="chat-input"]')).toBe(editor);
  });

  it("insets the active goal card from scroll edges", async () => {
    await act(async () => {
      root.render(
        <ChatComposerSurface
          {...createProps({
            ...createBlockedGoalProps(),
          })}
        />,
      );
    });

    expect(container.querySelector('[data-testid="chat-active-goal"]')?.className).toContain("mx-1");

    await act(async () => {
      root.render(
        <ChatComposerSurface
          {...createProps({
            compactBrowserViewport: true,
            ...createBlockedGoalProps(),
          })}
        />,
      );
    });

    expect(container.querySelector('[data-testid="chat-active-goal"]')?.className).toContain("mx-2");
  });

  it("shows active conversation goals without sending them as chat text", async () => {
    const onPauseGoal = vi.fn();
    const onClearGoal = vi.fn();
    await act(async () => {
      root.render(
        <ChatComposerSurface
          {...createProps({
            onPauseGoal,
            onClearGoal,
            activeGoal: {
              id: "goal-1",
              objective: "Finish the Demo hardware prep slice",
              status: "active",
              doneWhen: null,
              stopWhen: null,
              progressSummary: null,
              parentGoalId: null,
              createdAt: "2026-05-26T00:00:00.000Z",
              updatedAt: "2026-05-26T00:00:00.000Z",
              createdBy: "user-1",
              updatedBy: "user-1",
            },
            activeGoalHealth: {
              turnCount: 2,
              maxTurns: 100,
              label: "Turn 2/100",
              detail: null,
              tone: "active",
              progressRatio: 0.02,
              stagnation: {
                level: "none",
                reason: "none",
                summary: null,
              },
            },
          })}
        />,
      );
    });

    expect(container.querySelector('[data-testid="chat-active-goal"]')?.textContent).toContain(
      "Finish the Demo hardware prep slice",
    );
    expect(container.querySelector('[data-testid="chat-active-goal"]')?.textContent).toContain(
      "Turn 2/100",
    );
    const pauseButton = container.querySelector<HTMLButtonElement>('[aria-label="Pause goal"]');
    const clearButton = container.querySelector<HTMLButtonElement>('[aria-label="Clear goal"]');

    expect(pauseButton).not.toBeNull();
    expect(clearButton).not.toBeNull();

    await act(async () => {
      pauseButton?.click();
      clearButton?.click();
    });
    expect(onPauseGoal).toHaveBeenCalledTimes(1);
    expect(onClearGoal).toHaveBeenCalledTimes(1);
  });

  it("shows a resume control for paused conversation goals", async () => {
    const onResumeGoal = vi.fn();
    await act(async () => {
      root.render(
        <ChatComposerSurface
          {...createProps({
            onResumeGoal,
            activeGoal: {
              id: "goal-1",
              objective: "Finish the Demo hardware prep slice",
              status: "paused",
              doneWhen: null,
              stopWhen: null,
              progressSummary: null,
              parentGoalId: null,
              createdAt: "2026-05-26T00:00:00.000Z",
              updatedAt: "2026-05-26T00:00:00.000Z",
              createdBy: "user-1",
              updatedBy: "user-1",
            },
          })}
        />,
      );
    });

    const resumeButton = container.querySelector<HTMLButtonElement>('[aria-label="Resume goal"]');
    expect(resumeButton).not.toBeNull();
    await act(async () => {
      resumeButton?.click();
    });
    expect(onResumeGoal).toHaveBeenCalledTimes(1);
  });

  it("keeps blocked goals visible with the blocker summary", async () => {
    await act(async () => {
      root.render(
        <ChatComposerSurface {...createProps(createBlockedGoalProps())} />,
      );
    });

    expect(container.querySelector('[data-testid="chat-active-goal"]')?.textContent).toContain(
      "Blocked",
    );
    expect(container.querySelector('[data-testid="chat-active-goal"]')?.textContent).toContain(
      "Run failed before the goal completed.",
    );
  });

  it("expands blocked goal details from the goal text", async () => {
    await act(async () => {
      root.render(
        <ChatComposerSurface {...createProps(createBlockedGoalProps())} />,
      );
    });

    expect(container.querySelector('[data-testid="chat-active-goal-details"]')).toBeNull();

    const goalTextButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="chat-active-goal-summary"]',
    );
    expect(goalTextButton).not.toBeNull();

    await act(async () => {
      goalTextButton?.click();
    });

    expect(container.querySelector('[data-testid="chat-active-goal-details"]')?.textContent).toContain(
      "Run failed before the goal completed.",
    );
    expect(goalTextButton?.getAttribute("aria-expanded")).toBe("true");
  });

  it("expands blocked goal details from the blocked status chip", async () => {
    await act(async () => {
      root.render(
        <ChatComposerSurface {...createProps(createBlockedGoalProps())} />,
      );
    });

    const statusButton = container.querySelector<HTMLButtonElement>(
      '[aria-label="Show goal details: Blocked"]',
    );
    expect(statusButton).not.toBeNull();
    expect(statusButton?.querySelector("svg")).not.toBeNull();

    await act(async () => {
      statusButton?.click();
    });

    expect(container.querySelector('[data-testid="chat-active-goal-details"]')?.textContent).toContain(
      "Run failed before the goal completed.",
    );
    expect(statusButton?.getAttribute("aria-expanded")).toBe("true");
  });

  it("expands blocked goal details from the chevron control", async () => {
    await act(async () => {
      root.render(
        <ChatComposerSurface {...createProps(createBlockedGoalProps())} />,
      );
    });

    const detailsButton = container.querySelector<HTMLButtonElement>(
      '[aria-label="Show goal details"]',
    );
    expect(detailsButton).not.toBeNull();

    await act(async () => {
      detailsButton?.click();
    });

    expect(container.querySelector('[data-testid="chat-active-goal-details"]')?.textContent).toContain(
      "Run failed before the goal completed.",
    );
    expect(detailsButton?.getAttribute("aria-expanded")).toBe("true");
  });

  it("offers blocked goal help from expanded details", async () => {
    const onHelpUnblockGoal = vi.fn();
    await act(async () => {
      root.render(
        <ChatComposerSurface
          {...createProps({
            ...createBlockedGoalProps(),
            onHelpUnblockGoal,
          })}
        />,
      );
    });

    const statusButton = container.querySelector<HTMLButtonElement>(
      '[aria-label="Show goal details: Blocked"]',
    );
    expect(statusButton).not.toBeNull();

    await act(async () => {
      statusButton?.click();
    });

    const helpButton = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Help unblock",
    );
    expect(helpButton).not.toBeUndefined();

    await act(async () => {
      helpButton?.click();
    });

    expect(container.querySelector('[data-testid="chat-active-goal-details"]')).toBeNull();

    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });

    expect(onHelpUnblockGoal).toHaveBeenCalledTimes(1);
  });

  it("collapses blocked goal details when the parent collapse token changes", async () => {
    let collapseToken = 0;
    const renderSurface = () => {
      root.render(
        <ChatComposerSurface
          {...createProps({
            ...createBlockedGoalProps(),
            goalDetailsCollapseToken: collapseToken,
          })}
        />,
      );
    };

    await act(async () => {
      renderSurface();
    });

    const statusButton = container.querySelector<HTMLButtonElement>(
      '[aria-label="Show goal details: Blocked"]',
    );
    expect(statusButton).not.toBeNull();

    await act(async () => {
      statusButton?.click();
    });
    expect(container.querySelector('[data-testid="chat-active-goal-details"]')).not.toBeNull();

    collapseToken += 1;
    await act(async () => {
      renderSurface();
    });

    expect(container.querySelector('[data-testid="chat-active-goal-details"]')).toBeNull();
  });

  it("surfaces goal health warnings inline with the active goal", async () => {
    await act(async () => {
      root.render(
        <ChatComposerSurface
          {...createProps({
            activeGoal: {
              id: "goal-1",
              objective: "Improve the README until it is ready",
              status: "active",
              doneWhen: null,
              stopWhen: null,
              progressSummary: null,
              parentGoalId: null,
              createdAt: "2026-05-26T00:00:00.000Z",
              updatedAt: "2026-05-26T00:00:01.000Z",
              createdBy: "user-1",
              updatedBy: "user-1",
            },
            activeGoalHealth: {
              turnCount: 5,
              maxTurns: 100,
              label: "Needs reassessment",
              detail:
                "Recent automatic goal turns look repetitive. The next turn should complete, block, or change strategy.",
              tone: "warning",
              progressRatio: 0.05,
              stagnation: {
                level: "warning",
                reason: "repeated_assistant_output",
                summary:
                  "Recent automatic goal turns look repetitive. The next turn should complete, block, or change strategy.",
              },
            },
          })}
        />,
      );
    });

    const goalChip = container.querySelector('[data-testid="chat-active-goal"]');
    expect(goalChip?.textContent).toContain("Improve the README until it is ready");
    expect(goalChip?.textContent).toContain("Needs reassessment");
    expect(goalChip?.textContent).toContain("Recent automatic goal turns look repetitive");
  });

  // The participants roster moved to the persistent top bar: above the input it
  // sat in the reading hot-path, collided with right-aligned user messages and
  // shifted the composer on every membership change. The composer must not
  // render it again — the mock above would surface any re-added import.
  it("never renders the participants roster in the composer stack", async () => {
    await act(async () => {
      root.render(<ChatComposerSurface {...createProps()} />);
    });

    expect(container.querySelector('[data-testid="mock-conversation-roster"]')).toBeNull();
    expect(container.querySelector('[data-testid="conversation-roster"]')).toBeNull();
  });

  it("remeasures the composer when a queued follow-up restores the toolbar", async () => {
    const measured: boolean[] = [];
    const props = createProps({
      onCompactLayoutChange: () => {
        measured.push(!!container.querySelector('[data-testid="chat-composer-joined-toolbar"]'));
      },
    });
    const renderQueue = (totalQueuedCount: number) => act(async () => {
      root.render(<ChatComposerSurface {...props} queueSurfaceProps={createQueueSurfaceProps({ totalQueuedCount })} />);
    });

    await renderQueue(0);
    measured.length = 0;
    await renderQueue(1);
    expect(measured).toEqual([true]);
    await renderQueue(2);
    expect(measured).toEqual([true]);
    await renderQueue(0);
    expect(measured).toEqual([true, false]);
  });

  it("flags a failed message even when it is second in the collapsed queue", async () => {
    const renderQueue = (errorMessage: string | null) => act(async () => {
      root.render(<ChatComposerSurface {...createProps({
        queueSurfaceProps: createQueueSurfaceProps({
          totalQueuedCount: 2,
          chatSendQueueDisplay: [
            { id: "a", message: "First", targetHandles: [] },
            { id: "b", message: "Second", targetHandles: [], errorMessage },
          ],
        }),
      })} />);
    });
    await renderQueue("Choose Send now to retry.");
    const trigger = container.querySelector('[data-testid="chat-send-queue-agent-summary"]');
    expect(trigger?.getAttribute("aria-label")).toBe("Queued messages (2), action needed");
    expect(trigger?.getAttribute("aria-expanded")).toBe("false");
    expect(trigger?.querySelector('[data-testid="chat-send-queue-warning"]')?.getAttribute("aria-hidden")).toBe("true");
    expect(trigger?.textContent).toBe("2");
    await renderQueue(null);
    expect(trigger?.getAttribute("aria-label")).toBe("Queued messages (2)");
    expect(trigger?.querySelector('[data-testid="chat-send-queue-warning"]')).toBeNull();
  });

  it("hides the stash expander while a queued message is being edited", async () => {
    await act(async () => {
      root.render(
        <ChatComposerSurface
          {...createProps({
            queueSurfaceProps: {
              ...createQueueSurfaceProps(),
              editingQueuedItem: { targetAgentHandles: ["octo"] },
            },
            stashTrayProps: {
              stashes: [{ id: "stash-1", text: "Saved draft" }],
              restoredStashId: null,
              onRestore: vi.fn(),
              onDelete: vi.fn(),
            } as never,
          })}
        />,
      );
    });

    expect(container.querySelector('[data-testid="chat-message-stashes"]')).toBeNull();
    expect(container.querySelector('[data-testid="chat-send-queue-agent-summary"]')).toBeNull();
    expect(container.querySelector('[aria-label="Queued messages"][role="region"]')).not.toBeNull();
    const queueSurfaces = container.querySelectorAll('[data-testid="chat-send-queue"]');
    expect(queueSurfaces).toHaveLength(1);
    expect(queueSurfaces[0]?.querySelector('[aria-label="Queued messages"][role="region"]')).not.toBeNull();
  });

  it("keeps the trigger rail fixed while saved-message actions open in a popover", async () => {
    await act(async () => {
      root.render(<SavedMessagesHarness />);
    });

    const controls = container.querySelector('[data-testid="chat-saved-message-controls"]');
    const stashTrigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="chat-message-stashes-summary"]',
    );
    const queueTrigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="chat-send-queue-agent-summary"]',
    );

    expect(controls?.className).toContain("justify-end");
    expect(stashTrigger).not.toBeNull();
    expect(queueTrigger).not.toBeNull();

    await act(async () => {
      stashTrigger?.click();
    });
    expect(stashTrigger?.getAttribute("aria-expanded")).toBe("true");
    expect(queueTrigger?.getAttribute("aria-expanded")).toBe("false");
    const stashPopover = document.body.querySelector('[data-testid="chat-saved-message-popover"]');
    expect(stashPopover).not.toBeNull();
    expect(stashPopover?.className).toContain("max-w-sm");
    expect(stashPopover?.className).toContain("w-[calc(100dvw-1rem)]");
    expect(stashPopover?.getAttribute("data-placement")).toContain("top");
    expect(stashPopover?.querySelector('[aria-label="Stashed drafts"][role="region"]')).not.toBeNull();
    expect(controls?.contains(stashPopover)).toBe(false);
    expect(document.querySelectorAll(`#${stashTrigger?.getAttribute("aria-controls")}`)).toHaveLength(1);
    expect(
      Array.from(controls?.querySelectorAll("button") ?? []).map((button) =>
        button.getAttribute("data-testid"),
      ),
    ).toEqual([
      "chat-message-stashes-summary",
      "chat-send-queue-agent-summary",
    ]);

    await act(async () => {
      queueTrigger?.click();
    });
    expect(stashTrigger?.getAttribute("aria-expanded")).toBe("false");
    expect(queueTrigger?.getAttribute("aria-expanded")).toBe("true");
    const queuePopover = document.body.querySelector('[data-testid="chat-saved-message-popover"]');
    expect(queuePopover?.querySelector('[aria-label="Stashed drafts"][role="region"]')).toBeNull();
    expect(queuePopover?.querySelector('[aria-label="Queued messages"][role="region"]')).not.toBeNull();
    expect(controls?.contains(queuePopover)).toBe(false);
    expect(document.querySelectorAll(`#${queueTrigger?.getAttribute("aria-controls")}`)).toHaveLength(1);
    expect(
      Array.from(controls?.querySelectorAll("button") ?? []).map((button) =>
        button.getAttribute("data-testid"),
      ),
    ).toEqual([
      "chat-message-stashes-summary",
      "chat-send-queue-agent-summary",
    ]);
  });

  it("closes the queue popover before showing the persistent edit strip", async () => {
    await act(async () => {
      root.render(<SavedMessagesHarness editOnRequest />);
    });

    const queueTrigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="chat-send-queue-agent-summary"]',
    );
    await act(async () => {
      queueTrigger?.click();
    });

    const editButton = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="chat-send-queue-steer"]',
    );
    expect(editButton).not.toBeNull();

    await act(async () => {
      editButton?.click();
    });

    expect(document.body.querySelector('[data-testid="chat-saved-message-popover"]')).toBeNull();
    expect(container.querySelector('[data-testid="chat-send-queue-agent-summary"]')).toBeNull();
    expect(container.querySelector('[data-testid="chat-message-stashes-summary"]')).toBeNull();
    expect(container.querySelector('[data-testid="chat-send-queue"]')?.textContent).toContain(
      "Editing queued message",
    );
  });

  it("switches directly from the queue panel to the stash panel", async () => {
    await act(async () => {
      root.render(<SavedMessagesHarness />);
    });

    const stashTrigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="chat-message-stashes-summary"]',
    );
    const queueTrigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="chat-send-queue-agent-summary"]',
    );

    await act(async () => {
      queueTrigger?.click();
    });
    expect(queueTrigger?.getAttribute("aria-expanded")).toBe("true");

    await act(async () => {
      stashTrigger?.click();
    });
    expect(queueTrigger?.getAttribute("aria-expanded")).toBe("false");
    expect(stashTrigger?.getAttribute("aria-expanded")).toBe("true");
    expect(document.body.querySelector('[aria-label="Queued messages"][role="region"]')).toBeNull();
    expect(document.body.querySelector('[aria-label="Stashed drafts"][role="region"]')).not.toBeNull();
  });

  it("closes the stash panel with Escape and returns focus to its trigger", async () => {
    await act(async () => {
      root.render(<SavedMessagesHarness />);
    });

    const stashTrigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="chat-message-stashes-summary"]',
    );
    await act(async () => {
      stashTrigger?.click();
    });
    const restoreButton = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="chat-message-stash-restore"]',
    );

    await act(async () => {
      restoreButton?.focus();
      restoreButton?.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Escape" }));
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
    expect(stashTrigger?.getAttribute("aria-expanded")).toBe("false");
    expect(document.body.querySelector('[aria-label="Stashed drafts"][role="region"]')).toBeNull();
    expect(document.activeElement).toBe(stashTrigger);
  });

  it("does not take focus back from a field chosen right after Escape closes the queue", async () => {
    await act(async () => {
      root.render(<SavedMessagesHarness />);
    });
    const queueTrigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="chat-send-queue-agent-summary"]',
    );
    await act(async () => {
      queueTrigger?.click();
    });
    const steer = document.body.querySelector<HTMLButtonElement>('[data-testid="chat-send-queue-steer"]');
    expect(steer).not.toBeNull();
    const draftField = document.createElement("textarea");
    document.body.appendChild(draftField);
    try {
      await act(async () => {
        steer?.focus();
        steer?.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Escape" }));
        // A click or tap into the draft can land before the deferred return.
        draftField.focus();
        await new Promise((resolve) => window.setTimeout(resolve, 0));
      });
      expect(queueTrigger?.getAttribute("aria-expanded")).toBe("false");
      expect(document.activeElement).toBe(draftField);
    } finally {
      draftField.remove();
    }
  });

  it("uses the first Escape to cancel keyboard reordering and the second to close", async () => {
    const onQueueReorder = vi.fn();
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      const rows = Array.from(
        document.querySelectorAll<HTMLElement>('[data-testid="chat-send-queue-item"]'),
      );
      const row = this.matches('[data-testid="chat-send-queue-item"]')
        ? this
        : this.closest<HTMLElement>('[data-testid="chat-send-queue-item"]');
      const index = row ? Math.max(0, rows.indexOf(row)) : 0;
      return {
        x: 0,
        y: index * 48,
        top: index * 48,
        left: 0,
        right: 320,
        bottom: index * 48 + 40,
        width: 320,
        height: 40,
        toJSON: () => ({}),
      } as DOMRect;
    });
    await act(async () => {
      root.render(<SavedMessagesHarness onQueueReorder={onQueueReorder} />);
    });
    const queueTrigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="chat-send-queue-agent-summary"]',
    );
    await act(async () => {
      queueTrigger?.click();
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
    const handles = document.body.querySelectorAll<HTMLButtonElement>(
      '[data-testid="chat-send-queue-reorder"]',
    );
    const secondHandle = handles[1];
    const press = async (key: string, code: string) => {
      await act(async () => {
        secondHandle.dispatchEvent(
          new KeyboardEvent("keydown", { key, code, bubbles: true, cancelable: true }),
        );
        await new Promise((resolve) => window.setTimeout(resolve, 0));
      });
    };
    await act(async () => {
      secondHandle.focus();
    });
    await press("Enter", "Enter");
    await press("ArrowUp", "ArrowUp");
    await press("Escape", "Escape");

    expect(onQueueReorder).not.toHaveBeenCalled();
    expect(document.body.querySelector('[data-testid="chat-saved-message-popover"]')).not.toBeNull();
    expect(queueTrigger?.getAttribute("aria-expanded")).toBe("true");

    await press("Escape", "Escape");
    expect(document.body.querySelector('[data-testid="chat-saved-message-popover"]')).toBeNull();
    expect(queueTrigger?.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(queueTrigger);
  });

  it("closes an open queue panel when its final item drains", async () => {
    const onQueueExpandedChange = vi.fn();
    const focusComposer = vi.fn();
    const chatInputRef = { current: { focus: focusComposer } } as never;
    await act(async () => {
      root.render(
        <SavedMessagesHarness
          queueCount={1}
          stashCount={0}
          initialQueueExpanded
          onQueueExpandedChange={onQueueExpandedChange}
          chatInputRef={chatInputRef}
        />,
      );
    });
    expect(
      container.querySelector('[data-testid="chat-send-queue-agent-summary"]')?.getAttribute(
        "aria-expanded",
      ),
    ).toBe("true");
    const queueAction = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="chat-send-queue-steer"]',
    );
    await act(async () => {
      queueAction?.focus();
    });

    await act(async () => {
      root.render(
        <SavedMessagesHarness
          queueCount={0}
          stashCount={0}
          initialQueueExpanded
          onQueueExpandedChange={onQueueExpandedChange}
          chatInputRef={chatInputRef}
        />,
      );
    });
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });

    expect(onQueueExpandedChange).toHaveBeenCalledWith(false);
    expect(container.querySelector('[data-testid="chat-send-queue-agent-summary"]')).toBeNull();
    expect(container.querySelector('[aria-label="Queued messages"][role="region"]')).toBeNull();
    expect(focusComposer).toHaveBeenCalledTimes(1);
  });

  it("uses the send slot for a typed draft even when secondary voice input is available", async () => {
    await act(async () => renderLayout({ chatInputProps: { value: "A useful draft" } as never }));
    expect(layoutNodes().voice).toBeNull();
    expect(layoutNodes().send).not.toBeNull();
  });

  it("keeps a short touch press as one ordinary Send", async () => {
    vi.useFakeTimers();
    const onSendButtonPress = vi.fn();
    await act(async () => {
      root.render(
        <ChatComposerSurface
          {...createProps({
            onSendButtonPress,
            showVoicePrimaryAction: false,
          })}
        />,
      );
    });
    const sendButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="chat-send-button"]',
    );
    vi.spyOn(sendButton!, "getBoundingClientRect").mockReturnValue({
      ...touchSendAnchor,
      x: touchSendAnchor.left,
      y: touchSendAnchor.top,
      width: touchSendAnchor.right - touchSendAnchor.left,
      height: touchSendAnchor.bottom - touchSendAnchor.top,
      toJSON: () => ({}),
    } as DOMRect);

    await act(async () => {
      sendButton?.dispatchEvent(touchPointerEvent("pointerdown"));
      sendButton?.dispatchEvent(touchPointerEvent("pointerup"));
      sendButton?.click();
    });

    expect(onSendButtonPress).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector('[data-testid="touch-send-mode-picker"]')).toBeNull();
  });

  it("opens touch send options without selecting or accidentally sending", async () => {
    vi.useFakeTimers();
    const onSendButtonPress = vi.fn();
    const onQueueMessage = vi.fn();
    const onStashDraft = vi.fn();
    await act(async () => {
      root.render(
        <ChatComposerSurface
          {...createProps({
            onSendButtonPress,
            showVoicePrimaryAction: false,
            composerActionMenuProps: {
              onQueueMessage,
              onStashDraft,
              queueDisabled: false,
              stashDisabled: false,
            } as never,
          })}
        />,
      );
    });
    const sendButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="chat-send-button"]',
    );
    vi.spyOn(sendButton!, "getBoundingClientRect").mockReturnValue({
      ...touchSendAnchor,
      x: touchSendAnchor.left,
      y: touchSendAnchor.top,
      width: touchSendAnchor.right - touchSendAnchor.left,
      height: touchSendAnchor.bottom - touchSendAnchor.top,
      toJSON: () => ({}),
    } as DOMRect);

    await act(async () => {
      sendButton?.dispatchEvent(touchPointerEvent("pointerdown"));
      vi.advanceTimersByTime(TOUCH_SEND_MODE_HOLD_DELAY_MS);
    });
    expect(document.body.querySelector('[data-testid="touch-send-mode-picker"]')).not.toBeNull();
    expect(sendButton?.getAttribute("data-send-options-open")).toBe("true");

    await act(async () => {
      window.dispatchEvent(touchPointerEvent("pointerup"));
      // Some touch browsers synthesize a click after pointer-up. It belongs to
      // this held gesture and must not become an ordinary Send.
      sendButton?.click();
    });

    expect(onSendButtonPress).not.toHaveBeenCalled();
    expect(onQueueMessage).not.toHaveBeenCalled();
    expect(onStashDraft).not.toHaveBeenCalled();
    expect(document.body.querySelector('[data-testid="touch-send-mode-picker"]')).toBeNull();
  });

  it.each([
    ["queue", "Queue"],
    ["stash", "Stash"],
  ] as const)("commits only the dragged %s action", async (mode, label) => {
    vi.useFakeTimers();
    const onSendButtonPress = vi.fn();
    const onQueueMessage = vi.fn();
    const onStashDraft = vi.fn();
    await act(async () => {
      root.render(
        <ChatComposerSurface
          {...createProps({
            onSendButtonPress,
            showVoicePrimaryAction: false,
            composerActionMenuProps: {
              onQueueMessage,
              onStashDraft,
              queueDisabled: false,
              stashDisabled: false,
            } as never,
          })}
        />,
      );
    });
    const sendButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="chat-send-button"]',
    );
    vi.spyOn(sendButton!, "getBoundingClientRect").mockReturnValue({
      ...touchSendAnchor,
      x: touchSendAnchor.left,
      y: touchSendAnchor.top,
      width: touchSendAnchor.right - touchSendAnchor.left,
      height: touchSendAnchor.bottom - touchSendAnchor.top,
      toJSON: () => ({}),
    } as DOMRect);
    const target = touchSendTargetCenter(mode);

    await act(async () => {
      sendButton?.dispatchEvent(touchPointerEvent("pointerdown"));
      vi.advanceTimersByTime(TOUCH_SEND_MODE_HOLD_DELAY_MS);
      window.dispatchEvent(touchPointerEvent("pointermove", target));
    });
    expect(
      document.body.querySelector(`[data-mode="${mode}"]`)?.getAttribute("data-selected"),
    ).toBe("true");
    expect(document.body.textContent).toContain(`${label} selected. Release to use it.`);

    await act(async () => {
      window.dispatchEvent(touchPointerEvent("pointerup", target));
    });

    expect(onSendButtonPress).not.toHaveBeenCalled();
    expect(onQueueMessage).toHaveBeenCalledTimes(mode === "queue" ? 1 : 0);
    expect(onStashDraft).toHaveBeenCalledTimes(mode === "stash" ? 1 : 0);
  });

  it("uses the contextual Steer action when dragged to the primary target", async () => {
    vi.useFakeTimers();
    const onSendButtonPress = vi.fn();
    await act(async () => {
      root.render(
        <ChatComposerSurface
          {...createProps({
            onSendButtonPress,
            primaryActionMode: "steer",
            showVoicePrimaryAction: false,
            composerActionMenuProps: {
              onQueueMessage: vi.fn(),
              onStashDraft: vi.fn(),
            } as never,
          })}
        />,
      );
    });
    const sendButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="chat-send-button"]',
    );
    vi.spyOn(sendButton!, "getBoundingClientRect").mockReturnValue({
      ...touchSendAnchor,
      x: touchSendAnchor.left,
      y: touchSendAnchor.top,
      width: touchSendAnchor.right - touchSendAnchor.left,
      height: touchSendAnchor.bottom - touchSendAnchor.top,
      toJSON: () => ({}),
    } as DOMRect);
    const target = touchSendTargetCenter("steer");

    await act(async () => {
      sendButton?.dispatchEvent(touchPointerEvent("pointerdown"));
      vi.advanceTimersByTime(TOUCH_SEND_MODE_HOLD_DELAY_MS);
    });
    expect(document.body.textContent).toContain(
      "Send options open. Slide to Steer, Queue, or Stash, then release.",
    );

    await act(async () => {
      window.dispatchEvent(touchPointerEvent("pointermove", target));
      window.dispatchEvent(touchPointerEvent("pointerup", target));
    });

    expect(onSendButtonPress).toHaveBeenCalledTimes(1);
  });

  it("does not swallow a new tap after a held option finishes", async () => {
    vi.useFakeTimers();
    const onSendButtonPress = vi.fn();
    await act(async () => {
      root.render(
        <ChatComposerSurface
          {...createProps({
            onSendButtonPress,
            showVoicePrimaryAction: false,
            composerActionMenuProps: {
              onQueueMessage: vi.fn(),
              onStashDraft: vi.fn(),
            } as never,
          })}
        />,
      );
    });
    const sendButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="chat-send-button"]',
    );
    vi.spyOn(sendButton!, "getBoundingClientRect").mockReturnValue({
      ...touchSendAnchor,
      x: touchSendAnchor.left,
      y: touchSendAnchor.top,
      width: touchSendAnchor.right - touchSendAnchor.left,
      height: touchSendAnchor.bottom - touchSendAnchor.top,
      toJSON: () => ({}),
    } as DOMRect);

    await act(async () => {
      sendButton?.dispatchEvent(touchPointerEvent("pointerdown"));
      vi.advanceTimersByTime(TOUCH_SEND_MODE_HOLD_DELAY_MS);
      window.dispatchEvent(touchPointerEvent("pointerup"));
      vi.runOnlyPendingTimers();
    });

    await act(async () => {
      sendButton?.dispatchEvent(touchPointerEvent("pointerdown", { pointerId: 18 }));
      sendButton?.dispatchEvent(touchPointerEvent("pointerup", { pointerId: 18 }));
      sendButton?.click();
    });

    expect(onSendButtonPress).toHaveBeenCalledTimes(1);
  });

  it("submits from a native click fallback when press events are unavailable", async () => {
    const onSendButtonPress = vi.fn();
    await act(async () => {
      root.render(
        <ChatComposerSurface
          {...createProps({
            onSendButtonPress,
            showVoicePrimaryAction: false,
          })}
        />,
      );
    });

    const sendButton = container.querySelector<HTMLButtonElement>('[data-testid="chat-send-button"]');
    expect(sendButton).not.toBeNull();

    await act(async () => {
      sendButton?.click();
    });

    expect(onSendButtonPress).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("switches from a blocked browser send to worker answers and back (touch=%s)", async (touchLikeInput) => {
    const blockedStatus = "Instafy's browser is still connecting.";
    const onSendButtonPress = vi.fn();
    const renderAction = (overrides: Partial<ComponentProps<typeof ChatComposerSurface>>) => renderLayout({
      touchLikeInput,
      showVoicePrimaryAction: false,
      onSendButtonPress,
      ...overrides,
    });
    await act(async () => renderAction({ primaryActionBlockedStatus: blockedStatus, sendButtonDisabled: true }));
    const status = () => container.querySelector('[data-testid="chat-primary-action-status"]')?.textContent;
    const button = () => container.querySelector<HTMLButtonElement>('[data-testid="chat-send-button"]');
    expect(status()).toBe(blockedStatus);
    expect(button()?.disabled).toBe(true);

    // Answering a worker is controller-bound; the browser's readiness does not
    // block this action. The caller removes that unrelated blocker during Reply.
    await act(async () => renderAction({
      replyContext: <div>Replying to Garden poem</div>,
      sendActionLabel: "Next question",
      primaryActionBlockedStatus: null,
      sendButtonDisabled: false,
    }));
    expect(container.querySelector('[data-testid="chat-composer-overlay"]')?.textContent).toContain("Replying to Garden poem");
    expect(button()?.getAttribute("aria-label")).toBe("Next question");
    expect(status()).toBe(touchLikeInput ? "Enter adds a new line. Next question." : "Enter: Next question.");
    expect(button()?.disabled).toBe(false);
    await act(async () => { button()?.click(); });
    expect(onSendButtonPress).toHaveBeenCalledTimes(1);

    await act(async () => renderAction({ sendActionLabel: "Send answer", primaryActionBlockedStatus: null }));
    expect(button()?.getAttribute("aria-label")).toBe("Send answer");
    expect(status()).toBe(touchLikeInput ? "Enter adds a new line. Send answer." : "Enter: Send answer.");

    await act(async () => renderAction({ primaryActionBlockedStatus: blockedStatus, sendButtonDisabled: true }));
    expect(button()?.getAttribute("aria-label")).toBe("Send message");
    expect(button()?.disabled).toBe(true);
    expect(status()).toBe(blockedStatus);
  });

  it("makes active Steer mode visible and announces the Enter behavior", async () => {
    const renderSurface = (primaryActionMode: "send" | "steer") =>
      root.render(
        <ChatComposerSurface
          {...createProps({
            primaryActionMode,
            showVoicePrimaryAction: false,
          })}
        />,
      );

    await act(async () => renderSurface("send"));

    const sendButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="chat-send-button"]',
    );
    const actionStatus = container.querySelector('[data-testid="chat-primary-action-status"]');

    expect(sendButton?.getAttribute("aria-label")).toBe("Send message");
    expect(sendButton?.getAttribute("title")).toBe("Send message");
    expect(sendButton?.getAttribute("data-send-mode")).toBe("send");
    expect(container.querySelector('[data-testid="chat-steer-action-label"]')).toBeNull();
    expect(actionStatus?.getAttribute("role")).toBe("status");
    expect(actionStatus?.getAttribute("aria-live")).toBe("polite");
    expect(actionStatus?.getAttribute("aria-atomic")).toBe("true");
    expect(actionStatus?.textContent).toBe("Enter sends the message.");

    await act(async () => renderSurface("steer"));

    expect(container.querySelector('[data-testid="chat-send-button"]')).toBe(sendButton);
    expect(sendButton?.getAttribute("aria-label")).toBe("Steer current reply (Enter)");
    expect(sendButton?.getAttribute("title")).toBe("Steer current reply (Enter)");
    expect(sendButton?.getAttribute("data-send-mode")).toBe("steer");
    expect(sendButton?.className).not.toContain("!w-auto");
    expect(container.querySelector('[data-testid="chat-steer-action-label"]')).toBeNull();
    expect(container.querySelector('[data-testid="chat-send-action-icon"]')).not.toBeNull();
    expect(actionStatus?.textContent).toBe("Enter steers the current reply.");

    await act(async () => renderSurface("send"));

    expect(container.querySelector('[data-testid="chat-steer-action-label"]')).toBeNull();
    expect(actionStatus?.textContent).toBe("Enter sends the message.");
  });

  it("on touch input says Enter adds a line and the send button sends, matching the Enter behaviour", async () => {
    const renderSurface = (primaryActionMode: "send" | "steer") =>
      root.render(
        <ChatComposerSurface
          {...createProps({
            primaryActionMode,
            showVoicePrimaryAction: false,
            touchLikeInput: true,
          })}
        />,
      );

    await act(async () => renderSurface("send"));
    const actionStatus = container.querySelector('[data-testid="chat-primary-action-status"]');
    expect(actionStatus?.textContent).toBe("Enter adds a new line. The send button sends the message.");
    expect(actionStatus?.textContent).not.toContain("Enter sends");

    await act(async () => renderSurface("steer"));
    const sendButton = container.querySelector<HTMLButtonElement>('[data-testid="chat-send-button"]');
    expect(sendButton?.getAttribute("aria-label")).toBe("Steer current reply");
    expect(actionStatus?.textContent).toBe("Enter adds a new line. The send button steers the current reply.");
  });

  it("says why a send would be refused instead of announcing that Enter sends", async () => {
    const blockedStatus = "Instafy's browser is still connecting.";
    const renderSurface = (overrides: Partial<ComponentProps<typeof ChatComposerSurface>> = {}) =>
      root.render(
        <ChatComposerSurface
          {...createProps({
            showVoicePrimaryAction: false,
            sendButtonDisabled: true,
            primaryActionBlockedStatus: blockedStatus,
            ...overrides,
          })}
        />,
      );

    await act(async () => renderSurface());
    const actionStatus = container.querySelector('[data-testid="chat-primary-action-status"]');
    const sendButton = container.querySelector<HTMLButtonElement>('[data-testid="chat-send-button"]');
    expect(actionStatus?.textContent).toBe(blockedStatus);
    expect(sendButton?.disabled).toBe(true);

    await act(async () => renderSurface({ primaryActionMode: "steer" }));
    expect(actionStatus?.textContent).toBe(blockedStatus);

    await act(async () => renderSurface({ touchLikeInput: true }));
    expect(actionStatus?.textContent).toBe(blockedStatus);

    await act(async () => renderSurface({ primaryActionBlockedStatus: null, sendButtonDisabled: false }));
    expect(actionStatus?.textContent).toBe("Enter sends the message.");
    expect(container.querySelector<HTMLButtonElement>('[data-testid="chat-send-button"]')?.disabled).toBe(false);
  });

  it("previews Queue and Stash from desktop modifiers, then restores Steer on release", async () => {
    await act(async () => {
      root.render(
        <ChatComposerSurface
          {...createProps({
            chatInputProps: {
              ...createProps().chatInputProps,
              value: "A useful draft",
            },
            composerActionMenuProps: {
              onQueueMessage: vi.fn(),
              onStashDraft: vi.fn(),
            } as never,
            primaryActionMode: "steer",
            showVoicePrimaryAction: false,
          })}
        />,
      );
    });

    const input = container.querySelector<HTMLElement>('[data-testid="chat-input"]');
    const sendButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="chat-send-button"]',
    );
    input?.setAttribute("tabindex", "0");
    await act(async () => input?.focus());

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Meta", metaKey: true, bubbles: true }),
      );
    });

    expect(sendButton?.getAttribute("data-send-mode")).toBe("queue");
    expect(sendButton?.getAttribute("data-send-modifier-preview")).toBe("queue");
    expect(sendButton?.getAttribute("aria-label")).toBe(
      "Queue message (Command or Ctrl plus Enter)",
    );
    expect(container.querySelector('[data-testid="chat-queue-action-icon"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="chat-send-action-icon"]')).toBeNull();
    expect(container.querySelector('[data-testid="chat-primary-action-status"]')?.textContent).toBe(
      "Queue selected. Press Enter or click to queue the message.",
    );

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Shift",
          metaKey: true,
          shiftKey: true,
          bubbles: true,
        }),
      );
    });

    expect(sendButton?.getAttribute("data-send-mode")).toBe("stash");
    expect(sendButton?.getAttribute("data-send-modifier-preview")).toBe("stash");
    expect(sendButton?.getAttribute("aria-label")).toBe(
      "Stash draft (Command or Ctrl plus Shift plus Enter)",
    );
    expect(container.querySelector('[data-testid="chat-stash-action-icon"]')).not.toBeNull();

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keyup", {
          key: "Shift",
          metaKey: true,
          shiftKey: false,
          bubbles: true,
        }),
      );
    });
    expect(sendButton?.getAttribute("data-send-mode")).toBe("queue");

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keyup", { key: "Meta", bubbles: true }));
    });
    expect(sendButton?.getAttribute("data-send-mode")).toBe("steer");
    expect(sendButton?.hasAttribute("data-send-modifier-preview")).toBe(false);
    expect(sendButton?.getAttribute("aria-label")).toBe("Steer current reply (Enter)");
    expect(container.querySelector('[data-testid="chat-send-action-icon"]')).not.toBeNull();

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Shift", shiftKey: true, bubbles: true }),
      );
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Alt", altKey: true, bubbles: true }),
      );
    });
    expect(sendButton?.getAttribute("data-send-mode")).toBe("steer");

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "AltGraph",
          ctrlKey: true,
          altKey: true,
          bubbles: true,
        }),
      );
    });
    expect(sendButton?.getAttribute("data-send-mode")).toBe("steer");

    const composerMenu = document.createElement("div");
    composerMenu.dataset.testid = "chat-slash-command-menu";
    document.body.appendChild(composerMenu);
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Meta", metaKey: true, bubbles: true }),
      );
    });
    expect(sendButton?.getAttribute("data-send-mode")).toBe("steer");
    composerMenu.remove();

    const outsideButton = document.createElement("button");
    document.body.appendChild(outsideButton);
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Meta", metaKey: true, bubbles: true }),
      );
      outsideButton.focus();
    });
    expect(sendButton?.getAttribute("data-send-mode")).toBe("steer");
    outsideButton.remove();

    await act(async () => input?.focus());
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Meta", metaKey: true, bubbles: true }),
      );
    });
    expect(sendButton?.getAttribute("data-send-mode")).toBe("queue");
    const visibilityState = vi
      .spyOn(document, "visibilityState", "get")
      .mockReturnValue("hidden");
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(sendButton?.getAttribute("data-send-mode")).toBe("steer");
    visibilityState.mockRestore();
  });

  it("previews held modifiers even when the editor stops keyboard-event bubbling", async () => {
    await act(async () => {
      root.render(
        <ChatComposerSurface
          {...createProps({
            chatInputProps: {
              ...createProps().chatInputProps,
              value: "A useful draft",
            },
            composerActionMenuProps: {
              onQueueMessage: vi.fn(),
              onStashDraft: vi.fn(),
            } as never,
            showVoicePrimaryAction: false,
          })}
        />,
      );
    });

    const input = container.querySelector<HTMLElement>('[data-testid="chat-input"]');
    const sendButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="chat-send-button"]',
    );
    input?.setAttribute("tabindex", "0");
    await act(async () => input?.focus());
    const stopBubbling = (event: KeyboardEvent) => event.stopPropagation();
    input?.addEventListener("keydown", stopBubbling);
    input?.addEventListener("keyup", stopBubbling);

    await act(async () => {
      input?.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Meta",
          metaKey: true,
          bubbles: true,
        }),
      );
    });
    expect(sendButton?.getAttribute("data-send-mode")).toBe("queue");
    expect(container.querySelector('[data-testid="chat-queue-action-icon"]')).not.toBeNull();

    await act(async () => {
      input?.dispatchEvent(
        new KeyboardEvent("keyup", {
          key: "Meta",
          bubbles: true,
        }),
      );
    });
    expect(sendButton?.getAttribute("data-send-mode")).toBe("send");

    input?.removeEventListener("keydown", stopBubbling);
    input?.removeEventListener("keyup", stopBubbling);
  });

  it("performs the previewed Queue or Stash action on modifier-click", async () => {
    const onQueueMessage = vi.fn();
    const onStashDraft = vi.fn();
    const onSendButtonPress = vi.fn();
    await act(async () => {
      root.render(
        <ChatComposerSurface
          {...createProps({
            chatInputProps: {
              ...createProps().chatInputProps,
              value: "A useful draft",
            },
            composerActionMenuProps: {
              onQueueMessage,
              onStashDraft,
            } as never,
            onSendButtonPress,
            showVoicePrimaryAction: false,
          })}
        />,
      );
    });

    const sendButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="chat-send-button"]',
    );
    await act(async () => sendButton?.focus());

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Meta", metaKey: true, bubbles: true }),
      );
    });
    expect(sendButton?.getAttribute("data-send-mode")).toBe("queue");
    await act(async () => {
      sendButton?.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true }),
      );
    });
    expect(onQueueMessage).toHaveBeenCalledTimes(1);
    expect(onStashDraft).not.toHaveBeenCalled();
    expect(onSendButtonPress).not.toHaveBeenCalled();

    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 0));
      window.dispatchEvent(new KeyboardEvent("keyup", { key: "Meta", bubbles: true }));
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Control", ctrlKey: true, bubbles: true }),
      );
    });
    expect(sendButton?.getAttribute("data-send-mode")).toBe("queue");
    await act(async () => {
      sendButton?.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }),
      );
    });
    expect(onQueueMessage).toHaveBeenCalledTimes(2);
    expect(onSendButtonPress).not.toHaveBeenCalled();

    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 0));
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Shift",
          ctrlKey: true,
          shiftKey: true,
          bubbles: true,
        }),
      );
    });
    expect(sendButton?.getAttribute("data-send-mode")).toBe("stash");
    await act(async () => {
      sendButton?.dispatchEvent(
        new MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          ctrlKey: true,
          shiftKey: true,
        }),
      );
    });
    expect(onStashDraft).toHaveBeenCalledTimes(1);
    expect(onSendButtonPress).not.toHaveBeenCalled();
  });

  it("does not perform an alternate action unless that mode is visibly previewed", async () => {
    const onQueueMessage = vi.fn();
    const onStashDraft = vi.fn();
    const onSendButtonPress = vi.fn();
    await act(async () => {
      root.render(
        <ChatComposerSurface
          {...createProps({
            chatInputProps: {
              ...createProps().chatInputProps,
              value: "A useful draft",
            },
            composerActionMenuProps: {
              onQueueMessage,
              onStashDraft,
            } as never,
            onSendButtonPress,
            showVoicePrimaryAction: false,
          })}
        />,
      );
    });

    const input = container.querySelector<HTMLElement>('[data-testid="chat-input"]');
    const sendButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="chat-send-button"]',
    );
    input?.setAttribute("tabindex", "0");
    const outsideButton = document.createElement("button");
    document.body.appendChild(outsideButton);
    await act(async () => outsideButton.focus());
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Meta", metaKey: true, bubbles: true }),
      );
      sendButton?.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true }),
      );
    });
    expect(sendButton?.getAttribute("data-send-mode")).toBe("send");
    expect(onQueueMessage).not.toHaveBeenCalled();
    expect(onStashDraft).not.toHaveBeenCalled();
    expect(onSendButtonPress).toHaveBeenCalledTimes(1);
    outsideButton.remove();

    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 0));
      window.dispatchEvent(new KeyboardEvent("keyup", { key: "Meta", bubbles: true }));
      input?.focus();
    });
    const composerMenu = document.createElement("div");
    composerMenu.dataset.testid = "assistant-mention-menu";
    document.body.appendChild(composerMenu);
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Meta", metaKey: true, bubbles: true }),
      );
      sendButton?.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true }),
      );
    });
    expect(sendButton?.getAttribute("data-send-mode")).toBe("send");
    expect(onQueueMessage).not.toHaveBeenCalled();
    expect(onStashDraft).not.toHaveBeenCalled();
    expect(onSendButtonPress).toHaveBeenCalledTimes(2);
    composerMenu.remove();
  });

  it("previews and performs Queue or Stash when ordinary Send is unavailable", async () => {
    const onQueueMessage = vi.fn();
    const onStashDraft = vi.fn();
    const onSendButtonPress = vi.fn();
    await act(async () => {
      root.render(
        <ChatComposerSurface
          {...createProps({
            chatInputProps: {
              ...createProps().chatInputProps,
              value: "Save this useful draft",
            },
            composerActionMenuProps: {
              onQueueMessage,
              onStashDraft,
            } as never,
            onSendButtonPress,
            sendButtonDisabled: true,
            showVoicePrimaryAction: false,
          })}
        />,
      );
    });

    const input = container.querySelector<HTMLElement>('[data-testid="chat-input"]');
    const sendButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="chat-send-button"]',
    );
    input?.setAttribute("tabindex", "0");
    await act(async () => input?.focus());
    expect(sendButton?.disabled).toBe(true);

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Meta", metaKey: true, bubbles: true }),
      );
    });
    expect(sendButton?.getAttribute("data-send-mode")).toBe("queue");
    expect(sendButton?.disabled).toBe(false);
    await act(async () => {
      sendButton?.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true }),
      );
    });
    expect(onQueueMessage).toHaveBeenCalledTimes(1);
    expect(onSendButtonPress).not.toHaveBeenCalled();

    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 0));
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Shift",
          metaKey: true,
          shiftKey: true,
          bubbles: true,
        }),
      );
    });
    expect(sendButton?.getAttribute("data-send-mode")).toBe("stash");
    expect(sendButton?.disabled).toBe(false);
    await act(async () => {
      sendButton?.dispatchEvent(
        new MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          metaKey: true,
          shiftKey: true,
        }),
      );
    });
    expect(onStashDraft).toHaveBeenCalledTimes(1);
    expect(onSendButtonPress).not.toHaveBeenCalled();
  });

  it("does not preview or execute unavailable modifier actions", async () => {
    const onQueueMessage = vi.fn();
    const onStashDraft = vi.fn();
    const onSendButtonPress = vi.fn();
    await act(async () => {
      root.render(
        <ChatComposerSurface
          {...createProps({
            chatInputProps: {
              ...createProps().chatInputProps,
              value: "A useful draft",
            },
            composerActionMenuProps: {
              onQueueMessage,
              onStashDraft,
              queueDisabled: true,
              stashDisabled: true,
            } as never,
            onSendButtonPress,
            showVoicePrimaryAction: false,
          })}
        />,
      );
    });

    const sendButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="chat-send-button"]',
    );
    await act(async () => sendButton?.focus());
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Meta", metaKey: true, bubbles: true }),
      );
    });
    expect(sendButton?.getAttribute("data-send-mode")).toBe("send");

    await act(async () => {
      sendButton?.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true }),
      );
    });
    expect(onQueueMessage).not.toHaveBeenCalled();
    expect(onStashDraft).not.toHaveBeenCalled();
    expect(onSendButtonPress).toHaveBeenCalledTimes(1);
  });

  it("does not preview a modifier action without a usable draft", async () => {
    await act(async () => {
      root.render(
        <ChatComposerSurface
          {...createProps({
            composerActionMenuProps: {
              onQueueMessage: vi.fn(),
              onStashDraft: vi.fn(),
            } as never,
            showVoicePrimaryAction: false,
          })}
        />,
      );
    });

    const sendButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="chat-send-button"]',
    );
    await act(async () => sendButton?.focus());
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Meta", metaKey: true, bubbles: true }),
      );
    });

    expect(sendButton?.getAttribute("data-send-mode")).toBe("send");
    expect(sendButton?.hasAttribute("data-send-modifier-preview")).toBe(false);
  });
});
