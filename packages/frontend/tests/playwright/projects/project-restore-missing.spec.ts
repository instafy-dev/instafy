import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";

import { prepareStudio, resetRuntimeUserState } from "../utils/harness.js";

test.describe("Project restore", () => {
  test.setTimeout(120_000);

  test.afterEach(async ({ page }) => {
    await resetRuntimeUserState(page, { source: "project-restore:cleanup" }).catch(() => {});
  });

  test("recovers from stale stored projectId", async ({ page }) => {
    const projectId = await prepareStudio(page, { waitForHostedRuntime: false });

    const missingProjectId = randomUUID();
    await page.evaluate(({ projectId, missingProjectId }) => {
      // Corrupt the pointer Studio actually saved, including for a scoped login.
      const key = Object.keys(window.localStorage).find((candidate) =>
        (candidate === "instafy.lastProjectId" || candidate.startsWith("instafy.lastProjectId:account:"))
        && window.localStorage.getItem(candidate) === projectId);
      if (!key) throw new Error("Studio did not persist the prepared project");
      window.localStorage.setItem(key, missingProjectId);
    }, { projectId, missingProjectId });

    await Promise.all([
      page.waitForRequest(request => request.method() === "GET"
        && new URL(request.url()).pathname.endsWith(`/projects/${missingProjectId}`)),
      page.goto("/studio", { waitUntil: "domcontentloaded" }),
    ]);

    await expect(page.getByTestId("conversation-workspace-title")).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId("project-missing-blocker")).toHaveCount(0);

    const url = new URL(page.url());
    const restoredProjectId = url.searchParams.get("projectId");
    expect(restoredProjectId).toBeTruthy();
    expect(restoredProjectId).not.toEqual(missingProjectId);
  });
});

