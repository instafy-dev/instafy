import { expect, test, type Locator, type Page } from "@playwright/test";
import { RUN_STOP_FIXTURE_STUBS } from "../../fixtures/run-stop-control/dataStubs";

const fixture = "/tests/fixtures/conversation-view-tabs/index.html?context=composer&navigation=compact";
const originalOrder = ["queue-1", "queue-2", "queue-3"];
const trigger = (page: Page) => page.getByTestId("chat-send-queue-agent-summary");
const openSavedChat = (page: Page) => page.getByRole("button", { name: "Open saved chat" });
const editor = (page: Page) => page.getByRole("textbox", { name: "Ask Octo" });
const order = async (page: Page): Promise<string[]> => JSON.parse(await page.getByTestId("queue-order").textContent() ?? "[]");
// The shared Button's focus ring transitions in. Read it only once no
// transition runs: mid-transition Chromium reports the same ring in other
// colour formats (rgba(255, 255, 255, 1) for the settled rgb(255, 255, 255)).
const settledBoxShadow = (locator: Locator) => locator.evaluate(async node => {
  await Promise.all(node.getAnimations().map(animation => animation.finished));
  return getComputedStyle(node).boxShadow;
});

async function openFixture(page: Page, options: {
  width: number; theme?: string; count?: number; draft?: string; readonly?: boolean; stash?: boolean;
  utilities?: boolean; attachments?: number; sending?: boolean; messages?: boolean; webPage?: boolean;
  reopen?: "studio" | "workspace"; dock?: boolean; transcriptQueue?: boolean; steerQueue?: boolean;
}) {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  for (const [path, body] of Object.entries(RUN_STOP_FIXTURE_STUBS)) {
    await page.route(`**${path}*`, route => route.fulfill({ contentType: "application/javascript", body }));
  }
  await page.setViewportSize({ width: options.width, height: 900 });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: options.width < 640, maxTouchPoints: 1 });
  const params = new URLSearchParams({ queue: String(options.count ?? 3), theme: options.theme ?? "light" });
  if (options.width >= 1024 || options.transcriptQueue) params.set("placement", "header");
  if (options.transcriptQueue) {
    params.set("transcriptQueue", "1");
    params.set("continuous", "");
  }
  if (options.steerQueue) params.set("steerQueue", "1");
  if (options.draft) params.set("draft", options.draft);
  if (options.readonly) params.set("readonly", "1");
  if (options.stash) params.set("stash", "1");
  if (options.utilities) params.set("utilities", "1");
  if (options.attachments !== undefined) params.set("attachments", String(options.attachments));
  if (options.sending) params.set("sending", "1");
  if (options.dock) params.set("dock", "1");
  if (options.reopen) params.set("reopen", options.reopen);
  if (options.messages) params.set("messages", "1");
  if (options.webPage) params.set("webpage", "1");
  await page.goto(`${fixture}&${params}`, { waitUntil: "domcontentloaded" });
  if (options.reopen) await expect(openSavedChat(page)).toBeVisible();
  else if (options.count === 0) await expect(editor(page)).toBeVisible();
  else await expect(trigger(page)).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  return { errors, cdp };
}

for (const [width, theme] of [[390, "dark"], [1280, "light"]] as const) {
  test.describe(`Transcript queue in ${theme} at ${width}px`, () => {
    test.use({ hasTouch: width < 640 });
    test("previews open queue actions and drain without resizing the composer or replacing the draft", async ({ page }) => {
      const draft = "Keep this draft";
      const { errors } = await openFixture(page, { width, theme, count: 2, draft, transcriptQueue: true });
      const surface = page.getByTestId("chat-composer-surface");
      const queue = trigger(page);
      const previews = page.getByTestId("chat-queue-preview-message");
      const dialog = page.getByRole("dialog", { name: "Queued messages", exact: true });
      await expect(editor(page)).toHaveText(draft);
      await expect(surface.getByTestId("chat-composer-joined-toolbar")).toHaveCount(0);
      await expect(surface.getByTestId("chat-send-queue-agent-summary")).toHaveCount(0);
      await expect(previews).toHaveCount(2);
      await expect(previews.first()).toContainText("Compare the pricing");
      await expect(previews.last()).toContainText("Then check keyboard accessibility");
      await expect(queue).toBeInViewport({ ratio: 1 });
      const before = (await surface.boundingBox())!;
      const bounds = (await queue.boundingBox())!;
      expect(bounds.y + bounds.height).toBeLessThanOrEqual(before.y);
      if (width < 640) await queue.tap(); else await queue.click();
      await expect(dialog).toBeVisible();
      await expect(queue).toHaveAttribute("aria-expanded", "true");
      await expect(page.getByTestId("chat-send-queue-steer-now")).toHaveCount(0);
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await expect(queue).toBeFocused();
      await queue.press("Enter");
      await dialog.getByTestId("chat-send-queue-remove").first().click();
      await expect(previews).toHaveCount(1);
      await expect(previews).toContainText("Then check keyboard accessibility");
      await dialog.getByTestId("chat-send-queue-remove").click();
      await expect(dialog).toHaveCount(0);
      await expect(queue).toHaveCount(0);
      await expect(editor(page)).toHaveText(draft);
      expect((await surface.boundingBox())!.height).toBe(before.height);
      expect(errors).toEqual([]);
    });

    test("Steer now targets only the chosen preview and preserves the draft and queue editor", async ({ page }) => {
      const draft = "Keep this draft";
      const { errors } = await openFixture(page, { width, theme, count: 2, draft, transcriptQueue: true, steerQueue: true });
      const previews = page.getByTestId("chat-queue-preview-message");
      const dialog = page.getByRole("dialog", { name: "Queued messages", exact: true });
      const steered = page.getByTestId("steered-items");
      await expect(previews).toHaveCount(2);
      const steer = page.getByTestId("chat-queue-preview-steer").last();
      await expect(steer).toHaveAccessibleName(/Steer now/i);
      await expect(steer).toBeInViewport({ ratio: 1 });
      await expect(steer).toHaveCSS("text-decoration-line", "underline");
      await expect(steer.locator("svg")).toHaveCount(0);
      const status = (await trigger(page).boundingBox())!;
      const action = (await steer.boundingBox())!;
      expect(action.x).toBeGreaterThan(status.x + status.width);
      expect(Math.abs(status.y - action.y)).toBeLessThan(2);
      if (width < 640) {
        await previews.last().tap();
        await expect(dialog).toBeVisible();
        const dialogSteer = dialog.getByTestId("chat-send-queue-steer-now");
        await expect(dialogSteer).toHaveCount(2);
        await expect(dialogSteer.last()).toHaveAccessibleName(/Steer now/i);
        await expect(steered).toHaveText("[]");
        await dialogSteer.last().tap();
      } else {
        await expect(dialog).toHaveCount(0);
        await expect(steered).toHaveText("[]");
        await steer.click();
        await expect(dialog).toHaveCount(0);
      }
      await expect(steered).toHaveText('["queue-2"]');
      await expect.poll(() => order(page)).toEqual(["queue-1"]);
      if (await dialog.isVisible()) await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await expect(editor(page)).toHaveText(draft);
      await expect(page.getByTestId("sent-messages")).toHaveText("[]");

      // Start a normal edit only after explicitly clearing the unrelated draft.
      await editor(page).press("ControlOrMeta+A");
      await editor(page).press("Backspace");
      await expect(editor(page)).toHaveText("");
      await trigger(page).press("Enter");
      await dialog.getByRole("button", { name: /^Edit queued message 1/ }).click();
      await expect(editor(page)).toContainText("Compare the pricing");
      await page.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect.poll(() => order(page)).toEqual(["queue-1"]);
      await expect(steered).toHaveText('["queue-2"]');
      expect(errors).toEqual([]);
    });
  });
}

for (const reopen of ["studio", "workspace"] as const) {
  test(`the ${reopen} placeholder matches both desktop composer edges`, async ({ page }) => {
    const { errors } = await openFixture(page, { width: 1240, reopen });
    const pane = await page.locator(".studio-entry-body, [data-testid=workspace-tabs-hydrating]").boundingBox();
    const pill = await page.locator(".studio-chat-placeholder > :last-child").boundingBox();
    await openSavedChat(page).click();
    // ReturningChat renders only the chat pane, without Studio’s navigation.
    await page.setViewportSize({ width: pane!.width, height: 900 });
    await expect.poll(async () => {
      const field = await page.getByTestId("chat-composer-surface").boundingBox();
      return [field!.x, field!.width];
    }).toEqual([pill!.x - pane!.x, pill!.width]);
    expect(errors).toEqual([]);
  });

  test(`the ${reopen} placeholder reserves the empty composer above the iPhone safe area`, async ({ page }) => {
    const { errors } = await openFixture(page, { width: 402, reopen });
    await page.evaluate(() => document.documentElement.style.setProperty("--instafy-safe-area-inset-bottom", "34px"));
    const pill = await page.locator(".studio-chat-placeholder > :last-child").boundingBox();
    await openSavedChat(page).click();
    const composer = await page.getByTestId("chat-composer-surface").boundingBox();
    expect(pill!.height).toBe(composer!.height);
    expect(pill!.y + pill!.height).toBe(page.viewportSize()!.height - 34);
    expect(errors).toEqual([]);
  });
}

