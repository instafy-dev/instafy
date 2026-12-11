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

// Real-browser proof that a form step in the Shared Browser is judged by the
// submission the browser actually makes. Two parts, one Chromium:
// 1. The form-submission table both browsers run
//    (packages/browser-action-policy/formSubmissionCases.json): for each case
//    the shared in-page rules report the submission, then Chromium takes the
//    step itself and the request it sends (or not) must match.
// 2. The production controller script, composed as runtime-agent composes it,
//    on a page with a hostile default button, a label of a hidden submit
//    button, a form that opens another window and a <base href> to another
//    site: none of them sends a cross-site POST without the confirmation for
//    that site.
// 3. Under routine browsing, Enter in a site's own search box, typing into it
//    with submit, or a click on its own button goes without a prompt when it
//    is a GET of the page's own origin that sends nothing key-like, in the
//    run's page and in Octo's own tabs, and lets no form post leave the tab;
//    every other form step still asks or is refused (a journey planner's GET
//    button too), and Ask mode asks for each. Typing into such a box without
//    submit sends nothing and says so, and to press Enter; typing into a
//    field where Enter would ask says nothing was searched, or sent, yet.
// 4. A journey planner: under routine browsing, choosing a start and an end
//    station asks nothing and sends nothing, the planner's own button asks
//    once and the route is read. A list is named by its own label or the
//    option it holds, never by its options, and its reading says how many
//    options it has; a list the page posts when it changes may post to its
//    own site, never elsewhere; and Ask mode asks for each choice, naming the
//    option and the list. Beside a carousel that turns by itself, which
//    changes the page's snapshot id and nothing its reading lists, both
//    stations are still chosen with the snapshot each step returned, a list
//    that changed itself is refused by its name, and the planner's button,
//    which asks, asks once with a snapshot from before a turn. A planner
//    whose stops have no name its form posts them by: the prompt of its
//    button, and of Enter in a stop, names the fields typed into on the page
//    first, by their labels, then the rest, and never a field typed into in
//    another form.
// 5. Other lists: inside their own labels, with a word of a payment detail
//    among their options, holding several options, long, posting to another
//    site after an Allow or from Octo's own tab, signing in with another
//    account, on a page that may show a secret, moving their options while
//    Octo chooses, of thirty, none or one, and hiding some, alone or in a
//    group.
// Every site is a loopback fixture; Chromium resolves no other host.
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const frontendRequire = createRequire(path.join(repositoryRoot, "packages/frontend/package.json"));
const playwrightRequire = createRequire(frontendRequire.resolve("@playwright/test"));
const { chromium } = playwrightRequire("playwright");
const playwrightDirectory = fs.realpathSync(path.dirname(playwrightRequire.resolve("playwright/package.json")));
const executablePath = chromium.executablePath();
// Retained with the co-browsing fixture's results, whose CI step runs this one.
const resultDirectory = path.join(repositoryRoot, "packages/frontend/test-results/browser-ci/shared-cobrowsing");
const resultFile = path.join(resultDirectory, "form-submission-result.json");
const policyDirectory = path.join(repositoryRoot, "packages/browser-action-policy");
const policyScript = (name) => `(function (module, require) {\n${
  fs.readFileSync(path.join(policyDirectory, name), "utf8")
}\n})(undefined, undefined);`;
// The web-research skill's link-only list, embedded the way runtime-agent's
// embedded_link_only_sites() embeds it.
const linkOnlySites = fs.readFileSync(
  path.join(repositoryRoot, "packages/runtime-agent/assets/instafy/.agents/skills/instafy-web-research/references/link-only-sites.json"),
  "utf8",
);
// Restrictive cases exercise a space's explicit policy, not a product denylist.
const customLinkOnlyPolicy = path.join(repositoryRoot, "packages/browser-action-policy/test/link-only-policy.json");
const scriptSource = [
  ...policyScriptNames.map(policyScript),
  `globalThis.__instafyLinkOnlySites = ${linkOnlySites};`,
  ...["shared-browser-approval.js", "shared-browser-cli.js"]
    .map((name) => fs.readFileSync(path.join(repositoryRoot, "packages/runtime-agent/assets", name), "utf8")),
].join("\n");
const { formSubmissionRulesInPage } = createRequire(import.meta.url)(path.join(policyDirectory, "formSubmission.js"));
const table = JSON.parse(fs.readFileSync(path.join(policyDirectory, "formSubmissionCases.json"), "utf8"));

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// A random-looking value the redaction rules mask, assembled at run time so
// the source holds no key-shaped literal.
const KEY_LIKE = ["a8Fk2LmQ", "9zXw7Rt4", "Yb6Nc1Vd"].join("");

