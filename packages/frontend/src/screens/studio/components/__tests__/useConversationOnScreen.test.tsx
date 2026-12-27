// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isConversationOpen, isPreviewInvitationVisible, registerOpenConversation, registerOpenPreviewSession, resetOpenConversationsForTests } from "../../../../notifications/openConversations";
import { useConversationOnScreen } from "../useConversationOnScreen";

const CONVERSATION = "3f0c8a7e-1d2b-4c5d-8e9f-0a1b2c3d4e5f";

describe("useConversationOnScreen", () => {
  let root: Root;
  let container: HTMLDivElement;

  function Harness(view: Parameters<typeof useConversationOnScreen>[1]) {
    useConversationOnScreen(CONVERSATION, view);
    return null;
  }

  const show = (view: { chatVisible: boolean; browserVisible: boolean; jobThread?: boolean; previewSessionsEnabled?: boolean }) =>
    act(async () => {
      root.render(<Harness jobThread={false} previewSessionsEnabled {...view} />);
    });

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    resetOpenConversationsForTests();
    container = document.createElement("div");
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    resetOpenConversationsForTests();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  // A local test: "There is a new reply in your conversation. [View]" showed
  // while the person watched that chat's own Browser view.
  it("counts the conversation as open while its Browser view is in front", async () => {
    await show({ chatVisible: false, browserVisible: true });
    expect(isConversationOpen(CONVERSATION)).toBe(true);
    expect(isPreviewInvitationVisible(CONVERSATION, "preview")).toBe(false);
    await show({ chatVisible: true, browserVisible: true });
    expect(isPreviewInvitationVisible(CONVERSATION, "preview")).toBe(true);
  });

  it("cleans up only the pane that closed when the same conversation is visible twice", async () => {
    await show({ chatVisible: false, browserVisible: true });
    const closeChat = registerOpenConversation(CONVERSATION.toUpperCase());
    const closePreview = registerOpenPreviewSession(CONVERSATION, "ride");
    expect(isPreviewInvitationVisible(CONVERSATION, "hike")).toBe(true);
    closeChat();
    closeChat();
    expect(isConversationOpen(CONVERSATION)).toBe(true);
    expect(isPreviewInvitationVisible(CONVERSATION, "hike")).toBe(false);
    await show({ chatVisible: false, browserVisible: false });
    expect(isConversationOpen(CONVERSATION)).toBe(false);
    expect(isPreviewInvitationVisible(CONVERSATION, "ride")).toBe(true);
    closePreview();
    expect(isPreviewInvitationVisible(CONVERSATION, "ride")).toBe(false);
  });

  it("keeps replies open at a message permalink without claiming the hidden group invitation", async () => {
    const chat = { chatVisible: true, browserVisible: false };
    await show(chat);
    expect(isPreviewInvitationVisible(CONVERSATION, "preview")).toBe(true);
    await show({ ...chat, previewSessionsEnabled: false });
    expect(isConversationOpen(CONVERSATION)).toBe(true);
    expect(isPreviewInvitationVisible(CONVERSATION, "preview")).toBe(false);
    await show(chat);
    expect(isPreviewInvitationVisible(CONVERSATION, "preview")).toBe(true);
  });

  it("counts it while Chat shows, and not while a file or a preview is in front", async () => {
    await show({ chatVisible: true, browserVisible: false });
    expect(isConversationOpen(CONVERSATION)).toBe(true);
    await show({ chatVisible: false, browserVisible: false });
    expect(isConversationOpen(CONVERSATION)).toBe(false);
  });

  it("never counts a job thread's tab as the conversation", async () => {
    await show({ chatVisible: true, browserVisible: true, jobThread: true });
    expect(isConversationOpen(CONVERSATION)).toBe(false);
  });
});
