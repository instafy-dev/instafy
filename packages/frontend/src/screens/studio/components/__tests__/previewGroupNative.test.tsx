// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useAppForeground, useNativeAppActive } from "../../../../mobile/appForeground";
import { getPreviewSession, updatePreviewSession, type PreviewSessionSnapshot } from "../../../../services/runtimeController/previewSessions";
import { connectPreviewGroup } from "../previewHost/previewGroup";
import { buildLocationMessage, type HostLocationMessage } from "../previewHost/locationBroker";

vi.mock("@capacitor/core", () => ({ Capacitor: { isNativePlatform: () => true } }));
const native = vi.hoisted(() => ({
  remove: vi.fn(async () => {}),
  change: (() => {}) as (event: { isActive: boolean }) => void,
  initial: (() => {}) as (event: { isActive: boolean }) => void,
}));
vi.mock("@capacitor/app", () => ({ App: {
  addListener: vi.fn(async (_event, callback) => {
    native.change = callback;
    return { remove: native.remove };
  }),
  getState: () => new Promise(resolve => { native.initial = resolve; }),
} }));
vi.mock("../../../../services/runtimeController/previews", () => ({ sitePreviewProblem: () => "unavailable" }));
vi.mock("../../../../services/runtimeController/previewSessions", () => ({
  getPreviewSession: vi.fn(), updatePreviewSession: vi.fn(), PREVIEW_SESSION_EVENT: "test-session",
}));

it("stops a reconnecting GPS watch and browser activity together even if the native WebView stays visible", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  const browser = vi.fn();
  function Browser() {
    browser(useAppForeground(), useNativeAppActive());
    return null;
  }
  const sessionId = "room";
  const scope = { projectId: "space", conversationId: "chat", previewId: "preview", previewGeneration: "generation" };
  const snapshot: PreviewSessionSnapshot = { peers: [], shareId: null, session: {
    ...scope, previewTitle: "Trip", organizerUserId: "leo", sessionId, createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    members: ["leo", "nora"].map(userId => ({ name: userId, userId, status: "joined", sharing: false })),
  } };
  vi.mocked(getPreviewSession).mockResolvedValue(snapshot);
  vi.mocked(updatePreviewSession).mockImplementation(async (_project, _id, action) =>
    ({ ...snapshot, shareId: action.op === "share" ? "grant" : null }));
  const cancel = vi.fn();
  let emit!: (message: HostLocationMessage) => void;
  const watchSession = vi.fn((cb: typeof emit) => { emit = cb; return cancel; });
  const group = connectPreviewGroup({
    ...scope, userId: "leo", activity: () => "walk", broker: { watchSession },
    deliver: vi.fn(), onState: vi.fn(), onEnded: vi.fn(),
  });
  const activity = async (isActive: boolean) => act(async () => { native.change({ isActive }); });
  try {
    await act(async () => root.render(<Browser />));
    await vi.dynamicImportSettled();
    expect(browser).toHaveBeenLastCalledWith(false, false);
    expect(getPreviewSession).not.toHaveBeenCalled();
    await activity(true);
    await group.act({ op: "share", sessionId });
    expect(watchSession).toHaveBeenCalledOnce();
    window.dispatchEvent(new Event("offline"));
    await activity(false);
    expect(cancel).toHaveBeenCalledOnce();
    expect(document.visibilityState).toBe("visible");
    await act(async () => { native.initial({ isActive: true }); });
    expect(browser).toHaveBeenLastCalledWith(false, false);
    const late = buildLocationMessage("watch", { latitude: 47, longitude: 11, accuracy: 3 }, Date.now());
    emit(late);
    window.dispatchEvent(new Event("online"));
    expect(getPreviewSession).toHaveBeenCalledOnce();
    await activity(true);
    emit(late);
    expect(browser).toHaveBeenLastCalledWith(true, true);
    expect(getPreviewSession).toHaveBeenCalledTimes(2);
    expect(watchSession).toHaveBeenCalledOnce();
    expect(vi.mocked(updatePreviewSession).mock.calls.map(call => call[2])).toEqual([
      { op: "share", sessionId }, { op: "pause", sessionId, shareId: "grant" },
    ]);
    // Hiding the page suspends foreground work without releasing the native
    // browser driver. Returning must never restart the paused GPS watch.
    await act(async () => { window.dispatchEvent(new Event("pagehide")); });
    expect(browser).toHaveBeenLastCalledWith(false, true);
    await act(async () => { window.dispatchEvent(new Event("pageshow")); });
    expect(browser).toHaveBeenLastCalledWith(true, true);
    expect(watchSession).toHaveBeenCalledOnce();
  } finally {
    group.dispose();
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
  expect(native.remove).toHaveBeenCalledOnce();
});
