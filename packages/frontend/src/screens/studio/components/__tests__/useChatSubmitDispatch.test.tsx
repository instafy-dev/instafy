// @vitest-environment jsdom

import { act, type MutableRefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { composerTextWithDraftRestored, useChatSubmitDispatch } from "../useChatSubmitDispatch";
import { useChatComposerAttachments } from "../useChatComposerAttachments";
import { ChatAttachmentUploadError } from "../../../../lib/chatAttachments";
import { ReviewRefused } from "../../../../conversations/agentReview";
import { TurnEngineSendRefusedError } from "../../../../conversations/turnEngineSendRefusal";
import type { SubmitConversationOptions } from "../../../../conversations/useConversation";

type HookOptions = Parameters<typeof useChatSubmitDispatch>[0];
type HookResult = ReturnType<typeof useChatSubmitDispatch>;

function Harness({
  options,
  resultRef,
}: {
  options: HookOptions;
  resultRef: MutableRefObject<HookResult | null>;
}) {
  resultRef.current = useChatSubmitDispatch(options);
  return null;
}

describe("useChatSubmitDispatch", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("forwards an explicit Personal Browser runtime override, whom the send is for and who has the goal", async () => {
    const onSubmit = vi.fn(async () => undefined);
    const options: HookOptions = {
      activeConversationId: "conversation-1",
      removeSentImageAttachments: vi.fn(),
      focusInput: vi.fn(),
      isChatInputFocused: vi.fn(() => false),
      latestInputValueRef: { current: "Use this browser" },
      mentionableAgentHandles: ["octo"],
      goalAgentHandle: "claude",
      clearDraft: vi.fn(), recoverDraft: vi.fn(),
      onInputChange: vi.fn(),
      onSubmit,
      scrollToBottom: vi.fn(),
      setSendingAttachment: vi.fn(),
      shouldAutoScrollRef: { current: false },
    };
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => {
      root.render(<Harness options={options} resultRef={resultRef} />);
    });

    await act(async () => {
      await resultRef.current?.performSubmit({
        message: "Use this browser",
        editorState: null,
        imageFiles: [],
        metadata: { browserTransport: "desktop-personal" },
        targetAgentHandles: ["claude"],
        clientMessageId: "waited-1",
        runtimeOverride: {
          runtimeId: "desktop-personal-project-1",
          runtimeDisplayName: "Personal Browser on this device",
          preferRuntime: false,
        },
      });
    });

    expect(onSubmit).toHaveBeenCalledWith(
      "conversation-1",
      "Use this browser",
      expect.objectContaining({
        goalAgentHandle: "claude",
        targetAgentHandles: ["claude"],
        clientMessageId: "waited-1",
        metadata: { browserTransport: "desktop-personal" },
        runtimeOverride: {
          runtimeId: "desktop-personal-project-1",
          runtimeDisplayName: "Personal Browser on this device",
          preferRuntime: false,
        },
      }),
    );
  });
  it("clears the submitted draft without pulling an earlier reader to the bottom", async () => {
    const options: HookOptions = {
      activeConversationId: "chat", removeSentImageAttachments: vi.fn(),
      focusInput: vi.fn(), isChatInputFocused: () => true,
      latestInputValueRef: { current: "Hi" }, mentionableAgentHandles: [],
      clearDraft: vi.fn(), recoverDraft: vi.fn(),
      onInputChange: vi.fn(), onSubmit: vi.fn(async () => {}),
      scrollToBottom: vi.fn(), setSendingAttachment: vi.fn(), shouldAutoScrollRef: { current: false },
    };
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => root.render(<Harness options={options} resultRef={resultRef} />));
    await resultRef.current!.performSubmit({ message: "Hi", editorState: null, imageFiles: [], preserveReadingPosition: true });
    expect(options.onInputChange).toHaveBeenCalledWith("chat", "", null);
    expect(options.focusInput).not.toHaveBeenCalled();
    expect(options.scrollToBottom).not.toHaveBeenCalled();
    expect(options.shouldAutoScrollRef.current).toBe(false);
  });

  it.each(["another chat", "another tab"])("empties the box of the chat a queued message left, by its own words, with the person in %s", async where => {
    const options: HookOptions = {
      activeConversationId: "chat", removeSentImageAttachments: vi.fn(),
      focusInput: vi.fn(), isChatInputFocused: () => true,
      latestInputValueRef: { current: "Hi" }, mentionableAgentHandles: [],
      onInputChange: vi.fn(), clearInputEditor: vi.fn(), clearDraft: vi.fn(), recoverDraft: vi.fn(), onSubmit: vi.fn(async () => {}),
      scrollToBottom: vi.fn(), setSendingAttachment: vi.fn(), shouldAutoScrollRef: { current: false },
    };
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => root.render(<Harness options={options} resultRef={resultRef} />));
    const { clearComposerIfUnchanged } = resultRef.current!;
    // A tab has its own panel. The one left behind knows only the words it had.
    await act(async () => root.render(where === "another tab" ? null
      : <Harness options={{ ...options, activeConversationId: "another" }} resultRef={resultRef} />));
    clearComposerIfUnchanged("chat", "Hi");
    expect(options.clearDraft).toHaveBeenCalledExactlyOnceWith("chat", "Hi");
    expect(options.onInputChange).not.toHaveBeenCalled();
    expect(options.clearInputEditor).not.toHaveBeenCalled();
  });

  it.each(["scrolled up", "changed chats", "still following"])("respects the reader after sending if they %s", async change => {
    let finish!: () => void;
    let frame!: FrameRequestCallback;
    const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation(callback => { frame = callback; return 1; });
    const options: HookOptions = {
      activeConversationId: "chat", removeSentImageAttachments: vi.fn(),
      focusInput: vi.fn(), isChatInputFocused: () => true,
      latestInputValueRef: { current: "Hi" }, mentionableAgentHandles: [],
      clearDraft: vi.fn(), recoverDraft: vi.fn(),
      onInputChange: vi.fn(), onSubmit: () => new Promise(resolve => { finish = resolve; }),
      scrollToBottom: vi.fn(), setSendingAttachment: vi.fn(), shouldAutoScrollRef: { current: false },
    };
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => root.render(<Harness options={options} resultRef={resultRef} />));
    const sent = resultRef.current!.performSubmit({ message: "Hi", editorState: null, imageFiles: [] });
    raf.mockRestore();
    expect(options.shouldAutoScrollRef.current).toBe(true);
    expect(options.scrollToBottom).toHaveBeenCalledOnce();
    if (change === "scrolled up") options.shouldAutoScrollRef.current = false;
    if (change === "changed chats") {
      await act(async () => root.render(<Harness options={{ ...options, activeConversationId: "next" }} resultRef={resultRef} />));
    }
    frame(0);
    finish();
    await expect(sent).resolves.toBe(true);
    expect(options.shouldAutoScrollRef.current).toBe(change !== "scrolled up");
    expect(options.scrollToBottom).toHaveBeenCalledTimes(change === "still following" ? 3 : 1);
    expect(options.focusInput).toHaveBeenCalledTimes(change === "still following" ? 1 : 0);
  });

  it("leaves the composer, staged images, focus and scroll alone for an automatic send", async () => {
    // A failed run's automatic retry fires while the person may be writing the
    // next message (with a screenshot attached) or reading further up.
    const onSubmit = vi.fn(async () => undefined);
    const latestInputValueRef = { current: "Build me a landing page" };
    const options: HookOptions = {
      activeConversationId: "conversation-1",
      clearInputEditor: vi.fn(),
      removeSentImageAttachments: vi.fn(),
      focusInput: vi.fn(),
      isChatInputFocused: vi.fn(() => true),
      latestInputValueRef,
      mentionableAgentHandles: ["octo"],
      clearDraft: vi.fn(), recoverDraft: vi.fn(),
      onInputChange: vi.fn(),
      onSubmit,
      scrollToBottom: vi.fn(),
      setSendingAttachment: vi.fn(),
      shouldAutoScrollRef: { current: false },
    };
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => {
      root.render(<Harness options={options} resultRef={resultRef} />);
    });

    await act(async () => {
      await resultRef.current?.performSubmit({
        message: "Build me a landing page",
        editorState: null,
        imageFiles: [],
        metadata: { retryOfMessageId: "failure-1" },
        automatic: true,
      });
    });

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(options.removeSentImageAttachments).not.toHaveBeenCalled();
    expect(options.scrollToBottom).not.toHaveBeenCalled();
    expect(options.shouldAutoScrollRef.current).toBe(false);
    expect(options.focusInput).not.toHaveBeenCalled();
    // Even a draft that matches the resent text is the person's to keep.
    expect(options.onInputChange).not.toHaveBeenCalled();
    expect(options.clearInputEditor).not.toHaveBeenCalled();
    expect(latestInputValueRef.current).toBe("Build me a landing page");
    // The send still counts as in flight while it goes out.
    expect(options.setSendingAttachment).toHaveBeenNthCalledWith(1, true);
    expect(options.setSendingAttachment).toHaveBeenLastCalledWith(false);
  });

  describe("when an attachment upload fails", () => {
    const image = new File(["png"], "shot.png", { type: "image/png" });
    function optionsFor(overrides: Partial<HookOptions> = {}): HookOptions {
      return {
        activeConversationId: "conversation-1",
        clearInputEditor: vi.fn(),
        removeSentImageAttachments: vi.fn(),
        focusInput: vi.fn(),
        isChatInputFocused: vi.fn(() => false),
        latestInputValueRef: { current: "What is in this screenshot?" },
        mentionableAgentHandles: ["octo"],
        clearDraft: vi.fn(), recoverDraft: vi.fn(),
        onInputChange: vi.fn(),
        onSubmit: vi.fn(async () => {
          throw new ChatAttachmentUploadError("Couldn't reach storage. Check your connection and try again.");
        }),
        scrollToBottom: vi.fn(),
        setSendingAttachment: vi.fn(),
        shouldAutoScrollRef: { current: false },
        ...overrides,
      };
    }
    async function submitWith(options: HookOptions) {
      const resultRef: MutableRefObject<HookResult | null> = { current: null };
      await act(async () => {
        root.render(<Harness options={options} resultRef={resultRef} />);
      });
      let sent: boolean | undefined;
      await act(async () => {
        sent = await resultRef.current?.performSubmit({
          message: "What is in this screenshot?",
          editorState: "{\"root\":{}}",
          imageFiles: [image],
        });
      });
      return sent;
    }

    it("puts the unsent text back in the composer and keeps the staged images", async () => {
      const options = optionsFor({ markImageAttachmentsSending: vi.fn() });
      // Nothing went out, so the caller must not treat the draft as sent.
      await expect(submitWith(options)).resolves.toBe(false);
      // The images were shown as on their way, then freed again.
      expect(options.markImageAttachmentsSending).toHaveBeenNthCalledWith(1, [image], true);
      expect(options.markImageAttachmentsSending).toHaveBeenLastCalledWith([image], false);
      const latestInputValueRef = options.latestInputValueRef;

      // The composer was cleared for the send, then given the draft back.
      expect(options.onInputChange).toHaveBeenNthCalledWith(1, "conversation-1", "", null);
      expect(options.onInputChange).toHaveBeenLastCalledWith(
        "conversation-1",
        "What is in this screenshot?",
        "{\"root\":{}}",
      );
      expect(latestInputValueRef.current).toBe("What is in this screenshot?");
      expect(options.removeSentImageAttachments).not.toHaveBeenCalled();
      expect(options.setSendingAttachment).toHaveBeenLastCalledWith(false);
    });

    it("keeps text typed during the upload below the restored draft", async () => {
      const latestInputValueRef = { current: "What is in this screenshot?" };
      const options = optionsFor({
        latestInputValueRef,
        onSubmit: vi.fn(async () => {
          latestInputValueRef.current = "and one more thing";
          throw new ChatAttachmentUploadError("Attachments must be 20 MB or smaller.");
        }),
      });
      await submitWith(options);
      expect(latestInputValueRef.current).toBe("What is in this screenshot?\n\nand one more thing");
      expect(options.onInputChange).toHaveBeenLastCalledWith(
        "conversation-1",
        "What is in this screenshot?\n\nand one more thing",
        null,
      );
    });

    it.each(["another chat", "another tab"])("gives the draft back to the chat it was sent from after the person moved to %s", async where => {
      // A slow upload: the person sends in one chat, opens another, and the
      // upload fails there. The first chat's composer was emptied for the send.
      const latestInputValueRef = { current: "What is in this screenshot?" };
      const onInputChange = vi.fn();
      const removeSentImageAttachments = vi.fn();
      let failUpload!: () => void;
      const onSubmit = vi.fn(
        () =>
          new Promise<void>((_resolve, reject) => {
            failUpload = () =>
              reject(new ChatAttachmentUploadError("Couldn't reach storage. Check your connection and try again."));
          }),
      );
      const options = optionsFor({ latestInputValueRef, onInputChange, onSubmit, removeSentImageAttachments });
      const resultRef: MutableRefObject<HookResult | null> = { current: null };
      await act(async () => {
        root.render(<Harness options={options} resultRef={resultRef} />);
      });
      let sending!: Promise<boolean>;
      await act(async () => {
        sending = resultRef.current!.performSubmit({
          message: "What is in this screenshot?",
          editorState: "{\"root\":{}}",
          imageFiles: [image],
        });
      });
      // The other chat has its own draft in the composer now. A tab has its
      // own panel, and the one left behind still knows the words it had.
      const left = where === "another tab" ? "What is in this screenshot?" : "Notes for the other chat";
      latestInputValueRef.current = left;
      await act(async () => {
        root.render(where === "another tab" ? null
          : <Harness options={{ ...options, activeConversationId: "conversation-2" }} resultRef={resultRef} />);
      });
      onInputChange.mockClear();
      await act(async () => {
        failUpload();
        await expect(sending).resolves.toBe(false);
      });

      expect(options.recoverDraft).toHaveBeenCalledExactlyOnceWith("conversation-1", {
        draft: "What is in this screenshot?", draftEditorState: "{\"root\":{}}",
      });
      // The chat on screen keeps its own draft, and its tray is not touched.
      expect(onInputChange).not.toHaveBeenCalled();
      expect(latestInputValueRef.current).toBe(left);
      expect(removeSentImageAttachments).not.toHaveBeenCalled();
    });

    it("leaves other failures to their callers", async () => {
      const options = optionsFor({
        onSubmit: vi.fn(async () => {
          throw new Error("browser task was not dispatched");
        }),
      });
      const resultRef: MutableRefObject<HookResult | null> = { current: null };
      await act(async () => {
        root.render(<Harness options={options} resultRef={resultRef} />);
      });
      await expect(
        resultRef.current!.performSubmit({ message: "hi", editorState: null, imageFiles: [] }),
      ).rejects.toThrow("browser task was not dispatched");
      expect(options.setSendingAttachment).toHaveBeenLastCalledWith(false);
    });
  });

  it("restores a failed first send without losing the next draft", async () => {
    const latestInputValueRef = { current: "First question" };
    const options: HookOptions = {
      activeConversationId: "chat", latestInputValueRef, clearDraft: vi.fn(), recoverDraft: vi.fn(), onInputChange: vi.fn(),
      removeSentImageAttachments: vi.fn(), focusInput: vi.fn(), isChatInputFocused: () => false,
      mentionableAgentHandles: [], scrollToBottom: vi.fn(), setSendingAttachment: vi.fn(),
      shouldAutoScrollRef: { current: false },
      onSubmit: async (_, __, submission) => {
        expect(latestInputValueRef.current).toBe("");
        latestInputValueRef.current = "Next question";
        submission?.onDispatchFailed?.();
      },
    };
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => root.render(<Harness options={options} resultRef={resultRef} />));
    await expect(resultRef.current!.performSubmit({
      message: "First question", editorState: null, imageFiles: [], recoverDraft: true,
    })).resolves.toBe(false);
    expect(latestInputValueRef.current).toBe("Next question");
    expect(options.onInputChange).toHaveBeenCalledExactlyOnceWith("chat", "", null);
  });

  it("keeps a review draft intact on a refused backup and clears it only on acceptance", async () => {
    const message = "@sky review the changes";
    const image = new File(["preview"], "screen.png");
    const latestInputValueRef = { current: message };
    const options: HookOptions = {
      activeConversationId: "chat", clearInputEditor: vi.fn(), focusInput: vi.fn(),
      isChatInputFocused: () => false, latestInputValueRef, mentionableAgentHandles: ["sky"],
      clearDraft: vi.fn(), recoverDraft: vi.fn(),
      onInputChange: vi.fn(), removeSentImageAttachments: vi.fn(), scrollToBottom: vi.fn(),
      setSendingAttachment: vi.fn(), shouldAutoScrollRef: { current: false },
      onSubmit: vi.fn(async () => {}).mockRejectedValueOnce(new ReviewRefused("Choose another reviewer.")),
    };
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => { root.render(<Harness options={options} resultRef={resultRef} />); });
    const send = () => resultRef.current!.performSubmit({
      message, editorState: null, imageFiles: [image], metadata: { agentReview: { requireDifferentAi: true } },
    });
    await act(async () => { await expect(send()).resolves.toBe(false); });
    expect(resultRef.current!.reviewRefusal).toBe("Choose another reviewer.");
    expect(options.onInputChange).not.toHaveBeenCalled();
    expect(latestInputValueRef.current).toBe(message);
    expect(vi.mocked(options.onSubmit).mock.calls[0][2]?.onAttachmentsStored).toBeUndefined();
    expect(options.removeSentImageAttachments).not.toHaveBeenCalled();
    await act(async () => {
      root.render(<Harness options={{ ...options, composerDraftKey: "other-chat" }} resultRef={resultRef} />);
    });
    expect(resultRef.current!.reviewRefusal).toBeUndefined();
    await act(async () => { root.render(<Harness options={options} resultRef={resultRef} />); });
    expect(resultRef.current!.reviewRefusal).toBeUndefined();
    await act(async () => { await expect(send()).resolves.toBe(true); });
    expect(options.removeSentImageAttachments).toHaveBeenCalledExactlyOnceWith([image]);
    expect(options.onInputChange).toHaveBeenCalledWith("chat", "", null);
  });

  describe("when the controller refuses a send because a turn engine can't take it", () => {
    // docs/Local-Engine-Turns.md 11.6: nothing went out, so the words go back
    // in the composer, for the person to change and send again, and the send
    // resolves false.
    const refused = new TurnEngineSendRefusedError({
      engineId: "claude-code",
      code: "claude_code_turn_unsupported",
      sentence: "Claude Code can't take attachments yet. Send your message without them.",
    });

    it("puts the words back in the composer, with their editor state, and reports nothing sent", async () => {
      const latestInputValueRef = { current: "@octo fix the failing login test" };
      const options: HookOptions = {
        activeConversationId: "conversation-1",
        clearInputEditor: vi.fn(),
        removeSentImageAttachments: vi.fn(),
        focusInput: vi.fn(),
        isChatInputFocused: vi.fn(() => false),
        latestInputValueRef,
        mentionableAgentHandles: ["octo"],
        clearDraft: vi.fn(), recoverDraft: vi.fn(),
        onInputChange: vi.fn(),
        onSubmit: vi.fn(async () => {
          throw refused;
        }),
        scrollToBottom: vi.fn(),
        setSendingAttachment: vi.fn(),
        shouldAutoScrollRef: { current: false },
      };
      const resultRef: MutableRefObject<HookResult | null> = { current: null };
      await act(async () => {
        root.render(<Harness options={options} resultRef={resultRef} />);
      });
      let sent: boolean | undefined;
      await act(async () => {
        sent = await resultRef.current?.performSubmit({
          message: "@octo fix the failing login test",
          editorState: "{\"root\":{}}",
          imageFiles: [],
          metadata: { input: { kind: "person" } },
          expectedLaneIdle: true,
        });
      });

      expect(sent).toBe(false);
      // Cleared for the send, then given back.
      expect(options.onInputChange).toHaveBeenNthCalledWith(1, "conversation-1", "", null);
      expect(options.onInputChange).toHaveBeenLastCalledWith(
        "conversation-1",
        "@octo fix the failing login test",
        "{\"root\":{}}",
      );
      expect(latestInputValueRef.current).toBe("@octo fix the failing login test");
      expect(options.setSendingAttachment).toHaveBeenLastCalledWith(false);
    });
  });

  describe("composerTextWithDraftRestored", () => {
    it("puts a draft above what was typed since, and leaves a composer that holds it alone", () => {
      expect(composerTextWithDraftRestored("Fix the login test", "")).toBe("Fix the login test");
      expect(composerTextWithDraftRestored("Fix the login test", "  ")).toBe("Fix the login test");
      expect(composerTextWithDraftRestored("Fix the login test", "and the signup")).toBe(
        "Fix the login test\n\nand the signup",
      );
      expect(composerTextWithDraftRestored("Fix the login test", " Fix the login test ")).toBeNull();
    });
  });

  describe("the staged images of a send", () => {
    const first = new File(["a"], "first.png", { type: "image/png" });

    it("leave the tray once stored, and only the images the send carried", async () => {
      const removeSentImageAttachments = vi.fn();
      const onSubmit = vi.fn(async (_id: string | null, _input: string, submitOptions?: SubmitConversationOptions) => {
        // The submit flow says so as it shows the message, before sending it.
        submitOptions?.onAttachmentsStored?.();
        expect(removeSentImageAttachments).toHaveBeenCalledExactlyOnceWith([first]);
      });
      const options: HookOptions = {
        activeConversationId: "conversation-1",
        clearInputEditor: vi.fn(),
        markImageAttachmentsSending: vi.fn(),
        removeSentImageAttachments,
        focusInput: vi.fn(),
        isChatInputFocused: vi.fn(() => false),
        latestInputValueRef: { current: "Look" },
        mentionableAgentHandles: ["octo"],
        clearDraft: vi.fn(), recoverDraft: vi.fn(),
        onInputChange: vi.fn(),
        onSubmit,
        scrollToBottom: vi.fn(),
        setSendingAttachment: vi.fn(),
        shouldAutoScrollRef: { current: false },
      };
      const resultRef: MutableRefObject<HookResult | null> = { current: null };
      await act(async () => {
        root.render(<Harness options={options} resultRef={resultRef} />);
      });
      let sent: boolean | undefined;
      await act(async () => {
        sent = await resultRef.current?.performSubmit({ message: "Look", editorState: null, imageFiles: [first] });
      });
      expect(sent).toBe(true);
      expect(onSubmit).toHaveBeenCalledTimes(1);
      expect(removeSentImageAttachments).toHaveBeenLastCalledWith([first]);
      expect(options.markImageAttachmentsSending).toHaveBeenNthCalledWith(1, [first], true);
    });

    function Composer({
      onSubmit,
      resultRef,
      draft,
    }: {
      draft?: MutableRefObject<string>;
      onSubmit: HookOptions["onSubmit"];
      resultRef: MutableRefObject<{
        attachments: ReturnType<typeof useChatComposerAttachments>;
        dispatch: HookResult;
      } | null>;
    }) {
      const attachments = useChatComposerAttachments({
        draftKey: "chat-a",
        isInputLocked: () => false,
        showStatus: vi.fn(),
      });
      const dispatch = useChatSubmitDispatch({
        activeConversationId: "chat-a",
        markImageAttachmentsSending: attachments.markImageAttachmentsSending,
        removeSentImageAttachments: attachments.removeSentImageAttachments,
        focusInput: vi.fn(),
        isChatInputFocused: () => false,
        latestInputValueRef: draft ?? { current: "" },
        mentionableAgentHandles: [],
        clearDraft: vi.fn(), recoverDraft: vi.fn(),
        onInputChange: (_id, value) => { if (draft) draft.current = value; },
        onSubmit,
        scrollToBottom: vi.fn(),
        setSendingAttachment: vi.fn(),
        shouldAutoScrollRef: { current: false },
      });
      resultRef.current = { attachments, dispatch };
      return null;
    }

    async function mountComposer(onSubmit: HookOptions["onSubmit"], draft?: MutableRefObject<string>) {
      vi.stubGlobal("URL", class extends URL {
        static createObjectURL(file: File) { return `blob:${file.name}`; }
        static revokeObjectURL() {}
      });
      const resultRef: MutableRefObject<{
        attachments: ReturnType<typeof useChatComposerAttachments>;
        dispatch: HookResult;
      } | null> = { current: null };
      await act(async () => {
        root.render(<Composer onSubmit={onSubmit} resultRef={resultRef} draft={draft} />);
      });
      return resultRef;
    }

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it("keep an image pasted during the upload for the next message", async () => {
      let finishUpload!: () => void;
      const onSubmit = vi.fn(
        (_id: string | null, _input: string, submitOptions?: SubmitConversationOptions) =>
          new Promise<void>((resolve) => {
            finishUpload = () => {
              submitOptions?.onAttachmentsStored?.();
              resolve();
            };
          }),
      );
      const composer = await mountComposer(onSubmit);
      const second = new File(["b"], "second.png", { type: "image/png" });
      await act(async () => composer.current!.attachments.attachImageFiles([first]));

      let sending!: Promise<boolean>;
      await act(async () => {
        sending = composer.current!.dispatch.performSubmit({ message: "Look", editorState: null, imageFiles: [first] });
      });
      expect(composer.current!.attachments.imageAttachments.map((item) => [item.file.name, item.sending ?? false]))
        .toEqual([["first.png", true]]);

      // While the first image uploads, the person pastes the next one.
      await act(async () => composer.current!.attachments.attachImageFiles([second]));
      // An image already uploading can't be taken back.
      const uploading = composer.current!.attachments.imageAttachments[0];
      await act(async () => composer.current!.attachments.removeImageAttachment(uploading.id));
      expect(composer.current!.attachments.imageAttachments.map((item) => item.file.name))
        .toEqual(["first.png", "second.png"]);

      await act(async () => {
        finishUpload();
        await expect(sending).resolves.toBe(true);
      });
      expect(composer.current!.attachments.imageAttachments.map((item) => [item.file.name, item.sending ?? false]))
        .toEqual([["second.png", false]]);
    });

    it.each([true, false])("keeps one visible draft through a slow send and respects edits and later images (refused %s)", async refused => {
      const draft = { current: "Make the table wider" };
      let finish!: () => void;
      const composer = await mountComposer((_id, _text, options) => new Promise(resolve => {
        finish = () => {
          if (refused) options?.onDispatchFailed?.();
          resolve();
        };
      }), draft);
      await act(async () => composer.current!.attachments.attachImageFiles([first]));
      let pending!: Promise<boolean>;
      act(() => {
        pending = composer.current!.dispatch.performSubmit({
          message: draft.current, editorState: null, imageFiles: [first], recoverDraft: true,
        });
      });
      expect(draft.current).toBe("Make the table wider");
      const second = new File(["b"], "second.png", { type: "image/png" });
      draft.current = "Make the table wider and taller";
      await act(async () => composer.current!.attachments.attachImageFiles([second]));
      await act(async () => { finish(); await expect(pending).resolves.toBe(!refused); });
      expect(draft.current).toBe("Make the table wider and taller");
      expect(composer.current!.attachments.imageAttachments.map(item => item.file.name))
        .toEqual(refused ? ["first.png", "second.png"] : ["second.png"]);
      expect(composer.current!.attachments.hasSendingAttachments).toBe(false);
    });

    it.each([true, false])("settles only the original image draft after a tab switch (refused %s)", async refused => {
      let finish!: () => void;
      const original: HookOptions = {
        activeConversationId: "chat-a", latestInputValueRef: { current: "Resize" }, clearDraft: vi.fn(), recoverDraft: vi.fn(), onInputChange: vi.fn(),
        clearAcceptedImageDraft: vi.fn(), removeSentImageAttachments: vi.fn(), focusInput: vi.fn(),
        isChatInputFocused: () => false, mentionableAgentHandles: [], scrollToBottom: vi.fn(),
        setSendingAttachment: vi.fn(), shouldAutoScrollRef: { current: false },
        onSubmit: (_id, _text, options) => new Promise(resolve => {
          finish = () => { if (refused) options?.onDispatchFailed?.(); resolve(); };
        }),
      };
      const other = { ...original, activeConversationId: "chat-b", latestInputValueRef: { current: "Resize" },
        onInputChange: vi.fn(), clearAcceptedImageDraft: vi.fn(), removeSentImageAttachments: vi.fn() };
      const resultRef: MutableRefObject<HookResult | null> = { current: null };
      await act(async () => root.render(<Harness options={original} resultRef={resultRef} />));
      let pending!: Promise<boolean>;
      act(() => {
        pending = resultRef.current!.performSubmit({ message: "Resize", editorState: "rich", imageFiles: [first], recoverDraft: true });
      });
      await act(async () => root.render(<Harness options={other} resultRef={resultRef} />));
      await act(async () => { finish(); await expect(pending).resolves.toBe(!refused); });
      expect(original.onInputChange).not.toHaveBeenCalled();
      expect(original.clearAcceptedImageDraft).toHaveBeenCalledTimes(refused ? 0 : 1);
      if (!refused) expect(original.clearAcceptedImageDraft).toHaveBeenCalledWith("chat-a", "Resize", "rich");
      expect(original.removeSentImageAttachments).toHaveBeenCalledTimes(refused ? 0 : 1);
      expect(other.onInputChange).not.toHaveBeenCalled();
      expect(other.clearAcceptedImageDraft).not.toHaveBeenCalled();
      expect(other.removeSentImageAttachments).not.toHaveBeenCalled();
      expect(other.latestInputValueRef.current).toBe("Resize");
    });

    it("leaves a matching draft typed while a waiting message is in flight alone", async () => {
      const draft = { current: "" };
      const composer = await mountComposer(async () => {
        await Promise.resolve();
        draft.current = "Move it";
      }, draft);
      await act(async () => {
        await expect(composer.current!.dispatch.performSubmit({
          message: "Move it", editorState: null, imageFiles: [], clientMessageId: "waited-1",
          preserveComposer: true, onAllowanceRefused: vi.fn(),
        })).resolves.toBe(true);
      });
      expect(draft.current).toBe("Move it");
    });

    it.each(["allowance", "not-sent"] as const)("returns false on a refused queue edit and leaves the visible draft alone (%s)", async reason => {
      const draft = { current: "Move it" };
      const onAllowanceRefused = vi.fn();
      const composer = await mountComposer(async (_id, _text, options) => {
        options?.onWaitingMessageRefused?.(reason);
      }, draft);
      await act(async () => {
        await expect(composer.current!.dispatch.performSubmit({
          message: "Move it", editorState: "rich", imageFiles: [], clientMessageId: "waited-1", onAllowanceRefused, preserveComposer: true,
        })).resolves.toBe(false);
      });
      expect(onAllowanceRefused).toHaveBeenCalledTimes(reason === "allowance" ? 1 : 0);
      expect(draft.current).toBe("Move it");
    });

    it("keeps a stored image staged for a composer send refused at the managed AI limit", async () => {
      const composer = await mountComposer(async (_id, _text, options) => {
        options?.onAttachmentsStored?.();
        options?.onDispatchFailed?.();
      });
      await act(async () => composer.current!.attachments.attachImageFiles([first]));
      const preview = composer.current!.attachments.imageAttachments[0];
      await act(async () => {
        await expect(composer.current!.dispatch.performSubmit({
          message: "Look", editorState: null, imageFiles: [first], recoverDraft: true,
        })).resolves.toBe(false);
      });
      expect(composer.current!.attachments.imageAttachments).toEqual([{ ...preview, sending: false }]);
    });

    it("can be removed again once a send has failed", async () => {
      const onSubmit = vi.fn(async () => {
        throw new ChatAttachmentUploadError("Too many uploads at once. Wait a moment and try again.");
      });
      const composer = await mountComposer(onSubmit);
      await act(async () => composer.current!.attachments.attachImageFiles([first]));
      await act(async () => {
        await expect(
          composer.current!.dispatch.performSubmit({ message: "Look", editorState: null, imageFiles: [first] }),
        ).resolves.toBe(false);
      });
      const [staged] = composer.current!.attachments.imageAttachments;
      expect(staged.sending).toBe(false);
      await act(async () => composer.current!.attachments.removeImageAttachment(staged.id));
      expect(composer.current!.attachments.imageAttachments).toEqual([]);
    });
  });
});