for (const width of [402, 1240]) {
  test(`reopening at ${width}px reserves only the last draft height`, async ({ page }) => {
    const draft = width === 402 ? "Do we need an umbrella? Or a raincoat?" : "Where should we go tomorrow? ".repeat(10).trim();
    const { errors } = await openFixture(page, { width, reopen: width === 402 ? "studio" : "workspace", draft });
    const outline = page.locator(".studio-chat-placeholder > :last-child");
    const composer = page.getByTestId("chat-composer-surface");
    const empty = (await outline.boundingBox())!.height;
    await openSavedChat(page).click();
    await expect(editor(page)).toHaveText(draft);
    if (width === 402) await expect(page.getByTestId("chat-composer-text-row")).toHaveAttribute("data-multiline", "true");
    const tall = (await composer.boundingBox())!.height;
    expect(tall).toBeGreaterThan(empty);
    await page.reload();
    await expect(outline).toBeVisible();
    expect((await outline.boundingBox())!.height).toBe(tall);
    await openSavedChat(page).click();
    await editor(page).fill(width === 402 ? "Short" : "");
    await expect.poll(async () => (await composer.boundingBox())!.height).toBe(empty);
    await page.reload();
    await expect(outline).toBeVisible();
    expect((await outline.boundingBox())!.height).toBe(empty);
    expect(errors).toEqual([]);
  });
}

for (const theme of ["light", "dark"]) {
  test(`the composer keeps the same space above it as below it under a web page in ${theme}`, async ({ page }) => {
    const { errors } = await openFixture(page, { width: 1240, theme, count: 0, webPage: true });
    const overlay = page.getByTestId("chat-composer-overlay");
    const box = (await page.getByTestId("chat-composer-surface").boundingBox())!;
    const around = (await overlay.boundingBox())!;
    expect([box.y - around.y, 900 - (box.y + box.height)]).toEqual([8, 8]);
    // An empty dark page has the canvas color, so its end shows no edge.
    await expect(overlay).toHaveCSS("background-color", theme === "dark" ? "rgb(20, 20, 20)" : "rgba(0, 0, 0, 0)");
    expect(errors).toEqual([]);
  });
}

test("the iPhone chat dock stays out of the draft during a keyboard turn", async ({ page }) => {
  const { errors } = await openFixture(page, { width: 402, reopen: "studio", count: 0, dock: true });
  await openSavedChat(page).click();
  const dock = page.getByTestId("mobile-chat-dock");
  await expect(dock).toBeVisible();
  const layout = page.locator("#root");
  await layout.evaluate(node => {
    node.className = "studio-context-layout";
    node.dataset.nativeIos = "true";
    node.dataset.keyboardOpen = "true";
  });
  for (const turn of ["keyboard", "return"]) {
    await layout.evaluate((node, value) => { node.dataset.rotating = value; }, turn);
    await expect(dock).toBeHidden();
  }
  // The returning row must start collapsed and grow with the viewport.
  const heights = await dock.evaluate(node => {
    const shell = document.getElementById("root")!;
    delete shell.dataset.rotating;
    delete shell.dataset.keyboardOpen;
    shell.dataset.keyboardMoving = "closing";
    const animation = node.getAnimations()[0];
    animation.pause();
    return [0, 75, 170, 230].map(ms => {
      animation.currentTime = ms;
      return node.getBoundingClientRect().height;
    });
  });
  expect(heights[0]).toBe(0);
  expect(heights[1]).toBeGreaterThan(0);
  expect(heights[1]).toBeLessThan(heights[2]);
  expect(heights.slice(2)).toEqual([48, 48]);
  await expect(dock).toBeVisible();
  expect(errors).toEqual([]);
});

test("a late iPhone home inset cannot pull the draft back up after dismissal", async ({ page }) => {
  const { errors } = await openFixture(page, { width: 402, reopen: "studio" });
  for (const lag of [40, 184, 260, "still shrunk"] as const) {
    if (lag === "still shrunk") await page.setViewportSize({ width: 414, height: 551 });
    const { bottoms, edges, paused } = await page.locator("#root").evaluate((root, lag) => {
      const shell = root.appendChild(document.createElement("div"));
      shell.className = "studio-context-layout";
      shell.dataset.nativeIos = "true";
      shell.dataset.keyboardOpen = "true";
      shell.style.height = "551px";
      const panel = shell.appendChild(document.createElement("div"));
      panel.dataset.testid = "chat-panel-root";
      const form = panel.appendChild(document.createElement("div"));
      form.className = "chat-composer-form";
      form.style.paddingBottom = "0.5rem";
      panel.style.height = "100%";
      const dock = form.appendChild(document.createElement("div"));
      dock.className = "mobile-chat-dock";
      dock.style.height = "48px";
      // WebKit can already be restoring the full height when the inset and dock return.
      shell.style.transition = "height 260ms cubic-bezier(.44, .07, .45, 1)";
      shell.getBoundingClientRect();
      shell.style.setProperty("--studio-vh", "896px");
      shell.style.height = "896px";
      const resize = shell.getAnimations()[0];
      // At 40 ms only the inset is late. In a stalled frame the dock can lag too.
      const insetOnly = lag === 40;
      if (typeof lag === "number" && !insetOnly) resize.currentTime = lag;
      shell.style.removeProperty("transition");
      shell.style.setProperty("--studio-dismiss-start", "551px");
      shell.dataset.keyboardMoving = "closing";
      if (lag === "still shrunk") shell.dataset.dismissWaiting = "true";
      delete shell.dataset.keyboardOpen;
      // The inset can return before WebKit gives the chat any extra height.
      panel.style.height = "calc(100% - 26px)";
      const inset = panel.getAnimations()[0];
      const animations = shell.getAnimations({ subtree: true });
      const edges: number[] = [];
      const bottoms = [0, 30, 75, 120, 150, 190, 230, 260].map(ms => {
        for (const motion of animations) {
          if (insetOnly && motion === inset) motion.currentTime = Math.max(0, ms - 40);
          else if (typeof lag === "number" && !insetOnly && motion === resize) motion.currentTime = ms + lag;
          else motion.currentTime = ms;
        }
        const bottom = panel.getBoundingClientRect().height - dock.getBoundingClientRect().height;
        edges.push(bottom - 8 + form.getBoundingClientRect().top - panel.getBoundingClientRect().top);
        return bottom;
      });
      const paused = animations.filter(a => a.playState === "paused").length;
      return { bottoms, edges, paused };
    }, lag);
    // The draft should start moving even when WebKit has yet to grow.
    expect(edges[1]).toBeGreaterThan(edges[0] + 2);
    expect(edges).toEqual([...edges].sort((a, b) => a - b));
    expect(bottoms).toEqual([...bottoms].sort((a, b) => a - b));
    expect(bottoms[0]).toBe(551);
    if (lag === "still shrunk") {
      expect(bottoms.at(-1)).toBe(551);
      expect(Math.max(...edges)).toBeLessThan(551);
      expect(paused).toBe(3);
      continue;
    }
    expect(bottoms[3]).toBeGreaterThan(551);
    expect(bottoms[3]).toBeLessThan(822);
    expect(bottoms.at(-1)).toBe(822);
  }
  expect(errors).toEqual([]);
});

test("the iPhone keyboard uncovers the dark chat background", async ({ page }) => {
  const { errors } = await openFixture(page, { width: 402, theme: "dark", reopen: "studio" });
  await openSavedChat(page).click();
  const body = page.locator("body");
  await expect(body).toHaveCSS("background-color", "rgb(20, 20, 20)");
  await page.locator("#root").evaluate(shell => {
    shell.className = "studio-context-layout";
    shell.dataset.nativeIos = "true";
  });
  await expect(body).toHaveCSS("background-color", "rgb(29, 29, 29)");
  await page.evaluate(() => document.documentElement.classList.remove("dark"));
  await expect(body).toHaveCSS("background-color", "rgb(255, 255, 255)");
  expect(errors).toEqual([]);
});

