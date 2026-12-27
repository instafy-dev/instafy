import { test, expect, type Page } from "@playwright/test";

import { resolveViteReactDependencies } from "./viteComponentDependencies.js";

// Deterministic real-browser coverage for the created-file diff synthesis
// (fix 49585f24) and its interaction with commit-range pinning. The real
// ChatFileChangeList is mounted against the running Vite dev server with the
// controller data layer and context hooks stubbed via module interception —
// no backend, agent, or auth required, so the empty-diff race window can be
// reproduced deterministically (impossible against a live origin).

const FIXTURE_PATH = "/__chat-file-change-fixture__";

type Scenario = {
  changeType: "created" | "changed";
  diff: string;
  fileContents: string;
  paths?: string[];
  commitRange?: { base: string; head: string; source?: "git"; savedPaths?: string[] };
};

async function mountFixture(page: Page, scenario: Scenario): Promise<void> {
  const deps = await resolveViteReactDependencies(page);

  // Pass the scenario as data. The fixture modules stay identical across cases.
  await page.addInitScript((data) => {
    Object.assign(window, { __changeFixture: data });
  }, {
    ...scenario,
    access: scenario.commitRange?.savedPaths ? { projectCapabilitiesResolved: true, canWriteProject: true } : null,
    versioning: scenario.commitRange?.source === "git"
      ? { mode: "stateless", originId: "origin" }
      : { mode: "legacy", originId: null },
  });

  const sdkStub = `
    export const controllerClient = {
      workspace: {
        git: {
          fetchDiff: async () => {
            await new Promise((r) => setTimeout(r, 50));
            return { supported: true, path: "", commit: null, diff: window.__changeFixture.diff, truncated: false, error: null };
          },
          revertPaths: async () => ({ ok: true, removed: [] }),
          fetchHistoryReview: async ({ commit }) => ({
            supported: true, commit, busy: false, error: null,
            entries: (window.__changeFixture.commitRange?.savedPaths ?? []).map(path => ({ path, code: "M" })),
          }),
        },
        files: {
          read: async () => {
            window.__readCount = (window.__readCount ?? 0) + 1;
            return { isText: true, contentText: window.__changeFixture.fileContents };
          },
        },
      },
    };`;

  const runtimeStub = `export function useRuntime() { return { effectiveRuntimeId: "rt-demo", runtimeReady: true }; }`;
  const statusStub = `export function useStatus() { return { showStatus: () => {} }; }`;
  const tabsStub = `export function useWorkspaceTabs() { return { openPanelTab() {}, requestUrlPush() {}, openGitDiffTab() {} }; }`;

  const versioningStub = `export const useWorkspaceVersioningForProject = () => window.__changeFixture.versioning;`;

  const main = `
    import "/src/styles/tailwind.css";
    import ReactNS from "${deps.react}";
    import ReactDomClientNS from "${deps.reactDomClient}";
    import { ChatFileChangeList } from "/src/screens/studio/components/ChatFileChangeList.tsx";
    const React = ReactNS.default ?? ReactNS;
    const { createRoot } = ReactDomClientNS.default ?? ReactDomClientNS;
    const files = (window.__changeFixture.paths ?? ["hello.txt"]).map((path) => ({
      path, workspacePath: path, label: path,
      changeType: window.__changeFixture.changeType, lineRanges: [],
    }));
    createRoot(document.getElementById("root")).render(
      React.createElement(ChatFileChangeList, { files, projectId: "p1", commitRange: (window.__changeFixture.commitRange ?? null) }),
    );
    window.__mounted = true;`;

  const html = `<!doctype html><html><head><meta charset="utf-8" />
    <script type="module">
      import RefreshRuntime from "/@react-refresh";
      RefreshRuntime.injectIntoGlobalHook(window);
      window.$RefreshReg$ = () => {};
      window.$RefreshSig$ = () => (type) => type;
      window.__vite_plugin_react_preamble_installed__ = true;
    </script>
    <script type="module" src="/@vite/client"></script>
    <script type="module" src="${FIXTURE_PATH}/main.js"></script>
    </head><body><div id="root"></div></body></html>`;

  const js = (body: string) => ({ contentType: "application/javascript", body });
  await page.route("**/src/projects/ProjectAccessProvider.tsx*", (route) =>
    route.fulfill(js(`export const useOptionalProjectAccess = () => window.__changeFixture.access;`)),
  );
  await page.route("**/src/lib/supabaseClient.ts*", (route) =>
    route.fulfill(js("export const hasSupabaseConfig = false; export const accountAuth = () => undefined; export const supabase = {};")),
  );
  await page.route("**/src/features/applicationFrontendFeatureComposition.ts*", (route) => route.fulfill(js(`
    import { createFrontendApplicationComposition } from "/src/features/frontendApplicationComposition.ts";
    import { LOCAL_CORE_ASSISTANT_PROVIDER } from "/src/assistants/coreAssistantProvider.ts";
    const composition = createFrontendApplicationComposition([{
      apiVersion: 1, id: "fixture.core", assistantProviders: [LOCAL_CORE_ASSISTANT_PROVIDER],
      capabilityAssistantProviders: [LOCAL_CORE_ASSISTANT_PROVIDER],
    }]);
    export const APPLICATION_FRONTEND_FEATURES = composition.features;
    export const APPLICATION_FRONTEND_REGISTRATION_INPUTS = composition.registrations;
  `)));
  await page.route("**/__chat-file-change-fixture__", (route) =>
    route.fulfill({ contentType: "text/html", body: html }),
  );
  await page.route("**/__chat-file-change-fixture__/main.js", (route) => route.fulfill(js(main)));
  await page.route("**/src/workspace/useActiveWorkspaceVersioning.ts*", (route) => route.fulfill(js(versioningStub)));
  await page.route("**/src/sdk/instafy/index.ts*", (route) => route.fulfill(js(sdkStub)));
  await page.route("**/src/runtime/useRuntime.tsx*", (route) => route.fulfill(js(runtimeStub)));
  await page.route("**/src/status/useStatus.tsx*", (route) => route.fulfill(js(statusStub)));
  await page.route("**/src/workspace/WorkspaceTabsProvider.tsx*", (route) =>
    route.fulfill(js(tabsStub)),
  );

  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(FIXTURE_PATH);
  await page.waitForFunction(() => (window as { __mounted?: boolean }).__mounted === true, {
    timeout: 20_000,
  });
  await page.waitForSelector('[data-testid="chat-file-change-file-chip"]');
  // Flush the async diff-loading effect (fetch -> maybe read -> render).
  await page.waitForTimeout(300);
  expect(errors, `no page errors: ${errors.join("; ")}`).toEqual([]);
}

