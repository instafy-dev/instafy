// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { registerOpenConversation } from "../openConversations";
import { listenForPreviewSessionNotifications } from "../previewSessionNotifications";

const native = vi.hoisted(() => ({ addListener: vi.fn(), remove: vi.fn() }));
vi.mock("@capacitor/core", () => ({ Capacitor: { isNativePlatform: () => true } }));
vi.mock("@capacitor/app", () => ({
  App: { addListener: native.addListener, getState: async () => ({ isActive: true }) },
}));
vi.mock("../assistantMessageNotifications", () => ({ isAppInForeground: () => document.visibilityState === "visible" }));
const list = vi.hoisted(() => vi.fn());
vi.mock("../../services/runtimeController/previewSessions", () => ({
  PREVIEW_SESSION_EVENT: "instafy:preview-session", listPreviewSessions: list,
}));

it("keeps push delivery eligible while a backgrounded native WebView still reports visible", async () => {
  const notificationEventId = "33333333-3333-4333-8333-333333333333";
  const detail = { projectId: "space", conversationId: "chat", previewId: "ride", action: "invite", notificationEventId };
  const invite = () => window.dispatchEvent(new CustomEvent("instafy:preview-session", { detail }));
  const acknowledge = vi.fn().mockResolvedValue(undefined);
  const showStatus = vi.fn();
  native.addListener.mockResolvedValue({ remove: native.remove });
  list.mockResolvedValue([{ previewId: "ride", sessionId: "group", previewTitle: "Ride", organizerUserId: "host",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    members: [{ userId: "host", name: "Nora", status: "joined" }, { userId: "me", status: "invited" }] }]);
  const stop = listenForPreviewSessionNotifications({
    projectId: "space", userId: "me", acknowledge, showStatus, hideStatus: vi.fn(),
    current: () => true, enabled: () => true, navigate: vi.fn(),
  });
  try {
    // The initial native state has not arrived yet.
    invite();
    expect(list).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(native.addListener).toHaveBeenCalledWith("appStateChange", expect.any(Function)));
    const change = native.addListener.mock.calls[0][1];
    invite();
    await vi.waitFor(() => expect(showStatus).toHaveBeenCalledOnce());
    // An updated roster is in flight when the first toast leaves its queue.
    invite();
    const request = list.mock.calls[1][2];
    change({ isActive: false });
    expect(request.aborted).toBe(true);
    expect(document.visibilityState).toBe("visible");
    showStatus.mock.calls[0][3].onShow();
    expect(acknowledge).not.toHaveBeenCalled();
    invite();
    expect(list).toHaveBeenCalledTimes(2);
    const close = registerOpenConversation("chat");
    try {
      invite();
      expect(acknowledge).not.toHaveBeenCalled();
      change({ isActive: true });
      invite();
      expect(acknowledge).toHaveBeenCalledExactlyOnceWith(notificationEventId, "seen");
    } finally { close(); }
  } finally { stop(); }
  await vi.waitFor(() => expect(native.remove).toHaveBeenCalledOnce());
});