test("the iPhone draft gets a head start only before the software keyboard moves", async ({ page }) => {
  const { errors } = await openFixture(page, { width: 402, reopen: "studio", dock: true, draft: "Will it rain?" });
  await openSavedChat(page).click();
  const input = editor(page);
  await input.evaluate(node => {
    const shell = document.getElementById("root")!;
    shell.className = "studio-context-layout";
    shell.dataset.nativeIos = "true";
    const panel = node.closest("form")!.parentElement!;
    panel.dataset.testid = "chat-panel-root";
    panel.style.animationPlayState = "paused";
  });
  const panel = page.getByTestId("chat-panel-root");
  await input.click();
  await expect(panel).toHaveCSS("animation-name", "none");
  await input.blur();
  await page.evaluate(() => { document.documentElement.dataset.iphoneKeyboard = ""; });
  await input.focus();
  await expect(panel).toHaveCSS("animation-name", "none");
  await input.blur();
  const tap = { pointerType: "touch", isPrimary: true };
  await input.dispatchEvent("pointerup", tap);
  await expect(panel).toHaveCSS("animation-name", "none"); // no focus, no lift
  for (const first of [true, false]) {
    if (!first) {
      await page.evaluate(() => { document.documentElement.dataset.iphoneKeyboard = "ready"; });
      await input.dispatchEvent("pointerup", tap);
      await expect(panel).toHaveCSS("animation-name", "none");
      await input.click();
      await expect(panel).toHaveCSS("animation-name", "studio-keyboard-start");
    }
    const [lift, firstFrame] = await panel.evaluate((node, cold) => {
      if (cold) {
        // WebKit can skip every frame between the first focus and resize.
        const input = node.querySelector<HTMLElement>("#studio-chat-input")!;
        input.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, isPrimary: true, pointerType: "touch" }));
        node.getAnimations()[0].currentTime = 50;
        if (new DOMMatrix(getComputedStyle(node).transform).m42) throw new Error("Editor moved before click");
        input.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
        input.focus();
      }
      node.getAnimations()[0].currentTime = cold ? 240 : 85;
      const lift = -new DOMMatrix(getComputedStyle(node).transform).m42;
      const shell = document.getElementById("root")!;
      // An 874px screen becomes 539px high and loses the navigation row.
      shell.style.height = "874px";
      const bottom = shell.offsetHeight - shell.querySelector<HTMLElement>(".mobile-chat-dock")!.offsetHeight;
      shell.dataset.keyboardMoving = "opening";
      shell.style.height = "539px";
      return [lift, bottom - shell.getBoundingClientRect().height];
    }, first);
    expect(lift).toBeCloseTo(first ? 200 : 80);
    expect(firstFrame).toBeGreaterThanOrEqual(lift);
    await expect(panel).toHaveCSS("animation-name", "none");
    if (first) {
      await input.blur();
      await page.locator("#root").evaluate(node => { delete node.dataset.keyboardMoving; });
    }
  }
  await page.locator("#root").evaluate(node => {
    node.dataset.keyboardOpen = "true";
    delete node.dataset.keyboardMoving;
  });
  await expect(panel).toHaveCSS("animation-name", "none");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.locator("#root").evaluate(node => { delete node.dataset.keyboardOpen; });
  await expect(panel).toHaveCSS("animation-name", "none");
  expect(errors).toEqual([]);
});

test("the first wide iPhone draft fits while the keyboard turns", async ({ page }) => {
  const draft = "Take a map and a spare raincoat on the long trail. ".repeat(5);
  const { errors, cdp } = await openFixture(page, { width: 874, reopen: "studio", draft });
  await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  await openSavedChat(page).click();
  await editor(page).focus();
  const send = page.getByTestId("chat-send-button");
  const right = () => send.evaluate(node => node.getBoundingClientRect().right);
  const settled = await right();
  expect(settled).toBeGreaterThan(402);
  // WebKit can paint a full landscape viewport before the native turn hint.
  await page.setViewportSize({ width: 874, height: 402 });
  await send.evaluate(() => {
    document.documentElement.dataset.iphoneKeyboard = "";
    const shell = document.getElementById("root")!;
    shell.className = "studio-context-layout";
    shell.dataset.nativeIos = "true";
    shell.dataset.keyboardOpen = "true";
    shell.dataset.keyboardMoving = "opening";
  });
  // An ordinary keyboard opening in landscape can have the same dimensions.
  expect(await right()).toBeCloseTo(settled);
  // didShow can precede the landscape web view shrinking by another frame.
  await page.locator("#root").evaluate(shell => {
    delete shell.dataset.keyboardMoving;
    shell.dataset.shortKeyboard = "true";
  });
  expect(await right()).toBeCloseTo(settled);
  await page.locator("#root").evaluate(shell => delete shell.dataset.shortKeyboard);
  expect(await right()).toBeLessThanOrEqual(402);
  await page.setViewportSize({ width: 874, height: 194 });
  expect(await right()).toBeCloseTo(settled);
  const firstPaint = () => send.evaluate(button => {
    const shell = document.getElementById("root")!;
    shell.className = "studio-context-layout";
    shell.dataset.nativeIos = "true";
    shell.dataset.rotating = "keyboard";
    // WebKit can wrap the full portrait draft before scrolling to its caret.
    shell.dataset.shortKeyboard = "true";
    shell.style.setProperty("--studio-vh", "194px");
    const form = button.closest("form")!.getBoundingClientRect();
    const { top, right, bottom } = button.getBoundingClientRect();
    delete shell.dataset.rotating;
    return { right, clearance: Math.min(top - form.top, form.bottom - bottom) };
  });
  const turning = await firstPaint();
  expect(turning.right).toBeGreaterThan(0);
  expect(turning.right).toBeLessThanOrEqual(402);
  expect(turning.clearance).toBeGreaterThanOrEqual(0);
  expect(await right()).toBeCloseTo(settled);
  await page.setViewportSize({ width: 1024, height: 768 });
  expect((await firstPaint()).right).toBeCloseTo(await right());
  await expect(editor(page)).toBeFocused();
  expect(errors).toEqual([]);
});

test("turning an iPhone upright ignores stale side insets even with the keyboard open", async ({ page }) => {
  // Keep the draft on one line even with Linux fonts and classic scrollbars.
  const { errors } = await openFixture(page, { width: 402, reopen: "studio", draft: "Will it rain?" });
  await openSavedChat(page).click();
  await editor(page).focus();
  await page.setViewportSize({ width: 402, height: 194 });
  const row = page.getByTestId("chat-composer-text-row");
  const rowSize = () => row.evaluate(node => [node.clientWidth, node.clientHeight]);
  await expect(row).toHaveCSS("height", "44px");
  const portrait = await rowSize();
  await page.setViewportSize({ width: 874, height: 194 });
  await page.evaluate(() => {
    const shell = document.getElementById("root")!;
    shell.className = "studio-context-layout";
    shell.dataset.nativeIos = "true";
    for (const side of ["left", "right"]) {
      document.documentElement.style.setProperty(`--instafy-safe-area-inset-${side}`, "62px");
      shell.style.setProperty(`padding-${side}`, `var(--instafy-safe-area-inset-${side})`);
    }
  });
  const shell = page.locator("#root");
  await expect(shell).toHaveCSS("padding-left", "62px");
  await expect(shell).toHaveCSS("padding-right", "62px");
  // The keyboard may leave the new viewport wider than it is tall.
  await page.setViewportSize({ width: 402, height: 194 });
  expect(await rowSize()).toEqual(portrait);
  await expect(editor(page)).toBeFocused();
  expect(errors).toEqual([]);
});

test("reopening a chat with a wrapping draft pins the last reply from the first frame", async ({ page }) => {
  const draft = "Which one is best for a clear night?";
  const { errors } = await openFixture(page, { width: 402, reopen: "workspace", draft });
  // Click and sample in the same browser task so Playwright cannot miss the first frame.
  const frames = await openSavedChat(page).evaluate(async (button: HTMLButtonElement) => {
    button.click();
    const samples = [];
    for (let i = 0; i < 8; i++) {
      await new Promise<number>(requestAnimationFrame);
      const scroller = document.querySelector<HTMLElement>('[data-testid="chat-message-scroll"]')!;
      const reply = scroller.querySelector("[data-chat-scroll-message-id]:last-child")!;
      const overlay = document.querySelector('[data-testid="chat-composer-overlay"]')!;
      samples.push({
        gap: scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
        bottom: reply.getBoundingClientRect().bottom,
        overlayTop: overlay.getBoundingClientRect().top,
      });
    }
    return samples;
  });
  await expect(editor(page)).toHaveText(draft);
  await expect(page.getByTestId("chat-composer-text-row")).toHaveAttribute("data-multiline", "true");
  const bottoms = frames.map(frame => frame.bottom);
  expect(Math.max(...bottoms) - Math.min(...bottoms)).toBeLessThanOrEqual(1);
  for (const frame of frames) {
    expect(Math.abs(frame.gap)).toBeLessThanOrEqual(1);
    expect(frame.bottom).toBeGreaterThan(0);
    expect(frame.bottom).toBeLessThanOrEqual(frame.overlayTop);
  }
  expect(errors).toEqual([]);
});

