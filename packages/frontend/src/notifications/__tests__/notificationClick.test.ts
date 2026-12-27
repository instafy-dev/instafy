// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryRouter } from "react-router-dom";
import { registerAppRouter } from "../../navigation/appRouterBridge";
import { installNotificationActionListeners } from "../notificationActions";
import { buildNotificationClickUrl } from "../notificationContract";
import { routeNotificationClick, NOTIFICATION_NAVIGATE_EVENT, NOTIFICATION_RECEIVED_EVENT } from "../notificationPresentation";
import { getNotificationSession, isNotificationSessionCurrent, setNotificationSession } from "../notificationSession";
const native = vi.hoisted(() => ({ retained: null as unknown, listeners: new Map<string, (action: unknown) => void>() }));
vi.mock("@capacitor/core", () => ({ Capacitor: { isNativePlatform: () => true } }));
vi.mock("@capacitor/push-notifications", () => ({ PushNotifications: {
  addListener: async (name: string, callback: (action: unknown) => void) => {
    native.listeners.set(name, callback);
    if (name === "pushNotificationActionPerformed" && native.retained) {
      callback(native.retained);
      native.retained = null;
    }
    return { remove: async () => { native.listeners.delete(name); } };
  },
} }));
vi.mock("@capacitor/local-notifications", () => ({ LocalNotifications: { addListener: async () => ({ remove: async () => {} }) } }));
const A = { userId: "11111111-1111-4111-8111-111111111111", accessToken: "a" };
const B = { userId: "22222222-2222-4222-8222-222222222222", accessToken: "b" };
beforeEach(() => setNotificationSession(null));
describe("notification clicks and session generation", () => {
  it("matches the active web tab and checks the owner again when a click arrives", () => {
    const serviceWorker = new EventTarget();
    vi.stubGlobal("navigator", { serviceWorker });
    const router = createMemoryRouter([{ path: "/studio" }], { initialEntries: ["/studio"] });
    const release = registerAppRouter(router);
    const navigate = vi.spyOn(router, "navigate");
    const stop = installNotificationActionListeners();
    try {
      const postMessage = vi.fn();
      const probe = () => serviceWorker.dispatchEvent(Object.assign(new Event("message"), {
        data: { type: "instafy:notification-owner", accountId: A.userId }, ports: [{ postMessage }],
      }));
      const data = { type: "instafy:notification-click", accountId: A.userId, eventId: B.userId, url: "/studio" };
      const click = () => serviceWorker.dispatchEvent(new MessageEvent("message", { data }));
      probe();
      expect(postMessage).toHaveBeenLastCalledWith("signed-out");
      setNotificationSession(A);
      probe();
      expect(postMessage).toHaveBeenLastCalledWith("match");
      setNotificationSession(B);
      click();
      probe();
      expect(postMessage).toHaveBeenLastCalledWith(null);
      setNotificationSession(null);
      click();
      expect(navigate).not.toHaveBeenCalled();
      setNotificationSession(A);
      click();
      expect(navigate).toHaveBeenCalledOnce();
      expect(navigate.mock.calls[0][0]).toBe(buildNotificationClickUrl(data));
    } finally {
      stop();
      release();
      router.dispose();
      vi.unstubAllGlobals();
    }
  });
  it("preserves a retained cold tap, routes a warm tap in place and never navigates on foreground delivery", async () => {
    const router = createMemoryRouter([{ path: "/studio" }], { initialEntries: ["/studio"] });
    const release = registerAppRouter(router);
    const navigate = vi.spyOn(router, "navigate");
    const received = vi.fn();
    window.addEventListener(NOTIFICATION_RECEIVED_EVENT, received);
    const projectId = "33333333-3333-4333-8333-333333333333";
    const data = { accountId: A.userId, eventId: B.userId, url: `/studio?projectId=${projectId}&conversationControllerId=${B.userId}` };
    const tap = { actionId: "tap", notification: { data } };
    native.retained = tap;
    const stop = installNotificationActionListeners();
    try {
      await vi.waitFor(() => expect(native.listeners.has("pushNotificationReceived")).toBe(true));
      expect(navigate).toHaveBeenCalledOnce();
      expect(router.state.location.pathname + router.state.location.search).toBe(buildNotificationClickUrl(data));
      setNotificationSession(A);
      native.listeners.get("pushNotificationReceived")!({ data });
      expect(received.mock.calls[0][0].detail).toEqual({ userId: A.userId, projectId, conversationId: B.userId });
      expect(navigate).toHaveBeenCalledOnce();
      native.listeners.get("pushNotificationActionPerformed")!(tap);
      expect(navigate).toHaveBeenCalledTimes(2);
      setNotificationSession(B);
      native.listeners.get("pushNotificationActionPerformed")!(tap);
      native.listeners.get("pushNotificationReceived")!({ data });
      expect(navigate).toHaveBeenCalledTimes(2);
      expect(received).toHaveBeenCalledOnce();
    } finally {
      window.removeEventListener(NOTIFICATION_RECEIVED_EVENT, received);
      stop();
      release();
      router.dispose();
    }
  });
  it("only refreshes the matching account's conversation on service worker delivery", () => {
    const serviceWorker = new EventTarget();
    vi.stubGlobal("navigator", { serviceWorker });
    const received = vi.fn();
    window.addEventListener(NOTIFICATION_RECEIVED_EVENT, received);
    const stop = installNotificationActionListeners();
    try {
      const url = `/studio?projectId=${A.userId}&conversationControllerId=${B.userId}`;
      const deliver = () => serviceWorker.dispatchEvent(new MessageEvent("message", {
        data: { type: NOTIFICATION_RECEIVED_EVENT, accountId: A.userId, eventId: B.userId, url },
      }));
      deliver();
      setNotificationSession(B);
      deliver();
      expect(received).not.toHaveBeenCalled();
      setNotificationSession(A);
      deliver();
      expect(received).toHaveBeenCalledOnce();
      expect(received.mock.calls[0][0].detail).toEqual({ userId: A.userId, projectId: A.userId, conversationId: B.userId });
    } finally {
      stop();
      window.removeEventListener(NOTIFICATION_RECEIVED_EVENT, received);
      vi.unstubAllGlobals();
    }
  });
  it("resumes an IDs-only URL signed out and rejects the previous account's click", () => {
    const listener = vi.fn(); window.addEventListener(NOTIFICATION_NAVIGATE_EVENT, listener);
    const payload = { accountId: A.userId, eventId: B.userId, url: `/studio?supportReportId=${B.userId}` };
    expect(routeNotificationClick(payload)).toBe(true);
    expect(listener.mock.calls[0][0].detail).toEqual({ url: buildNotificationClickUrl(payload) });
    setNotificationSession(B);
    expect(routeNotificationClick(payload)).toBe(false);
    expect(routeNotificationClick({ ...payload, url: "javascript:alert(1)" })).toBe(false);
    window.removeEventListener(NOTIFICATION_NAVIGATE_EVENT, listener);
  });
  it("does not mistake A → B → A for the original async registration session", () => {
    setNotificationSession(A); const previous = getNotificationSession();
    setNotificationSession(B); setNotificationSession(A);
    expect(previous && isNotificationSessionCurrent(previous)).toBe(false);
  });
});
