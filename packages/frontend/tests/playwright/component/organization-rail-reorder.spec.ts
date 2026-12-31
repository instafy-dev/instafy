import { expect, test, type Locator, type Page } from "@playwright/test";
import { resolveViteReactDependencies } from "./viteComponentDependencies.js";

const FIXTURE = "/__organization-rail-reorder__";
const TEAM_KEYS = ["one", "two", "three", "four", "five", "six", "seven", "eight"];

async function mountRail(page: Page, overflow = false, titleBarFree = false) {
  const deps = await resolveViteReactDependencies(page);
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route(`**${FIXTURE}`, route => route.fulfill({
    contentType: "text/html",
    body: `<!doctype html><html><head>
      <meta name="viewport" content="width=device-width,initial-scale=1">
      <script type="module">import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>x=>x;window.__vite_plugin_react_preamble_installed__=true;</script>
      <script type="module" src="${FIXTURE}.js"></script>
      </head><body><div id="root"></div></body></html>`,
  }));
  await page.route(`**${FIXTURE}.js`, route => route.fulfill({
    contentType: "application/javascript",
    body: `import '/src/styles/tailwind.css';
      import '/src/screens/studio/StudioContextLayout.css';
      import ReactNS from '${deps.react}';
      import ReactDOMNS from '${deps.reactDomClient}';
      import { StudioOrganizationRail } from '/src/screens/studio/components/StudioOrganizationRail.tsx';
      const R=ReactNS.default??ReactNS,h=R.createElement,{createRoot}=ReactDOMNS.default??ReactDOMNS;
      const organizations=${JSON.stringify(TEAM_KEYS.slice(0, overflow ? TEAM_KEYS.length : 3))}.map(key=>({
        key,name:'Team '+key,label:'Team '+key,slug:key,count:1,
      }));
      function Fixture() {
        const [selected,setSelected]=R.useState('two');
        const [recentActive,setRecentActive]=R.useState(false);
        const [selectionCount,setSelectionCount]=R.useState(0);
        const browseButtonRef=R.useRef(null);
        return h('main',{className:'studio-context-layout','data-wide':true,'data-linked-navigation':true,
          'data-titlebar-free':${titleBarFree},style:{display:'flex',height:'${overflow ? 440 : 640}px',background:'var(--studio-navigation-surface)'}},
          h(StudioOrganizationRail,{
            userId:'rail-test-user',organizations,selectedOrgKey:selected,homeActive:selected==='home',
            titleBarFree:${titleBarFree},browseButtonRef,
            recentActive,onToggleRecent:()=>setRecentActive(value=>!value),
            onHome:()=>{setRecentActive(false);setSelected('home');},onBrowseOrganizations:()=>{},onCreateOrganization:()=>{},
            onOpenOrganizationOverview:()=>{},onOpenOrganizationSettings:()=>{},
            onSelectOrganization:key=>{setRecentActive(false);setSelected(key);setSelectionCount(value=>value+1);},
            account:h('button',{'data-testid':'rail-account',style:{width:'44px',height:'44px'}},'Account'),
          }),
          h('div',null,h('output',{'data-testid':'rail-selected'},selected),
            h('output',{'data-testid':'rail-selection-count'},String(selectionCount))));
      }
      createRoot(document.getElementById('root')).render(h(Fixture));`,
  }));
  await page.goto(FIXTURE);
  await expect(page.getByTestId("sidebar-team-one")).toBeVisible();
  return errors;
}

async function railOrder(page: Page) {
  return page.getByTestId("sidebar-team-rail-list").locator("button[data-testid]").evaluateAll(buttons =>
    buttons.map(button => button.getAttribute("data-testid")!.replace("sidebar-team-", "")));
}

async function center(locator: Locator) {
  const bounds = await locator.boundingBox();
  expect(bounds).not.toBeNull();
  return { x: bounds!.x + bounds!.width / 2, y: bounds!.y + bounds!.height / 2 };
}

