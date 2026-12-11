import { expect, test, type Page } from "@playwright/test";
import { choiceQuestionBoundaries } from "../../fixtures/choice-question/boundaries";

// A reply that ends with a question, in the chat's own rows over its composer:
// one card with a button for each answer, read and answered by mouse, finger
// and keyboard at a wide and a phone's width (docs/Chat-Activity.md).

const QUESTION = "The fastest repeat is every hour. What would you like?";
// A turn with steps is a row of its own, and a reply without them is a bubble
// that hugs its words, of which a question alone has none.
const REPLIES = ["", "?alone", "?plain", "?plain&alone"];

async function openChat(page: Page, query: string) {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("response", (response) => {
    if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`);
  });
  for (const [path, body] of Object.entries(choiceQuestionBoundaries)) {
    await page.route(`**${path}*`, (route) => route.fulfill({ contentType: "application/javascript", body }));
  }
  await page.goto(`/tests/fixtures/choice-question/index.html${query}`);
  await expect(page.getByTestId("choice-question"), errors.join("; ")).toBeVisible();
  return errors;
}

const options = (page: Page) => page.getByTestId("choice-question-option");
const sent = async (page: Page) => JSON.parse((await page.getByTestId("sent").textContent()) ?? "[]");
const composer = (page: Page) => page.getByRole("textbox", { name: "Ask Octo" });
const fill = (page: Page, index: number) =>
  options(page).nth(index).evaluate((button) => getComputedStyle(button).backgroundColor);

/** Where the card, its buttons and their labels are. */
async function layout(page: Page) {
  return page.getByTestId("choice-question").evaluate((card) => {
    const box = (element: Element) => {
      const { left, right, top, width, height } = element.getBoundingClientRect();
      return { left, right, top, width, height };
    };
    return {
      card: box(card),
      buttons: [...card.querySelectorAll("button")].map(box),
      labels: [...card.querySelectorAll("button > span:first-child")].map(box),
      overflows: [...card.querySelectorAll("button")].some((button) => button.scrollWidth > button.clientWidth),
      pageScrollsSideways: document.documentElement.scrollWidth > innerWidth,
    };
  });
}

test.describe("at a wide size", () => {
  test.use({ viewport: { width: 1100, height: 760 } });

  test("the answers sit in one row, and the keyboard reads, reaches and presses them", async ({ page }) => {
    for (const reply of REPLIES) {
      const errors = await openChat(page, reply);
      const { card, buttons } = await layout(page);
      expect(card.width, reply).toBe(608);
      expect(new Set(buttons.map((button) => button.top)).size, reply).toBe(1);
      expect(errors).toEqual([]);
    }

    const errors = await openChat(page, "");
    await expect(page.getByRole("group", { name: QUESTION })).toBeVisible();
    const before = await layout(page);
    const recommended = await fill(page, 0);

    // Out of the message box and back through the answers, the last one first.
    await composer(page).fill("Something I was writing");
    const focused = () => page.evaluate(() => document.activeElement?.getAttribute("aria-label"));
    for (let step = 0; step < 12 && (await focused()) !== "Don't set it up"; step += 1) {
      await page.keyboard.press("Shift+Tab");
    }
    expect(await focused()).toBe("Don't set it up");
    await page.keyboard.press("Shift+Tab");
    expect(await focused()).toBe("Just once, now");
    await page.keyboard.press("Shift+Tab");
    expect(await focused()).toBe("Every hour, recommended");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");

    expect(await sent(page)).toEqual([{ message: "Just once, now", metadata: { choiceAnswer: { agentHandle: "octo" } } }]);
    await expect(page.getByTestId("chat-bubble-user").last()).toHaveText("Just once, now");
    // The cursor is back in the message box, with the draft as it was.
    await expect(composer(page)).toBeFocused();
    await expect(composer(page)).toHaveText("Something I was writing");

    // The answer picked is the one that stands out, where it was.
    await expect(page.getByRole("button", { name: "Just once, now, picked" })).toBeDisabled();
    for (const option of await options(page).all()) await expect(option).toBeDisabled();
    await expect(options(page).nth(1)).toHaveCSS("background-color", recommended);
    await expect(options(page).nth(1)).toHaveCSS("opacity", "1");
    await expect.poll(() => fill(page, 0)).toBe(await fill(page, 2));
    expect(await fill(page, 0)).not.toBe(recommended);
    expect((await layout(page)).buttons).toEqual(before.buttons);
    expect(errors).toEqual([]);
  });
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });

  test("the answers are full-width targets under each other, and a tap opens no keyboard", async ({ page }) => {
    for (const reply of REPLIES) {
      const errors = await openChat(page, reply);
      const { card, buttons, pageScrollsSideways } = await layout(page);
      expect(pageScrollsSideways, reply).toBe(false);
      expect(card.width, reply).toBeGreaterThan(280);
      expect(card.right, reply).toBeLessThanOrEqual(375);
      for (const button of buttons) {
        expect(button.width, reply).toBeGreaterThan(card.width - 40);
        expect(button.height, reply).toBeGreaterThanOrEqual(44);
      }
      expect(buttons[1].top, reply).toBeGreaterThanOrEqual(buttons[0].top + buttons[0].height);
      expect(buttons[2].top, reply).toBeGreaterThanOrEqual(buttons[1].top + buttons[1].height);
      expect(errors).toEqual([]);
    }

    await options(page).first().tap();
    await expect(page.getByTestId("chat-bubble-user").last()).toHaveText("Every hour");
    expect(await sent(page)).toHaveLength(1);
    await expect(composer(page)).not.toBeFocused();
  });
});

for (const viewport of [{ width: 1100, height: 900 }, { width: 320, height: 900 }]) {
  test(`the longest question and answers wrap inside the card at ${viewport.width} px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    for (const reply of ["", "&plain"]) {
      const errors = await openChat(page, `?question=longest${reply}`);
      const { card, buttons, labels, overflows, pageScrollsSideways } = await layout(page);
      expect(pageScrollsSideways, reply).toBe(false);
      expect(overflows, reply).toBe(false);
      expect(buttons, reply).toHaveLength(4);
      for (const [index, button] of buttons.entries()) {
        expect(button.left, reply).toBeGreaterThanOrEqual(card.left);
        expect(button.right, reply).toBeLessThanOrEqual(card.right);
        // "Recommended" goes under a long answer, not beside it.
        expect(labels[index].width, reply).toBeGreaterThan(button.width * 0.7);
      }
      expect(errors).toEqual([]);
    }
  });
}
