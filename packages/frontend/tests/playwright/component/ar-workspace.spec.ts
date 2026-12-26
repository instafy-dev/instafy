import { expect, test, type Page } from "@playwright/test";
import { resolveViteReactDependencies } from "./viteComponentDependencies.js";

const fixture = "/__ar-workspace__";

// One 100 × 80 × 20 mm triangle. No external files or hardware required.
function model(objectCapture = false) {
  const bin = Buffer.from(new Float32Array([0, 0, 0, 0.1, 0, 0.02, 0, 0.08, 0]).buffer);
  const metadata = JSON.stringify({
    asset: { version: "2.0" }, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0,
      ...(objectCapture ? { extras: { objectCapture: true } } : {}) }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    buffers: [{ byteLength: bin.length }], bufferViews: [{ buffer: 0, byteLength: bin.length }],
    accessors: [{ bufferView: 0, type: "VEC3", componentType: 5126, count: 3, min: [0,0,0], max: [0.1,0.08,0.02] }],
  });
  const json = Buffer.from(metadata.padEnd(Math.ceil(metadata.length / 4) * 4));
  const header = Buffer.from(new Uint32Array([0x46546c67, 2, 28 + json.length + bin.length, json.length, 0x4e4f534a]).buffer);
  return Buffer.concat([header, json, Buffer.from(new Uint32Array([bin.length, 0x004e4942]).buffer), bin]);
}

async function mount(page: Page, scanner = true) {
  const scannerRequests: string[] = [];
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (path.includes("/src/ar/photoScan/") || path.includes("reconstruct.worker")) scannerRequests.push(path);
  });
  const deps = await resolveViteReactDependencies(page);
  const main = `
    import "/src/styles/tailwind.css";
    import "/src/screens/studio/components/ChatComposerSurface.css";
    import ReactNS from "${deps.react}";
    import ReactDomClientNS from "${deps.reactDomClient}";
    import ARWorkspace from "/src/ar/ARWorkspace.tsx";
    ${scanner ? `
      import { registerPhotoScanner } from "/src/features/modelActionRegistry.ts";
      import { SILHOUETTE_SCAN_MODULE } from "/src/features/silhouette/silhouetteFeatureModule.ts";
      registerPhotoScanner(SILHOUETTE_SCAN_MODULE.photoScanners[0]);
    ` : ""}
    const React = ReactNS.default ?? ReactNS;
    const root = (ReactDomClientNS.default ?? ReactDomClientNS).createRoot(document.getElementById("root"));
    const onTransform = transform => {
      if (!transform) return;
      const { blobOid, ...adjustment } = transform;
      document.body.dataset.transform = JSON.stringify(adjustment);
      document.body.dataset.blob = blobOid;
    };
    const saved = new Map();
    const saveCopy = async (format, bytes) => {
      if (format !== "glb") {
        document.body.dataset.saved = format + "/" + btoa(String.fromCharCode(...bytes));
        return "copy." + format;
      }
      const path = "copy." + format;
      saved.set(path, { format, url: URL.createObjectURL(new Blob([bytes])) });
      return path;
    };
    const SavedModel = ({ source }) => {
      const [part, setPart] = React.useState(null);
      const onPickPart = (next, blobOid) => {
        document.body.dataset.pick = JSON.stringify({ part: next, blobOid });
        setPart(next);
      };
      return React.createElement(ARWorkspace, { source, onTransform, selectedPart: part, onPickPart });
    };
    const onUseSavedCopy = path => {
      root.render(React.createElement(SavedModel, { source: saved.get(path) }));
    };
    root.render(React.createElement(ARWorkspace, { saveCopy, onTransform, onUseSavedCopy }));
  `;
  const html = `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
    <script type="module">import RefreshRuntime from "/@react-refresh";RefreshRuntime.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>(type)=>type;window.__vite_plugin_react_preamble_installed__=true;</script>
    </head><body><div id="root"></div><script type="module" src="${fixture}/main.js"></script></body></html>`;
  await page.route(`**${fixture}`, route => route.fulfill({ contentType: "text/html", body: html }));
  await page.route(`**${fixture}/main.js`, route => route.fulfill({ contentType: "application/javascript", body: main }));
  await page.goto(fixture);
  await expect(page.getByRole("button", { name: "Import model" })).toBeVisible({ timeout: 60_000 });
  return scannerRequests;
}

