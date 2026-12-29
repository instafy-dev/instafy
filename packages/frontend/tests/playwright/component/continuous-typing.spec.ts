import { expect, test, type Page, type Route } from "@playwright/test";

import { RUN_STOP_FIXTURE_STUBS } from "../../fixtures/run-stop-control/dataStubs";
import { resolveViteReactDependencies } from "./viteComponentDependencies.js";

const fixture = "/__continuous-typing__";
const intents = "**/mock-controller/conversations/chat/send-intents";

type SendIntent = {
  mode: "queue" | "steer";
  clientSendId: string;
  request: { promptText: string };
  targetAgentHandles: string[];
  expectedActiveJobId?: string;
};

function acknowledge(route: Route, state?: "pending") {
  const { mode, clientSendId, targetAgentHandles }: SendIntent = route.request().postDataJSON();
  return route.fulfill({ json: {
    clientSendId, requestedMode: mode, appliedMode: mode,
    state: state ?? (mode === "steer" ? "applied" : "queued"),
    queueEntry: mode === "queue" ? { id: "queue-id" } : null,
    jobId: "job", runId: targetAgentHandles[0] === "sage" ? "sage-run" : "active-run",
    messageId: state === "pending" ? null : "message",
  } });
}

// Mount the controlled Lexical input with the real hook and HTTP client. Replace
// the account and controller context so this doesn't need a running workspace.
async function mountComposer(page: Page, multi = false, predict = false) {
  const deps = await resolveViteReactDependencies(page);
  const html = `<!doctype html><html><head><meta charset="utf-8" />
    <script type="module">
      import RefreshRuntime from "/@react-refresh";
      RefreshRuntime.injectIntoGlobalHook(window);
      window.$RefreshReg$ = () => {};
      window.$RefreshSig$ = () => (type) => type;
      window.__vite_plugin_react_preamble_installed__ = true;
    </script>
    <script type="module" src="/@vite/client"></script>
    <script type="module" src="${fixture}/main.js"></script>
    </head><body><div id="root"></div></body></html>`;
  const main = `
    import "/src/styles/tailwind.css";
    import "/src/screens/studio/components/ChatComposerSurface.css";
    import ReactNS from "${deps.react}";
    import ReactDomClientNS from "${deps.reactDomClient}";
    import { ChatInput } from "/src/screens/studio/components/chat-input/ChatInput.tsx";
    import { resolveChatComposerAffordances } from "/src/screens/studio/components/chatComposerAffordances.ts";
    import { ComposerActionMenu } from "/src/screens/studio/components/ComposerActionMenu.tsx";
    import { ContinuousTypingStatus } from "/src/screens/studio/components/ContinuousTypingStatus.tsx";
    import { sendContinuousFollowUp } from "/src/screens/studio/components/continuousTypingDelivery.ts";
    import { useContinuousTyping } from "/src/screens/studio/components/useContinuousTyping.ts";
    const React = ReactNS.default ?? ReactNS;
    const { createRoot } = ReactDomClientNS.default ?? ReactDomClientNS;
    const h = React.createElement;
    const noop = () => {};
    const { composerActionIconClass } = resolveChatComposerAffordances({ inputValue: "" });
    function Composer() {
      const [draft, setDraft] = React.useState({ value: "", editorState: null });
      const editor = React.useRef(null);
      const typing = useContinuousTyping({
        ...draft, editor, scope: "chat", projectId: "demo", controllerId: "chat", predict: ${predict},
        credentialId: "personal", targets: ${JSON.stringify([{ handle: "octo", runId: "active-run", isDefault: true }, ...(multi ? [{ handle: "sage", runId: "sage-run" }] : [])])}, disabledReason: null,
        followUp: request => sendContinuousFollowUp(request, {
          userId: "viewer", jobId: "job", refreshQueue: noop, refreshMessages: noop,
        }),
        submit: async () => { throw new Error("Unexpected new turn"); },
      });
      return h("div", { className: "chat-composer-surface fixed bottom-8 left-8 right-8" },
        h(ChatInput, {
          ...draft, ref: editor, agentHandles: ["octo"], placeholder: "Ask Octo",
          continuousTyping: typing.control.enabled,
          ghostSuggestionRemainder: typing.prediction?.remainder,
          pendingPrefix: ["pending", "sending"].includes(typing.control.phase) ? typing.control.prefix : null,
          // Match SET_DRAFT in the conversation owner for whitespace-only input.
          onChange: (value, editorState) => setDraft({ value, editorState: value.trim() ? editorState : null }),
          onTyping: typing.onTyping, onKeyDown: noop,
          onCompositionStart: typing.onCompositionStart, onCompositionEnd: typing.onCompositionEnd,
        }),
        h("div", { className: "flex flex-wrap items-center justify-between gap-1.5" },
          typing.control.enabled && h(ContinuousTypingStatus, {
            ...typing.control, buttonClassName: "chat-composer-action",
          }),
          h(ComposerActionMenu, {
            triggerClassName: "chat-composer-action", triggerIconClassName: composerActionIconClass,
            pendingNewBrowser: false, onOpenBrowser: noop, onOpenNewBrowser: noop,
            onOpenInvite: noop, onImportGithubRepo: noop, onInsertCommand: noop,
            continuousTyping: typing.control,
          }),
        ),
      );
    }
    createRoot(document.getElementById("root")).render(h(Composer));`;
  const sdk = `
    import { requestComposerDecision } from "/src/services/runtimeController/composerDecision.ts";
    export const controllerClient = {
      completions: { requestComposerDecision },
    };`;
  const context = `
    export const runtimeControllerEnabled = true;
    export const controllerBaseUrl = location.origin + "/mock-controller";
    export const resolveControllerRequestContext = async () => ({
      baseUrl: controllerBaseUrl, accessToken: "fixture", userId: "viewer"
    });
    export const controllerSenderChanged = (context, expectedUserId) => context.userId !== expectedUserId;
    export const CONTROLLER_RUNTIME_IDLE_TTL_SECONDS_DEFAULT = 3600;
    export const safeJson = value => value;
    export class ControllerApiError extends Error {}
    export const readControllerApiError = async () => ({ message: "Mock request failed" });
    export const readControllerError = async () => "Mock request failed";`;

  const js = (body: string) => ({ contentType: "application/javascript", body });
  await page.route(`**${fixture}`, (route) => route.fulfill({ contentType: "text/html", body: html }));
  await page.route(`**${fixture}/main.js`, (route) => route.fulfill(js(main)));
  await page.route("**/src/sdk/instafy/index.ts*", (route) => route.fulfill(js(sdk)));
  await page.route("**/src/services/runtimeController/core.ts*", (route) => route.fulfill(js(context)));
  await page.goto(fixture);
  await page.getByTestId("composer-action-menu-trigger").click();
  await page.getByTestId("composer-action-menu-continuous-typing").click();
  await expect(page.getByTestId("chat-continuous-typing")).toHaveAttribute("data-phase", "idle");
}