async function startMouseDrag(page: Page, from: string, to: string) {
  const source = await center(page.getByTestId(`sidebar-team-${from}`));
  const target = await center(page.getByTestId(`sidebar-team-${to}`));
  await page.mouse.move(source.x, source.y);
  await page.mouse.down();
  // Cross the activation distance before moving over the destination.
  await page.mouse.move(source.x, source.y + (target.y < source.y ? -12 : 12), { steps: 3 });
  await expect(page.locator('[data-dragging="true"]')).toHaveCount(1);
  await page.mouse.move(target.x, target.y, { steps: 12 });
}

async function fixedControls(page: Page) {
  return Promise.all(["sidebar-home-button", "sidebar-recent-button", "sidebar-rail-actions", "sidebar-org-new", "rail-account"]
    .map(async testId => ({ testId, bounds: await page.getByTestId(testId).boundingBox() })));
}

async function activateMenuItemWithKeyboard(page: Page, testId: string) {
  const menu = page.getByRole("menu");
  const item = page.getByTestId(testId);
  await expect(menu).toBeVisible();
  await page.keyboard.press("Home");
  const count = await menu.getByRole("menuitem").count();
  for (let index = 0; index < count; index += 1) {
    if (await item.evaluate(element => element === document.activeElement)) break;
    await page.keyboard.press("ArrowDown");
  }
  await expect(item).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(menu).toHaveCount(0);
}

