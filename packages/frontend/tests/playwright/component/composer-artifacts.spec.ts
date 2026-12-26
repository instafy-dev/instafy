import { expect, test, type Locator, type Page } from "@playwright/test";
import { resolveViteReactDependencies } from "./viteComponentDependencies.js";

const model = "workshop/prototypes/display-stand-with-a-very-long-model-name-and-revision.glb";

async function mount(page: Page, mobile: boolean, partLabel?: string) {
  const deps = await resolveViteReactDependencies(page);
  await page.route("**/__artifacts__", route => route.fulfill({ contentType: "text/html", body: `
    <!doctype html><html class="${mobile ? "dark" : ""}"><head>
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <script type="module">import R from "/@react-refresh"; R.injectIntoGlobalHook(window);
      window.$RefreshReg$=()=>{}; window.$RefreshSig$=()=>x=>x; window.__vite_plugin_react_preamble_installed__=true;</script>
    </head><body><main></main><script type="module" src="/__artifacts__.js"></script></body></html>` }));
  await page.route("**/__artifacts__.js", route => route.fulfill({ contentType: "application/javascript", body: `
    import "/src/styles/tailwind.css";
    import React from "${deps.react}"; import DOM from "${deps.reactDomClient}";
    import { ConversationSurfaceTabs } from "/src/workspace/ConversationSurfaceLayout.tsx";
    import { DEFAULT_CONVERSATION_SURFACES, openConversationFile, openConversationPreview, selectConversationView,
      chooseConversationArtifact } from "/src/workspace/conversationSurfaces.ts";
    import { ComposerArtifactPicker } from "/src/screens/studio/components/ComposerArtifactPicker.tsx";
    import { conversationArtifacts } from "/src/screens/studio/components/composerArtifact.ts";
    const {createElement: h, useState} = React.default ?? React, wide = ${!mobile};
    const files = ["notes.md", "${partLabel ? "car.glb" : model}"];
    const opened = files.reduce((state,path) => openConversationFile(state, { id: "file:"+path, path }),
      openConversationPreview(DEFAULT_CONVERSATION_SURFACES, { previewId: "lisbon-1234", title: "Lisbon map" }));
    function App() {
      const [state, update] = useState(selectConversationView(opened, "chat"));
      const details = state.resourceId === "file:notes.md" ? { path: files[0], startLine: 3, endLine: 5 }
        : { path: files[1], scalePercent: 120, yaw: 90 };
      const part = ${partLabel ? JSON.stringify({ path: "car.glb", details: { label: partLabel, selection: {
        state: "verified", revision: "a".repeat(40), blobOid: "b".repeat(40), nodeIndex: 12,
      } } }) : "undefined"};
      const {choices, selected, target, awareness} = conversationArtifacts(state, { label: "Browser", active: false }, details, undefined, part);
      return h("div", { className: "flex flex-col justify-end p-3 bg-white dark:bg-slate-900 dark:text-slate-100",
          style: { minHeight: "100dvh" }, "data-target": JSON.stringify(target), "data-awareness": JSON.stringify(awareness) },
        h(ConversationSurfaceTabs, { presentation: wide ? "header" : "composer", wide, split: wide, ratio: state.ratio,
          activeId: state.activeId, resourceId: state.resourceId, chatPanelId: "chat", onSplitChange: () => {},
          resources: choices.map(({ id, label }) => ({ id, label, panelId: id })),
          onSelect: id => update(current => selectConversationView(current, id)) }),
        h("form", { id:"chat", className:"flex flex-col gap-2 rounded-xl border p-3", style:{ width: wide ? "45%" : "100%" } },
          h("div", { className: "flex min-w-0 flex-wrap items-center" },
            h(ComposerArtifactPicker, { choices, selected, awareness, onChoose: id => update(current => chooseConversationArtifact(current,id)) })),
          h("input", { "aria-label":"Draft", className:"min-w-0 bg-transparent" })));
    }
    (DOM.default ?? DOM).createRoot(document.querySelector("main")).render(h(App));` }));
  await page.goto("/__artifacts__");
}

