import { expect, test, type Page } from "@playwright/test";
import { RUN_STOP_FIXTURE_STUBS } from "../../fixtures/run-stop-control/dataStubs";

const FIXTURE = "/tests/fixtures/run-stop-control/index.html";
const OCTO_JOB = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SCRIBE_JOB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const REVIEW_PROMPT = "@engineering-reviewer What would you improve? (Versions 4e7a81d2f694 → 31dd283c4d5c)";

function agentTag(page: Page) {
  return page.getByTestId("chat-input").getByRole("button", { name: /^Options for @/ });
}

function agentOptions(page: Page) {
  return page.getByRole("dialog", { name: "Agent options" });
}

async function closeAgentOptions(page: Page) {
  await agentOptions(page).getByRole("button", { name: "Close agent options" }).click();
  await expect(agentOptions(page)).toHaveCount(0);
}

async function addAgent(page: Page, mobile: boolean) {
  const trigger = page.getByRole("button", { name: "Open composer actions" });
  if (mobile) await trigger.tap(); else await trigger.click();
  const menu = page.getByTestId("composer-action-menu");
  const add = menu.getByRole("button", { name: "Add agent" });
  await expect(add).toBeInViewport({ ratio: 1 });
  if (mobile) {
    expect((await add.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await add.tap();
  } else await add.click();
  await expect(menu).toBeHidden();
}

async function draftFromMessage(page: Page, name: string) {
  await page.getByRole("button", { name: "Message actions" }).click();
  const menu = page.getByRole("dialog", { name: "Message actions" });
  const action = menu.getByRole("button", { name, exact: true });
  await expect(action).toBeInViewport({ ratio: 1 });
  await action.click();
  await expect(menu).toBeHidden();
  await expect(page.getByTestId("sent-messages")).toHaveText("[]");
}

async function openFixture(page: Page, scenario = "thinking", withArtifact = false) {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("response", response => { if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`); });
  for (const [path, body] of Object.entries(RUN_STOP_FIXTURE_STUBS)) {
    await page.route(`**${path}*`, route => route.fulfill({ contentType: "application/javascript", body }));
  }
  if (["review", "feedback", "ordinary", "solo"].includes(scenario)) {
    const feedback = scenario === "feedback";
    const mode = feedback ? "&feedback" : scenario === "solo" ? "&solo" : "";
    await page.goto(`${FIXTURE}?navigation=compact&review${mode}${withArtifact ? "&artifact" : ""}`);
    await expect(page.getByTestId("chat-input")).toBeVisible();
    await expect(page.getByTestId("agent-route-preview")).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^(Add agent|Ask .*…|Draft with feedback)/ })).toHaveCount(0);
    if (scenario === "ordinary" || scenario === "solo") return errors;
    await draftFromMessage(page, feedback ? "Draft with feedback…" : "Ask @engineering-reviewer for feedback…");
    await expect(agentTag(page)).toHaveAttribute("aria-haspopup", "dialog");
    await expect(agentTag(page)).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByTestId("agent-route-preview")).toHaveCount(0);
    await expect(agentOptions(page)).toHaveCount(0);
    return errors;
  }
  await page.goto(FIXTURE);
  await expect(page.getByRole("heading", { name: "Run Stop playground" }), errors.join("; ")).toBeVisible();
  if (scenario !== "thinking") await page.getByRole("combobox", { name: "Scenario" }).selectOption(scenario);
  return errors;
}

async function appendLine(page: Page, text: string) {
  const input = page.getByTestId("chat-input");
  await input.focus();
  await input.evaluate(node => {
    const selection = document.getSelection()!;
    selection.selectAllChildren(node);
    selection.collapseToEnd();
  });
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.type(text);
}

test("Escape after clicking + returns typing to the end of the draft", async ({ page }) => {
  const errors = await openFixture(page, "ordinary");
  const input = page.getByTestId("chat-input");
  await input.fill("Keep");
  await page.getByRole("button", { name: "Open composer actions" }).click();
  await expect(page.getByTestId("composer-action-menu")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(input).toBeFocused();
  await page.keyboard.type(" typing");
  await expect(input).toHaveText("Keep typing");
  expect(errors).toEqual([]);
});

test("an ordinary @tag opens options from the keyboard without sending or changing the message", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  const errors = await openFixture(page, "ordinary");
  const input = page.getByTestId("chat-input");
  const draft = "@alpha Please check this.";
  await input.fill(draft);
  const tag = agentTag(page);
  await expect(tag).toHaveAccessibleName("Options for @alpha");
  await expect(page.getByTestId("agent-route-preview")).toHaveCount(0);
  const dialog = agentOptions(page);
  for (const key of ["Enter", "Space"]) {
    await tag.focus();
    await expect(tag).toBeFocused();
    await page.keyboard.press(key);
    await expect(dialog).toContainText("European Engineering");
    await expect(dialog.getByLabel("Change recipient")).toHaveValue("alpha");
    await expect(dialog.getByRole("checkbox", { name: "Read only" })).toHaveCount(0);
    if (key === "Enter") await page.keyboard.press("Escape");
    else await page.mouse.click(10, 10);
    await expect(dialog).toHaveCount(0);
    await expect(tag).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByTestId("agent-route-preview")).toHaveCount(0);
    await expect(page.getByTestId("composer-draft")).toHaveJSProperty("textContent", draft);
    await expect(page.getByTestId("sent-messages")).toHaveText("[]");
  }
  await tag.click();
  await dialog.getByLabel("Change recipient").selectOption("sage");
  await expect(dialog).toHaveCount(0);
  await expect(input).toHaveText("@sage Please check this.");
  expect(errors).toEqual([]);
});

for (const mobile of [false, true]) {
  test.describe(mobile ? "Mobile helper" : "Desktop helper", () => {
    test.use({ hasTouch: mobile, isMobile: mobile, viewport: mobile ? { width: 320, height: 640 } : { width: 1200, height: 800 } });
    test("adds an agent from + and asks for feedback from the message with the current model open", async ({ page }) => {
      const errors = await openFixture(page, "solo", true);
      const model = page.getByTestId("composer-artifact");
      await expect(page.getByTestId("chat-composer-joined-toolbar")).toHaveCount(0);
      await expect(model.getByRole("button")).toHaveAccessibleName(/Automatic .*stand.glb/);
      await expect(model.getByText("stand.glb")).toBeVisible({ visible: !mobile });
      await expect(model).not.toContainText("Auto");
      await addAgent(page, mobile);
      await expect(page.getByTestId("chat-input")).toHaveText("");
      await expect(page.getByTestId("agent-route-preview")).toHaveCount(0);
      await draftFromMessage(page, "Ask @reader1 for feedback…");
      await expect(page.getByTestId("chat-input")).toHaveText(REVIEW_PROMPT.replace("@engineering-reviewer", "@reader1"));
      await expect(page.getByTestId("agent-route-preview")).toHaveCount(0);
      await expect(model).toContainText("stand.glb");
      expect(errors).toEqual([]);
    });

    test("the context menu can pause, pin and resume without taking a row for automatic context", async ({ page }) => {
      const errors = await openFixture(page, "solo", true);
      const input = page.getByTestId("chat-input");
      const toolbar = page.getByTestId("chat-composer-joined-toolbar");
      const trigger = page.getByRole("button", { name: /^(Change context|Choose context)/ });
      await input.fill("Change this");
      const choose = async (name: RegExp) => {
        if (mobile) await trigger.tap(); else await trigger.click();
        const item = page.getByRole("menuitem", { name });
        await expect(item).toBeInViewport({ ratio: 1 });
        if (mobile) await item.tap(); else await item.click();
        await expect(page.getByRole("menu")).toBeHidden();
        await expect(input).toHaveText("Change this");
        await expect(trigger).toBeInViewport({ ratio: 1 });
      };
      await choose(/Remove context/);
      await expect(trigger).toHaveAccessibleName("Choose context");
      await expect(toolbar).toHaveCount(0);
      await choose(/^stand\.glb/);
      await expect(toolbar).toContainText("stand.glb");
      // The pinned context follows the composer's upper-left corner.
      const corner = await trigger.evaluate(button => {
        const surface = button.closest(".chat-composer-surface")!;
        const outer = surface.getBoundingClientRect();
        const inner = button.getBoundingClientRect();
        const style = getComputedStyle(button);
        const radius = parseFloat(style.borderTopLeftRadius);
        // The browser scales radii down when the two corners exceed the button height.
        const scale = Math.min(1, inner.height / (radius + parseFloat(style.borderBottomLeftRadius)));
        const inset = parseFloat(getComputedStyle(surface).borderTopLeftRadius) - radius * scale;
        return { inset, left: inner.left - outer.left, top: inner.top - outer.top };
      });
      expect(corner.left).toBeCloseTo(corner.top);
      expect(Math.abs(corner.left - corner.inset)).toBeLessThan(1);
      await choose(/Automatic/);
      await expect(trigger).toHaveAccessibleName(/Automatic .*stand.glb/);
      await expect(toolbar).toHaveCount(0);
      expect(errors).toEqual([]);
    });

    test("a single account can reach setup from the tag and return without inviting anyone", async ({ page }) => {
      const errors = await openFixture(page, "solo");
      const input = page.getByTestId("chat-input");
      const draft = "@alpha Which invitation should we print?";
      await input.fill(draft);
      const open = () => mobile ? agentTag(page).tap() : agentTag(page).click();
      const options = agentOptions(page);
      const picker = options.getByLabel("Ask for help if useful");
      const press = async (name: string) => {
        const button = page.getByRole("button", { name, exact: true });
        await expect(button).toBeInViewport({ ratio: 1 });
        if (mobile) {
          expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
          await button.tap();
        } else await button.click();
      };
      await expect(page.getByTestId("agent-route-preview")).toHaveCount(0);
      await open();
      await expect(options).toContainText("separate sign-in");
      await expect(picker).toHaveCount(0);
      await press("Open Your AI");
      await press("Back to draft");
      await expect(input).toHaveText(draft);
      await open();
      await press("Open Your AI");
      await press("Connect test account");
      await press("Back to draft");
      await expect(input).toHaveText(draft);
      await open();
      await expect(picker).toHaveValue("");
      await expect(picker.getByRole("option", { name: "@reader" })).toHaveCount(1);
      await expect(options).toContainText("two private machines");
      await press("Check machines");
      await press("Back to draft");
      await expect(input).toHaveText(draft);
      await expect(page.getByTestId("sent-messages")).toHaveText("[]");
      await expect(page.getByTestId("agent-route-preview")).toHaveCount(0);
      await open();
      await expect(picker).toHaveValue("");
      expect(errors).toEqual([]);
    });

    test("one message can ask for help without changing the draft or the next message", async ({ page }) => {
      const errors = await openFixture(page, "ordinary");
      const input = page.getByTestId("chat-input");
      const draft = "@alpha Organize the tasks and write a summary.";
      await input.fill(draft);
      const tag = agentTag(page);
      const open = () => mobile ? tag.tap() : tag.click();
      const picker = agentOptions(page).getByLabel("Ask for help if useful");
      await open();
      await expect(picker).toHaveValue("");
      const disclosure = agentOptions(page).getByText(/The helper can see your full message/);
      await expect(disclosure).toBeInViewport({ ratio: 1 });
      await expect(picker).toHaveAccessibleDescription(/full message.*edit a separate part.*private chats.*check evidence without editing/);
      await expect(picker).toBeInViewport({ ratio: 1 });
      if (mobile) expect((await picker.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await picker.selectOption("engineering-reviewer");
      await closeAgentOptions(page);
      await expect(tag).toHaveAccessibleName("Options for @alpha, @engineering-reviewer can help");
      const clear = page.getByRole("button", { name: "Remove @engineering-reviewer as helper" });
      await expect(clear).toBeInViewport({ ratio: 1 });
      expect((await clear.boundingBox())!.height).toBeGreaterThanOrEqual(mobile ? 44 : 24);
      if (mobile) await clear.tap(); else await clear.click();
      await expect(tag).toHaveAccessibleName("Options for @alpha");
      await open();
      await expect(picker).toHaveValue("");
      await picker.selectOption("sage");
      await closeAgentOptions(page);
      await expect(input).toHaveText(draft);
      await expect(page.getByTestId("sent-messages")).toHaveText("[]");
      await page.getByTestId("chat-send-button").click();
      await expect(page.getByTestId("sent-messages")).toHaveText(JSON.stringify([draft]));
      await expect(page.getByRole("button", { name: "Remove @sage as helper" })).toHaveCount(0);
      await input.fill("@alpha And now?");
      await open();
      await expect(picker).toHaveValue("");
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      expect(errors).toEqual([]);
    });
  });
}

test("wide review drafts keep their side controls", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  const errors = await openFixture(page, "review");
  const input = page.getByTestId("chat-input");
  await expect(input).toHaveText(REVIEW_PROMPT);
  await agentTag(page).click();
  await agentOptions(page).getByRole("button", { name: /Add @alpha/ }).click();
  await expect(agentOptions(page)).toHaveCount(0);
  await expect(input).toContainText("From alpha");
  const field = (await input.boundingBox())!;
  const send = (await page.getByTestId("chat-send-button").boundingBox())!;
  expect(send.x).toBeGreaterThanOrEqual(field.x + field.width);
  expect(send.y + send.height).toBeCloseTo(field.y + field.height, 0);
  expect(errors).toEqual([]);
});

test.describe("phone in landscape", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 874, height: 402 } });

  test("keeps message text at 16px, which iOS does not zoom in on", async ({ page }) => {
    await openFixture(page, "ordinary");
    const input = page.getByTestId("chat-input");
    await expect(input).toHaveCSS("font-size", "16px");
    await input.fill("Which trail has shade?");
    await expect(input).toHaveCSS("font-size", "16px");
  });
});

test.describe("compact review composer", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  test("adds another agent without replacing the draft or sending it", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    const errors = await openFixture(page, "solo");
    const input = page.getByTestId("chat-input");
    await draftFromMessage(page, "Ask @alpha for feedback…");
    const draft = REVIEW_PROMPT.replace("@engineering-reviewer", "@alpha");
    await expect(input).toHaveText(draft);
    const edited = draft + " Check the links.";
    await input.fill(edited);
    await agentTag(page).tap();
    const dialog = agentOptions(page);
    const readOnly = dialog.getByRole("checkbox", { name: "Read only" });
    await expect(readOnly).not.toBeChecked();
    await readOnly.check();
    await closeAgentOptions(page);
    // The fixture returns an additional handle in place of opening account settings.
    await addAgent(page, true);
    await expect(input).toHaveText(edited);
    await agentTag(page).tap();
    await expect(readOnly).toBeChecked();
    const picker = dialog.getByLabel("Change recipient");
    await expect(picker.getByRole("option", { name: "Add agent…" })).toHaveCount(0);
    await picker.selectOption("reader1");
    await expect(dialog).toHaveCount(0);
    await expect(input).toHaveText(edited.replace("@alpha", "@reader1"));
    await expect(agentTag(page)).toHaveAccessibleName("Options for @reader1, Read only");
    await expect(page.getByTestId("sent-messages")).toHaveText("[]");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(errors).toEqual([]);
  });

  test("the author can review its own change and be reselected after an edit", async ({ page }) => {
    const errors = await openFixture(page, "review");
    await agentTag(page).tap();
    await agentOptions(page).getByLabel("Change recipient").selectOption("alpha");
    const draft = REVIEW_PROMPT.replace("@engineering-reviewer", "@alpha");
    const input = page.getByTestId("chat-input");
    await expect(input).toHaveText(draft);
    const edited = draft + " Check the links.";
    await input.fill(edited);
    const tag = agentTag(page);
    await tag.tap();
    const dialog = agentOptions(page);
    const recipient = dialog.getByLabel("Change recipient");
    await expect(recipient).toHaveValue("alpha");
    await recipient.selectOption("sage");
    await expect(dialog).toHaveCount(0);
    await expect(input).toHaveText(edited.replace("@alpha", "@sage"));
    await expect(tag).toHaveAccessibleName("Options for @sage");
    await tag.tap();
    await expect(dialog.getByRole("checkbox", { name: "Read only" })).not.toBeChecked();
    await recipient.selectOption("alpha");
    await expect(dialog).toHaveCount(0);
    await expect(tag).toHaveAccessibleName("Options for @alpha");
    await expect(input).toHaveText(edited);
    await page.getByTestId("chat-send-button").tap();
    await expect(page.getByTestId("sent-messages")).toHaveText(JSON.stringify([edited]));
    expect(errors).toEqual([]);
  });

  test("feedback is an editable message with one quote and optional read only", async ({ page }) => {
    const errors = await openFixture(page, "feedback");
    await page.setViewportSize({ width: 320, height: 680 });
    const draft = "@alpha Follow up on this feedback.\n> From sage\n> Check the updated links in README.md.";
    const input = page.getByTestId("chat-input");
    await expect(page.getByTestId("composer-draft")).toHaveJSProperty("textContent", draft);
    await appendLine(page, "Fix the broken ones.");
    const edited = draft + "\nFix the broken ones.";
    const tag = agentTag(page);
    const dialog = agentOptions(page);
    const readOnly = dialog.getByRole("checkbox", { name: "Read only" });
    await tag.tap();
    await expect(dialog.getByLabel("Change recipient")).toHaveValue("alpha");
    await expect(readOnly).not.toBeChecked();
    await readOnly.check();
    await closeAgentOptions(page);
    await expect(tag).toHaveAccessibleName("Options for @alpha, Read only");
    await expect(page.getByTestId("agent-route-preview")).toHaveCount(0);
    await expect(page.getByTestId("composer-draft")).toHaveText(edited);
    await tag.tap();
    await readOnly.uncheck();
    await closeAgentOptions(page);
    await expect(tag).toHaveAccessibleName("Options for @alpha");
    await page.setViewportSize({ width: 320, height: 410 });
    const send = page.getByTestId("chat-send-button");
    for (const control of [tag, input, send]) await expect(control).toBeInViewport({ ratio: 1 });
    expect(await input.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await send.tap();
    await expect(page.getByTestId("sent-messages")).toHaveText(JSON.stringify([edited]));
    expect(errors).toEqual([]);
  });

  test("read only is optional and keeps the selected agent, edits and quote", async ({ page }) => {
    const errors = await openFixture(page, "review");
    const tag = agentTag(page);
    const dialog = agentOptions(page);
    const recipient = dialog.getByLabel("Change recipient");
    await expect(recipient).toHaveCount(0);
    await tag.tap();
    await recipient.selectOption("sage");
    await expect(dialog).toHaveCount(0);
    const input = page.getByTestId("chat-input");
    const retargeted = REVIEW_PROMPT.replace("@engineering-reviewer", "@sage");
    await expect(input).toHaveText(retargeted);
    const edited = retargeted + " Fix any bugs you find.";
    await input.fill(edited);
    await expect(page.getByTestId("composer-draft")).toHaveText(edited);
    await tag.tap();
    await dialog.getByRole("button", { name: /Add @alpha/ }).tap();
    await expect(dialog).toHaveCount(0);
    const draft = edited + "\n> From alpha\n> Renamed the project in README.md and wrote docs/notes.md.";
    await expect(page.getByTestId("composer-draft")).toHaveText(draft);

    const readOnly = dialog.getByRole("checkbox", { name: "Read only" });
    for (const enabled of [true, false]) {
      await tag.tap();
      await expect(dialog).toContainText("Codex · European Engineering");
      await expect(recipient).toHaveValue("sage");
      await expect(readOnly).toBeChecked({ checked: !enabled });
      await readOnly.setChecked(enabled);
      await expect(dialog.getByRole("checkbox", { name: "Require a different provider" })).not.toBeChecked();
      await closeAgentOptions(page);
      await expect(page.getByTestId("agent-route-preview")).toHaveCount(0);
      await expect(tag).toHaveAccessibleName(enabled ? "Options for @sage, Read only" : "Options for @sage");
      await expect(page.getByTestId("composer-draft")).toHaveText(draft);
      await expect(page.getByTestId("sent-messages")).toHaveText("[]");
    }
    await page.getByTestId("chat-send-button").click();
    await expect(page.getByTestId("sent-messages")).toHaveText(JSON.stringify([draft]));
    expect(errors).toEqual([]);
  });

  test("a quoted draft keeps its reviewer, instructions and Send in a short pane", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 680 });
    const errors = await openFixture(page, "review");
    const input = page.getByTestId("chat-input");
    await expect(input).toHaveText(REVIEW_PROMPT);
    // Let the command wrap with the device's font, without a sideways scroll.
    await expect.poll(() => input.evaluate(node =>
      node.clientWidth >= innerWidth * .8 && node.scrollWidth <= node.clientWidth && node.scrollTop === 0,
    )).toBe(true);
    const retained = (await input.elementHandle())!;
    const tag = agentTag(page);
    const dialog = agentOptions(page);
    const addReply = dialog.getByRole("button", { name: /Add @alpha/ });
    const providerCheck = dialog.getByRole("checkbox", { name: "Require a different provider" });
    await tag.tap();
    await expect(dialog).toContainText("European Engineering");
    // The full account label and both settings fit the phone's width.
    await expect.poll(() => dialog.evaluate(node => {
      const box = node.getBoundingClientRect();
      return box.left >= 0 && box.right <= innerWidth && node.scrollWidth <= node.clientWidth;
    })).toBe(true);
    await providerCheck.check();
    await expect(dialog.getByRole("checkbox", { name: "Read only" })).not.toBeChecked();
    await closeAgentOptions(page);
    await expect(tag).toHaveAccessibleName("Options for @engineering-reviewer, Different provider required");
    await expect(page.getByRole("alert")).toBeVisible();
    await tag.tap();
    await addReply.tap();
    await expect(dialog).toHaveCount(0);
    await expect(input).toContainText("From alpha");
    await appendLine(page, "Also check the links.");
    const draft = REVIEW_PROMPT + "\n> From alpha\n> Renamed the project in README.md and wrote docs/notes.md.\nAlso check the links.";
    await expect(page.getByTestId("composer-draft")).toHaveText(draft);
    const send = page.getByTestId("chat-send-button");
    for (const viewport of [{ width: 390, height: 490 }, { width: 320, height: 410 }]) {
      await page.setViewportSize(viewport);
      await expect.poll(async () => {
        const field = (await input.boundingBox())!;
        return field.width >= viewport.width * .8 && field.y + field.height <= (await send.boundingBox())!.y;
      }).toBe(true);
      for (const control of [page.getByRole("alert"), input, send]) {
        await expect(control).toBeInViewport({ ratio: 1 });
      }
      // Vertical padding inside the scroller would show a fraction of the
      // next line, even at either end of the draft.
      await expect.poll(() => input.evaluate(node => node.clientHeight % parseFloat(getComputedStyle(node).lineHeight))).toBe(0);
      expect(await input.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
      // The caret at the end of the draft stays visible after the viewport
      // contracts, without another keypress to bring it back into view.
      await expect.poll(() => input.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop)).toBeLessThanOrEqual(1);
      await expect(input).toBeFocused();
      await expect(page.getByTestId("composer-draft")).toHaveText(draft);
    }
    // Scroll back from the end of the draft to its tag. All settings must
    // remain reachable even if the popover needs its own scroll area.
    await tag.scrollIntoViewIfNeeded();
    await tag.tap();
    const recipient = dialog.getByLabel("Change recipient");
    await recipient.scrollIntoViewIfNeeded();
    await expect(recipient).toBeInViewport({ ratio: 1 });
    await expect(providerCheck).toBeChecked();
    await providerCheck.uncheck();
    await closeAgentOptions(page);
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(page.getByTestId("agent-route-preview")).toHaveCount(0);
    await expect(tag).toHaveAccessibleName("Options for @engineering-reviewer");
    await expect(send).toBeInViewport({ ratio: 1 });
    expect(await retained.evaluate(node => node.isConnected)).toBe(true);
    await send.click();
    await expect(page.getByTestId("sent-messages")).toHaveText(JSON.stringify([draft]));
    expect(errors).toEqual([]);
  });

  test("soft wrapping gives controls their own row and deleting text brings them back", async ({ page }) => {
    const errors = await openFixture(page, "review");
    const input = page.getByTestId("chat-input");
    const retained = (await input.elementHandle())!;
    const stacked = async () => {
      const field = (await input.boundingBox())!;
      return (await page.getByTestId("chat-send-button").boundingBox())!.y >= field.y + field.height;
    };
    await input.fill("Hi");
    await expect.poll(stacked).toBe(false);
    const shortWidth = (await input.boundingBox())!.width;
    // One line with the full width, two with the controls beside it.
    await input.fill("Review these files before I share them");
    await expect.poll(stacked).toBe(true);
    await expect(input).toBeFocused();
    await input.fill("Review");
    await expect.poll(stacked).toBe(false);
    expect((await input.boundingBox())!.width).toBe(shortWidth);
    expect(await retained.evaluate(node => node.isConnected)).toBe(true);
    expect(errors).toEqual([]);
  });
});

async function requests(page: Page): Promise<string[][]> {
  return JSON.parse(await page.getByTestId("cancel-requests").textContent() ?? "[]");
}

async function expectRequestCount(page: Page, count: number) {
  await expect(page.getByTestId("cancel-request-count")).toHaveText(`Cancel requests: ${count}`);
}

for (const scenario of ["thinking", "rail", "command"]) {
  test(`one icon-only Stop lives in the composer during ${scenario} and updates immediately`, async ({ page }) => {
    test.setTimeout(60_000);
    const errors = await openFixture(page, scenario);
    const stop = page.getByTestId("chat-run-stop-button");
    await expect(stop).toHaveCount(1);
    await expect(stop).toHaveAccessibleName("Stop");
    await expect(page.getByTestId("composer-preview").getByTestId("chat-run-stop-button")).toHaveCount(1);
    await expect(page.getByTestId("stop-preview").getByTestId("chat-run-stop-button")).toHaveCount(0);
    await expect(stop.getByText("Stop", { exact: true })).toHaveCount(0);
    await expect(page.getByTestId("chat-send-button")).toHaveCount(0);
    if (scenario === "thinking") await expect(page.getByTestId("turn-activity-line")).toHaveCount(0);
    await stop.click();
    await expect(stop).toHaveAccessibleName("Stopping…");
    await expect(stop).toBeDisabled();
    await page.keyboard.press("Escape");
    await expectRequestCount(page, 1);
    await expect(page.getByTestId("simulation-finished")).toBeVisible();
    await expect(stop).toHaveCount(0);
    await expect(page.getByTestId("chat-send-button")).toBeVisible();
    expect(await requests(page)).toEqual([[OCTO_JOB]]);
    expect(errors).toEqual([]);
  });
}

// A local test, Nov 7: the Stop's request reached the controller 37 and 93 ms
// after the press, once the chat had redrawn itself for "Stopping…".
test("a Stop's request goes out before a long chat redraws for it", async ({ page }) => {
  const errors = await openFixture(page, "long");
  await page.getByTestId("chat-run-stop-button").click();
  type Timing = { pressedAt?: number; sentAt?: number; drawnAt?: number };
  const timing = () => page.evaluate(() => ({ ...(window as Window & { __stopTiming?: Timing }).__stopTiming }));
  await expect.poll(async () => (await timing()).drawnAt !== undefined && (await timing()).sentAt !== undefined).toBe(true);
  const { pressedAt, sentAt, drawnAt } = await timing();
  // The chat's redraw is long, and the request did not wait for it.
  expect(drawnAt! - pressedAt!).toBeGreaterThan(100);
  expect(sentAt!).toBeLessThan(drawnAt!);
  await expectRequestCount(page, 1);
  expect(errors).toEqual([]);
});

test("drafts keep their text and Send action while Stop remains a separate composer control", async ({ page }) => {
  const errors = await openFixture(page, "rail");
  const editor = page.getByRole("textbox", { name: "Ask Octo" });
  const draft = "Keep my unfinished next instruction";
  await editor.fill(draft);
  await expect(page.getByTestId("composer-draft")).toHaveText(draft);
  await expect(page.getByTestId("chat-send-button")).toBeEnabled();
  await expect(page.getByTestId("chat-run-stop-button")).toHaveCount(1);
  await editor.press("End");
  await editor.evaluate(node => node.addEventListener("blur", () => node.setAttribute("data-blurred", "yes")));
  await page.getByTestId("chat-run-stop-button").click();
  await expect(page.getByTestId("simulation-finished")).toBeVisible();
  await expect(editor).not.toHaveAttribute("data-blurred", "yes");
  await expect(editor).toBeFocused();
  await page.keyboard.type(" please");
  await expect(editor).toHaveText(draft + " please");
  await expect(page.getByTestId("sent-messages")).toHaveText("[]");
  await page.getByTestId("chat-send-button").click();
  await expect(page.getByTestId("sent-messages")).toHaveText(JSON.stringify([draft + " please"]));
  await expect(editor).toHaveText("");
  expect(errors).toEqual([]);
});

test("active voice capture keeps its microphone when a run can be stopped", async ({ page }) => {
  const errors = await openFixture(page, "recording");
  await expect(page.getByTestId("chat-voice-input-button")).toBeVisible();
  await expect(page.getByTestId("composer-preview").getByTestId("chat-run-stop-button")).toHaveCount(1);
  await expect(page.getByTestId("chat-send-button")).toHaveCount(0);
  await expect(page.getByTestId("stop-preview").getByTestId("chat-run-stop-button")).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("two agents share one target menu; Escape dismisses it before stopping both", async ({ page }) => {
  const errors = await openFixture(page, "two");
  const stop = page.getByTestId("chat-run-stop-button");
  await expect(stop).toHaveCount(1);
  await stop.click();
  await expect(page.getByRole("menu")).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Stop Octo", exact: true })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Stop Scribe", exact: true })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Stop both", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expectRequestCount(page, 0);
  await stop.click();
  await page.getByRole("menuitem", { name: "Stop Octo", exact: true }).click();
  await expectRequestCount(page, 1);
  await expect(stop).toHaveAccessibleName("Stop");
  expect(await requests(page)).toEqual([[OCTO_JOB]]);
  await page.keyboard.press("Escape");
  await expectRequestCount(page, 2);
  expect(await requests(page)).toEqual([[OCTO_JOB], [SCRIBE_JOB]]);
  await page.getByRole("button", { name: "Restart", exact: true }).click();
  await page.keyboard.press("Escape");
  await expectRequestCount(page, 1);
  expect(await requests(page)).toEqual([[OCTO_JOB, SCRIBE_JOB]]);
  expect(errors).toEqual([]);
});

test("composer slash menu and dialog Escape handlers take precedence, and opening Details is not a stop", async ({ page }) => {
  const errors = await openFixture(page, "rail");
  await page.getByRole("button", { name: "Open dialog", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Preview dialog" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expectRequestCount(page, 0);
  const editor = page.getByRole("textbox", { name: "Ask Octo" });
  await editor.fill("/");
  await expect(page.getByTestId("chat-slash-command-menu")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("chat-slash-command-menu")).toHaveCount(0);
  await expectRequestCount(page, 0);
  await expect(editor).toHaveText("/");
  await editor.fill("");
  await page.getByTestId("turn-activity-line").click();
  await expect(page.getByTestId("turn-activity-details")).toBeVisible();
  await expectRequestCount(page, 0);
  await page.keyboard.press("Escape");
  await expectRequestCount(page, 1);
  expect(errors).toEqual([]);
});

test("read-only and lingering snapshots expose no Stop action", async ({ page }) => {
  const errors = await openFixture(page, "viewer");
  await expect(page.getByTestId("assistant-typing-indicator")).toBeVisible();
  await expect(page.getByTestId("chat-run-stop-button")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expectRequestCount(page, 0);
  await page.getByRole("combobox", { name: "Scenario" }).selectOption("thinking");
  await expect(page.getByTestId("chat-run-stop-button")).toBeVisible();
  await page.getByRole("button", { name: "Simulate completion", exact: true }).click();
  await expect(page.getByTestId("assistant-typing-indicator")).toHaveAttribute("aria-hidden", "true");
  await expect(page.getByTestId("chat-run-stop-button")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expectRequestCount(page, 0);
  expect(errors).toEqual([]);
});

test("another person's turn requires confirmation for click and Escape", async ({ page }) => {
  const errors = await openFixture(page, "other");
  await page.getByTestId("chat-run-stop-button").click();
  const dialog = page.getByRole("dialog", { name: "Stop another person's turn?" });
  await expect(dialog).toBeVisible();
  await expectRequestCount(page, 0);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expectRequestCount(page, 0);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  await expectRequestCount(page, 0);
  await dialog.getByRole("button", { name: "Stop Octo", exact: true }).click();
  await expectRequestCount(page, 1);
  expect(await requests(page)).toEqual([[OCTO_JOB]]);
  expect(errors).toEqual([]);
});

test("failure retries exact jobs; stale completion and accepted requests are distinct", async ({ page }) => {
  const errors = await openFixture(page, "failure");
  await page.getByTestId("chat-run-stop-button").click();
  await expect(page.getByRole("button", { name: "Retry stop", exact: true })).toBeVisible();
  await expect(page.getByTestId("chat-run-stop-error")).toContainText("Simulated connection failure");
  await page.getByRole("button", { name: "Retry stop", exact: true }).click();
  await expectRequestCount(page, 2);
  expect(await requests(page)).toEqual([[OCTO_JOB], [OCTO_JOB]]);
  await page.getByRole("combobox", { name: "Scenario" }).selectOption("stale");
  await page.getByTestId("chat-run-stop-button").click();
  await expect(page.getByTestId("simulation-finished")).toBeVisible();
  await expect(page.getByTestId("chat-run-stop-error")).toHaveCount(0);
  await page.getByRole("combobox", { name: "Scenario" }).selectOption("requested");
  await page.getByTestId("chat-run-stop-button").click();
  await expect(page.getByRole("button", { name: "Stop requested", exact: true })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expectRequestCount(page, 1);
  await page.getByRole("button", { name: "Simulate completion", exact: true }).click();
  await expect(page.getByTestId("chat-run-stop-button")).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("the persisted notice carries the stopped request on in one turn", async ({ page }) => {
  const errors = await openFixture(page);
  await page.getByTestId("chat-run-stop-button").click();
  await expect(page.getByTestId("chat-run-stop-notice")).toContainText("Stopped");
  await expect(page.getByTestId("chat-run-stop-notice")).not.toContainText("asked Octo to stop");
  const continueButton = page.getByTestId("chat-run-stop-continue");
  await expect(continueButton).toBeVisible();
  await continueButton.click();
  await expect(continueButton).toHaveCount(0);
  await expect(page.getByTestId("chat-run-stop-button")).toHaveAccessibleName("Stop");
  expect(JSON.parse(await page.getByTestId("continuation-requests").textContent() ?? "[]")).toEqual([["octo"]]);
  await page.getByTestId("chat-run-stop-button").click();
  await expectRequestCount(page, 2);
  const submitted = await requests(page);
  expect(submitted[0]).toEqual([OCTO_JOB]);
  expect(submitted[1]).toHaveLength(1);
  expect(submitted[1][0]).not.toBe(OCTO_JOB);
  expect(errors).toEqual([]);
});

test("an unacknowledged request times out with explicit retry", async ({ page }) => {
  const errors = await openFixture(page, "timeout");
  await page.clock.install();
  await page.getByTestId("chat-run-stop-button").click();
  await expect(page.getByRole("button", { name: "Stopping…", exact: true })).toBeDisabled();
  await page.clock.fastForward(20_001);
  await expect(page.getByRole("button", { name: "Retry stop", exact: true })).toBeEnabled();
  await expect(page.getByTestId("chat-run-stop-error")).toContainText("may still take effect");
  await expectRequestCount(page, 1);
  expect(errors).toEqual([]);
});

test.describe("true touch Stop target", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  test("tapping Send keeps the keyboard open without blurring the editor", async ({ page }) => {
    await openFixture(page, "rail");
    const editor = page.getByTestId("chat-input");
    await editor.fill("First question");
    await editor.evaluate(node => node.addEventListener("blur", () => node.setAttribute("data-blurred", "yes")));
    await page.getByTestId("chat-send-button").tap();
    await expect(page.getByTestId("sent-messages")).toHaveText(JSON.stringify(["First question"]));
    await expect(editor).not.toHaveAttribute("data-blurred", "yes");
    await expect(editor).toBeFocused();
  });

  test("a slow WebView click sends once and keeps focus in the editor", async ({ page }) => {
    await openFixture(page, "rail");
    const editor = page.getByTestId("chat-input");
    await editor.fill("Another question");
    const send = page.getByTestId("chat-send-button");
    const touch = { pointerId: 7, pointerType: "touch", isPrimary: true, button: 0, width: 8, height: 8 };
    await page.clock.install();
    await send.dispatchEvent("pointerdown", touch);
    await send.dispatchEvent("pointerup", touch);
    await page.clock.fastForward(150);
    await expect(page.getByTestId("sent-messages")).toHaveText("[]");
    await send.dispatchEvent("click", { ...touch, detail: 1 });
    await expect(page.getByTestId("sent-messages")).toHaveText(JSON.stringify(["Another question"]));
    await expect(editor).toBeFocused();
  });

  test("remains reachable for empty and drafted composers, two agents and both themes", async ({ page }) => {
    const errors = await openFixture(page, "rail");
    for (const theme of ["Dark", "Light"]) {
      await page.getByRole("radiogroup", { name: "Preview theme" }).getByText(theme, { exact: true }).click();
      await expect(page.getByTestId("stop-preview").getByTestId("chat-run-stop-button")).toHaveCount(0);
      const stop = page.getByTestId("chat-run-stop-button");
      const geometry = await stop.evaluate(element => {
        const rect = element.getBoundingClientRect();
        return { width: rect.width, height: rect.height, right: rect.right, viewport: innerWidth,
          pageWidth: document.documentElement.scrollWidth, coarse: matchMedia("(pointer: coarse)").matches };
      });
      expect(geometry.coarse).toBe(true);
      expect(geometry.width).toBeGreaterThanOrEqual(44);
      expect(geometry.height).toBeGreaterThanOrEqual(44);
      expect(geometry.right).toBeLessThanOrEqual(390);
      expect(geometry.pageWidth).toBe(geometry.viewport);
    }
    const editor = page.getByRole("textbox", { name: "Ask Octo" });
    await editor.fill("A draft to keep on my phone");
    const stopBounds = (await page.getByTestId("chat-run-stop-button").boundingBox())!;
    const sendBounds = (await page.getByTestId("chat-send-button").boundingBox())!;
    expect(stopBounds.width).toBeGreaterThanOrEqual(44);
    expect(stopBounds.x + stopBounds.width).toBeLessThanOrEqual(sendBounds.x);
    await page.getByTestId("chat-run-stop-button").tap();
    await expectRequestCount(page, 1);
    await expect(page.getByTestId("simulation-finished")).toBeVisible();
    await expect(editor).toHaveText("A draft to keep on my phone");
    expect(await requests(page)).toEqual([[OCTO_JOB]]);
    await page.getByRole("combobox", { name: "Scenario" }).selectOption("failure");
    await page.getByTestId("chat-run-stop-button").tap();
    await expect(page.getByTestId("chat-run-stop-error")).toBeVisible();
    const errorBounds = (await page.getByTestId("chat-run-stop-error").boundingBox())!;
    const composerBounds = (await page.getByTestId("composer-preview").boundingBox())!;
    expect(errorBounds.x + errorBounds.width).toBeLessThanOrEqual(composerBounds.x + composerBounds.width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    await page.getByRole("combobox", { name: "Scenario" }).selectOption("two");
    await page.getByTestId("chat-run-stop-button").tap();
    await page.getByRole("menuitem", { name: "Stop both", exact: true }).tap();
    await expectRequestCount(page, 1);
    expect(await requests(page)).toEqual([[OCTO_JOB, SCRIBE_JOB]]);
    expect(errors).toEqual([]);
  });
});
