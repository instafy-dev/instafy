import { expect, test } from "@playwright/test";
import { openSidebarSecondaryItem } from "../utils/sidebar.js";
import { prepareStudio, resetRuntimeUserState } from "../utils/harness.js";

test.describe("Home", () => {
  test.beforeEach(async ({ page }) => {
    await prepareStudio(page, { waitForHostedRuntime: false });
  });

  test.afterEach(async ({ page }) => {
    await resetRuntimeUserState(page, { source: "home-panel:cleanup" }).catch(() => {});
  });

  for (const phone of [false, true]) {
    test.describe(phone ? "Phone" : "Desktop", () => {
      test.use({ hasTouch: phone, viewport: phone ? { width: 390, height: 844 } : { width: 1366, height: 840 } });

      test("opens the private chat directly, goes Back and resumes the same chat", async ({ page }) => {
        const input = page.getByTestId("chat-input");
        await expect(input).toBeVisible();
        const previous = page.url();
        const homeResponse = (method: string) => page.waitForResponse(response =>
          new URL(response.url()).pathname === "/me/home" && response.request().method() === method && response.ok()
        ).then(response => response.json());

        if (phone) await page.getByTestId("chat-composer-navigation-button").tap();
        const lookup = homeResponse("GET");
        await page.getByTestId(phone ? "mobile-navigation-home" : "sidebar-home-button").click();
        let { home } = await lookup;
        if (!home) {
          const created = homeResponse("POST");
          await page.getByTestId("home-create-chat").click();
          home = await created;
        }

        const atHome = (url: URL) => url.searchParams.get("projectId") === home.projectId &&
          url.searchParams.get("conversationControllerId") === home.conversationId;
        await expect(page).toHaveURL(atHome);
        await expect(input).toBeVisible();
        await expect(page.getByTestId("home-panel")).toHaveCount(0);
        await page.goBack();
        await expect(page).toHaveURL(previous);
        await expect(input).toBeVisible();

        if (phone) {
          await page.getByTestId("mobile-header-picker").tap();
          await page.getByTestId("sidebar-nav-history").tap();
          await page.getByTestId("mobile-bottom-dock-home").tap();
        } else {
          await page.getByTestId("sidebar-home-button").click();
        }
        await expect(page).toHaveURL(atHome);
        await expect(input).toBeVisible();
        await expect(page.getByTestId("home-panel")).toHaveCount(0);
      });
    });
  }

  test("opens the cross-team feed in Activity and links into conversations", async ({ page }) => {
    await openSidebarSecondaryItem(page, "home");

    await expect(page.getByTestId("home-panel")).toBeVisible();
    await expect(page.getByTestId("studio-home-title")).toHaveText("Activity");
    await expect(page.getByTestId("home-manage-spaces")).toBeVisible();
    // A feed: the Recent lane, no zero-count "Needs you" placeholder, and no
    // starter prompts (suggestions live on an empty chat).
    await expect(page.getByTestId("home-recent-section")).toBeVisible();
    await expect(page.getByText("Nothing needs you right now.", { exact: true })).toHaveCount(0);
    await expect(page.getByTestId("home-suggestions-section")).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Suggestions" })).toHaveCount(0);
    await expect(page.locator('[data-testid^="home-starter-"]')).toHaveCount(0);
    // Legacy chrome that must stay gone.
    await expect(page.getByText("Start something", { exact: true })).toHaveCount(0);
    await expect(page.getByTestId("home-open-current-files")).toHaveCount(0);
    await expect(page.getByTestId("home-refresh-button")).toHaveCount(0);

    const recentItems = page.locator('[data-testid^="home-recent-item-"]');
    await expect(recentItems.first()).toBeVisible();
    await recentItems.first().click();
    await expect(page).toHaveURL(/conversation(?:Id|ControllerId)=/);
    await expect(page.getByTestId("chat-input")).toBeVisible();

    await openSidebarSecondaryItem(page, "home");
    await expect(page.getByTestId("home-panel")).toBeVisible();
    await expect(page.getByTestId("home-recent-section")).toBeVisible();
  });
});