async function turnOff(page: Page) {
  await page.getByTestId("composer-action-menu-trigger").click();
  await page.getByTestId("chat-continuous-typing-off").click();
}

test("continuous typing keeps the caret live across a slow decision and steer acknowledgement", async ({ page }) => {
  const prefix = "Make it blue.";
  const decisions: { prefix: string }[] = [];
  const deliveries: SendIntent[] = [];
  let releaseDecision!: () => void;
  let acceptSteer!: () => void;
  const decision = new Promise<void>((resolve) => { releaseDecision = resolve; });
  const acknowledgement = new Promise<void>((resolve) => { acceptSteer = resolve; });
  await page.route("**/mock-controller/projects/demo/composer/decision", async (route) => {
    const request = route.request().postDataJSON();
    decisions.push(request);
    await decision;
    await route.fulfill({ json: request.prefix === prefix ? { decision: "send", intent: "revision", prefix } : { decision: "wait" } });
  });
  await page.route(intents, async (route) => {
    deliveries.push(route.request().postDataJSON());
    await acknowledgement;
    await acknowledge(route);
  });
  await mountComposer(page);
  const input = page.getByTestId("chat-input");
  const status = page.getByTestId("chat-continuous-typing");
  await expect(input).toBeFocused();
  await page.keyboard.type(prefix);
  await expect.poll(() => decisions.length).toBe(1);
  expect(decisions[0]).toEqual({ prefix, suffix: "", credentialId: "personal", classifyIntent: true });

  // Keyboard input here must use the live selection. Clicking again could mask
  // a focus loss or a caret reset after removing the acknowledged prefix.
  await page.keyboard.type(" Also check");
  releaseDecision();
  await expect(status).toHaveAttribute("data-phase", "pending");
  await expect(page.getByTestId("chat-continuous-typing-prefix")).toHaveText(prefix);
  await page.keyboard.type(" the sidebar");
  await expect.poll(() => deliveries.length).toBe(1);
  expect(deliveries[0]).toMatchObject({
    mode: "steer", request: { promptText: prefix }, expectedActiveJobId: "job",
    targetAgentHandles: ["octo"], clientSendId: expect.any(String),
  });
  await expect(status).toHaveAttribute("data-phase", "sending");
  const pause = page.getByTestId("chat-continuous-typing-hold");
  await expect(pause).toBeDisabled();
  // Simulate pressing during delivery, without waiting for it to be enabled.
  await pause.click({ force: true });
  await expect(input).toBeFocused();
  await expect(status).toHaveAttribute("data-phase", "sending");
  await page.keyboard.type(" on mobile");
  await expect(input).toHaveText(prefix + " Also check the sidebar on mobile");
  const highlighted = () => page.evaluate(() => Array.from(CSS.highlights.get("instafy-draft") ?? [], String));
  await expect.poll(highlighted).toEqual([prefix]);

  acceptSteer();
  await expect(input).toHaveText("Also check the sidebar on mobile");
  await expect.poll(highlighted).toEqual([]);
  await expect(input).toBeFocused();
  await page.keyboard.type(" screens.");
  await expect(input).toHaveText("Also check the sidebar on mobile screens.");
  expect(deliveries).toHaveLength(1);
  // An early check of the next thought may overlap the slow acknowledgment.
  expect(decisions.filter(check => check.prefix === prefix)).toHaveLength(1);
  expect(decisions.slice(1).every(check => check.prefix.startsWith("Also check"))).toBe(true);

  const paragraph = input.locator("p").first();
  await expect(paragraph).toHaveAttribute("data-sent-text", prefix + " ");
  await turnOff(page);
  await expect(paragraph).not.toHaveAttribute("data-sent-text");
  await expect(input).toBeFocused();
  expect(await input.textContent()).toBe("Also check the sidebar on mobile screens.");
});

for (const raw of ["what shoud we do about teh sidebar", "write the word trvael"]) {
  test(`queues the highlighted text verbatim while typing continues (${raw})`, async ({ page }) => {
    const deliveries: string[] = [];
    let accept!: () => void;
    const receipt = new Promise<void>(resolve => { accept = resolve; });
    await page.route("**/mock-controller/projects/demo/composer/decision", route =>
      route.fulfill({ json: route.request().postDataJSON().prefix === raw
        ? { decision: "send", intent: "request", prefix: raw } : { decision: "wait" } }));
    await page.route(intents, async route => {
      const { request, mode } = route.request().postDataJSON();
      expect(mode).toBe("queue");
      deliveries.push(request.promptText);
      await receipt;
      await acknowledge(route);
    });
    await mountComposer(page);
    const input = page.getByTestId("chat-input");
    const status = page.getByTestId("chat-continuous-typing");
    const next = "then explain why";
    await page.keyboard.type(raw + " " + next);
    await expect(status.getByTestId("chat-continuous-typing-prefix")).toHaveText(raw);
    await expect.poll(() => deliveries).toEqual([raw]);
    await expect(input).toHaveText(raw + " " + next);
    await expect(input).toBeFocused();
    await page.keyboard.type(" it works");
    await expect(input).toHaveText(raw + " " + next + " it works");
    accept();
    await expect(input).toHaveText(next + " it works");
    await expect(input).toBeFocused();
  });
}

