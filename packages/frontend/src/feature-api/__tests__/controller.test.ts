import { describe, expect, it } from "vitest";

// External feature modules (composed via the application feature manifest)
// resolve this module with a dynamic import and destructure its members at
// runtime, so a missing export is invisible to the type checker in this
// repository and fails only in the composed application. This test pins the
// runtime surface those callers rely on.
describe("feature-api/controller runtime surface", () => {
  // The import loads the controller client cold, as those callers do: about
  // 4 seconds on a busy machine, and past vitest's 5-second default in a full
  // run there.
  it("exports the controller client and project provider helpers", { timeout: 30_000 }, async () => {
    const namespace = await import("../controller");
    expect(typeof namespace.openAutomationReportReceipt).toBe("function");
    expect(typeof namespace.waitForAutomationReportReceipt).toBe("function");
    expect(typeof namespace.controllerClient).toBe("object");
    expect(typeof namespace.getProjectIntegrationByProvider).toBe("function");
    expect(typeof namespace.getProjectProviderSelectedDevice).toBe("function");
  });
});
