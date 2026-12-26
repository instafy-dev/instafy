import { expect, test, type Page } from "@playwright/test";
import { RUN_STOP_FIXTURE_STUBS } from "../../fixtures/run-stop-control/dataStubs";
import { WORKSPACE_SURFACE_STUBS } from "../../fixtures/workspace-surfaces/dataStubs";

const FIXTURE = "/tests/fixtures/workspace-surfaces/index.html?panel=files&filesList=languages";
const COMPOSITION = "/src/features/applicationFrontendFeatureComposition.ts";
const STUBS = { ...WORKSPACE_SURFACE_STUBS, [COMPOSITION]: RUN_STOP_FIXTURE_STUBS[COMPOSITION] };
const SUGGESTIONS = "/src/screens/studio/components/editorInlineCompletions.ts";
/** In a style sheet, a suggestion is on its way until the file closes. */
const SLOW_SUGGESTIONS = `export const registerProxyInlineCompletionProviders = ({ languages }) => {
  const provider = languages.registerInlineCompletionsProvider("css", {
    provideInlineCompletions: (model, _position, _context, token) => new Promise((resolve) => {
      window.suggestionAskedFor = model.getValue();
      token.onCancellationRequested(() => resolve({ items: [] }));
    }),
    disposeInlineCompletions: () => {},
  });
  return () => provider.dispose();
};`;

/** Open the src folder in Files while every other host is out of reach. Returns what the page asked them for. */
async function openFiles(page: Page, query = "", stubs: Record<string, string> = STUBS) {
  const outside: string[] = [];
  const own = new URL(test.info().project.use.baseURL!).host;
  await page.route(url => url.host !== own, route => {
    outside.push(route.request().url());
    return route.abort();
  });
  for (const [module, body] of Object.entries(stubs)) {
    // The stubs name modules, the server names their files.
    const file = new RegExp(`${module.replace(/\.tsx?$/, "")}(?:/index)?\\.tsx?(?:\\?.*)?$`);
    await page.route(file, route => route.fulfill({ contentType: "application/javascript", body }));
  }
  await page.goto(`${FIXTURE}${query}`);
  await page.getByTestId("files-entry-src").click({ timeout: 15_000 });
  return outside;
}

async function openFile(page: Page, name: string, text: string) {
  await page.getByTestId(`files-entry-src-${name.replace(".", "-")}`).click();
  const editor = page.getByTestId("monaco-editor");
  await expect(editor).toHaveAttribute("data-file", `src/${name}`, { timeout: 15_000 });
  await expect(editor.locator(".view-lines")).toContainText(text);
  return editor;
}

/** The editor picks its shortcuts by the browser's user agent, which the lane sets, not by the machine. */
async function pressShortcut(page: Page, key: string) {
  const mac = await page.evaluate(() => navigator.userAgent.includes("Macintosh"));
  await page.keyboard.press(`${mac ? "Meta" : "Control"}+${key}`);
}

async function replaceText(page: Page, text: string) {
  await page.getByTestId("monaco-editor").locator(".view-line").first().click();
  await pressShortcut(page, "A");
  await page.keyboard.type(text);
}

test("files open with colours, language checks and saving while every other host is out of reach", async ({ page }) => {
  test.setTimeout(60_000);
  const outside = await openFiles(page);
  for (const { name, text, typed, answer } of [
    { name: "settings.json", text: "greeting", typed: `{"open": tru`, answer: ".squiggly-error" },
    { name: "page.css", text: "teal", typed: "main { colr: red; }", answer: ".squiggly-warning" },
    { name: "format.ts", text: "toUpperCase", typed: `const count: number = "three";`, answer: ".squiggly-error" },
    { name: "page.html", text: "workspace", typed: "<ma", answer: ".suggest-widget.visible" },
  ]) {
    const editor = await openFile(page, name, text);
    await expect.poll(() => editor.locator(".view-line span > span").evaluateAll(
      tokens => new Set(tokens.map(token => getComputedStyle(token).color)).size,
    ), name).toBeGreaterThan(1);
    // Only the language's own worker can answer this.
    await replaceText(page, typed);
    // Studio tells by the textarea that someone is writing.
    await expect(editor.locator("textarea.inputarea")).toBeFocused();
    await expect(editor.locator(answer).first(), name).toBeVisible({ timeout: 15_000 });
  }
  await page.keyboard.press("Escape");
  await pressShortcut(page, "S");
  await expect(page.getByTestId("files-save-status")).toHaveText("Saved");
  expect(outside).toEqual([]);
});

