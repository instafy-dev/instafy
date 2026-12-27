// @vitest-environment jsdom

import { $createLineBreakNode, $createParagraphNode, $createTextNode, $getRoot, createEditor } from "lexical";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { $createUserMentionNode, UserMentionNode } from "../chat-input/UserMentionNode";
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
      <Harness setConversationDraft={vi.fn()} addConversationParticipant={vi.fn().mockResolvedValue([])} performSubmit={performSubmit} onWaitingMessageSent={onWaitingMessageSent} showStatus={vi.fn()} />,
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

  it.each([true, false])("preserves the choice to send without a mention on refusal (image %s)", async withImage => {
    const performSubmit = vi.fn().mockResolvedValue(false);
    const setConversationDraft = vi.fn();
    const addConversationParticipant = vi.fn();
    const user = { userId: QUEUED_MENTION_USER_ID, handle: "taylor", displayName: "Taylor" };
    const editor = createEditor({ nodes: [UserMentionNode] });
    editor.update(() => {
      $getRoot().append(
        $createParagraphNode().append($createTextNode("  Ask "), $createUserMentionNode(user), $createLineBreakNode(),
          $createTextNode("resize it")),
        $createParagraphNode().append($createTextNode("Keep the color.  ")),
      );
    }, { discrete: true });
    const state = editor.getEditorState();
    const draft = state.read(() => $getRoot().getTextContent());
    const draftEditorState = JSON.stringify(state.toJSON());
    const plain = draft.replace("@taylor", "Taylor");
    const imageFiles = withImage ? [new File(["image"], "pose.png")] : [];
    await act(async () => root.render(
      <Harness {...{ performSubmit, setConversationDraft, addConversationParticipant }}
        onWaitingMessageSent={vi.fn()} showStatus={vi.fn()} />,
    ));
    await act(async () => handlers!.openInvitePrompt({
      conversationId: "local-1", controllerId: "conversation-1",
      editorState: draftEditorState, message: draft.trim(), composerDraft: draft,
      missingUsers: [user],
      imageFiles, browserPageTarget: null, browserLaunchMode: null, expectedLaneIdle: true,
    }));
    await act(async () => { await handlers!.handleInvitePromptSendWithout(); });
    expect(addConversationParticipant).not.toHaveBeenCalled();
    expect(performSubmit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      composerMessage: plain, message: plain.trim(), imageFiles, recoverDraft: true,
      composerReleased: !withImage,
    }));
    const { editorState } = performSubmit.mock.calls[0][0];
    expect(editorState).not.toContain("user-mention");
    expect(setConversationDraft).toHaveBeenCalledExactlyOnceWith(
      "local-1", withImage ? plain : "", withImage ? editorState : null,
      { draft, draftEditorState },
    );
  });

  it("sends a message aimed at a browser page in the person's own words", async () => {
    const setConversationDraft = vi.fn();
    const performSubmit = vi.fn().mockResolvedValue(true);
    await act(async () => {
      root.render(
        <Harness
          setConversationDraft={setConversationDraft}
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
        composerDraft: "  Summarize this page for @sam  ",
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
    expect(performSubmit.mock.calls[0]![0]).toMatchObject({
      message: "Summarize this page for @sam", composerMessage: "  Summarize this page for @sam  ",
      recoverDraft: true, composerReleased: true,
    });
    expect(setConversationDraft).toHaveBeenCalledExactlyOnceWith("local-1", "", null, {
      draft: "  Summarize this page for @sam  ", draftEditorState: null,
    });
  });
});
