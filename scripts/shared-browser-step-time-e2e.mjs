import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import net from "node:net";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { fixtureEnvironment, installFixturePlaywright, policyScriptNames } from "./shared-browser-cobrowsing-e2e.mjs";

// Real-browser proof that one Shared Browser step has one time limit: the
// production controller script, composed as runtime-agent composes it, drives
// a real Chromium over CDP against a loopback fixture site. A search whose
// results page keeps the page busy for a minute fails once the step's time is
// up, as a site that did not answer, instead of waiting for the page, and so
// does a page that never finishes loading: their words name the next source,
// their address is refused for the rest of the turn, and the place's own site
// still opens. A page that answers and can be read but has not finished
// loading when the time is up is that step's answer, which says where to go
// if it lacks what the task needs, and its address is refused for the rest of
// the turn only, its Let Octo continue included; a prompt the
// person answers after more than the step's time is never cut short. A step
// whose time runs out still ends as every step ends: a window it opened is
// closed and said, and a hand-off it had not finished is never left behind. A
// load of a site that does not answer in time, opened from a blank tab or from
// a page that had loaded, by a navigation or a link, is stopped once the step
// stops waiting for it and fails as one that opened nothing and names where to
// go next, never as a blank page to navigate again nor as the page the tab
// still shows; the next step reaches the browser at once, and the site's late
// answer never loads. That address is then refused at once by navigate and
// open_tab, and the site is not asked again; an address whose own load had
// only just begun when the time ran out (a late redirect's target) is not. A
// form sent to such a site has reached it, so its load runs on and the step
// never says nothing was opened. An address the site
// answers 404 or 410 for fails as soon as that answer comes, saying it has no
// page, without waiting for the not-found page to load; a page that only reads
// as not found is still the step's page. A load the network cut (its
// connection closed with no answer) ends on the page the browser's own reload
// brings a second later, at the address a redirect led to, and fails only when
// that reload is cut too. A page with a few
// hundred controls is described in one call to the page each time a step
// reads it, not in one call per control. No model, Studio, controller, account
// or external site is used, and Chromium resolves no other host.
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const frontendRequire = createRequire(path.join(repositoryRoot, "packages/frontend/package.json"));
const playwrightRequire = createRequire(frontendRequire.resolve("@playwright/test"));
const { chromium } = playwrightRequire("playwright");
const executablePath = chromium.executablePath();
// Retained with the co-browsing fixture's results, whose CI step runs this one.
const resultDirectory = path.join(repositoryRoot, "packages/frontend/test-results/browser-ci/shared-cobrowsing");
const resultFile = path.join(resultDirectory, "step-time-result.json");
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

