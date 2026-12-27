import { expect, test, type Locator, type Page } from "@playwright/test";

import { resolveViteReactDependencies } from "./viteComponentDependencies.js";

const FIXTURE_PATH = "/__chat-message-reading-fixture__";
const IDENTIFIER = "r".repeat(70);
const COMMAND = String.raw`node ./tools/check.mjs --workspace "./demo project" --pattern "alpha\\beta" --filter "reader layout" --report "./artifacts/reading.json"`;
const MULTILINE = 'echo "first"\n  echo "second"';
const CONTENT = [
  "First paragraph explains the change in plain language.",
  "Second paragraph gives the next useful detail.",
  "**Reading details.**",
  "Use `flag` for the check.",
  `Identifier \`${IDENTIFIER}\`.`,
  `Run \`${COMMAND}\`.`,
  `Run \`${COMMAND}\`, then inspect the result.`,
  `Inspect \`${MULTILINE}\`.`,
  [
    "| Option | Availability | Accessibility | Cancellation | Total | Details |",
    "| --- | --- | --- | --- | ---: | --- |",
    "| North | Morning | Step-free | Refundable | $80 | `north.txt:2` |",
    "| South | `hours.txt:1` | `entry.txt:2` | `terms.txt:3` | $90 | `south.txt:4` |",
  ].join("\n"),
].join("\n\n");

async function mountFixture(page: Page, dark: boolean, options: {
  ownMessage?: { content: string; repeatedQuote: string };
  showAppearance?: boolean;
} = {}): Promise<void> {
  const { ownMessage, showAppearance = false } = options;
  const deps = await resolveViteReactDependencies(page);
  const main = `
    import "/src/styles/tailwind.css";
    import ReactNS from "${deps.react}";
    import ReactDomClientNS from "${deps.reactDomClient}";
    import { MessageContent } from "/src/screens/studio/components/ChatMessageContent.tsx";
    import { ChatBubbleRow } from "/src/screens/studio/components/ChatBubbleRow.tsx";
    import { ChatTypingRows } from "/src/screens/studio/components/ChatTypingRows.tsx";
    import { NotchedMessageShell } from "/src/screens/studio/components/ChatMessageEntries.tsx";
    import { ThemeProvider } from "/src/theme/ThemeProvider.tsx";
    import { PersonalAppearanceSettings } from "/src/screens/studio/components/PersonalAppearanceSettings.tsx";
    const React = ReactNS.default ?? ReactNS;
    const { createRoot } = ReactDomClientNS.default ?? ReactDomClientNS;
    // Both roles use the same message typography as the live transcript.
    const transcript = React.createElement("main", { style: { padding: "16px", container: "chat-transcript / inline-size" } },
      ${ownMessage ? `React.createElement(MessageContent, ${JSON.stringify({ ...ownMessage, isOwnMessage: true })}),` : ""}
      ...["human", "assistant"].map((role) => React.createElement("article", {
        key: role, "data-testid": "reading-" + role,
        style: { width: "100%", maxWidth: "800px", marginBottom: "32px" },
      }, React.createElement(MessageContent, {
        content: ${JSON.stringify(showAppearance ? CONTENT + "\n\n- A list item" : CONTENT)},
        isAssistantReply: role === "assistant",
        isOwnMessage: role === "human",
      }))),
    );
    const draft = (testId, content) => React.createElement(ChatBubbleRow, { testId },
      React.createElement(NotchedMessageShell, { className: "chat-reply-draft pr-2" },
        React.createElement(MessageContent, { isReplyDraft: true, content })));
    const firstLine = React.createElement("section", { "data-chat-identity-layout": "solo" },
      React.createElement(ChatTypingRows, {
        identityLayout: "solo", sendingMessage: true, keepStatusWhileSending: true,
        isAssistantTyping: true, typingAgentHandle: "octo", typingAgentAvatarSeed: "octo",
        typingIndicatorState: { phase: "thinking" }, typingStatusLabel: "Thinking…",
      }),
      draft("opening-markup", "**"),
      draft("first-reply", "**Hello"),
      draft("first-marker", "Island birds\\n\\n1."),
      draft("first-item", "Island birds\\n\\n1. Atlantic"),
    );
    createRoot(document.getElementById("root")).render(
      ${showAppearance} ? React.createElement(ThemeProvider, null, React.createElement(PersonalAppearanceSettings), transcript, firstLine) : transcript,
    );`;
  const html = `<!doctype html><html class="${dark ? "dark" : ""}"><head>
    <meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" />
    <script type="module">
      import RefreshRuntime from "/@react-refresh";
      RefreshRuntime.injectIntoGlobalHook(window);
      window.$RefreshReg$ = () => {};
      window.$RefreshSig$ = () => (type) => type;
      window.__vite_plugin_react_preamble_installed__ = true;
    </script>
    <script type="module" src="/@vite/client"></script>
    <script type="module" src="${FIXTURE_PATH}/main.js"></script>
    </head><body class="bg-white text-slate-900 dark:bg-slate-950 dark:text-slate-100"><div id="root"></div></body></html>`;
  const js = (body: string) => ({ contentType: "application/javascript", body });
  await page.route(`**${FIXTURE_PATH}`, (route) => route.fulfill({ contentType: "text/html", body: html }));
  await page.route(`**${FIXTURE_PATH}/main.js`, (route) => route.fulfill(js(main)));
  await page.route("**/src/conversations/ConversationsProvider.tsx*", (route) => route.fulfill(js(
    "export function useConversations() { throw new Error('No conversation data in this fixture'); }",
  )));
  await page.route("**/src/conversations/ConversationMessageMetadata.tsx*", (route) => route.fulfill(js(
    "export function useConversationMessageMetadata() { return { extraAgentHandles: [], resolveConversationLocalId: id => id }; }",
  )));
  await page.route("**/src/workspace/WorkspaceTabsProvider.tsx*", (route) => route.fulfill(js(
    "export function useWorkspaceTabs() { return { openConversationTab(id) { document.body.dataset.opened = id; }, openPanelTab() {}, requestUrlPush() {} }; }",
  )));
  await page.route("**/src/status/useStatus.tsx*", (route) => route.fulfill(js(
    "export function useStatus() { return { showStatus() {} }; }",
  )));
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(FIXTURE_PATH);
  await expect(page.getByTestId("reading-assistant").locator("p").first()).toHaveText(
    "First paragraph explains the change in plain language.",
  );
  await page.evaluate(() => document.fonts.ready);
  expect(errors).toEqual([]);
}

