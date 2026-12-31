import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fixtureEnvironment, policyScriptNames } from "./shared-browser-cobrowsing-e2e.mjs";

// Real-browser proof of where a scroll's wheels go. The production controller
// script, composed as runtime-agent composes it, scrolls loopback pages in one
// Chromium, in a run that asks for each site (the person allowed site.test
// alone). Most cases name the check in wheelReachInPage or the scroll step
// they stand for: with that check gone, the case fails. Not every check has a
// case. The site half of the check before the second wheel has none: a move
// to another site is a new document too, and only a move that begins while
// the document is read gets past the document half, a timing race that no
// case here sets up. The Rust test
// a_page_that_moved_on_at_the_wheel_gets_no_second_wheel pins that half. The
// address check before the first wheel has none either; the Rust test
// a_page_that_moved_on_at_the_pointer_gets_no_wheel pins it.
// A. Over a part in the middle that takes the wheel and moves nothing (a map,
//    a list at its end that keeps scrolls to itself), on a page whose
//    document has room, the page scrolls too: by one more wheel at the first
//    free corner of the view, the browser's own, which moves no pointer and
//    opens no menu there. A corner on a side list, on a frame or on the field
//    the focus is in is passed over, and so is every corner of a part that
//    fills the view; a document at its end gets no second wheel, and one
//    scrolled up gets it upward.
// B. Where the first wheel moved something, nothing more is made: a list
//    that scrolls, one that hides its overflow and is scrolled by its own
//    script, an editor that moves its lines, lists in a shadow root, slotted
//    into one or holding one, and parts that draw their rows anew with their
//    text inside elements (a terminal, editors, a calendar, rows that start
//    in bold).
// C. Over a dialog or a frame in the middle, or on a page whose body hides
//    its overflow, nothing more is made either.
// D. A plain page, and one that scrolls smoothly, take exactly one wheel.
// E. A page that moves on at the wheel, to a site the person never allowed
//    that looks the same, or to another page of its own, gets no second
//    wheel.
// F. A page whose frames, or frames and timers, never come gets one wheel,
//    well within the step's time.
// G. Under a pinch zoom nothing more is made.
// Every site is a loopback fixture; Chromium resolves no other host.
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const frontendRequire = createRequire(path.join(repositoryRoot, "packages/frontend/package.json"));
const playwrightRequire = createRequire(frontendRequire.resolve("@playwright/test"));
const { chromium } = playwrightRequire("playwright");
const playwrightDirectory = fs.realpathSync(path.dirname(playwrightRequire.resolve("playwright/package.json")));
const executablePath = chromium.executablePath();
// Retained with the co-browsing fixture's results, whose CI step runs this one.
const resultDirectory = path.join(repositoryRoot, "packages/frontend/test-results/browser-ci/shared-cobrowsing");
const resultFile = path.join(resultDirectory, "scroll-result.json");
const policyScript = (name) => `(function (module, require) {\n${
  fs.readFileSync(path.join(repositoryRoot, "packages/browser-action-policy", name), "utf8")
}\n})(undefined, undefined);`;
// The web-research skill's link-only list, embedded the way runtime-agent's
// embedded_link_only_sites() embeds it.
const linkOnlySites = fs.readFileSync(
  path.join(repositoryRoot, "packages/runtime-agent/assets/instafy/.agents/skills/instafy-web-research/references/link-only-sites.json"),
  "utf8",
);
const scriptSource = [
  ...policyScriptNames.map(policyScript),
  `globalThis.__instafyLinkOnlySites = ${linkOnlySites};`,
  ...["shared-browser-approval.js", "shared-browser-cli.js"]
    .map((name) => fs.readFileSync(path.join(repositoryRoot, "packages/runtime-agent/assets", name), "utf8")),
].join("\n");
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// What a step's result says of a page on a site the run never allowed.
const NOT_ALLOWED_WORDS = "has not been approved";