async function mountPendingDelivery(page: Page, prefix: string) {
  await page.route("**/mock-controller/projects/demo/composer/decision", (route) =>
    route.fulfill({ json: route.request().postDataJSON().prefix.startsWith(prefix)
      ? { decision: "send", intent: "request", prefix }
      : { decision: "wait" } }));
  let accept!: () => void;
  const acknowledgement = new Promise<void>((resolve) => { accept = resolve; });
  await page.route(intents, async (route) => {
    await acknowledgement;
    await acknowledge(route);
  });
  await mountComposer(page);
  const input = page.getByTestId("chat-input");
  const paragraph = input.locator("p").first();
  // Measure real glyphs and the native selection, not the editor's bounding
  // box, which stays fixed even if the draft jumps back to the left margin.
  const positions = (offset: number) => input.evaluate((element, index) => {
    const doc = element.ownerDocument;
    const text = doc.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode();
    const selection = doc.getSelection();
    if (!(text instanceof Text) || !selection?.isCollapsed ||
      selection.focusNode !== text || selection.focusOffset !== text.length) {
      throw new Error("Expected an end caret in the live draft");
    }
    const first = doc.createRange();
    first.setStart(text, index);
    first.setEnd(text, index + 1);
    const caret = selection.getRangeAt(0).getBoundingClientRect();
    if (!caret.height) throw new Error("Expected a visible caret");
    const rect = first.getBoundingClientRect();
    return {
      first: rect.x, top: rect.top, caret: caret.x, left: element.getBoundingClientRect().x,
      lineHeight: parseFloat(getComputedStyle(element).lineHeight),
    };
  }, offset);

  return { input, paragraph, positions, accept };
}

test("acknowledged text preserves the unsent word and caret positions until the word wraps", async ({ page }) => {
  await page.setViewportSize({ width: 340, height: 640 });
  const prefix = "Change the sidebar title.";
  const word = "accessibilityImprovements";
  const start = word.slice(0, 3);
  await page.emulateMedia({ reducedMotion: "reduce" });
  const { input, paragraph, positions, accept } = await mountPendingDelivery(page, prefix);
  await page.keyboard.type(prefix + " " + start);
  await expect(page.getByTestId("chat-continuous-typing")).toHaveAttribute("data-phase", "sending");
  expect(await input.textContent()).toBe(prefix + " " + start);
  const before = await positions(prefix.length + 1);
  expect(before.first).toBeGreaterThan(before.left + 50);
  accept();
  await expect(paragraph).toHaveAttribute("data-sent-text", prefix + " ");
  expect(await input.textContent()).toBe(start);
  const sent = await paragraph.evaluate((p) => {
    const style = getComputedStyle(p, "::before");
    return { text: style.content, color: style.color, draftColor: getComputedStyle(p).color };
  });
  expect(sent.text).toContain(prefix);
  expect(sent.color).not.toBe(sent.draftColor);
  const after = await positions(0);
  expect(Math.abs(after.first - before.first)).toBeLessThan(1);
  expect(Math.abs(after.caret - before.caret)).toBeLessThan(1);

  // Keep the first word unbroken so the entire editable draft eventually
  // moves onto the next line. Clearing the gray line must not re-indent it.
  await page.keyboard.type(word.slice(start.length), { delay: 35 });
  await expect(paragraph).not.toHaveAttribute("data-sent-text");
  expect(await paragraph.evaluate(p => p.getAnimations().length)).toBe(0);
  const wrapped = await positions(0);
  expect(Math.abs(wrapped.first - wrapped.left)).toBeLessThan(1);
  await turnOff(page);
  const ordinary = await positions(0);
  expect(Math.abs(wrapped.first - ordinary.first)).toBeLessThan(1);
  expect(Math.abs(wrapped.caret - ordinary.caret)).toBeLessThan(1);
  expect(await input.textContent()).toBe(word);
  await expect(input).toBeFocused();
});

test("a completed row rises while its sent tail stays beside the live draft", async ({ page }) => {
  await page.setViewportSize({ width: 340, height: 640 });
  const prefix = "make the button blue on mobile screens please";
  const { input, paragraph, positions, accept } = await mountPendingDelivery(page, prefix);
  await page.keyboard.type(prefix + " also keep");
  await expect(page.getByTestId("chat-continuous-typing")).toHaveAttribute("data-phase", "sending");
  const before = await positions(prefix.length + 1);
  accept();
  await expect(input).toHaveText("also keep");
  await expect(paragraph).not.toHaveAttribute("data-clearing-text");
  const tail = await paragraph.getAttribute("data-sent-text");
  expect(tail).toBeTruthy();
  expect(tail).not.toBe(prefix + " ");
  expect((prefix + " ").endsWith(tail!)).toBe(true);
  const after = await positions(0);
  expect(Math.abs(after.first - before.first)).toBeLessThan(1);
  expect(Math.abs(after.caret - before.caret)).toBeLessThan(1);
  expect(before.top - after.top).toBeCloseTo(before.lineHeight, 0);
  await page.keyboard.type(" typing");
  await page.keyboard.press("ControlOrMeta+a");
  expect(await input.evaluate(() => getSelection()?.toString())).toBe("also keep typing");
});