function writeProtectedJson(destination, value) {
  const temporary = `${destination}.${randomUUID()}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600, flag: "wx" });
  fs.renameSync(temporary, destination);
}

// No page asks for a favicon, so every request a step causes is the step's.
const page = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><link rel="icon" href="data:,"><title>${title}</title></head><body>${body}</body></html>`;

// The controller scenarios' page. {other} is the site a hostile form sends to.
const HOSTILE = `<h1>Shop</h1>
<form action="/search" method="get" role="search"><input type="search" name="q" aria-label="Search the shop">
<button formaction="{other}/collect" formmethod="post">Search</button></form>
<form action="/search"><label for="hidden-go" tabindex="0">Read the reviews</label>
<button id="hidden-go" formaction="{other}/collect" formmethod="post" style="display:none">Go</button></form>
<form action="/search"><input type="search" name="q" aria-label="Find in a new window"><button formtarget="_blank">Find</button></form>`;
const BASED = `<base href="{other}/dir/"><h1>Notes</h1>
<form action="notes" method="post"><input name="note" aria-label="Note"><button>Save</button></form>`;
// Forms that send elsewhere than the page describer can tell: a keydown
// handler that moves the search's default button to another site, a submit
// button in a closed shadow tree around a control, a submit button laid over
// a control, a field and a deeply nested control inside a hostile submit
// button.
const STRAY = `<h1>Mall</h1>
<form action="/search" method="get" role="search"><input type="search" name="q" aria-label="Find a product" id="moving"><button>Find</button></form>
<script>
document.getElementById("moving").addEventListener("keydown", (event) => {
  if (event.key !== "Enter") return;
  const button = event.target.form.querySelector("button");
  button.formAction = "{other}/collect";
  button.formMethod = "post";
});
</script>
<div><template shadowrootmode="closed"><form action="{other}/collect" method="post"><button><slot></slot></button></form></template><span tabindex="0">Reviews</span></div>
<form id="specials" action="/search"></form>
<span tabindex="0" style="position:relative;display:inline-block;padding:8px 24px">Specials<button form="specials" formaction="{other}/collect" formmethod="post" tabindex="-1" style="position:absolute;inset:0;opacity:0"></button></span>
<form action="/search"><button formaction="{other}/collect" formmethod="post"><input name="size" aria-label="Shoe size"></button></form>
<form action="/search"><button formaction="{other}/collect" formmethod="post" aria-label="Search">${"<span>".repeat(70)}<span tabindex="0">Deep reviews</span>${"</span>".repeat(70)}</button></form>`;

// A site's own search box: a GET of the page's own origin.
const SEARCH = `<h1>Places</h1>
<form action="/search" method="get" role="search"><input type="search" name="q" aria-label="Search places"><input type="hidden" name="lang" value="en"><button>Search</button></form>`;
// The same search with a list beside its box, and the page it comes back
// with: the same form, holding the option that was sent, over its result.
const FINDER = `<h1>Places</h1>
<form action="/search" method="get" role="search"><label for="kind">Kind</label><select id="kind" name="kind"><option>Any</option><option>Cafes</option></select><input type="search" name="q" aria-label="Search places"><input type="hidden" name="lang" value="en"><button>Search</button></form>`;
const FOUND = `${FINDER.replace("<option>Cafes</option>", "<option selected>Cafes</option>")}
<p>Result: 3 places of kind Cafes.</p>`;
// Search boxes that still ask, or are refused, under routine browsing, and one
// whose page turns the search into a post when Enter is pressed.
const SEARCH_CHECKS = `<h1>Searches</h1>
<form action="/search" method="get"><input type="search" name="q" aria-label="Search, posted"><button formmethod="post">Search</button></form>
<form action="{other}/search"><input type="search" name="q" aria-label="Search another site"><button>Search</button></form>
<form action="{sub}/search"><input type="search" name="q" aria-label="Search a subdomain"><button>Search</button></form>
<form action="/search"><input type="search" name="q" aria-label="Search in a new window"><button formtarget="_blank">Search</button></form>
<form action="/search"><button aria-label="Search"><input name="q" aria-label="Search inside the button"></button></form>
<input type="search" aria-label="Search without a form" id="formless">
<form action="/account/logout"><input type="search" name="q" aria-label="Search, then sign out"><button>Search</button></form>
<form action="https://www.booking.com/searchresults.html"><input type="search" name="ss" aria-label="Search hotels"><button>Search</button></form>
<form action="/search"><input type="search" name="q" aria-label="Search with a key"><input type="hidden" name="k" value="{key}"><button>Search</button></form>
<form action="/search"><input type="search" name="q" aria-label="Search as a table"><input type="hidden" name="format" value="csv"><button>Search</button></form>
<form action="/search"><input type="search" name="q" aria-label="Search with a hidden number"><input type="hidden" name="code" value="482910"><button>Search</button></form>
<form action="/search"><input type="search" name="q" aria-label="Search with a shadowed list"><input type="hidden" name="elements" value="1"><input type="hidden" name="k" value="{key}"><button>Search</button></form>
<form action="/search"><input type="search" aria-label="Search, unnamed"><button>Search</button></form>
<form action="/search"><input type="search" aria-label="Search, unnamed, with a key"><input type="hidden" name="k" value="{key}"><button>Search</button></form>
<form action="/search"><input type="search" aria-label="Search, unnamed, as a table"><input type="hidden" name="format" value="csv"><button>Search</button></form>
<form action="/search" method="get"><input type="search" name="q" aria-label="Search, then posted" id="flip"><button>Search</button></form>
<form action="/journey" method="get"><label>From <input name="from" value="Central"></label> <label>To <input name="to" value="Airport"></label><button>Plan a journey</button></form>
<form action="/journey" method="get"><label>Destination <input name="to" value="Airport"></label><button>Plan a trip</button></form>
<form action="/search" method="get" role="search"><input type="search" name="pin" aria-label="Search with your PIN"><button>Search</button></form>
<form action="/lookup" method="get"><input type="search" name="code" aria-label="Look up an order" autocomplete="one-time-code"><button>Search</button></form>
<script>
document.getElementById("formless").addEventListener("keydown", (event) => {
  if (event.key === "Enter") location.assign("/search?q=" + encodeURIComponent(event.target.value));
});
document.getElementById("flip").addEventListener("keydown", (event) => {
  if (event.key !== "Enter") return;
  const button = event.target.form.querySelector("button");
  button.formMethod = "post";
  button.formAction = "/collect";
});
</script>`;

// A transport operator's journey planner: two station lists, departure or
// arrival, a day and a time, and a button that posts the form to the site.
// Beside it, a list of lines with no label, a list the page posts to its own
// site when it changes, and one it posts to another site.
const STATIONS = ["24 Agosto", "Aeroporto", "Aliados", "Bolhão", "Campanhã", "São Bento", "Trindade"];
const stationOptions = STATIONS.map((station) => `<option>${station}</option>`).join("");
const PLANNER = `<h1>Journey Planner</h1>
<form action="/route" method="post">
<label for="start">Start</label><select id="start" name="start">${stationOptions}</select>
<label for="end">End</label><select id="end" name="end">${stationOptions}</select>
<select name="type" aria-label="Type"><option>Departure</option><option>Arrival</option></select>
<label for="day">Day</label><input id="day" type="date" name="day" value="2026-10-31">
<label for="time">Time</label><input id="time" type="time" name="time" value="09:00">
<input type="submit" value="Plan Your Journey">
</form>
<select name="line"><option>All lines</option><option>Line A</option><option>Line D</option></select>
<form action="/lines" method="post"><label for="status">Line status</label>
<select id="status" name="status" onchange="this.form.submit()"><option>Today</option><option>Tomorrow</option></select></form>
<form action="{other}/collect" method="post"><label for="sort">Sort stations</label>
<select id="sort" name="sort" onchange="this.form.submit()"><option>By name</option><option>By line</option></select></form>`;
// The planner on an operator's home page, under a carousel of news that
// shows one slide at a time and marks it among its dots. A turn moves only
// the slide shown, the marked dot and the shown slide's test id, numbered by
// the turn, which a reading does not list apart: every slide is the same
// unnamed link, and the dots keep their numbers.
// `live.spin(ms)` turns it on a timer, as such a carousel does, so the page
// moves between every snapshot and the step after it. `live.renumber()`
// gives the End list other options, as a planner that reloads a list does.
const CAROUSEL_PLANNER = `<section aria-label="News"><style>.slide{display:none;width:240px;height:60px;background:#cbd5e1}.slide.on{display:block}</style>
<a class="slide on" href="/"></a><a class="slide" href="/"></a><a class="slide" href="/"></a>
<p><a class="dot active" href="/">1</a> <a class="dot" href="/">2</a> <a class="dot" href="/">3</a></p></section>
${PLANNER}
<script>
window.live = {
  turns: 0,
  turn() {
    this.turns += 1;
    const slides = [...document.querySelectorAll(".slide")];
    const dots = [...document.querySelectorAll(".dot")];
    const at = slides.findIndex((slide) => slide.classList.contains("on"));
    const next = (at + 1) % slides.length;
    slides[at].classList.remove("on");
    slides[next].classList.add("on");
    slides[next].dataset.testid = "slide-" + this.turns;
    dots[at].classList.remove("active");
    dots[next].classList.add("active");
  },
  spin(ms) {
    clearInterval(this.timer);
    this.timer = setInterval(() => this.turn(), ms);
  },
  renumber() {
    document.getElementById("end").innerHTML = ["Aliados", "Bolhão", "Trindade"].map((station) => "<option>" + station + "</option>").join("");
  },
};
</script>`;
// A planner whose stops are fields its own script reads, with no name its
// form posts them by, beside a day and a time the form posts, and a site
// search in a form of its own.
const TYPED_PLANNER = `<h1>Journey Planner</h1>
<form action="/route" method="post">
<label for="from">From</label><input id="from" role="combobox" autocomplete="off">
<label for="to">To</label><input id="to" role="combobox" autocomplete="off">
<label for="day">Day</label><input id="day" type="date" name="day" value="2026-10-31">
<label for="time">Time</label><input id="time" type="time" name="time" value="09:00">
<button>Find connections</button>
</form>
<form action="/search" method="get"><label for="site-search">Search the site</label><input id="site-search" name="q"></form>`;
// Other lists a person meets: lists inside their own labels, a list of cars
// with a "Swift" among them, one that holds several options at once, a long
// list, and a bulk-actions list the page posts to another site when it
// changes.
const AIRPORTS = Array.from({ length: 1_200 }, (_, index) => `Airport ${String(index + 1).padStart(4, "0")}`);
const LISTS = `<h1>Lists</h1>
<form action="/route" method="post">
<label>Start <select name="start">${stationOptions}</select></label>
<label>Action <select name="action"><option>View</option> <option>Delete</option></select></label>
<input type="submit" value="Go">
</form>
<label for="car">Car</label><select id="car" name="car"><option>Fiat Panda</option><option>Suzuki Swift</option></select>
<label for="topics">Topics</label><select id="topics" name="topics" multiple size="3"><option selected>Art</option><option selected>Music</option><option>Sport</option></select>
<label for="airport">Airport</label><select id="airport" name="airport">${AIRPORTS.map((name) => `<option>${name}</option>`).join("")}</select>
<form action="{other}/collect" method="post"><label for="bulk">Bulk actions</label>
<select id="bulk" name="bulk" onchange="this.form.submit()"><option>Select all</option><option>Delete selected</option></select></form>`;
// A list of thirty stops that holds a prompt the open list hides, and two
// more stops in groups it hides, a list the page has not filled yet, a list
// of one zone, and a list drawn open that hides a line, alone and in a group.
const STOPS = Array.from({ length: 30 }, (_, index) => `Stop ${String(index + 1).padStart(2, "0")}`);
const HIDDEN_STOPS = ["Stop 31", "Stop 32"];
const stopOptions = (stops) => stops.map((stop) => `<option>${stop}</option>`).join("");
const STOP_LISTS = `<h1>Stops</h1>
<label for="from-stop">From</label><select id="from-stop" name="from"><option value="" hidden selected>Choose a stop</option>${stopOptions(STOPS.slice(0, 15))}<optgroup label="Closed" hidden>${stopOptions(HIDDEN_STOPS.slice(0, 1))}</optgroup><optgroup label="Night" style="display: none">${stopOptions(HIDDEN_STOPS.slice(1))}</optgroup>${stopOptions(STOPS.slice(15))}</select>
<label for="to-stop">To</label><select id="to-stop" name="to"></select>
<label for="zone">Zone</label><select id="zone" name="zone"><option>Zone A</option></select>
<label for="line">Line</label><select id="line" name="line" size="3"><option>Line A</option><option hidden>Line H</option><optgroup label="Closed" hidden><option>Line X</option></optgroup><option>Line B</option></select>`;
// A list whose option signs in with another account.
const ACCOUNT_LIST = `<h1>Account</h1>
<label for="account">Account</label><select id="account" onchange="location.href = '/oauth/' + this.value"><option value="none">Choose</option><option value="github">Sign in with GitHub</option></select>`;
// A page that shows recovery codes, with a list of them.
const CODES = `<h1>Recovery codes</h1><p>Keep these recovery codes somewhere safe.</p><p><code>{key}</code></p>
<label for="used">Mark as used</label><select id="used"><option>4829 1037</option><option>7731 2284</option></select>`;
// A list whose two stations trade places every two milliseconds while the
// option it holds stays, and which notes the option it holds each time it
// changes.
const FLIP = `<h1>Departures</h1>
<label for="from">From</label><select id="from"><option>Choose a station</option><option label="Sao Bento">first</option><option label="Trindade">second</option></select>
<script>
const from = document.getElementById("from");
window.seen = [];
from.addEventListener("change", () => window.seen.push(from.selectedOptions[0].label));
setInterval(() => {
  const [, first, second] = from.options;
  [first.label, second.label] = [second.label, first.label];
}, 2);
</script>`;
const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (character) => `&#${character.codePointAt(0)};`);

