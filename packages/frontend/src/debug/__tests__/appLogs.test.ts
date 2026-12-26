// @vitest-environment jsdom

import { expect, it } from "vitest";
import { getAppLogs, installAppLogCapture } from "../appLogs";

function rejectUnhandled(reason: unknown) {
  const event = Object.assign(new Event("unhandledrejection", { cancelable: true }), { reason });
  window.dispatchEvent(event);
  return event;
}

it("logs an unhandled rejection, but not the work that the code editor drops", () => {
  installAppLogCapture();
  const cancelled = new Error("Canceled");
  cancelled.name = "Canceled";
  expect(rejectUnhandled(cancelled).defaultPrevented).toBe(true);
  expect(rejectUnhandled(new Error("InstantiationService has been disposed")).defaultPrevented).toBe(true);
  expect(rejectUnhandled(new Error("Canceled by the server")).defaultPrevented).toBe(false);
  expect(getAppLogs().map(entry => entry.message)).toEqual([expect.stringContaining("Unhandled rejection: Error: Canceled by the server")]);
});