async function expectAttachedPunctuation(code: Locator, expectedText: string, punctuation: string) {
  const result = await code.evaluate((element) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let lastText: Text | null = null;
    while (walker.nextNode()) {
      if (walker.currentNode.textContent?.length) lastText = walker.currentNode as Text;
    }
    const punctuationNode = element.nextSibling;
    if (!lastText || punctuationNode?.nodeType !== Node.TEXT_NODE) {
      throw new Error("Code must have an adjacent punctuation text node");
    }
    const lastCharacter = document.createRange();
    lastCharacter.setStart(lastText, lastText.length - 1);
    lastCharacter.setEnd(lastText, lastText.length);
    const punctuationRange = document.createRange();
    punctuationRange.setStart(punctuationNode, 0);
    punctuationRange.setEnd(punctuationNode, 1);
    const lastRect = lastCharacter.getClientRects()[0];
    const punctuationRect = punctuationRange.getClientRects()[0];
    if (!lastRect || !punctuationRect) throw new Error("Code and punctuation must have visible glyph rectangles");
    const selectedCode = document.createRange();
    selectedCode.selectNodeContents(element);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(selectedCode);
    const selectedText = selection?.toString();
    selection?.removeAllRanges();
    return {
      selectedText,
      punctuation: punctuationNode.textContent,
      sameLine: punctuationRect.top < lastRect.bottom && punctuationRect.bottom > lastRect.top,
      punctuationFollowsCode: punctuationRect.left >= lastRect.left,
    };
  });
  expect(result.selectedText).toBe(expectedText);
  expect(result.punctuation).toBe(punctuation);
  expect(result.sameLine, "punctuation stays on the last code line").toBe(true);
  expect(result.punctuationFollowsCode).toBe(true);
}

test("inline 3D and document references share the text baseline", async ({ page }) => {
  await mountFixture(page, false, {
    ownMessage: { content: "See `marker.glb`, `walk.md` and `a.usdz`.", repeatedQuote: "" },
  });
  for (const width of [1120, 360]) {
    await page.setViewportSize({ width, height: 720 });
    const model = page.locator('button[data-workspace-path="marker.glb"]');
    await expect(model).toBeVisible();
    const positions = await model.evaluate((button) => {
      const paragraph = button.closest("p")!;
      return [...paragraph.querySelectorAll("button[data-workspace-path]")].map((link) => {
        const range = document.createRange();
        range.selectNodeContents(link.querySelector("span")!);
        const label = range.getBoundingClientRect();
        return { top: label.top, bottom: label.bottom, chip: link.getBoundingClientRect().top };
      });
    });
    expect(positions).toHaveLength(3);
    for (const index of [0, 2]) {
      expect(Math.abs(positions[index].top - positions[1].top)).toBeLessThan(1);
      expect(Math.abs(positions[index].bottom - positions[1].bottom)).toBeLessThan(1);
      expect(Math.abs(positions[index].chip - positions[1].chip)).toBeLessThan(1);
    }
  }
});

