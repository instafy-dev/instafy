import { fileExplorerSearch } from "../utils/filesExplorer.js";
import { expect, test, type Locator } from "@playwright/test";

import { prepareStudio, resetRuntimeUserState } from "../utils/harness.js";
import { openSidebarSecondaryItem, openTeamDirectory } from "../utils/sidebar.js";

test.use({
  viewport: { width: 360, height: 649 },
  hasTouch: true,
});

async function expectHeightBetween(locator: Locator, minimum: number, maximum: number) {
  const box = await locator.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.height).toBeGreaterThanOrEqual(minimum);
  expect(box!.height).toBeLessThanOrEqual(maximum);
}

test.describe("Narrow-phone Studio density", () => {
  test.afterEach(async ({ page }) => {
    await resetRuntimeUserState(page, { source: "mobile-density:cleanup" }).catch(() => {});
  });

  test("keeps 360px chrome compact without shrinking touch or text-entry targets", async ({ page }) => {
    test.setTimeout(120_000);
    page.setDefaultTimeout(60_000);

    await prepareStudio(page, { waitForHostedRuntime: false });

    await expect(page.getByTestId("chat-input")).toBeVisible();
    expect(page.viewportSize()).toEqual({ width: 360, height: 649 });

    const headerPicker = page.getByTestId("mobile-header-picker").last();
    const headerMore = page.getByTestId("mobile-header-more");
    const studioHeader = headerPicker.locator("xpath=ancestor::header[1]");
    await expectHeightBetween(studioHeader, 56, 58);
    await expectHeightBetween(page.getByTestId("mobile-chat-switcher-trigger"), 48, 48);
    await expectHeightBetween(headerPicker, 48, 48);
    await expectHeightBetween(headerMore, 48, 48);
    await expect(page.getByTestId("topbar-sidebar-toggle")).toHaveCount(0);
    await expect(page.getByTestId("mobile-bottom-dock")).toHaveCount(0);

    // The rounded composer has a 44px touch row, 6px padding above and
    // below, and two 1px borders. The form adds an 8px safe-area floor:
    // about 58px for the surface and 66px while typing. The 48px navigation
    // row below it is visible only with the keyboard dismissed.
    const composer = page.getByTestId("chat-composer-overlay");
    const surface = page.getByTestId("chat-composer-surface");
    const input = page.getByTestId("chat-input");
    const voice = page.getByTestId("chat-voice-input-button");
    const send = page.getByTestId("chat-send-button");
    const chatDock = page.getByTestId("mobile-chat-dock");
    await expect(chatDock).toBeVisible();
    await expectHeightBetween(composer, 112, 116);
    await expectHeightBetween(surface, 56, 60);
    await expect(input).toHaveCSS("font-size", "16px");
    await expect(page.getByTestId("chat-home-button-mobile")).toHaveCount(0);
    for (const id of ["mobile-chat-dock-home", "chat-composer-navigation-button", "mobile-chat-dock-space"]) {
      await expectHeightBetween(chatDock.getByTestId(id), 48, 48);
    }
    await expect(page.getByTestId("chat-composer-leading-controls").getByTestId("composer-action-menu-trigger")).toBeVisible();
    await expectHeightBetween(page.getByTestId("composer-action-menu-trigger"), 44, 44);
    await expectHeightBetween(voice, 44, 44);
    await expect(send).toHaveCount(0);
    await expect(page.getByTestId("chat-image-upload-button")).toHaveCount(0);
    const restVoiceBox = await voice.boundingBox();
    expect(restVoiceBox).not.toBeNull();

    // A single line leaves the row the same height. Send replaces the mic
    // in the same position and retains the full 44px touch target.
    await input.fill("Density check");
    await expect(input.locator("p").last()).toHaveText("Density check");
    await expect(chatDock).toBeHidden();
    await expectHeightBetween(send, 44, 44);
    await expect(voice).toHaveCount(0);
    await expectHeightBetween(composer, 64, 68);
    await expectHeightBetween(surface, 56, 60);
    const draftSendBox = await send.boundingBox();
    expect(draftSendBox).not.toBeNull();
    expect(Math.abs(draftSendBox!.x - restVoiceBox!.x)).toBeLessThan(1);
    expect(Math.abs(draftSendBox!.y - restVoiceBox!.y - 48)).toBeLessThan(1);
    expect(draftSendBox!.width).toBe(restVoiceBox!.width);
    await input.press("ControlOrMeta+a");
    await input.press("Backspace");
    await expect(send).toHaveCount(0);
    await expectHeightBetween(voice, 44, 44);
    await expectHeightBetween(composer, 64, 68);
    await input.blur();
    await expect(chatDock).toBeVisible();
    await expectHeightBetween(composer, 112, 116);
    const restoredVoiceBox = await voice.boundingBox();
    expect(restoredVoiceBox).not.toBeNull();
    expect(Math.abs(restoredVoiceBox!.x - restVoiceBox!.x)).toBeLessThan(1);
    expect(Math.abs(restoredVoiceBox!.y - restVoiceBox!.y)).toBeLessThan(1);

    const baseHeaderBox = await studioHeader.boundingBox();
    const baseComposerBox = await composer.boundingBox();
    expect(baseHeaderBox).not.toBeNull();
    expect(baseComposerBox).not.toBeNull();
    await page.evaluate(() => {
      document.documentElement.style.setProperty("--safe-area-inset-top", "24px");
      document.documentElement.style.setProperty("--safe-area-inset-bottom", "18px");
    });
    await expect
      .poll(async () => (await studioHeader.boundingBox())?.height)
      .toBe(baseHeaderBox!.height + 24);
    await expect
      .poll(async () => (await composer.boundingBox())?.height ?? 0)
      .toBeGreaterThan(baseComposerBox!.height);
    await page.evaluate(() => {
      document.documentElement.style.removeProperty("--safe-area-inset-top");
      document.documentElement.style.removeProperty("--safe-area-inset-bottom");
    });
    await expectHeightBetween(studioHeader, 56, 58);
    await expectHeightBetween(composer, 112, 116);

    await page.setViewportSize({ width: 374, height: 649 });
    await expectHeightBetween(studioHeader, 56, 58);
    await expectHeightBetween(headerPicker, 48, 48);
    await expectHeightBetween(composer, 112, 116);
    await page.setViewportSize({ width: 360, height: 649 });

    await headerPicker.click();
    await expect(page.getByTestId("mobile-sidebar-overlay")).toBeVisible();
    await page.getByTestId("sidebar-nav-history").click();
    await expect(page.getByTestId("mobile-sidebar-overlay")).toHaveCount(0);
    await expect(page.getByTestId("conversation-history-panel")).toBeVisible();
    const dock = page.getByTestId("mobile-bottom-dock");
    await expect(dock).toBeVisible();
    await expectHeightBetween(dock, 56, 58);
    for (const id of ["home", "chat", "projects"]) {
      await expectHeightBetween(page.getByTestId(`mobile-bottom-dock-${id}`), 48, 48);
    }
    await page.goBack();
    await headerPicker.click();
    await openSidebarSecondaryItem(page, "home");
    await expect(page.getByTestId("home-panel")).toBeVisible();

    const globalHeader = page.getByTestId("studio-mobile-context-header");
    await expect(globalHeader).toBeVisible();
    await expect(page.getByTestId("studio-home-title")).toHaveText("Activity");
    for (const id of ["home-return-navigation", "home-browse-navigation", "topbar-profile-button"]) {
      await expectHeightBetween(page.getByTestId(id), 48, 48);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
    const projectId = new URL(page.url()).searchParams.get("projectId");
    expect(projectId).toBeTruthy();
    await openTeamDirectory(page);
    await page.getByTestId(`sidebar-project-current-${projectId}`).click();
    await expect(page.getByTestId("mobile-sidebar-overlay")).toHaveCount(0);
    await expect(globalHeader).toHaveCount(0);
    await headerPicker.click();
    await expect(page.getByTestId("mobile-sidebar-overlay")).toBeVisible();
    await page.getByTestId("sidebar-nav-code").click();
    await expect(page.getByTestId("mobile-sidebar-overlay")).toHaveCount(0);
    await expect(page.getByTestId("mobile-left-drawer-overlay")).toBeVisible();
    await expect(dock).toHaveCount(0);
    const filesTree = page.getByTestId("files-explorer-scroll").locator("..");
    const searchRow = page.getByTestId("files-explorer-search-row");
    const searchInput = await fileExplorerSearch(page);

    await expect(filesTree).toBeVisible();
    await expect(filesTree).toHaveCSS("padding-top", "0px");
    await expect(filesTree).toHaveCSS("padding-right", "16px");
    await expect(filesTree).toHaveCSS("padding-bottom", "12px");
    await expect(filesTree).toHaveCSS("padding-left", "16px");
    await expect(searchRow).toHaveCSS("margin-top", "12px");
    await expect(searchInput).toHaveCSS("font-size", "16px");

    const narrowSearchBox = await searchInput.boundingBox();
    expect(narrowSearchBox).not.toBeNull();
    expect(narrowSearchBox!.x).toBe(16);
    expect(narrowSearchBox!.width).toBe(328);
    // Coarse pointers intentionally enforce the 44px minimum touch target from
    // the shared Input primitive, even when the visual density is compact.
    expect(narrowSearchBox!.height).toBe(44);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);

    await page.setViewportSize({ width: 374, height: 649 });
    await expectHeightBetween(studioHeader, 56, 58);
    await expect(dock).toHaveCount(0);
    await expect(filesTree).toHaveCSS("padding-top", "0px");
    await expect(filesTree).toHaveCSS("padding-right", "16px");
    await expect(searchRow).toHaveCSS("margin-top", "12px");

    await page.setViewportSize({ width: 375, height: 649 });
    await expectHeightBetween(studioHeader, 56, 58);
    await expectHeightBetween(headerPicker, 48, 48);
    await expect(filesTree).toHaveCSS("padding-top", "0px");
    await expect(filesTree).toHaveCSS("padding-right", "16px");
    await expect(filesTree).toHaveCSS("padding-bottom", "12px");
    await expect(filesTree).toHaveCSS("padding-left", "16px");
    await expect(searchRow).toHaveCSS("margin-top", "12px");
    await expect(dock).toHaveCount(0);
  });

  test("keeps landscape controls inside native horizontal safe areas", async ({ page }) => {
    test.setTimeout(120_000);
    page.setDefaultTimeout(60_000);

    await prepareStudio(page, { waitForHostedRuntime: false });
    await page.setViewportSize({ width: 780, height: 360 });
    await page.evaluate(() => {
      document.documentElement.style.setProperty("--safe-area-inset-top", "24px");
      document.documentElement.style.setProperty("--safe-area-inset-right", "48px");
      document.documentElement.style.setProperty("--safe-area-inset-bottom", "0px");
      document.documentElement.style.setProperty("--safe-area-inset-left", "27px");
    });

    const composer = page.getByTestId("chat-composer-overlay");
    const backOrChats = page.getByTestId("mobile-chat-switcher-trigger");
    const more = page.getByTestId("mobile-header-more");
    const voice = page.getByTestId("chat-voice-input-button");
    const [composerBox, backBox, moreBox, voiceBox] = await Promise.all([
      composer.boundingBox(),
      backOrChats.boundingBox(),
      more.boundingBox(),
      voice.boundingBox(),
    ]);

    expect(composerBox).not.toBeNull();
    expect(backBox).not.toBeNull();
    expect(moreBox).not.toBeNull();
    expect(voiceBox).not.toBeNull();
    expect(Math.abs(composerBox!.x - 27)).toBeLessThan(1);
    expect(Math.abs(composerBox!.x + composerBox!.width - 732)).toBeLessThan(1);
    expect(backBox!.x).toBeGreaterThanOrEqual(27);
    expect(moreBox!.x + moreBox!.width).toBeLessThanOrEqual(732);
    expect(voiceBox!.x + voiceBox!.width).toBeLessThanOrEqual(732);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(780);

    await page.getByTestId("runtime-selector-button").click();
    const runtimeMenu = page.getByTestId("runtime-selector-popover");
    await expect(runtimeMenu).toBeVisible();
    await expect(runtimeMenu).toHaveCSS("padding-left", "39px");
    await expect(runtimeMenu).toHaveCSS("padding-right", "60px");
    await page.keyboard.press("Escape");
    await expect(runtimeMenu).toHaveCount(0);

    await more.click();
    const toggle = page.getByTestId("topbar-sidebar-toggle");
    await expectHeightBetween(toggle, 48, 48);
    await toggle.click();
    const sidebarOverlay = page.getByTestId("mobile-sidebar-overlay");
    const sidebar = sidebarOverlay.getByTestId("sidebar-team-menu-trigger").locator("xpath=ancestor::nav[1]");
    const sidebarBox = await sidebar.boundingBox();
    expect(sidebarBox).not.toBeNull();
    expect(sidebarBox!.x).toBeGreaterThanOrEqual(27);
    expect(sidebarBox!.y).toBeGreaterThanOrEqual(24);
    expect(sidebarBox!.y + sidebarBox!.height).toBeLessThanOrEqual(360);

    await sidebarOverlay.getByTestId("sidebar-nav-code").click();
    const filesDrawer = page.getByTestId("mobile-left-drawer-overlay");
    const filesSearch = await fileExplorerSearch(page);
    await expect(filesDrawer).toHaveCSS("padding-left", "27px");
    await expect(filesDrawer).toHaveCSS("padding-right", "48px");
    const filesSearchBox = await filesSearch.boundingBox();
    expect(filesSearchBox).not.toBeNull();
    expect(filesSearchBox!.x).toBeGreaterThanOrEqual(27);
    expect(filesSearchBox!.x + filesSearchBox!.width).toBeLessThanOrEqual(732);
  });
});