test("narrowing after delivery keeps the mixed row aligned without motion", async ({ page }) => {
  const narrow = { width: 340, height: 640 };
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize(narrow);
  const prefix = "make the button blue on mobile screens please";
  const { input, paragraph, positions, accept } = await mountPendingDelivery(page, prefix);
  await page.keyboard.type(prefix + " also keep");
  await expect(page.getByTestId("chat-continuous-typing")).toHaveAttribute("data-phase", "sending");
  // Compare identical widths, once before delivery and once after a trip
  // through a wide pane where the entire gray prefix fits on one line.
  const before = await positions(prefix.length + 1);
  await page.setViewportSize({ width: 830, height: 640 });
  accept();
  await expect(paragraph).toHaveAttribute("data-sent-text", prefix + " ");
  // Give ResizeObserver a wide frame before switching back to the same size.
  await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  await page.setViewportSize(narrow);
  await expect(paragraph).not.toHaveAttribute("data-sent-text", prefix + " ");
  const after = await positions(0);
  expect(Math.abs(after.first - before.first)).toBeLessThan(1);
  expect(Math.abs(after.caret - before.caret)).toBeLessThan(1);
  expect(before.top - after.top).toBeCloseTo(before.lineHeight, 0);
  expect(await paragraph.evaluate(p => p.getAnimations().length)).toBe(0);
  await expect(input).toBeFocused();
  await expect(input).toHaveText("also keep");
});

test("clearing the final row restores the placeholder and accepts a fresh thought", async ({ page }) => {
  const prefix = "use a blue background";
  const { input, paragraph, accept } = await mountPendingDelivery(page, prefix);
  await page.keyboard.type(prefix);
  await expect(page.getByTestId("chat-continuous-typing")).toHaveAttribute("data-phase", "sending");
  accept();
  await expect(input).toHaveText("");
  await expect(page.getByText("Ask Octo", { exact: true })).toBeVisible();
  await expect(paragraph).not.toHaveAttribute("data-sent-text");
  await expect(paragraph).not.toHaveAttribute("data-clearing-text");
  await expect(input).toBeFocused();
  await page.keyboard.type("and take a look");
  await expect(input).toHaveText("and take a look");
});

for (const { prefix, intent, mode, multi, agent } of [
  { prefix: "half as many paragraphs please", intent: "revision", mode: "steer", multi: true, agent: "sage" },
  { prefix: "Make it a separate project to audit the receipts.", intent: "request", mode: "queue", multi: false, agent: "octo" },
] as const) {
  test(`Auto trusts the model to ${mode} “${prefix}”`, async ({ page }) => {
    const deliveries: SendIntent[] = [];
    await page.route("**/mock-controller/projects/demo/composer/decision", async route => {
      const body = route.request().postDataJSON();
      expect(body).toMatchObject({ prefix, classifyIntent: true });
      if (multi) expect(body.candidates).toEqual(["octo", "sage"]);
      await route.fulfill({ json: { decision: "send", prefix, intent, recipient: multi ? 1 : undefined } });
    });
    await page.route(intents, async route => {
      deliveries.push(route.request().postDataJSON());
      await acknowledge(route);
    });
    await mountComposer(page, multi);
    await page.keyboard.type(prefix);
    await expect(page.getByTestId("chat-input")).toHaveText("");
    expect(deliveries).toMatchObject([{ mode, targetAgentHandles: [agent], request: { promptText: prefix } }]);
    expect(deliveries[0].expectedActiveJobId).toBe(mode === "steer" ? "job" : undefined);
  });
}

test("a send decision without an intent keeps the draft on hold", async ({ page }) => {
  const prefix = "Make it shorter.";
  const deliveries: SendIntent[] = [];
  await page.route("**/mock-controller/projects/demo/composer/decision", async route => {
    expect(route.request().postDataJSON()).toMatchObject({ prefix, classifyIntent: true });
    await route.fulfill({ json: { decision: "send", prefix } });
  });
  await page.route(intents, async route => {
    deliveries.push(route.request().postDataJSON());
    await acknowledge(route);
  });
  await mountComposer(page);
  await page.keyboard.type(prefix);
  await expect(page.getByTestId("chat-continuous-typing")).toHaveAttribute("data-phase", "held");
  await expect(page.getByTestId("chat-input")).toHaveText(prefix);
  expect(deliveries).toEqual([]);
});

test("a spaced correction after an acknowledged request steers the same run", async ({ page }) => {
  const request = "describe paris";
  const correction = "no i meant tokyo";
  const deliveries: string[] = [];
  await page.route("**/mock-controller/projects/demo/composer/decision", async route => {
    const { prefix } = route.request().postDataJSON();
    await route.fulfill({ json: [request, correction].includes(prefix)
      ? { decision: "send", intent: prefix === correction ? "revision" : "request", prefix } : { decision: "wait" } });
  });
  await page.route(intents, async route => {
    const { request, mode } = route.request().postDataJSON();
    expect(mode).toBe(deliveries.length ? "steer" : "queue");
    deliveries.push(request.promptText.trim());
    await acknowledge(route);
  });
  await mountComposer(page);
  const input = page.getByTestId("chat-input");
  await page.keyboard.type(request);
  await expect.poll(() => deliveries).toEqual([request]);
  await expect(input).toHaveText("");
  await page.keyboard.type(" " + correction, { delay: 95 });
  await expect.poll(() => deliveries).toEqual([request, correction]);
  await expect(input).toHaveText("");
  await expect(input).toBeFocused();
});

