import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";

// Run against the isolated fixture server, never a signed-in live application.
const origin = process.env.AUTOMATION_REVIEW_ORIGIN ?? "http://127.0.0.1:5238";
assert.match(origin, /^http:\/\/(127\.0\.0\.1|localhost):\d+$/);
const browser = await chromium.launch();
let checks = 0;
const errors = [];
async function load(page, params = {}) {
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/*", route => {
    const target = new URL(route.request().url());
    if (target.origin !== origin) return route.abort();
    return route.continue();
  });
  await page.goto(`${origin}/tests/fixtures/style-followups-automation/index.html?${new URLSearchParams(params)}`);
}
async function choose(page, action) {
  await page.getByRole("button", { name: "Automation actions", exact: true }).click();
  await page.getByRole("menuitem", { name: action, exact: true }).click();
}
async function open(page, { theme = "light", save = "success" } = {}) {
  await load(page, { theme, save });
  await choose(page, "Edit");
  await expect(page.getByRole("dialog", { name: "Automation editor", exact: true })).toBeVisible();
}
try {
  for (const [width, height, theme] of [[1440, 900, "light"], [1440, 900, "dark"], [390, 844, "light"], [390, 844, "dark"], [320, 568, "light"], [1440, 420, "dark"]]) {
    const page = await browser.newPage({ viewport: { width, height }, hasTouch: width < 640 });
    await open(page, { theme });
    const dialog = page.getByRole("dialog", { name: "Automation editor", exact: true });
    const bounds = await dialog.boundingBox();
    assert(bounds && bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= width + 1 && bounds.y + bounds.height <= height + 1);
    const save = page.getByTestId("automation-save-button");
    const saveBounds = await save.boundingBox();
    assert(saveBounds && saveBounds.y >= 0 && saveBounds.y + saveBounds.height <= height + 1);
    assert(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1));
    await page.getByText("Once", { exact: true }).click();
    await expect(page.getByTestId("automation-runat-input")).toBeVisible();
    await page.getByText("Interval", { exact: true }).click();
    await expect(page.getByTestId("automation-interval-input")).toHaveValue("4");
    await expect(page.getByTestId("automation-interval-hint")).toHaveCount(0);
    await page.getByTestId("automation-interval-input").fill("1");
    await expect(page.getByTestId("automation-interval-hint")).toContainText("24 runs a day");
    assert(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1));
    await page.getByTestId("automation-interval-input").fill("4");
    await page.getByText("Weekly", { exact: true }).click();
    await page.getByRole("button", { name: "Saturday", exact: true }).click();
    await expect(page.getByRole("button", { name: "Saturday", exact: true })).toHaveAttribute("aria-pressed", "true");
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Unfinished work", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Keep editing", exact: true }).click();
    await expect(page.getByRole("button", { name: "Saturday", exact: true })).toHaveAttribute("aria-pressed", "true");
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.getByRole("button", { name: "Discard and leave", exact: true }).click();
    await expect(dialog).not.toBeVisible();
    console.log(`PASS ${width}x${height} ${theme}: viewport, scrolling, schedules, dirty dismissal`);
    checks += 1;
    await page.close();
  }
  for (const width of [390, 1440]) {
    for (const mode of ["error", "pending"]) {
      const page = await browser.newPage({ viewport: { width, height: 844 }, hasTouch: width < 640 });
      await open(page, { save: mode });
      const dialog = page.getByRole("dialog", { name: "Automation editor", exact: true });
      await page.getByTestId("automation-name-input").fill("Preserve this draft");
      await page.getByTestId("automation-save-button").click();
      if (mode === "error") {
        await expect(page.getByTestId("status-toast")).toContainText("Could not save automation");
        await expect(page.getByTestId("automation-name-input")).toHaveValue("Preserve this draft");
        await expect(page.getByTestId("automation-save-button")).toBeEnabled();
      } else {
        await expect(page.getByTestId("automation-save-button")).toBeDisabled();
        await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeDisabled();
        await expect(dialog.getByRole("button", { name: "Close automation editor", exact: true })).toBeDisabled();
        await page.keyboard.press("Escape");
        await expect(dialog).toBeVisible();
        await page.evaluate(() => window.dispatchEvent(new Event("review:complete-save")));
        await expect(dialog).not.toBeVisible();
        await expect(page.getByTestId("automation-row-review-automation")).toContainText("Preserve this draft");
      }
      console.log(`PASS ${width}px ${mode}: draft/save safeguards`);
      checks += 1;
      await page.close();
    }
  }
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
  await open(page);
  await page.getByTestId("automation-prompt-input").focus();
  for (const height of [400, 220]) {
    await page.setViewportSize({ width: 390, height });
    const provider = page.getByTestId("automation-runtime-provider-input");
    if (!await provider.isVisible()) await page.getByTestId("automation-advanced-toggle").click();
    await provider.fill("fixture-only");
    await page.getByTestId("automation-save-button").scrollIntoViewIfNeeded();
    await page.getByTestId("automation-save-button").click();
    await expect(page.getByRole("dialog", { name: "Automation editor", exact: true })).not.toBeVisible();
    console.log(`PASS 390x${height}: short viewport footer remains reachable and save works`);
    checks += 1;
    if (height === 400) { await page.setViewportSize({ width: 390, height: 844 }); await open(page); }
  }
  await page.close();
  for (const [width, height, theme] of [[1440, 900, "light"], [1440, 900, "dark"], [390, 844, "light"], [320, 568, "dark"]]) {
    const deleting = await browser.newPage({ viewport: { width, height }, hasTouch: width < 640 });
    await load(deleting, { theme, run: "working" });
    const dialog = deleting.getByRole("dialog", { name: "Delete automation? Daily project review", exact: true });
    const row = deleting.getByTestId("automation-row-review-automation");
    await choose(deleting, "Delete");
    await expect(dialog).toBeVisible();
    const bounds = await dialog.boundingBox();
    assert(bounds && bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= width + 1 && bounds.y + bounds.height <= height + 1);
    // The safe choice has the focus, and Escape is that choice.
    await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
    await deleting.keyboard.press("Escape");
    await expect(dialog).not.toBeVisible();
    await expect(row).toBeVisible();
    await choose(deleting, "Delete");
    await expect(deleting.getByTestId("automation-delete-stop-run")).toBeChecked();
    await expect(dialog).toHaveAccessibleDescription(/^It won't run again\. .*Also stop the run in progress/);
    await deleting.evaluate(() => window.addEventListener("review:stop", event => { window.stopped = event.detail; }));
    await dialog.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(row).toHaveCount(0);
    await expect(deleting.getByTestId("status-toast")).toHaveCount(0);
    assert.deepEqual(await deleting.evaluate(() => window.stopped), {
      conversationId: "review-thread", jobIds: ["00000000-0000-4000-8000-000000000001"],
    });
    console.log(`PASS ${width}x${height} ${theme}: delete asks first and stops the run in progress`);
    checks += 1;
    await deleting.close();
  }
  const goesOn = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
  await load(goesOn, { run: "working", stop: "error" });
  await choose(goesOn, "Delete");
  await goesOn.getByTestId("automation-delete-dialog-confirm").click();
  await expect(goesOn.getByTestId("status-toast")).toContainText("Automation deleted, but its run is still going.");
  console.log("PASS a run that can't be stopped is named");
  checks += 1;
  await goesOn.close();
  for (const [width, height, theme] of [[1440, 900, "light"], [320, 568, "dark"]]) {
    const unread = await browser.newPage({ viewport: { width, height }, hasTouch: width < 640 });
    await load(unread, { theme, run: "working", history: "silent" });
    await choose(unread, "Delete");
    const confirm = unread.getByTestId("automation-delete-dialog-confirm");
    await expect(confirm).toBeDisabled();
    await expect(unread.getByTestId("automation-delete-run-check")).toHaveText("Checking for a run in progress…");
    await expect(confirm).toBeEnabled({ timeout: 8_000 });
    await expect(unread.getByTestId("automation-delete-run-check")).toContainText("Couldn't check whether a run is in progress.");
    if (process.env.AUTOMATION_REVIEW_SHOTS) {
      await unread.screenshot({ path: `${process.env.AUTOMATION_REVIEW_SHOTS}/delete-unread-${width}-${theme}.png` });
    }
    await confirm.click();
    await expect(unread.getByTestId("automation-row-review-automation")).toHaveCount(0);
    console.log(`PASS ${width}x${height} ${theme}: delete doesn't wait for a read that hangs`);
    checks += 1;
    await unread.close();
  }
  const starting = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await load(starting, { run: "starting" });
  const startingRow = starting.getByTestId("automation-row-review-automation");
  await expect(startingRow).toContainText("Starting a run…");
  await expect(startingRow).toContainText("Turn running", { timeout: 15_000 });
  await expect(startingRow).not.toContainText("Starting a run…");
  console.log("PASS a run that starts shows up without a reload");
  checks += 1;
  await starting.close();
  const finished = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
  await load(finished, { run: "finished" });
  await finished.getByRole("button", { name: "Automation actions", exact: true }).click();
  await expect(finished.getByRole("menuitem")).toHaveText(["Run now", "Edit", "Open thread", "Delete"]);
  await finished.getByRole("menuitem", { name: "Edit", exact: true }).click();
  await finished.evaluate(() => window.addEventListener("review:save", event => { window.saved = event.detail; }));
  await finished.getByTestId("automation-name-input").fill("Review before the release");
  await finished.getByTestId("automation-save-button").click();
  const finishedRow = finished.getByTestId("automation-row-review-automation");
  await expect(finishedRow).toContainText("Review before the release");
  await expect(finishedRow).toContainText("One-time schedule finished");
  const saved = await finished.evaluate(() => window.saved);
  assert.equal(saved.name, "Review before the release");
  assert(!("status" in saved) && !("runAt" in saved), "An edit of the name must not schedule another run");
  console.log("PASS a finished one-time automation can be renamed and has no Resume");
  checks += 1;
  await choose(finished, "Edit");
  await expect(finished.getByTestId("automation-enabled-checkbox")).not.toBeChecked();
  await finished.getByTestId("automation-runat-input").fill("2099-01-06T09:00");
  await expect(finished.getByTestId("automation-enabled-checkbox")).toBeChecked();
  await finished.getByTestId("automation-save-button").click();
  await expect(finishedRow).toContainText("Schedule active");
  console.log("PASS a new time turns it back on");
  checks += 1;
  await finished.close();
  assert.deepEqual(errors, [], "Unexpected browser errors");
  console.log(`${checks} responsive/editor flows passed`);
} finally {
  await browser.close();
}
