import { afterEach, expect, it, vi } from "vitest";
import type { StatusContextValue } from "../../status/StatusProvider";
import { setNotificationSession } from "../notificationSession";
import { offerReplyNotifications } from "../offerReplyNotifications";

afterEach(() => setNotificationSession(null));

it("waits for Enable and updates the same offer through a failed request and retry", async () => {
  const show = vi.fn<StatusContextValue["showStatus"]>();
  setNotificationSession({ userId: "a", accessToken: "before" });
  const enable = vi.fn().mockRejectedValueOnce(new Error()).mockResolvedValueOnce(true);
  offerReplyNotifications(show, enable);
  const offer = show.mock.calls[0][3]!;
  expect(offer).toMatchObject({ actionLabel: "Enable", nonPreemptive: true, optionalAction: true });
  expect(offer.actionOnPress).toBeFalsy();
  expect(enable).not.toHaveBeenCalled();
  setNotificationSession({ userId: "a", accessToken: "refreshed" });
  await offer.onAction!();
  expect(show.mock.calls[1][0]).toBe("Requesting permission…");
  const failed = show.mock.calls[2];
  expect(failed[1]).toBe("error");
  expect(failed[3]?.actionLabel).toBe("Retry");
  await failed[3]!.onAction!();
  expect(show.mock.calls.at(-1)?.[0]).toBe("Notifications enabled.");
  expect(show.mock.calls.every((call) => call[3]?.id === offer.id)).toBe(true);
});

it("marks an offer seen only when shown to its owner", () => {
  const show = vi.fn<StatusContextValue["showStatus"]>();
  const seen = vi.fn();
  setNotificationSession({ userId: "a", accessToken: "before" });
  offerReplyNotifications(show, vi.fn(), seen);
  expect(seen).not.toHaveBeenCalled();
  setNotificationSession({ userId: "a", accessToken: "refreshed" });
  show.mock.calls[0][3]?.onShow?.();
  expect(seen).toHaveBeenCalledOnce();
  setNotificationSession({ userId: "b", accessToken: "other" });
  show.mock.calls[0][3]?.onShow?.();
  expect(seen).toHaveBeenCalledOnce();
});

it("ignores an offer queued before switching accounts", () => {
  const show = vi.fn<StatusContextValue["showStatus"]>();
  const enable = vi.fn();
  setNotificationSession({ userId: "a", accessToken: "a" });
  offerReplyNotifications(show, enable);
  setNotificationSession({ userId: "b", accessToken: "b" });
  show.mock.calls[0][3]?.onAction?.();
  expect(enable).not.toHaveBeenCalled();
});

it("drops a late permission result after leaving and returning to the original account", async () => {
  const show = vi.fn<StatusContextValue["showStatus"]>();
  const account = { userId: "a", accessToken: "before" };
  setNotificationSession(account);
  offerReplyNotifications(show, async () => {
    setNotificationSession(null);
    setNotificationSession(account);
    return false;
  });
  await show.mock.calls[0][3]!.onAction!();
  expect(show).toHaveBeenCalledTimes(2);
});
