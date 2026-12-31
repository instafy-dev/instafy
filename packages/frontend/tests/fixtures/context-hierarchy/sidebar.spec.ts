import { expect, test, type Locator } from "@playwright/test";

const fixture = "/tests/fixtures/context-hierarchy/index.html?sidebar=actual";

test.describe("Recent chats header", () => {
  test.use({ hasTouch: true });

  test("keeps the heading and a touch-sized New chat button when only the sidebar narrows", async ({ page }) => {
    await page.goto(`${fixture}&recents=1`);
    const navigation = page.getByTestId("sidebar-context-navigation");
    const heading = page.getByTestId("sidebar-nav-history").getByText("Recent chats");
    const action = page.getByTestId("sidebar-new-chat");
    const label = action.getByText("New chat");
    await expect(label).toBeVisible();
    await action.focus();
    await navigation.evaluate(nav => nav.style.setProperty("--studio-context-column-width", "15rem"));
    await expect(label).toBeHidden();
    await expect(action).toBeFocused();
    await expect(action).toHaveAccessibleName("New chat");
    await expect(action.locator("svg")).toBeVisible();
    await expect(heading).toBeVisible();
    await expect(heading).toHaveCSS("white-space", "nowrap");
    expect(await heading.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    const box = await action.boundingBox();
    expect(box?.width).toBeGreaterThanOrEqual(44);
    expect(box?.height).toBeGreaterThanOrEqual(44);
    await action.tap();
    await expect(page.getByTestId("review-action-status")).toHaveText("New chat selected in local preview.");
    await navigation.evaluate(nav => nav.style.removeProperty("--studio-context-column-width"));
    await expect(label).toBeVisible();
  });
});

test("recent chats stay put through a press, a visit and a space access check", async ({ page }) => {
  await page.goto(`${fixture}&recents=1`);
  const rows = page.getByTestId("sidebar-recent-chat");
  const newChat = page.getByTestId("sidebar-new-chat");
  await expect(newChat).toBeVisible();
  const website = rows.filter({ hasText: "Website" });
  const before = await website.boundingBox();
  await website.hover();
  await page.mouse.down();
  await expect(website).toHaveAttribute("data-pressed", "true");
  expect(await website.boundingBox()).toEqual(before);
  await page.mouse.up();
  await expect(website).toHaveAttribute("aria-current", "page");
  await expect(newChat).toHaveCount(0);
  expect(await website.boundingBox()).toEqual(before);
  await rows.first().press("Enter");
  await expect(newChat).toBeVisible();
  expect(await website.boundingBox()).toEqual(before);
});

test("the first paint respects a saved collapse and rail-only destinations before React starts", async ({ page }) => {
  await page.route("**/src/main.tsx*", route => route.fulfill({ contentType: "application/javascript", body: "" }));
  await page.addInitScript(() => localStorage.setItem("instafy.sidebar.collapsed.v1", "1"));
  await page.goto("/studio");
  await expect(page.locator("html")).toHaveAttribute("data-studio-entry", "collapsed");
  for (const search of ["panel=home&projectId=space", "panel=settings&settingsTab=profile", "panel=settings&settingsTab=profile&projectId=%20"]) {
    await page.goto(`/studio?${search}`);
    await expect(page.locator("html")).toHaveAttribute("data-studio-entry", "global");
  }
  await page.goto("/studio?panel=settings&settingsTab=profile&projectId=space");
  await expect(page.locator("html")).toHaveAttribute("data-studio-entry", "collapsed");
});

for (const collapsed of [false, true]) {
  test(`personal settings keep the space sidebar width during verification (collapsed=${collapsed})`, async ({ page }) => {
    if (collapsed) await page.addInitScript(() => localStorage.setItem("instafy.sidebar.collapsed.v1", "1"));
    const url = `${fixture}&tabs=1&panel=settings&settingsTab=profile&projectId=space&collapsed=${Number(collapsed)}`;
    await page.goto(`${url}&entry=1`);
    const entry = await page.locator(".studio-entry-body").boundingBox();
    const workspace = page.locator(".studio-context-workspace > .studio-content-surface");
    await page.goto(`${url}&pending=1`);
    await expect(page.getByTestId("sidebar-organization-rail")).toBeVisible();
    await expect(page.getByTestId("sidebar-context-navigation")).toHaveCount(0);
    expect(await workspace.boundingBox()).toEqual(entry);
    await page.goto(url);
    await expect(page.getByTestId("sidebar-context-navigation")).toBeVisible();
    expect(await workspace.boundingBox()).toEqual(entry);
  });
}

for (const mode of ["expanded", "wide", "collapsed", "touch", "home"] as const) {
  test.describe(`Studio entry with ${mode} navigation`, () => {
    test.use({ hasTouch: mode === "touch" });
    test("keeps the workspace in place when the real sidebar appears", async ({ page }) => {
      await page.setViewportSize({ width: mode === "wide" || mode === "collapsed" ? 1440 : 1024, height: 900 });
      if (mode === "collapsed") {
        await page.addInitScript(() => localStorage.setItem("instafy.sidebar.collapsed.v1", "1"));
      }
      const url = `${fixture}&tabs=1${mode === "collapsed" ? "&collapsed=1" : mode === "home" ? "&panel=home&home=1" : ""}`;
      await page.goto(`${url}&entry=1`);
      const body = page.locator(".studio-entry-body");
      await expect(body).toBeVisible();
      const opening = await body.boundingBox();
      await page.goto(url);
      const workspace = page.locator(".studio-context-workspace > .studio-content-surface");
      await expect(workspace).toBeVisible();
      expect(await workspace.boundingBox()).toEqual(opening);
    });
  });
}

async function center(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) throw new Error("Missing control geometry");
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

for (const theme of ["light", "dark"]) {
  for (const width of [900, 1024, 1280]) {
    test(`actual sidebar groups chat actions and keeps the footer toggle stable at ${width}px in ${theme}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${fixture}&theme=${theme}`);
      const toggle = page.getByTestId("sidebar-drawer-toggle");
      const newChat = page.getByTestId("sidebar-new-chat");
      const chats = page.getByTestId("sidebar-nav-chat");
      const navigation = page.getByTestId("sidebar-context-navigation");
      const status = page.getByTestId("review-action-status");
      await expect(newChat).toBeVisible();
      await expect(navigation.getByTestId("sidebar-team-header")).toHaveCount(0);
      const toggleCenter = await center(toggle.locator("svg"));
      const chatCenter = await center(chats);
      const actionCenter = await center(newChat);
      expect(Math.abs(chatCenter.y - actionCenter.y)).toBeLessThanOrEqual(1);
      const chatBox = await chats.boundingBox();
      const actionBox = await newChat.boundingBox();
      const navBox = await navigation.boundingBox();
      if (!chatBox || !actionBox || !navBox) throw new Error("Missing sidebar controls");
      expect(chatBox.x + chatBox.width).toBeLessThanOrEqual(actionBox.x);
      expect(actionBox.x + actionBox.width).toBeLessThanOrEqual(navBox.x + navBox.width);
      expect(toggleCenter.y).toBeGreaterThan(navBox.y + navBox.height - 64);
      expect(await newChat.evaluate(element => element.parentElement?.closest("button") === null)).toBe(true);
      await chats.click();
      await expect(status).toHaveText("Navigation selected: chat.");
      await newChat.click();
      await expect(status).toHaveText("New chat selected in local preview.");
      await expect(chats).toHaveAttribute("aria-current", "page");
      // The same DOM control survives collapse so its keyboard focus is retained.
      await toggle.evaluate(element => element.setAttribute("data-focus-sentinel", "retained"));
      await toggle.click();
      await expect(toggle).toHaveAccessibleName("Expand sidebar");
      // Read immediately. Waiting for the final width hides a frame where the
      // icons have already re-centered inside the still-expanded rail.
      expect(await navigation.evaluate(element => element.clientWidth)).toBe(64);
      await expect(toggle).toHaveAttribute("data-focus-sentinel", "retained");
      await expect(toggle).toBeFocused();
      const collapsedCenter = await center(toggle.locator("svg"));
      expect(collapsedCenter.x).toBeCloseTo(toggleCenter.x, 0);
      expect(collapsedCenter.y).toBeCloseTo(toggleCenter.y, 0);
      await expect(newChat).toHaveAccessibleName("New chat");
      const collapsedChat = await chats.boundingBox();
      const collapsedNew = await newChat.boundingBox();
      if (!collapsedChat || !collapsedNew) throw new Error("Missing collapsed chat controls");
      expect(collapsedNew.y).toBeGreaterThanOrEqual(collapsedChat.y + collapsedChat.height);
      expect(Math.abs(collapsedNew.x + collapsedNew.width / 2 - (collapsedChat.x + collapsedChat.width / 2))).toBeLessThanOrEqual(1);
      await newChat.click();
      await toggle.click();
      await expect(toggle).toHaveAccessibleName("Collapse sidebar");
      expect(await navigation.evaluate(element => element.clientWidth)).toBe(navBox.width);
      const restoredCenter = await center(toggle.locator("svg"));
      expect(restoredCenter.x).toBeCloseTo(toggleCenter.x, 0);
      expect(restoredCenter.y).toBeCloseTo(toggleCenter.y, 0);
      await chats.focus();
      await page.keyboard.press("Tab");
      await expect(newChat).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(status).toHaveText("New chat selected in local preview.");
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    });
  }

  test(`actual sidebar touch targets stay separate at 1024px in ${theme}`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1024, height: 900 }, hasTouch: true, isMobile: true });
    const page = await context.newPage();
    await page.goto(`${fixture}&theme=${theme}`);
    const toggle = page.getByTestId("sidebar-drawer-toggle");
    const newChat = page.getByTestId("sidebar-new-chat");
    const chats = page.getByTestId("sidebar-nav-chat");
    await expect(newChat).toBeVisible();
    const action = await newChat.boundingBox();
    const chat = await chats.boundingBox();
    const control = await toggle.boundingBox();
    if (!action || !chat || !control) throw new Error("Missing touch geometry");
    expect(action.height).toBeGreaterThanOrEqual(44);
    expect(action.width).toBeGreaterThanOrEqual(44);
    expect(control.height).toBeGreaterThanOrEqual(44);
    expect(control.width).toBeGreaterThanOrEqual(44);
    expect(chat.x + chat.width).toBeLessThanOrEqual(action.x);
    await newChat.tap();
    await expect(page.getByTestId("review-action-status")).toHaveText("New chat selected in local preview.");
    const initial = await center(toggle.locator("svg"));
    await toggle.tap();
    await expect(toggle).toHaveAccessibleName("Expand sidebar");
    await expect(page.getByTestId("sidebar-context-navigation")).toHaveCSS("width", "64px");
    const collapsed = await center(toggle.locator("svg"));
    expect(collapsed.x).toBeCloseTo(initial.x, 0);
    expect(collapsed.y).toBeCloseTo(initial.y, 0);
    const collapsedAction = await newChat.boundingBox();
    if (!collapsedAction) throw new Error("Missing collapsed touch action");
    expect(collapsedAction.width).toBeGreaterThanOrEqual(44);
    expect(collapsedAction.height).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await context.close();
  });

  test(`footer remains reachable while the navigation scrolls at 1024x420 in ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 420 });
    await page.goto(`${fixture}&theme=${theme}`);
    const toggle = page.getByTestId("sidebar-drawer-toggle");
    const scroll = page.getByTestId("sidebar-context-scroll");
    await expect(toggle).toBeVisible();
    const initial = await center(toggle.locator("svg"));
    expect(await scroll.evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true);
    await scroll.evaluate(element => { element.scrollTop = element.scrollHeight; });
    await expect(page.getByTestId("sidebar-nav-settings")).toBeInViewport();
    expect(await center(toggle.locator("svg"))).toEqual(initial);
    await toggle.click();
    await expect(toggle).toHaveAccessibleName("Expand sidebar");
    await expect(toggle).toBeInViewport();
    const collapsed = await center(toggle.locator("svg"));
    expect(collapsed.x).toBeCloseTo(initial.x, 0);
    expect(collapsed.y).toBeCloseTo(initial.y, 0);
  });
}