function writeProtectedJson(destination, value) {
  const temporary = `${destination}.${randomUUID()}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600, flag: "wx" });
  fs.renameSync(temporary, destination);
}

// Every page writes down each wheel it gets: where, and on what.
const page = (body, head = "") => `<!doctype html><html lang="en"><head><meta charset="utf-8"><link rel="icon" href="data:,"><title>Article</title>
<style>html,body{margin:0}body{font:16px/24px sans-serif}p{margin:0;height:48px}</style>${head}
<script>addEventListener("wheel", (e) => (window.__wheels ||= []).push([Math.round(e.clientX), Math.round(e.clientY), e.target.id || e.target.tagName]), { capture: true, passive: true });</script>
</head><body>${body}</body></html>`;
// A 6000 px document of paragraphs that each say something else.
const ARTICLE = Array.from({ length: 125 }, (_, index) =>
  `<p>Paragraph ${index + 1} of the article, with words of its own.</p>`).join("");
// Where a part sits in the middle of the 1280 by 720 view.
const MIDDLE = "position:absolute;left:340px;top:160px;width:600px;height:400px;";
// A map: it takes the wheel and moves nothing (a map that zooms), and counts
// the wheels it takes.
const MAP = (style = MIDDLE) => `<div id="map" style="${style}background:#9c9">Map</div>
<script>window.__map = 0; document.getElementById("map").addEventListener("wheel", (e) => { e.preventDefault(); window.__map += 1; }, { passive: false });</script>`;
// What a part reports of itself, beside the page's own scroll and wheels.
const STATE = (body) => `<script>window.__state = () => (${body});</script>`;
const ROWS = (count) => '<div style="height:24px">Row</div>'.repeat(count);
// A CSS menu that opens under a pointer, pinned in the top-left corner, and a
// count of every pointer event it gets.
const MENU = `<style>#menu{position:fixed;left:0;top:0;width:120px;height:40px;background:#fc9;z-index:5}#sub{display:none;position:absolute;left:0;top:40px;width:200px;height:200px;background:#f66}#menu:hover #sub{display:block}</style>
<div id="menu">Menu<div id="sub">Sub menu</div></div>
<script>(() => {
  const menu = document.getElementById("menu");
  const counts = {};
  for (const type of ["mouseover", "mouseenter", "mousemove", "pointerover", "pointerenter", "pointermove", "wheel"]) {
    counts[type] = 0;
    menu.addEventListener(type, () => { counts[type] += 1; }, { passive: true });
  }
  window.__state = () => {
    const hovered = [...document.querySelectorAll(":hover")];
    const last = hovered[hovered.length - 1];
    return { menu: { ...counts }, sub: getComputedStyle(document.getElementById("sub")).display, hoverInMenu: Boolean(last && last.closest("#menu")) };
  };
})();</script>`;
// A terminal drawn the way xterm.js's DOM renderer draws one: a native
// scroller beside the screen, not around it, and a fixed set of row divs whose
// spans are drawn anew as it scrolls. Its lines are short.
const TERMINAL = `<style>.xterm{position:absolute;left:340px;top:160px;width:600px;height:400px;background:#000;color:#ddd;font:13px/17px monospace}.xterm-viewport{position:absolute;inset:0;overflow-y:scroll}.xterm-rows>div{height:17px;overflow:hidden;white-space:pre}</style>
<div id="terminal" class="xterm"><div id="viewport" class="xterm-viewport"><div style="height:34000px"></div></div><div style="position:relative;width:600px;height:400px"><div id="rows" class="xterm-rows"></div></div></div>
<script>(() => {
  const viewport = document.getElementById("viewport");
  const rows = [];
  for (let index = 0; index < 23; index += 1) rows.push(document.getElementById("rows").appendChild(document.createElement("div")));
  const draw = () => {
    const first = Math.floor(viewport.scrollTop / 17);
    rows.forEach((row, index) => { row.innerHTML = "<span>$ ls " + ((first + index) % 7) + " file" + (first + index) + "</span>"; });
  };
  draw();
  viewport.addEventListener("scroll", draw);
  document.getElementById("terminal").addEventListener("wheel", (e) => {
    const before = viewport.scrollTop;
    viewport.scrollTop += e.deltaY;
    if (viewport.scrollTop !== before) e.preventDefault();
  }, { passive: false });
  window.__state = () => ({ part: Math.round(viewport.scrollTop) });
})();</script>`;
// An editor drawn the way Monaco draws one: lines of a span inside a span,
// ending before the middle, moved by `top` (18 px lines) or drawn anew in a
// pool of line divs beside a margin and a cursor (20 px lines).
const EDITOR_LINES = `<div id="editor" style="${MIDDLE}overflow:hidden;background:#1e1e1e;color:#ddd"><div id="lines" style="position:absolute;left:0;top:0;right:0;height:9000px">${
  Array.from({ length: 500 }, (_, index) =>
    `<div style="position:absolute;top:${index * 18}px;left:0;width:100%;height:18px;white-space:pre;font:13px/18px monospace"><span><span>let v${index} = f(${(index * 7919) % 1000});</span></span></div>`).join("")
}</div></div>
<script>(() => {
  let moved = 0;
  document.getElementById("editor").addEventListener("wheel", (e) => {
    e.preventDefault();
    moved = Math.max(0, moved + e.deltaY);
    document.getElementById("lines").style.top = -moved + "px";
  }, { passive: false });
  window.__state = () => ({ part: moved });
})();</script>`;
const EDITOR_POOL = `<style>.editor{position:absolute;left:340px;top:160px;width:600px;height:400px;overflow:hidden;background:#1e1e1e;color:#d4d4d4;font:13px/20px monospace}.margin{position:absolute;left:0;top:0;width:50px;height:400px;overflow:hidden}.number{position:absolute;left:0;width:40px;text-align:right}.scrollable{position:absolute;left:50px;top:0;width:550px;height:400px;overflow:hidden}.content{position:absolute;left:0;width:100000px;height:100000px}.line{position:absolute;width:100%;white-space:pre}.cursor{position:absolute;width:2px;background:#aeafad}</style>
<div id="pool-editor" class="editor"><div class="margin"><div id="numbers" style="position:absolute;left:0;width:50px"></div></div><div class="scrollable"><div id="content" class="content"><div id="view-lines"></div><div id="cursor" class="cursor"></div></div></div></div>
<script>(() => {
  const code = ["  }", "", "  return x;", "function f() {", "  let a = 1;", "  a++;", "}", ""];
  const lines = [];
  const numbers = [];
  for (let index = 0; index < 22; index += 1) {
    lines.push(document.getElementById("view-lines").appendChild(Object.assign(document.createElement("div"), { className: "line" })));
    numbers.push(document.getElementById("numbers").appendChild(Object.assign(document.createElement("div"), { className: "number" })));
  }
  let moved = 0;
  const render = () => {
    document.getElementById("content").style.top = -moved + "px";
    document.getElementById("numbers").style.top = -moved + "px";
    const first = Math.floor(moved / 20);
    lines.forEach((line, index) => {
      const number = first + index;
      line.style.top = number * 20 + "px";
      line.style.height = "20px";
      line.innerHTML = "<span><span>" + code[number % 8].replace("f()", "f" + number + "()").replace("= 1", "= " + number) + "</span></span>";
      numbers[index].style.top = number * 20 + "px";
      numbers[index].textContent = String(number + 1);
    });
    const cursor = document.getElementById("cursor");
    cursor.style.top = "60px";
    cursor.style.height = "20px";
    cursor.style.left = "120px";
  };
  render();
  document.getElementById("pool-editor").addEventListener("wheel", (e) => {
    e.preventDefault();
    moved = Math.max(0, moved + e.deltaY);
    render();
  }, { passive: false });
  window.__state = () => ({ part: moved });
})();</script>`;
// A month calendar that turns to the next month on the wheel; each day holds
// its number in a span.
const CALENDAR = `<style>#calendar{${MIDDLE}display:grid;grid-template-columns:repeat(7,1fr);grid-auto-rows:66px;background:#fff}#calendar>div{border:1px solid #ddd}</style>
<div id="calendar"></div>
<script>(() => {
  let month = 0;
  const draw = () => {
    document.getElementById("calendar").innerHTML = Array.from({ length: 42 }, (_, index) => "<div><span>" + (((index + month * 3) % 31) + 1) + "</span></div>").join("");
  };
  draw();
  document.getElementById("calendar").addEventListener("wheel", (e) => { e.preventDefault(); month += e.deltaY > 0 ? 1 : -1; draw(); }, { passive: false });
  window.__state = () => ({ part: month });
})();</script>`;
// Rows that start in bold ("<b>Item 7</b> in the list"), moved by a
// transform.
const BOLD_ROWS = `<div id="items" style="${MIDDLE}overflow:hidden;background:#fff"><div id="item-rows">${
  Array.from({ length: 400 }, (_, index) => `<div style="height:24px"><b>Item ${index}</b> in the list</div>`).join("")
}</div></div>
<script>(() => {
  let moved = 0;
  document.getElementById("items").addEventListener("wheel", (e) => {
    e.preventDefault();
    moved = Math.max(0, moved + e.deltaY);
    document.getElementById("item-rows").style.transform = "translateY(" + -moved + "px)";
  }, { passive: false });
  window.__state = () => ({ part: moved });
})();</script>`;
// A wheel that sends the page on to `{target}`, from the page at `from` only,
// at once or `later` ms on; the page it reaches looks the same.
const MOVES_ON = (from, later = 0) => `<script>addEventListener("wheel", () => {
  if (location.href !== "{site}${from}") return;
  setTimeout(() => { location.href = "{target}"; }, ${later});
}, { passive: true });</script>`;

const PAGES = {
  "/start": page("<p>Start</p>"),
  "/frame": page(ARTICLE),
  // A.
  "/map": page(`${ARTICLE}${MAP()}`),
  "/list-at-end": page(`${ARTICLE}<div id="list" style="${MIDDLE}overflow:auto;overscroll-behavior:contain;background:#eef"><div style="height:3000px">List</div></div>
<script>document.getElementById("list").scrollTop = 1e6;</script>${STATE('{ part: Math.round(document.getElementById("list").scrollTop), end: document.getElementById("list").scrollHeight - document.getElementById("list").clientHeight }')}`),
  "/side-list": page(`${ARTICLE}${MAP()}<div id="side" style="position:fixed;left:0;top:0;width:200px;height:300px;overflow:auto;background:#eef"><div style="height:3000px">Side list</div></div>
${STATE('{ side: Math.round(document.getElementById("side").scrollTop) }')}`),
  "/corner-frames": page(`${ARTICLE}${MAP()}<iframe src="/frame" style="position:fixed;left:0;top:0;width:200px;height:200px;border:0"></iframe><iframe src="/frame" style="position:fixed;right:0;top:0;width:200px;height:200px;border:0"></iframe>
${STATE("{ frames: [...document.querySelectorAll('iframe')].map((frame) => Math.round(frame.contentDocument.scrollingElement.scrollTop)) }")}`),
  "/whole-view-map": page(`${ARTICLE}${MAP("position:absolute;left:0;top:0;width:100vw;height:100vh;")}`),
  "/map-at-end": page(`${ARTICLE}${MAP("position:absolute;left:340px;top:5440px;width:600px;height:400px;")}`),
  "/map-further-down": page(`${ARTICLE}${MAP("position:absolute;left:340px;top:2160px;width:600px;height:400px;")}`),
  "/menu": page(`${ARTICLE}${MAP("position:absolute;left:340px;top:160px;width:600px;height:3000px;")}${MENU}`),
  "/focused-number": page(`${ARTICLE}${MAP()}<input id="number" type="number" value="5" style="position:fixed;left:0;top:0;width:120px;height:30px;z-index:5">
<script>document.getElementById("number").focus();</script>${STATE('{ number: document.getElementById("number").value, focused: document.activeElement && document.activeElement.id }')}`),
  // B.
  "/list": page(`${ARTICLE}<div id="list" style="${MIDDLE}overflow:auto;background:#eef"><div style="height:3000px">List</div></div>
${STATE('{ part: Math.round(document.getElementById("list").scrollTop) }')}`),
  "/hidden-list": page(`${ARTICLE}<div id="rows" style="${MIDDLE}overflow:hidden;background:#eef">${ROWS(200)}</div>
<script>document.getElementById("rows").addEventListener("wheel", (e) => { e.preventDefault(); e.currentTarget.scrollTop += e.deltaY; }, { passive: false });</script>
${STATE('{ part: Math.round(document.getElementById("rows").scrollTop) }')}`),
  "/moving-editor": page(`${ARTICLE}<div id="editor" style="${MIDDLE}overflow:hidden;background:#1e1e1e;color:#ddd;font:13px/24px monospace"><div id="lines">${
    Array.from({ length: 300 }, (_, index) => `<div style="height:24px;white-space:pre">Line ${index + 1} of the file, with more words on it, and more words still on it, to the end</div>`).join("")
  }</div></div>
<script>(() => {
  let moved = 0;
  document.getElementById("editor").addEventListener("wheel", (e) => {
    e.preventDefault();
    moved = Math.max(0, moved + e.deltaY);
    document.getElementById("lines").style.transform = "translateY(" + -moved + "px)";
  }, { passive: false });
  window.__state = () => ({ part: moved });
})();</script>`),
  "/shadow-list": page(`${ARTICLE}<div id="host" style="${MIDDLE}"></div>
<script>(() => {
  const root = document.getElementById("host").attachShadow({ mode: "open" });
  root.innerHTML = '<div id="inner" style="height:100%;overflow:auto;background:#eef">${ROWS(200)}</div>';
  window.__state = () => ({ part: Math.round(root.getElementById("inner").scrollTop) });
})();</script>`),
  "/shadow-host-list": page(`${ARTICLE}<div id="scroller" style="${MIDDLE}overflow:auto;background:#eef"></div>
<script>(() => {
  const scroller = document.getElementById("scroller");
  scroller.attachShadow({ mode: "open" }).innerHTML = '${ROWS(200)}';
  window.__state = () => ({ part: Math.round(scroller.scrollTop) });
})();</script>`),
  "/slotted-list": page(`${ARTICLE}<div id="slots" style="${MIDDLE}">${ROWS(200)}</div>
<script>(() => {
  const root = document.getElementById("slots").attachShadow({ mode: "open" });
  root.innerHTML = '<div id="box" style="height:100%;overflow:auto;background:#eef"><slot></slot></div>';
  window.__state = () => ({ part: Math.round(root.getElementById("box").scrollTop) });
})();</script>`),
  "/terminal": page(`${ARTICLE}${TERMINAL}`),
  "/editor-lines": page(`${ARTICLE}${EDITOR_LINES}`),
  "/editor-pool": page(`${ARTICLE}${EDITOR_POOL}`),
  "/calendar": page(`${ARTICLE}${CALENDAR}`),
  "/bold-rows": page(`${ARTICLE}${BOLD_ROWS}`),
  // C.
  "/dialog": page(`${ARTICLE}<div style="position:fixed;inset:0;background:rgba(0,0,0,.4)"><div id="dialog" style="position:absolute;left:340px;top:110px;width:600px;height:500px;overflow:auto;overscroll-behavior:contain;background:#fff"><div style="height:3000px">Dialog</div></div></div>
<script>document.getElementById("dialog").scrollTop = 1e6;</script>${STATE('{ part: Math.round(document.getElementById("dialog").scrollTop), end: document.getElementById("dialog").scrollHeight - document.getElementById("dialog").clientHeight }')}`),
  "/frame-middle": page(`${ARTICLE}<iframe id="frame" src="/frame" style="${MIDDLE}border:0"></iframe>
${STATE('{ part: Math.round(document.getElementById("frame").contentDocument.scrollingElement.scrollTop), frameWheels: document.getElementById("frame").contentWindow.__wheels || [] }')}`),
  "/scroll-lock": page(`${ARTICLE}${MAP()}`, "<style>body{overflow:hidden}</style>"),
  // D.
  "/article": page(ARTICLE),
  "/drawn": page(ARTICLE + `<script>addEventListener("scroll", () => {
    requestAnimationFrame(() => requestAnimationFrame(() => {
      document.querySelectorAll("p")[16].textContent = "The next section is ready";
    }));
  }, { once: true });</script>`),
  "/smooth": page(ARTICLE, "<style>html{scroll-behavior:smooth}</style>"),
  // E. Each moves on to the same page on other.test, or at "/moved" on
  // site.test, both of which look the same and do not move on.
  "/moves-on": page(`${ARTICLE}${MAP()}${MOVES_ON("/moves-on")}`),
  "/moves-on-later": page(`${ARTICLE}${MAP()}${MOVES_ON("/moves-on-later", 100)}`),
  "/scrolls-and-moves-on": page(`${ARTICLE}${MOVES_ON("/scrolls-and-moves-on", 50)}`),
  "/moves-on-here": page(`${ARTICLE}${MAP()}${MOVES_ON("/moves-on-here")}`),
  "/moved": page(`${ARTICLE}${MAP()}`),
  // F.
  "/frozen": page(`${ARTICLE}${MAP()}`, "<script>window.requestAnimationFrame = () => 0; window.setTimeout = () => 0;</script>"),
  "/no-frames": page(`${ARTICLE}${MAP()}`, "<script>window.requestAnimationFrame = () => 0;</script>"),
};
// Where each page that moves on sends its tab.
const TARGETS = {
  "/moves-on": "{other}/moves-on",
  "/moves-on-later": "{other}/moves-on-later",
  "/scrolls-and-moves-on": "{other}/scrolls-and-moves-on",
  "/moves-on-here": "{site}/moved",
};

// The page's scroll, the wheels it got and what its parts report.
function readState() {
  return {
    url: location.href,
    top: Math.round(document.scrollingElement.scrollTop),
    wheels: window.__wheels || [],
    map: window.__map,
    ...(window.__state ? window.__state() : {}),
  };
}

export async function runSharedBrowserScrollFixture() {
  assert.ok(fs.existsSync(executablePath), "Locked Playwright Chromium is missing; run pnpm --filter @instafy/frontend exec playwright install chromium");
  fs.mkdirSync(resultDirectory, { recursive: true });
  fs.rmSync(resultFile, { force: true });
  const temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "instafy-scroll-e2e-")));
  const profileDirectory = path.join(temporary, "profile");
  const approvalDirectory = path.join(temporary, "approvals");
  const markerPath = path.join(temporary, "agent-control.json");
  const actionsPath = path.join(temporary, "actions.jsonl");
  fs.mkdirSync(approvalDirectory, { mode: 0o700 });
  const environment = fixtureEnvironment(process.env, temporary);
  const children = new Set();
  let server;
  let context;
  try {
    // One server answers for both sites, with the same pages.
    let port = 0;
    const site = () => `http://site.test:${port}`;
    const other = () => `http://other.test:${port}`;
    server = createServer((request, response) => {
      const url = new URL(request.url, `http://${request.headers.host}`);
      request.resume();
      const body = PAGES[url.pathname];
      if (body === undefined) {
        response.writeHead(404, { "content-type": "text/html; charset=utf-8" }).end(page("<p>Not found</p>"));
        return;
      }
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      response.end(body
        .replaceAll("{target}", TARGETS[url.pathname] ?? "")
        .replaceAll("{site}", site())
        .replaceAll("{other}", other()));
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    port = server.address().port;

    context = await chromium.launchPersistentContext(profileDirectory, {
      executablePath,
      headless: true,
      viewport: { width: 1280, height: 720 },
      env: environment,
      // No host but the loopback fixtures resolves, so nothing leaves the machine.
      args: [
        "--remote-debugging-address=127.0.0.1",
        "--remote-debugging-port=0",
        "--host-resolver-rules=MAP site.test 127.0.0.1, MAP other.test 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      ],
    });
    const runPage = context.pages()[0];
    await runPage.goto(`${site()}/start`);
    // The fixture's own session: the tab's target, and a pinch zoom (G).
    const session = await context.newCDPSession(runPage);
    const { targetInfo } = await session.send("Target.getTargetInfo");
    let cdpPort;
    for (let attempt = 0; attempt < 200 && !cdpPort; attempt += 1) {
      try {
        cdpPort = Number(fs.readFileSync(path.join(profileDirectory, "DevToolsActivePort"), "utf8").split("\n")[0]);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        await delay(25);
      }
    }
    assert.ok(Number.isInteger(cdpPort) && cdpPort > 0, "Chromium did not expose its loopback CDP port");
    const authority = {
      version: 2, ownerId: randomUUID(), runId: randomUUID(),
      initiatorUserId: "00000000-0000-4000-8000-000000000005",
      browserPageId: targetInfo.targetId, displayName: "Fixture assistant", expiresAtMs: Date.now() + 600_000,
    };
    writeProtectedJson(markerPath, authority);

    const prompts = [];
    // The run asks for each site: site.test is allowed at its first prompt,
    // for this run only (not routine browsing), and any other prompt fails
    // the step it came in.
    async function runTool(method, requestPath, body = null) {
      const child = spawn(process.execPath, ["-", method, requestPath, ...(body ? [JSON.stringify(body)] : [])], {
        cwd: temporary,
        env: {
          ...environment,
          INSTAFY_SHARED_BROWSER_PLAYWRIGHT_PATH: playwrightDirectory,
          INSTAFY_SHARED_BROWSER_TRUSTED_NODE_MODULES_ROOT: path.dirname(playwrightDirectory),
          INSTAFY_SHARED_BROWSER_PAGE_ID: targetInfo.targetId,
          INSTAFY_PLAYWRIGHT_CDP_URL: `http://127.0.0.1:${cdpPort}`,
          INSTAFY_BROWSER_AGENT_CONTROL_FILE: markerPath,
          INSTAFY_SHARED_BROWSER_APPROVAL_DIR: approvalDirectory,
          INSTAFY_SHARED_BROWSER_APPROVAL_TIMEOUT_MS: "5000",
          INSTAFY_BROWSER_ACTIONS_FILE: actionsPath,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      children.add(child);
      child.stdin.on("error", () => {});
      child.stdin.end(scriptSource);
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      const seen = new Set();
      let failure;
      const answering = setInterval(() => {
        try {
          const request = JSON.parse(fs.readFileSync(path.join(approvalDirectory, "request.json"), "utf8"));
          if (seen.has(request.approvalId)) return;
          seen.add(request.approvalId);
          prompts.push(request);
          assert.ok(
            request.kind === "origin" && request.sourceOrigin === site(),
            `Unexpected prompt during ${requestPath}: ${request.kind} for ${request.sourceOrigin}`,
          );
          writeProtectedJson(path.join(approvalDirectory, "decision.json"), {
            version: 1, approvalId: request.approvalId, requestFingerprint: request.requestFingerprint,
            decision: "allow_origin", decidedByUserId: authority.initiatorUserId,
            decidedAtMs: Date.now(), expiresAtMs: request.expiresAtMs,
          });
        } catch (error) {
          if (error.code === "ENOENT" || error instanceof SyntaxError) return;
          failure = error;
          child.kill("SIGKILL");
        }
      }, 10);
      const timeout = setTimeout(() => {
        failure = new Error(`Fixture tool timed out: ${requestPath}`);
        child.kill("SIGKILL");
      }, 30_000);
      try {
        const code = await new Promise((resolve, reject) => {
          child.once("error", reject);
          child.once("close", resolve);
        });
        if (failure) throw failure;
        return { code, stdout, stderr, payload: code === 0 ? JSON.parse(stdout) : null };
      } finally {
        clearInterval(answering);
        clearTimeout(timeout);
        children.delete(child);
      }
    }
    const measurements = {};
    // One case: the page loaded and settled, `before` set up, one scroll that
    // ends well, and the page as it stands 700 ms on.
    async function scrolled(name, pathname, { y = 720, before = null } = {}) {
      await runPage.goto(`${site()}${pathname}`);
      await delay(200);
      if (before) await before();
      const started = Date.now();
      const result = await runTool("POST", "/v1/scroll", { x: 0, y });
      measurements[`${name}Ms`] = Date.now() - started;
      assert.equal(result.code, 0, `${name}: the scroll failed: ${result.stderr}`);
      await delay(700);
      return { payload: result.payload, state: await runPage.evaluate(readState) };
    }
    const second = (state) => state.wheels.slice(1).map(([left, top]) => [left, top]);
    // The page did not move, and nothing but the first wheel came.
    const oneWheel = (name, state) => {
      assert.equal(state.top, 0, `${name}: the page scrolled: ${JSON.stringify(state)}`);
      assert.equal(state.wheels.length, 1, `${name}: a second wheel came: ${JSON.stringify(state.wheels)}`);
      assert.deepEqual(state.wheels[0].slice(0, 2), [640, 360], name);
    };

    // A. The page scrolls past a part that took the wheel and moved nothing.
    let { state } = await scrolled("map", "/map");
    assert.equal(state.top, 720, `A map in the middle kept the page where it was: ${JSON.stringify(state)}`);
    assert.equal(state.map, 1);
    assert.deepEqual(state.wheels.map(([left, top, on]) => [left, top, on === "map" ? "map" : "page"]), [[640, 360, "map"], [0, 0, "page"]]);
    ({ state } = await scrolled("listAtEnd", "/list-at-end"));
    assert.equal(state.top, 720, `A list at its end kept the page where it was: ${JSON.stringify(state)}`);
    assert.equal(state.part, state.end, "The list at its end moved");
    // A side list in the top-left corner would take the second wheel: the
    // next corner gets it (takesWheel), and a frame in a corner is passed
    // over too.
    ({ state } = await scrolled("sideList", "/side-list"));
    assert.equal(state.top, 720, JSON.stringify(state));
    assert.equal(state.side, 0, "The side list in the corner scrolled");
    assert.deepEqual(second(state), [[1279, 0]], "The second wheel did not pass over the side list");
    ({ state } = await scrolled("cornerFrames", "/corner-frames"));
    assert.equal(state.top, 720, JSON.stringify(state));
    assert.deepEqual(state.frames, [0, 0], "A frame in a corner scrolled");
    assert.deepEqual(second(state), [[1279, 719]], "The second wheel did not pass over the frames");
    // A part that fills the view holds every corner (insideShown).
    ({ state } = await scrolled("wholeViewMap", "/whole-view-map"));
    oneWheel("A map that fills the view", state);
    assert.equal(state.map, 1);
    // A document at its end has no room down (roomY), and one scrolled down
    // gets its second wheel upward.
    ({ state } = await scrolled("mapAtEnd", "/map-at-end", { before: () => runPage.evaluate(() => scrollTo(0, 1e6)) }));
    assert.equal(state.top, 5280, JSON.stringify(state));
    assert.equal(state.wheels.length, 1, `A document at its end got a second wheel: ${JSON.stringify(state.wheels)}`);
    assert.equal(state.map, 1);
    ({ state } = await scrolled("mapScrolledUp", "/map-further-down", { y: -720, before: () => runPage.evaluate(() => scrollTo(0, 2000)) }));
    assert.equal(state.top, 1280, JSON.stringify(state));
    assert.equal(state.map, 1);
    // The second wheel is the browser's own at the corner: a menu there gets
    // the wheel and nothing that would open it, over two scrolls and a
    // snapshot.
    ({ state } = await scrolled("menu", "/menu"));
    const noPointer = { mouseover: 0, mouseenter: 0, mousemove: 0, pointerover: 0, pointerenter: 0, pointermove: 0 };
    const menuStayedShut = "The menu in the corner got a pointer or opened";
    assert.equal(state.top, 720, JSON.stringify(state));
    assert.deepEqual([state.menu, state.sub, state.hoverInMenu], [{ ...noPointer, wheel: 1 }, "none", false], menuStayedShut);
    const again = await runTool("POST", "/v1/scroll", { x: 0, y: 720 });
    assert.equal(again.code, 0, again.stderr);
    const read = await runTool("GET", "/v1/snapshot");
    assert.equal(read.code, 0, read.stderr);
    await delay(300);
    state = await runPage.evaluate(readState);
    assert.equal(state.top, 1440, JSON.stringify(state));
    assert.deepEqual([state.menu, state.sub, state.hoverInMenu], [{ ...noPointer, wheel: 2 }, "none", false], menuStayedShut);
    // A number field the focus is in steps on a wheel: its corner is passed
    // over.
    ({ state } = await scrolled("focusedNumber", "/focused-number"));
    assert.deepEqual([state.number, state.focused], ["5", "number"], `The focused number field changed: ${JSON.stringify(state)}`);
    assert.equal(state.top, 720, JSON.stringify(state));
    assert.deepEqual(second(state), [[1279, 0]], "The second wheel did not pass over the focused field");

    // B. The first wheel moved something: nothing more. A list that scrolls;
    // one that hides its overflow and is scrolled by its script, all its rows
    // alike, so only its offset tells; an editor whose lines move by a
    // transform, so only what the middle shows tells; and lists in a shadow
    // root (hitAt goes into it), the shadow root's host itself (up() leaves
    // it for its host) and rows slotted into one (up() follows the slot).
    for (const [name, pathname, moved] of [
      ["list", "/list", 720],
      ["hiddenList", "/hidden-list", 720],
      ["movingEditor", "/moving-editor", 720],
      ["shadowList", "/shadow-list", 720],
      ["shadowHostList", "/shadow-host-list", 720],
      ["slottedList", "/slotted-list", 720],
      // Parts that draw their rows anew with their text inside elements: a
      // terminal's rows of spans, editors' lines that end before the middle,
      // a calendar's days and rows that start in bold.
      ["terminal", "/terminal", 720],
      ["editorLines", "/editor-lines", 720],
      ["editorPool", "/editor-pool", 720],
      ["calendar", "/calendar", 1],
      ["boldRows", "/bold-rows", 720],
    ]) {
      ({ state } = await scrolled(name, pathname));
      assert.equal(state.part, moved, `${name}: the part did not move: ${JSON.stringify(state)}`);
      oneWheel(name, state);
    }

    // C. Over a dialog the page laid over itself, a frame in the middle, or
    // a page whose body hides its overflow: nothing more.
    ({ state } = await scrolled("dialog", "/dialog"));
    oneWheel("A dialog at its end", state);
    assert.equal(state.part, state.end, "The dialog moved");
    ({ state } = await scrolled("frameMiddle", "/frame-middle"));
    assert.equal(state.part, 720, `The frame in the middle did not scroll: ${JSON.stringify(state)}`);
    assert.equal(state.top, 0, JSON.stringify(state));
    assert.deepEqual([state.wheels, state.frameWheels.length], [[], 1], "A second wheel came to the page around a frame");
    ({ state } = await scrolled("scrollLock", "/scroll-lock"));
    oneWheel("A page whose body hides its overflow", state);
    assert.equal(state.map, 1);

    // D. A plain page, and one that scrolls smoothly, take one wheel.
    for (const [name, pathname] of [["plain", "/article"], ["smooth", "/smooth"]]) {
      ({ state } = await scrolled(name, pathname));
      assert.equal(state.top, 720, `${name}: ${JSON.stringify(state)}`);
      assert.equal(state.wheels.length, 1, `${name}: a second wheel came: ${JSON.stringify(state.wheels)}`);
    }

    // Check the reading returned by the command, independently of the
    // final position measured later.
    const drawn = await scrolled("drawn", "/drawn");
    assert.match(drawn.payload.visibleText, /The next section is ready/u);
    assert.equal(drawn.state.wheels.length, 1);
    // E. A page that moves on at the wheel to a site the person never
    // allowed, one that looks the same, at once, 100 ms on, or 50 ms after
    // it scrolled itself, gets no second wheel there; nor does one that
    // moves on to another page of its own.
    for (const [name, pathname, destination] of [
      ["movesOn", "/moves-on", `${other()}/moves-on`],
      ["movesOnLater", "/moves-on-later", `${other()}/moves-on-later`],
      ["scrollsAndMovesOn", "/scrolls-and-moves-on", `${other()}/scrolls-and-moves-on`],
      ["movesOnHere", "/moves-on-here", `${site()}/moved`],
    ]) {
      const { payload, state: moved } = await scrolled(name, pathname);
      assert.equal(moved.url, destination, `${name}: ${JSON.stringify(moved)}`);
      assert.deepEqual([moved.top, moved.wheels], [0, []], `${name}: the page it moved on to got a wheel: ${JSON.stringify(moved)}`);
      if (destination.startsWith(other())) {
        assert.ok(JSON.stringify(payload).includes(NOT_ALLOWED_WORDS), `${name}: ${JSON.stringify(payload).slice(0, 400)}`);
      }
    }

    // F. A page that draws no frames, and one whose timers never fire as
    // well: one wheel, and the step answers well within its time (`within`).
    ({ state } = await scrolled("noFrames", "/no-frames"));
    oneWheel("A page that draws no frames", state);
    assert.equal(state.map, 1);
    ({ state } = await scrolled("frozen", "/frozen"));
    oneWheel("A page whose frames and timers never come", state);
    assert.equal(state.map, 1);
    assert.ok(measurements.frozenMs < 6_000, `The step took ${measurements.frozenMs} ms`);

    // G. Under a pinch zoom the first wheel moves the zoomed view, which no
    // offset shows (Chromium tells the page of no wheel then): nothing more.
    let zoomedTop;
    try {
      ({ state } = await scrolled("pinched", "/map", {
        before: async () => {
          await session.send("Emulation.setPageScaleFactor", { pageScaleFactor: 2 });
          await delay(150);
        },
      }));
      zoomedTop = await runPage.evaluate(() => Math.round(window.visualViewport.offsetTop));
    } finally {
      await session.send("Emulation.setPageScaleFactor", { pageScaleFactor: 1 });
    }
    assert.ok(zoomedTop > 0, `The wheel did not move the zoomed view: ${zoomedTop}`);
    assert.equal(state.top, 0, `A pinched page got a second wheel: ${JSON.stringify(state)}`);

    assert.ok(
      prompts.length === 1 && prompts[0].sourceOrigin === site(),
      `The run asked other than once for site.test: ${JSON.stringify(prompts.map((request) => [request.kind, request.sourceOrigin]))}`,
    );
    const result = {
      status: "passed", fixtureVersion: 1, browserVersion: context.browser()?.version() ?? "unknown",
      platform: process.platform, architecture: process.arch, nodeVersion: process.version,
      measurements,
      assertions: [
        "over a map or a list at its end in the middle of a page whose document has room, a scroll moves the page by one more wheel at the first free corner of the view: past a side list or a frame in a corner, never on a part that fills the view or a focused number field, not down at the document's end, upward when scrolled up",
        "the second wheel is the browser's own at the corner: a menu there gets the wheel and no pointer event, and stays shut over two scrolls and a snapshot",
        "where the first wheel moved something, nothing more is made: a list, a list that hides its overflow with rows alike, an editor moved by a transform, lists in, as and slotted into a shadow root, a terminal, editors, a calendar and rows that start in bold",
        "over a dialog laid over the page, a frame in the middle or a body that hides its overflow, and on a plain or smoothly scrolling page, there is one wheel",
        "a page that moves on at the wheel, to a site never allowed that looks the same or to another page of its own, gets no second wheel, and the step says the site is not allowed",
        "a page that draws no frames, or whose timers never fire either, gets one wheel within the step's time, as does a pinched one",
      ],
      limitations: [
        "One Chromium at 1280 by 720, without browser zoom or a device scale factor.",
        "A part that moves what it shows without a scroll offset and shows the same at the five points read (rows alike drawn anew, a canvas) reads as unchanged, and the page scrolls with it.",
      ],
    };
    fs.writeFileSync(resultFile, `${JSON.stringify(result, null, 2)}\n`);
    return result;
  } finally {
    for (const child of children) child.kill("SIGKILL");
    await context?.close().catch(() => {});
    if (server) await new Promise((resolve) => server.close(resolve));
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 2) throw new Error("Usage: node scripts/shared-browser-scroll-e2e.mjs (no filters or skips)");
  runSharedBrowserScrollFixture().then((result) => {
    console.log(JSON.stringify(result, null, 2));
  }).catch((error) => {
    fs.mkdirSync(resultDirectory, { recursive: true });
    fs.writeFileSync(resultFile, `${JSON.stringify({ status: "failed", fixtureVersion: 1 })}\n`);
    console.error(error.stack || error.message);
    process.exitCode = 1;
  });
}