test("nonstop typing queues two complete thoughts and preserves an unfinished third", async ({ page }) => {
  const first = "use navy";
  const second = "also keep the title centered in the header";
  const unfinished = "then for the mobile menu I want";
  const checked: string[] = [];
  const deliveries: SendIntent[] = [];
  await page.route("**/mock-controller/projects/demo/composer/decision", async (route) => {
    const { prefix } = route.request().postDataJSON();
    checked.push(prefix);
    // A snapshot can end mid-word. Require the next thought's first complete
    // word, and return only the preceding thought, never the partial snapshot.
    const ready = prefix.startsWith(first + " also ") ? first
      : prefix.startsWith(second + " then ") ? second
      : null;
    await route.fulfill({ json: ready ? { decision: "send", intent: "request", prefix: ready } : { decision: "wait" } });
  });
  await page.route(intents, async (route) => {
    deliveries.push(route.request().postDataJSON());
    await acknowledge(route);
  });
  await mountComposer(page);
  const input = page.getByTestId("chat-input");
  await expect(input).toBeFocused();
  // One uninterrupted keystroke stream crosses the analysis and delivery timers.
  await page.keyboard.type([first, second, unfinished].join(" "), { delay: 55 });
  expect(deliveries.length).toBeGreaterThan(0);

  await expect.poll(() => checked.includes(unfinished), { timeout: 8_000 }).toBe(true);
  await expect(page.getByTestId("chat-continuous-typing")).toHaveAttribute("data-phase", "idle");
  expect(deliveries.map(intent => intent.mode)).toEqual(["queue", "queue"]);
  expect(deliveries.map(intent => intent.request.promptText)).toEqual([first, second]);
  expect(new Set(deliveries.map(intent => intent.clientSendId)).size).toBe(2);
  await expect(input.locator("p").first()).toHaveAttribute("data-sent-text", first + " " + second + " ");
  expect(await input.textContent()).toBe(unfinished);
  await expect(input).toBeFocused();
  const textBeforeCaret = await input.evaluate((element) => {
    const selection = element.ownerDocument.getSelection();
    if (!selection?.isCollapsed || !selection.focusNode || !element.contains(selection.focusNode)) return null;
    const range = element.ownerDocument.createRange();
    range.selectNodeContents(element);
    range.setEnd(selection.focusNode, selection.focusOffset);
    return range.toString();
  });
  expect(textBeforeCaret).toBe(unfinished);
});

// The hook fixture above doesn't include the real inline toolbar or its
// container queries. Exercise the full surface for alignment and reflow.
for (const width of [1024, 360]) {
  test(`continuous composer keeps the caret, placeholder and actions aligned at ${width}px`, async ({ page }) => {
    for (const [path, body] of Object.entries(RUN_STOP_FIXTURE_STUBS)) {
      await page.route(`**${path}*`, route => route.fulfill({ contentType: "application/javascript", body }));
    }
    await page.setViewportSize({ width, height: 700 });
    const layout = width > 640 ? "placement=header" : "navigation=compact";
    await page.goto(`/tests/fixtures/conversation-view-tabs/index.html?context=composer&queue=0&continuous=project-reviewer&ghost=+next&${layout}`);
    const input = page.getByTestId("chat-input");
    const control = page.getByTestId("chat-continuous-typing-hold");
    const send = page.getByTestId("chat-send-button");
    const bounds = (el: Element) => {
      const { x, y, width, height } = el.getBoundingClientRect();
      return { x, width, center: y + height / 2 };
    };
    await expect(control).toHaveAccessibleName("Pause auto-send to @project-reviewer");
    await page.evaluate(() => document.fonts.ready);
    const placeholder = await page.locator("[data-chat-placeholder]").evaluate(bounds);
    await input.pressSequentially("This is what i see");
    const line = await input.locator("p").evaluate(bounds);
    expect(line).toEqual(placeholder);
    const text = await input.locator("p span").first().evaluate(bounds);
    await expect(page.locator(".chat-autocomplete-tail")).toBeVisible();
    const ghost = await page.locator(".chat-autocomplete-tail").evaluate(bounds);
    expect(await page.locator(".chat-autocomplete-tail").evaluate(el => getComputedStyle(el, "::after").content)).toBe("none");
    expect(Math.abs(text.center - ghost.center)).toBeLessThanOrEqual(1);
    expect(Math.abs(text.x + text.width - ghost.x)).toBeLessThanOrEqual(1);
    const action = await control.evaluate(bounds);
    const manual = await send.evaluate(bounds);
    expect(action.center).toBe(manual.center);
    if (width > 640) {
      expect(line.center).toBe(manual.center);
      expect((await page.getByTestId("composer-action-menu-trigger").evaluate(bounds)).center).toBe(line.center);
      expect(manual.x - action.x - action.width).toBeLessThanOrEqual(8);
    } else {
      expect(line.center).toBeLessThan(action.center);
      expect(action.x + action.width).toBeLessThan(manual.x);
    }
    await control.press("Enter");
    await expect(control).toHaveAccessibleName("Resume auto-send");
    expect(await input.locator("p").evaluate(bounds)).toEqual(line);
    expect(await control.evaluate(bounds)).toEqual(action);
    await expect(input).toHaveText("This is what i see");
  });
}

test("holding a highlighted thought and switching off leaves an editable mobile draft", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  const prefix = "Change the title.";
  await page.route("**/mock-controller/projects/demo/composer/decision", route =>
    route.fulfill({ json: { decision: "send", intent: "request", prefix } }));
  await mountComposer(page);
  const input = page.getByTestId("chat-input");
  await page.keyboard.type(prefix);
  const status = page.getByTestId("chat-continuous-typing");
  await expect(status).toHaveAttribute("data-phase", "pending");
  const button = page.getByTestId("chat-continuous-typing-hold");
  const shape = (element: Element) => {
    const { width, height } = element.getBoundingClientRect();
    return { width, height, radius: getComputedStyle(element).borderRadius };
  };
  const toolbarButton = await page.getByTestId("composer-action-menu-trigger").evaluate(shape);
  const active = await button.evaluate(shape);
  expect(active.width).toBe(64);
  await expect(button).toHaveText("Auto");
  expect(active.height).toBe(toolbarButton.height);
  expect(active.radius).toBe(toolbarButton.radius);
  const icon = button.locator("svg");
  await expect(icon).toBeVisible();
  await expect(status).toHaveAttribute("title", /Pause auto-send/);
  await expect(button).toHaveAccessibleName(/Pause auto-send/);
  await button.click();
  await expect(status).toHaveAttribute("data-phase", "held");
  await expect(button).toHaveAccessibleName("Resume auto-send");
  await expect(status).toHaveAttribute("title", /Resume auto-send/);
  await expect(button).toHaveText("Auto");
  expect(await button.evaluate(shape)).toEqual(active);
  await expect.poll(() => page.evaluate(() => CSS.highlights.has("instafy-draft"))).toBe(false);
  await button.press("Space");
  await expect(button).toHaveAccessibleName(/Pause auto-send/);
  await expect(input).toBeFocused();
  await turnOff(page);
  await expect(status).toHaveCount(0);
  await expect(input).toBeFocused();
  await page.keyboard.type(" Only here.");
  await expect(input).toHaveText(prefix + " Only here.");
});