test("a read-only file opens in the editor and takes no typing", async ({ page }) => {
  await openFiles(page, "&filesScenario=read-only");
  const editor = await openFile(page, "settings.json", "greeting");
  await replaceText(page, "unwanted");
  await expect(editor.locator(".view-lines")).toContainText("greeting");
  await expect(editor.locator(".view-lines")).not.toContainText("unwanted");
});

test("closing a file while the editor still works on it leaves no error in Studio's log", async ({ page }) => {
  await openFiles(page, "", { ...STUBS, [SUGGESTIONS]: SLOW_SUGGESTIONS });
  const log = await page.evaluateHandle(
    async (module): Promise<typeof import("../../../src/debug/appLogs")> => import(module), "/src/debug/appLogs.ts");
  await log.evaluate(({ installAppLogCapture }) => installAppLogCapture());
  const dropped = await page.evaluateHandle(() => {
    const reasons: string[] = [];
    window.addEventListener("unhandledrejection", event => reasons.push(String(event.reason)));
    return reasons;
  });
  await openFile(page, "format.ts", "toUpperCase");
  // The editor looks for the word under a cursor that rests. While it moves, that work waits, and closing cancels it.
  await page.locator("[data-studio-editor]").evaluate((element) => {
    const { __studioEditorInstance: instance } = element as unknown as {
      __studioEditorInstance: { setPosition(position: object): void; onDidDispose(listener: () => void): void };
    };
    let moves = 0;
    const move = () => instance.setPosition({ lineNumber: 1, column: 2 + (moves++ % 2) });
    move();
    const moving = setInterval(move, 10);
    instance.onDidDispose(() => clearInterval(moving));
  });
  await openFile(page, "page.css", "teal");
  await expect.poll(() => dropped.jsonValue()).toContain("Canceled: Canceled");
  await replaceText(page, " ");
  await page.waitForFunction(() => Reflect.get(window, "suggestionAskedFor") === " ");
  // A mouse takes the focus away first, which already stops the suggestion. A screen reader's click doesn't.
  await page.getByTestId("files-entry-src-settings-json").dispatchEvent("click");
  await expect.poll(() => dropped.jsonValue()).toContain("Error: InstantiationService has been disposed");
  expect(await log.evaluate(({ getAppLogs }) => getAppLogs().map(entry => entry.message))).toEqual([]);
});

test("a failed download of the editor stays in the file view, and Reload app opens the file", async ({ page }) => {
  let reachable = false;
  await page.route("**/components/monacoEditor.ts*", route => reachable ? route.fallback() : route.abort());
  await openFiles(page);
  await page.getByTestId("files-entry-src-settings-json").click();
  const failure = page.getByTestId("code-editor-load-error");
  await expect(failure).toContainText("Check your connection and try again.");
  await expect(page.getByTestId("files-entry-src-page-css")).toBeVisible();
  await failure.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(failure).toContainText("Check your connection, then reload the app.");
  reachable = true;
  const reloaded = page.waitForEvent("load");
  await failure.getByRole("button", { name: "Reload app", exact: true }).click();
  await reloaded;
  await page.getByTestId("files-entry-src").click({ timeout: 15_000 });
  await openFile(page, "settings.json", "greeting");
});