test("uses spare space for a selected model part and keeps long names within the phone", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await mount(page, true, "Left front silver rim");
  const picker = page.getByTestId("composer-artifact");
  const detail = picker.getByText("Left front silver rim");
  await expect(detail).toBeVisible();
  expect(await detail.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await page.setViewportSize({ width: 320, height: 640 });
  const longName = "Left-front-tire-tread".repeat(20);
  await mount(page, true, longName);
  await expect(picker.getByText(longName)).toBeVisible();
  await expect(picker.getByRole("button", { name: "Remove context" })).toBeInViewport({ ratio: 1 });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

for (const mobile of [true, false]) test.describe(mobile ? "dark phone" : "split desktop", () => {
  test.use({ hasTouch: mobile, viewport: mobile ? { width: 360, height: 740 } : { width: 1200, height: 760 } });
  test("switching file, model, map and browser context keeps the draft", async ({ page }, info) => {
    await mount(page, mobile);
    const press = (item: Locator) => mobile ? item.tap() : item.click();
    const draft = page.getByLabel("Draft");
    const trigger = page.getByRole("button", { name: /^(Change context|Choose context)/ });
    const menu = page.getByRole("menu");
    const snapshot = () => page.locator("[data-awareness]").evaluate(node =>
      JSON.parse(node.getAttribute("data-awareness")!));
    const check = async (target: object) => {
      await expect.poll(() => page.locator("[data-target]").evaluate(node =>
        JSON.parse(node.getAttribute("data-target")!))).toEqual(target);
      await expect(draft).toHaveValue("Please make this clearer.");
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    };
    await draft.fill("Please make this clearer.");
    await check({ kind: "model", path: model, scalePercent: 120, yaw: 90 });
    await expect(trigger).not.toContainText("Auto");
    await expect(trigger).toHaveAccessibleName(/Automatic .*3 other views/);
    expect(await snapshot()).toEqual({ mode: "auto", open: [
      { kind: "file", path: "notes.md" }, { kind: "preview", previewId: "lisbon-1234" }, { kind: "browser" },
    ] });
    await page.screenshot({ path: info.outputPath("automatic.png") });
    await press(page.getByRole("tab", { name: "notes.md" }));
    if (mobile) await press(page.getByRole("tab", { name: "Chat", exact: true }));
    await check({ kind: "file", path: "notes.md", startLine: 3, endLine: 5 });
    await expect(trigger).toContainText("Lines 3–5");
    expect(await snapshot()).toEqual({ mode: "auto", open: [
      { kind: "model", path: model }, { kind: "preview", previewId: "lisbon-1234" }, { kind: "browser" },
    ] });
    const choose = async (label: string) => {
      const top = (await trigger.boundingBox())!.y;
      await press(trigger);
      await expect(menu).toBeInViewport({ ratio: 1 });
      const box = (await menu.boundingBox())!;
      expect(box.y + box.height).toBeLessThanOrEqual(top);
      if (label === "3D model") await page.screenshot({ path: info.outputPath("menu.png") });
      await press(menu.getByRole("menuitem").filter({ hasText: label }));
      await expect(menu).toBeHidden();
    };
    await choose("3D model");
    expect((await snapshot()).mode).toBe("picked");
    await check({ kind: "model", path: model, scalePercent: 120, yaw: 90 });
    await expect(trigger).toContainText("120% · 90°");
    await page.screenshot({ path: info.outputPath("model.png") });
    await choose("Lisbon map");
    await check({ kind: "preview", previewId: "lisbon-1234" });
    await choose("Browser");
    await check({ kind: "browser" });
    expect(await snapshot()).toBeNull();
    await press(page.getByRole("button", { name: "Remove context" }));
    await check({ kind: "none" });
    expect(await snapshot()).toBeNull();
    await expect(trigger).toHaveText("Choose context");
    await choose("Automatic");
    expect((await snapshot()).mode).toBe("auto");
    await expect(trigger).toContainText("4 open");
    await choose("notes.md");
    await check({ kind: "file", path: "notes.md", startLine: 3, endLine: 5 });
  });
});
