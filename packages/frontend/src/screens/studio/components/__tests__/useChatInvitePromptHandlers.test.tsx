// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useChatInvitePromptHandlers } from "../useChatInvitePromptHandlers";
import { queuedMentionComposer, QUEUED_MENTION_USER_ID } from "./fixtures/queuedMentionComposer";

type Handlers = ReturnType<typeof useChatInvitePromptHandlers>;

describe("useChatInvitePromptHandlers", () => {
  let host: HTMLDivElement;
  let root: Root;
  let handlers: Handlers | null;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    handlers = null;
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  });

  function Harness(props: Parameters<typeof useChatInvitePromptHandlers>[0]) {
    handlers = useChatInvitePromptHandlers(props);
    return null;
  }

  it.each([
    ["handleInvitePromptInviteAndSend", true], ["handleInvitePromptSendWithout", true], ["handleInvitePromptInviteAndSend", false],
  ] as const)("keeps the original artifact reference and the message's own ID through %s, and says when it is out (%s)", async (answer, sent) => {
    const performSubmit = vi.fn().mockResolvedValue(sent);
    const onWaitingMessageSent = vi.fn();
    const onNotSent = vi.fn();
    const onInviteSent = vi.fn();
    const mention = queuedMentionComposer(" look");
    const workspaceMetadata = {
      artifactContext: { kind: "model", path: "cube.glb" },
      artifactAwareness: { mode: "auto", open: [{ kind: "file", path: "brief.md" }] },
    };
    await act(async () => root.render(
      <Harness addConversationParticipant={vi.fn().mockResolvedValue([])} performSubmit={performSubmit} onWaitingMessageSent={onWaitingMessageSent} showStatus={vi.fn()} />,
    ));
    await act(async () => {
      handlers!.openInvitePrompt({
        conversationId: "local-1", controllerId: "conversation-1", clientMessageId: "waited-1", onNotSent, preserveComposer: true,
        targetAgentHandles: ["octo"], onInviteSent,
        editorState: mention.editorState, message: mention.message,
        missingUsers: [{ userId: QUEUED_MENTION_USER_ID, handle: "sam", displayName: "Sam" }], imageFiles: [], browserPageTarget: null,
        browserLaunchMode: null, expectedLaneIdle: false, workspaceMetadata,
      });
    });
    await act(async () => { await handlers![answer](); });
    expect(performSubmit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ metadata: workspaceMetadata, clientMessageId: "waited-1", preserveComposer: true, targetAgentHandles: ["octo"] }));
    // Should it not get out, each later try sends the words chosen here, in the chat too.
    const { message, composerMessage, editorState, onNotSent: tell } = performSubmit.mock.calls[0][0];
    expect(composerMessage).toBe(message);
    expect(message === mention.message).toBe(answer === "handleInvitePromptInviteAndSend");
    tell("not-sent");
    expect(onNotSent).toHaveBeenCalledExactlyOnceWith("not-sent", { message, editorState });
    expect(onInviteSent).toHaveBeenCalledTimes(sent ? 1 : 0);
    expect(onWaitingMessageSent.mock.calls).toEqual(sent ? [["waited-1"]] : []);
  });

  it("sends a message aimed at a browser page in the person's own words", async () => {
    const performSubmit = vi.fn().mockResolvedValue(true);
    await act(async () => {
      root.render(
        <Harness
          addConversationParticipant={vi.fn().mockResolvedValue([])}
          performSubmit={performSubmit}
          onWaitingMessageSent={vi.fn()}
          showStatus={vi.fn()}
        />,
      );
    });
    await act(async () => {
      handlers!.openInvitePrompt({
        conversationId: "local-1",
        controllerId: "conversation-1",
        message: "Summarize this page for @sam",
        editorState: null,
        missingUsers: [{ userId: "user-2", handle: "sam", displayName: "Sam" }],
        imageFiles: [],
        browserPageTarget: {
          id: "PAGE-OTHER-CHAT",
          url: "https://www.example.com/places/kiosk",
          host: "example.com",
          label: "Kiosk",
        },
        browserLaunchMode: null,
        expectedLaneIdle: false,
      });
    });
    await act(async () => {
      await handlers!.handleInvitePromptInviteAndSend();
    });

    expect(performSubmit).toHaveBeenCalledOnce();
    // No sentence names the page: a browser turn gets it as its bound tab.
    expect(performSubmit.mock.calls[0]![0]).toMatchObject({ message: "Summarize this page for @sam" });
  });
});