async function openCard(page: Page): Promise<string> {
  await page.locator('[data-testid="chat-file-change-file-chip"]').first().click();
  const row = page.locator('[data-testid="chat-file-change-row"]').first();
  await expect(row).toBeVisible();
  return (await row.textContent()) ?? "";
}

test("saved change Undo keeps the heading and actions reachable with enlarged text", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await mountFixture(page, {
    changeType: "changed",
    commitRange: {
      base: "a".repeat(40), head: "b".repeat(40), source: "git",
      savedPaths: ["hello.txt", "notes/updated-reference.md"],
    },
    diff: "",
    fileContents: "",
  });
  await page.evaluate(() => { document.documentElement.style.fontSize = "32px"; });
  const chip = page.getByTestId("chat-file-change-revert");
  await chip.click();
  const dialog = page.getByTestId("chat-file-change-revert-dialog");
  await expect(dialog).toHaveAttribute("data-state", "ready");
  await expect(dialog).toContainText("notes/updated-reference.md");
  const heading = dialog.getByRole("heading");
  await heading.scrollIntoViewIfNeeded();
  await expect(heading).toBeInViewport({ ratio: 1 });
  // A real scroll must reach the actions, even if the opening focus scroll is still settling.
  const confirm = dialog.getByRole("button", { name: "Undo", exact: true });
  await page.mouse.move(160, 284);
  await expect(async () => {
    await page.mouse.wheel(0, 1200);
    await expect(confirm).toBeInViewport({ ratio: 1, timeout: 500 });
  }).toPass({ timeout: 5_000 });
  const cancel = dialog.getByRole("button", { name: "Cancel" });
  await expect(cancel).toBeInViewport({ ratio: 1 });
  await cancel.click();
  await expect(dialog).toHaveCount(0);
  await expect(chip).toBeFocused();
});