test("sending a multiline draft collapses the composer on the first empty frame", async ({ page }) => {
  const draft = "Suggest a walk by the lake, with a quiet place to stop for lunch and a shorter route back.";
  const { errors } = await openFixture(page, { width: 402, reopen: "workspace", draft });
  await openSavedChat(page).click();
  await expect(page.getByTestId("chat-composer-text-row")).toHaveAttribute("data-multiline", "true");
  const frames = await editor(page).evaluate(async input => {
    const scroller = document.querySelector<HTMLElement>('[data-testid="chat-message-scroll"]')!;
    input.focus();
    input.closest("form")!.requestSubmit();
    const samples = [];
    for (let i = 0; i < 8; i++) {
      await new Promise<number>(requestAnimationFrame);
      if (!input.textContent) samples.push({
        multiline: !!input.closest("[data-multiline]"),
        focused: document.activeElement === input,
        padding: scroller.style.paddingBottom,
      });
    }
    return samples;
  });
  expect(frames.length).toBeGreaterThan(0);
  for (const frame of frames) {
    expect(frame).toEqual({ multiline: false, focused: true, padding: frames.at(-1)!.padding });
  }
  expect(errors).toEqual([]);
});

for (const width of [320, 1280]) for (const theme of ["light", "dark"]) {
  test(`counted queue and stash icons keep labelled navigation and keyboard access in ${theme} at ${width}px`, async ({ page }) => {
    const { errors } = await openFixture(page, { width, theme, count: 3, stash: true, draft: "Keep this unfinished draft" });
    const queue = trigger(page);
    const stash = page.getByTestId("chat-message-stashes-summary");
    await expect(queue).toHaveText("3");
    await expect(queue).toHaveAccessibleName("Queued messages (3)");
    await expect(stash).toHaveText("1");
    await expect(stash).toHaveAccessibleName("Stashed drafts (1)");
    for (const name of ["Chat", "Browser"]) {
      const tab = page.getByRole("tab", { name, exact: true });
      await expect(tab).toBeVisible();
      await expect(tab).toHaveText(name);
    }

    const surface = (await page.getByTestId("chat-composer-surface").boundingBox())!;
    const targetSize = width < 640 ? 44 : 32;
    for (const button of [stash, queue]) {
      const bounds = (await button.boundingBox())!;
      expect(bounds.width).toBe(targetSize);
      expect(bounds.height).toBe(targetSize);
      const badge = (await button.locator('span[aria-hidden="true"]').boundingBox())!;
      // Badges float outside their trigger, but remain inside the clipped composer.
      expect(badge.x).toBeGreaterThanOrEqual(surface.x);
      expect(badge.y).toBeGreaterThanOrEqual(surface.y);
      expect(badge.x + badge.width).toBeLessThanOrEqual(surface.x + surface.width);
      expect(badge.y + badge.height).toBeLessThanOrEqual(surface.y + surface.height);
    }
    await page.keyboard.press("Tab");
    await queue.focus();
    await queue.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Queued messages", exact: true });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("heading", { name: "Queued messages", exact: true })).toBeVisible();
    await expect(queue).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(queue).toBeFocused();
    await expect(queue).toHaveAttribute("aria-expanded", "false");
    await stash.press("Enter");
    await expect(page.getByTestId("chat-message-stash-restore").first()).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(stash).toBeFocused();
    await expect(editor(page)).toHaveText("Keep this unfinished draft");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(errors).toEqual([]);
  });
}

for (const width of [320, 1280]) for (const theme of ["light", "dark"]) {
  test(`composer and sent image thumbnails share flat styling and keyboard previews in ${theme} at ${width}px`, async ({ page }) => {
    const { errors } = await openFixture(page, { width, theme, count: 0, attachments: 1, messages: true });
    const composerThumbnail = page.getByTestId("chat-image-upload-preview-item-0");
    const messageThumbnails = page.getByTestId("chat-image-attachment-thumbnail");
    await expect(messageThumbnails).toHaveCount(3);
    const thumbnails = [composerThumbnail, messageThumbnails.first()];
    for (const [index, thumbnail] of thumbnails.entries()) {
      await expect(thumbnail).toHaveCSS("box-shadow", "none");
      await expect(thumbnail).toHaveCSS("border-radius", "8px");
      const bounds = (await thumbnail.boundingBox())!;
      expect(bounds.width).toBe(index === 0 ? 48 : 96);
      expect(bounds.height).toBe(index === 0 ? 48 : 96);
      await expect(thumbnail.locator("img")).toHaveJSProperty("naturalWidth", 1200);
      await expect(thumbnail.locator("img")).toHaveJSProperty("naturalHeight", 630);
    }
    const firstBounds = (await messageThumbnails.first().boundingBox())!;
    const lastBounds = (await messageThumbnails.last().boundingBox())!;
    if (width < 640) expect(lastBounds.y).toBeGreaterThan(firstBounds.y);
    else expect(lastBounds.y).toBe(firstBounds.y);

    let sharedFocusRing = "";
    for (const thumbnail of thumbnails) {
      await page.keyboard.press("Tab");
      await thumbnail.focus();
      await expect(thumbnail).toBeFocused();
      expect(await thumbnail.evaluate(node => node.matches(":focus-visible"))).toBe(true);
      // Compare the settled 2px ring plus 2px offset of both thumbnails.
      await expect.poll(() => settledBoxShadow(thumbnail)).toMatch(/ 0px 0px 0px 4px(?:,|$)/);
      const focusRing = await settledBoxShadow(thumbnail);
      if (sharedFocusRing) expect(focusRing).toBe(sharedFocusRing);
      else sharedFocusRing = focusRing;
      await thumbnail.press("Enter");
      const preview = page.getByRole("dialog", { name: "Image preview", exact: true });
      await expect(preview).toBeVisible();
      await expect(preview.getByTestId("chat-image-lightbox-image")).toHaveJSProperty("naturalWidth", 1200);
      await preview.getByRole("button", { name: "Close image preview", exact: true }).press("Enter");
      await expect(preview).toHaveCount(0);
    }
    const remove = page.getByTestId("chat-image-upload-remove");
    await remove.focus();
    await remove.press("Enter");
    await expect(page.getByTestId("chat-image-upload-preview")).toHaveCount(0);
    await expect(messageThumbnails).toHaveCount(3);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(errors).toEqual([]);
  });
}