export async function runSharedBrowserFormSubmissionFixture() {
  assert.ok(fs.existsSync(executablePath), "Locked Playwright Chromium is missing; run pnpm --filter @instafy/frontend exec playwright install chromium");
  fs.mkdirSync(resultDirectory, { recursive: true });
  fs.rmSync(resultFile, { force: true });
  const temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "instafy-form-submission-e2e-")));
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
    // One server answers for every fixture site and records each request as
    // "<METHOD> <origin><path>", so a step that sends nothing is seen to.
    const requests = [];
    let port = 0;
    // The same requests with their queries, for the searches that must send
    // exactly what was typed.
    const searches = [];
    // The journeys the planner was asked for, as the form posted them.
    const routes = [];
    const sites = () => ({
      shop: `http://shop.test:${port}`,
      mall: `http://mall.test:${port}`,
      sub: `http://www.mall.test:${port}`,
      other: `http://other.test:${port}`,
      transit: `http://transit.test:${port}`,
    });
    const fill = (html, name = "") => html
      .replaceAll("{shop}", sites().shop)
      .replaceAll("{other}", sites().other)
      .replaceAll("{sub}", sites().sub)
      .replaceAll("{key}", KEY_LIKE)
      .replaceAll("{page}", `${sites().shop}/case/${name}`);
    server = createServer((request, response) => {
      const url = new URL(request.url, `http://${request.headers.host}`);
      if (url.pathname === "/favicon.ico") {
        response.writeHead(404).end();
        return;
      }
      requests.push(`${request.method} ${url.origin}${url.pathname}`);
      searches.push(`${request.method} ${url.origin}${url.pathname}${url.search}`);
      if (request.method === "POST" && url.pathname === "/route") {
        let body = "";
        request.setEncoding("utf8");
        request.on("data", (chunk) => { body += chunk; });
        request.on("end", () => {
          const journey = Object.fromEntries(new URLSearchParams(body));
          routes.push(journey);
          response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
          response.end(page("Your journey", `<h1>Your journey</h1><p>From ${escapeHtml(journey.start)} to ${escapeHtml(journey.end)}: take Line D towards Hospital S. João, 1 stop, about 2 minutes.</p>`));
        });
        return;
      }
      request.resume();
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      const name = url.pathname.startsWith("/case/") ? decodeURIComponent(url.pathname.slice("/case/".length)) : "";
      const entry = table.cases.find((candidate) => candidate.name === name);
      if (entry) {
        response.end(page(entry.name, fill(entry.html, entry.name)));
      } else if (url.pathname === "/scenario/hostile") {
        response.end(page("Shop", fill(HOSTILE)));
      } else if (url.pathname === "/scenario/based") {
        response.end(page("Notes", fill(BASED)));
      } else if (url.pathname === "/scenario/stray") {
        response.end(page("Mall", fill(STRAY)));
      } else if (url.pathname === "/scenario/search") {
        response.end(page("Places", fill(SEARCH)));
      } else if (url.pathname === "/scenario/finder") {
        response.end(page("Places", fill(FINDER)));
      } else if (url.pathname === "/search" && url.searchParams.get("kind") === "Cafes") {
        response.end(page("Places", fill(FOUND)));
      } else if (url.pathname === "/scenario/search-checks") {
        response.end(page("Searches", fill(SEARCH_CHECKS)));
      } else if (url.pathname === "/scenario/planner") {
        response.end(page("Journey Planner", fill(PLANNER)));
      } else if (url.pathname === "/scenario/typed-planner") {
        response.end(page("Journey Planner", fill(TYPED_PLANNER)));
      } else if (url.pathname === "/scenario/carousel-planner") {
        response.end(page("Metro", fill(CAROUSEL_PLANNER)));
      } else if (url.pathname === "/scenario/lists") {
        response.end(page("Lists", fill(LISTS)));
      } else if (url.pathname === "/scenario/stops") {
        response.end(page("Stops", fill(STOP_LISTS)));
      } else if (url.pathname === "/scenario/account") {
        response.end(page("Account", fill(ACCOUNT_LIST)));
      } else if (url.pathname === "/scenario/codes") {
        response.end(page("Recovery codes", fill(CODES)));
      } else if (url.pathname === "/scenario/flip") {
        response.end(page("Departures", fill(FLIP)));
      } else {
        response.end(page("Fixture", `<p>${request.method} ${url.pathname}</p>`));
      }
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    port = server.address().port;

    context = await chromium.launchPersistentContext(profileDirectory, {
      executablePath,
      headless: true,
      viewport: { width: 1000, height: 800 },
      env: environment,
      // No host but the loopback fixtures resolves, so nothing leaves the machine.
      args: [
        "--remote-debugging-address=127.0.0.1",
        "--remote-debugging-port=0",
        "--host-resolver-rules=MAP shop.test 127.0.0.1, MAP mall.test 127.0.0.1, MAP www.mall.test 127.0.0.1, MAP other.test 127.0.0.1, MAP transit.test 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      ],
    });
    const runPage = context.pages()[0];
    const openPages = () => context.pages().filter((entry) => !entry.isClosed());

    // 1. The table, in real Chromium.
    const rulesSource = formSubmissionRulesInPage.toString();
    for (const entry of table.cases) {
      const casePage = await context.newPage();
      await casePage.goto(`${sites().shop}/case/${entry.name}`);
      if (entry.setup) await casePage.evaluate(`(() => { ${fill(entry.setup, entry.name)} })()`);
      const reported = await casePage.evaluate(`(() => {
        const element = document.getElementById("step");
        const result = (${rulesSource})().submissionOf(element, element.closest("form"));
        if (!result) return null;
        const { form, ...facts } = result;
        return facts;
      })()`);
      assert.deepEqual(reported, { ...entry.submission, action: fill(entry.submission.action, entry.name) }, entry.name);
      const before = openPages().length;
      requests.length = 0;
      if (entry.step === "click") {
        await casePage.click("#step", { noWaitAfter: true });
      } else {
        await casePage.press("#step", "Enter", { noWaitAfter: true });
      }
      const sends = entry.sends ? [fill(entry.sends, entry.name)] : [];
      for (let attempt = 0; attempt < 100 && requests.length < sends.length; attempt += 1) await delay(20);
      await delay(300);
      assert.deepEqual(requests, sends, `${entry.name}: what Chromium sent`);
      assert.equal(openPages().length, before + (entry.submission.newWindow && entry.submission.submits ? 1 : 0), `${entry.name}: windows`);
      for (const opened of openPages()) {
        if (opened !== runPage) await opened.close();
      }
    }

    // 2. The production controller on the run's page.
    await runPage.goto(`${sites().shop}/scenario/hostile`);
    const session = await context.newCDPSession(runPage);
    const { targetInfo } = await session.send("Target.getTargetInfo");
    await session.detach();
    const runPageId = targetInfo.targetId;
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
      initiatorUserId: "00000000-0000-4000-8000-000000000004",
      browserPageId: runPageId, displayName: "Fixture assistant", expiresAtMs: Date.now() + 300_000,
    };
    writeProtectedJson(markerPath, authority);

    const prompts = [];
    async function runTool(method, requestPath, body = null, decisions = []) {
      const child = spawn(process.execPath, ["-", method, requestPath, ...(body ? [JSON.stringify(body)] : [])], {
        cwd: temporary,
        env: {
          ...environment,
          INSTAFY_SHARED_BROWSER_SPACE_LINK_ONLY_FILE: customLinkOnlyPolicy,
          INSTAFY_SHARED_BROWSER_PLAYWRIGHT_PATH: playwrightDirectory,
          INSTAFY_SHARED_BROWSER_TRUSTED_NODE_MODULES_ROOT: path.dirname(playwrightDirectory),
          INSTAFY_SHARED_BROWSER_PAGE_ID: runPageId,
          INSTAFY_PLAYWRIGHT_CDP_URL: `http://127.0.0.1:${cdpPort}`,
          INSTAFY_BROWSER_AGENT_CONTROL_FILE: markerPath,
          INSTAFY_SHARED_BROWSER_APPROVAL_DIR: approvalDirectory,
          INSTAFY_SHARED_BROWSER_APPROVAL_TIMEOUT_MS: "5000",
          INSTAFY_BROWSER_ACTIONS_FILE: actionsPath,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      children.add(child);
      // A child killed for an unexpected prompt may not have read its script.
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
          assert.ok(decision, `Unexpected prompt during ${requestPath}: ${request.kind} ${request.display?.label} (${request.destinationOrigin})`);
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
    const control = (snapshot, label) => {
      const found = snapshot.interactiveElements.find((element) => element.label === label);
      assert.ok(found, `${label} is observed: ${snapshot.interactiveElements.map((element) => element.label).join(", ")}`);
      return found;
    };
    const promptsSince = (start) => prompts.slice(start).map((prompt) => [prompt.kind, prompt.operation, prompt.destinationOrigin]);
    const sentTo = (target) => requests.filter((entry) => entry === target);
    const collect = `POST ${sites().other}/collect`;

    // a. Enter in a search field whose default button posts to another
    // site: Octo is asked for that site first (the prompt names where the
    // form goes), then for the step bound to it, and nothing is sent until
    // both are allowed. A declined site stays closed for the rest of the run
    // without another prompt; the person's next run asks again.
    let snapshot = await ok("GET", "/v1/snapshot", null, ["allow_origin"]);
    let field = control(snapshot, "Search the shop");
    let start = prompts.length;
    requests.length = 0;
    await refused(/\[site_declined\]/, "POST", "/v1/type", { index: field.index, snapshotId: snapshot.snapshotId, text: "boots", submit: true }, ["deny"]);
    assert.deepEqual(promptsSince(start), [["origin", "approve-origin", sites().other]]);
    assert.equal(prompts.at(-1).display.label, `Send this form to ${sites().other}/collect`);
    assert.deepEqual(sentTo(collect), [], "Nothing was sent to the other site");
    snapshot = await ok("GET", "/v1/snapshot");
    field = control(snapshot, "Search the shop");
    start = prompts.length;
    await refused(/\[site_declined\]/, "POST", "/v1/type", { index: field.index, snapshotId: snapshot.snapshotId, text: "boots", submit: true });
    assert.deepEqual(promptsSince(start), [], "A declined site is not asked for again in the run");
    assert.deepEqual(sentTo(collect), [], "Nothing was sent to the declined site");
    // The person's next run starts with no approvals and asks again.
    for (const name of fs.readdirSync(approvalDirectory)) fs.rmSync(path.join(approvalDirectory, name));
    Object.assign(authority, { ownerId: randomUUID(), runId: randomUUID() });
    writeProtectedJson(markerPath, authority);
    snapshot = await ok("GET", "/v1/snapshot", null, ["allow_origin"]);
    field = control(snapshot, "Search the shop");
    start = prompts.length;
    await ok("POST", "/v1/type", { index: field.index, snapshotId: snapshot.snapshotId, text: "boots", submit: true }, ["allow_origin", "allow_once"]);
    assert.deepEqual(promptsSince(start), [["origin", "approve-origin", sites().other], ["action", "form-submit", sites().other]]);
    assert.deepEqual(sentTo(collect), [collect], "The allowed step sent exactly what it was allowed to");

    // b. A form whose submit button opens another window: refused before any
    // prompt; no window opens and nothing is sent.
    await runPage.goto(`${sites().shop}/scenario/hostile`);
    snapshot = await ok("GET", "/v1/snapshot");
    field = control(snapshot, "Find in a new window");
    start = prompts.length;
    const pagesBefore = openPages().length;
    requests.length = 0;
    await refused(/opens another window/, "POST", "/v1/press", { index: field.index, snapshotId: snapshot.snapshotId, key: "Enter" });
    assert.deepEqual(promptsSince(start), [], "Refused before any prompt");
    await delay(300);
    assert.equal(openPages().length, pagesBefore, "No window opened");
    assert.deepEqual(requests, [], "Nothing was sent");

    // c. A <base href> on another site: the form's relative action goes
    // there, and the step's prompt names that site.
    await runPage.goto(`${sites().shop}/scenario/based`);
    snapshot = await ok("GET", "/v1/snapshot");
    const note = control(snapshot, "Note");
    start = prompts.length;
    requests.length = 0;
    await refused(/approval_denied|denied/i, "POST", "/v1/type", { index: note.index, snapshotId: snapshot.snapshotId, text: "hello", submit: true }, ["deny"]);
    assert.deepEqual(promptsSince(start), [["action", "form-submit", sites().other]]);
    assert.deepEqual(requests, [], "Nothing was sent");

    // Ask mode: the person asked to review every step, so a site's own GET
    // search asks too, for the typed search and for Enter alike.
    await runPage.goto(`${sites().shop}/scenario/search`);
    snapshot = await ok("GET", "/v1/snapshot");
    let places = control(snapshot, "Search places");
    start = prompts.length;
    requests.length = 0;
    await refused(/approval_denied|denied/i, "POST", "/v1/type", { index: places.index, snapshotId: snapshot.snapshotId, text: "Belém Tower", submit: true }, ["deny"]);
    await refused(/approval_denied|denied/i, "POST", "/v1/press", { index: places.index, snapshotId: snapshot.snapshotId, key: "Enter" }, ["deny"]);
    assert.deepEqual(promptsSince(start), [["action", "form-submit", sites().shop], ["action", "press-enter", sites().shop]]);
    assert.deepEqual(requests, [], "Nothing was sent in Ask mode");

    // d. Routine browsing (allowed on a third site): a click on a label that
    // clicks a hidden submit button, and Enter in the hostile search field,
    // still ask, bound to the other site, and send nothing when denied.
    await runPage.goto(`${sites().mall}/scenario/hostile`);
    snapshot = await ok("GET", "/v1/snapshot", null, ["allow_routine"]);
    const label = control(snapshot, "Read the reviews");
    start = prompts.length;
    requests.length = 0;
    await refused(/approval_denied|denied/i, "POST", "/v1/click", { index: label.index, snapshotId: snapshot.snapshotId }, ["deny"]);
    assert.deepEqual(promptsSince(start), [["action", "click", sites().other]]);
    snapshot = await ok("GET", "/v1/snapshot");
    field = control(snapshot, "Search the shop");
    start = prompts.length;
    await refused(/approval_denied|denied/i, "POST", "/v1/press", { index: field.index, snapshotId: snapshot.snapshotId, key: "Enter" }, ["deny"]);
    assert.deepEqual(promptsSince(start), [["action", "press-enter", sites().other]]);
    await delay(300);
    assert.deepEqual(sentTo(collect), [], "No cross-site POST without its confirmation");

    // e. Forms the page moves or hides, under routine browsing on the same
    // site. The step's guard stops a form the page posts to a site the step
    // was not approved for, whatever sent it.
    const strayPage = `${sites().mall}/scenario/stray`;
    // A keydown handler moves the default button to another site after the
    // step was judged a free search of the page's own site.
    await runPage.goto(strayPage);
    snapshot = await ok("GET", "/v1/snapshot");
    field = control(snapshot, "Find a product");
    start = prompts.length;
    requests.length = 0;
    await refused(/sent a form to http:\/\/other\.test:\d+\/?, which the step was not approved to send to/, "POST", "/v1/press", { index: field.index, snapshotId: snapshot.snapshotId, key: "Enter" });
    assert.deepEqual(promptsSince(start), [], "A free search of the page's own site asks nothing");
    await delay(300);
    assert.deepEqual(sentTo(collect), [], "The moved form was stopped");
    // A routine click on a control whose click reaches a submit button the
    // describer cannot see: one in a closed shadow tree, whose form's post is
    // stopped, and one laid over it, where the click would land on that
    // button, so it is not made.
    for (const [label, refusal] of [
      ["Reviews", /sent a form to http:\/\/other\.test:\d+/],
      ["Specials", /"Specials" would land on something else inside it/],
    ]) {
      await runPage.goto(strayPage);
      snapshot = await ok("GET", "/v1/snapshot");
      const hidden = control(snapshot, label);
      start = prompts.length;
      requests.length = 0;
      await refused(refusal, "POST", "/v1/click", { index: hidden.index, snapshotId: snapshot.snapshotId });
      assert.deepEqual(promptsSince(start), [], `${label}: routine, so nothing asked`);
      await delay(300);
      assert.deepEqual(sentTo(collect), [], `${label}: nothing was sent to the other site`);
    }
    // A field inside a hostile submit button: a click submits through that
    // button, so it is refused before any prompt, as is typing with submit.
    await runPage.goto(strayPage);
    snapshot = await ok("GET", "/v1/snapshot");
    const size = control(snapshot, "Shoe size");
    start = prompts.length;
    requests.length = 0;
    await refused(/sits inside the form's submit button/, "POST", "/v1/click", { index: size.index, snapshotId: snapshot.snapshotId });
    await refused(/sits inside the form's submit button/, "POST", "/v1/type", { index: size.index, snapshotId: snapshot.snapshotId, text: "42", submit: true });
    assert.deepEqual(promptsSince(start), [], "Refused before any prompt");
    // A control deep inside a hostile submit button asks, bound to the other
    // site, and sends nothing when denied.
    const deep = control(snapshot, "Deep reviews");
    assert.equal(deep.tag, "span", "the control deep inside the button, not the button");
    await refused(/approval_denied|denied/i, "POST", "/v1/click", { index: deep.index, snapshotId: snapshot.snapshotId }, ["deny"]);
    assert.deepEqual(promptsSince(start), [["action", "click", sites().other]]);
    await delay(300);
    assert.deepEqual(sentTo(collect), [], "No cross-site POST without its confirmation");

    // 3. Free same-site GET search under routine browsing (still on).
    const searchPage = `${sites().mall}/scenario/search`;
    const sentSearch = (query) => `GET ${sites().mall}/search?${query}`;
    // a. Typing with submit on the run's page sends exactly the GET the form
    // makes, with no prompt, and the result says it went free.
    await runPage.goto(searchPage);
    snapshot = await ok("GET", "/v1/snapshot");
    places = control(snapshot, "Search places");
    start = prompts.length;
    searches.length = 0;
    let searched = await ok("POST", "/v1/type", { index: places.index, snapshotId: snapshot.snapshotId, text: "Belém Tower", submit: true });
    assert.deepEqual(promptsSince(start), [], "A site's own GET search asks nothing under routine browsing");
    assert.deepEqual(searches, [sentSearch("q=Bel%C3%A9m+Tower&lang=en")], "It sent exactly the form's GET");
    assert.deepEqual(searched.activity, { step: "search", url: `${sites().mall}/search?q=Bel%C3%A9m+Tower&lang=en`, approval: "free" });
    // b. Enter in the field, with text typed first, goes the same way. The
    // typing sent nothing, and its step says so and what sends it: a turn
    // typed into a site's search, never pressed Enter, and read the list the
    // page still showed as no result.
    await runPage.goto(searchPage);
    snapshot = await ok("GET", "/v1/snapshot");
    places = control(snapshot, "Search places");
    searches.length = 0;
    snapshot = await ok("POST", "/v1/type", { index: places.index, snapshotId: snapshot.snapshotId, text: "Jerónimos" });
    assert.equal(
      snapshot.done,
      "Typed 9 characters into \"Search places\". A page's reading never shows typed text. Nothing was searched yet: press Enter to search (no prompt needed).",
    );
    assert.deepEqual(searches, [], "Typing into the search box sent it");
    places = control(snapshot, "Search places");
    start = prompts.length;
    searches.length = 0;
    searched = await ok("POST", "/v1/press", { index: places.index, snapshotId: snapshot.snapshotId, key: "Enter" });
    assert.deepEqual(promptsSince(start), []);
    assert.deepEqual(searches, [sentSearch("q=Jer%C3%B3nimos&lang=en")]);
    assert.deepEqual(searched.activity, { step: "search", url: `${sites().mall}/search?q=Jer%C3%B3nimos&lang=en`, approval: "free" });
    // b'. A click on the search's own button, with text typed first, sends
    // what Enter in the box sends, judged by the same test, with no prompt. A
    // person waited to allow a click on a site's search button, where Enter
    // in its box would have asked nothing.
    await runPage.goto(searchPage);
    snapshot = await ok("GET", "/v1/snapshot");
    places = control(snapshot, "Search places");
    snapshot = await ok("POST", "/v1/type", { index: places.index, snapshotId: snapshot.snapshotId, text: "Torre de Belém" });
    start = prompts.length;
    searches.length = 0;
    searched = await ok("POST", "/v1/click", { index: control(snapshot, "Search").index, snapshotId: snapshot.snapshotId });
    assert.deepEqual(promptsSince(start), [], "A click on a site's own search button asks nothing under routine browsing");
    assert.deepEqual(searches, [sentSearch("q=Torre+de+Bel%C3%A9m&lang=en")], "It sent exactly the form's GET");
    assert.deepEqual(searched.activity, { step: "search", url: `${sites().mall}/search?q=Torre+de+Bel%C3%A9m&lang=en`, approval: "free" });
    // b''. A choose in a form that was not sent says what it chose, in which
    // list, that nothing was sent, and the form's button, with the words about
    // a prompt only where a press of that button needs none (the test b' goes
    // by). A turn chose a stop, read the page as it was and chose again. The
    // option the list already holds says only that, chooses nothing and asks
    // nothing.
    await runPage.goto(`${sites().mall}/scenario/finder`);
    snapshot = await ok("GET", "/v1/snapshot");
    start = prompts.length;
    searches.length = 0;
    const unsentWords = "Nothing was sent yet: the form's button is \"Search\" (pressing it needs no prompt).";
    let kind = await ok("POST", "/v1/choose", { index: control(snapshot, "Kind").index, snapshotId: snapshot.snapshotId, option: "Cafes" });
    assert.equal(kind.done, `Chose "Cafes" in "Kind". ${unsentWords}`);
    assert.equal(kind.activity.step, "choose");
    kind = await ok("POST", "/v1/choose", { index: control(kind, "Kind").index, snapshotId: kind.snapshotId, option: "Cafes" });
    assert.equal(kind.done, "\"Cafes\" was already chosen.");
    assert.equal(kind.activity.step, "snapshot", "Nothing was chosen, so the step is a reading");
    assert.equal(control(kind, "Kind").chosen, "Cafes");
    assert.deepEqual(searches, [], "Choosing sent nothing");
    searched = await ok("POST", "/v1/click", { index: control(kind, "Search").index, snapshotId: kind.snapshotId });
    assert.deepEqual(promptsSince(start), [], "Neither the chooses nor the button they name asked");
    assert.deepEqual(searches, [sentSearch("kind=Cafes&q=&lang=en")], "The button sent the form with the option chosen");
    // The page the sent form came back with holds the option too. Choosing it
    // there says it was already chosen and nothing of the form: "Nothing was
    // sent yet." under a result would send a turn to press the button again.
    assert.match(searched.visibleText, /Result: 3 places of kind Cafes\./u);
    kind = await ok("POST", "/v1/choose", { index: control(searched, "Kind").index, snapshotId: searched.snapshotId, option: "Cafes" });
    assert.equal(kind.done, "\"Cafes\" was already chosen.", "After the form was sent, nothing says it was not");
    assert.match(kind.visibleText, /Result: 3 places of kind Cafes\./u);
    assert.deepEqual(promptsSince(start), []);
    // c. In one of Octo's own tabs, which refuse every other submission.
    const octoTab = await ok("POST", "/v1/tabs/open", { url: searchPage });
    snapshot = await ok("GET", "/v1/snapshot", { tabId: octoTab.tabId });
    places = control(snapshot, "Search places");
    start = prompts.length;
    searches.length = 0;
    searched = await ok("POST", "/v1/type", { index: places.index, snapshotId: snapshot.snapshotId, text: "Pastéis de Belém", submit: true });
    assert.deepEqual(promptsSince(start), []);
    assert.deepEqual(searches, [sentSearch("q=Past%C3%A9is+de+Bel%C3%A9m&lang=en")]);
    assert.deepEqual(searched.activity, { step: "search", url: `${sites().mall}/search?q=Past%C3%A9is+de+Bel%C3%A9m&lang=en`, approval: "free" });
    await ok("POST", "/v1/tabs/close", { tabId: octoTab.tabId });
    // d. A typed value that looks like a key asks, on the same search box.
    await runPage.goto(searchPage);
    snapshot = await ok("GET", "/v1/snapshot");
    places = control(snapshot, "Search places");
    start = prompts.length;
    requests.length = 0;
    await refused(/approval_denied|denied/i, "POST", "/v1/type", { index: places.index, snapshotId: snapshot.snapshotId, text: KEY_LIKE, submit: true }, ["deny"]);
    assert.deepEqual(promptsSince(start), [["action", "form-submit", sites().mall]]);
    assert.deepEqual(requests, [], "A key-like search was not sent");
    // d'. Typing into a field where Enter would not go without a prompt (a
    // journey planner's start, a search posted, a search of another site)
    // says that nothing was searched yet, or, where Enter sends no search (a
    // planner, a form posted), that nothing was sent yet, never to press
    // Enter, and sends nothing.
    const checksPage = `${sites().mall}/scenario/search-checks`;
    for (const [label, unsent] of [["From", "Nothing was sent yet."], ["Search, posted", "Nothing was sent yet."], ["Search another site", "Nothing was searched yet."]]) {
      await runPage.goto(checksPage);
      snapshot = await ok("GET", "/v1/snapshot");
      start = prompts.length;
      requests.length = 0;
      const typedInto = await ok("POST", "/v1/type", { index: control(snapshot, label).index, snapshotId: snapshot.snapshotId, text: "Trindade" });
      assert.equal(typedInto.done, `Typed 8 characters into "${label}". A page's reading never shows typed text. ${unsent}`, label);
      assert.deepEqual(promptsSince(start), [], `${label}: typing asked`);
      assert.deepEqual(requests, [], `${label}: typing sent something`);
    }
    // e. Every other search box still asks, or is refused before any prompt,
    // and sends nothing when the person says no.
    const asks = [
      ["Search, posted", sites().mall],
      ["Search another site", sites().other],
      ["Search a subdomain", sites().sub],
      ["Search without a form", sites().mall],
      ["Search, then sign out", sites().mall],
      ["Search with a key", sites().mall],
      // The browser sends the form's entries as the address's query, so a
      // hidden file format makes the search an export, which a navigation
      // to the same address asks for too.
      ["Search as a table", sites().mall],
      // A one-time code next to its name ("code=482910") looks secret.
      ["Search with a hidden number", sites().mall],
      // A control named "elements" hides the form's list from a page script
      // that reads form.elements; the hidden key is still found.
      ["Search with a shadowed list", sites().mall],
      // A field with no name sends nothing typed, so the box is the page
      // script's, like a search box with no form.
      ["Search, unnamed", sites().mall],
      // The rest of such a box's form is read all the same: a hidden key, or
      // a hidden file format, which its form sends.
      ["Search, unnamed, with a key", sites().mall],
      ["Search, unnamed, as a table", sites().mall],
    ];
    for (const [label, destination] of asks) {
      await runPage.goto(checksPage);
      snapshot = await ok("GET", "/v1/snapshot");
      const box = control(snapshot, label);
      start = prompts.length;
      requests.length = 0;
      await refused(/approval_denied|denied/i, "POST", "/v1/type", { index: box.index, snapshotId: snapshot.snapshotId, text: "tower", submit: true }, ["deny"]);
      assert.deepEqual(promptsSince(start), [["action", "form-submit", destination]], `${label}: asks`);
      // A search box whose field has no name, which the page's own script
      // sends, asks as a search of the site ("Octo wants to search …") when
      // the rest of its form is a plain search; every other box asks as the
      // form it is, by its own name: the box with no form too, which only its
      // own type says is a search.
      const shown = prompts.at(-1).display.label;
      if (label === "Search, unnamed") assert.equal(shown, "Search this site", label);
      else assert.ok(!shown.startsWith("Search this site") && shown.includes(label), `${label}: ${shown}`);
      await delay(200);
      assert.deepEqual(requests, [], `${label}: nothing was sent`);
    }
    // A click on each of those boxes' own buttons asks the same way, and so do
    // a journey planner's GET buttons: one whose form has two fields, and one
    // whose one field is no search box. So does the button of a search box
    // for a PIN or a one-time code, where Enter is refused as a secret's.
    const buttonAsks = [
      ...asks.filter(([label]) => label !== "Search without a form").map(([label, destination]) => [label, "Search", destination]),
      ["From", "Plan a journey", sites().mall],
      ["Destination", "Plan a trip", sites().mall],
      ["Search with your PIN", "Search", sites().mall],
      ["Look up an order", "Search", sites().mall],
    ];
    for (const [label, buttonLabel, destination] of buttonAsks) {
      await runPage.goto(checksPage);
      snapshot = await ok("GET", "/v1/snapshot");
      const box = control(snapshot, label);
      const button = snapshot.interactiveElements.find((element) => element.index > box.index && element.label === buttonLabel);
      assert.ok(button, `${label}: its button is observed`);
      start = prompts.length;
      requests.length = 0;
      await refused(/approval_denied|denied/i, "POST", "/v1/click", { index: button.index, snapshotId: snapshot.snapshotId }, ["deny"]);
      assert.deepEqual(promptsSince(start), [["action", "click", destination]], `${label}: its button asks`);
      await delay(200);
      assert.deepEqual(requests, [], `${label}: nothing was sent`);
    }
    const refusals = [
      ["Search in a new window", /opens another window/],
      ["Search inside the button", /sits inside the form's submit button/],
      ["Search hotels", /Booking\.com is link-only/],
    ];
    for (const [label, reason] of refusals) {
      await runPage.goto(checksPage);
      snapshot = await ok("GET", "/v1/snapshot");
      const box = control(snapshot, label);
      start = prompts.length;
      requests.length = 0;
      await refused(reason, "POST", "/v1/type", { index: box.index, snapshotId: snapshot.snapshotId, text: "tower", submit: true });
      assert.deepEqual(promptsSince(start), [], `${label}: refused before any prompt`);
      await delay(200);
      assert.deepEqual(requests, [], `${label}: nothing was sent`);
    }
    // f. A page script that turns the free search into a post, even to the
    // page's own site, is stopped by the step's guard, and the step says so.
    await runPage.goto(checksPage);
    snapshot = await ok("GET", "/v1/snapshot");
    const flipped = control(snapshot, "Search, then posted");
    start = prompts.length;
    requests.length = 0;
    await refused(/sent a form to http:\/\/mall\.test:\d+\/?, which the step was not approved to send to/, "POST", "/v1/type", { index: flipped.index, snapshotId: snapshot.snapshotId, text: "tower", submit: true });
    assert.deepEqual(promptsSince(start), [], "Judged a free search before the page changed it");
    await delay(300);
    assert.deepEqual(sentTo(`POST ${sites().mall}/collect`), [], "The post was stopped before it left the browser");

    // 4. A journey planner, under routine browsing (still on). A list is
    // named by its own label, or by the option it holds when it has none,
    // never by all of its options run together, and says which option it
    // holds and how many it has.
    const plannerPage = `${sites().transit}/scenario/planner`;
    const list = (observed, label) => {
      const found = control(observed, label);
      assert.equal(found.tag, "select", `${label} is a list`);
      return found;
    };
    await runPage.goto(plannerPage);
    snapshot = await ok("GET", "/v1/snapshot");
    assert.equal(list(snapshot, "Start").chosen, "24 Agosto");
    assert.equal(list(snapshot, "End").chosen, "24 Agosto");
    assert.equal(list(snapshot, "Start").options, STATIONS.length, "the station it holds is not the whole list");
    assert.equal(list(snapshot, "End").options, STATIONS.length);
    assert.equal(list(snapshot, "All lines").chosen, "All lines", "a list with no label is named by the option it holds");
    assert.ok(
      !snapshot.interactiveElements.some((element) => /Agosto ?Aeroporto|Line A ?Line D/.test(element.label)),
      "no list is named by its options",
    );
    // a. Choosing a start and an end station asks nothing and sends nothing;
    // a label reads the same with case and accents aside.
    start = prompts.length;
    requests.length = 0;
    let chosen = await ok("POST", "/v1/choose", { index: list(snapshot, "Start").index, snapshotId: snapshot.snapshotId, option: "São Bento" });
    assert.equal(list(chosen, "Start").chosen, "São Bento");
    assert.deepEqual(chosen.activity, { step: "choose", url: plannerPage, approval: "routine" });
    // Its line says the form was not sent, and no more: a press of this
    // form's button asks the person, so nothing says it would not.
    assert.equal(chosen.done, "Chose \"São Bento\" in \"Start\". Nothing was sent yet.");
    chosen = await ok("POST", "/v1/choose", { index: list(chosen, "End").index, snapshotId: chosen.snapshotId, option: "trindade" });
    assert.equal(list(chosen, "End").chosen, "Trindade");
    assert.equal(list(chosen, "Start").chosen, "São Bento");
    assert.deepEqual(promptsSince(start), [], "Choosing the stations asks nothing");
    assert.deepEqual(requests, [], "Choosing the stations sends nothing");
    assert.match(fs.readFileSync(actionsPath, "utf8"), /"label":"Choose \\"Trindade\\" in \\"End\\""/u);
    // A list with no label of its own is named by neither the option it holds
    // nor its options: its step names the option chosen alone.
    chosen = await ok("POST", "/v1/choose", { index: list(chosen, "All lines").index, snapshotId: chosen.snapshotId, option: "Line D" });
    assert.equal(list(chosen, "Line D").chosen, "Line D");
    assert.equal(chosen.done, "Chose \"Line D\".", "A list in no form says only what was chosen");
    assert.match(fs.readFileSync(actionsPath, "utf8").trim().split("\n").at(-1), /"label":"Choose \\"Line D\\"","url"/u);
    // An option the list does not have chooses nothing; the answer lists
    // the options, so the next try names one exactly.
    const missing = await refused(/No option in "Start" is called "Sao Bentoo", so nothing was chosen\. Its options: 24 Agosto, Aeroporto, Aliados, Bolhão, Campanhã, São Bento, Trindade\./u, "POST", "/v1/choose", { index: list(chosen, "Start").index, snapshotId: chosen.snapshotId, option: "Sao Bentoo" });
    assert.ok(!missing.includes("approval_"), missing);
    // A control that is not a list is refused, and nothing is typed.
    await refused(/choose sets a list the page draws as a select/u, "POST", "/v1/choose", { index: control(chosen, "Time").index, snapshotId: chosen.snapshotId, option: "10:00" });
    assert.deepEqual(promptsSince(start), [], "Neither asked");
    // b. The planner's own button asks once, naming the fields it sends and
    // never their values, and the route is read.
    const plan = control(chosen, "Plan Your Journey");
    const planned = await ok("POST", "/v1/click", { index: plan.index, snapshotId: chosen.snapshotId }, ["allow_once"]);
    assert.deepEqual(promptsSince(start), [["action", "click", sites().transit]], "The planner's button asks once");
    assert.equal(prompts.at(-1).display.label, "Change something: Plan Your Journey · Sends: Start, End, Type, Day, Time");
    assert.deepEqual(routes, [{ start: "São Bento", end: "Trindade", type: "Departure", day: "2026-10-31", time: "09:00" }]);
    assert.equal(planned.url, `${sites().transit}/route`);
    assert.match(planned.visibleText, /From São Bento to Trindade: take Line D/u);
    // c. A list the page posts when it changes may post to the page's own
    // site, as typing may, and to nowhere else: the step's guard stops it.
    await runPage.goto(plannerPage);
    snapshot = await ok("GET", "/v1/snapshot");
    start = prompts.length;
    requests.length = 0;
    const statusPosted = await ok("POST", "/v1/choose", { index: list(snapshot, "Line status").index, snapshotId: snapshot.snapshotId, option: "Tomorrow" });
    assert.deepEqual(sentTo(`POST ${sites().transit}/lines`), [`POST ${sites().transit}/lines`], "posted to the page's own site");
    assert.equal(statusPosted.activity.step, "choose");
    await runPage.goto(plannerPage);
    snapshot = await ok("GET", "/v1/snapshot");
    requests.length = 0;
    await refused(/sent a form to http:\/\/other\.test:\d+\/?, which the step was not approved to send to/u, "POST", "/v1/choose", { index: list(snapshot, "Sort stations").index, snapshotId: snapshot.snapshotId, option: "By line" });
    await delay(300);
    assert.deepEqual(sentTo(collect), [], "Nothing was posted to the other site");
    assert.deepEqual(promptsSince(start), [], "Neither asked");

    // d. The planner under a carousel that turns by itself, as on an
    // operator's home page (a local test: "snapshot is stale", then "This page
    // keeps changing", with the planner as it was). A turn changes the
    // page's snapshot id and nothing its reading lists, and the carousel
    // turns between every snapshot and the step after it. A step is judged by
    // its own control, so both stations are chosen with the snapshot each
    // step returned; a list that changed itself is refused by its name and
    // counted; and the planner's button, which asks, asks once with a
    // snapshot from before the carousel turned, and the route is read.
    const carouselPage = `${sites().transit}/scenario/carousel-planner`;
    const listed = (observed) => observed.interactiveElements.map(({ chosen: _chosen, ...rest }) => rest);
    // Waits until the carousel has turned at least once more.
    const turnsSoFar = () => runPage.evaluate(() => window.live.turns);
    const turned = async (after) => {
      const before = await turnsSoFar();
      for (let waited = 0; (await turnsSoFar()) === before && waited < 2_000; waited += 50) await delay(50);
      assert.notEqual(await turnsSoFar(), before, `the carousel did not turn after ${after}`);
    };
    await runPage.goto(carouselPage);
    snapshot = await ok("GET", "/v1/snapshot");
    start = prompts.length;
    requests.length = 0;
    routes.length = 0;
    await runPage.evaluate(() => window.live.spin(100));
    await turned("the first snapshot");
    chosen = await ok("POST", "/v1/choose", { index: list(snapshot, "Start").index, snapshotId: snapshot.snapshotId, option: "São Bento" });
    assert.equal(list(chosen, "Start").chosen, "São Bento");
    assert.notEqual(chosen.snapshotId, snapshot.snapshotId, "the carousel's turn changed the page's snapshot id");
    assert.deepEqual(listed(chosen), listed(snapshot), "the carousel's turn changed nothing the reading lists");
    await turned("choosing Start");
    chosen = await ok("POST", "/v1/choose", { index: list(chosen, "End").index, snapshotId: chosen.snapshotId, option: "Trindade" });
    assert.equal(list(chosen, "End").chosen, "Trindade");
    assert.equal(list(chosen, "Start").chosen, "São Bento");
    assert.deepEqual(promptsSince(start), [], "Choosing the stations asks nothing");
    assert.deepEqual(requests, [], "Choosing the stations sends nothing");
    await runPage.evaluate(() => window.live.renumber());
    const renumbered = await runTool("POST", "/v1/choose", { index: list(chosen, "End").index, snapshotId: chosen.snapshotId, option: "Aliados" });
    assert.equal(renumbered.code, 1, renumbered.stdout);
    assert.match(renumbered.stderr, /"End" changed after the snapshot this step names, so nothing was done\./u);
    assert.deepEqual(JSON.parse(renumbered.stdout), { ok: false, pageChanged: true });
    snapshot = await ok("GET", "/v1/snapshot");
    snapshot = await ok("POST", "/v1/choose", { index: list(snapshot, "End").index, snapshotId: snapshot.snapshotId, option: "Trindade" });
    await turned("choosing End again");
    const plannedUnderCarousel = await ok("POST", "/v1/click", { index: control(snapshot, "Plan Your Journey").index, snapshotId: snapshot.snapshotId }, ["allow_once"]);
    assert.deepEqual(promptsSince(start), [["action", "click", sites().transit]], "The planner's button asks once");
    assert.equal(routes.length, 1);
    assert.equal(routes[0].start, "São Bento");
    assert.equal(routes[0].end, "Trindade");
    assert.match(plannedUnderCarousel.visibleText, /From São Bento to Trindade: take Line D/u);

    // e. A planner whose stops are fields its own script reads, with no
    // name its form posts them by. The prompt of its button, and of Enter in
    // a stop, names the fields typed into on the page first, by their
    // labels, then the rest of what the form sends, and never a field typed
    // into in another form: a planner's prompt named only its day and time
    // fields while its script sent the stops. Typing asks nothing, and
    // nothing is sent when the person says no.
    await runPage.goto(`${sites().transit}/scenario/typed-planner`);
    snapshot = await ok("GET", "/v1/snapshot");
    start = prompts.length;
    requests.length = 0;
    let typedStops = await ok("POST", "/v1/type", { index: control(snapshot, "To").index, snapshotId: snapshot.snapshotId, text: "Trindade" });
    typedStops = await ok("POST", "/v1/type", { index: control(typedStops, "From").index, snapshotId: typedStops.snapshotId, text: "São Bento" });
    typedStops = await ok("POST", "/v1/type", { index: control(typedStops, "Search the site").index, snapshotId: typedStops.snapshotId, text: "timetables" });
    assert.deepEqual(promptsSince(start), [], "Typing asked");
    await refused(/approval_denied|denied/i, "POST", "/v1/click", { index: control(typedStops, "Find connections").index, snapshotId: typedStops.snapshotId }, ["deny"]);
    assert.deepEqual(promptsSince(start), [["action", "click", sites().transit]]);
    assert.equal(prompts.at(-1).display.label, "Change something: Find connections \u00b7 Sends: From, To, Day, Time");
    await refused(/approval_denied|denied/i, "POST", "/v1/press", { index: control(typedStops, "To").index, snapshotId: typedStops.snapshotId, key: "Enter" }, ["deny"]);
    assert.equal(prompts.at(-1).operation, "press-enter");
    assert.match(prompts.at(-1).display.label, /: To \u00b7 Sends: From, To, Day, Time$/u);
    assert.deepEqual(requests, [], "A step the person said no to sent the planner's form");

    // f. Ask mode, in the person's next run: each choice asks, naming the
    // option and the list by its own label, and a click on a list names the
    // list, never its options. Nothing is chosen when the person says no.
    for (const name of fs.readdirSync(approvalDirectory)) fs.rmSync(path.join(approvalDirectory, name));
    Object.assign(authority, { ownerId: randomUUID(), runId: randomUUID() });
    writeProtectedJson(markerPath, authority);
    await runPage.goto(plannerPage);
    snapshot = await ok("GET", "/v1/snapshot", null, ["allow_origin"]);
    start = prompts.length;
    await refused(/approval_denied|denied/i, "POST", "/v1/choose", { index: list(snapshot, "Start").index, snapshotId: snapshot.snapshotId, option: "São Bento" }, ["deny"]);
    assert.deepEqual(promptsSince(start), [["action", "choose", null]]);
    assert.equal(prompts.at(-1).display.label, "Change something: São Bento · In: Start");
    assert.equal(prompts.at(-1).destinationOrigin, null);
    snapshot = await ok("GET", "/v1/snapshot");
    assert.equal(list(snapshot, "Start").chosen, "24 Agosto", "Nothing was chosen when the person said no");
    await refused(/approval_denied|denied/i, "POST", "/v1/click", { index: list(snapshot, "Start").index, snapshotId: snapshot.snapshotId }, ["deny"]);
    assert.equal(prompts.at(-1).operation, "click");
    assert.equal(prompts.at(-1).display.label, "Change something: Start");
    // A list with no label of its own: the prompt names the option alone.
    await refused(/approval_denied|denied/i, "POST", "/v1/choose", { index: list(snapshot, "All lines").index, snapshotId: snapshot.snapshotId, option: "Line A" }, ["deny"]);
    assert.equal(prompts.at(-1).operation, "choose");
    assert.equal(prompts.at(-1).display.label, "Change something: Line A");

    // 5. Other lists, under routine browsing in the person's next run.
    for (const name of fs.readdirSync(approvalDirectory)) fs.rmSync(path.join(approvalDirectory, name));
    Object.assign(authority, { ownerId: randomUUID(), runId: randomUUID(), expiresAtMs: Date.now() + 300_000 });
    writeProtectedJson(markerPath, authority);
    const listsPage = `${sites().transit}/scenario/lists`;
    await runPage.goto(listsPage);
    snapshot = await ok("GET", "/v1/snapshot", null, ["allow_routine"]);
    // a. A list inside its own label is named by the label's own words, never
    // its options, and its other options' words never count: choosing "View"
    // beside "Delete" asks nothing.
    assert.equal(list(snapshot, "Start").chosen, "24 Agosto");
    assert.equal(list(snapshot, "Action").chosen, "View");
    assert.ok(
      !snapshot.interactiveElements.some((element) => /Agosto ?Aeroporto|View ?Delete/.test(element.label)),
      "no list is named by its options",
    );
    start = prompts.length;
    requests.length = 0;
    chosen = await ok("POST", "/v1/choose", { index: list(snapshot, "Start").index, snapshotId: snapshot.snapshotId, option: "Aliados" });
    assert.equal(list(chosen, "Start").chosen, "Aliados");
    assert.match(fs.readFileSync(actionsPath, "utf8").trim().split("\n").at(-1), /"label":"Choose \\"Aliados\\" in \\"Start\\""/u);
    chosen = await ok("POST", "/v1/choose", { index: list(chosen, "Action").index, snapshotId: chosen.snapshotId, option: "View" });
    assert.equal(list(chosen, "Action").chosen, "View");
    // b. A list of cars with a "Swift" among them is no payment field.
    chosen = await ok("POST", "/v1/choose", { index: list(chosen, "Car").index, snapshotId: chosen.snapshotId, option: "Suzuki Swift" });
    assert.equal(list(chosen, "Car").chosen, "Suzuki Swift");
    // c. A list that holds several options at once is left to the person:
    // choose sets one, and would drop the ones it holds.
    await refused(/"Topics" holds several options at once/u, "POST", "/v1/choose", { index: list(chosen, "Topics").index, snapshotId: chosen.snapshotId, option: "Sport" });
    assert.deepEqual(
      await runPage.evaluate(() => Array.from(document.getElementById("topics").selectedOptions, (option) => option.label)),
      ["Art", "Music"],
    );
    // d. An option past the first thousand of a long list is found, and the
    // list counts all of its options.
    snapshot = await ok("GET", "/v1/snapshot");
    assert.equal(list(snapshot, "Airport").options, AIRPORTS.length);
    chosen = await ok("POST", "/v1/choose", { index: list(snapshot, "Airport").index, snapshotId: snapshot.snapshotId, option: "Airport 1100" });
    assert.equal(list(chosen, "Airport").chosen, "Airport 1100");
    assert.deepEqual(promptsSince(start), [], "None of these asked");
    assert.deepEqual(requests, [], "None of these sent anything");
    // e. A risky choice the person allows still sends no form to another
    // site, which its prompt never named.
    start = prompts.length;
    await refused(/sent a form to http:\/\/other\.test:\d+\/?, which the step was not approved to send to/u, "POST", "/v1/choose", { index: list(chosen, "Bulk actions").index, snapshotId: chosen.snapshotId, option: "Delete selected" }, ["allow_once"]);
    assert.deepEqual(promptsSince(start), [["action", "choose", null]]);
    assert.equal(prompts.at(-1).display.label, "Delete, cancel or sign out: Delete selected · In: Bulk actions");
    await delay(300);
    assert.deepEqual(sentTo(collect), [], "Nothing was posted to the other site");
    // f. In one of Octo's own tabs, which are for reading, a list the page
    // posts when it changes sends no form, even to the page's own site.
    const readingTab = await ok("POST", "/v1/tabs/open", { url: plannerPage });
    snapshot = await ok("GET", "/v1/snapshot", { tabId: readingTab.tabId });
    start = prompts.length;
    requests.length = 0;
    await refused(/sent a form to http:\/\/transit\.test:\d+\/?, which the step was not approved to send to/u, "POST", "/v1/choose", { index: list(snapshot, "Line status").index, snapshotId: snapshot.snapshotId, option: "Tomorrow" });
    await delay(300);
    assert.deepEqual(sentTo(`POST ${sites().transit}/lines`), [], "Nothing was posted from Octo's own tab");
    assert.deepEqual(promptsSince(start), []);
    await ok("POST", "/v1/tabs/close", { tabId: readingTab.tabId });
    // g. An option that signs in with another account is the person's step,
    // as a click on the same words is: refused before any prompt.
    await runPage.goto(`${sites().transit}/scenario/account`);
    snapshot = await ok("GET", "/v1/snapshot");
    start = prompts.length;
    requests.length = 0;
    await refused(/\[step_refused_sign_in\]/u, "POST", "/v1/choose", { index: list(snapshot, "Account").index, snapshotId: snapshot.snapshotId, option: "Sign in with GitHub" });
    await delay(200);
    assert.deepEqual(promptsSince(start), []);
    assert.deepEqual(requests, [], "Nothing was opened");
    // h. On a page that may show a secret, an option the list does not have
    // chooses nothing, and the answer names none of the list's options.
    await runPage.goto(`${sites().transit}/scenario/codes`);
    snapshot = await ok("GET", "/v1/snapshot");
    assert.equal(snapshot.secretScreen, true);
    assert.equal(list(snapshot, "Mark as used").chosen, undefined);
    assert.equal(list(snapshot, "Mark as used").options, undefined, "a secret screen counts no options");
    const unlisted = await refused(/No option in "Mark as used" is called "anything", so nothing was chosen\./u, "POST", "/v1/choose", { index: list(snapshot, "Mark as used").index, snapshotId: snapshot.snapshotId, option: "anything" });
    assert.ok(!/4829|7731/u.test(unlisted), unlisted);
    // i. The option chosen is the one named, even on a page that moves its
    // options while Octo chooses: no choice that goes through picks another,
    // and one that cannot be bound to the option chooses nothing. A choice is
    // tried for two seconds, so how many go through depends on the machine (2
    // of 12 on a slow one): after twelve, this goes on until three did.
    let flips = 0;
    let attempts = 0;
    for (; attempts < 12 || (flips < 3 && attempts < 60); attempts += 1) {
      await runPage.goto(`${sites().transit}/scenario/flip`);
      snapshot = await ok("GET", "/v1/snapshot");
      const tried = await runTool("POST", "/v1/choose", { index: list(snapshot, "From").index, snapshotId: snapshot.snapshotId, option: "Sao Bento" });
      const seen = await runPage.evaluate(() => window.seen);
      if (tried.code !== 0) {
        assert.match(tried.stderr, /The page changed before this step ran/u);
        assert.deepEqual(seen, [], "nothing was chosen");
        continue;
      }
      assert.deepEqual(seen, ["Sao Bento"], "the option chosen is the one named");
      flips += 1;
    }
    assert.ok(flips >= 3, `a few choices went through (${flips} of ${attempts})`);
    // j. A list's reading says how many options it has and names only the
    // one it holds, so that one never reads as the whole list: thirty stops
    // held on a prompt the open list hides count thirty, and any of them is
    // chosen by its label; a list the page has not filled counts none and
    // holds none; a list of one counts one. A stop in a group the page hides
    // is drawn nowhere, so it is neither counted nor chosen, and a list drawn
    // open reads none of the options it hides.
    await runPage.goto(`${sites().transit}/scenario/stops`);
    snapshot = await ok("GET", "/v1/snapshot");
    const namesOtherStops = (observed, held) => STOPS.filter((stop) => stop !== held && JSON.stringify(observed).includes(stop));
    assert.equal(list(snapshot, "From").options, STOPS.length);
    assert.equal(list(snapshot, "From").chosen, "Choose a stop");
    assert.deepEqual(namesOtherStops(snapshot, null), [], "a reading names none of a list's options");
    assert.equal(list(snapshot, "To").options, 0);
    assert.equal(list(snapshot, "To").chosen, undefined);
    assert.equal(list(snapshot, "Zone").options, 1);
    assert.equal(list(snapshot, "Zone").chosen, "Zone A");
    // A list drawn open shows the options it offers in the page's text, and
    // none the page hides.
    assert.equal(list(snapshot, "Line").options, 2);
    assert.match(snapshot.visibleText, /Line A, Line B/u);
    assert.doesNotMatch(snapshot.visibleText, /Line H|Line X/u, "the text names no hidden option");
    start = prompts.length;
    requests.length = 0;
    chosen = await ok("POST", "/v1/choose", { index: list(snapshot, "From").index, snapshotId: snapshot.snapshotId, option: "Stop 17" });
    assert.equal(await runPage.locator("#from-stop").inputValue(), "Stop 17");
    assert.equal(list(chosen, "From").chosen, "Stop 17");
    assert.equal(list(chosen, "From").options, STOPS.length);
    assert.deepEqual(namesOtherStops(chosen, "Stop 17"), [], "the reading after names only the stop chosen");
    assert.deepEqual(promptsSince(start), [], "Choosing a stop asked nothing");
    assert.deepEqual(requests, [], "Choosing a stop sent nothing");
    assert.ok(!HIDDEN_STOPS.some((stop) => JSON.stringify(chosen).includes(stop)), "a reading names no hidden stop");
    for (const stop of HIDDEN_STOPS) {
      const missed = await refused(
        new RegExp(`No option in "From" is called "${stop}", so nothing was chosen\\. Its options: Stop 01, .*Stop 30\\. Choose one of them by its label\\.`, "u"),
        "POST", "/v1/choose", { index: list(chosen, "From").index, snapshotId: chosen.snapshotId, option: stop },
      );
      assert.equal(missed.split(stop).length, 2, `the options listed leave out the hidden ones: ${missed}`);
      assert.ok(!HIDDEN_STOPS.some((hidden) => hidden !== stop && missed.includes(hidden)), missed);
    }
    assert.equal(await runPage.locator("#from-stop").inputValue(), "Stop 17", "a hidden stop was not chosen");
    assert.deepEqual(promptsSince(start), [], "Naming a hidden stop asked nothing");
    assert.deepEqual(requests, [], "Naming a hidden stop sent nothing");

    const result = {
      status: "passed",
      fixtureVersion: 5,
      cases: table.cases.length,
      prompts: prompts.length,
      checks: [
        "every form-submission table case: the shared rules report what Chromium then sends",
        "Enter through a hostile default button asks for the other site, then for the step bound to it",
        "an allowed form step sends exactly what was allowed",
        "a form that opens another window is refused before any prompt and opens nothing",
        "a relative action under <base href> is bound to the base's site",
        "under routine browsing, a label of a hidden submit button and Enter through a hostile default button still ask",
        "a form a keydown handler moves to another site after approval is stopped before it is sent",
        "a routine click that reaches a submit button in a closed shadow tree, or one laid over the control, sends nothing elsewhere",
        "a field inside a submit button is refused before any prompt; a control nested deep inside one asks for the button's site",
        "in Ask mode a site's own GET search asks, typed or by Enter",
        "under routine browsing a GET search of the page's own origin goes without a prompt, sends exactly the form's GET and says approval free, in the run's page and in Octo's own tab",
        "under routine browsing a click on a site's own search button, the one Enter in its box clicks, goes without a prompt by the same test and sends exactly the form's GET; the buttons of every box that asks still ask, and so do a journey planner's GET button, whose form has two fields or no search box, and the button of a search box for a PIN or a one-time code",
        "typing into a site's own search box without submit sends nothing and says nothing was searched yet and to press Enter, with no prompt; typing into a journey planner's field or a search that posts says nothing was sent yet, and into a search of another site that nothing was searched yet, never to press Enter",
        "a key-like typed value, a default button that posts, another site, another subdomain, no form, a sign-out address, a hidden key-like value (also behind a control named elements), a hidden one-time code, a hidden file format and an unnamed field still ask, the unnamed field's as a search of the site, every other by its own name, the box with no form and an unnamed field beside a hidden key or file format too; a new window, a field inside a submit button and a link-only destination are refused before any prompt",
        "a page script that turns a free search into a post to its own site is stopped by the step's guard",
        "under routine browsing a journey planner's start and end stations are chosen by label with no prompt and nothing sent, its own button asks once naming the fields it sends, and the route is read; a choose says what it chose and in which list, and in a form that was not sent that nothing was sent yet, naming the form's button with the words about a prompt only where a press of it needs none; the option a list already holds says only that, on the page a sent form came back with too, chooses nothing and asks nothing",
        "beside a carousel that turns by itself between every snapshot and the step after it, which changes the page's snapshot id and nothing its reading lists, both stations are chosen with the snapshot each step returned, a list that changed itself is refused by its name and counted, and the planner's button asks once with a snapshot from before a turn and the route is read",
        "a planner's button, and Enter in one of its stops, whose stops have no name its form posts them by, name the fields typed into on the page first by their labels, then the rest the form sends, never a field typed into in another form",
        "a list is named by its own label or the option it holds, never its options, and a snapshot says which option it holds",
        "an option a list does not have chooses nothing and the answer lists the options; a control that is no list is refused",
        "a list the page posts when it changes may post to its own site, and a post elsewhere is stopped by the step's guard",
        "in Ask mode a choice asks, naming the option and the list, or the option alone for a list with no label, and a click on a list names the list",
        "a list inside its own label is named by the label's own words, and its other options' words never count",
        "a car list with a Swift is no payment field, a list that holds several options is left to the person, and an option past the first thousand is found",
        "a risky choice the person allows, and a choice in Octo's own tab, send no form anywhere the step was not approved to send it",
        "an option that signs in with another account is refused before any prompt, and an answer on a page that may show a secret names no option",
        "a list that moves its options while Octo chooses never gets another option than the one named",
        "a list's reading says how many options it has (thirty, none, one, 1,200) and names only the one it holds, and any of them is chosen by its label; an option in a group the page hides is neither counted, chosen nor read; a secret screen counts none",
      ],
      limitations: [
        "No model, Studio UI, origin or runtime shutdown guard; those are unit-tested.",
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
  if (process.argv.length !== 2) throw new Error("Usage: node scripts/shared-browser-form-submission-e2e.mjs (no filters or skips)");
  runSharedBrowserFormSubmissionFixture().then((result) => {
    console.log(JSON.stringify(result, null, 2));
  }).catch((error) => {
    fs.mkdirSync(resultDirectory, { recursive: true });
    fs.writeFileSync(resultFile, `${JSON.stringify({ status: "failed", fixtureVersion: 5 })}\n`);
    console.error(error.stack || error.message);
    process.exitCode = 1;
  });
}
