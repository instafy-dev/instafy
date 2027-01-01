import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fixtureEnvironment, policyScriptNames } from "./shared-browser-cobrowsing-e2e.mjs";

// Real-browser proof of Octo's own tabs in the Shared Browser: the production
// controller script, composed as runtime-agent composes it, drives a real
// Chromium over CDP against loopback fixture sites. Every page, identity,
// approval and profile is disposable; no model, Studio, controller, account
// or external site is used, and Chromium resolves no other host.
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const frontendRequire = createRequire(path.join(repositoryRoot, "packages/frontend/package.json"));
const playwrightRequire = createRequire(frontendRequire.resolve("@playwright/test"));
const { chromium } = playwrightRequire("playwright");
const playwrightDirectory = fs.realpathSync(path.dirname(playwrightRequire.resolve("playwright/package.json")));
const executablePath = chromium.executablePath();
// Retained with the co-browsing fixture's results, whose CI step runs this one.
const resultDirectory = path.join(repositoryRoot, "packages/frontend/test-results/browser-ci/shared-cobrowsing");
const resultFile = path.join(resultDirectory, "agent-tabs-result.json");
const policyScript = (name) => `(function (module, require) {\n${
  fs.readFileSync(path.join(repositoryRoot, "packages/browser-action-policy", name), "utf8")
}\n})(undefined, undefined);`;
// The web-research skill's link-only list, embedded the way runtime-agent's
// embedded_link_only_sites() embeds it.
const linkOnlySites = fs.readFileSync(
  path.join(repositoryRoot, "packages/runtime-agent/assets/instafy/.agents/skills/instafy-web-research/references/link-only-sites.json"),
  "utf8",
);
// Restrictive cases exercise a space's explicit policy, not a product denylist.
const customLinkOnlyPolicy = path.join(repositoryRoot, "packages/browser-action-policy/test/link-only-policy.json");
const launcher = fs.readFileSync(path.join(repositoryRoot, "packages/runtime-agent/assets/shared-browser-launcher.js"), "utf8");
const scriptSource = [
  ...policyScriptNames.map(policyScript),
  `globalThis.__instafyLinkOnlySites = ${linkOnlySites};`,
  ...["shared-browser-approval.js", "shared-browser-cli.js"]
    .map((name) => fs.readFileSync(path.join(repositoryRoot, "packages/runtime-agent/assets", name), "utf8")),
].join("\n");

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// What a turn's first open_tab says once its page opened in the chat's own tab.
const OPENED_IN_CHAT_TAB = "This turn's first page opened in the chat's own tab, not in a new one: open_tab opens a tab of Octo's own only to keep a second page open at the same time.";
// What a step Octo's own tabs do not take answers: where to take it instead.
const OWN_TAB_STEP = /Octo's own tabs don't take this step, so nothing was done there\. Open this page in the chat's own tab with navigate \(its tabId is the one list_tabs shows opened by the person\) and take the step there; the browser asks the person as usual\./u;