test("own references expand in a narrow chat and stay visible when the pane grows", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const repeatedQuote = "> From honey\n> The example still uses the old name.";
  await mountFixture(page, false, {
    ownMessage: {
      content: "Compare these.\n[[conversation:rename|Project rename]] · [[thread:release|Release checklist]] · [[thread:example|Example app]]\n" + repeatedQuote,
      repeatedQuote,
    },
  });
  const quote = page.getByTestId("chat-repeated-quote-toggle");
  const reply = page.getByText("The example still uses the old name.");
  await expect(reply).toBeHidden();
  await quote.press("Enter");
  await expect(reply).toBeVisible();
  await expect(quote).toBeFocused();
  const group = page.getByRole("group", { name: "Referenced chats" });
  const references = group.getByTestId("chat-message-inline-reference");
  const toggle = group.getByRole("button");
  await expect(references.first()).toBeVisible();
  await expect(references.last()).toBeHidden();
  await expect(toggle).toHaveAccessibleName("Show 2 more references");
  await toggle.press("Enter");
  await expect(references.last()).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await references.last().press("Enter");
  await expect(page.locator("body")).toHaveAttribute("data-opened", "example");
  expect(await group.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await toggle.press("Space");
  await expect(references.last()).toBeHidden();
  await expect(reply).toBeVisible();
  await page.setViewportSize({ width: 960, height: 640 });
  await expect(toggle).toBeHidden();
  await expect(references.last()).toBeVisible();
});

test("a narrow reply keeps row labels beside the last column as the table scrolls", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await mountFixture(page, false);
  const table = page.getByTestId("reading-assistant").getByRole("region", { name: "Table" });
  const label = table.getByRole("cell", { name: "North", exact: true });
  const start = await label.evaluate(node => node.getBoundingClientRect().left);
  await table.focus();
  await page.keyboard.press("Tab");
  const source = table.locator('button[data-workspace-path="north.txt"]');
  await expect(source).toBeFocused();
  await expect.poll(() => table.evaluate(node => node.scrollLeft)).toBeGreaterThan(0);
  expect(await label.evaluate(node => node.getBoundingClientRect().left)).toBeCloseTo(start, 0);
  await expect(source).toBeInViewport({ ratio: 1 });
  const links = table.locator("tbody tr").last().getByRole("button");
  await links.last().focus();
  for (let index = 2; index >= 0; index--) {
    await page.keyboard.press("Shift+Tab");
    const link = links.nth(index);
    await expect(link).toBeFocused();
    const edge = await label.evaluate(node => node.getBoundingClientRect().right);
    expect(await link.evaluate(node => node.getBoundingClientRect().left)).toBeGreaterThanOrEqual(edge);
  }
  await expect(page.getByTestId("reading-human").getByRole("cell", { name: "North", exact: true })).toHaveCSS("position", "static");
  await page.setViewportSize({ width: 1100, height: 800 });
  await expect(label).toHaveCSS("position", "static");
  await page.setViewportSize({ width: 320, height: 800 });
  await page.addStyleTag({ content: "html { font-size: 24px; }" });
  await expect(label).toHaveCSS("position", "static");
});

test("chat text size changes messages and replies without resizing the controls", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 900 });
  await mountFixture(page, false, { showAppearance: true });
  const sizes = page.getByRole("radiogroup", { name: "Chat text size" });
  const control = sizes.getByText("16px", { exact: true });
  const preview = page.getByText("Your messages and replies will look like this.");
  const checkSize = async (size: "14px" | "16px") => {
    await expect(control).toHaveCSS("font-size", "14px");
    await expect(preview).toHaveCSS("font-size", size);
    // The full row moves the pinned transcript, even if its inner shell stays the same height.
    const rowSize = (id: string) => page.getByTestId(id).evaluate(node => {
      const { width, height } = (node.closest(".chat-bubble-row") ?? node).getBoundingClientRect();
      return { width, height };
    });
    const line = await rowSize("first-reply");
    expect(await rowSize("chat-message-sending")).toEqual(line);
    expect(await rowSize("assistant-typing-indicator")).toEqual(line);
    expect(await rowSize("opening-markup")).toEqual(line);
    expect(await rowSize("first-marker")).toEqual(await rowSize("first-item"));
    for (const role of ["human", "assistant"]) {
      const body = page.getByTestId(`reading-${role}`);
      const paragraph = body.locator("p").first();
      await expect(paragraph).toHaveCSS("font-family", /^(-apple-system|BlinkMacSystemFont|system-ui),/i);
      await expect(paragraph).toHaveCSS("font-size", size);
      await expect(paragraph).toHaveCSS("line-height", size === "16px" ? "26px" : "22.75px");
      await expect(body.getByRole("listitem")).toHaveCSS("font-size", size);
      await expect(body.getByTestId("chat-message-inline-code").first()).toHaveCSS("font-family", /monospace/);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
  };
  await checkSize("14px");
  await control.click();
  await checkSize("16px");
  await page.setViewportSize({ width: 1024, height: 900 });
  await page.reload();
  await checkSize("16px");
  await sizes.getByText("14px (default)", { exact: true }).click();
  await checkSize("14px");
});