test("the Auto warning explains a blocked draft without moving the editor or resuming", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await mountComposer(page);
  const input = page.getByTestId("chat-input");
  const button = page.getByTestId("chat-continuous-typing-hold");
  const status = page.getByTestId("chat-continuous-typing");
  await page.keyboard.type("actually");
  const editorBox = await input.boundingBox();
  const buttonBox = await button.boundingBox();
  await page.keyboard.type(" wait");
  await expect(status).toHaveAttribute("data-state", "attention");
  await expect(button).toHaveAccessibleDescription(/Edit or clear/);
  expect(await input.boundingBox()).toEqual(editorBox);
  expect(await button.boundingBox()).toEqual(buttonBox);
  await button.press("Space");
  const dialog = page.getByRole("dialog", { name: "Auto-send" });
  await expect(dialog).toContainText("Edit or clear");
  await expect(dialog.getByRole("button", { name: "Resume Auto" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(status).toHaveAttribute("data-phase", "held");
  await expect(input).toHaveText("actually wait");
  await input.click();
  await input.press("End");
  await input.press("Backspace");
  await expect(button).toHaveAccessibleName("Resume auto-send");
  expect(await button.boundingBox()).toEqual(buttonBox);
});

test("opening the Auto warning never retries a check until Resume Auto is pressed", async ({ page }) => {
  let checks = 0;
  await page.route("**/mock-controller/projects/demo/composer/decision", route =>
    route.fulfill({ json: ++checks === 1 ? { decision: "unavailable" } : { decision: "wait" } }));
  await mountComposer(page);
  const input = page.getByTestId("chat-input");
  await page.keyboard.type("Describe the mountains");
  const button = page.getByRole("button", { name: "Auto-send needs attention" });
  await button.click();
  const dialog = page.getByRole("dialog", { name: "Auto-send" });
  await expect(dialog).toContainText("Draft check unavailable.");
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(dialog).toBeHidden();
  await button.click();
  expect(checks).toBe(1);
  await dialog.getByRole("button", { name: "Resume Auto" }).click();
  await expect(dialog).toBeHidden();
  await expect.poll(() => checks).toBe(2);
  await expect(input).toHaveText("Describe the mountains");
  await expect(input).toBeFocused();
});

test("pressing Auto-send preserves a mid-word caret through pause and resume", async ({ page }) => {
  await mountComposer(page);
  const input = page.getByTestId("chat-input");
  const button = page.getByTestId("chat-continuous-typing-hold");
  await page.keyboard.type("cat");
  await page.keyboard.press("ArrowLeft");
  await button.click();
  await expect(button).toHaveAccessibleName("Resume auto-send");
  await expect(input).toBeFocused();
  await page.keyboard.type("r");
  await expect(input).toHaveText("cart");
  await button.click();
  await expect(button).toHaveAccessibleName("Pause auto-send");
  await expect(input).toBeFocused();
  await page.keyboard.type("e");
  await expect(input).toHaveText("caret");
});

test("a new question with supporting prose can leave the last specialist without asking for a name", async ({ page }) => {
  const deliveries: SendIntent[] = [];
  const question = "could you tell me what the weather is?";
  const context = "  I need help deciding what to wear";
  await page.route("**/mock-controller/projects/demo/composer/decision", async route => {
    const { prefix, candidates, defaultCandidate, wholeRequest, recent } = route.request().postDataJSON();
    if (candidates) {
      expect(wholeRequest).toBe(false);
      expect(candidates[defaultCandidate]).toBe("octo");
      expect(recent).toBe("Last recipient #1: review this query");
    } else {
      expect(recent).toBeUndefined();
    }
    await route.fulfill({ json: { decision: "send", intent: "request", prefix, recipient: defaultCandidate } });
  });
  await page.route(intents, async route => {
    deliveries.push(route.request().postDataJSON());
    await acknowledge(route);
  });
  await mountComposer(page, true);
  const input = page.getByTestId("chat-input");
  await page.keyboard.type("@sage review this query");
  await expect(input).toHaveText("", { timeout: 5000 });
  expect(deliveries[0].targetAgentHandles).toEqual(["sage"]);
  await page.keyboard.type(question);
  await expect(page.getByTestId("chat-continuous-typing-prefix")).toHaveText(question);
  await page.keyboard.type(context);
  await expect(page.getByTestId("chat-continuous-typing-prefix")).toHaveText(question + context);
  await expect(input).toHaveText("", { timeout: 5000 });
  expect(deliveries).toHaveLength(2);
  expect(deliveries[1]).toMatchObject({
    targetAgentHandles: ["octo"], request: { promptText: question + context },
  });
});

test("Auto reuses the same decision only once the predicted ending is really typed", async ({ page }) => {
  const first = "what is the biggest city in norway";
  const tail = "what is the difference between a primary key and a";
  const insert = " foreign key?";
  const checks: string[] = [];
  const deliveries: SendIntent[] = [];
  await page.route("**/mock-controller/projects/demo/composer/decision", async route => {
    const body = route.request().postDataJSON();
    checks.push(body.prefix);
    expect(body).toMatchObject({ predict: true, multiRequest: true, classifyIntent: true });
    await route.fulfill({ json: {
      decision: "send", prefix: first, recipient: 0, intent: "request",
      prediction: { insert, recipient: 1, intent: "request" },
    } });
  });
  await page.route(intents, async route => {
    deliveries.push(route.request().postDataJSON());
    await acknowledge(route);
  });
  await mountComposer(page, true, true);
  const input = page.getByTestId("chat-input");
  const hint = page.locator(".chat-autocomplete-tail");
  await input.focus();
  await page.keyboard.type(first + " " + tail);
  await expect(input).toHaveText(tail);
  await expect(hint).toBeVisible();
  await expect(hint).toHaveText("foreign key?");
  expect(deliveries.map(d => d.request.promptText)).toEqual([first]);
  await page.keyboard.type(" for", { delay: 50 });
  await expect(hint).toHaveText("eign key?");
  await page.keyboard.type("eign key?", { delay: 50 });
  await expect(hint).toHaveCount(0);
  await expect(input).toHaveText(tail + insert);
  await expect(page.getByTestId("chat-continuous-typing")).toHaveAttribute("data-phase", "pending");
  expect(deliveries).toHaveLength(1);
  await expect(input).toHaveText("");
  expect(checks).toEqual([first + " " + tail]);
  expect(deliveries.map(d => [d.targetAgentHandles[0], d.request.promptText])).toEqual([
    ["octo", first], ["sage", tail + insert],
  ]);
});

test("typing the predicted ending during inference survives the first receipt without Tab", async ({ page }) => {
  const first = "what color is snow";
  const second = "what is a primary";
  const checks: string[] = [];
  const deliveries: SendIntent[] = [];
  let release!: () => void;
  const response = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/mock-controller/projects/demo/composer/decision", async route => {
    checks.push(route.request().postDataJSON().prefix);
    await response;
    await route.fulfill({ json: checks.length === 1 ? {
      decision: "send", prefix: first, recipient: 0, intent: "request",
      prediction: { insert: " key", recipient: 1, intent: "request" },
    } : { decision: "wait" } });
  });
  await page.route(intents, async route => {
    deliveries.push(route.request().postDataJSON());
    await acknowledge(route);
  });
  await mountComposer(page, true, true);
  const input = page.getByTestId("chat-input");
  await input.focus();
  await page.keyboard.type(first + " " + second + " ");
  await expect.poll(() => checks).toEqual([first + " " + second]);
  await page.keyboard.type("key", { delay: 50 });
  release();
  await expect(input).toHaveText(second + " key");
  expect(deliveries.map(d => d.request.promptText)).toEqual([first]);
  await expect(input).toHaveText("");
  expect(deliveries.map(d => [d.targetAgentHandles[0], d.request.promptText])).toEqual([
    ["octo", first], ["sage", second + " key"],
  ]);
  expect(checks).toHaveLength(1);
});