test.describe("mouse and keyboard", () => {
  test.use({ hasTouch: false, viewport: { width: 1280, height: 800 } });

  test("selected Home meets the Mac window controls without a notch", async ({ page }) => {
    await mountRail(page, false, true);
    const home = page.getByTestId("sidebar-home-button");
    const initial = (await home.boundingBox())!;
    await home.click();
    await expect(home).toHaveAttribute("aria-current", "page");
    await page.mouse.down();
    await expect(home).toHaveAttribute("data-pressed", "true");
    expect(await home.boundingBox()).toEqual(initial);
    await page.mouse.up();
    await page.mouse.move(300, 300);
    expect(await home.boundingBox()).toEqual(initial);

    // The top edge of the selection should continue straight across the
    // rail boundary. Check the paint on both sides, including the two masks.
    const rail = (await page.getByTestId("sidebar-organization-rail").boundingBox())!;
    const png = await page.screenshot({
      scale: "css",
      clip: { x: rail.x + rail.width - 6, y: initial.y - 4, width: 12, height: 8 },
    });
    const [above, below] = await page.evaluate(async base64 => {
      const image = new Image();
      image.src = `data:image/png;base64,${base64}`;
      await image.decode();
      const context = document.createElement("canvas").getContext("2d")!;
      context.drawImage(image, 0, 0);
      return [0, 4].map(y => [...new Set(new Uint32Array(context.getImageData(0, y, 12, 4).data.buffer))]);
    }, png.toString("base64"));
    expect(above).toHaveLength(1);
    expect(below).toHaveLength(1);
    expect(above).not.toEqual(below);
  });

  test("the curved join follows selection without a separate left marker", async ({ page }) => {
    await mountRail(page);
    const home = page.getByTestId("sidebar-home-button");
    const recent = page.getByTestId("sidebar-recent-button");
    const team = page.getByTestId("sidebar-team-two");
    const hasJoin = (button: Locator) => button.evaluate(element => {
      const style = getComputedStyle(element, "::after");
      return style.content !== "none" && style.clipPath !== "none";
    });
    for (const active of [team, recent, home, recent, team]) {
      await active.click();
      await expect(active).toHaveAttribute("aria-current", "page");
      for (const button of [home, recent, team]) expect(await hasJoin(button)).toBe(button === active);
      const hasLeftMarker = await active.evaluate(button => {
        const left = button.getBoundingClientRect().left;
        return Array.from(button.children).some(child => child.getBoundingClientRect().left < left);
      });
      expect(hasLeftMarker).toBe(false);
    }

    await page.emulateMedia({ forcedColors: "active" });
    for (const active of [home, recent, team]) {
      await active.click();
      await expect(active).toHaveAttribute("aria-current", "page");
      await expect(active).toHaveCSS("outline-style", "solid");
    }
  });

  for (const titleBarFree of [false, true]) {
    test(`dragging reorders teams without selecting them and survives reload (${titleBarFree ? "desktop title bar" : "standard rail"})`, async ({ page }) => {
      const errors = await mountRail(page, false, titleBarFree);
      const controls = await fixedControls(page);
      await expect.poll(() => railOrder(page)).toEqual(["one", "two", "three"]);

      await startMouseDrag(page, "three", "one");
      await page.mouse.up();
      await expect.poll(() => railOrder(page)).toEqual(["three", "one", "two"]);
      await expect(page.getByTestId("rail-selected")).toHaveText("two");
      await expect(page.getByTestId("rail-selection-count")).toHaveText("0");
      expect(await fixedControls(page)).toEqual(controls);

      await page.reload();
      await expect.poll(() => railOrder(page)).toEqual(["three", "one", "two"]);
      await expect(page.getByTestId("rail-selection-count")).toHaveText("0");
      await page.getByTestId("sidebar-team-one").click();
      await expect(page.getByTestId("rail-selected")).toHaveText("one");
      await expect(page.getByTestId("rail-selection-count")).toHaveText("1");
      await expect(page.getByTestId("sidebar-team-one")).toHaveAttribute("aria-current", "page");
      expect(errors).toEqual([]);
    });
  }

  test("Escape cancels a drag without selecting or persisting a new order", async ({ page }) => {
    const errors = await mountRail(page);
    await startMouseDrag(page, "one", "three");
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await expect.poll(() => railOrder(page)).toEqual(["one", "two", "three"]);
    await expect(page.getByTestId("rail-selected")).toHaveText("two");
    await expect(page.getByTestId("rail-selection-count")).toHaveText("0");
    await page.reload();
    await expect.poll(() => railOrder(page)).toEqual(["one", "two", "three"]);
    expect(errors).toEqual([]);
  });

  test("Shift+F10 exposes keyboard reorder actions with boundary and focus handling", async ({ page }) => {
    const errors = await mountRail(page);
    const third = page.getByTestId("sidebar-team-three");
    await third.focus();
    await page.keyboard.press("Shift+F10");
    await expect(page.getByTestId("sidebar-org-context-move-down")).toHaveAttribute("aria-disabled", "true");
    await activateMenuItemWithKeyboard(page, "sidebar-org-context-move-up");
    await expect.poll(() => railOrder(page)).toEqual(["one", "three", "two"]);
    await expect(third).toBeFocused();
    await expect(page.getByTestId("rail-selection-count")).toHaveText("0");

    await page.keyboard.press("Shift+F10");
    await activateMenuItemWithKeyboard(page, "sidebar-org-context-move-down");
    await expect.poll(() => railOrder(page)).toEqual(["one", "two", "three"]);
    await expect(third).toBeFocused();
    await expect(page.getByTestId("rail-selected")).toHaveText("two");
    await expect(page.getByTestId("rail-selection-count")).toHaveText("0");

    const first = page.getByTestId("sidebar-team-one");
    await first.focus();
    await page.keyboard.press("Shift+F10");
    await expect(page.getByTestId("sidebar-org-context-move-up")).toHaveAttribute("aria-disabled", "true");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("sidebar-org-context-menu")).toHaveCount(0);
    await expect(first).toBeFocused();
    expect(errors).toEqual([]);
  });

  test("overflow scrolls only the teams while Home, Recent and footer stay fixed", async ({ page }) => {
    const errors = await mountRail(page, true);
    const controls = await fixedControls(page);
    await page.getByTestId("sidebar-home-button").focus();
    await page.keyboard.press("Tab");
    await expect(page.getByTestId("sidebar-recent-button")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("sidebar-recent-button")).toHaveAttribute("aria-current", "page");
    const list = page.getByTestId("sidebar-team-rail-list");
    const rowHeights = await page.getByTestId("sidebar-team-one").evaluate(button => ({
      button: button.getBoundingClientRect().height,
      wrapper: button.parentElement!.getBoundingClientRect().height,
    }));
    expect(rowHeights.button).toBe(44);
    expect(rowHeights.wrapper).toBe(rowHeights.button);
    expect(await list.evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true);
    await list.hover();
    await page.mouse.wheel(0, 600);
    await expect.poll(() => list.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
    await expect(page.getByTestId("sidebar-team-eight")).toBeInViewport();
    expect(await fixedControls(page)).toEqual(controls);
    await expect.poll(() => railOrder(page)).toEqual(TEAM_KEYS);
    await expect(page.getByTestId("rail-selection-count")).toHaveText("0");
    expect(errors).toEqual([]);
  });
});