function writeProtectedJson(destination, value) {
  const temporary = `${destination}.${randomUUID()}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600, flag: "wx" });
  fs.renameSync(temporary, destination);
}

// A route's `script` runs in the page (and only then is inline script
// allowed), and its `frame` is the one address it may frame; no fixture page
// loads anything else.
const page = (title, body, script = "", frame = "") => `<!doctype html><html lang="en"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'${script ? "; script-src 'unsafe-inline'" : ""}${frame ? `; frame-src ${new URL(frame).origin}` : ""}">
<title>${title}</title><body><h1>${title}</h1>${body}${frame ? `<iframe src="${frame}"></iframe>` : ""}${script ? `<script>${script}</script>` : ""}</body></html>`;

// One fixture site. It records every request, so a refused step can be shown
// to have sent nothing.
async function listenSite(name, routes) {
  const requests = [];
  const server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    const route = routes[request.url];
    if (!route) {
      response.writeHead(404).end();
      return;
    }
    if (route.redirect) {
      response.writeHead(302, { location: route.redirect, "cache-control": "no-store" }).end();
      return;
    }
    if (route.empty) {
      response.writeHead(route.status, { "content-length": "0", "cache-control": "no-store" }).end();
      return;
    }
    response.writeHead(route.status ?? 200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    response.end(page(route.title, route.body, route.script, route.frame));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { name, server, origin, requests };
}

export async function runSharedBrowserAgentTabsFixture() {
  assert.ok(fs.existsSync(executablePath), "Locked Playwright Chromium is missing; run pnpm --filter @instafy/frontend exec playwright install chromium");
  fs.mkdirSync(resultDirectory, { recursive: true });
  fs.rmSync(resultFile, { force: true });
  const temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "instafy-agent-tabs-e2e-")));
  const profileDirectory = path.join(temporary, "profile");
  const approvalDirectory = path.join(temporary, "approvals");
  const markerPath = path.join(temporary, "agent-control.json");
  const actionsPath = path.join(temporary, "actions.jsonl");
  fs.mkdirSync(approvalDirectory, { mode: 0o700 });
  const environment = fixtureEnvironment(process.env, temporary);
  const children = new Set();
  const servers = [];
  let context;
  try {
    const research = await listenSite("research", {
      "/": { title: "Trip notes", body: "<p>The person's own page.</p>" },
      // A form the person fills in on their own page.
      "/notes": { title: "Trip notes", body: "<form><label>Hotel address <textarea name=\"address\"></textarea></label></form>" },
    });
    servers.push(research.server);
    // A link-only ("no-agents") site that really answers (www.nike.com is
    // mapped to loopback below), so a load that slips through is seen by its
    // server.
    const linkOnly = await listenSite("link-only", {
      "/review": { title: "Link-only review", body: "<p>Text Octo must never read.</p>" },
      "/map": { title: "Link-only map", body: "<p>Map tiles Octo must never read.</p>" },
    });
    servers.push(linkOnly.server);
    const linkOnlyReview = `http://www.nike.com:${linkOnly.server.address().port}/review`;
    const sources = await listenSite("sources", {
      "/timetable": { title: "Timetable", body: "<p>Trains leave every 20 minutes.</p><form method=\"post\" action=\"/order\"><button>Place order</button></form>" },
      "/hours": { title: "Opening hours", body: "<p>Open daily 9 to 17.</p>" },
      "/prices": { title: "Prices", body: "<p>Entry 12 EUR.</p>" },
      // A journey planner whose button sends its form: a step Octo's own tabs
      // do not take.
      "/planner": { title: "Journey planner", body: "<form action=\"/route\" method=\"get\"><p><label>Start <select name=\"from\"><option>Central</option></select></label></p><p><label>End <select name=\"to\"><option>Airport</option></select></label></p><p><button>Plan your journey</button></p></form>" },
      "/route?from=Central&to=Airport": { title: "Your route", body: "<p>Central to Airport: 2 stops, 24 minutes.</p>" },
      // A guessed address and a page that is gone: the site's own not-found
      // pages, and answers with no page at all, whose loads Chromium fails
      // itself.
      "/reviews/guessed": { status: 404, title: "Page not found", body: "<p>Oops! That page can't be found.</p>" },
      "/reviews/gone": { status: 410, title: "Page gone", body: "<p>This review was removed.</p>" },
      "/reviews/empty-guessed": { status: 404, empty: true },
      "/reviews/empty-gone": { status: 410, empty: true },
      // Not-found pages that send their tab on to the link-only site by
      // themselves: at once, from a script, and from a script a moment later.
      // The scripts follow the page's own link, so no address is written into
      // code.
      "/reviews/moved-on": { status: 404, title: "Page not found", body: `<meta http-equiv="refresh" content="0;url=${linkOnlyReview}"><p>Taking you to our partner.</p>` },
      "/reviews/sent-on": { status: 404, title: "Page not found", body: `<p><a id="partner" href="${linkOnlyReview}">Taking you to our partner.</a></p>`, script: "location.href = document.getElementById(\"partner\").href;" },
      "/reviews/sent-on-soon": { status: 404, title: "Page not found", body: `<p><a id="partner" href="${linkOnlyReview}">Taking you to our partner.</a></p>`, script: "setTimeout(() => { location.href = document.getElementById(\"partner\").href; }, 50);" },
      "/to-link-only": { redirect: "https://www.booking.com/hotel/fixture.html" },
      "/to-review": { redirect: linkOnlyReview },
      "/new-window": { title: "Reviews", body: "<p><a href=\"/to-review\" target=\"_blank\">Read the review</a></p>" },
      // An ordinary page that frames the link-only site, as a hotel page
      // frames a map.
      "/hotel": { title: "Hotel", body: "<p>Rooms from 80 EUR.</p>", frame: linkOnlyReview.replace("/review", "/map") },
      "/later": { title: "Moving", body: `<meta http-equiv="refresh" content="2;url=${linkOnlyReview}"><p>This page moves on by itself.</p>` },
      // Opens two windows by itself once Octo's step is over: one that can
      // reach its opener and one that cannot (noopener).
      "/opens-windows": {
        title: "Offers",
        body: "<p>Offers open in windows of their own.</p>",
        script: "setTimeout(() => { window.open('/hours', 'offer'); window.open('/prices', '_blank', 'noopener'); }, 1500);",
      },
    });
    servers.push(sources.server);
    const transport = await listenSite("transport", {
      "/": { title: "Transport", body: "<p>Lines and fares.</p>" },
      "/tram-15": { title: "Tram 15", body: "<p>Tram 15 runs to the tower every 10 minutes.</p>" },
      // The operator's journey planner, whose button sends its form.
      "/journeys": { title: "Plan a journey", body: "<form action=\"/journey\" method=\"get\"><p><label>From <select name=\"from\"><option>Central</option></select></label></p><p><label>To <select name=\"to\"><option>Tower</option></select></label></p><p><button>Plan your journey</button></p></form>" },
      "/journey?from=Central&to=Tower": { title: "Your journey", body: "<p>Central to Tower: tram 15, 3 stops, 12 minutes.</p>" },
    });
    servers.push(transport.server);
    // A reviewer's site, at a name of its own (mapped to loopback below):
    // its home page links one review and spells out the address of another,
    // and the task names a third. Its server records every request, so an
    // address Octo made up is shown never to reach it.
    const reviewRoutes = {
      "/laptops/one": { title: "Laptop One review", body: "<p>Battery: 11 hours.</p>" },
      "/laptops/two": { title: "Laptop Two review", body: "<p>Battery: 9 hours.</p>" },
      "/laptops/three": { title: "Laptop Three review", body: "<p>Battery: 7 hours.</p>" },
      "/laptops/named?from=chat": { title: "Laptop review", body: "<p>Battery: 10 hours.</p>" },
    };
    const reviewer = await listenSite("reviews", reviewRoutes);
    servers.push(reviewer.server);
    const reviewsSite = `http://reviews.test:${reviewer.server.address().port}`;
    reviewRoutes["/wiki/Mercury_(planet)"] = { title: "Mercury", body: "<p>The smallest planet.</p>" };
    reviewRoutes["/"] = {
      title: "Reviews",
      body: `<p><a href="/laptops/one">Laptop One review</a></p><p>Our Laptop Two review is at ${reviewsSite}/laptops/two.</p><p>Background (see ${reviewsSite}/wiki/Mercury_(planet)).</p>`,
    };

    context = await chromium.launchPersistentContext(profileDirectory, {
      executablePath,
      headless: true,
      viewport: { width: 1000, height: 800 },
      env: environment,
      // No host but the loopback fixtures resolves, so nothing leaves the machine.
      args: [
        "--remote-debugging-address=127.0.0.1",
        "--remote-debugging-port=0",
        "--host-resolver-rules=MAP www.nike.com 127.0.0.1, MAP reviews.test 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      ],
    });
    const runPage = context.pages()[0];
    await runPage.goto(`${research.origin}/`);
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
      initiatorUserId: "00000000-0000-4000-8000-000000000003",
      browserPageId: runPageId, displayName: "Fixture assistant", expiresAtMs: Date.now() + 300_000,
    };
    writeProtectedJson(markerPath, authority);

    const prompts = [];
    // `stopAtPrompt`: the person takes over while the step's prompt is on
    // screen, so the run's tool processes are killed, as runtime-agent kills
    // their process group when a run is stopped.
    async function runTool(method, requestPath, body = null, decisions = [], { stopAtPrompt = false } = {}) {
      const child = spawn(process.execPath, ["-e", launcher, String(Buffer.byteLength(scriptSource))], {
        cwd: temporary,
        env: {
          ...environment,
          INSTAFY_SHARED_BROWSER_SPACE_LINK_ONLY_FILE: customLinkOnlyPolicy,
          INSTAFY_SHARED_BROWSER_PLAYWRIGHT_PATH: playwrightDirectory,
          INSTAFY_SHARED_BROWSER_TRUSTED_NODE_MODULES_ROOT: path.dirname(playwrightDirectory),
          INSTAFY_SHARED_BROWSER_PAGE_ID: runPageId,
          INSTAFY_PLAYWRIGHT_CDP_URL: `http://127.0.0.1:${port}`,
          INSTAFY_BROWSER_AGENT_CONTROL_FILE: markerPath,
          INSTAFY_SHARED_BROWSER_APPROVAL_DIR: approvalDirectory,
          // The approval clock starts before Chromium can present the prompt.
          // Share the runner with a second browser and retain the 30s tool cap.
          INSTAFY_SHARED_BROWSER_APPROVAL_TIMEOUT_MS: "15000",
          INSTAFY_BROWSER_ACTIONS_FILE: actionsPath,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      children.add(child);
      child.stdin.write(scriptSource);
      child.stdin.end(JSON.stringify({ method, path: requestPath, body }));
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
          if (stopAtPrompt) {
            child.kill("SIGKILL");
            return;
          }
          const decision = decisions[seen.size - 1];
          assert.ok(decision, `Unexpected prompt during ${requestPath}: ${request.display.label}`);
          writeProtectedJson(path.join(approvalDirectory, "decision.json"), {
            version: 1, approvalId: request.approvalId, requestFingerprint: request.requestFingerprint,
            decision, decidedByUserId: authority.initiatorUserId,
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
    const ok = async (...args) => {
      const result = await runTool(...args);
      assert.equal(result.code, 0, `${args[1]} failed: ${result.stderr}`);
      return result.payload;
    };
    const refused = async (pattern, ...args) => {
      const result = await runTool(...args);
      assert.equal(result.code, 1, `${args[1]} should have been refused: ${result.stdout}`);
      assert.match(result.stderr, pattern);
      return result.stderr;
    };
    const tabsRecord = () => JSON.parse(fs.readFileSync(path.join(approvalDirectory, "tabs.json"), "utf8"));
    const state = () => JSON.parse(fs.readFileSync(path.join(approvalDirectory, "state.json"), "utf8"));
    const browserPages = () => context.pages().filter((entry) => !entry.isClosed());
    // Whether a page has the browser's focus, as the origin judges the page
    // in front. A page that does not answer in time counts as not in front.
    const hasFocus = (entry) => Promise.race([
      entry.evaluate(() => document.hasFocus()).catch(() => false),
      delay(5_000).then(() => false),
    ]);
    const pageWithUrl = (url) => browserPages().find((entry) => entry.url() === url);

    // 0. A turn's first open_tab, before any step of the turn acted in the
    // chat's own tab, opens its page there, as navigate does, and says so:
    // reading the page first does not count. A turn opened a journey planner
    // in a tab of its own three times running, where neither a cookie
    // notice's pause nor the planner's prompt can happen. Here the planner's
    // button asks the person once and runs. Octo then takes the chat's tab
    // back to the person's page.
    await ok("GET", "/v1/status");
    const firstPage = await ok("POST", "/v1/tabs/open", { url: `${transport.origin}/journeys` }, ["allow_origin"]);
    assert.equal(firstPage.openedTab, undefined, "A tab was opened for the turn's first page");
    assert.equal(firstPage.tabId, undefined, "The turn's first page is not in the chat's own tab");
    assert.ok(firstPage.message.includes(OPENED_IN_CHAT_TAB), firstPage.message);
    assert.deepEqual(firstPage.activity, { step: "navigate", url: `${transport.origin}/journeys`, approval: "once" });
    assert.equal(runPage.url(), `${transport.origin}/journeys`);
    assert.equal(browserPages().length, 1, "A tab was opened for the turn's first page");
    // Asked as navigate asks, for the site in the chat's own tab.
    assert.deepEqual(prompts.map((prompt) => [prompt.kind, prompt.display.label]), [["origin", `Open ${transport.origin}/journeys`]]);
    const firstButton = firstPage.interactiveElements.find((element) => element.label === "Plan your journey");
    assert.ok(firstButton, "The planner's button is observed");
    const journey = await ok("POST", "/v1/click", { index: firstButton.index, snapshotId: firstPage.snapshotId }, ["allow_once"]);
    assert.equal(prompts.length, 2, "The planner's button asked once");
    assert.match(prompts.at(-1).display.label, /Plan your journey/u);
    assert.match(journey.visibleText, /3 stops, 12 minutes/u);
    await ok("POST", "/v1/navigate", { url: `${research.origin}/` }, ["allow_origin"]);
    const promptsBeforeOwnTab = prompts.length;

    // 1. Once the turn has used the chat's own tab, Octo opens a visible tab
    // of its own. In Ask, the site is approved in that tab with one prompt
    // that names the tab and the page it opens; plain navigations on that
    // site in the tab then ask nothing.
    const opened = await ok("POST", "/v1/tabs/open", { url: `${sources.origin}/timetable` }, ["allow_origin"]);
    const firstTab = opened.tabId;
    assert.equal(opened.openedTab, true);
    assert.equal(opened.browserPageId, runPageId);
    assert.match(opened.visibleText, /Trains leave every 20 minutes/);
    assert.doesNotMatch(opened.message ?? "", /first page/u);
    // One prompt: the site in the new tab, naming the exact page it opens.
    assert.deepEqual(prompts.slice(promptsBeforeOwnTab).map((prompt) => [prompt.kind, prompt.display.label]), [
      ["origin", `Octo's tab 1: Open ${sources.origin}/timetable in a new tab`],
    ]);
    assert.ok(prompts.every((prompt) => prompt.browserPageId === runPageId));
    const timetable = pageWithUrl(`${sources.origin}/timetable`);
    assert.ok(timetable, "The tab is an ordinary page of the shared browser, where every viewer sees it");
    assert.equal(browserPages().length, 2);
    // The origin shows viewers the focused page as the active one.
    assert.equal(await timetable.evaluate(() => document.hasFocus()), true, "Octo's tab is in front");
    assert.equal(await runPage.evaluate(() => document.hasFocus()), false);
    assert.deepEqual(tabsRecord().tabs, [{ tabId: firstTab, number: 1, approvedOrigins: [sources.origin] }]);
    // The chat's own tab holds only the sites approved there (in 0).
    assert.deepEqual(state().approvedOrigins, [transport.origin, research.origin], "The tab's site approval is the tab's only");
    const listed = await ok("GET", "/v1/tabs");
    assert.deepEqual(listed.tabs.map((tab) => [tab.openedBy, tab.label ?? null, tab.current, tab.originApproved]), [
      ["person", null, false, true],
      ["octo", "Octo's tab 1", true, true],
    ]);
    const navigation = fs.readFileSync(actionsPath, "utf8").trim().split("\n").map(JSON.parse)
      .filter((action) => action.type === "navigate");
    assert.equal(navigation.at(-1).pageId, firstTab, "The action feed shows the step in Octo's tab");

    // 2. Octo's tabs are for reading: a form submission is refused before
    // any prompt, and the site never receives it. An order is a purchase, a
    // named risk, so it is left to the person; a step with no named risk is
    // sent to the chat's own tab (see 14).
    const before = prompts.length;
    const snapshot = await ok("GET", "/v1/snapshot");
    const order = snapshot.interactiveElements.find((element) => element.label === "Place order");
    assert.ok(order, "The order button is observed");
    const orderWords = await refused(/Octo's own tabs are for reading, so this step was not performed there\. Leave it to the person/u, "POST", "/v1/click", { index: order.index, snapshotId: snapshot.snapshotId }, ["allow_once"]);
    assert.doesNotMatch(orderWords, OWN_TAB_STEP);
    assert.equal(prompts.length, before, "A refused step shows no prompt");
    assert.ok(!sources.requests.some((request) => request.startsWith("POST")), "The site received no submission");

    // 3. A link-only site is never opened by Octo: not as a new tab, and not
    // through a redirect, which the tab's guard stops before it leaves.
    await refused(/Booking\.com is link-only/, "POST", "/v1/tabs/open", { url: "https://www.booking.com/" });
    assert.equal(browserPages().length, 2, "No tab was opened for a link-only site");
    await refused(/led to Booking\.com, which is link-only/, "POST", "/v1/navigate", { url: `${sources.origin}/to-link-only` }, []);
    assert.ok(!browserPages().some((entry) => entry.url().includes("booking")), "No tab shows the link-only site");
    // The blocked load left an error page; Octo goes back to its source.
    await ok("POST", "/v1/navigate", { url: `${sources.origin}/timetable` }, []);

    // A link that opens another window does not escape the tab's guard: the
    // window is stopped before it loads anything and closed, so no tab Octo
    // cannot see, count or close is left behind.
    await ok("POST", "/v1/navigate", { url: `${sources.origin}/new-window` }, []);
    const reviews = await ok("GET", "/v1/snapshot");
    const reviewLink = reviews.interactiveElements.find((element) => element.label === "Read the review");
    assert.ok(reviewLink, "The new-window link is observed");
    await refused(/opened another window/, "POST", "/v1/click", { index: reviewLink.index, snapshotId: reviews.snapshotId }, ["allow_once"]);
    await delay(300);
    assert.equal(browserPages().length, 2, "The window the link opened was closed");
    assert.ok(!sources.requests.includes("GET /to-review"), "The new window loaded nothing");
    assert.deepEqual(linkOnly.requests, [], "The link-only site received no request");

    // A page that moves itself on to a link-only site between Octo's steps is
    // not read: Octo stops there before any prompt.
    await ok("POST", "/v1/navigate", { url: `${sources.origin}/later` }, []);
    for (let attempt = 0; attempt < 100 && !pageWithUrl(linkOnlyReview); attempt += 1) await delay(50);
    assert.ok(pageWithUrl(linkOnlyReview), "The fixture page moved on by itself");
    const promptsBeforeLinkOnlyRead = prompts.length;
    await refused(/link-only/, "GET", "/v1/snapshot", null, ["allow_origin"]);
    await refused(/link-only/, "GET", "/v1/status", null, ["allow_origin"]);
    assert.equal(prompts.length, promptsBeforeLinkOnlyRead, "Reading a link-only site is refused before any prompt");
    const linkOnlyTabs = await ok("GET", "/v1/tabs");
    assert.deepEqual(linkOnlyTabs.tabs.at(-1).title, null, "list_tabs shows nothing from the link-only page");
    await ok("POST", "/v1/navigate", { url: `${sources.origin}/timetable` }, []);

    // 4. At most three tabs of Octo's own.
    const second = await ok("POST", "/v1/tabs/open", { url: `${sources.origin}/hours` }, ["allow_origin"]);
    const third = await ok("POST", "/v1/tabs/open", { url: `${sources.origin}/prices` }, ["allow_origin"]);
    assert.equal(prompts.at(-1).display.label, `Octo's tab 3: Open ${sources.origin}/prices in a new tab`);
    await refused(/already has 3 tabs open/, "POST", "/v1/tabs/open", { url: `${sources.origin}/hours` });
    assert.equal(browserPages().length, 4);

    // 5. snapshot may name its tab; the run's page reads as the person's.
    const inFirst = await ok("POST", "/v1/snapshot", { tabId: firstTab });
    assert.equal(inFirst.tabId, firstTab);
    assert.match(inFirst.visibleText, /Trains leave/);
    assert.equal(await timetable.evaluate(() => document.hasFocus()), true);

    // 6. Octo closes a tab it is done with; it cannot close the person's.
    await refused(/close only the tabs it opened/, "POST", "/v1/tabs/close", { tabId: runPageId });
    await ok("POST", "/v1/tabs/close", { tabId: second.tabId });
    assert.ok(!pageWithUrl(`${sources.origin}/hours`), "The closed tab is gone from the browser");
    // The tabs left keep their numbers: Octo's tab 3 is not renumbered.
    const renumbered = await ok("GET", "/v1/tabs");
    assert.deepEqual(renumbered.tabs.map((tab) => tab.label ?? null), [null, "Octo's tab 1", "Octo's tab 3"]);

    // 7. The person closes the tab Octo works in: nothing more happens in it.
    await ok("POST", "/v1/tabs/select", { tabId: third.tabId });
    await pageWithUrl(`${sources.origin}/prices`).close();
    await refused(/was closed, so nothing was done/, "GET", "/v1/snapshot");
    const afterClose = await ok("GET", "/v1/tabs");
    assert.deepEqual(afterClose.tabs.map((tab) => tab.tabId), [runPageId, firstTab]);

    // 8. A page in Octo's tab opens windows by itself after Octo's step is
    // over. Neither becomes a tab Octo cannot see, count or close: the next
    // step closes both before it runs (runtime-agent closes them as they
    // appear while it holds the browser; that path is unit-tested).
    const offers = await ok("POST", "/v1/tabs/open", { url: `${sources.origin}/opens-windows` }, ["allow_origin"]);
    assert.equal(prompts.at(-1).display.label, `Octo's tab 4: Open ${sources.origin}/opens-windows in a new tab`, "A number is never given twice in a run");
    assert.equal(offers.tabLabel, "Octo's tab 4");
    for (let attempt = 0; attempt < 200 && browserPages().length < 5; attempt += 1) await delay(25);
    assert.equal(browserPages().length, 5, "The page opened two windows by itself");
    const afterWindows = await ok("GET", "/v1/tabs");
    for (let attempt = 0; attempt < 100 && browserPages().length > 3; attempt += 1) await delay(20);
    assert.equal(browserPages().length, 3, "Both windows were closed before the next step ran");
    const offersPage = pageWithUrl(`${sources.origin}/opens-windows`);
    assert.equal(await hasFocus(offersPage), true, "Octo's tab is back in front");
    assert.deepEqual(afterWindows.tabs.map((tab) => tab.label ?? null), [null, "Octo's tab 1", "Octo's tab 4"]);

    // 9. Closing Octo's tabs never leaves a person's tab in front, so the
    // person sees a tab of the run, and its Take over, while Octo holds the
    // browser. The person had another tab of their own open beside it.
    const personsTab = await context.newPage();
    await personsTab.goto(`${research.origin}/`);
    await ok("POST", "/v1/tabs/select", { tabId: offers.tabId });
    await ok("POST", "/v1/tabs/close", { tabId: offers.tabId });
    // Only one page has the browser's focus, so the run's page having it
    // means the person's tab does not.
    assert.equal(await hasFocus(runPage), true, "After Octo closes the tab it works in, the run's page is in front");

    // 10. The end of the run closes Octo's remaining tabs with the request
    // runtime-agent sends (GET /json/close/<id> on the loopback DevTools port).
    const closing = await fetch(`http://127.0.0.1:${port}/json/close/${firstTab}`);
    assert.equal(closing.status, 200);
    for (let attempt = 0; attempt < 50 && pageWithUrl(`${sources.origin}/timetable`); attempt += 1) await delay(20);
    assert.ok(!pageWithUrl(`${sources.origin}/timetable`), "Octo's tab closed at the end of the run");
    assert.deepEqual(browserPages(), [runPage, personsTab], "Only the person's pages are left");

    // 11. Octo closes its last tab: the run's page comes to the front, not
    // the person's other tab.
    const last = await ok("POST", "/v1/tabs/open", { url: `${sources.origin}/hours` }, ["allow_origin"]);
    await personsTab.bringToFront();
    await ok("POST", "/v1/tabs/select", { tabId: last.tabId });
    const closedLast = await ok("POST", "/v1/tabs/close", { tabId: last.tabId });
    assert.equal(closedLast.agentTabsOpen, 0);
    assert.deepEqual(closedLast.tabs.map((tab) => tab.tabId), [runPageId]);
    assert.equal(await hasFocus(runPage), true, "After Octo closes its last tab, the run's page is in front");
    assert.equal(runPage.url(), `${research.origin}/`, "The person's page was not touched by Octo's tabs");
    // Both remaining pages have the same address. Even with no agent tabs,
    // a new step must act on this run's target rather than the focused one.
    assert.equal(personsTab.url(), runPage.url());
    await personsTab.bringToFront();
    await ok("GET", "/v1/status");
    assert.equal(await hasFocus(runPage), true, "A same-address tab must not stand in for the run's page");

    // 11b. A tab opened at an address the site answers 404 or 410 for (a
    // guessed review address, a page that is gone, with a not-found page or
    // with none) fails as a step Octo tried, saying the address has no page
    // and where to look instead, never as the browser going away; the tab it
    // opened closes again, so no not-found page is left among Octo's tabs,
    // and the run's page is in front. A tab at a page the site has opens as
    // before.
    for (const address of ["/reviews/guessed", "/reviews/gone", "/reviews/empty-guessed", "/reviews/empty-gone"]) {
      await refused(
        /This address has no page\. Go on in this turn as "Finding a page" says\./u,
        "POST", "/v1/tabs/open", { url: `${sources.origin}${address}` }, ["allow_origin"],
      );
      assert.ok(sources.requests.includes(`GET ${address}`), "The site was asked");
      // The CLI awaits close on its own connection. This fixture can receive
      // Chromium's close event just after the CLI has exited.
      const closingTab = browserPages().find((entry) => entry !== runPage && entry !== personsTab);
      if (closingTab) await closingTab.waitForEvent("close", { timeout: 1_000 });
      assert.deepEqual(browserPages(), [runPage, personsTab], "The tab it opened closed again");
      assert.deepEqual(tabsRecord().tabs, [], "No tab of Octo's is left");
      assert.equal(tabsRecord().currentTabId, null);
      assert.equal(await hasFocus(runPage), true, "The run's page is in front");
    }
    // A not-found page that sends its tab on to the link-only site by itself,
    // at once or a moment later, never gets it there: the step stops the
    // not-found page's load and settles while its guard still holds, so what
    // the page sends is stopped before it leaves the browser, and the step
    // fails. Its line says either why it stopped.
    const sentOn = /This address has no page\. Go on in this turn as "Finding a page" says\.|led to Nike, which is link-only/u;
    for (const address of ["/reviews/moved-on", "/reviews/sent-on", "/reviews/sent-on-soon"]) {
      const linkOnlyAsked = linkOnly.requests.length;
      await refused(sentOn, "POST", "/v1/tabs/open", { url: `${sources.origin}${address}` }, ["allow_origin"]);
      await delay(1_000);
      assert.deepEqual(linkOnly.requests.slice(linkOnlyAsked), [], `${address}: the link-only site was never asked`);
      assert.ok(!browserPages().some((entry) => entry.url().includes("nike")), `${address}: no tab shows the link-only site`);
      for (const tab of tabsRecord().tabs) await ok("POST", "/v1/tabs/close", { tabId: tab.tabId });
    }
    const found = await ok("POST", "/v1/tabs/open", { url: `${sources.origin}/prices` }, ["allow_origin"]);
    assert.match(found.visibleText, /Entry 12 EUR/u);
    assert.equal(tabsRecord().tabs.length, 1);
    await ok("POST", "/v1/tabs/close", { tabId: found.tabId });

    // 12. The page the person chose is guarded like Octo's own tabs: Octo
    // never opens a link-only site there, not even through a redirect, and
    // reads nothing once the page is on one, all before any prompt.
    const promptsBeforeRunPage = prompts.length;
    await refused(/Booking\.com is link-only: Octo never opens it, in any tab/, "POST", "/v1/navigate", { url: "https://www.booking.com/hotel/fixture.html" });
    assert.equal(prompts.length, promptsBeforeRunPage, "Refused before any prompt");
    await refused(/led to Booking\.com, which is link-only/, "POST", "/v1/navigate", { url: `${sources.origin}/to-link-only` }, ["allow_origin"]);
    assert.ok(!browserPages().some((entry) => entry.url().includes("booking")), "The run's page never showed the link-only site");
    // Nor through a not-found page that sends it on by itself.
    for (const address of ["/reviews/moved-on", "/reviews/sent-on", "/reviews/sent-on-soon"]) {
      const linkOnlyAsked = linkOnly.requests.length;
      await refused(sentOn, "POST", "/v1/navigate", { url: `${sources.origin}${address}` }, ["allow_origin"]);
      await delay(1_000);
      assert.deepEqual(linkOnly.requests.slice(linkOnlyAsked), [], `${address}: the link-only site was never asked`);
      assert.ok(!runPage.url().includes("nike"), `${address}: the run's page never went to the link-only site`);
    }
    await ok("POST", "/v1/navigate", { url: `${sources.origin}/later` }, []);
    for (let attempt = 0; attempt < 100 && runPage.url() !== linkOnlyReview; attempt += 1) await delay(50);
    assert.equal(runPage.url(), linkOnlyReview, "The run's page moved on by itself");
    const promptsOnLinkOnly = prompts.length;
    await refused(/The page the person chose is now on Nike, which is link-only[^]*Send page to Octo/, "GET", "/v1/snapshot", null, ["allow_origin"]);
    await refused(/link-only/, "GET", "/v1/status", null, ["allow_origin"]);
    await refused(/link-only/, "POST", "/v1/scroll", { y: 400 }, ["allow_origin"]);
    assert.equal(prompts.length, promptsOnLinkOnly, "Nothing on the link-only page asked or ran");
    const runPageListed = await ok("GET", "/v1/tabs");
    assert.deepEqual([runPageListed.tabs[0].linkOnlySite, runPageListed.tabs[0].title], ["Nike", null]);
    await ok("POST", "/v1/navigate", { url: `${research.origin}/` }, ["allow_origin"]);
    assert.equal(runPage.url(), `${research.origin}/`, "Octo took the person's page back to where it was");

    // A page that frames a link-only site (a map) is an ordinary page: Octo's
    // step loads it and succeeds, the frame loads as the page asks, and
    // nothing of the frame is read.
    const framed = await ok("POST", "/v1/navigate", { url: `${sources.origin}/hotel` }, []);
    assert.match(framed.visibleText, /Rooms from 80 EUR/);
    assert.doesNotMatch(JSON.stringify(framed), /Map tiles/);
    assert.equal(runPage.url(), `${sources.origin}/hotel`);
    assert.ok(linkOnly.requests.includes("GET /map"), "The page's own frame loaded");

    // 13. Take over, then Let Octo continue, then approve a navigation. Run A
    // approves a site on the person's page and one in a tab of its own; the
    // person takes over while a prompt is on screen. runtime-agent ends the
    // run as it does after a confirmed shutdown: Octo's tabs close through
    // the DevTools endpoint, the run's records are revoked and the marker is
    // removed. Let Octo continue names run A, and runtime-agent starts the new
    // run with what A approved on the person's page (the record it keeps for
    // that; its rules are unit-tested), written here the same way.
    const startRun = (approvedOrigins) => {
      for (const name of fs.readdirSync(approvalDirectory)) fs.rmSync(path.join(approvalDirectory, name));
      Object.assign(authority, { ownerId: randomUUID(), runId: randomUUID(), expiresAtMs: Date.now() + 300_000 });
      if (approvedOrigins.length) {
        writeProtectedJson(path.join(approvalDirectory, "state.json"), {
          version: 1, ownerId: authority.ownerId, runId: authority.runId,
          initiatorUserId: authority.initiatorUserId, browserPageId: runPageId,
          approvedOrigins, consumedApprovalIds: [], routineBrowsingAllowed: false,
        });
      }
      writeProtectedJson(markerPath, authority);
    };
    startRun([]);
    const promptsBeforeRunA = prompts.length;
    await ok("POST", "/v1/navigate", { url: `${research.origin}/` }, ["allow_origin"]);
    const runATab = await ok("POST", "/v1/tabs/open", { url: `${sources.origin}/hours` }, ["allow_origin"]);
    await ok("POST", "/v1/navigate", { url: `${sources.origin}/prices`, tabId: runATab.tabId }, []);
    assert.equal(prompts.length - promptsBeforeRunA, 2, "Run A asked once per site");
    await ok("POST", "/v1/tabs/select", { tabId: runPageId });
    const stopped = await runTool("POST", "/v1/navigate", { url: `${transport.origin}/` }, [], { stopAtPrompt: true });
    assert.equal(stopped.code, null, "the person took over while the prompt was on screen");
    const runAOrigins = state().approvedOrigins;
    for (const tab of tabsRecord().tabs) {
      assert.equal((await fetch(`http://127.0.0.1:${port}/json/close/${tab.tabId}`)).status, 200);
    }
    fs.rmSync(markerPath);
    for (let attempt = 0; attempt < 50 && pageWithUrl(`${sources.origin}/prices`); attempt += 1) await delay(20);
    assert.ok(!pageWithUrl(`${sources.origin}/prices`), "Octo's tab closed when the person took over");
    assert.deepEqual(runAOrigins, [research.origin]);

    startRun(runAOrigins);
    const promptsBeforeRunB = prompts.length;
    // The site the person approved on their page opens without asking again.
    await ok("POST", "/v1/navigate", { url: `${research.origin}/` }, []);
    assert.equal(prompts.length, promptsBeforeRunB, "Let Octo continue kept the run's approval");
    // A new site asks once, naming the exact page; the person's one answer
    // completes the step, so no approval is lost to a second prompt.
    const tram = await ok("POST", "/v1/navigate", { url: `${transport.origin}/tram-15` }, ["allow_origin"]);
    assert.equal(prompts.length, promptsBeforeRunB + 1);
    const tramPrompt = prompts.at(-1);
    assert.equal(tramPrompt.kind, "origin");
    assert.equal(tramPrompt.display.label, `Open ${transport.origin}/tram-15`);
    assert.equal(tramPrompt.display.destinationOrigin, transport.origin);
    assert.equal(tram.url, `${transport.origin}/tram-15`);
    assert.match(tram.visibleText, /Tram 15 runs to the tower/);
    assert.equal(runPage.url(), `${transport.origin}/tram-15`);
    assert.ok(transport.requests.includes("GET /tram-15"), "the approved page loaded");
    // Within the approved site, the next page opens without a prompt.
    await ok("POST", "/v1/navigate", { url: `${transport.origin}/` }, []);
    // The site Octo had in its own tab, which closed with run A, asks again
    // there: approvals stay bound to the tab they were given in.
    const runBTab = await ok("POST", "/v1/tabs/open", { url: `${sources.origin}/hours` }, ["allow_origin"]);
    assert.equal(prompts.at(-1).display.label, `Octo's tab 1: Open ${sources.origin}/hours in a new tab`);
    assert.match(runBTab.visibleText, /Open daily 9 to 17/);
    const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    assert.ok(version.Browser, "the browser still answers after the take-over and the continuation");

    // 14. A journey planner read in Octo's own tab: its button is refused
    // there before any prompt, and the refusal says to take the step in the
    // chat's own tab. The turn does: navigate with that tab's id opens the
    // planner there, and its button asks the person once and runs. A turn
    // read a planner in its own tab, stopped at its button and replied that
    // it couldn't run the planner from its reading tab.
    startRun([]);
    // The turn reads the person's page first, so its open_tab opens a tab of
    // its own (0).
    await ok("POST", "/v1/navigate", { url: `${research.origin}/` }, ["allow_origin"]);
    const plannerTab = await ok("POST", "/v1/tabs/open", { url: `${sources.origin}/planner` }, ["allow_origin"]);
    const plan = (reading) => {
      const button = reading.interactiveElements.find((element) => element.label === "Plan your journey");
      assert.ok(button, "The planner's button is observed");
      return { index: button.index, snapshotId: reading.snapshotId };
    };
    const promptsBeforePlanner = prompts.length;
    const ownTabWords = await refused(OWN_TAB_STEP, "POST", "/v1/click", plan(plannerTab), ["allow_once"]);
    assert.doesNotMatch(ownTabWords, /Leave it to the person|for reading/u);
    assert.equal(prompts.length, promptsBeforePlanner, "The refused step asked");
    assert.ok(!sources.requests.some((request) => request.startsWith("GET /route")), "The planner's form was sent from Octo's tab");
    const chatTab = (await ok("GET", "/v1/tabs")).tabs.find((tab) => tab.openedBy === "person");
    const plannerInChatTab = await ok("POST", "/v1/navigate", { url: `${sources.origin}/planner`, tabId: chatTab.tabId }, ["allow_origin"]);
    assert.equal(plannerInChatTab.tabId, undefined, "The planner opened in Octo's tab again");
    assert.equal(runPage.url(), `${sources.origin}/planner`);
    const routed = await ok("POST", "/v1/click", plan(plannerInChatTab), ["allow_once"]);
    assert.equal(prompts.length, promptsBeforePlanner + 2, "The chat's own tab asked for its site and the step, once each");
    assert.match(prompts.at(-1).display.label, /Plan your journey/u);
    assert.match(routed.visibleText, /2 stops, 24 minutes/u);
    await ok("POST", "/v1/tabs/close", { tabId: plannerTab.tabId });

    // 15. An address no message and no page gave is never opened.
    // runtime-agent starts each run's record of the addresses its chat was
    // given with those the task names and their sites (written here the same
    // way: the task named one review), and each page the run reads adds its
    // own address and site, its links and the addresses its text spells out.
    // A made-up address is refused before any prompt or load, with where to
    // go instead: its site's root on a site the chat was given, else only
    // that a site's home page always opens, naming no site.
    startRun([]);
    const siteOf = (url) => `${url.hostname.replace(/^www\./u, "")}${url.port ? `:${url.port}` : ""}`;
    const fingerprint = (text) => createHash("sha256").update(text).digest("hex").slice(0, 32);
    const givenKey = (address) => {
      const url = new URL(address);
      return fingerprint(`${siteOf(url)}${url.pathname.replace(/\/+$/u, "") || "/"}`);
    };
    const givenSiteKey = (address) => fingerprint(siteOf(new URL(address)));
    const givenPath = path.join(approvalDirectory, "given.json");
    writeProtectedJson(givenPath, {
      version: 1, ownerId: authority.ownerId, runId: authority.runId,
      initiatorUserId: authority.initiatorUserId, browserPageId: runPageId,
      addresses: [givenKey(`${reviewsSite}/laptops/named`), givenSiteKey(reviewsSite)],
    });
    const madeUp = `No message and no page Octo read gave this address, so it was not opened and gets no finding line: Octo opens only addresses it was given, and this site's home page, ${reviewsSite}/, always opens. Go on in this turn as "Finding a page" says.`;
    // A site nobody gave, a search engine's say: never its root.
    const nobodyGave = await refused(/./u, "POST", "/v1/navigate", { url: "https://www.search.test/maps" }, []);
    assert.ok(
      nobodyGave.includes(`Octo opens only addresses it was given, and a site's home page always opens. Go on in this turn as "Finding a page" says.`) &&
        !nobodyGave.includes("search.test"),
      `/v1/navigate: ${nobodyGave}`,
    );
    const promptsBeforeMadeUp = prompts.length;
    const pagesBeforeMadeUp = browserPages().length;
    const madeUpWords = await refused(/./u, "POST", "/v1/navigate", { url: `${reviewsSite}/laptops/three` }, []);
    assert.ok(madeUpWords.includes(madeUp), `/v1/navigate: ${madeUpWords}`);
    assert.equal(prompts.length, promptsBeforeMadeUp, "A made-up address asked");
    assert.deepEqual(reviewer.requests, [], "A made-up address reached its site");
    // The site's root opens, and so do the link its home page gives, the
    // address its text spells out and the one the task named.
    await ok("POST", "/v1/navigate", { url: `${reviewsSite}/` }, ["allow_origin"]);
    // Once the turn has used the chat's own tab, open_tab opens a tab of
    // Octo's own (0), and refuses the made-up address itself, before any
    // prompt, load or tab.
    const promptsBeforeMadeUpTab = prompts.length;
    const madeUpTabWords = await refused(/./u, "POST", "/v1/tabs/open", { url: `${reviewsSite}/laptops/three` }, []);
    assert.ok(madeUpTabWords.includes(madeUp), `/v1/tabs/open: ${madeUpTabWords}`);
    assert.equal(prompts.length, promptsBeforeMadeUpTab, "A made-up address asked in a tab of Octo's own");
    assert.equal(browserPages().length, pagesBeforeMadeUp, "A tab was opened for a made-up address");
    assert.equal(runPage.url(), `${reviewsSite}/`, "The made-up address opened in the chat's own tab");
    await ok("POST", "/v1/navigate", { url: "/laptops/one" }, []);
    await ok("POST", "/v1/navigate", { url: `${reviewsSite}/laptops/two` }, []);
    const named = await ok("POST", "/v1/navigate", { url: `${reviewsSite}/laptops/named?from=chat` }, []);
    assert.match(named.visibleText, /Battery: 10 hours/u);
    // An address whose own parenthesis the text spells out, inside one of the
    // sentence's.
    const planet = await ok("POST", "/v1/navigate", { url: `${reviewsSite}/wiki/Mercury_(planet)` }, []);
    assert.match(planet.visibleText, /The smallest planet/u);
    assert.deepEqual(reviewer.requests, ["GET /", "GET /laptops/one", "GET /laptops/two", "GET /laptops/named?from=chat", "GET /wiki/Mercury_(planet)"]);
    // The refusals that come before it stay as they were: a link-only site
    // keeps its own words, and an address on no public site (the fixture's
    // loopback pages) is left to the browser's network rules.
    await refused(/Booking\.com is link-only: Octo never opens it, in any tab/u, "POST", "/v1/navigate", { url: "https://www.booking.com/hotel/fixture.html" });
    await ok("POST", "/v1/navigate", { url: `${sources.origin}/prices` }, ["allow_origin"]);
    // The record keeps fingerprints, never the addresses.
    const givenRecord = fs.readFileSync(givenPath, "utf8");
    assert.ok(!givenRecord.includes("reviews.test") && !givenRecord.includes("laptops"), givenRecord);
    assert.ok(JSON.parse(givenRecord).addresses.includes(givenKey(`${reviewsSite}/laptops/one`)));

    // 16. A turn's first open_tab keeps a page in the chat's own tab that
    // holds what the person typed (a form they were handed and filled in
    // before Let Octo continue, notes they wrote), and a page on a link-only
    // site, which Octo leaves only when the person asks: the page opens in a
    // tab of Octo's own, and the person's page stays as it was.
    for (const [address, typed] of [[`${research.origin}/notes`, "Rua das Flores 12"], [linkOnlyReview, null]]) {
      startRun([]);
      await runPage.goto(address);
      if (typed) await runPage.fill("textarea", typed);
      const promptsBeforeKept = prompts.length;
      const kept = await ok("POST", "/v1/tabs/open", { url: `${sources.origin}/hours` }, ["allow_origin"]);
      assert.equal(kept.openedTab, true, `${address}: the turn's first page replaced the person's page`);
      assert.ok(!String(kept.message ?? "").includes(OPENED_IN_CHAT_TAB), `${address}: ${kept.message}`);
      assert.deepEqual(prompts.slice(promptsBeforeKept).map((prompt) => prompt.display.label), [
        `Octo's tab 1: Open ${sources.origin}/hours in a new tab`,
      ]);
      assert.equal(runPage.url(), address);
      if (typed) assert.equal(await runPage.inputValue("textarea"), typed, "What the person typed is gone");
      await ok("POST", "/v1/tabs/close", { tabId: kept.tabId });
    }

    const actionLog = fs.readFileSync(actionsPath, "utf8");
    assert.ok(!actionLog.includes("booking.com/hotel"), "The link-only address never reached the action feed as a step");
    const result = {
      status: "passed",
      fixtureVersion: 3,
      prompts: prompts.length,
      checks: [
        "a turn's first open_tab, before any step of it acted in the chat's own tab, opens its page there and says so, and a planner's button there asks once and runs; once the turn used that tab, open_tab opens a tab of Octo's own, and so does the first one when the chat's page holds what the person typed or is on a link-only site, which stays as it was",
        "visible agent tab in the run's browser context, brought to front",
        "per-tab site approval, asked once for a new tab",
        "form submission refused in an agent tab before any prompt",
        "link-only site refused as a new tab and through a redirect",
        "a window opened from Octo's tab is stopped and closed",
        "a link-only page reached by the page itself is not read",
        "three agent tabs at most",
        "close_tab, and a tab the person closed",
        "each tab keeps its number and label; numbers are never reused",
        "windows a page in Octo's tab opens by itself are closed before the next step",
        "closing Octo's tab, and its last tab, brings the run's page to the front",
        "a tab at an address the site answers 404 or 410 for, with a not-found page or none, fails saying the address has no page, and the tab closes again",
        "a not-found page that sends its tab or the run's page on to a link-only site by itself, at once or a moment later, never gets it there",
        "turn-end close through the DevTools HTTP endpoint",
        "the person's page: link-only refused before any prompt, through a redirect, and once the page is on one",
        "a page that frames a link-only site loads and Octo's step succeeds, reading nothing of the frame",
        "a plain navigation asks at most once, and its prompt names the exact page",
        "take over mid-prompt, Let Octo continue keeps the page's approvals, and one answer completes an approved navigation",
        "a planner's button in Octo's tab is refused before any prompt, saying to take the step in the chat's own tab, where navigate with its tabId opens the planner and the button asks once and runs",
        "an address no message and no page gave is refused by navigate, and by open_tab in a tab of Octo's own, before any prompt or load; the site's root, a page's link, addresses its text spells out (one with a parenthesis of its own) and one the task named open; a link-only site and a loopback address are judged as before",
      ],
      limitations: [
        "No model, Studio UI, origin keep endpoint or runtime shutdown guard; those are unit-tested.",
      ],
    };
    fs.writeFileSync(resultFile, `${JSON.stringify(result, null, 2)}\n`);
    return result;
  } finally {
    for (const child of children) child.kill("SIGKILL");
    await context?.close().catch(() => {});
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 2) throw new Error("Usage: node scripts/shared-browser-agent-tabs-e2e.mjs (no filters or skips)");
  runSharedBrowserAgentTabsFixture().then((result) => {
    console.log(JSON.stringify(result, null, 2));
  }).catch((error) => {
    fs.mkdirSync(resultDirectory, { recursive: true });
    fs.writeFileSync(resultFile, `${JSON.stringify({ status: "failed", fixtureVersion: 3 })}\n`);
    console.error(error.stack || error.message);
    process.exitCode = 1;
  });
}