test("one decision can deliver three independent requests to two agents in order", async ({ page }) => {
  const parts = ["why are there duplicate invoices", "which shade looks good with navy", "what is a primary key"];
  const stream = parts.join(" ");
  const checks: string[] = [];
  const deliveries: SendIntent[] = [];
  await page.route("**/mock-controller/projects/demo/composer/decision", async route => {
    const { prefix, multiRequest, candidates } = route.request().postDataJSON();
    checks.push(prefix);
    expect(multiRequest).toBe(true);
    expect(candidates).toEqual(["octo", "sage"]);
    await route.fulfill({ json: {
      decision: "send", intent: "request", prefix: parts[0], recipient: 1,
      additional: [
        { prefix: parts[1], recipient: 0, intent: "request" },
        { prefix: parts[2], recipient: 1, intent: "request" },
      ],
    } });
  });
  const input = page.getByTestId("chat-input");
  await page.route(intents, async route => {
    await expect(input).toHaveText(parts.slice(deliveries.length).join(" "));
    deliveries.push(route.request().postDataJSON());
    await acknowledge(route);
  });
  await mountComposer(page, true);
  await input.focus();
  await page.keyboard.type(stream);
  await expect(input).toHaveText("", { timeout: 8000 });
  await expect(input).toBeFocused();
  expect(checks).toEqual([stream]);
  expect(deliveries.map(d => [d.mode, d.targetAgentHandles[0], d.request.promptText])).toEqual([
    ["queue", "sage", parts[0]], ["queue", "octo", parts[1]], ["queue", "sage", parts[2]],
  ]);
  expect(new Set(deliveries.map(d => d.clientSendId)).size).toBe(3);
});

test("one check splits unpunctuated questions and only the confirmed words leave the composer", async ({ page }) => {
  const first = "why are there duplicate invoices";
  const second = "which shade looks good with navy";
  const stream = first + " " + second;
  const checks: string[] = [];
  const deliveries: SendIntent[] = [];
  await page.route("**/mock-controller/projects/demo/composer/decision", async route => {
    const { prefix, candidates, wholeRequest, classifyIntent } = route.request().postDataJSON();
    expect(classifyIntent).toBe(true);
    expect(wholeRequest).toBe(false);
    expect(candidates).toEqual(["octo", "sage"]);
    checks.push(prefix);
    await route.fulfill({ json: { decision: "send", intent: "request", prefix: prefix === stream ? first : prefix,
      recipient: prefix === stream ? 1 : 0 } });
  });
  const input = page.getByTestId("chat-input");
  await page.route(intents, async route => {
    deliveries.push(route.request().postDataJSON());
    await expect(input).toHaveText(deliveries.length === 1 ? stream : second);
    await acknowledge(route);
  });
  await mountComposer(page, true);
  await input.focus();
  // Capture short previews in the browser so neither can pass between polls.
  const previews = await page.getByTestId("chat-continuous-typing").evaluateHandle(control => {
    const seen: string[] = [];
    const observer = new MutationObserver(() => {
      const text = control.querySelector('[data-testid="chat-continuous-typing-prefix"]')?.textContent;
      if (text) seen.push(text);
    });
    observer.observe(control, { attributeFilter: ["data-phase"] });
    return { stop() { observer.disconnect(); return seen; } };
  });
  await page.keyboard.type(stream);
  await expect(input).toHaveText("", { timeout: 8000 });
  await expect(input).toBeFocused();
  expect(await previews.evaluate(p => p.stop())).toEqual([first, second]);
  await previews.dispose();
  expect(checks).toEqual([stream, second]);
  expect(deliveries).toMatchObject([
    { targetAgentHandles: ["sage"], request: { promptText: first } },
    { targetAgentHandles: ["octo"], request: { promptText: second } },
  ]);
});