test.use({ launchOptions: { args: ["--enable-unsafe-swiftshader"] } });

test("annotates a local model and reopens the saved GLB with the same dimensions and note", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const scannerRequests = await mount(page);
  await page.locator("input[type=file]").setInputFiles({ name: "model.glb", mimeType: "model/gltf-binary", buffer: model() });
  await expect(page.getByText("100 × 80 × 20 mm")).toBeVisible();
  await expect(page.getByRole("button", { name: "View in AR" })).toHaveCount(0);
  const canvas = page.locator("canvas");
  const before = await canvas.screenshot();
  await canvas.hover();
  await page.mouse.down();
  await page.mouse.move(90, 60, { steps: 6 });
  await page.mouse.up();
  expect(await canvas.screenshot()).not.toEqual(before);
  const options = page.getByRole("button", { name: "More model options" });
  await expect(page.getByRole("slider")).toHaveCount(0);
  await expect(options).toHaveAttribute("aria-expanded", "false");
  await options.click();
  await expect(options).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByRole("slider")).toHaveCount(0);
  await page.getByLabel("Model note").fill("Fit check");
  await options.click();
  await page.getByRole("button", { name: "Reset view" }).click();
  await expect(page.getByText("100 × 80 × 20 mm")).toBeVisible();
  await options.press("Enter");
  await expect(page.getByLabel("Model note")).toHaveValue("Fit check");
  await expect(page.locator("body")).toHaveAttribute("data-blob", /^[a-f0-9]{40}$/);
  const original = await page.locator("body").getAttribute("data-blob");
  await expect(page.locator("body")).toHaveAttribute("data-transform", JSON.stringify({ scalePercent: 100, yaw: 0 }));
  await page.getByRole("button", { name: "Save copy" }).click();
  await expect(page.getByText("Saved copy.glb")).toBeVisible();
  await page.getByRole("button", { name: "Use saved copy in chat" }).click();
  await expect(page.getByText("Fit check")).toBeHidden();
  await expect(page.getByLabel("Model part")).toBeVisible();
  await expect(page.getByRole("slider")).toHaveCount(0);
  await expect(page.getByLabel("Model note")).toBeHidden();
  await options.click();
  await expect(page.getByText("Fit check")).toBeVisible();
  await expect(page.getByRole("slider")).toHaveCount(0);
  await page.getByLabel("Model note").fill("Second note");
  await page.getByRole("button", { name: "Clear note" }).click();
  await expect(page.getByLabel("Model note")).toHaveValue("");
  await expect(page.getByText("Fit check")).toBeVisible();
  await options.click();
  await expect(page.locator("body")).toHaveAttribute("data-transform", JSON.stringify({ scalePercent: 100, yaw: 0 }));
  await expect(page.locator("body")).toHaveAttribute("data-blob", /^[a-f0-9]{40}$/);
  expect(await page.locator("body").getAttribute("data-blob")).not.toBe(original);
  await expect(page.getByText("100 × 80 × 20 mm")).toBeVisible();
  await expect(page.getByRole("button", { name: "Save copy" })).toHaveCount(0);
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download GLB" }).click();
  expect((await download).suggestedFilename()).toBe("model.glb");
  expect(scannerRequests).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("fits a picked model above the phone keyboard and restores the tools without losing the pick", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await mount(page, false);
  await page.getByLabel("3D model file").setInputFiles({ name: "chair.glb", mimeType: "model/gltf-binary", buffer: model() });
  await page.getByRole("button", { name: "Save copy" }).click();
  await page.getByRole("button", { name: "Use saved copy in chat" }).click();
  const part = page.getByLabel("Model part");
  await part.selectOption({ index: 1 });
  const selected = await part.inputValue();
  expect(selected).not.toBe("");
  // Recreate the embedded file pane and composer with their measured insets.
  await page.evaluate(() => {
    const root = document.getElementById("root")!;
    root.style.height = "100%";
    document.body.className = "studio-context-workspace relative";
    document.body.dataset.typingCompact = "true";
    document.body.innerHTML = `
      <header>Navigation</header>
      <section data-model-pane style="height:306px;padding-bottom:174px">
        <div data-testid="files-viewer-header">History</div>
      </section>
      <div class="chat-composer-reading-area absolute inset-x-0 bottom-0">
        <form class="chat-composer-form"><input aria-label="Message"></form>
      </div>`;
    document.querySelector("section")!.append(root);
  });
  const input = page.getByLabel("Message");
  const reset = page.getByRole("button", { name: "Reset view" });
  await expect(reset).toBeVisible();
  await input.fill("Make this red");
  const canvas = page.locator("canvas");
  await expect(canvas).toHaveCSS("height", "132px");
  await expect(page.getByRole("banner")).toBeHidden();
  await expect(reset).toBeHidden();
  await page.setViewportSize({ width: 700, height: 350 });
  await page.locator("section").evaluate(panel => { panel.style.height = "158px"; });
  await expect(canvas).toHaveCSS("height", "158px");
  const bounds = (await canvas.boundingBox())!;
  expect(bounds.width).toBeGreaterThan(100);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual((await input.boundingBox())!.x);
  await expect(input).toBeFocused();
  // A background model must not change ordinary chat, even with the keyboard up.
  await page.locator("section").evaluate(panel => { delete panel.dataset.modelPane; });
  await expect(page.getByRole("banner")).toBeVisible();
  await page.evaluate(() => {
    delete document.body.dataset.typingCompact;
    document.querySelector("section")!.dataset.modelPane = "true";
  });
  await expect(reset).toBeVisible();
  await expect(part).toHaveValue(selected);
  await expect(input).toHaveValue("Make this red");
});

