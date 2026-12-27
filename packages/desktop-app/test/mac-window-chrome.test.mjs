import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import test from "node:test";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mainSource = readFileSync(path.join(__dirname, "..", "src", "main.ts"), "utf8");
const preloadSource = readFileSync(path.join(__dirname, "..", "src", "preload.ts"), "utf8");
const frontend = path.join(__dirname, "..", "..", "frontend", "src");
const layoutSource = readFileSync(path.join(frontend, "screens", "studio", "StudioContextLayout.css"), "utf8");
const sharedStyles = readFileSync(path.join(frontend, "styles", "tailwind.css"), "utf8");

// Geometry the frontend's integrated title bar depends on. These live in two
// packages that ship on different schedules, so the numbers are asserted here
// rather than trusted to stay in sync by inspection.
const TRAFFIC_LIGHT_DIAMETER_PX = 14;
const TRAFFIC_LIGHTS_END_X = 74; // three 14px native buttons on a 23px pitch from x=14
const RAIL_WIDTH_PX = 64; // --studio-organization-width at the default root size
const FIRST_TAB_OFFSET_PX = 24; // DESKTOP_TITLE_BAR_TAB_OFFSET_PX

function constant(name) {
  const match = mainSource.match(new RegExp(`const ${name} = (\\d+);`));
  assert.ok(match, `expected ${name} to be declared in main.ts`);
  return Number(match[1]);
}

test("native window buttons align with Studio's header and fit inside the reserved corner", () => {
  const position = mainSource.match(/trafficLightPosition:\s*\{\s*x:\s*(\d+),\s*y:\s*(\d+)\s*\}/);
  assert.match(layoutSource, /\.studio-context-layout\s*\{[^}]*--studio-context-height:\s*var\(--studio-desktop-header-height\)/);
  const header = sharedStyles.match(/--studio-desktop-header-height:\s*(\d+)px/);
  assert.ok(position && header, "native position and integrated header height must be available");
  const top = Number(position[2]);
  assert.equal(top + TRAFFIC_LIGHT_DIAMETER_PX / 2, Number(header[1]) / 2,
    "native buttons must share the header controls' vertical center");
  assert.ok(top + TRAFFIC_LIGHT_DIAMETER_PX <= constant("MAC_WINDOW_CHROME_INSET_PX"),
    "window controls must remain inside the inset reserved by older frontends");
});

test("the drag region is a corner, never a full-width bar", () => {
  // A full-width strip at maximum z-index makes the entire top row unusable
  // for anything interactive: a tab raised into it receives a window drag
  // instead of a click. The strip must therefore be bounded horizontally.
  const block = mainSource.slice(
    mainSource.indexOf("#instafy-mac-drag-region {"),
    mainSource.indexOf("#instafy-mac-drag-region *"),
  );
  assert.ok(block.includes("width:"), "drag region must set an explicit width");
  assert.ok(!/right:\s*0/.test(block), "drag region must not stretch to the right edge");
});

test("the drag corner covers the window buttons and stops short of the first tab", () => {
  const width = constant("MAC_WINDOW_CHROME_DRAG_CORNER_WIDTH_PX");
  assert.ok(
    width > TRAFFIC_LIGHTS_END_X,
    `drag corner (${width}) must cover the traffic lights, which end at ${TRAFFIC_LIGHTS_END_X}`,
  );
  const firstTabX = RAIL_WIDTH_PX + FIRST_TAB_OFFSET_PX;
  assert.ok(
    width <= firstTabX,
    `drag corner (${width}) must stop short of the first tab at x=${firstTabX}, or tab clicks drag the window`,
  );
});

test("the shell advertises the integrated title bar to the frontend", () => {
  // The frontend ships over the web and reaches installed apps immediately,
  // so it must be able to tell a shell that narrowed its drag region from one
  // that did not. Only darwin has traffic lights to work around.
  assert.match(preloadSource, /titleBarFree:\s*process\.platform === "darwin"/);
});

test("the Mac's app menu says Instafy, not the package's name", () => {
  // Electron fills in the roles' labels with app.name, which is
  // "@instafy/desktop-app": "Quit @instafy/desktop-app" (0.2.25).
  const start = mainSource.indexOf('label: "Instafy",');
  assert.ok(start >= 0, "the app menu is named Instafy");
  const menu = mainSource.slice(start, mainSource.indexOf('{ role: "fileMenu" }', start));
  for (const role of ["about", "hide", "quit"]) {
    const label = `${role[0].toUpperCase()}${role.slice(1)} Instafy`;
    assert.ok(menu.includes(`{ role: "${role}", label: "${label}" }`), label);
  }
  assert.ok(!menu.includes("app.name"));
});