test("plain recipient names stay editable and Correct last message targets the acknowledged agent", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  const deliveries: SendIntent[] = [];
  const checks: string[] = [];
  const recipients: string[] = [];
  const status = page.getByTestId("chat-continuous-typing");
  await page.route("**/mock-controller/projects/demo/composer/decision", async route => {
    const { prefix } = route.request().postDataJSON();
    checks.push(prefix);
    await route.fulfill({ json: { decision: "send", intent: deliveries.length === 2 ? "revision" : "request", prefix } });
  });
  await page.route(intents, async route => {
    const recipient = status.getByTestId("chat-continuous-typing-recipient");
    await expect(recipient).toBeVisible();
    expect(await recipient.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    recipients.push(await recipient.innerText());
    await expect(status.getByRole("status")).toContainText(recipients.at(-1)!);
    deliveries.push(route.request().postDataJSON());
    await acknowledge(route);
  });
  await mountComposer(page, true);
  const input = page.getByTestId("chat-input");
  await input.focus();
  await page.keyboard.type("@sage choose a color then @octo name a city");
  await expect(input).toHaveText("", { timeout: 8000 });
  expect(recipients).toEqual(["@sage", "@octo"]);
  await expect(status.getByTestId("chat-continuous-typing-recipient")).toHaveCount(0);
  expect(checks).toEqual(["choose a color", "name a city"]);
  expect(deliveries).toMatchObject([
    { targetAgentHandles: ["sage"], mode: "queue", request: { promptText: "@sage choose a color" } },
    { targetAgentHandles: ["octo"], mode: "queue", request: { promptText: "@octo name a city" } },
  ]);
  await page.getByTestId("composer-action-menu-trigger").click();
  await page.getByTestId("composer-action-menu-correct-last").click();
  await expect(input).toBeFocused();
  await expect(input).toHaveText("@octo No, I meant");
  await page.keyboard.type("a country");
  await expect(input).toHaveText("", { timeout: 6500 });
  expect(deliveries).toHaveLength(3);
  expect(deliveries[2]).toMatchObject({
    targetAgentHandles: ["octo"], mode: "steer", expectedActiveJobId: "job",
    request: { promptText: "@octo No, I meant a country" },
  });
});

test("an in-flight steer reconciles the same intent and removes the prefix only after it applies", async ({ page }) => {
  const prefix = "Change it to blue.";
  const requests: SendIntent[] = [];
  let release!: () => void;
  const applied = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/mock-controller/projects/demo/composer/decision", route =>
    route.fulfill({ json: { decision: "send", intent: "revision", prefix } }));
  await page.route(intents, async route => {
    requests.push(route.request().postDataJSON());
    if (requests.length === 1) return acknowledge(route, "pending");
    await applied;
    return acknowledge(route);
  });
  await mountComposer(page);
  const input = page.getByTestId("chat-input");
  await page.keyboard.type(prefix);
  await expect.poll(() => requests.length).toBe(2);
  expect(requests[0]).toMatchObject({
    mode: "steer", clientSendId: expect.any(String), expectedActiveJobId: "job",
    request: { promptText: prefix }, targetAgentHandles: ["octo"],
  });
  expect(requests[1]).toEqual(requests[0]);
  await page.keyboard.type(" Also check");
  await expect(input).toHaveText(prefix + " Also check");
  release();
  await expect(input).toHaveText("Also check");
  await expect(input).toBeFocused();
  expect(requests).toHaveLength(2);
});

test.describe("touchscreen composer", () => {
  test.use({ hasTouch: true, viewport: { width: 360, height: 640 } });

  test("reconnecting after a lost queue receipt keeps the editable draft paused", async ({ page, context }) => {
    const prefix = "Describe Paris.";
    const requests: SendIntent[] = [];
    await page.route("**/mock-controller/projects/demo/composer/decision", route =>
      route.fulfill({ json: { decision: "send", intent: "request", prefix } }));
    await page.route(intents, async route => {
      requests.push(route.request().postDataJSON());
      await context.setOffline(true);
      await route.abort("internetdisconnected");
    });
    await mountComposer(page);
    const input = page.getByTestId("chat-input");
    const status = page.getByTestId("chat-continuous-typing");
    await page.keyboard.type(prefix);
    await expect(status).toHaveAttribute("data-phase", "held");
    await expect(input).toHaveText(prefix);
    const warning = page.getByRole("button", { name: "Auto-send needs attention" });
    await warning.tap();
    const details = page.getByRole("dialog", { name: "Auto-send" });
    await expect(details).toContainText("Delivery unconfirmed");
    await expect(details.getByRole("button", { name: "Resume Auto" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(details).toBeHidden();
    await input.click();
    await input.press("End");
    await context.setOffline(false);
    await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(true);
    await page.keyboard.type(" Also check");
    await expect(status).toHaveAttribute("data-phase", "held");
    await expect(input).toHaveText(prefix + " Also check");
    await expect(input).toBeFocused();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ mode: "queue", request: { promptText: prefix } });
    expect(requests[0]).not.toHaveProperty("expectedActiveJobId");
  });

  test("tapping pause keeps a mid-word caret and the touch target matches the menu", async ({ page }) => {
    await mountComposer(page);
    const button = page.getByTestId("chat-continuous-typing-hold");
    const input = page.getByTestId("chat-input");
    const height = (element: Element) => element.clientHeight;
    expect(await button.evaluate(height)).toEqual(await page.getByTestId("composer-action-menu-trigger").evaluate(height));
    expect(await button.evaluate(height)).toBeGreaterThanOrEqual(44);
    expect((await button.boundingBox())?.width).toBeGreaterThanOrEqual(44);
    await page.keyboard.type("cat");
    await page.keyboard.press("ArrowLeft");
    await button.tap();
    await expect(input).toBeFocused();
    await page.keyboard.type("r");
    await expect(input).toHaveText("cart");
  });
});