test("keeps local model import available in a build without a photo scanner", async ({ page }) => {
  const scannerRequests = await mount(page, false);
  await expect(page.getByRole("button", { name: "Import model" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Scan from photos" })).toHaveCount(0);
  await page.getByLabel("3D model file").setInputFiles({ name: "model.glb", mimeType: "model/gltf-binary", buffer: model() });
  await expect(page.getByRole("button", { name: "Save copy" })).toBeVisible();
  expect(scannerRequests).toEqual([]);
});

test("opens a saved capture without loading the scanner or offering fresh capture controls", async ({ page }) => {
  const scannerRequests = await mount(page);
  await page.getByLabel("3D model file").setInputFiles({ name: "capture.glb", mimeType: "model/gltf-binary", buffer: model(true) });
  await expect(page.getByText(/Object Capture estimate/)).toBeVisible();
  await expect(page.getByLabel("Measured height (mm)")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Reverse turn order" })).toHaveCount(0);
  expect(scannerRequests).toEqual([]);
});

test("turns eight local silhouettes into a measured copy and reopens it in chat", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const scannerRequests = await mount(page);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  expect(scannerRequests).toEqual([]);
  await button("Scan from photos").click();
  await expect(button("Scan with depth")).toHaveCount(0);
  await expect(page.getByLabel("Take a scan photo")).toHaveAttribute("capture", "environment");
  expect(scannerRequests).toContain("/src/ar/photoScan/PhotoScan.tsx");
  expect(scannerRequests).toContain("/src/ar/photoScan/build.ts");
  expect(scannerRequests.some(path => path.includes("reconstruct.worker"))).toBe(false);
  // Orthographic projections of a 100 × 80 × 20 mm box at 45° intervals.
  const views = await page.evaluate(() => Array.from({ length: 8 }, (_, i) => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 320;
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, 320, 320);
    ctx.fillStyle = "rgb(20,50," + (60 + i) + ")";
    const angle = Math.PI * i / 4;
    const half = Math.round(100 * Math.abs(Math.cos(angle)) + 20 * Math.abs(Math.sin(angle)));
    ctx.fillRect(160 - half, 80, 2 * half, 160);
    return canvas.toDataURL("image/png").split(",")[1];
  }));
  await page.getByLabel("Choose scan photos").setInputFiles(views.map((view, i) => ({
    name: i + ".png", mimeType: "image/png", buffer: Buffer.from(view, "base64"),
  })));
  await expect(page.getByText("8 of 8 views")).toBeVisible();
  await expect(button("Build 3D model")).toBeDisabled();
  await page.getByLabel("Height (mm)").fill("80");
  await page.getByLabel("Width (mm)").fill("100");
  const depth = page.getByLabel("Depth (mm)");
  await depth.fill("40");
  await button("Build 3D model").click();
  await expect(page.getByText(/Estimated depth.*Right.*Left/)).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText("8 of 8 views")).toBeVisible();
  await expect(button("Save copy")).toHaveCount(0);
  await depth.fill("20");
  await button("Build 3D model").click();
  const hint = page.getByText(/Estimated from eight outlines/);
  await expect(hint).toBeVisible({ timeout: 20_000 });
  expect(scannerRequests.some(path => path.includes("reconstruct.worker"))).toBe(true);
  await expect(page.getByText(/This scan has .* surfaces/)).toBeVisible();
  await expect(button("Use saved copy in chat")).toHaveCount(0);
  await button("Save copy").click();
  await button("Use saved copy in chat").click();
  await expect(button("Save copy")).toHaveCount(0);
  await expect(hint).toBeVisible();
  await expect(button("Reverse turn order")).toHaveCount(0);
  const part = page.getByLabel("Model part");
  await expect(part).toHaveValue("");
  await expect(page.locator("body")).toHaveAttribute("data-blob", /^[a-f0-9]{40}$/);
  await page.getByLabel("3D model", { exact: true }).click();
  await expect(part.locator("option:checked")).toHaveText("Front surface");
  const { pick, blob } = await page.evaluate(() => document.body.dataset);
  expect(JSON.parse(pick!)).toEqual({
    part: { label: "Front surface", nodeIndex: Number(await part.inputValue()) }, blobOid: blob,
  });
  await part.selectOption({ label: "Whole model" });
  await expect(part).toHaveValue("");
  await expect(page.getByText(/100(\.\d+)? × 80 × 20(\.\d+)? mm/)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("repairs a backwards scan without losing the front, edits or original copy", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mount(page);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const body = page.locator("body");
  // A block with a raised corner on its front right. Dimensions alone cannot
  // distinguish a clockwise capture from its mirror.
  const frames = await page.evaluate(() => Array.from({ length: 8 }, (_, i) => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 320;
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, 320, 320);
    ctx.fillStyle = "rgb(20,50," + (60 + i) + ")";
    const angle = Math.PI * i / 4, c = Math.cos(angle), s = Math.sin(angle);
    const base = 100 * Math.abs(c) + 60 * Math.abs(s);
    const upper = 30 * Math.abs(c) + 20 * Math.abs(s);
    ctx.fillRect(160 - base, 160, 2 * base, 80);
    ctx.fillRect(160 + 50 * c - 30 * s - upper, 80, 2 * upper, 80);
    return canvas.toDataURL("image/png").split(",")[1];
  }));
  async function build(order: number[]) {
    await button("Scan from photos").click();
    await page.getByLabel("Choose scan photos").setInputFiles(order.map(i => ({
      name: i + ".png", mimeType: "image/png", buffer: Buffer.from(frames[i], "base64"),
    })));
    await page.getByLabel("Height (mm)").fill("80");
    await button("Build 3D model").click();
    await expect(button("Reverse turn order")).toBeVisible();
  }
  await build([0, 1, 2, 3, 4, 5, 6, 7]);
  await expect(body).toHaveAttribute("data-blob", /^[a-f0-9]{40}$/);
  const correct = (await body.getAttribute("data-blob"))!;
  await button("More model options").click();
  await page.getByLabel("Model note").fill("First scan only");
  await button("Discard").click();
  await build([0, 7, 6, 5, 4, 3, 2, 1]);
  await button("More model options").click();
  await expect(page.getByLabel("Model note")).toHaveValue("");
  await expect(body).toHaveAttribute("data-transform", JSON.stringify({ scalePercent: 100, yaw: 0 }));
  await expect(body).not.toHaveAttribute("data-blob", correct);
  const mirror = (await body.getAttribute("data-blob"))!;
  await page.getByLabel("Model note").fill("Check raised corner");
  await button("Save copy").click();
  await expect(button("Use saved copy in chat")).toBeVisible();
  await button("Reverse turn order").click();
  await expect(body).toHaveAttribute("data-blob", correct);
  await expect(button("Use saved copy in chat")).toHaveCount(0);
  await expect(page.getByLabel("Model note")).toHaveValue("Check raised corner");
  await expect(body).toHaveAttribute("data-transform", JSON.stringify({ scalePercent: 100, yaw: 0 }));
  await button("Undo reversal").click();
  await expect(body).toHaveAttribute("data-blob", mirror);
  await expect(page.getByLabel("Model note")).toHaveValue("Check raised corner");
  await button("Reverse turn order").click();
  await expect(body).toHaveAttribute("data-blob", correct);
  const dimensions = await page.getByText(/× .* mm$/).innerText();
  await button("Save copy").click();
  await button("Use saved copy in chat").click();
  await button("More model options").click();
  await expect(page.getByText("Check raised corner", { exact: true })).toBeVisible();
  await expect(page.getByText(dimensions, { exact: true })).toBeVisible();
  await expect(button("Reverse turn order")).toHaveCount(0);
  await expect(button("Undo reversal")).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("calibrates a native object before save and keeps a USDZ fallback out of editable chat", async ({ page }) => {
  await page.addInitScript(data => {
    let attempts = 0;
    Object.assign(window, {
      CapacitorCustomPlatform: { name: "ios" },
      Capacitor: {
        PluginHeaders: [{ name: "InstafyAR", methods: ["getStatus", "scanObject"].map(name => ({ name, rtype: "promise" })) }],
        async nativePromise(plugin: string, method: string, args: { format?: string }) {
          if (plugin !== "InstafyAR") throw new Error("Unexpected native plugin");
          if (method === "getStatus") return { scanObject: true, editableObject: true };
          if (method !== "scanObject" || args.format !== "glb") throw new Error("Unexpected scan");
          document.body.dataset.scanCount = String(++attempts);
          if (attempts === 1) return { cancelled: true };
          if (attempts === 2) throw Object.assign(new Error("private location"), { code: "CAMERA_DENIED" });
          if (attempts === 3) return { format: "usdz", dataBase64: "UEsDBA==" };
          return { format: "glb", dataBase64: data };
        },
      },
    });
  }, model(true).toString("base64"));
  await page.setViewportSize({ width: 390, height: 844 });
  await mount(page);
  const body = page.locator("body");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await button("Scan from photos").click();
  await expect(button("Scan with depth")).toBeVisible();
  expect(await body.getAttribute("data-scan-count")).toBeNull();
  await button("Scan with depth").click();
  await expect(body).toHaveAttribute("data-scan-count", "1");
  await expect(page.getByText("0 of 8 views")).toBeVisible();
  await button("Scan with depth").click();
  await expect(page.getByRole("alert")).toContainText("Settings");
  await button("Scan with depth").click();
  await expect(page.getByRole("alert")).toContainText("photo textures");
  expect(await body.getAttribute("data-saved")).toBeNull();
  await button("Save USDZ copy").click();
  await expect(body).toHaveAttribute("data-saved", "usdz/UEsDBA==");
  await expect(button("Use saved copy in chat")).toHaveCount(0);
  await button("Discard").click();
  await button("Scan from photos").click();
  await button("Scan with depth").click();
  await expect(page.getByText("100 × 80 × 20 mm")).toBeVisible({ timeout: 20_000 });
  await expect(button("Reverse turn order")).toHaveCount(0);
  await page.getByText(/Check scale ·/).click();
  const input = page.getByLabel("Measured height (mm)");
  await input.fill("4000");
  await expect(button("Apply scale")).toBeDisabled();
  await input.fill("81,2");
  await button("Apply scale").click();
  await expect(page.getByText("101.5 × 81.2 × 20.3 mm")).toBeVisible();
  await button("Reset scale").click();
  await expect(page.getByText("100 × 80 × 20 mm")).toBeVisible();
  await expect(input).toHaveValue("");
  await input.fill("81.2");
  await button("Apply scale").click();
  await expect(button("Use saved copy in chat")).toHaveCount(0);
  await button("Save copy").click();
  await button("Use saved copy in chat").click();
  await expect(page.getByText(/Object Capture estimate/)).toBeVisible();
  await expect(page.getByText(/Color changes apply to the whole object/)).toBeVisible();
  await expect(page.getByText("101.5 × 81.2 × 20.3 mm")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("requires explicit capture and save with a simulated iOS bridge", async ({ page }) => {
  await page.addInitScript(() => {
    let cancelled = true;
    Object.assign(window, {
      CapacitorCustomPlatform: { name: "ios" },
      Capacitor: {
        PluginHeaders: [{
          name: "InstafyAR",
          methods: ["preview", "getStatus", "scanObject", "measure"].map(name => ({ name, rtype: "promise" })),
        }],
        async nativePromise(plugin: string, method: string, args: { dataBase64?: string }) {
          if (plugin !== "InstafyAR") throw new Error("Unexpected native plugin");
          if (method === "getStatus") return { preview: true, scanObject: true, scanRoom: false, measure: true };
          document.body.dataset.called = method;
          if (cancelled) {
            cancelled = false;
            return { cancelled: true };
          }
          if (method === "measure") return { metres: 1.275 };
          if (method === "preview") {
            document.body.dataset.preview = args.dataBase64;
            return {};
          }
          return { format: "usdz", dataBase64: "UEsDBA==" };
        },
      },
    });
  });
  await mount(page);
  const body = page.locator("body");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await expect(button("Scan object")).toBeVisible();
  expect(await body.getAttribute("data-called")).toBeNull();
  await expect(button("Scan room")).toHaveCount(0);
  await button("Scan object").click();
  await expect(body).toHaveAttribute("data-called", "scanObject");
  await expect(button("Save copy")).toHaveCount(0);
  await button("Scan object").click();
  await button("View in AR").click();
  await expect(body).toHaveAttribute("data-preview", "UEsDBA==");
  expect(await body.getAttribute("data-saved")).toBeNull();
  await button("Save copy").click();
  await expect(body).toHaveAttribute("data-saved", "usdz/UEsDBA==");
  await button("Discard").click();
  await button("Measure").click();
  await expect(page.getByText("Approx. 1275.0 mm")).toBeVisible();
  await expect(body).toHaveAttribute("data-saved", "usdz/UEsDBA==");
  await button("Save measurement").click();
  const json = Buffer.from(JSON.stringify({ metres: 1.275, approximate: true })).toString("base64");
  await expect(body).toHaveAttribute("data-saved", "json/" + json);
});
