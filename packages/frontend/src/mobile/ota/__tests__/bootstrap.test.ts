import { describe, expect, it } from "vitest";
import { resolveNativeOtaDisabled } from "../bootstrap";

describe("resolveNativeOtaDisabled", () => {
  it("honors the non-persistent physical UI-test override", () => {
    expect(
      resolveNativeOtaDisabled({
        search: "?disableNativeOta=0",
        uiTestOverride: true,
      }),
    ).toBe(true);
  });

  it("disables native OTA when the deep-link query flag is present", () => {
    expect(
      resolveNativeOtaDisabled({
        search: "?projectId=123&disableNativeOta=1",
      }),
    ).toBe(true);
  });

  it("allows the deep-link query flag to re-enable native OTA", () => {
    expect(
      resolveNativeOtaDisabled({
        search: "?disableNativeOta=0",
      }),
    ).toBe(false);
  });

  it("allows checks on the next normal launch", () => {
    expect(resolveNativeOtaDisabled({ search: "?projectId=123" })).toBe(false);
  });
});