for (const width of [360, 1024]) {
  for (const dark of [false, true]) {
    test(`chat reading remains contained at ${width}px in ${dark ? "dark" : "light"} mode`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme: dark ? "dark" : "light" });
      await mountFixture(page, dark);

      for (const role of ["human", "assistant"]) {
        const body = page.getByTestId(`reading-${role}`);
        const paragraphs = body.locator("p");
        const metrics = await paragraphs.evaluateAll((nodes) => {
          const first = nodes[0].getBoundingClientRect();
          const second = nodes[1].getBoundingClientRect();
          const style = getComputedStyle(nodes[0]);
          return { gap: second.top - first.bottom, fontSize: style.fontSize, lineHeight: style.lineHeight };
        });
        expect(metrics.gap).toBeCloseTo(16, 1);
        expect(metrics.fontSize).toBe("14px");
        expect(metrics.lineHeight).toBe("22.75px");
        await expect(body.locator("strong")).toHaveText("Reading details.");
        await expect(body.locator("h1, h2, h3, h4, h5, h6")).toHaveCount(0);
        expect(await body.locator("strong").evaluate((node) => getComputedStyle(node).display)).toBe("inline");

        const codes = body.getByTestId("chat-message-inline-code");
        await expect(codes).toHaveCount(5);
        await expect(codes.nth(0)).toHaveAttribute("data-code-layout", "inline");
        const quietCode = await codes.nth(0).evaluate((node) => {
          const style = getComputedStyle(node);
          return { border: style.borderTopWidth, shadow: style.boxShadow, fontSize: Number.parseFloat(style.fontSize) };
        });
        expect(quietCode.border).toBe("0px");
        expect(quietCode.shadow).toBe("none");
        expect(quietCode.fontSize).toBeCloseTo(14 * 0.92, 1);
        await expect(codes.nth(1)).toHaveAttribute("data-code-layout", "inline");
        await expectAttachedPunctuation(codes.nth(1), IDENTIFIER, ".");
        await expectAttachedPunctuation(codes.nth(2), COMMAND, ".");
        await expectAttachedPunctuation(codes.nth(3), COMMAND, ",");
        await expect(codes.nth(3).locator("xpath=ancestor::p")).toHaveText(`Run ${COMMAND}, then inspect the result.`);
        expect(await codes.nth(4).textContent()).toBe(MULTILINE);

        const bounds = await body.evaluate((article) => {
          const articleRect = article.getBoundingClientRect();
          return Array.from(article.querySelectorAll('[data-testid="chat-message-inline-code"]')).map((code) => {
            const surface = code.closest('[data-testid="chat-message-long-code"]') ?? code.parentElement!;
            const rect = surface.getBoundingClientRect();
            return {
              left: rect.left - articleRect.left,
              right: rect.right - articleRect.right,
              overflow: surface.scrollWidth - surface.clientWidth,
              layout: code.getAttribute("data-code-layout"),
              whiteSpace: getComputedStyle(surface).whiteSpace,
            };
          });
        });
        for (const bound of bounds) {
          expect(bound.left).toBeGreaterThanOrEqual(-1);
          expect(bound.right).toBeLessThanOrEqual(1);
          expect(bound.overflow).toBeLessThanOrEqual(1);
          if (bound.layout === "block") expect(bound.whiteSpace).toBe("pre-wrap");
        }
        await expect(body.getByTestId("chat-message-long-code")).toHaveCount(3);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
      await page.screenshot({ path: testInfo.outputPath(`chat-reading-${width}-${dark ? "dark" : "light"}.png`), fullPage: true });
    });
  }
}