test("saved model filenames stay centered beside their cube in the file list", async ({ page }) => {
  await mountFixture(page, {
    paths: ["teal.blend", "teal.glb", "teal.scene.json"],
    changeType: "created",
    commitRange: { base: "a".repeat(40), head: "b".repeat(40), source: "git" },
    diff: "",
    fileContents: "",
  });
  const model = page.getByRole("button", { name: "Open teal.glb in 3D" });
  await expect(model).toBeVisible();
  await expect(page.getByTestId("chat-file-change-file-chip")).toHaveCount(1);
  await expect(page.getByText("Compare versions")).toHaveCount(0);
  await expect(page.getByText("View changes")).toHaveCount(0);
  await page.getByRole("button", { name: "More change actions" }).click();
  await page.getByRole("menuitem", { name: "Show all 3 files" }).click();
  await expect(page.getByTestId("chat-file-change-file-chip")).toHaveCount(3);
  for (const width of [1120, 360]) {
    await page.setViewportSize({ width, height: 600 });
    const sizes = await page.getByTestId("chat-file-change-file-chip").evaluateAll((files) =>
      files.map((file) => file.getBoundingClientRect().height),
    );
    expect(sizes).toHaveLength(3);
    expect(new Set(sizes).size).toBe(1);
    const offsets = await model.evaluate((button) => {
      const center = (element: Element) => {
        const rect = element.getBoundingClientRect();
        return rect.top + rect.height / 2;
      };
      return ["svg", "span"].map((selector) => center(button.querySelector(selector)!) - center(button));
    });
    for (const offset of offsets) expect(Math.abs(offset)).toBeLessThan(1);
  }
});

test.describe("chat file change synthetic diff", () => {
  test("created file with an empty origin diff synthesizes the added-lines diff", async ({ page }) => {
    await mountFixture(page, {
      changeType: "created",
      diff: "",
      fileContents: "hello from the agent\nsecond line\n",
    });
    const cardText = await openCard(page);
    expect(cardText).toContain("hello from the agent");
    expect(cardText).not.toContain("No diff available");
    expect(await page.evaluate(() => (window as { __readCount?: number }).__readCount ?? 0)).toBe(1);
  });

  test("created file with a real origin diff renders it without synthesizing", async ({ page }) => {
    await mountFixture(page, {
      changeType: "created",
      commitRange: { base: "a".repeat(40), head: "b".repeat(40) },
      diff: "diff --git a/hello.txt b/hello.txt\nnew file mode 100644\n--- /dev/null\n+++ b/hello.txt\n@@ -0,0 +1,2 @@\n+from the origin\n+not synthesized",
      fileContents: "SHOULD NOT BE READ\n",
    });
    const cardText = await openCard(page);
    expect(cardText).toContain("from the origin");
    expect(cardText).not.toContain("SHOULD NOT BE READ");
    expect(cardText).not.toContain("No diff available");
    expect(await page.evaluate(() => (window as { __readCount?: number }).__readCount ?? 0)).toBe(0);
  });

  test("changed file with an empty origin diff does not synthesize", async ({ page }) => {
    await mountFixture(page, {
      changeType: "changed",
      diff: "",
      fileContents: "unchanged body\n",
    });
    const cardText = await openCard(page);
    expect(cardText).toContain("No diff available");
    expect(cardText).not.toContain("unchanged body");
    expect(await page.evaluate(() => (window as { __readCount?: number }).__readCount ?? 0)).toBe(0);
  });
});
