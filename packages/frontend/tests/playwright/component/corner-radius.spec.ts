import { expect, test, type Page } from "@playwright/test";
import { resolveViteReactDependencies } from "./viteComponentDependencies.js";

// Of two classes that set the same corners, the one later in the built CSS wins,
// whatever their order in the class string, and an important one always wins.
// Tailwind 4.1.14 built rounded-none as important, which squared the QR dialog on
// a computer. Unit tests apply no CSS, so real Chromium reads the corners here.
const FIXTURE = "/__corner-radius__";

async function mountCorners(page: Page) {
  const deps = await resolveViteReactDependencies(page);
  // The code's drawing is not under test, and its CommonJS package is not
  // among the ones this lane prebundles.
  await page.route(/\/react-qr-code[./]/, route => route.fulfill({
    contentType: "application/javascript", body: "export default () => null;",
  }));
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
      import ReactNS from '${deps.react}';
      import ReactDOMNS from '${deps.reactDomClient}';
      import { ComposerInviteQrModal } from '/src/screens/studio/components/ComposerInviteQrModal.tsx';
      import { ExtensionListRow } from '/src/screens/studio/components/ExtensionListRow.tsx';
      const h=(ReactNS.default??ReactNS).createElement,{createRoot}=ReactDOMNS.default??ReactDOMNS,noop=()=>{};
      createRoot(document.getElementById('root')).render(h('main',null,
        h(ExtensionListRow,{providerId:'camera',title:'Camera',description:'Take photos.',statusLabel:'Connected',summary:null}),
        h(ComposerInviteQrModal,{inviteUrl:'https://example.test/invite',role:'builder',onClose:noop,onCopy:noop,onShare:noop,shareAvailable:false,sharePending:false})));`,
  }));
  await page.goto(FIXTURE);
}

test("the invite QR dialog is square on a phone and rounded from tablet width up, and a list row stays square", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mountCorners(page);
  const dialog = page.getByRole("dialog", { name: "Invite QR code" }).locator("..");
  const row = page.getByTestId("project-provider-row-camera").locator("> div > div");
  await expect(dialog).toHaveCSS("border-radius", "0px");
  await expect(row).toHaveCSS("border-radius", "0px");

  await page.setViewportSize({ width: 1280, height: 844 });
  await expect(dialog).toHaveCSS("border-radius", "32px");
  await expect(row).toHaveCSS("border-radius", "0px");
});