// The controller's step time (STEP_TIME_MS) and the most its late read of the
// page may add (LATE_READ_MS).
const STEP_TIME_MS = 20_000;
const LATE_READ_MS = 8_000;
// How long the results page keeps its page busy: far longer than a step.
const BUSY_MS = 60_000;
// How long the person takes to answer a prompt: longer than a step's time.
const SLOW_ANSWER_MS = 23_000;
// How long a click keeps the page busy after it opened a window: longer than
// a step's time and its late read, so the step answers before the page frees.
const WINDOW_BUSY_MS = 32_000;
// How long a form keeps the page busy once a field is highlighted: longer than
// a step's time, shorter than the step's time and its late read.
const FORM_BUSY_MS = 24_000;
// How long a "Load more" button's script keeps the page busy once its request
// was answered: longer than a step's time and its late read.
const LOAD_MORE_BUSY_MS = 32_000;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function writeProtectedJson(destination, value) {
  const temporary = `${destination}.${randomUUID()}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600, flag: "wx" });
  fs.renameSync(temporary, destination);
}

const page = (title, body, script = "") => `<!doctype html><html lang="en"><head><meta charset="utf-8"><link rel="icon" href="data:,">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'${script ? "; script-src 'unsafe-inline'" : ""}">
<title>${title}</title></head><body><h1>${title}</h1>${body}${script ? `<script>${script}</script>` : ""}</body></html>`;

// A site's own search, and a results page that, once it has loaded, keeps its
// page busy for BUSY_MS: what a heavy page script does to every read of it.
const SEARCH = `<form action="/results" method="get" role="search"><input type="search" name="q" aria-label="Search places"><button>Search</button></form>`;
const RESULTS = "<p>Results for your search.</p><p><a href=\"/places/tower\">The tower</a></p>";
const BUSY = `setTimeout(() => { const end = Date.now() + ${BUSY_MS}; while (Date.now() < end) {} }, 100);`;
// A button whose script sends a request of its own, loading no page, and then
// keeps the page busy: what the click did happened inside the page.
const LOAD_MORE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><link rel="icon" href="data:,">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; connect-src 'self'; script-src 'unsafe-inline'">
<title>Events</title></head><body><h1>Events</h1><p>Concerts this week.</p><button id="more" type="button">Load more</button>
<script>document.getElementById("more").addEventListener("click", () => {
  fetch("/api/more", { method: "POST" }).then(() => { const end = Date.now() + ${LOAD_MORE_BUSY_MS}; while (Date.now() < end) {} });
});</script></body></html>`;
// A button that opens another window, then keeps the page busy; once free, the
// page sends that window somewhere else.
const WINDOW = `<button id="open" type="button">Open details</button>`;
const OPENS_WINDOW = `document.getElementById("open").addEventListener("click", () => {
  const opened = window.open("/popup");
  const end = Date.now() + ${WINDOW_BUSY_MS}; while (Date.now() < end) {}
  try { opened.location = "/popup?later=1"; } catch (_) {}
});`;
// A page that keeps changing its own address, as a page's script does when it
// follows what it shows.
const LIVE = `let shown = 0; setInterval(() => history.replaceState(null, "", "?shown=" + (shown += 1)), 200);`;
// A page that has loaded but shows nothing yet: its content stays hidden, as a
// page's does while its script still builds it.
const HIDDEN = `<!doctype html><html lang="en"><head><meta charset="utf-8"><link rel="icon" href="data:,">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Opening hours</title><style>body { visibility: hidden; }</style></head>
<body><h1>Opening hours</h1><p>Open daily from 9 to 17.</p><a href="/places/tower">The tower</a></body></html>`;
const BUSY_MESSAGE = "The page is still busy, so it could not be read yet. Take a snapshot in a moment.";
// What a load answers whose site sent nothing back before the step stopped
// waiting for it, from a blank tab and from a page that had loaded: nothing was
// opened, and Octo goes to the next source in the same turn, as the browser
// skill's "Finding a page" says.
const FINDING_A_PAGE = 'Go on in this turn as "Finding a page" says.';
const NEXT_SOURCE = `Don't open this address again in this turn. ${FINDING_A_PAGE}`;
// What a step answers whose page was still busy when its time ran out: the
// same as a site that sent nothing, so the turn goes to the next source.
const BUSY_UNANSWERED_MESSAGE = `The site did not answer in time, so nothing on its page could be read. ${NEXT_SOURCE}`;
// A tourism site's page that never finishes loading: its head and a hidden
// body come at once, and the rest never does, so it shows nothing.
const NEVER_LOADS_START = `<!doctype html><html lang="en"><head><meta charset="utf-8"><link rel="icon" href="data:,">
<title>Visit the city</title><style>body { visibility: hidden; }</style></head><body><h1>Visit the city</h1><p>Opening hours of the bookshop.</p>${" ".repeat(2048)}`;
const UNANSWERED_MESSAGE = `The site did not answer in time, so nothing was opened and the page is still blank. ${NEXT_SOURCE}`;
const UNANSWERED_LOADED_MESSAGE = `The site did not answer in time, so nothing was opened and the tab still shows the page it showed before. ${NEXT_SOURCE}`;
// What navigate and open_tab answer for that address while the chat's browser
// turns refuse it (10 minutes): nothing is asked or loaded.
const REFUSED_AGAIN_MESSAGE = `This address did not answer in Instafy's browser in the last 10 minutes, so it was not opened again. ${NEXT_SOURCE}`;
// A tourism site's listing page: its text comes at once, then a script it
// waits for that does not come in time, so the page has not finished loading
// when the step's time runs out, and is read as it is then.
const SLOW_LISTING = `<!doctype html><html lang="en"><head><meta charset="utf-8"><link rel="icon" href="data:,">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'">
<title>Things to do</title></head><body><h1>Things to do</h1><p>Museums, gardens and shops in the city.</p>
<p><a href="/places/tower">The tower</a></p><script src="/listing-script"></script><p>More places.</p></body></html>`;
// What a navigate or open_tab adds whose page was read only as its time ran
// out, and what they answer for that page's address for the rest of the turn.
const OPENED_LATE_NEXT_SOURCE = `If this page doesn't show what you need, don't open it again in this turn. ${FINDING_A_PAGE}`;
const OPENED_LATE_AGAIN_MESSAGE = `This address was still loading after 20 seconds earlier in this turn, so it was not opened again. ${NEXT_SOURCE}`;
// How long a step whose site did not answer may take past its time: stopping
// the load and ending its guards, never a read of the page while it waits.
const UNANSWERED_ANSWER_MS = 5_000;
// What a navigation answers when the site says the address has no page.
const NO_PAGE_MESSAGE = `This address has no page. ${FINDING_A_PAGE}`;
// How long a shop's server cuts the connection of every request for its page
// after the first one: Chromium's own quick retry comes within it, and its
// reload of a page the network cut, a second after its error page, after it.
const CUT_MS = 500;
// The most a load the network cut may take to end: the browser's reload and
// its answer, or its cut.
const CUT_ANSWER_MS = 8_000;
// A site's not-found page: its head and heading come at once, and the rest of
// it takes longer than a step (a heavy page's scripts hold its load as long).
const NOT_FOUND_START = `<!doctype html><html lang="en"><head><meta charset="utf-8"><link rel="icon" href="data:,">
<title>Page not found</title></head><body><h1>Page not found</h1><p>Oops! That page can't be found.</p>${" ".repeat(2048)}`;
// How long a click waits for the page it opens (the controller's action
// timeout), which may end before the step's time does.
const CLICK_WAIT_MS = 15_000;
// A redirect a site sends late in a step (after LATE_REDIRECT_MS), to an
// address that answers within seconds (AFTER_REDIRECT_MS): the step's time
// runs out while that address's own load has only just begun.
const LATE_REDIRECT_MS = STEP_TIME_MS - 4_000;
const AFTER_REDIRECT_MS = 6_000;
// A form whose script does heavy work once one of its fields is highlighted.
const FORM = `<form><label>Your name <input name="name"></label><label>Your city <input name="city"></label></form>`;
// A transport operator's page: menus of links that open on hover, timetables
// with links and buttons, a footer of links, and the journey planner's two
// lists and its button. Over 500 controls, about 230 of them shown.
const STATIONS = Array.from({ length: 80 }, (_, n) => ["Trindade", "São Bento", "Aliados"][n] ?? `Station ${n + 1}`);
const MENUS = Array.from({ length: 12 }, (_, m) => `<li><button type="button" aria-expanded="false">Menu ${m + 1}</button><ul hidden>${
  Array.from({ length: 25 }, (_, l) => `<li><a href="/pages/${m}/${l}">Page ${m + 1}.${l + 1}</a></li>`).join("")}</ul></li>`).join("");
const PLANNER = `<nav><ul>${MENUS}</ul></nav>
<form action="/route"><label>Start <select name="from">${STATIONS.map((name) => `<option>${name}</option>`).join("")}</select></label>
<label>End <select name="to">${STATIONS.map((name) => `<option>${name}</option>`).join("")}</select></label>
<input type="button" value="Plan journey"></form>
${Array.from({ length: 60 }, (_, n) => `<p>Line ${n + 1}: every 6 minutes. <a href="/lines/${n}">Line ${n + 1}</a> <button type="button">Share line ${n + 1}</button></p>`).join("")}
<footer>${Array.from({ length: 100 }, (_, n) => `<a href="/about/${n}">About ${n + 1}</a>`).join(" ")}</footer>`;
// What carries the controller's control describer to the page: its source.
const DESCRIBER_SOURCE = "function describeInPage(";

// A pass-through to Chromium's DevTools socket that counts the messages that
// carry the describer to the page. It asks for no compression of the socket,
// reads the controller's frames unmasked (RFC 6455 §5.3), and passes every
// byte after the opening request on unchanged.
async function describerCountingSocket(browserSocketUrl) {
  const target = new URL(browserSocketUrl);
  let sent = 0;
  let adopted = 0;
  let attached = 0;
  let counts = 0;
  const sockets = new Set();
  const server = net.createServer((client) => {
    const upstream = net.connect(Number(target.port), target.hostname);
    sockets.add(client).add(upstream);
    let pending = Buffer.alloc(0);
    let upgraded = false;
    let parts = [];
    client.on("data", (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      if (!upgraded) {
        const end = pending.indexOf("\r\n\r\n");
        if (end < 0) return;
        upgraded = true;
        const request = pending.subarray(0, end + 4).toString("latin1")
          .split("\r\n").filter((line) => !/^sec-websocket-extensions:/iu.test(line)).join("\r\n");
        pending = pending.subarray(end + 4);
        upstream.write(Buffer.from(request, "latin1"));
        upstream.write(pending);
      } else {
        upstream.write(chunk);
      }
      for (;;) {
        if (pending.length < 2) return;
        let length = pending[1] & 0x7f;
        let offset = 2;
        if (length === 126) {
          if (pending.length < 4) return;
          length = pending.readUInt16BE(2);
          offset = 4;
        } else if (length === 127) {
          if (pending.length < 10) return;
          length = Number(pending.readBigUInt64BE(2));
          offset = 10;
        }
        const masked = (pending[1] & 0x80) !== 0;
        const mask = offset;
        if (masked) offset += 4;
        if (pending.length < offset + length) return;
        const payload = Buffer.from(pending.subarray(offset, offset + length));
        if (masked) for (let index = 0; index < payload.length; index += 1) payload[index] ^= pending[mask + (index % 4)];
        const final = (pending[0] & 0x80) !== 0;
        const control = (pending[0] & 0x0f) >= 0x8;
        pending = pending.subarray(offset + length);
        if (control) continue;
        parts.push(payload);
        if (final) {
          const message = Buffer.concat(parts).toString("utf8");
          if (message.includes(DESCRIBER_SOURCE)) sent += 1;
          if (message.includes('"method":"DOM.resolveNode"')) adopted += 1;
          if (message.includes('"method":"Target.attachToTarget"')) attached += 1;
          if (message.includes('"(elements) => elements.length"')) counts += 1;
          parts = [];
        }
      }
    });
    upstream.on("data", (chunk) => client.write(chunk));
    const close = () => { client.destroy(); upstream.destroy(); };
    for (const socket of [client, upstream]) {
      socket.on("close", close);
      socket.on("error", close);
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = new URL(browserSocketUrl);
  url.port = String(server.address().port);
  return {
    url: url.toString(),
    sent: () => sent,
    adopted: () => adopted,
    attached: () => attached,
    counts: () => counts,
    reset: () => { sent = 0; adopted = 0; attached = 0; counts = 0; },
    close: () => new Promise((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(resolve);
    }),
  };
}

const BUSY_ON_HIGHLIGHT = `let busy = false;
new MutationObserver(() => {
  if (busy || !document.querySelector("input[style*=outline]")) return;
  busy = true;
  setTimeout(() => { const end = Date.now() + ${FORM_BUSY_MS}; while (Date.now() < end) {} }, 0);
}).observe(document.body, { subtree: true, attributes: true, attributeFilter: ["style"] });`;

export async function runSharedBrowserStepTimeFixture() {
  assert.ok(fs.existsSync(executablePath), "Locked Playwright Chromium is missing; run pnpm --filter @instafy/frontend exec playwright install chromium");
  fs.mkdirSync(resultDirectory, { recursive: true });
  fs.rmSync(resultFile, { force: true });
  const temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "instafy-step-time-e2e-")));
  const profileDirectory = path.join(temporary, "profile");
  const approvalDirectory = path.join(temporary, "approvals");
  const markerPath = path.join(temporary, "agent-control.json");
  const actionsPath = path.join(temporary, "actions.jsonl");
  fs.mkdirSync(approvalDirectory, { mode: 0o700 });
  const environment = fixtureEnvironment(process.env, temporary);
  const children = new Set();
  let server;
  let context;
  // Answers of the site that does not answer in time, held until the case ends.
  const unanswered = [];
  // Not-found pages whose rest has not been sent yet.
  const unfinished = [];
  // Pages that never finish loading.
  const neverEnding = [];
  // The listing page's script, held while `holdListingScript` is set.
  const heldScripts = [];
  // When each request for a page whose connection is cut came, by its path.
  const cutAt = new Map();
  let holdListingScript = true;
  try {
    const playwrightDirectory = installFixturePlaywright(temporary, environment);
    const requests = [];
    server = createServer((request, response) => {
      const url = new URL(request.url, "http://fixture.invalid");
      requests.push(`${request.method} ${url.pathname}${url.search}`);
      if (url.pathname === "/slow") {
        unanswered.push(response);
        return;
      }
      if (url.pathname === "/listing-script") {
        if (holdListingScript) {
          heldScripts.push(response);
          return;
        }
        response.writeHead(200, { "content-type": "text/javascript", "cache-control": "no-store" }).end("");
        return;
      }
      if (url.pathname === "/things-to-do") {
        response.writeHead(302, { location: "/listing", "cache-control": "no-store" }).end();
        return;
      }
      if (url.pathname === "/listing") {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(SLOW_LISTING);
        return;
      }
      if (url.pathname === "/late-redirect") {
        setTimeout(() => response.writeHead(302, { location: "/after-redirect", "cache-control": "no-store" }).end(), LATE_REDIRECT_MS);
        return;
      }
      if (url.pathname === "/after-redirect") {
        setTimeout(() => {
          response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
          response.end(page("Opening hours", "<p>Open daily from 09:00 to 19:30.</p>"));
        }, AFTER_REDIRECT_MS);
        return;
      }
      if (url.pathname === "/api/more") {
        response.writeHead(204, { "cache-control": "no-store" }).end();
        return;
      }
      // A shop's product address, whose redirect leads to its page on a server
      // that closes the connection of every request for it, with no answer,
      // for CUT_MS after the first one ("/cut/reader") or always
      // ("/cut/always").
      if (url.pathname === "/cut/product") {
        response.writeHead(302, { location: "/cut/reader?ref=menu", "cache-control": "no-store" }).end();
        return;
      }
      if (url.pathname === "/cut/reader" || url.pathname === "/cut/always") {
        const times = cutAt.get(url.pathname) ?? [];
        cutAt.set(url.pathname, [...times, Date.now()]);
        if (url.pathname === "/cut/always" || Date.now() - (times[0] ?? Date.now()) < CUT_MS) {
          request.socket.destroy();
          return;
        }
        response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        response.end(page("Reader", "<p>A 6-inch screen and 16 GB of storage.</p>"));
        return;
      }
      if (url.pathname === "/never-loads") {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        response.write(NEVER_LOADS_START);
        neverEnding.push(response);
        return;
      }
      if (url.pathname === "/reviews/slow-not-found") {
        response.writeHead(404, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        response.write(NOT_FOUND_START);
        unfinished.push(response);
        return;
      }
      // Answers with no page at all, whose loads Chromium fails itself.
      const empty = { "/reviews/empty-not-found": 404, "/reviews/empty-gone": 410 }[url.pathname];
      if (empty) {
        response.writeHead(empty, { "content-length": "0", "cache-control": "no-store" }).end();
        return;
      }
      const noPage = { "/reviews/not-found": [404, "Page not found"], "/reviews/gone": [410, "Page gone"] }[url.pathname];
      if (noPage) {
        response.writeHead(noPage[0], { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        response.end(page(noPage[1], "<p>Oops! That page can't be found.</p>"));
        return;
      }
      const body = {
        "/": [page("Places", SEARCH)], "/results": [page("Results", RESULTS, BUSY)], "/places/tower": [page("The tower", "<p>Open daily.</p>")],
        "/window": [page("Details", WINDOW, OPENS_WINDOW)], "/popup": [page("Popup", "<p>Another window.</p>")], "/form": [page("Your details", FORM, BUSY_ON_HIGHLIGHT)],
        "/hidden": [HIDDEN], "/places/live": [page("The tower", "<p>Open daily.</p>", LIVE)], "/planner": [page("Plan a journey", PLANNER)],
        "/visit": [page("Visiting", "<p><a href=\"/slow\">Opening hours</a></p>")],
        "/reviews/soft-not-found": [page("Page not found", "<p>Sorry! Page not found.</p>")],
        "/ask": [page("Ask us", "<form action=\"/slow\" method=\"post\"><label>Your question <input name=\"question\"></label><button>Send question</button></form>")],
        // The bookshop's own site, at a name of its own.
        "/bookshop-hours": [page("Bookshop", "<p>Open daily from 10:00 to 19:00.</p>")],
        "/events": [LOAD_MORE],
      }[url.pathname];
      if (!body) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      response.end(body[0]);
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    // A public name, as a site's own search is free only on a public site.
    const origin = `http://places.test:${server.address().port}`;
    // The bookshop's own site, another public name on the same fixture server.
    const bookshop = `http://bookshop.test:${server.address().port}`;

    context = await chromium.launchPersistentContext(profileDirectory, {
      executablePath,
      headless: true,
      viewport: { width: 1000, height: 800 },
      env: environment,
      // No host but the loopback fixture resolves, so nothing leaves the machine.
      args: ["--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0", "--host-resolver-rules=MAP places.test 127.0.0.1, MAP bookshop.test 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
    });
    const runPage = context.pages()[0];
    await runPage.goto(`${origin}/`);
    const session = await context.newCDPSession(runPage);
    const { targetInfo } = await session.send("Target.getTargetInfo");
    await session.detach();
    const runPageId = targetInfo.targetId;
    let port;
    for (let attempt = 0; attempt < 200 && !port; attempt += 1) {
      try {
        port = Number(fs.readFileSync(path.join(profileDirectory, "DevToolsActivePort"), "utf8").split("\n")[0]);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        await delay(25);
      }
    }
    assert.ok(Number.isInteger(port) && port > 0, "Chromium did not expose its loopback CDP port");
    const authority = {
      version: 2, ownerId: randomUUID(), runId: randomUUID(),
      initiatorUserId: "00000000-0000-4000-8000-000000000005",
      browserPageId: runPageId, displayName: "Fixture assistant", expiresAtMs: Date.now() + 600_000,
    };
    writeProtectedJson(markerPath, authority);

    const prompts = [];
    // `answerAfterMs`: how long the person takes to answer each prompt.
    // `cdpUrl`: where the controller reaches the browser, when not its own address.
    async function runTool(method, requestPath, body = null, decisions = [], { answerAfterMs = 0, cdpUrl = null } = {}) {
      const started = performance.now();
      const child = spawn(process.execPath, ["-", method, requestPath, ...(body ? [JSON.stringify(body)] : [])], {
        cwd: temporary,
        env: {
          ...environment,
          INSTAFY_SHARED_BROWSER_PLAYWRIGHT_PATH: playwrightDirectory,
          INSTAFY_SHARED_BROWSER_TRUSTED_NODE_MODULES_ROOT: path.dirname(playwrightDirectory),
          INSTAFY_SHARED_BROWSER_PAGE_ID: runPageId,
          INSTAFY_PLAYWRIGHT_CDP_URL: cdpUrl ?? `http://127.0.0.1:${port}`,
          INSTAFY_BROWSER_AGENT_CONTROL_FILE: markerPath,
          INSTAFY_SHARED_BROWSER_APPROVAL_DIR: approvalDirectory,
          // Long enough for the slow answer below.
          INSTAFY_SHARED_BROWSER_APPROVAL_TIMEOUT_MS: "60000",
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
          const decision = decisions[seen.size - 1];
          assert.ok(decision, `Unexpected prompt during ${requestPath}: ${request.display?.label}`);
          setTimeout(() => {
            try {
              writeProtectedJson(path.join(approvalDirectory, "decision.json"), {
                version: 1, approvalId: request.approvalId, requestFingerprint: request.requestFingerprint,
                decision, decidedByUserId: authority.initiatorUserId,
                decidedAtMs: Date.now(), expiresAtMs: request.expiresAtMs,
              });
            } catch (error) {
              failure = error;
              child.kill("SIGKILL");
            }
          }, answerAfterMs);
        } catch (error) {
          if (error.code === "ENOENT" || error instanceof SyntaxError) return;
          failure = error;
          child.kill("SIGKILL");
        }
      }, 10);
      // Well past one step's time and its late read, and well short of the
      // busy page's minute.
      const timeout = setTimeout(() => {
        failure = new Error(`Fixture tool timed out: ${requestPath}`);
        child.kill("SIGKILL");
      }, Math.max(STEP_TIME_MS + LATE_READ_MS + 12_000, answerAfterMs + STEP_TIME_MS + 10_000));
      try {
        const code = await new Promise((resolve, reject) => {
          child.once("error", reject);
          child.once("close", resolve);
        });
        if (failure) throw failure;
        return { code, stdout, stderr, wallMs: performance.now() - started, payload: code === 0 ? JSON.parse(stdout) : null };
      } finally {
        clearInterval(answering);
        clearTimeout(timeout);
        children.delete(child);
      }
    }
    const ok = async (...args) => {
      const result = await runTool(...args);
      assert.equal(result.code, 0, `${args[1]} failed: ${result.stderr}`);
      return result;
    };

    // 1. A prompt the person answers after more than a step's time: the step
    // waits for the answer, then reads the page as usual. Its time stopped
    // while the prompt waited.
    const slow = await ok("GET", "/v1/snapshot", null, ["allow_routine"], { answerAfterMs: SLOW_ANSWER_MS });
    assert.equal(prompts.length, 1, "The site asked once");
    assert.ok(slow.wallMs >= SLOW_ANSWER_MS, `The step waited for the answer (${Math.round(slow.wallMs)} ms)`);
    assert.equal(slow.payload.stepTimedOut, undefined, "A step waiting for the person is not cut short");
    assert.equal(slow.payload.url, `${origin}/`);
    assert.ok(slow.payload.interactiveElements.some((element) => element.label === "Search places"), "The search box is observed");
    const actions = () => fs.readFileSync(actionsPath, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));

    // 1a. A page with a few hundred controls: each read of it describes them
    // in one call to the page. One call per control sent the describer again
    // for every control: a choice on a journey planner took 12 s where a read
    // of the page took 6.5 s, as a choice or a click reads the page twice (its
    // check, then its result). Counted on the browser's own socket.
    const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    const counted = await describerCountingSocket(webSocketDebuggerUrl);
    let planner;
    let chose;
    try {
      const small = await ok("GET", "/v1/snapshot", null, [], { cdpUrl: counted.url });
      assert.deepEqual(small.payload.interactiveElements, slow.payload.interactiveElements);
      assert.equal(counted.sent(), 1);
      assert.equal(counted.attached(), 0, "A reading reuses the page session for live tab and document checks");
      assert.equal(counted.counts(), 0, "Short arrays need no separate size probe");
      counted.reset();
      await ok("POST", "/v1/navigate", { url: `${origin}/planner` });
      planner = await ok("GET", "/v1/snapshot", null, [], { cdpUrl: counted.url });
      assert.equal(counted.counts(), 1, "Dense control selection checks the actual array length");
      assert.equal(planner.payload.interactiveElements.length, 200, "The page's first 200 shown controls are observed");
      assert.ok(planner.payload.omittedControls > 250, `The hidden ones are counted (${planner.payload.omittedControls})`);
      assert.equal(counted.sent(), 1, `One read sent the describer once (${counted.sent()} times)`);
      // Allow unrelated lookups (e.g. body) but catch adopting all 535
      // controls if the isolated read ever silently falls back.
      assert.ok(counted.adopted() <= 210, `Too many elements adopted for one read (${counted.adopted()})`);
      const from = planner.payload.interactiveElements.find((element) => element.tag === "select" && element.chosen === "Trindade");
      assert.ok(from, "The first list is observed");
      counted.reset();
      chose = await ok("POST", "/v1/choose", { index: from.index, option: "São Bento", snapshotId: planner.payload.snapshotId }, [], { cdpUrl: counted.url });
      assert.equal(chose.payload.interactiveElements.find((element) => element.index === from.index)?.chosen, "São Bento");
      // Its check of the page, the chosen list itself, and its result.
      assert.ok(counted.sent() <= 3, `A choice sent the describer ${counted.sent()} times`);
    } finally {
      await counted.close();
    }
    assert.equal(prompts.length, 1, "Nothing asked on the planner");

    // 1b. A page that has loaded but shows no text and no controls yet: a read
    // of it says the page is still busy, never that the page is empty, and its
    // line says no page was read.
    const opened = await ok("POST", "/v1/navigate", { url: `${origin}/hidden` });
    const hidden = await ok("GET", "/v1/snapshot");
    for (const read of [opened.payload, hidden.payload]) {
      assert.equal(read.url, `${origin}/hidden`);
      assert.equal(read.message, BUSY_MESSAGE);
      assert.equal(read.visibleText, "");
      assert.equal(read.title, "", "A page that read as nothing gives no title to answer from");
      assert.deepEqual(read.interactiveElements, []);
    }
    assert.deepEqual(hidden.payload.activity, { step: "status", url: `${origin}/hidden` });

    // 1c. A navigation from a blank tab to a site that does not answer within
    // the step's time: when the time is up the tab still shows the blank page,
    // as a just-started browser does. A load still waiting for its first answer
    // keeps Instafy's browser from being reached by the next step, and would
    // land after the step ended, so the step stops it: it opened nothing, and
    // it fails (its line reads as a step tried) saying the site did not answer
    // and where to go next, never the blank page's "Call navigate", which sent
    // Octo to load the same site again.
    await runPage.goto("about:blank");
    requests.length = 0;
    const loading = await runTool("POST", "/v1/navigate", { url: `${origin}/slow` });
    assert.deepEqual(requests, ["GET /slow"], "The site was asked once");
    assert.equal(loading.code, 1, `The step fails: ${loading.stdout}`);
    assert.equal(loading.stdout, "", "A failed navigation answers with no page");
    assert.ok(loading.stderr.includes(UNANSWERED_MESSAGE), loading.stderr);
    assert.doesNotMatch(loading.stderr, /The page is blank|Call navigate|still busy|Check what the step did/u);
    // It answered when its time was up, and no later: it stops the load before
    // anything else, so its failure waits on no read of the page while the
    // load is pending.
    assert.ok(loading.wallMs >= STEP_TIME_MS - 1_000, `It answered when its time was up (${Math.round(loading.wallMs)} ms)`);
    assert.ok(loading.wallMs < STEP_TIME_MS + UNANSWERED_ANSWER_MS, `It answered without waiting on the pending load (${Math.round(loading.wallMs)} ms)`);
    assert.equal(prompts.length, 1, "Nothing asked during the navigation");
    // The next step reaches the browser at once, while the site still holds
    // its answer, and finds the blank page.
    const after = await ok("GET", "/v1/snapshot");
    assert.ok(after.wallMs < 5_000, `The next step reached the browser at once (${Math.round(after.wallMs)} ms)`);
    assert.equal(after.payload.url, "about:blank");
    assert.equal(after.payload.blank, true);
    // The site answers at last: nothing of it lands, so nothing was opened.
    for (const response of unanswered.splice(0)) {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page("Opening hours", "<p>Open daily from 09:00 to 19:30.</p>"));
    }
    await delay(1_000);
    assert.equal(runPage.url(), "about:blank", "The late answer never loaded");
    const late = await ok("GET", "/v1/snapshot");
    assert.equal(late.payload.url, "about:blank");
    assert.equal(late.payload.visibleText, "");

    // 1c'. The same address again, as navigate or open_tab opens it (with a
    // fragment, which never reaches the site): refused at once, before
    // anything asks or loads, so the site is not asked again, with the hint
    // the step that found it gave. A turn had opened such an address again in
    // its next turn, and once more after that hint, 20 seconds each.
    requests.length = 0;
    const tabsBeforeAgain = context.pages().length;
    const promptsBeforeAgain = prompts.length;
    const refusedAgain = [];
    for (const [requestPath, body] of [
      ["/v1/navigate", { url: `${origin}/slow` }],
      ["/v1/tabs/open", { url: `${origin}/slow#hours` }],
    ]) {
      const again = await runTool("POST", requestPath, body);
      assert.equal(again.code, 1, `The step is refused: ${again.stdout}`);
      assert.equal(again.stdout, "", "A refused step answers with no page");
      assert.ok(again.stderr.includes(REFUSED_AGAIN_MESSAGE), again.stderr);
      assert.doesNotMatch(again.stderr, /did not answer in time/u);
      assert.ok(again.wallMs < 5_000, `It was refused at once (${Math.round(again.wallMs)} ms)`);
      refusedAgain.push(again);
    }
    assert.deepEqual(requests, [], "The site was not asked again");
    assert.equal(unanswered.length, 0, "Nothing waits on the site");
    assert.equal(context.pages().length, tabsBeforeAgain, "No tab was opened");
    assert.equal(prompts.length, promptsBeforeAgain, "Nothing asked");

    // 1c''. Only an address that waited is refused. Here the site sends a
    // redirect late in the step, to an address that answers within seconds:
    // the step's time runs out while that address's load has only just begun,
    // so the step fails as 1c does. The address the step asked for waited the
    // step's whole time and is refused as 1c' refuses its own; the redirect's
    // target barely waited, and opens. Refusing it would close a site that
    // answers, and a page's own server, which picks both where a redirect
    // leads and when, could close any address it names.
    await runPage.goto("about:blank");
    requests.length = 0;
    const redirected = await runTool("POST", "/v1/navigate", { url: `${origin}/late-redirect` });
    assert.deepEqual(requests, ["GET /late-redirect", "GET /after-redirect"], "The site was asked once for each");
    assert.equal(redirected.code, 1, `The step fails: ${redirected.stdout}`);
    assert.ok(redirected.stderr.includes(UNANSWERED_MESSAGE), redirected.stderr);
    requests.length = 0;
    const target = await runTool("POST", "/v1/navigate", { url: `${origin}/after-redirect` });
    assert.doesNotMatch(target.stderr, /not opened again/u, "The redirect's target is not refused");
    assert.equal(target.code, 0, `The redirect's target opens: ${target.stderr}`);
    assert.equal(target.payload.url, `${origin}/after-redirect`);
    assert.deepEqual(requests, ["GET /after-redirect"], "The redirect's target was asked");
    const startedAgain = await runTool("POST", "/v1/navigate", { url: `${origin}/late-redirect` });
    assert.equal(startedAgain.code, 1, `The address the step asked for is refused: ${startedAgain.stdout}`);
    assert.ok(startedAgain.stderr.includes(REFUSED_AGAIN_MESSAGE), startedAgain.stderr);
    assert.deepEqual(requests, ["GET /after-redirect"], "The site was not asked again for it");
    assert.equal(prompts.length, promptsBeforeAgain, "Nothing asked");

    // 1d. The same from a page that had loaded, one that keeps changing its own
    // address as many do: when the time is up the tab still shows that page,
    // and the load waits behind it as it did behind the blank page. The step
    // stops it the same way and fails the same way: it answers with no page,
    // so neither its answer nor its line names the page the tab still shows
    // (Octo read "busy" for that page, then could not reach the browser, and the
    // site's error page landed after the turn). The next step reaches the
    // browser at once and finds that page, and the site's late answer never
    // lands.
    await ok("POST", "/v1/navigate", { url: `${origin}/places/live` });
    requests.length = 0;
    const actionsBefore = actions().length;
    // Another address of the same site, which the refusal above leaves alone.
    const fromPage = await runTool("POST", "/v1/navigate", { url: `${origin}/slow?from=page` });
    assert.deepEqual(requests, ["GET /slow?from=page"], "The site was asked once");
    assert.equal(fromPage.code, 1, `The step fails: ${fromPage.stdout}`);
    assert.equal(fromPage.stdout, "", "A failed navigation answers with no page");
    assert.ok(fromPage.stderr.includes(UNANSWERED_LOADED_MESSAGE), fromPage.stderr);
    assert.doesNotMatch(fromPage.stderr, /The tower|places\/live|still busy|Check what the step did/u);
    assert.ok(fromPage.wallMs >= STEP_TIME_MS - 1_000, `It answered when its time was up (${Math.round(fromPage.wallMs)} ms)`);
    assert.ok(fromPage.wallMs < STEP_TIME_MS + UNANSWERED_ANSWER_MS, `It answered without waiting on the pending load (${Math.round(fromPage.wallMs)} ms)`);
    // What the view's line follows shows only the navigation the step started,
    // never the page the tab still shows as its result.
    assert.deepEqual(actions().slice(actionsBefore).map((action) => action.type), ["navigate"]);
    assert.equal(prompts.length, 1, "Nothing asked during the navigation");
    const stayed = await ok("GET", "/v1/snapshot");
    assert.ok(stayed.wallMs < 5_000, `The next step reached the browser at once (${Math.round(stayed.wallMs)} ms)`);
    assert.ok(stayed.payload.url.startsWith(`${origin}/places/live`), stayed.payload.url);
    for (const response of unanswered.splice(0)) {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page("Opening hours", "<p>Open daily from 09:00 to 19:30.</p>"));
    }
    await delay(1_000);
    assert.ok(runPage.url().startsWith(`${origin}/places/live`), `The late answer never loaded: ${runPage.url()}`);

    // 1e. The same load, started by a link the step clicks on a page that had
    // loaded. A click waits for the page it opens for less than the step's time;
    // when that wait gives up with no answer from the site, the load is stopped
    // there and then, and the step fails as one that opened nothing, as a
    // navigation does: never "busy" for the page the tab still shows, nor the
    // click's own timeout. The next step reaches the browser at once, and the
    // site's late answer never lands.
    await ok("POST", "/v1/navigate", { url: `${origin}/visit` });
    const visit = await ok("GET", "/v1/snapshot");
    const hours = visit.payload.interactiveElements.find((element) => element.label === "Opening hours");
    assert.ok(hours, "The link is observed");
    requests.length = 0;
    const clickedFrom = actions().length;
    const followed = await runTool("POST", "/v1/click", { index: hours.index, snapshotId: visit.payload.snapshotId });
    const followedAt = Date.now();
    assert.deepEqual(requests, ["GET /slow"], "The site was asked once");
    assert.equal(followed.code, 1, `The step fails: ${followed.stdout}`);
    assert.equal(followed.stdout, "", "A failed click answers with no page");
    assert.ok(followed.stderr.includes(UNANSWERED_LOADED_MESSAGE), followed.stderr);
    assert.doesNotMatch(followed.stderr, /Visiting|\/visit|still busy|Check what the step did|Timeout|Call log/u);
    const click = actions().slice(clickedFrom);
    assert.deepEqual(click.map((action) => action.type), ["click"], "Only the click is on the log, never the page the tab still shows");
    // It answered once the click's own wait gave up (or the step's time ran
    // out first), without waiting out the step's time on a load already given up.
    assert.ok(followedAt - click[0].ts < CLICK_WAIT_MS + 2_000, `It answered when the click stopped waiting (${followedAt - click[0].ts} ms after the click)`);
    assert.ok(followed.wallMs < STEP_TIME_MS + UNANSWERED_ANSWER_MS, `It answered without waiting on the pending load (${Math.round(followed.wallMs)} ms)`);
    assert.equal(prompts.length, 1, "Nothing asked during the click");
    const remained = await ok("GET", "/v1/snapshot");
    assert.ok(remained.wallMs < 5_000, `The next step reached the browser at once (${Math.round(remained.wallMs)} ms)`);
    assert.equal(remained.payload.url, `${origin}/visit`);
    for (const response of unanswered.splice(0)) {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page("Opening hours", "<p>Open daily from 09:00 to 19:30.</p>"));
    }
    await delay(1_000);
    assert.equal(runPage.url(), `${origin}/visit`, "The late answer never loaded");

    // 1f. A form the step sends to a site that does not answer: the form has
    // reached the site, so its load is left to run, and the step never says
    // nothing was opened. It answers once its time is up, as a step whose page
    // is still busy does, and says to check what the step did; the site's late
    // answer is the form's own, and lands as it did.
    await ok("POST", "/v1/navigate", { url: `${origin}/ask` });
    const ask = await ok("GET", "/v1/snapshot");
    const send = ask.payload.interactiveElements.find((element) => element.label === "Send question");
    assert.ok(send, "The form's button is observed");
    requests.length = 0;
    const promptsBeforeForm = prompts.length;
    const sent = await runTool("POST", "/v1/click", { index: send.index, snapshotId: ask.payload.snapshotId }, ["allow_once"]);
    assert.deepEqual(requests, ["POST /slow"], "The form was sent once");
    assert.equal(sent.code, 0, `The step answers with the page as it is: ${sent.stderr}`);
    assert.equal(sent.payload.stepTimedOut, true);
    assert.match(sent.payload.message, /what the step did before you act again\./u);
    assert.doesNotMatch(`${sent.stdout}${sent.stderr}`, /did not answer|nothing was opened/u);
    assert.equal(prompts.length, promptsBeforeForm + 1, "The form asked once");
    for (const response of unanswered.splice(0)) {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page("Question received", "<p>Thank you.</p>"));
    }
    await delay(1_000);
    assert.equal(new URL(runPage.url()).pathname, "/slow", "The form's late answer landed");

    // 1g. An address the site answers 404 or 410 for (a guessed review
    // address, a page that is gone) has no page: the step fails as soon as
    // that answer comes, saying so and where to look instead, so its line
    // reads as a step it tried, never as a page it opened or read. It does
    // not wait for the not-found page to load: one whose rest comes later
    // than a step took a guessed address past the step's time, and the step
    // answered with that page as one it had read. An answer with no page at
    // all, whose load Chromium fails itself, fails the same way. A page that
    // only reads as not found, under any other answer, is still the step's
    // page.
    await ok("POST", "/v1/navigate", { url: `${origin}/places/tower` });
    const noPageMs = {};
    for (const address of ["/reviews/slow-not-found", "/reviews/not-found", "/reviews/gone", "/reviews/empty-not-found", "/reviews/empty-gone"]) {
      requests.length = 0;
      const actionsBeforeNoPage = actions().length;
      const noPage = await runTool("POST", "/v1/navigate", { url: `${origin}${address}` });
      noPageMs[address] = Math.round(noPage.wallMs);
      assert.deepEqual(requests, [`GET ${address}`], "The site was asked once");
      assert.equal(noPage.code, 1, `The step fails, as a step and not as the browser going away: ${noPage.stdout}`);
      assert.equal(noPage.stdout, "", "A failed navigation answers with no page");
      assert.ok(noPage.stderr.includes(NO_PAGE_MESSAGE), noPage.stderr);
      assert.doesNotMatch(noPage.stderr, /still running|Check what the step did|Timeout/u);
      assert.ok(noPage.wallMs < 5_000, `It failed when the site answered (${Math.round(noPage.wallMs)} ms)`);
      // What the view's line follows shows only the navigation the step started.
      assert.deepEqual(actions().slice(actionsBeforeNoPage).map((action) => action.type), ["navigate"]);
    }
    for (const response of unfinished.splice(0)) response.destroy();
    const soft = await ok("POST", "/v1/navigate", { url: `${origin}/reviews/soft-not-found` });
    assert.equal(soft.payload.url, `${origin}/reviews/soft-not-found`);
    assert.match(soft.payload.visibleText, /Sorry! Page not found\./u);
    assert.equal(soft.payload.activity.step, "navigate");
    const tower = await ok("POST", "/v1/navigate", { url: `${origin}/places/tower` });
    assert.equal(tower.payload.url, `${origin}/places/tower`);
    assert.match(tower.payload.visibleText, /Open daily\./u);
    assert.equal(prompts.length, promptsBeforeForm + 1, "Nothing asked for the addresses");

    // 1g'. A load the network cut ends on the tab's final page: a shop's
    // product address whose redirect leads to its page on a server that closes
    // the first connections with no answer. Chromium loads such a page again
    // by itself a second after its error page, and the page comes then, at the
    // address the redirect led to, which the step answers with, as an open of
    // it: a step answered at once that Instafy's browser couldn't reach a shop's
    // product page, which the tab showed loaded two seconds later (a local
    // test, Nov 10). One whose reload is cut too still fails, within a few
    // seconds, and the tab shows no page.
    requests.length = 0;
    const cut = await runTool("POST", "/v1/navigate", { url: `${origin}/cut/product` });
    const cutMs = Math.round(cut.wallMs);
    assert.equal(cut.code, 0, `The cut load failed: ${cut.stderr}`);
    assert.equal(cut.payload.url, `${origin}/cut/reader?ref=menu`);
    assert.match(cut.payload.visibleText, /A 6-inch screen and 16 GB of storage\./u);
    assert.equal(cut.payload.activity.step, "navigate");
    assert.equal(cut.payload.activity.url, `${origin}/cut/reader?ref=menu`, "The step's line names where its tab ended");
    assert.equal(new URL(runPage.url()).pathname, "/cut/reader", "The tab did not end on the page");
    assert.equal(requests[0], "GET /cut/product", "The step asked for its address");
    assert.ok(requests.filter((line) => line === "GET /cut/reader?ref=menu").length >= 2, `The page was cut, then loaded: ${requests.join(", ")}`);
    assert.ok(cut.wallMs < CUT_ANSWER_MS, `It answered once the reload came (${cutMs} ms)`);
    requests.length = 0;
    const alwaysCut = await runTool("POST", "/v1/navigate", { url: `${origin}/cut/always` });
    const alwaysCutMs = Math.round(alwaysCut.wallMs);
    assert.equal(alwaysCut.code, 1, `A load cut every time opened: ${alwaysCut.stdout}`);
    assert.match(alwaysCut.stderr, /net::ERR_(?:EMPTY_RESPONSE|CONNECTION_CLOSED|CONNECTION_RESET)/u, alwaysCut.stderr);
    // It waited for the browser's reload, a second after the first try.
    const alwaysCutTimes = cutAt.get("/cut/always");
    assert.ok(alwaysCutTimes.at(-1) - alwaysCutTimes[0] >= CUT_MS, `The browser's reload was not waited for: ${alwaysCutTimes.map((at) => at - alwaysCutTimes[0]).join(", ")} ms`);
    assert.ok(alwaysCut.wallMs < CUT_ANSWER_MS, `It failed once the reload was cut too (${alwaysCutMs} ms)`);
    assert.doesNotMatch(runPage.url(), /\/cut\/always/u, "The tab ended on the page cut every time");
    assert.equal(prompts.length, promptsBeforeForm + 1, "Nothing asked for the cut loads");
    await ok("POST", "/v1/navigate", { url: `${origin}/places/tower` });

    // 1h. A tourism site whose page never finishes loading and shows nothing:
    // its site answered, but when the step's time is up the page is still too
    // busy to be read. It fails as a site that did not answer: its words name
    // the next source, never "Take a snapshot in a moment", which sent a turn
    // to open the same busy site again, 26 seconds each, and never to the
    // place's own. Its address is then refused at once in the turn, as one
    // whose site sent nothing is, and the place's own site still opens.
    requests.length = 0;
    const busyPage = await runTool("POST", "/v1/navigate", { url: `${origin}/never-loads` });
    assert.deepEqual(requests, ["GET /never-loads"], "The site was asked once");
    assert.equal(busyPage.code, 1, `The step fails: ${busyPage.stdout}`);
    assert.equal(busyPage.stdout, "", "A failed navigation answers with no page");
    assert.ok(busyPage.stderr.includes(BUSY_UNANSWERED_MESSAGE), busyPage.stderr);
    assert.doesNotMatch(busyPage.stderr, /Take a snapshot in a moment|still busy|Check what the step did/u);
    assert.ok(busyPage.wallMs >= STEP_TIME_MS - 1_000, `It answered when its time was up (${Math.round(busyPage.wallMs)} ms)`);
    assert.ok(busyPage.wallMs < STEP_TIME_MS + LATE_READ_MS + 5_000, `It did not wait for the page (${Math.round(busyPage.wallMs)} ms)`);
    // A read of that page while it is still busy says the same, never "Take a
    // snapshot in a moment": a turn read the busy page again, then opened its
    // address once more instead of the place's own site.
    const busyRead = await ok("GET", "/v1/snapshot");
    assert.equal(busyRead.payload.message, BUSY_UNANSWERED_MESSAGE);
    assert.deepEqual(busyRead.payload.interactiveElements, []);
    assert.equal(busyRead.payload.activity.step, "status", "A busy page was not read");
    requests.length = 0;
    const busyAgain = await runTool("POST", "/v1/navigate", { url: `${origin}/never-loads` });
    assert.equal(busyAgain.code, 1, `The busy address is refused: ${busyAgain.stdout}`);
    assert.ok(busyAgain.stderr.includes(REFUSED_AGAIN_MESSAGE), busyAgain.stderr);
    assert.ok(busyAgain.wallMs < 5_000, `It was refused at once (${Math.round(busyAgain.wallMs)} ms)`);
    assert.deepEqual(requests, [], "The busy site was not asked again");
    const ownSite = await ok("POST", "/v1/navigate", { url: `${bookshop}/bookshop-hours` });
    assert.equal(ownSite.payload.url, `${bookshop}/bookshop-hours`);
    assert.match(ownSite.payload.visibleText, /Open daily from 10:00 to 19:00\./u);
    assert.ok(ownSite.wallMs < 8_000, `The place's own site opened at once (${Math.round(ownSite.wallMs)} ms)`);
    assert.deepEqual(requests, ["GET /bookshop-hours"]);
    assert.equal(prompts.length, promptsBeforeForm + 1, "Nothing asked for the busy page or the place's own site");
    for (const response of neverEnding.splice(0)) response.destroy();

    // 1i. A tourism site whose page answers and can be read, but has not
    // finished loading when the step's time runs out (a script it waits for
    // is slow). The step answers with the page as it is, which may hold the
    // answer, and says where to go if it doesn't: a turn read such a site
    // twice, 20 seconds each, and never tried the bookshop's own site. Its
    // address, and the one its redirect led to, are refused at once for the
    // rest of the turn, never kept as a site that did not answer, so the
    // chat's next turn may open them again; the place's own site opens.
    const addressKey = (address) => createHash("sha256").update(new URL(address).toString()).digest("hex");
    requests.length = 0;
    const listing = await runTool("POST", "/v1/navigate", { url: `${origin}/things-to-do` });
    assert.deepEqual(requests, ["GET /things-to-do", "GET /listing", "GET /listing-script"], "The site was asked once for each");
    assert.equal(listing.code, 0, `The step answers with the page as it is: ${listing.stderr}`);
    assert.equal(listing.payload.stepTimedOut, true);
    assert.equal(listing.payload.url, `${origin}/listing`);
    assert.match(listing.payload.visibleText, /Museums, gardens and shops in the city\./u, "The page was read");
    assert.equal(
      listing.payload.message,
      `This step was still running after 20 seconds, so it stopped where it was. This is the page as it is now: check what the step did before you act again. ${OPENED_LATE_NEXT_SOURCE}`,
    );
    assert.ok(listing.wallMs < STEP_TIME_MS + LATE_READ_MS + 5_000, `It answered once its time was up (${Math.round(listing.wallMs)} ms)`);
    const keptLate = JSON.parse(fs.readFileSync(path.join(approvalDirectory, "unanswered.json"), "utf8"));
    for (const address of [`${origin}/things-to-do`, `${origin}/listing`]) {
      assert.ok(!keptLate.addresses.some((entry) => entry.address === addressKey(address)), `${address} was kept as one that did not answer`);
    }
    requests.length = 0;
    const promptsBeforeLate = prompts.length;
    const refusedLate = [];
    for (const [requestPath, body] of [
      ["/v1/navigate", { url: `${origin}/things-to-do` }],
      ["/v1/navigate", { url: `${origin}/listing` }],
      ["/v1/tabs/open", { url: `${origin}/listing#shops` }],
    ]) {
      const again = await runTool("POST", requestPath, body);
      assert.equal(again.code, 1, `The page is not opened again in the turn: ${again.stdout}`);
      assert.equal(again.stdout, "", "A refused step answers with no page");
      assert.ok(again.stderr.includes(OPENED_LATE_AGAIN_MESSAGE), again.stderr);
      assert.ok(again.wallMs < 5_000, `It was refused at once (${Math.round(again.wallMs)} ms)`);
      refusedLate.push(again);
    }
    assert.deepEqual(requests, [], "The site was not asked again");
    const ownSiteAfterLate = await ok("POST", "/v1/navigate", { url: `${bookshop}/bookshop-hours` });
    assert.match(ownSiteAfterLate.payload.visibleText, /Open daily from 10:00 to 19:00\./u);
    assert.equal(prompts.length, promptsBeforeLate, "Nothing asked for the refusals or the place's own site");
    // Let Octo continue carries on the same request after a pause:
    // runtime-agent starts that run's record with the chat's addresses and the
    // pages the paused run opened late (`openedLate`), and the page is refused
    // there at once too.
    assert.deepEqual(keptLate.openedLate, [addressKey(`${origin}/things-to-do`), addressKey(`${origin}/listing`)]);
    const carried = keptLate.addresses;
    for (const name of fs.readdirSync(approvalDirectory)) fs.rmSync(path.join(approvalDirectory, name), { force: true });
    const continuedRun = { ...authority, runId: randomUUID(), expiresAtMs: Date.now() + 600_000 };
    writeProtectedJson(markerPath, continuedRun);
    writeProtectedJson(path.join(approvalDirectory, "unanswered.json"), {
      version: 1, ownerId: continuedRun.ownerId, runId: continuedRun.runId,
      initiatorUserId: continuedRun.initiatorUserId, browserPageId: continuedRun.browserPageId,
      addresses: carried, openedLate: keptLate.openedLate,
    });
    requests.length = 0;
    const refusedContinued = await runTool("POST", "/v1/navigate", { url: `${origin}/listing` }, ["allow_routine"]);
    assert.equal(refusedContinued.code, 1, `The page is not opened again once the person lets Octo continue: ${refusedContinued.stdout}`);
    assert.ok(refusedContinued.stderr.includes(OPENED_LATE_AGAIN_MESSAGE), refusedContinued.stderr);
    assert.deepEqual(requests, [], "The site was not asked again");
    // The chat's next turn: runtime-agent revokes the run's records and starts
    // the next run's with the addresses that did not answer, the only ones it
    // carries. The page opens again there (its script comes now).
    for (const response of heldScripts.splice(0)) response.destroy();
    holdListingScript = false;
    for (const name of fs.readdirSync(approvalDirectory)) fs.rmSync(path.join(approvalDirectory, name), { force: true });
    const nextTurn = { ...authority, runId: randomUUID(), expiresAtMs: Date.now() + 600_000 };
    writeProtectedJson(markerPath, nextTurn);
    writeProtectedJson(path.join(approvalDirectory, "unanswered.json"), {
      version: 1, ownerId: nextTurn.ownerId, runId: nextTurn.runId,
      initiatorUserId: nextTurn.initiatorUserId, browserPageId: nextTurn.browserPageId, addresses: carried,
    });
    requests.length = 0;
    const reopened = await ok("POST", "/v1/navigate", { url: `${origin}/listing` }, ["allow_routine"]);
    assert.equal(reopened.payload.url, `${origin}/listing`);
    assert.equal(reopened.payload.stepTimedOut, undefined, "The page loaded in its time in the next turn");
    assert.deepEqual(requests, ["GET /listing", "GET /listing-script"], "The next turn opened the page again");

    // 2. A click that opens another window and then keeps the page busy: the
    // step's time runs out, and it still ends as a step does. The window is
    // closed before it loads anything and the step says so, and once the page
    // is free it can send that window nowhere.
    await ok("POST", "/v1/navigate", { url: `${origin}/window` });
    const details = await ok("GET", "/v1/snapshot");
    const button = details.payload.interactiveElements.find((element) => element.label === "Open details");
    assert.ok(button, "The button is observed");
    requests.length = 0;
    const clicked = await runTool("POST", "/v1/click", { index: button.index, snapshotId: details.payload.snapshotId });
    const clickedAt = performance.now() - clicked.wallMs;
    assert.equal(clicked.code, 1, `The step fails as it would in its time: ${clicked.stdout}`);
    assert.match(clicked.stderr, /The step opened another window, which Octo never uses, so it was closed before it loaded anything\./);
    assert.ok(clicked.wallMs < STEP_TIME_MS + LATE_READ_MS + 10_000, `It did not wait for the busy page (${Math.round(clicked.wallMs)} ms)`);
    await delay(Math.max(0, clickedAt + WINDOW_BUSY_MS + 3_000 - performance.now()));
    assert.deepEqual(context.pages().map((open) => new URL(open.url()).pathname), ["/window"], "Only the run's page is left");
    assert.deepEqual(requests.filter((request) => request.includes("/popup")), [], "The window never loaded anything, then or later");

    // 2b. A click whose script sends a request of its own and loads no page,
    // then keeps the page busy: the step's time runs out on the page it acted
    // on, so it answers with that page and says to check what it did, never
    // that the site did not answer, which would read as nothing done.
    await ok("POST", "/v1/navigate", { url: `${origin}/events` });
    const events = await ok("GET", "/v1/snapshot");
    const more = events.payload.interactiveElements.find((element) => element.label === "Load more");
    assert.ok(more, "The button is observed");
    requests.length = 0;
    const loaded = await runTool("POST", "/v1/click", { index: more.index, snapshotId: events.payload.snapshotId });
    const loadedAt = performance.now() - loaded.wallMs;
    assert.equal(loaded.code, 0, `The step answers with the page it acted on: ${loaded.stderr}`);
    assert.deepEqual(requests, ["POST /api/more"], "The click's own request reached the site");
    assert.equal(loaded.payload.stepTimedOut, true);
    assert.equal(
      loaded.payload.message,
      `${BUSY_MESSAGE} This step was still running after 20 seconds, so it stopped where it was. Check what the step did before you act again.`,
    );
    assert.ok(loaded.wallMs < STEP_TIME_MS + LATE_READ_MS + 10_000, `It did not wait for the busy page (${Math.round(loaded.wallMs)} ms)`);
    const keptBefore = fs.existsSync(path.join(approvalDirectory, "unanswered.json"))
      ? JSON.parse(fs.readFileSync(path.join(approvalDirectory, "unanswered.json"), "utf8")).addresses.map((entry) => entry.address)
      : [];
    assert.ok(!keptBefore.includes(createHash("sha256").update(`${origin}/events`).digest("hex")), "The page a click acted on was kept as one that did not answer");
    await delay(Math.max(0, loadedAt + LOAD_MORE_BUSY_MS + 1_000 - performance.now()));

    // 3. A hand-off whose fields the page is too busy to highlight in time:
    // the step answers with the page as it is, and no hand-off is left behind
    // for the person once the page is free.
    await ok("POST", "/v1/navigate", { url: `${origin}/form` });
    const form = await ok("GET", "/v1/snapshot");
    const fields = form.payload.interactiveElements.filter((element) => /^Your (name|city)$/.test(element.label)).map((element) => element.index);
    assert.equal(fields.length, 2, "Both fields are observed");
    const handoff = await ok("POST", "/v1/request-human-input", { indices: fields, snapshotId: form.payload.snapshotId });
    assert.equal(handoff.payload.stepTimedOut, true);
    assert.ok(handoff.wallMs >= STEP_TIME_MS - 1_000, `It answered when its time was up (${Math.round(handoff.wallMs)} ms)`);
    await delay(1_000);
    assert.deepEqual(actions().filter((action) => action.type === "human_input"), [], "No hand-off after the step answered");

    // 4. Back to the site's own search.
    await ok("POST", "/v1/navigate", { url: `${origin}/` });
    const start = await ok("GET", "/v1/snapshot");
    const field = start.payload.interactiveElements.find((element) => element.label === "Search places");
    assert.ok(field, "The search box is observed");

    // 5. The site's own search, whose results page then keeps the page busy:
    // the step fails once its time is up, as a site that did not answer, and
    // names the next source. It never waits out the busy page, and the
    // results' address is kept as one that did not answer (its page still
    // holds the browser, so the record itself is read).
    requests.length = 0;
    const promptsBeforeSearch = prompts.length;
    const searched = await runTool("POST", "/v1/type", { index: field.index, snapshotId: start.payload.snapshotId, text: "tower", submit: true });
    assert.deepEqual(requests, ["GET /results?q=tower"], "The search was sent once, as the form makes it");
    assert.ok(searched.wallMs >= STEP_TIME_MS - 1_000, `It answered when its time was up (${Math.round(searched.wallMs)} ms)`);
    assert.ok(searched.wallMs < STEP_TIME_MS + LATE_READ_MS + 10_000, `It did not wait for the busy page (${Math.round(searched.wallMs)} ms)`);
    assert.equal(searched.code, 1, `The step fails: ${searched.stdout}`);
    assert.ok(searched.stderr.includes(BUSY_UNANSWERED_MESSAGE), searched.stderr);
    assert.doesNotMatch(searched.stderr, /Take a snapshot in a moment|Check what the step did/u);
    // Its line still names the step a search, as the browser judged it.
    assert.deepEqual(JSON.parse(searched.stdout), { ok: false, activity: { step: "search" } });
    assert.equal(prompts.length, promptsBeforeSearch, "Nothing asked during the search");
    const kept = JSON.parse(fs.readFileSync(path.join(approvalDirectory, "unanswered.json"), "utf8")).addresses.map((entry) => entry.address);
    const fingerprint = (address) => createHash("sha256").update(new URL(address).toString()).digest("hex");
    assert.ok(kept.includes(fingerprint(`${origin}/results?q=tower`)), "The busy results' address was not kept");

    const result = {
      status: "passed",
      fixtureVersion: 1,
      checks: [
        "a prompt answered after more than a step's time is waited for, and the step then reads the page as usual",
        "a page with a few hundred controls is described in one call to the page each time a step reads it: once for a read, at most three times for a choice (its check, the list, its result)",
        "a loaded page that shows no text and no controls reads as still busy, not as an empty page, and its line says no page was read",
        "a navigation from a blank tab to a site that does not answer in time is stopped once the step's time is up and fails as one that opened nothing, naming where to go next, never as a blank page to navigate again; the next step reaches the browser at once, and the site's late answer never loads",
        "that address again, by navigate or open_tab, is refused at once with the same hint: the site is not asked again, nothing asks, and no tab opens",
        "only an address that waited is refused: when a redirect sent late in the step leads to an address whose load has only just begun as the time runs out, the address the step asked for is refused and the redirect's target opens",
        "a navigation from a page that had loaded, and keeps changing its own address, to a site that does not answer in time is stopped and fails the same way, never naming the page the tab still shows; the next step reaches the browser at once and finds that page, and the site's late answer never lands",
        "a link clicked on a page that had loaded, to a site that does not answer, is stopped once the click stops waiting for it and fails the same way, never as the page the tab still shows nor as the click's own timeout; the next step reaches the browser at once, and the site's late answer never lands",
        "a form sent to a site that does not answer is not stopped and never reads as nothing opened: the step answers once its time is up and says to check what it did, and the form's late answer lands",
        "a navigation the site answers 404 or 410 for fails as soon as that answer comes, saying the address has no page, even when the rest of its not-found page comes later than a step or there is no page at all; a page that only reads as not found, and a 200, are the step's page",
        "a load the network cut, at the address a redirect led to, ends on the page the browser's own reload brings a second later, which the step answers with; one whose reload is cut too still fails within a few seconds, and the tab shows no page",
        "a page that never finishes loading and shows nothing fails once the step's time is up as a site that did not answer, naming the next source, never 'take a snapshot in a moment', and a read of it while it is still busy says the same; its address is then refused at once in the turn, and the place's own site still opens",
        "a page that answers and can be read but has not finished loading when the step's time is up is the step's answer, read as it is, and says where to go if it lacks what the task needs; its address and the one its redirect led to are refused at once for the rest of the turn, by navigate and open_tab, never kept as a site that did not answer, the place's own site opens, a Let Octo continue run whose record runtime-agent started with the page refuses it at once too, and the chat's next turn opens the page again",
        "a click that opens a window and keeps the page busy fails once the step's time is up, as it would in its time: the window is closed and never loads anything, then or later",
        "a click whose script sends a request of its own and loads no page, then keeps the page busy, answers once the step's time is up with that page and says to check what the step did; its address is not kept as one that did not answer",
        "a hand-off whose fields the page is too busy to highlight in time answers with the page as it is and leaves no hand-off behind",
        "a search whose results page keeps the page busy fails once the step's time is up as a site that did not answer, naming the next source, never waiting out the page; its line still names a search, and the results' address is kept as one that did not answer",
      ],
      timings: { slowAnswerMs: Math.round(slow.wallMs), manyControlsReadMs: Math.round(planner.wallMs), manyControlsChoiceMs: Math.round(chose.wallMs), busyWindowMs: Math.round(clicked.wallMs), busyClickMs: Math.round(loaded.wallMs), busyHandoffMs: Math.round(handoff.wallMs), busySearchMs: Math.round(searched.wallMs), neverLoadsMs: Math.round(busyPage.wallMs), openedLateMs: Math.round(listing.wallMs), openedLateRefusedMs: refusedLate.map((again) => Math.round(again.wallMs)), unansweredLoadMs: Math.round(loading.wallMs), refusedAgainMs: refusedAgain.map((again) => Math.round(again.wallMs)), lateRedirectMs: Math.round(redirected.wallMs), unansweredLoadFromPageMs: Math.round(fromPage.wallMs), unansweredClickMs: Math.round(followed.wallMs), unansweredFormMs: Math.round(sent.wallMs), noPageMs, cutLoadMs: cutMs, cutEveryTimeMs: alwaysCutMs },
      limitations: ["No model, Studio UI, origin or runtime shutdown guard; those are unit-tested."],
    };
    fs.writeFileSync(resultFile, `${JSON.stringify(result, null, 2)}\n`);
    return result;
  } finally {
    for (const response of [...unanswered, ...unfinished, ...neverEnding, ...heldScripts]) response.destroy();
    for (const child of children) child.kill("SIGKILL");
    await context?.close().catch(() => {});
    if (server) await new Promise((resolve) => server.close(resolve));
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 2) throw new Error("Usage: node scripts/shared-browser-step-time-e2e.mjs (no filters or skips)");
  runSharedBrowserStepTimeFixture().then((result) => {
    console.log(JSON.stringify(result, null, 2));
  }).catch((error) => {
    fs.mkdirSync(resultDirectory, { recursive: true });
    fs.writeFileSync(resultFile, `${JSON.stringify({ status: "failed", fixtureVersion: 1 })}\n`);
    console.error(error.stack || error.message);
    process.exitCode = 1;
  });
}