test.describe("touch", () => {
  test.use({ hasTouch: true, viewport: { width: 1280, height: 800 } });

  test("a short preview keyboard leaves Home, Recent and teams reachable without overlap", async ({ page }) => {
    await mountRail(page, true);
    await page.locator("main").evaluate(layout => {
      layout.dataset.previewKeyboard = "short";
      layout.style.height = "180px";
    });
    const home = page.getByTestId("sidebar-home-button");
    const recent = page.getByTestId("sidebar-recent-button");
    await expect(home).toBeInViewport({ ratio: 1 });
    await expect(recent).toBeInViewport({ ratio: 1 });
    expect((await center(recent)).y - (await center(home)).y).toBeGreaterThanOrEqual(44);
    await page.getByTestId("sidebar-team-eight").tap();
    await expect(page.getByTestId("rail-selected")).toHaveText("eight");
    await page.getByTestId("rail-account").scrollIntoViewIfNeeded();
    await expect(page.getByTestId("rail-account")).toBeInViewport({ ratio: 1 });
  });

  test("an immediate touch swipe scrolls teams without reordering or selecting", async ({ page }) => {
    const errors = await mountRail(page, true);
    const list = page.getByTestId("sidebar-team-rail-list");
    const controls = await fixedControls(page);
    const touch = await page.context().newCDPSession(page);
    const source = await center(page.getByTestId("sidebar-team-three"));
    const target = await center(page.getByTestId("sidebar-team-one"));
    try {
      // Moving immediately exceeds the hold tolerance and must remain a native scroll.
      await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [source] });
      for (let step = 1; step <= 6; step += 1) {
        await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{
          x: source.x, y: source.y + (target.y - source.y) * step / 6,
        }] });
      }
      await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await expect.poll(() => list.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
      await expect.poll(() => railOrder(page)).toEqual(TEAM_KEYS);
      await expect(page.getByTestId("rail-selection-count")).toHaveText("0");
      expect(await fixedControls(page)).toEqual(controls);
      expect(errors).toEqual([]);
    } finally {
      await touch.detach();
    }
  });

  test("a held touch reorders teams without selecting and leaves taps usable", async ({ page }) => {
    const errors = await mountRail(page, true);
    const controls = await fixedControls(page);
    const touch = await page.context().newCDPSession(page);
    try {
      const dragSource = await center(page.getByTestId("sidebar-team-three"));
      const dragTarget = await center(page.getByTestId("sidebar-team-one"));
      await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [dragSource] });
      // Wait through the production sensor's hold delay before moving.
      await expect(page.locator('[data-dragging="true"]')).toHaveCount(1);
      for (let step = 1; step <= 8; step += 1) {
        await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{
          x: dragSource.x, y: dragSource.y + (dragTarget.y - dragSource.y) * step / 8,
        }] });
      }
      await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await expect.poll(() => railOrder(page)).toEqual(["three", "one", "two", ...TEAM_KEYS.slice(3)]);
      await expect(page.getByTestId("rail-selected")).toHaveText("two");
      await expect(page.getByTestId("rail-selection-count")).toHaveText("0");
      expect(await fixedControls(page)).toEqual(controls);
      // dnd-kit's pointer sensor retains its capture-click blocker for 50ms
      // after drag end. Let it detach before testing a separate user tap.
      await page.waitForTimeout(100);
      await page.getByTestId("sidebar-team-one").tap();
      await expect(page.getByTestId("rail-selected")).toHaveText("one");
      await expect(page.getByTestId("rail-selection-count")).toHaveText("1");
      expect(errors).toEqual([]);
    } finally {
      await touch.detach();
    }
  });
});