for (const width of [320, 390, 1280]) for (const theme of ["light", "dark"]) {
  test(`attachment previews stay above the input in ${theme} at ${width}px`, async ({ page }) => {
    const draft = "Review these social cards";
    const { errors } = await openFixture(page, { width, theme, count: 0, attachments: 12, draft });
    const surface = page.getByTestId("chat-composer-surface");
    const tray = surface.getByTestId("chat-image-upload-preview");
    const list = tray.getByTestId("chat-image-upload-list");
    const remove = tray.getByTestId("chat-image-upload-remove");
    const assertLayout = async (count: number) => {
      await expect(remove).toHaveCount(count);
      await expect(editor(page)).toHaveText(draft);
      await expect(editor(page)).toBeInViewport({ ratio: 1 });
      const surfaceBounds = (await surface.boundingBox())!;
      const trayBounds = (await tray.boundingBox())!;
      const inputBounds = (await editor(page).boundingBox())!;
      expect(trayBounds.x).toBeGreaterThanOrEqual(surfaceBounds.x);
      expect(trayBounds.x + trayBounds.width).toBeLessThanOrEqual(surfaceBounds.x + surfaceBounds.width);
      expect(trayBounds.y).toBeGreaterThanOrEqual(surfaceBounds.y);
      expect(trayBounds.y + trayBounds.height).toBeLessThanOrEqual(inputBounds.y);
      expect(inputBounds.y + inputBounds.height).toBeLessThanOrEqual(surfaceBounds.y + surfaceBounds.height);
      expect(await tray.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
      expect(await list.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    };

    for (const count of [12, 4, 1]) {
      await assertLayout(count);
      if (count > 1) expect(await list.evaluate(node => node.scrollHeight > node.clientHeight)).toBe(true);
      await page.getByTestId("composer-action-menu-trigger").click();
      await page.getByRole("button", { name: "Expand draft", exact: true }).click();
      await expect(page.getByRole("button", { name: "Collapse draft", exact: true })).toBeVisible();
      await assertLayout(count);
      if (count > 1) {
        expect(await list.evaluate(node => node.scrollHeight > node.clientHeight)).toBe(true);
        await remove.last().focus();
        await expect(remove.last()).toBeInViewport({ ratio: 1 });
        expect(await list.evaluate(node => node.scrollTop)).toBeGreaterThan(0);
        await expect(editor(page)).toBeInViewport({ ratio: 1 });
      }
      const nextCount = count === 12 ? 4 : count === 4 ? 1 : 0;
      for (let remaining = count; remaining > nextCount; remaining--) {
        await remove.last().focus();
        await remove.last().press("Enter");
        await expect(remove).toHaveCount(remaining - 1);
      }
      await expect(editor(page)).toHaveText(draft);
      await page.getByRole("button", { name: "Collapse draft", exact: true }).click();
    }
    await expect(tray).toHaveCount(0);
    await expect(editor(page)).toBeInViewport({ ratio: 1 });
    expect(errors).toEqual([]);
  });
}

test("sending attachment status remains visible while a long preview list scrolls", async ({ page }) => {
  const { errors } = await openFixture(page, { width: 390, count: 0, attachments: 12, sending: true });
  const tray = page.getByTestId("chat-image-upload-preview");
  const list = tray.getByTestId("chat-image-upload-list");
  const status = tray.getByTestId("chat-image-upload-status");
  await expect(tray).toHaveAttribute("aria-busy", "true");
  await expect(status).toContainText("12");
  await expect(tray.getByTestId("chat-image-upload-remove")).toHaveCount(12);
  for (const button of await tray.getByTestId("chat-image-upload-remove").all()) await expect(button).toBeDisabled();
  for (const expanded of [false, true]) {
    if (expanded) {
      await page.getByTestId("composer-action-menu-trigger").click();
      await page.getByRole("button", { name: "Expand draft", exact: true }).click();
    }
    for (const atEnd of [false, true]) {
      await list.evaluate((node, end) => { node.scrollTop = end ? node.scrollHeight : 0; }, atEnd);
      if (atEnd) expect(await list.evaluate(node => node.scrollTop)).toBeGreaterThan(0);
      await expect(status).toBeInViewport({ ratio: 1 });
      await expect(editor(page)).toBeInViewport({ ratio: 1 });
      const listBounds = (await list.boundingBox())!;
      const statusBounds = (await status.boundingBox())!;
      const inputBounds = (await editor(page).boundingBox())!;
      expect(statusBounds.y).toBeGreaterThanOrEqual(listBounds.y + listBounds.height);
      expect(statusBounds.y + statusBounds.height).toBeLessThanOrEqual(inputBounds.y);
    }
  }
  expect(errors).toEqual([]);
});

for (const width of [320, 1280]) for (const theme of ["light", "dark"]) {
  test(`composer utilities and the new-tab token remain reachable in ${theme} at ${width}px`, async ({ page }) => {
    const { errors } = await openFixture(page, { width, theme, utilities: true });
    const goal = page.getByTestId("chat-active-goal");
    const summary = page.getByTestId("chat-active-goal-summary");
    await expect(summary).toBeVisible();
    // Utility targets must not squeeze the goal's title into an unreadable sliver.
    expect((await summary.boundingBox())!.width).toBeGreaterThanOrEqual(80);
    const goalBounds = (await goal.boundingBox())!;
    const utilities = ["Show goal details", "Resume goal", "Clear goal"].map(name => goal.getByRole("button", { name, exact: true }));
    for (const button of utilities) {
      const bounds = (await button.boundingBox())!;
      expect(bounds.x).toBeGreaterThanOrEqual(goalBounds.x);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(goalBounds.x + goalBounds.width);
      expect(bounds.y + bounds.height).toBeLessThanOrEqual(goalBounds.y + goalBounds.height);
      expect(await button.evaluate(node => getComputedStyle(node).borderRadius)).toBe("8px");
      if (width < 640) {
        expect(bounds.width).toBeGreaterThanOrEqual(44);
        expect(bounds.height).toBeGreaterThanOrEqual(44);
      }
    }
    const first = (await utilities[0].boundingBox())!;
    const second = (await utilities[1].boundingBox())!;
    expect(second.x - first.x - first.width).toBeGreaterThanOrEqual(8);
    await utilities[0].click();
    await expect(goal.getByRole("button", { name: "Help unblock", exact: true })).toBeVisible();
    await goal.getByRole("button", { name: "Hide goal details", exact: true }).click();
    await utilities[1].click();
    await expect(page.getByTestId("review-goal-status")).toHaveText("active");
    await goal.getByRole("button", { name: "Pause goal", exact: true }).click();
    await expect(page.getByTestId("review-goal-status")).toHaveText("paused");

    const stash = page.getByTestId("chat-message-stashes-summary");
    await stash.click();
    const restores = page.getByTestId("chat-message-stash-restore");
    const deletes = page.getByTestId("chat-message-stash-delete");
    await expect(restores).toHaveCount(3);
    await expect(deletes).toHaveCount(3);
    for (const button of [restores.first(), deletes.first()]) {
      await expect(button).toBeInViewport();
      const bounds = (await button.boundingBox())!;
      expect(bounds.x).toBeGreaterThanOrEqual(0);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
      if (width < 640) expect(bounds.height).toBeGreaterThanOrEqual(44);
    }
    expect(await deletes.first().evaluate(node => getComputedStyle(node).borderRadius)).toBe("8px");
    await page.keyboard.press("Tab");
    await restores.first().focus();
    await expect(restores.first()).toBeFocused();
    await restores.first().press("Enter");
    await expect(editor(page)).toContainText("Compare keyboard navigation and touch targets");
    await expect(page.getByRole("dialog", { name: "Stashed drafts" })).toHaveCount(0);
    await stash.click();
    // The popover schedules initial focus after mounting. Wait for it before
    // moving to Delete so its initial focus cannot overtake this keyboard step.
    await expect(restores.first()).toBeFocused();
    await deletes.first().focus();
    await expect(deletes.first()).toBeFocused();
    await deletes.first().press("Enter");
    await expect(restores).toHaveCount(2);
    await expect(editor(page)).toContainText("Compare keyboard navigation and touch targets");
    await page.keyboard.press("Escape");
    await expect(stash).toBeFocused();
    await page.getByTestId("chat-image-upload-remove").click();
    await expect(page.getByTestId("chat-image-upload-preview")).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    // A pending new tab is one removable token above the input: the chat has
    // no page strip, as the Browser view and the pane's tab picker list the tabs.
    await page.goto(`${fixture}&newtab=1&queue=0&theme=${theme}${width >= 1024 ? "&placement=header" : ""}`);
    const token = page.getByTestId("composer-new-tab-token");
    await expect(token).toHaveText("New tab for the next message");
    await expect(page.getByTestId("browser-session-page-strip")).toHaveCount(0);
    const cancelNewTab = token.getByRole("button", { name: "Cancel new tab" });
    if (width < 640) expect((await cancelNewTab.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect((await token.boundingBox())!.y + (await token.boundingBox())!.height)
      .toBeLessThanOrEqual((await editor(page).boundingBox())!.y);
    await cancelNewTab.focus();
    await expect(cancelNewTab).toBeInViewport();
    await cancelNewTab.press("Enter");
    await expect(page.getByTestId("review-new-tab-pending")).toHaveText("false");
    await expect(token).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(errors).toEqual([]);
  });
}

for (const width of [390, 1280]) for (const theme of ["light", "dark"]) {
  test(`the Browser view tab names its active page and shows when Octo uses the browser in ${theme} at ${width}px`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    for (const [path, body] of Object.entries(RUN_STOP_FIXTURE_STUBS)) {
      await page.route(`**${path}*`, route => route.fulfill({ contentType: "application/javascript", body }));
    }
    await page.setViewportSize({ width, height: 700 });
    const view = `/tests/fixtures/conversation-view-tabs/index.html?theme=${theme}&page=${encodeURIComponent("Results for Belém Tower")}${width >= 1024 ? "&placement=header" : ""}`;
    await page.goto(`${view}&agent=1`);
    const browser = page.getByTestId("conversation-subtab-browser");
    await expect(browser).toHaveAccessibleName("Browser, Octo is using the browser");
    await expect(browser).toHaveAccessibleDescription("Browser · Results for Belém Tower");
    await expect(browser).toHaveAttribute("title", "Browser · Results for Belém Tower");
    const dot = page.getByTestId("conversation-subtab-browser-busy");
    await expect(dot).toBeVisible();
    const tab = (await browser.boundingBox())!;
    const marker = (await dot.boundingBox())!;
    expect(marker.x).toBeGreaterThanOrEqual(tab.x);
    expect(marker.x + marker.width).toBeLessThanOrEqual(tab.x + tab.width);
    await browser.focus();
    await browser.press("ArrowLeft");
    await expect(page.getByTestId("conversation-subtab-chat")).toBeFocused();
    await page.goto(view);
    await expect(page.getByTestId("conversation-subtab-browser")).toHaveAccessibleName("Browser");
    await expect(dot).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(errors).toEqual([]);
  });
}

for (const width of [320, 390]) for (const theme of ["light", "dark"]) for (const fontSize of [24, 32]) {
  test(`composer preserves a readable draft with ${fontSize}px root text in ${theme} at ${width}px`, async ({ page }) => {
    // Keep a single line at normal scale. A wrapped draft already gets its
    // own row before larger controls make that layout mandatory.
    const draft = "See images";
    const { errors } = await openFixture(page, { width, theme, count: 3, attachments: 4, draft });
    const input = editor(page);
    const originalInput = (await input.boundingBox())!;
    const originalLeading = (await page.getByTestId("chat-composer-leading-controls").boundingBox())!;
    const originalTrailing = (await page.getByTestId("chat-composer-trailing-controls").boundingBox())!;
    expect(originalLeading.x + originalLeading.width).toBeLessThanOrEqual(originalInput.x);
    expect(originalTrailing.x).toBeGreaterThanOrEqual(originalInput.x + originalInput.width);
    await input.focus();
    const retainedInput = (await input.elementHandle())!;
    await page.evaluate(size => { document.documentElement.style.fontSize = `${size}px`; }, fontSize);
    await expect(input).toBeFocused();
    await expect(input).toHaveText(draft);
    const row = (await page.getByTestId("chat-composer-text-row").boundingBox())!;
    const text = (await input.boundingBox())!;
    // Enlarged controls must yield their own row rather than squeezing the
    // draft into a few characters per line. Keep room for actual writing.
    expect(text.width).toBeGreaterThanOrEqual(row.width * 0.8);
    expect(text.width).toBeGreaterThanOrEqual(160);
    const metadata = page.locator('.chat-composer-attachment-metadata').first();
    expect((await metadata.boundingBox())!.width).toBeGreaterThanOrEqual(160);
    for (const name of ["Chat", "Browser"]) {
      // Overflowing tabs can scroll horizontally at extreme rem sizes; the
      // attachment tray must not push their whole row above the screen.
      const tab = (await page.getByRole("tab", { name, exact: true }).boundingBox())!;
      expect(tab.y).toBeGreaterThanOrEqual(0);
      expect(tab.y + tab.height).toBeLessThanOrEqual(900);
    }
    for (const id of ["chat-composer-leading-controls", "chat-composer-trailing-controls"]) {
      const controls = page.getByTestId(id);
      const bounds = (await controls.boundingBox())!;
      expect(bounds.y).toBeGreaterThanOrEqual(text.y + text.height);
      for (const button of await controls.getByRole("button").all()) {
        await expect(button).toBeInViewport({ ratio: 1 });
      }
    }
    for (const name of ["Browser", "Chat"]) {
      await page.getByRole("tab", { name, exact: true }).click();
      await expect(input).toHaveText(draft);
      await expect(page.getByTestId("chat-image-upload-remove")).toHaveCount(4);
    }
    expect(await retainedInput.evaluate(node => node.isConnected)).toBe(true);
    await page.getByTestId("chat-image-upload-remove").last().click();
    await expect(page.getByTestId("chat-image-upload-remove")).toHaveCount(3);
    await expect(input).toHaveText(draft);
    await page.evaluate(() => { document.documentElement.style.fontSize = "16px"; });
    expect((await input.boundingBox())!.width).toBeCloseTo(originalInput.width, 0);
    expect(await retainedInput.evaluate(node => node.isConnected)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(errors).toEqual([]);
  });
}

for (const expanded of [false, true]) {
  test(`landscape composer keeps the typed line visible in 29px of usable space (${expanded ? "expanded" : "inline"})`, async ({ page }) => {
    const { cdp, errors } = await openFixture(page, { width: 812, count: 0 });
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
    await page.setViewportSize({ width: 812, height: 311 });
    const input = editor(page);
    const header = page.locator("main > header");
    await input.focus();
    await page.keyboard.insertText("First line");
    await input.press("Shift+Enter");
    await page.keyboard.insertText("Keep this");
    await expect(input).toContainText("Keep this");
    if (expanded) {
      await page.evaluate(() => { document.documentElement.style.fontSize = "32px"; });
      await page.getByTestId("composer-action-menu-trigger").click();
      await page.getByRole("button", { name: "Expand draft", exact: true }).click();
      await expect(input).toBeFocused();
    }
    // Mirror the workspace's keyboard flag while Safari keeps the layout
    // viewport full size. The fixture has a header and an open Browser tab.
    await page.evaluate(topInset => {
      const workspace = document.querySelector("main")!;
      const height = 29 + topInset;
      workspace.style.setProperty("--instafy-safe-area-inset-top", `${topInset}px`);
      workspace.dataset.shortKeyboard = "true";
      workspace.style.height = `${height}px`;
      workspace.style.setProperty("--studio-vh", `${height}px`);
      Object.defineProperty(visualViewport!, "height", { configurable: true, value: height });
      visualViewport!.dispatchEvent(new Event("resize"));
    }, expanded ? 20 : 0);
    await expect(header).toBeHidden();
    await page.keyboard.insertText("3");
    await expect(input).toContainText("Keep this3");
    await expect.poll(() => input.evaluate(node => {
      const text = node.querySelectorAll("[data-lexical-text]");
      const range = document.createRange();
      range.selectNodeContents(text[text.length - 1]);
      const line = range.getBoundingClientRect();
      const form = node.closest("form")!.getBoundingClientRect();
      return line.height > 0 && form.top >= visualViewport!.height - 29 && line.top >= form.top &&
        line.bottom <= Math.min(visualViewport!.height, form.bottom) &&
        node.contains(document.elementFromPoint(line.left + 1, line.top + line.height / 2));
    })).toBe(true);
    await expect(input).toBeFocused();
    const action = expanded ? page.getByRole("button", { name: "Collapse draft" }) : page.getByTestId("conversation-subtab-browser");
    await action.focus();
    await expect(action).toBeFocused();
    await expect(header).toBeHidden();
    await page.evaluate(() => {
      const workspace = document.querySelector("main")!;
      delete workspace.dataset.shortKeyboard;
      workspace.style.removeProperty("height");
      workspace.style.removeProperty("--studio-vh");
      workspace.style.removeProperty("--instafy-safe-area-inset-top");
      Reflect.deleteProperty(visualViewport!, "height");
      visualViewport!.dispatchEvent(new Event("resize"));
    });
    await expect(header).toBeVisible();
    await expect.poll(() => input.evaluate(node => node.clientHeight)).toBeGreaterThanOrEqual(20);
    await expect(input).toContainText("First line");
    await expect(input).toContainText("Keep this3");
    expect(errors).toEqual([]);
  });
}

for (const fontSize of [24, 32]) for (const theme of ["light", "dark"]) {
  test(`short composer keeps enlarged fields and view controls reachable with ${fontSize}px root text in ${theme}`, async ({ page }) => {
    const draft = "Keep this draft when the keyboard opens";
    const { errors } = await openFixture(page, { width: 320, theme, stash: true, attachments: 4, draft });
    await page.evaluate(size => { document.documentElement.style.fontSize = `${size}px`; }, fontSize);
    const input = editor(page);
    const retainedInput = (await input.elementHandle())!;
    await input.focus();
    await page.setViewportSize({ width: 320, height: 320 });
    const form = page.locator("form");
    await expect(input).toBeFocused();
    await expect.poll(async () => {
      const field = (await input.boundingBox())!;
      return field.y >= 0 && field.y + field.height <= 320;
    }).toBe(true);
    // At 150% the whole writing row fits. At 200% coarse targets make that
    // row taller than this viewport; preserve the field and scroll to Send.
    if (fontSize === 24) await expect(page.getByTestId("chat-send-button")).toBeInViewport({ ratio: 1 });
    const bounds = (await form.boundingBox())!;
    expect(bounds.y).toBeGreaterThanOrEqual(0);
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(320);
    expect(await form.evaluate(node => node.scrollHeight > node.clientHeight)).toBe(true);

    // The editor stays focused, but a person can still scroll away from it to
    // change views. Revealing focus on every scroll would trap this toolbar.
    // Wheel over the composer itself: the form's transparent reading gutters
    // pass pointer input through to the transcript behind it.
    const surface = page.getByTestId("chat-composer-surface");
    const surfaceBounds = (await surface.boundingBox())!;
    await surface.hover({ position: { x: 4, y: bounds.y + bounds.height / 2 - surfaceBounds.y } });
    await page.mouse.wheel(0, -1200);
    await expect.poll(() => form.evaluate(node => node.scrollTop)).toBe(0);
    for (const name of ["Browser", "Chat"]) {
      const tab = page.getByRole("tab", { name, exact: true });
      await expect(tab).toBeInViewport({ ratio: 1 });
      await tab.click();
      await expect(tab).toHaveAttribute("aria-selected", "true");
      await expect(input).toHaveText(draft);
      await expect(page.getByTestId("chat-image-upload-remove")).toHaveCount(4);
    }
    await trigger(page).focus();
    await trigger(page).press("Enter");
    await expect(page.getByRole("dialog", { name: "Queued messages", exact: true })).toBeInViewport();
    await expect(page.getByTestId("chat-send-queue-reorder").first()).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Queued messages", exact: true })).toHaveCount(0);
    const send = page.getByTestId("chat-send-button");
    await send.focus();
    await expect(send).toBeInViewport({ ratio: 1 });
    await page.setViewportSize({ width: 320, height: 900 });
    await expect.poll(() => form.evaluate(node => node.scrollTop)).toBe(0);
    expect(await retainedInput.evaluate(node => node.isConnected)).toBe(true);
    await expect(input).toHaveText(draft);
    expect(errors).toEqual([]);
  });
}

for (const fontSize of [16, 32]) for (const theme of ["light", "dark"]) {
  test(`attachment tray follows a short visual viewport without clipping targets with ${fontSize}px root text in ${theme}`, async ({ page }) => {
    const draft = "Keep this draft while the keyboard opens";
    const { errors } = await openFixture(page, { width: 320, theme, count: 0, attachments: 4, draft });
    await page.evaluate(size => { document.documentElement.style.fontSize = `${size}px`; }, fontSize);
    const input = editor(page);
    await input.focus();
    // Keep the layout viewport unchanged to cover visual-only keyboard
    // resize. This proves the tray cap, not native keyboard lifecycle.
    await page.evaluate(() => {
      Object.defineProperty(window.visualViewport!, "height", { configurable: true, value: 300 });
      window.visualViewport!.dispatchEvent(new Event("resize"));
    });
    const list = page.getByTestId("chat-image-upload-list");
    await expect.poll(async () => (await list.boundingBox())!.height).toBe(Math.max(4 * fontSize, 75));
    await expect(input).toBeFocused();
    const preview = page.getByTestId("chat-image-upload-preview-item-3");
    const remove = page.getByTestId("chat-image-upload-remove").last();
    for (const action of [preview, remove]) {
      await action.focus();
      await expect(action).toBeInViewport({ ratio: 1 });
    }
    await remove.press("Enter");
    await expect(page.getByTestId("chat-image-upload-remove")).toHaveCount(3);
    await expect(input).toHaveText(draft);
    expect(errors).toEqual([]);
  });
}

for (const width of [320, 390]) for (const theme of ["light", "dark"]) {
  test(`queue actions remain reachable with enlarged text in ${theme} at ${width}px`, async ({ page }) => {
    const draft = "Keep my unfinished draft";
    const { errors } = await openFixture(page, { width, theme, draft });
    // Exercise browser text/rem resizing; native OS font scaling has a
    // separate device runbook because it does not resize every rem control.
    await page.evaluate(() => { document.documentElement.style.fontSize = "24px"; });
    await trigger(page).click();
    const row = page.getByTestId("chat-send-queue-item").first();
    const bubble = (await row.boundingBox())!;
    const controls = row.getByRole("button");
    await expect(controls).toHaveCount(4);
    for (const button of await controls.all()) {
      const bounds = (await button.boundingBox())!;
      expect(bounds.x).toBeGreaterThanOrEqual(bubble.x);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(bubble.x + bubble.width);
      await button.scrollIntoViewIfNeeded();
      await expect(button).toBeInViewport({ ratio: 1 });
    }
    // A pointer user can reach Remove without horizontal scrolling or a
    // forced click, and removing one queued item must preserve the draft.
    await row.getByTestId("chat-send-queue-remove").click();
    await expect.poll(() => order(page)).toEqual(["queue-2", "queue-3"]);
    await expect(editor(page)).toHaveText(draft);
    await page.keyboard.press("Escape");
    await expect(trigger(page)).toBeFocused();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(errors).toEqual([]);
  });
}

for (const width of [390, 1280]) for (const theme of ["light", "dark"]) {
  test(`joined queue preserves draft, order and actions in ${theme} at ${width}px`, async ({ page }) => {
    const { errors } = await openFixture(page, { width, theme });
    const surface = page.getByTestId("chat-composer-surface");
    const toolbar = page.getByTestId("chat-composer-joined-toolbar");
    await expect(surface.getByTestId("chat-send-queue-agent-summary")).toBeVisible();
    await expect(toolbar).toBeVisible();
    if (width < 640) {
      await expect(toolbar.getByRole("tab", { name: "Chat", exact: true })).toBeVisible();
      await expect(toolbar.getByRole("tab", { name: "Browser", exact: true })).toBeVisible();
    } else await expect(toolbar.getByRole("tab")).toHaveCount(0);
    await expect(page.getByTestId("chat-send-queue-list")).toHaveCount(0);
    const collapsedBounds = (await surface.boundingBox())!;
    await trigger(page).click();
    await expect(page.getByTestId("chat-send-queue-item")).toHaveCount(3);
    const expandedBounds = (await surface.boundingBox())!;
    expect(expandedBounds.y).toBeCloseTo(collapsedBounds.y, 0);
    const popover = page.getByTestId("chat-saved-message-popover");
    const popoverBounds = (await popover.boundingBox())!;
    expect(popoverBounds.y + popoverBounds.height).toBeLessThanOrEqual(collapsedBounds.y + 8);
    expect(popoverBounds.x).toBeGreaterThanOrEqual(0);
    expect(popoverBounds.x + popoverBounds.width).toBeLessThanOrEqual(width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    // The production hook must refuse to replace an unrelated in-progress draft.
    await page.keyboard.press("Escape");
    await editor(page).fill("Keep my unfinished draft");
    await trigger(page).click();
    await page.getByTestId("chat-send-queue-steer").nth(1).click();
    await expect(editor(page)).toHaveText("Keep my unfinished draft");
    await expect.poll(() => order(page)).toEqual(originalOrder);
    await expect(page.getByTestId("queue-status")).toBeVisible();

    // Cancel restores the same entry at the same position.
    await editor(page).press("ControlOrMeta+A");
    await editor(page).press("Backspace");
    await expect(editor(page)).toHaveText("");
    await trigger(page).click();
    await page.getByTestId("chat-send-queue-steer").nth(1).click();
    await expect(editor(page)).toContainText("Then check keyboard accessibility");
    await expect.poll(() => order(page)).toEqual(["queue-1", "queue-3"]);
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect.poll(() => order(page)).toEqual(originalOrder);
    await expect(editor(page)).toHaveText("");

    // Save updates content in place; it must not move the second item to the end.
    await trigger(page).click();
    await page.getByTestId("chat-send-queue-steer").nth(1).click();
    await expect(editor(page)).toContainText("Then check keyboard accessibility");
    // Exercise the editor's keyboard selection pipeline, rather than replacing
    // its contentEditable DOM behind Lexical's selection state with fill().
    await editor(page).press("ControlOrMeta+A");
    await editor(page).press("Backspace");
    await page.keyboard.insertText("Updated second message");
    await expect(editor(page)).toHaveText("Updated second message");
    await page.getByRole("button", { name: "Save queue", exact: true }).click();
    await expect.poll(() => order(page)).toEqual(originalOrder);
    await expect(page.getByTestId("queue-messages")).toContainText("Updated second message");
    await expect(editor(page)).toHaveText("");

    await trigger(page).click();
    await page.getByTestId("chat-send-queue-send-now").nth(1).click();
    await expect(page.getByTestId("sent-messages")).toHaveText('["Updated second message"]');
    await expect.poll(() => order(page)).toEqual(["queue-1", "queue-3"]);
    await page.getByTestId("chat-send-queue-remove").first().click();
    await expect.poll(() => order(page)).toEqual(["queue-3"]);
    await expect(page.getByTestId("chat-send-queue-reorder")).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}

test("queue bubbles keep six long messages scrollable and keyboard reordering reachable", async ({ page }) => {
  const { errors } = await openFixture(page, { width: 390, count: 6 });
  await trigger(page).click();
  await expect(page.getByTestId("chat-send-queue-item")).toHaveCount(6);
  const startKeyboardDrag = async (index: number) => {
    const grip = page.getByTestId("chat-send-queue-reorder").nth(index);
    await grip.focus();
    await expect(grip).toBeInViewport();
    await page.keyboard.press("Space");
    await expect(page.getByTestId("chat-send-queue-drag-overlay")).toBeVisible();
    // dnd-kit defers its keyboard listener to the next task so the pickup key
    // cannot also drop. Complete that task before sending another key.
    await page.evaluate(() => new Promise<void>(resolve => window.setTimeout(resolve, 0)));
  };
  await startKeyboardDrag(0);
  await page.keyboard.press("ArrowDown");
  // Verify the rendered destination before committing the drop.
  await expect(page.getByRole("status").filter({ hasText: "Queued message will move to position 2 of 6." })).toHaveCount(1);
  await page.keyboard.press("Space");
  await expect.poll(() => order(page)).toEqual(["queue-2", "queue-1", "queue-3", "queue-4", "queue-5", "queue-6"]);
  await expect(page.getByTestId("chat-send-queue-drag-overlay")).toHaveCount(0);

  // Focusing the final row scrolls the bubble list. Reordering upward must use
  // the new scrolled coordinates, and Escape must leave that order intact.
  await startKeyboardDrag(5);
  await page.keyboard.press("ArrowUp");
  await expect(page.getByRole("status").filter({ hasText: "Queued message will move to position 5 of 6." })).toHaveCount(1);
  await page.keyboard.press("Space");
  const reordered = ["queue-2", "queue-1", "queue-3", "queue-4", "queue-6", "queue-5"];
  await expect.poll(() => order(page)).toEqual(reordered);
  await expect(page.getByTestId("chat-send-queue-drag-overlay")).toHaveCount(0);
  await startKeyboardDrag(4);
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("status").filter({ hasText: "Queued message will move to position 6 of 6." })).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("chat-send-queue-drag-overlay")).toHaveCount(0);
  await expect.poll(() => order(page)).toEqual(reordered);
  await expect(page.getByTestId("chat-send-queue-list")).toBeVisible();
  const lastRemove = page.getByTestId("chat-send-queue-remove").last();
  await lastRemove.focus();
  await expect(lastRemove).toBeInViewport();
  await lastRemove.press("Enter");
  await expect.poll(() => order(page)).toEqual(["queue-2", "queue-1", "queue-3", "queue-4", "queue-6"]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("chat-send-queue-list")).toHaveCount(0);
  expect(errors).toEqual([]);
});

for (const touch of [false, true]) {
  test(`queue drag handle preserves ${touch ? "touch" : "mouse"} reordering in the bubble layout`, async ({ page }) => {
    const { errors, cdp } = await openFixture(page, { width: touch ? 390 : 1280 });
    await trigger(page).click();
    const first = (await page.getByTestId("chat-send-queue-reorder").first().boundingBox())!;
    const second = (await page.getByTestId("chat-send-queue-reorder").nth(1).boundingBox())!;
    const start = { x: first.x + first.width / 2, y: first.y + first.height / 2 };
    const end = { x: second.x + second.width / 2, y: second.y + second.height / 2 };
    if (touch) {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [start] });
      await page.waitForTimeout(250); // Existing TouchSensor long-press threshold is 200 ms.
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [end] });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    } else {
      await page.mouse.move(start.x, start.y);
      await page.mouse.down();
      await page.mouse.move(end.x, end.y, { steps: 10 });
      await page.mouse.up();
    }
    await expect.poll(() => order(page)).toEqual(["queue-2", "queue-1", "queue-3"]);
    await expect(page.getByTestId("chat-send-queue-list")).toBeVisible();
    expect(errors).toEqual([]);
  });
}

test("read-only queue keeps the bubble list visible while disabling mutations", async ({ page }) => {
  const { errors } = await openFixture(page, { width: 390, readonly: true });
  await trigger(page).click();
  for (const name of ["chat-send-queue-steer", "chat-send-queue-remove", "chat-send-queue-send-now", "chat-send-queue-reorder"]) {
    for (const button of await page.getByTestId(name).all()) await expect(button).toBeDisabled();
  }
  await expect.poll(() => order(page)).toEqual(originalOrder);
  expect(errors).toEqual([]);
});

for (const theme of ["light", "dark"]) for (const fontSize of [16, 20, 24, 32]) {
  test(`joined toolbar fits stashed drafts and queue controls at 320px in ${theme} with ${fontSize}px text`, async ({ page }) => {
    const { errors } = await openFixture(page, { width: 320, stash: true, theme });
    // Exercise wider system-font metrics / increased text size without shrinking
    // the labels or their touch targets to make them fit.
    await page.addStyleTag({ content: `html { font-size: ${fontSize}px; }` });
    const toolbar = page.getByTestId("chat-composer-joined-toolbar");
    const stash = page.getByTestId("chat-message-stashes-summary");
    await expect(stash).toBeInViewport();
    await expect(trigger(page)).toBeInViewport();
    const toolbarBounds = (await toolbar.boundingBox())!;
    expect(toolbarBounds.x + toolbarBounds.width).toBeLessThanOrEqual(320);
    const viewport = toolbar.getByTestId("conversation-resource-tabs").locator(".overflow-x-auto");
    const tabs = ["Chat", "Browser"].map(name => toolbar.getByRole("tab", { name, exact: true }));
    for (const tab of tabs) {
      await expect(tab).toBeVisible();
      // Full labels remain visible, including at 200% root/rem sizing; a
      // horizontally clipped tab still satisfies Playwright's visibility.
      expect(await tab.locator(".truncate").evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    }
    await expect.poll(async () => {
      const viewBounds = (await viewport.boundingBox())!;
      return (await Promise.all(tabs.map(async tab => {
        const bounds = (await tab.boundingBox())!;
        return bounds.x >= viewBounds.x - 1 && bounds.x + bounds.width <= viewBounds.x + viewBounds.width + 1;
      }))).every(Boolean);
    }).toBe(true);
    await expect(toolbar.getByRole("button", { name: /Scroll views/ })).toHaveCount(0);
    const viewsBounds = (await toolbar.getByTestId("conversation-subtabs").boundingBox())!;
    const controlsBounds = (await page.getByTestId("chat-saved-message-controls").boundingBox())!;
    expect(controlsBounds.y >= viewsBounds.y + viewsBounds.height || controlsBounds.x >= viewsBounds.x + viewsBounds.width).toBe(true);
    for (const button of [stash, trigger(page), ...tabs]) {
      const bounds = (await button.boundingBox())!;
      expect(bounds.width).toBeGreaterThanOrEqual(44);
      expect(bounds.height).toBeGreaterThanOrEqual(44);
    }
    const browser = toolbar.getByRole("tab", { name: "Browser", exact: true });
    await browser.focus();
    await browser.press("Enter");
    await expect(browser).toHaveAttribute("aria-selected", "true");
    await browser.press("Home");
    await expect(tabs[0]).toBeFocused();
    await tabs[0].press("ArrowRight");
    await expect(browser).toBeFocused();
    await expect(browser).toHaveAttribute("aria-selected", "true");
    await trigger(page).click();
    await expect(page.getByRole("dialog", { name: "Queued messages" })).toBeVisible();
    await stash.click();
    await expect(page.getByRole("dialog", { name: "Stashed drafts" })).toBeVisible();
    await expect(page.getByRole("dialog", { name: "Queued messages" })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(errors).toEqual([]);
  });
}

test("joined toolbar hides an empty queue while keeping the mobile views and editor", async ({ page }) => {
  const { errors } = await openFixture(page, { width: 320, count: 0 });
  await expect(editor(page)).toBeVisible();
  await expect(trigger(page)).toHaveCount(0);
  await expect(page.getByTestId("chat-composer-joined-toolbar").getByRole("tab", { name: "Chat", exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

for (const width of [390, 1280]) {
  test(`editing a queued message saves in place with the ${width < 640 ? "mobile primary control" : "desktop Enter key"}`, async ({ page }) => {
    const { errors } = await openFixture(page, { width });
    await trigger(page).click();
    await page.getByTestId("chat-send-queue-steer").nth(1).click();
    await expect(editor(page)).toContainText("Then check keyboard accessibility");
    await editor(page).press("ControlOrMeta+A");
    await editor(page).press("Backspace");
    await expect(page.getByTestId("chat-send-button")).toHaveAccessibleName("Save queued message");
    await expect(page.getByTestId("chat-send-button")).toBeDisabled();
    await page.keyboard.insertText("Revised queued instruction");
    await expect(page.getByTestId("chat-send-button")).toHaveAccessibleName("Save queued message");
    if (width < 640) await page.getByTestId("chat-send-button").click();
    else await editor(page).press("Enter");
    await expect.poll(() => order(page)).toEqual(originalOrder);
    await expect(page.getByTestId("queue-messages")).toContainText("Revised queued instruction");
    await expect(page.getByTestId("sent-messages")).toHaveText("[]");
    await expect(editor(page)).toHaveText("");
    expect(errors).toEqual([]);
  });
}

test("sending a queued message leaves an identical draft alone, but sending its edit clears the editor", async ({ page }) => {
  const { errors } = await openFixture(page, { width: 390 });
  const first = "Compare the pricing and export options on the websites we opened.";
  await editor(page).click();
  await page.keyboard.insertText(first);
  await trigger(page).click();
  await page.getByTestId("chat-send-queue-send-now").first().click();
  await expect(page.getByTestId("sent-messages")).toContainText(first);
  await expect(editor(page)).toHaveText(first);
  await editor(page).click();
  await editor(page).press("ControlOrMeta+A");
  await editor(page).press("Backspace");
  await trigger(page).click();
  await page.getByTestId("chat-send-queue-steer").first().click();
  await expect(editor(page)).toContainText("Then check keyboard accessibility");
  await page.getByRole("button", { name: "Send now", exact: true }).click();
  await expect(page.getByTestId("sent-messages")).toContainText("Then check keyboard accessibility");
  await expect(editor(page)).toHaveText("");
  expect(errors).toEqual([]);
});
