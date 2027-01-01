// The values on a page of options, as the compare and ranked starters draw them: a stated limit ("€600 or less")
// counts only a value the page shows, so a row whose price is unknown is listed apart ("Price unknown") and never
// under the limit; no cell is blank or a dash ("Unknown", "Not found", with why); and every value cites the page it
// was read on and the day ("checked 27 Oct on maker.example"). Runs the starters' own site.js and app.js in a vm
// against a small DOM (no browser): what a row says, and in which part of the list it is.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { NO_VALUE, UNREAD_NOTE, UNREAD_VALUE, checkValues, knownNumber, saysUnread, shownLine, unsortedNumbers } from "../src/check.mjs";

const STARTERS = new URL("../src/starters/", import.meta.url);
const SITE_JS = fs.readFileSync(new URL("site.js", STARTERS), "utf8");
const CLIENT_JS = fs.readFileSync(new URL("../client/bind-client.js", import.meta.url), "utf8");
const SITE = "https://site.example";
const STUDIO = "https://studio.example";
const APP = {
  compare: fs.readFileSync(new URL("compare/app.js", STARTERS), "utf8"),
  ranked: fs.readFileSync(new URL("ranked/app.js", STARTERS), "utf8"),
  blank: fs.readFileSync(new URL("blank/app.js", STARTERS), "utf8"),
};

// ---------- a small DOM: elements, text, ids, classes and attributes; selectors of one tag, class, id or attribute ----------

class Node {
  constructor() { this.childNodes = []; this.parentNode = null; }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  removeChild(child) {
    const at = this.childNodes.indexOf(child);
    if (at >= 0) this.childNodes.splice(at, 1);
    child.parentNode = null;
    return child;
  }
  replaceChildren(...children) {
    for (const child of [...this.childNodes]) this.removeChild(child);
    for (const child of children) this.appendChild(child);
  }
  get firstChild() { return this.childNodes[0] || null; }
  get textContent() { return this.childNodes.map((c) => c.textContent).join(""); }
  set textContent(value) {
    this.replaceChildren();
    if (value !== "") this.appendChild(new Text(String(value)));
  }
}
class Text extends Node {
  constructor(data) { super(); this.data = data; this.nodeType = 3; }
  get textContent() { return this.data; }
}
class Element extends Node {
  constructor(tag) {
    super();
    this.nodeType = 1;
    this.tagName = tag.toUpperCase();
    this.attrs = {};
    this.className = "";
    this.id = "";
    this.hidden = false;
    this.style = {};
    this.clientWidth = 0;
    const el = this;
    this.classList = {
      add: (...names) => { el.className = [...new Set([...el.className.split(/\s+/).filter(Boolean), ...names])].join(" "); },
      remove: (...names) => { el.className = el.className.split(/\s+/).filter((n) => n && !names.includes(n)).join(" "); },
      contains: (name) => el.className.split(/\s+/).includes(name),
    };
  }
  setAttribute(name, value) {
    this.attrs[name] = String(value);
    if (name === "id") this.id = String(value);
    if (name === "class") this.className = String(value);
  }
  getAttribute(name) { return name === "id" ? this.id || null : name in this.attrs ? this.attrs[name] : null; }
  hasAttribute(name) { return this.getAttribute(name) != null; }
  removeAttribute(name) { delete this.attrs[name]; }
  addEventListener() {}
  focus() {}
  animate() { return {}; }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  getClientRects() { return []; }
  getBoundingClientRect() { return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 }; }
  get children() { return this.childNodes.filter((c) => c.nodeType === 1); }
  get nextElementSibling() { const s = this.parentNode ? this.parentNode.children : []; return s[s.indexOf(this) + 1] || null; }
  get previousElementSibling() { const s = this.parentNode ? this.parentNode.children : []; return s[s.indexOf(this) - 1] || null; }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  querySelectorAll(selector) { return all(this).filter((el) => el !== this && matches(el, selector)); }
}
const all = (root) => [root, ...root.childNodes.filter((c) => c.nodeType === 1).flatMap(all)];
/** One compound selector ("main", "h1.title", ".is-selected", "#list", "[data-ref]") or a list of them ("a, button");
 *  anything else matches nothing. */
function matches(el, selector) {
  if (selector.includes(",")) return selector.split(",").some((one) => matches(el, one));
  const m = /^([a-z0-9]*)((?:\.[\w-]+)*)(#[\w-]+)?(\[[\w-]+\])?$/i.exec(selector.trim());
  if (!m || !(m[1] || m[2] || m[3] || m[4])) return false;
  if (m[1] && el.tagName !== m[1].toUpperCase()) return false;
  for (const cls of m[2].split(".").filter(Boolean)) if (!el.classList.contains(cls)) return false;
  if (m[3] && el.id !== m[3].slice(1)) return false;
  if (m[4] && el.getAttribute(m[4].slice(1, -1)) == null) return false;
  return true;
}

/**
 * Runs a starter page with this data at this width; resolves with the page's document once it has drawn. `bind`:
 * the binder's client, made for the page's document; `failLoad`: the data does not load; `frames: false`: the page is
 * out of sight, so no animation frame ever comes; `host`: the binder's own client, in a frame whose host (Studio) sent
 * its layout as the frame loaded (`sent`: what the page told the host, with when and what the page showed then).
 * `dataAt` is when the data arrived: the page draws its first view right then.
 */
async function draw(starter, data, { width = 1280, search = "", bind = null, failLoad = false, frames = true, host = false } = {}) {
  const document = new Element("html");
  Object.assign(document, {
    documentElement: document,
    activeElement: null,
    createElement: (tag) => new Element(tag),
    createElementNS: (_ns, tag) => new Element(tag),
    createTextNode: (text) => new Text(String(text)),
    getElementById: (id) => all(document).find((el) => el.id === id) || null,
  });
  const body = document.appendChild(new Element("body"));
  document.body = body;
  const main = body.appendChild(new Element("main"));
  main.clientWidth = width;
  const head = main.appendChild(new Element("header"));
  for (const [tag, id, cls] of [["h1", "title", "title"], ["p", "lede", "lede"]]) {
    const el = head.appendChild(new Element(tag));
    el.id = id;
    el.className = cls;
  }
  for (const [tag, id] of [["div", "bar"], ["section", "list"], ["footer", "notes"]]) main.appendChild(new Element(tag)).id = id;
  const location = { search, pathname: "/", hash: "", href: `${SITE}/${search}`, origin: SITE };
  const listeners = {};
  const sent = [];
  const page = { document, sent, dataAt: null };
  const json = (body) => ({ ok: true, json: async () => body });
  const window = {
    document,
    location,
    history: { state: null, replaceState: (_s, _t, url) => { location.search = url.includes("?") ? "?" + url.split("?")[1] : ""; } },
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    matchMedia: () => ({ matches: false }),
    getComputedStyle: () => ({ paddingLeft: "0", paddingRight: "0", backgroundColor: "", getPropertyValue: () => "" }),
    ResizeObserver: class { observe() {} },
    // out of sight, a page gets no frames: the callback is kept and never run
    requestAnimationFrame: frames ? (fn) => setTimeout(fn, 0) : () => 0,
    fetch: async (url) => {
      if (String(url).endsWith("/__bind/health")) return json({ ok: true, host: "instafy-bind", intents: [], parentOrigins: [STUDIO] });
      if (!String(url).endsWith("data.json")) return { ok: false, status: 404, json: async () => null };
      if (failLoad) return { ok: false, status: 500, json: async () => null };
      return { ok: true, json: async () => { page.dataAt = Date.now(); return JSON.parse(JSON.stringify(data)); } };
    },
    URL, URLSearchParams, Intl, Date, Promise, TextEncoder, clearTimeout, console,
    // the client polls for records every 30 s: never in a test
    setTimeout: (fn, ms) => (ms >= 10000 ? 0 : setTimeout(fn, ms)),
    // with the binder's client, the page keeps "4 min ago" current: never in a test
    setInterval: () => 0, clearInterval: () => {},
  };
  window.window = window;
  if (host) window.parent = { postMessage: (msg) => sent.push({ at: Date.now(), type: msg.type, payload: msg.payload, shown: document.body.textContent }) };
  if (bind) window.instafyBind = bind(document);
  const context = vm.createContext(window);
  if (host) vm.runInContext(CLIENT_JS, context);
  vm.runInContext(SITE_JS, context);
  vm.runInContext(APP[starter], context);
  // the host's layout, sent as the frame loads (the client holds it until the binder says which hosts may frame it)
  const layout = { source: "instafy-host", v: 1, type: "layout", insets: { top: 0, right: 0, bottom: 0, left: 0 }, chrome: "host", title: "shown", caps: {}, theme: "dark" };
  if (host) for (const fn of listeners.message || []) fn({ data: layout, origin: STUDIO, source: window.parent });
  await new Promise((resolve) => setTimeout(resolve, 20));
  return Object.assign(page, { site: window.site });
}
/** Waits up to `ms` for `done()`. */
async function until(done, ms) {
  for (const end = Date.now() + ms; !done() && Date.now() < end;) await new Promise((resolve) => setTimeout(resolve, 5));
  return done();
}

/** The rows a page lists, by part: those within the limit and those listed apart ("Price unknown"). */
function rows(document) {
  const list = document.getElementById("list");
  const apart = list.querySelector("#group-unknown");
  const refs = (root) => root.querySelectorAll("[data-ref]").map((el) => el.getAttribute("data-ref"));
  const inApart = apart ? refs(apart) : [];
  return { within: refs(list).filter((ref) => !inApart.includes(ref)), apart: inApart, heading: apart ? apart.querySelector("h2").textContent : null };
}
const rowText = (document, ref) => document.getElementById("list").querySelectorAll("[data-ref]").find((el) => el.getAttribute("data-ref") === ref)?.textContent.replace(/\s+/g, " ") ?? null;
/** The entries of "Still to confirm", in order, on every screen: what the rows are still missing, from their cells,
 *  then data.json's own "unchecked". */
const confirmEntries = (document) => (document.getElementById("notes")?.querySelectorAll("li") ?? []).map((li) => li.textContent);
/** The entry of "Still to confirm" that names what one row (or rows, this one first) is still missing. */
const missingEntry = (document, name) => document.getElementById("notes")?.querySelectorAll("li").find((li) => li.textContent.startsWith(`${name}:`)) ?? null;

// Local test, Oct 31: after a comparison card's press Studio's "Opening …" went at the frame's load, and the pane
// was empty for 2 s while the page fetched its data. A starter page tells Studio, through the client, that it draws
// after it loads, and when its first view (or the notice saying why not) is on the page.
test("a starter page says it draws after it loads, and that it has drawn once its first view is on the page", async () => {
  const told = [];
  const client = (document) => ({
    on() {}, ready: new Promise(() => {}), isPending: () => false, records: () => [], expired: () => false,
    drawsLater: () => told.push("draws later"),
    drawn: () => told.push(`drawn: ${document.body.textContent}`),
  });
  await draw("blank", null, { bind: client });
  assert.equal(told.length, 2, told.join(" | "));
  assert.equal(told[0], "draws later");
  assert.match(told[1], /^drawn: .*Nothing here yet\./u);
  // data that does not load: drawn once the page says so
  told.length = 0;
  await draw("compare", null, { bind: client, failLoad: true });
  assert.equal(told.length, 2, told.join(" | "));
  assert.equal(told[0], "draws later");
  assert.match(told[1], /^drawn: .*This page couldn't load its data\./u);
  // told once: the frame came first, and the wait for a page out of sight that ends later says nothing more
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(told.length, 2, told.join(" | "));
});

// ---------- a shopping comparison under a stated limit: the live test's case, made up ----------

const DAY = "2026-10-27";
const item = (ref, name, facts, extra = {}) => ({ ref: `option:${ref}`, name, why: name, facts, ...extra });
const compareData = () => ({
  title: "Robot vacuums under €600",
  lede: "Only the Read Model is known to be under €600.",
  sort: [{ key: "price", label: "Price, low to high", dir: "asc" }],
  columns: [{ key: "price", label: "Price", type: "price" }, { key: "battery", label: "Battery", type: "text" }, { key: "suction", label: "Suction", type: "number" }],
  filter: { key: "price", max: 600, label: "€600 or less", rest: "over €600" },
  items: [
    item("read", "Read Model", {
      price: { v: "€549", src: "Shop One", url: "https://shop-one.example/read", date: DAY, viewer: "server fetch" },
      battery: { v: "180 min", src: "Maker", url: "https://maker.example/read", date: DAY, viewer: "server fetch" },
      suction: { v: "8,000 Pa", src: "Review Two", url: "https://review-two.example/read", date: DAY, viewer: "server fetch" },
    }),
    item("over", "Over Model", { price: { v: "€699", src: "Shop One", url: "https://shop-one.example/over", date: DAY, viewer: "server fetch" } }),
    // the maker's page was read and gives no price; its suction is a dash
    item("silent", "Silent Model", {
      price: { src: "Maker", url: "https://maker.example/silent", date: DAY, viewer: "server fetch" },
      suction: { v: "—", src: "Maker", url: "https://maker.example/silent", date: DAY, viewer: "server fetch" },
      battery: { v: "n/a", src: "Maker", url: "https://maker.example/silent", date: DAY, viewer: "server fetch" },
    }),
    // the shop blocks automated reads: the note says so
    item("blocked", "Blocked Model", { price: { note: "shop-two.example blocks automated price checks" } }, { store: { name: "Shop Two", url: "https://shop-two.example/blocked", readable: false } }),
    // a price from memory: no page, so the page shows none and counts none
    item("remembered", "Remembered Model", { price: { v: "€399" } }),
  ],
});

// A comparison's card said "Opening …" for 15 s each time it opened in a Studio whose pane was out of sight: the page
// said it had drawn only on its next animation frame, and a page out of sight gets none. Its first view is on the page
// all the same, so it tells Studio on a 100 ms timer when no frame comes first, and once. (A browser may hold an unseen
// frame's timers for up to about a second; here timers run on time.)
test("a starter page out of sight, with no animation frames, tells its host it has drawn on a 100 ms timer", async () => {
  for (const frames of [false, true]) {
    const page = await draw("compare", compareData(), { host: true, frames, search: "?show=all" });
    assert.ok(await until(() => page.sent.some((m) => m.type === "ready"), 1000), `frames: ${frames}: no ready in 1 s`);
    const ack = page.sent.find((m) => m.type === "layout-ack");
    assert.ok(ack && ack.payload.supports.includes("ready"), `frames: ${frames}: the ack lists ready: ${JSON.stringify(ack)}`);
    const ready = page.sent.filter((m) => m.type === "ready");
    const after = ready[0].at - page.dataAt;
    // a timer's 100 ms, with room for a busy test machine
    assert.ok(after <= 250, `frames: ${frames}: ready ${after} ms after the first view`);
    assert.match(ready[0].shown, /Read Model.*Over Model/su, `frames: ${frames}: the rows were on the page when it said so`);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(page.sent.filter((m) => m.type === "ready").length, 1, `frames: ${frames}: ready once`);
  }
});

test("compare: a stated limit lists only rows with a price the page shows; the rest are listed apart, never as within it", async () => {
  for (const width of [1280, 390]) {
    const { document } = await draw("compare", compareData(), { width });
    const parts = rows(document);
    assert.deepEqual(parts.within, ["option:read"], `${width}px: only the price read this turn is "€600 or less"`);
    assert.deepEqual(parts.apart, ["option:silent", "option:blocked", "option:remembered"], `${width}px: unknown prices are listed apart`);
    assert.equal(parts.heading, "Price unknown");
    assert.match(document.getElementById("group-unknown").textContent, /Not counted as €600 or less/);
    assert.match(document.getElementById("list").textContent, /1 more over €600 · Show/);
    // a price with no source reads "<value>, not checked", for the page's viewers, and is never counted as within the
    // limit: its row is listed apart
    assert.match(rowText(document, "option:remembered"), /€399, not checked/, "a price without its source says it is not checked");
  }
  // "All" is one list again, with every row
  const { document } = await draw("compare", compareData(), { search: "?show=all" });
  assert.deepEqual(rows(document), { within: ["option:read", "option:over", "option:silent", "option:blocked", "option:remembered"], apart: [], heading: null });
});

test("compare: when no row is known to fit, the page says so instead of an empty table", async () => {
  const data = compareData();
  data.items = data.items.filter((i) => !["option:read"].includes(i.ref));
  const { document } = await draw("compare", data);
  assert.deepEqual(rows(document).within, []);
  assert.match(document.getElementById("list").textContent, /None is known to be €600 or less\./);
  assert.equal(rows(document).apart.length, 3);
});

// The third 28 Oct drive: the maker's site never answered, so no value of the three models was read; the page dropped
// them all and read "No options yet". A candidate nothing could be read for stays a row: a table of unknowns, and on a
// phone a row of what was found, with what was not, and why, named once under "Still to confirm".
test("compare: candidates nothing could be read for are a table of unknowns, never \"No options yet\"", async () => {
  const data = compareData();
  data.items = ["Model One", "Model Two", "Model Three"].map((name, i) => item(`m${i + 1}`, name, { price: { note: "maker.example did not answer" } }));
  for (const width of [1280, 390]) {
    const { document } = await draw("compare", data, { width });
    const list = document.getElementById("list").textContent;
    assert.doesNotMatch(list, /No options yet/);
    assert.match(list, /None is known to be €600 or less\./);
    assert.deepEqual(rows(document).apart, ["option:m1", "option:m2", "option:m3"], `${width}px: every candidate is a row`);
    const row = rowText(document, "option:m2");
    if (width === 1280) {
      assert.equal((row.match(/[Uu]nknown/g) || []).length, 3, `price, battery and suction each say so: ${row}`);
    } else {
      assert.doesNotMatch(row, /[Uu]nknown|Still missing/, `no stack of unknowns, and nothing said twice: ${row}`);
    }
    // why, once, under "Still to confirm": never also in a cell
    assert.doesNotMatch(document.getElementById("list").textContent, /did not answer/, `${width}px`);
    assert.deepEqual(confirmEntries(document), ["Model One, Model Two and Model Three: Price (maker.example did not answer), Battery, Suction"], `${width}px`);
  }
});

// A comparison whose maker's site never answered: the models come only from a search result. Each row says it is not
// checked by its shape ("found": the result's site), so its page never presents a search's names as checked.
test("compare: a row only a search result names says \"Not checked\" and where it was named", async () => {
  const data = compareData();
  data.items = ["Model One", "Model Two"].map((name, i) => item(`m${i + 1}`, name, { price: { note: "maker.example did not answer" } }, { found: "reviews.example.net" }));
  data.items.push(item("read", "Read Model", { price: { v: "€549", src: "Shop One", url: "https://shop-one.example/read", date: DAY } }));
  for (const width of [1280, 390]) {
    const { document } = await draw("compare", data, { width, search: "?show=all&open=m1" });
    const named = rowText(document, "option:m1");
    assert.match(named, /Model One\s*Not checked/, `${width}px: ${named}`);
    assert.match(document.getElementById("list").textContent, /Named in a search result on reviews\.example\.net\./, `${width}px: its details name the result's site`);
    assert.doesNotMatch(rowText(document, "option:read"), /Not checked/, `${width}px: a row read on a page is not marked`);
  }
});

// The first build of a comparison whose maker's site never answered: no row, and an "unchecked" list the page did not
// show, while the reply said the page marks what is unknown. An empty page still says what was not checked.
test("compare: an empty page still lists what was not checked", async () => {
  const data = compareData();
  data.items = [];
  data.unchecked = ["The models: the maker's site did not answer"];
  const { document } = await draw("compare", data);
  assert.match(document.getElementById("list").textContent, /No options yet\./);
  const notes = document.getElementById("notes");
  assert.equal(notes.hidden, false);
  assert.match(notes.textContent, /Still to confirm\s*The models: the maker's site did not answer/);
});

test("compare: no cell is blank or a dash, and every value cites its page and day", async () => {
  const { document } = await draw("compare", compareData(), { search: "?show=all" });
  const read = rowText(document, "option:read");
  assert.match(read, /€549 · seen 27 Oct( 2026)? on shop-one\.example ↗/, read);
  assert.match(read, /180 min · checked 27 Oct( 2026)? on maker\.example ↗/, read);
  assert.match(read, /8,000 Pa · checked 27 Oct( 2026)? on review-two\.example ↗/, read);
  const silent = rowText(document, "option:silent");
  assert.doesNotMatch(silent, /—|n\/a/, `a dash is no value: ${silent}`);
  // its cells say "Unknown", and "Still to confirm" says once where they were looked for, never that the page lacks them
  assert.equal((silent.match(/Unknown/g) || []).length, 3, silent);
  assert.doesNotMatch(silent, /Not found|Not listed|maker\.example/, silent);
  const entry = missingEntry(document, "Silent Model")?.textContent ?? "";
  // a price not found was checked there, never "seen": "Not found · seen 27 Oct" read as a price someone saw
  assert.match(entry, /^Silent Model: Price, Battery and Suction \(not found · checked 27 Oct( 2026)? on maker\.example ↗\)$/, entry);
  assert.doesNotMatch(document.body.textContent, /seen 27 Oct( 2026)? on maker/);
  const blocked = rowText(document, "option:blocked");
  assert.match(blocked, /Unknown · shop-two\.example blocks automated price checks/, blocked);
  assert.match(blocked, /Open Shop Two ↗/);
  assert.match(blocked, /Unknown.*Unknown/, `the cells nobody filled say Unknown: ${blocked}`);
  // values read on different pages each keep their own citation: no line under the list cites one page for all
  assert.doesNotMatch(document.getElementById("list").textContent, /^Battery: |Suction: /m);
});

// A news page (a local test, Nov 17) captioned what a web search's provider wrote "Checked 17 Nov on <site>": no page
// was read (the reader was refused), and "checked" says one was. A fact only a web search gave keeps "viewer":
// "provider search", and each of its captions says "from a web search" with the day and the page the search named,
// never "checked" or "seen"; a fact read on its page keeps "checked <day> on <site>".
test("a fact only a web search gave reads \"from a web search\", never \"checked\"; one read on its page keeps \"checked\"", async () => {
  const news = { src: "Example News", url: "https://news.example/markets/chips", date: DAY, viewer: "provider search" };
  const price = { v: "€479", src: "Shop One", url: "https://shop-one.example/console", date: DAY, viewer: "provider search" };
  APP.news = `site.start({ data: null, render: function () {
    var searched = ${JSON.stringify({ v: "Chip shares fell after new export rules", ...news })};
    var price = ${JSON.stringify(price)};
    document.getElementById("list").replaceChildren(
      site.h("p", { id: "searched" }, site.trust(searched)),
      site.h("p", { id: "read" }, site.trust({ v: "Results come out on 21 Jan", src: "Maker", url: "https://maker.example/investors", date: "${DAY}", viewer: "server fetch" })),
      site.h("p", { id: "inline" }, "Shares: ", site.cite(searched)),
      site.h("p", { id: "price" }, site.trust(price, { price: true })),
      site.h("p", { id: "at-store" }, site.trust(price, { price: true, store: { name: "Shop One" } })),
      site.h("p", { id: "shared" }, "Prices: ", site.seen(price)),
      site.h("p", { id: "not-found" }, site.trust(${JSON.stringify(news)}, { label: "Price" })),
      site.h("p", { id: "undated" }, site.trust({ v: "Chip shares fell", src: "Example News", url: "${news.url}", viewer: " Provider search " })));
  } });`;
  try {
    const { document } = await draw("news", null);
    const text = (id) => document.getElementById(id).textContent.replace(/\s+/g, " ").replace(/ 2026\b/g, "");
    assert.deepEqual(["searched", "read", "inline", "price", "at-store", "shared", "not-found", "undated"].map(text), [
      "Chip shares fell after new export rules · from a web search, 27 Oct · news.example ↗",
      "Results come out on 21 Jan · checked 27 Oct on maker.example ↗",
      "Shares: from a web search, 27 Oct · news.example ↗",
      "€479 · from a web search, 27 Oct · shop-one.example ↗",
      "€479 · at Shop One ↗ · from a web search, 27 Oct",
      "Prices: from a web search, 27 Oct",
      "Price not found · from a web search, 27 Oct · news.example ↗",
      "Chip shares fell · from a web search · news.example ↗",
    ]);
    const list = document.getElementById("list").textContent;
    assert.equal((list.match(/checked/g) || []).length, 1, `only the fact read on its page says "checked": ${list}`);
    assert.doesNotMatch(list, /\bseen\b/, list);
  } finally {
    delete APP.news;
  }
});

// Values from one page on one day are cited once under the list. A value only a web search gave, from the same page
// and day, is not one of them: it keeps its own caption, so the line's "checked" never covers it.
test("compare: a value only a web search gave keeps its own caption, never cited as checked with the values read", async () => {
  const specs = (v, extra = {}) => ({ weight: { v, src: "Maker", url: "https://maker.example/specs", date: DAY, viewer: "server fetch", ...extra } });
  const data = {
    title: "Three readers",
    sort: [],
    columns: [{ key: "weight", label: "Weight", type: "text" }],
    items: [item("a", "Reader A", specs("174 g")), item("b", "Reader B", specs("180 g")), item("c", "Reader C", specs("199 g", { viewer: "provider search" }))],
  };
  for (const width of [1280, 390]) {
    const { document } = await draw("compare", data, { width });
    const list = document.getElementById("list").textContent.replace(/\s+/g, " ").replace(/ 2026\b/g, "");
    assert.match(list, /Weight: checked 27 Oct on maker\.example ↗, unless a value says otherwise/, `${width}px: ${list}`);
    const searched = rowText(document, "option:c").replace(/ 2026\b/g, "");
    assert.match(searched, /199 g · from a web search, 27 Oct · maker\.example ↗/, `${width}px: ${searched}`);
    assert.doesNotMatch(searched, /checked/, `${width}px: ${searched}`);
    assert.doesNotMatch(rowText(document, "option:a"), /from a web search|checked/, `${width}px: the line under the list cites it`);
  }
});

// One page on one day giving every price is named once under the list ("Prices: Shop ↗ · seen 27 Oct"); a price only
// a web search gave is never under it.
test("ranked: a price only a web search gave is never named with the prices read on its page", async () => {
  const price = (v, extra = {}) => ({ v, src: "Shop", url: "https://shop.example/prices", date: DAY, viewer: "server fetch", ...extra });
  const data = {
    title: "Top three",
    items: [
      { ref: "option:a", rank: 1, name: "Option A", price: price("$129") },
      { ref: "option:b", rank: 2, name: "Option B", price: price("$139") },
      { ref: "option:c", rank: 3, name: "Option C", price: price("$149", { viewer: "provider search" }) },
    ],
  };
  const { document } = await draw("ranked", data);
  const list = document.getElementById("list").textContent.replace(/\s+/g, " ").replace(/ 2026\b/g, "");
  assert.doesNotMatch(list, /Prices: Shop ↗/, list);
  assert.match(rowText(document, "option:c").replace(/ 2026\b/g, ""), /\$149 · from a web search, 27 Oct · shop\.example ↗/);
  assert.match(rowText(document, "option:a").replace(/ 2026\b/g, ""), /\$129 · seen 27 Oct on shop\.example ↗/);
});

// Values read on one page on one day share its line under the list whichever reader read them ("viewer": "server
// fetch", "shared browser", "personal browser"): keyed on the reader's name, one reader of a different name broke the
// line into a caption on every row. Only a value a web search gave keeps a caption of its own.
test("compare and ranked: values read on one page share its line whatever read them; a web search's keeps its own", async () => {
  const specs = (v, viewer) => ({ weight: { v, src: "Maker", url: "https://maker.example/specs", date: DAY, viewer } });
  const data = {
    title: "Four readers",
    sort: [],
    columns: [{ key: "weight", label: "Weight", type: "text" }],
    items: [item("a", "Reader A", specs("174 g", "server fetch")), item("b", "Reader B", specs("180 g", "shared browser")),
      item("c", "Reader C", specs("185 g", "personal browser")), item("d", "Reader D", specs("199 g", "provider search"))],
  };
  for (const width of [1280, 390]) {
    const { document } = await draw("compare", data, { width });
    const list = document.getElementById("list").textContent.replace(/\s+/g, " ").replace(/ 2026\b/g, "");
    assert.match(list, /Weight: checked 27 Oct on maker\.example ↗, unless a value says otherwise/, `${width}px: ${list}`);
    for (const ref of ["option:a", "option:b", "option:c"]) assert.doesNotMatch(rowText(document, ref), /checked|from a web search/, `${width}px: ${ref}`);
    assert.match(rowText(document, "option:d").replace(/ 2026\b/g, ""), /199 g · from a web search, 27 Oct · maker\.example ↗/, `${width}px`);
  }
  const price = (v, viewer) => ({ v, src: "Shop", url: "https://shop.example/prices", date: DAY, viewer });
  const { document } = await draw("ranked", {
    title: "Top three",
    items: [
      { ref: "option:a", rank: 1, name: "Option A", price: price("$129", "server fetch") },
      { ref: "option:b", rank: 2, name: "Option B", price: price("$139", "shared browser") },
      { ref: "option:c", rank: 3, name: "Option C", price: price("$149", "personal browser") },
    ],
  });
  assert.match(document.getElementById("list").textContent.replace(/\s+/g, " ").replace(/ 2026\b/g, ""), /Prices: Shop ↗ · seen 27 Oct/);
  for (const ref of ["option:a", "option:b", "option:c"]) assert.doesNotMatch(rowText(document, ref), /seen|from a web search/, ref);
});

// A comparison captioned what a web search's excerpts said "checked 19 Nov on <site>" and a shop's listing "seen 19 Nov
// on <site>" (a local test, Nov 19): its data gave each a source and a day, said nowhere how it was read ("viewer"), and
// called the review "not read" in its own source line. "checked" and "seen" say a page was read there, so only a value
// that says how it was read gets them: any other shows its page alone. One read on its page ("viewer": the reader, a
// browser or a skill's command) keeps "checked", and no line under the list cites a value that doesn't say so with ones
// that do.
test("a value that doesn't say how it was read shows its page alone, never \"checked\" or \"seen\"; one read on its page keeps them", async () => {
  const review = { v: "A five-star all-rounder", src: "Review One · search result, review not read", url: "https://review-one.example/headphones", date: DAY };
  const listing = { v: "€349", src: "Shop One", url: "https://shop-one.example/headphones", date: DAY };
  APP.unsaid = `site.start({ data: null, render: function () {
    var review = ${JSON.stringify(review)}, listing = ${JSON.stringify(listing)};
    document.getElementById("list").replaceChildren(
      site.h("p", { id: "review" }, site.trust(review)),
      site.h("p", { id: "cite" }, "Review: ", site.cite(review)),
      site.h("p", { id: "price" }, site.trust(listing, { price: true })),
      site.h("p", { id: "at-store" }, site.trust(listing, { price: true, store: { name: "Shop One" } })),
      site.h("p", { id: "list-price" }, site.trust(Object.assign({ list: true, asof: "2026-08-05" }, listing), { price: true })),
      site.h("p", { id: "seen" }, "Prices: ", site.seen(listing)),
      site.h("p", { id: "not-found" }, site.trust({ src: "Maker", url: "https://maker.example/specs", date: "${DAY}" }, { label: "Weight" })),
      site.h("p", { id: "unlinked" }, site.trust({ v: "Open daily", src: "Visitor centre", date: "${DAY}", viewer: " " })),
      site.h("p", { id: "read" }, site.trust(Object.assign({}, review, { src: "Review One", viewer: "server fetch" }))),
      site.h("p", { id: "read-price" }, site.trust(Object.assign({}, listing, { viewer: "shared browser" }), { price: true })),
      site.h("p", { id: "read-by-skill" }, site.trust({ v: "Open daily", src: "Visitor centre", date: "${DAY}", viewer: "uw cite" })));
  } });`;
  try {
    const { document, site } = await draw("unsaid", null);
    const text = (id) => document.getElementById(id).textContent.replace(/\s+/g, " ").replace(/ 2026\b/g, "");
    assert.deepEqual(["review", "cite", "price", "at-store", "list-price", "seen", "not-found", "unlinked"].map(text), [
      "A five-star all-rounder · review-one.example ↗",
      "Review: review-one.example ↗",
      "€349 · shop-one.example ↗",
      "€349 · at Shop One ↗",
      "€349 · list price on shop-one.example ↗ · may have changed",
      "Prices: ",
      "Weight not found · maker.example ↗",
      "Open daily · Visitor centre",
    ]);
    assert.deepEqual(["read", "read-price", "read-by-skill"].map(text), [
      "A five-star all-rounder · checked 27 Oct on review-one.example ↗",
      "€349 · seen 27 Oct on shop-one.example ↗",
      "Open daily · Visitor centre · checked 27 Oct",
    ]);
    assert.deepEqual([site.readThere(review), site.readThere({ ...review, viewer: "provider search" }), site.readThere({ ...review, viewer: "server fetch" })], [false, false, true]);
  } finally {
    delete APP.unsaid;
  }
  // a comparison: a value that doesn't say how it was read keeps its page alone on its row, and the line under the list
  // cites only the values read there
  const specs = (v, viewer) => ({ weight: { v, src: "Maker", url: "https://maker.example/specs", date: DAY, ...(viewer ? { viewer } : {}) } });
  const data = {
    title: "Four readers",
    sort: [],
    columns: [{ key: "weight", label: "Weight", type: "text" }],
    items: [item("a", "Reader A", specs("174 g", "server fetch")), item("b", "Reader B", specs("180 g", "shared browser")),
      item("c", "Reader C", specs("185 g", "server fetch")), item("d", "Reader D", specs("199 g"))],
  };
  for (const width of [1280, 390]) {
    const { document } = await draw("compare", data, { width });
    const list = document.getElementById("list").textContent.replace(/\s+/g, " ").replace(/ 2026\b/g, "");
    assert.match(list, /Weight: checked 27 Oct on maker\.example ↗, unless a value says otherwise/, `${width}px: ${list}`);
    const unsaid = rowText(document, "option:d").replace(/ 2026\b/g, "");
    assert.match(unsaid, /199 g · maker\.example ↗/, `${width}px: ${unsaid}`);
    assert.doesNotMatch(unsaid, /checked|seen/, `${width}px: ${unsaid}`);
  }
  // none says how it was read: no cell, and no line under the list, says "checked"
  const none = { ...data, items: data.items.map((i) => ({ ...i, facts: { weight: { ...i.facts.weight, viewer: undefined } } })) };
  const page = (await draw("compare", none)).document.getElementById("list").textContent.replace(/\s+/g, " ");
  assert.match(page, /Weight: maker\.example ↗/, page);
  assert.doesNotMatch(page, /checked|seen/, page);
});

// `instafy web search` gives each of its answers the viewer "search result", and a value that kept it, an excerpt
// nobody read, was still captioned "checked 27 Oct on <site>", a price "seen 27 Oct" (a review, Nov 19): only "provider
// search" read as a search's. A viewer that names a search is one, whatever its words: the value reads "from a web
// search", and no limit counts it as read.
test("a value whose viewer names a search reads as a web search's, never \"checked\" or \"seen\"", async () => {
  const review = (viewer) => ({ v: "A five-star all-rounder", src: "Review One", url: "https://review-one.example/headphones", date: DAY, viewer });
  const listing = { v: "€349", src: "Shop One", url: "https://shop-one.example/headphones", date: DAY, viewer: "search result" };
  const viewers = ["search result", "web search", "AI web search", "Search", "provider_search"];
  APP.named = `site.start({ data: null, render: function () {
    var viewers = ${JSON.stringify(viewers)}, list = document.getElementById("list");
    viewers.forEach(function (viewer, i) {
      list.appendChild(site.h("p", { id: "review-" + i }, site.trust(Object.assign(${JSON.stringify(review())}, { viewer: viewer }))));
    });
    list.appendChild(site.h("p", { id: "price" }, site.trust(${JSON.stringify(listing)}, { price: true })));
    list.appendChild(site.h("p", { id: "seen" }, "Prices: ", site.seen(${JSON.stringify(listing)})));
  } });`;
  try {
    const { document, site } = await draw("named", null);
    const text = (id) => document.getElementById(id).textContent.replace(/\s+/g, " ").replace(/ 2026\b/g, "");
    assert.deepEqual(viewers.map((_, i) => text(`review-${i}`)), viewers.map(() => "A five-star all-rounder · from a web search, 27 Oct · review-one.example ↗"));
    assert.equal(text("price"), "€349 · from a web search, 27 Oct · shop-one.example ↗");
    assert.equal(text("seen"), "Prices: from a web search, 27 Oct");
    assert.deepEqual(viewers.map((viewer) => [site.fromSearch(review(viewer)), site.readThere(review(viewer))]), viewers.map(() => [true, false]));
    // a reader whose name holds the letters of one is no search
    assert.deepEqual(["server fetch", "research lane", "uw cite"].map((viewer) => site.fromSearch(review(viewer))), [false, false, false]);
  } finally {
    delete APP.named;
  }
  // under a stated limit, a price whose viewer is "search result" is listed apart, as one only a web search gave
  const at = (v, host, extra = {}) => ({ v, src: host, url: `https://${host}/console`, date: DAY, ...extra });
  const { document } = await draw("compare", {
    title: "Consoles",
    sort: [{ key: "price", label: "Price, low to high", dir: "asc" }],
    columns: [{ key: "price", label: "Price", type: "price" }],
    filter: { key: "price", max: 500, label: "€500 or less", rest: "over €500" },
    items: [
      item("read", "Read Console", { price: at("€449", "shop-one.example", { viewer: "server fetch" }) }),
      item("searched", "Searched Console", { price: at("€479", "shop-two.example", { viewer: "search result" }) }),
    ],
  });
  assert.deepEqual(rows(document), { within: ["option:read"], apart: ["option:searched"], heading: "Price unknown" });
  assert.match(rowText(document, "option:searched").replace(/ 2026\b/g, ""), /€479 · from a web search, 27 Oct · shop-two\.example ↗/);
});

// A price only a web search gave is no price read this turn ("Search never proves live stock or prices"): its row
// shows it with its label, and a stated limit lists the row apart ("Price unknown"), never within it, the line under
// the title never names it the lowest, and a sort puts it after the prices read, as it does a price that may have
// changed. A probe of a compare page (Nov 18): a search's €479 was listed as "€500 or less", and a search's €399 made
// the line under the title read "Lowest price: Searched Console".
test("compare and ranked: a price only a web search gave is never within a stated limit, nor named the lowest", async () => {
  const at = (v, host, extra = {}) => ({ v, src: host, url: `https://${host}/console`, date: DAY, ...extra });
  const searched = { viewer: "provider search" };
  const consoles = () => ({
    title: "Consoles",
    sort: [{ key: "price", label: "Price, low to high", dir: "asc" }],
    columns: [{ key: "price", label: "Price", type: "price" }],
    filter: { key: "price", max: 500, label: "€500 or less", rest: "over €500" },
    items: [
      item("read", "Read Console", { price: at("€449", "shop-one.example") }),
      item("searched", "Searched Console", { price: at("€479", "shop-two.example", searched) }),
      item("unknown", "Unknown Console", { price: { note: "no shop's page gave a price" } }),
    ],
  });
  for (const width of [1280, 390]) {
    const { document } = await draw("compare", consoles(), { width });
    assert.deepEqual(rows(document), { within: ["option:read"], apart: ["option:searched", "option:unknown"], heading: "Price unknown" }, `${width}px`);
    assert.match(rowText(document, "option:searched").replace(/ 2026\b/g, ""), /€479 · from a web search, 27 Oct · shop-two\.example ↗/, `${width}px`);
    assert.match(document.getElementById("group-unknown").textContent, /Not counted as €500 or less/, `${width}px`);
  }
  // both priced, the search's the lowest: the line under the title names nobody; read on its page, it names it
  const lede = async (searchedPrice) => {
    const data = { ...consoles(), filter: null };
    data.items = [data.items[0], item("searched", "Searched Console", { price: searchedPrice })];
    return (await draw("compare", data)).document.getElementById("lede").textContent;
  };
  assert.equal(await lede(at("€399", "shop-two.example", searched)), "");
  assert.equal(await lede(at("€399", "shop-two.example")), "Lowest price: Searched Console");
  // five options sorted by price: the search's comes after the prices read
  const five = {
    ...consoles(),
    filter: null,
    sort: [{ key: "price", label: "Price, low to high", dir: "asc" }, { key: "weight", label: "Weight, light first", dir: "asc" }],
    columns: [{ key: "price", label: "Price", type: "price" }, { key: "weight", label: "Weight", type: "number" }],
    items: [["a", "€469"], ["b", "€459"], ["c", "€399", searched], ["d", "€479"], ["e", "€449"]]
      .map(([ref, v, extra]) => item(ref, `Console ${ref.toUpperCase()}`, { price: at(v, `shop-${ref}.example`, extra) })),
  };
  assert.deepEqual(rows((await draw("compare", five)).document).within, ["option:e", "option:b", "option:a", "option:d", "option:c"]);
  // a ranked page's stated limit lists it apart too
  const ranked = await draw("ranked", {
    title: "Top two",
    filter: { key: "price", max: 500, label: "€500 or less" },
    items: [
      { ref: "option:a", rank: 1, name: "Option A", price: at("€449", "shop-one.example") },
      { ref: "option:b", rank: 2, name: "Option B", price: at("€399", "shop-two.example", searched) },
    ],
  });
  assert.deepEqual(rows(ranked.document), { within: ["option:a"], apart: ["option:b"], heading: "Price unknown" });
});

// A news item a web search gave, with its article's own date ("asof"): the label keeps the day of the search, and the
// article's date follows its page, as a reply gives them ("a web search on 27 Oct found: … (Example News ↗, 15 Oct)").
// It read "from a web search, 15 Oct" for a search made on 27 Oct. A search's price at a store with no day still says
// it is a web search's: it read only "€479 · at Shop One ↗", as a price read there.
test("a web search's fact keeps the search's day in its label and its article's date beside its page", async () => {
  const news = { v: "Chip shares fell", src: "Example News", url: "https://news.example/markets/chips", date: DAY, asof: "2026-10-15", viewer: "provider search" };
  const unlinked = { ...news };
  delete unlinked.url;
  const undated = { v: "€479", src: "Shop One", url: "https://shop-one.example/console", viewer: "provider search" };
  APP.dated = `site.start({ data: null, render: function () {
    var news = ${JSON.stringify(news)};
    document.getElementById("list").replaceChildren(
      site.h("p", { id: "trust" }, site.trust(news)),
      site.h("p", { id: "cite" }, "News: ", site.cite(news)),
      site.h("p", { id: "seen" }, "News: ", site.seen(news)),
      site.h("p", { id: "unlinked" }, site.trust(${JSON.stringify(unlinked)})),
      site.h("p", { id: "at-store" }, site.trust(${JSON.stringify(undated)}, { price: true, store: { name: "Shop One" } })));
  } });`;
  try {
    const { document } = await draw("dated", null);
    const text = (id) => document.getElementById(id).textContent.replace(/\s+/g, " ").replace(/ 2026\b/g, "");
    assert.deepEqual(["trust", "cite", "seen", "unlinked", "at-store"].map(text), [
      "Chip shares fell · from a web search, 27 Oct · news.example ↗, 15 Oct",
      "News: from a web search, 27 Oct · news.example ↗, 15 Oct",
      "News: from a web search, 27 Oct",
      "Chip shares fell · Example News, 15 Oct · from a web search, 27 Oct",
      "€479 · at Shop One ↗ · from a web search",
    ]);
  } finally {
    delete APP.dated;
  }
});

// A comparison of three laptops with 4 of 15 values found (each CPU, one battery). On a phone every row listed every
// column with its label and "Unknown" ("Unknown · Two independent reviews not checked"): a stack of unknowns, while the
// wide table held the same gaps tidily. A phone's row shows the values found, each with its source, and the page
// names the rest once, in the columns' order, under "Still to confirm"; the table, the ids, the order and Details are
// as they were.
const MAKER = (v, ref) => ({ v, src: "Maker", url: `https://maker.example/${ref}`, date: DAY, viewer: "server fetch" });
const laptopsData = () => ({
  title: "Three laptops",
  lede: "The maker's site gives each CPU; battery, weight, price and reviews are not checked.",
  sort: [],
  columns: [{ key: "cpu", label: "CPU", type: "text" }, { key: "battery", label: "Battery", type: "text" }, { key: "weight", label: "Weight", type: "text" },
    { key: "price", label: "Price", type: "text" }, { key: "reviews", label: "Two independent reviews", type: "text" }],
  items: [
    item("pro", "Maker Laptop Pro", { cpu: MAKER("Chip Ultra Series 3", "pro"), battery: MAKER("Up to 20 hours (the maker's claim)", "pro/battery"),
      weight: { note: "Not checked" }, price: { note: "Not checked" }, reviews: { note: "Two independent reviews not checked" } }, { sources: [{ name: "Maker", url: "https://maker.example/pro" }] }),
    item("air", "Maker Laptop Air", { cpu: MAKER("Chip Series 3", "air"), battery: { note: "Not checked" }, weight: { note: "Not checked" },
      price: { note: "Not checked" }, reviews: { note: "Two independent reviews not checked" } }),
    item("max", "Maker Laptop Max", { cpu: MAKER("Other Chip AI 300 Series", "max"), battery: { note: "Not checked" }, weight: { note: "Not checked" },
      price: { note: "Not checked" }, reviews: { note: "Two independent reviews not checked" } }),
  ],
  unchecked: ["How each holds up after a year"],
});

test("compare on a phone: a row shows the values found with their sources and names the rest once", async () => {
  for (const width of [320, 375, 414]) {
    const { document } = await draw("compare", laptopsData(), { width });
    const list = document.getElementById("list");
    assert.equal(list.querySelectorAll("table").length, 0, `${width}px: a list, not a table`);
    const cards = list.querySelectorAll("li[data-ref]");
    assert.deepEqual(cards.map((li) => [li.id, li.getAttribute("data-ref")]), [["row-pro", "option:pro"], ["row-air", "option:air"], ["row-max", "option:max"]], `${width}px: ids and order`);
    assert.deepEqual(confirmEntries(document), [
      "Maker Laptop Pro: Weight, Price, Two independent reviews",
      "Maker Laptop Air and Maker Laptop Max: Battery, Weight, Price, Two independent reviews",
      "How each holds up after a year",
    ], `${width}px: "Still to confirm" names what rows are missing, once for rows missing the same, then data.json's own`);
    assert.doesNotMatch(list.textContent, /Unknown|not checked/i, `${width}px: no stack of unknowns, and no row says it again`);
    // Two pages read on the same day share one caption. Each label links to its own page.
    const found = (li) => (li.querySelector("dl.facts")?.children ?? []).map((d) => `${d.querySelector("dt").textContent}: ${d.querySelector("dd").textContent}`);
    assert.deepEqual(found(cards[0]), [
      "CPU ↗: Chip Ultra Series 3",
      "Battery ↗: Up to 20 hours (the maker's claim)",
    ]);
    assert.deepEqual(cards[0].querySelectorAll("dt").map(dt => dt.querySelector("a").getAttribute("href")), [
      "https://maker.example/pro", "https://maker.example/pro/battery",
    ]);
    assert.equal(cards[0].textContent.match(/Checked 27 Oct( 2026)? on maker\.example/g)?.length, 1);
    assert.deepEqual(found(cards[2]).map((t) => t.replace(/ 2026 on/, " on")), ["CPU: Other Chip AI 300 Series · checked 27 Oct on maker.example ↗"]);
    assert.equal(cards[0].querySelectorAll("button").filter((b) => b.textContent === "Details").length, 1, `${width}px: Details stays`);
    assert.match(document.getElementById("notes").textContent, /^Still to confirm\s*Maker Laptop Pro: Weight/);
  }
  // the wide table keeps a cell per column, and each gap says only "Unknown": "Still to confirm" says the rest once
  const { document } = await draw("compare", laptopsData(), { width: 1280 });
  const cells = (ref) => document.querySelectorAll("tr[data-ref]").find((tr) => tr.getAttribute("data-ref") === ref).querySelectorAll("td").map((td) => td.textContent.replace(/ 2026\b/, ""));
  assert.deepEqual(cells("option:pro").slice(1), [
    "Chip Ultra Series 3 · 27 Oct ↗",
    "Up to 20 hours (the maker's claim) · 27 Oct ↗",
    "Unknown", "Unknown", "Unknown", "Details",
  ]);
  assert.deepEqual(cells("option:air").slice(2), ["Unknown", "Unknown", "Unknown", "Unknown", ""]);
  // and the same entries: a wide screen names what is missing once too, never under the headline
  assert.deepEqual(confirmEntries(document), [
    "Maker Laptop Pro: Weight, Price, Two independent reviews",
    "Maker Laptop Air and Maker Laptop Max: Battery, Weight, Price, Two independent reviews",
    "How each holds up after a year",
  ]);
  assert.equal(document.getElementById("missing"), null, "nothing under the headline");
});

test("restoring app.js with an older site.js keeps the individual citations and details", async () => {
  for (const [starter, width] of [["compare", 375], ["compare", 1280], ["ranked", 375]]) {
    const data = JSON.parse(fs.readFileSync(new URL(starter + "/data.json", STARTERS), "utf8"));
    APP.restored = "delete site.factSource; delete site.factGrid;\n" + APP[starter];
    try {
      const { document } = await draw("restored", data, { width, search: "?open=option-a" });
      assert.match(document.querySelector(".more").textContent, /Black, white · checked 17 Oct( 2026)? on example\.com/);
      if (starter === "compare") assert.match(rowText(document, "option:option-a"), /8\.9 oz · checked 17 Oct( 2026)? on example\.com/);
    } finally { delete APP.restored; }
  }
});

test("compare shares a page only for its own values and a site only for direct reads", async () => {
  const data = laptopsData();
  const facts = data.items[0].facts;
  facts.weight = MAKER("2 kg", "pro");
  facts.battery.date = "2026-10-25";
  const { document } = await draw("compare", data, { width: 1280 });
  assert.match(document.getElementById("list").textContent, /Maker Laptop Pro \(CPU and Weight\): checked 27 Oct( 2026)? on maker\.example/);
  assert.match(rowText(document, "option:pro"), /checked 25 Oct( 2026)? on maker\.example/);
  facts.weight.url += "#weight";
  const phone = async () => rowText((await draw("compare", data, { width: 375 })).document, "option:pro");
  assert.match(await phone(), /CPU · 27 Oct.*Battery · 25 Oct.*Weight · 27 Oct.*Checked on maker\.example/);
  facts.weight.viewer = "provider search";
  assert.match(await phone(), /checked 27 Oct( 2026)? on maker\.example.*from a web search/);
});

// A comparison's lede, written before the check changed a cell, said "Two independent reviews were found for the 13 Pro
// and 16" over a 16 whose cell read "no independent review read"; and its sources line read "Review One / Maker ↗",
// linking only the review's site. The page says what is missing itself, from the cells, on every screen; and each
// source is named by its page's site, in the footer and in a row's Details, once per site. A page told the missing
// values three times, under the headline, in the cells and under "Still to confirm" (a local test, Nov 10): it tells
// them once, first under "Still to confirm", and a cell reads only "Unknown".
test("compare: the page names what is missing once, under \"Still to confirm\", on every screen, and each source by its site", async () => {
  const day = DAY;
  const at = (v, src, url) => ({ v, src, url, date: day });
  const data = {
    title: "Three laptops compared",
    lede: "The Laptop 12 starts lowest and is lightest; the 16 has the largest battery.",
    sort: [],
    columns: [{ key: "cpu", label: "CPU", type: "text" }, { key: "battery", label: "Battery", type: "text" }, { key: "reviews", label: "Independent reviews", type: "text" },
      { key: "price", label: "List price", type: "price" }],
    items: [
      // a review's list price and an estimate name their pages by their sites too
      item("12", "Maker Laptop 12", { cpu: at("Chip 3", "Maker Laptop 12 specs", "https://maker.example/laptop12?tab=specs"),
        battery: at("50 Wh", "Maker Laptop 12 specs and overview", "https://maker.example/laptop12?tab=overview"), reviews: { note: "no independent review read" },
        price: { ...at("$999", "Review One / Maker", "https://review-one.example/12"), list: true } },
      { sources: [{ url: "https://maker.example/laptop12?tab=specs" }, { name: "Maker Laptop 12 overview", url: "https://maker.example/laptop12?tab=overview" }] }),
      item("13-pro", "Maker Laptop 13 Pro", { cpu: at("Chip 5", "Maker", "https://maker.example/laptop13pro"),
        battery: at("74 Wh", "Review One / Maker", "https://review-one.example/13-pro"), reviews: at("Review One · Review Two", "Review One / Review Two reviews", "https://review-one.example/13-pro"),
        price: { ...at("$1,299", "Review Two / Maker", "https://www.review-two.example/13-pro/price"), list: true } },
      { sources: [{ name: "Review One review", url: "https://review-one.example/13-pro" }, { name: "Review Two review", url: "https://www.review-two.example/13-pro" }, { url: "https://review-two.example/13-pro/page-2" }] }),
      item("16", "Maker Laptop 16", { cpu: at("Chip 7", "Maker Laptop 16 specs", "https://maker.example/laptop16?tab=specs"),
        battery: { ...at("about 85 Wh", "Review Two / Maker", "https://review-two.example/16"), est: true }, reviews: { note: "no independent review read" },
        price: { ...at("$1,499", "Review One / Maker", "https://review-one.example/16"), list: true } }),
    ],
    // only what no cell says: "Still to confirm" names each row's missing values first
    unchecked: ["Prices of configurations other than the base model"],
  };
  for (const width of [1280, 375]) {
    const { document } = await draw("compare", data, { width, search: "?open=13-pro" });
    // with nothing to sort, nothing is decided: the page draws no line of its own there, and never a stored one
    assert.equal(document.getElementById("lede").textContent, "", `${width}px: no verdict line, and not the stored lede`);
    assert.equal(document.getElementById("lede").hidden, true, `${width}px`);
    assert.doesNotMatch(document.body.textContent, /starts lowest/, `${width}px: the stored lede is not drawn`);
    assert.deepEqual(confirmEntries(document), [
      "Maker Laptop 12 and Maker Laptop 16: Independent reviews (no independent review read)",
      "Prices of configurations other than the base model",
    ], `${width}px`);
    assert.equal(document.getElementById("missing"), null, `${width}px: nothing under the headline`);
    // the gap is named there, once, and nowhere else: not by the title, the lede, a row or its cells
    assert.equal((document.body.textContent.match(/no independent review read/g) || []).length, 1, `${width}px: said once`);
    for (const id of ["title", "lede"]) assert.doesNotMatch(document.getElementById(id).textContent, /independent review/i, `${width}px: #${id}`);
    for (const ref of ["option:12", "option:16"]) assert.doesNotMatch(rowText(document, ref), /review read|Still missing/, `${width}px: ${ref}`);
    // every link names its page's site; none keeps a name of its own
    const links = document.querySelectorAll("a").map((a) => [a.textContent.replace(/ ↗$/, ""), new URL(a.getAttribute("href")).hostname.replace(/^www\./, "")]);
    assert.ok(links.length >= 6, JSON.stringify(links));
    for (const [text, site] of links) assert.equal(text, site, `${width}px: ${JSON.stringify(links)}`);
    // the footer: one link per site, named by it ("Maker Laptop 12 specs" stood for all of maker.example)
    assert.match(document.getElementById("notes").textContent, /Sources: maker\.example ↗, review-one\.example ↗, review-two\.example ↗$/, `${width}px`);
    const details = document.querySelector(".more").querySelectorAll("p.cap").map((p) => p.textContent).filter((t) => t.startsWith("Sources: "));
    assert.deepEqual(details, ["Sources: review-one.example ↗, review-two.example ↗"], `${width}px: Details, once per site`);
  }
  // a page with nothing missing names nothing missing
  data.items = data.items.slice(1, 2);
  const { document } = await draw("compare", data, { width: 375 });
  assert.deepEqual(confirmEntries(document), ["Prices of configurations other than the base model"]);
  assert.equal(document.getElementById("missing"), null);
});

// A comparison's headline was free text. One said two reviews per laptop were found that its cells showed as missing;
// the next, asked for the verdict, gave none ("Maker's featured laptops include the 13 Pro, 12 and 16; two independent
// reviews per model were not found in the pages read.") and named the missing reviews right above the line that names
// them. The page writes that line itself, from its own sorts and the cells of the rows it draws, and a "lede" in
// data.json is not drawn: a sort names the row it puts first only when every row drawn shows a fresh value for it.
test("compare: the line under the title names what the cells decide, from the page's own sorts, never a stored lede", async () => {
  const at = (v, url) => ({ v, src: "Maker", url: `https://maker.example/${url}`, date: DAY });
  const laptops = () => ({
    title: "Three laptops",
    lede: "Maker's featured laptops include the 13 Pro, 12 and 16; two independent reviews per model were not found in the pages read.",
    sort: [{ key: "price", label: "Starting price, low to high", dir: "asc" }, { key: "weight", label: "Weight, light first", dir: "asc" },
      { key: "battery", label: "Battery, largest first", dir: "desc" }],
    columns: [{ key: "cpu", label: "CPU", type: "text" }, { key: "battery", label: "Battery", type: "text" }, { key: "weight", label: "Weight", type: "text" },
      { key: "price", label: "Starting price", type: "price" }, { key: "reviews", label: "Independent reviews", type: "text" }],
    items: [
      item("13-pro", "Maker Laptop 13 Pro", { cpu: at("Chip Ultra 5", "13pro?tab=specs"), battery: at("74.45 Wh", "13pro?tab=specs"),
        weight: at("1.41 kg (no cards); 1.44 kg (four cards)", "13pro?tab=specs"), price: at("€1,349", "13pro/configure"), reviews: { note: "two independent reviews not found" } }),
      item("12", "Maker Laptop 12", { cpu: at("Chip 3", "12?tab=specs"), battery: at("50 Wh", "12?tab=specs"), weight: at("1.3 kg", "12?tab=specs"),
        price: at("€619", "12/configure"), reviews: { note: "two independent reviews not found" } }),
      item("16", "Maker Laptop 16", { cpu: at("Chip AI 5", "16?tab=specs"), battery: at("85 Wh", "16?tab=specs"), weight: at("2.10 kg", "16?tab=specs"),
        price: at("€1,409", "16/configure"), reviews: { note: "two independent reviews not found" } }),
    ],
  });
  const lede = async (data, options = {}) => {
    const { document } = await draw("compare", data, options);
    const el = document.getElementById("lede");
    return { text: el.textContent, hidden: el.hidden, document };
  };
  for (const width of [1280, 375]) {
    const { text, hidden, document } = await lede(laptops(), { width });
    assert.equal(text, "Lowest starting price and lowest weight: Maker Laptop 12 · Highest battery: Maker Laptop 16", `${width}px`);
    assert.equal(hidden, false, `${width}px`);
    // the missing reviews are named once, under "Still to confirm", never by the headline
    assert.deepEqual(confirmEntries(document), ["Maker Laptop 13 Pro, Maker Laptop 12 and Maker Laptop 16: Independent reviews (two independent reviews not found)"], `${width}px`);
    for (const id of ["title", "lede"]) assert.doesNotMatch(document.getElementById(id).textContent, /independent review|featured/i, `${width}px: #${id}`);
    assert.doesNotMatch(document.body.textContent, /featured/, `${width}px`);
  }
  // a tie names every row it puts first
  const tie = laptops();
  tie.items[0].facts.price = at("€619", "13pro/configure");
  assert.equal((await lede(tie)).text, "Lowest starting price: Maker Laptop 13 Pro and Maker Laptop 12 · Lowest weight: Maker Laptop 12 · Highest battery: Maker Laptop 16");
  // a row without the value, or with one that may have changed, decides nothing for that sort
  const gap = laptops();
  gap.items[2].facts.weight = { note: "weight not found on maker.example's page" };
  gap.items[0].facts.price = { ...gap.items[0].facts.price, asof: "2026-01-05" };
  assert.equal((await lede(gap)).text, "Highest battery: Maker Laptop 16");
  // values all the same decide nothing, and with nothing decided there is no line
  const same = laptops();
  same.sort = [same.sort[0]];
  for (const i of same.items) i.facts.price = at("€999", "configure");
  assert.deepEqual(await lede(same).then(({ text, hidden }) => ({ text, hidden })), { text: "", hidden: true });
  const none = laptops();
  none.sort = [];
  assert.deepEqual(await lede(none).then(({ text, hidden }) => ({ text, hidden })), { text: "", hidden: true });
  // under a stated limit it speaks of the rows drawn: the one over the limit is not among them until "All"
  const limited = laptops();
  limited.filter = { key: "price", max: 1400, label: "€1,400 or less", rest: "over €1,400" };
  assert.equal((await lede(limited)).text, "Lowest starting price and lowest weight: Maker Laptop 12 · Highest battery: Maker Laptop 13 Pro");
  assert.equal((await lede(limited, { search: "?show=all" })).text, "Lowest starting price and lowest weight: Maker Laptop 12 · Highest battery: Maker Laptop 16");
});

// A new chat asked for a comparison "from what you already know, without browsing", and every row said "checked 1 Mar
// 2025 on maker.example ↗": the turn gave each value an address and a day nobody read, since the starter had no honest
// form for what Octo knows. On a page that says it is from memory ("from": "memory"), each value reads "<value>, not
// checked", as a ranked row's value without a source does, nothing cites a page or a day (also when the data still
// gives one), and the line under its title says so, at every width.
test("compare: a page from what Octo knows reads each value \"not checked\", cites nothing, and says so under its title", async () => {
  const data = {
    title: "Maker Laptop 13 vs 16",
    lede: "The 16 is the bigger one, with room for a graphics card",
    from: "memory",
    sort: [{ key: "price", label: "Price, low to high", dir: "asc" }],
    columns: [{ key: "display", label: "Display", type: "text" }, { key: "weight", label: "Weight", type: "text" }, { key: "price", label: "Price", type: "price" }],
    items: [
      item("13", "Maker Laptop 13", {
        display: { v: "13.5 in" },
        weight: { v: "about 1.3 kg", src: "Maker", url: "https://maker.example/products/laptop13-gen1", date: "2025-03-01" },
        price: { v: "from about $1,000" },
      }, { sources: [{ name: "Maker", url: "https://maker.example/products/laptop13" }], more: [{ label: "Ports", fact: { v: "4 expansion cards", src: "Maker", url: "https://maker.example/x", date: "2025-03-01" } }] }),
      item("16", "Maker Laptop 16", { display: { v: "16 in" }, weight: { v: "about 2.1 kg" }, price: { note: "today's price not known" } }, { found: "maker.example" }),
    ],
    unchecked: ["Today's prices and configurations"],
  };
  for (const width of [1280, 375]) {
    const { document } = await draw("compare", data, { width, search: "?open=13" });
    assert.equal(document.getElementById("lede").textContent, "From what Octo knows; nothing checked.", `${width}px: that line, and not the stored lede`);
    const thirteen = rowText(document, "option:13");
    for (const value of ["13.5 in", "about 1.3 kg", "from about $1,000"]) assert.ok(thirteen.includes(`${value}, not checked`), `${width}px: ${value}: ${thirteen}`);
    const sixteen = rowText(document, "option:16");
    assert.match(sixteen, /16 in, not checked.*about 2\.1 kg, not checked/, `${width}px: ${sixteen}`);
    assert.doesNotMatch(sixteen, /Still missing|Not known/, `${width}px: nothing was looked for, and nothing is said twice: ${sixteen}`);
    assert.deepEqual(confirmEntries(document), ["Maker Laptop 16: Price (today's price not known)", "Today's prices and configurations"], `${width}px`);
    if (width >= 760) {
      assert.match(sixteen, /Unknown/, `${width}px: ${sixteen}`);
      assert.doesNotMatch(sixteen, /today's price not known/, `${width}px: said once, under "Still to confirm": ${sixteen}`);
    }
    const page = document.body.textContent.replace(/\s+/g, " ");
    assert.doesNotMatch(page, /checked \d|seen \d|maker\.example|Sources|search result|Mar 2025/, `${width}px: nothing cites a page or a day: ${page}`);
    assert.match(page, /4 expansion cards, not checked/, `${width}px: Details too`);
    assert.match(document.getElementById("notes").textContent, /Still to confirm\s*Maker Laptop 16: Price \(today's price not known\)Today's prices and configurations/);
  }
});

// A page from what Octo knows that still gave its rows a store offered "Check all prices" under "nothing checked": a
// press failed with no store link to read, or drew "checked just now" under that lede. Under a filter, every row was
// listed apart as "Price unknown" while showing its price. Such a page offers no check, draws no check a binder kept,
// and lists every row with its value, with no filter.
test("compare: a page from what Octo knows offers no price check, draws none, and lists every row under no filter", async () => {
  const data = {
    title: "Maker Laptop 13 vs 16",
    lede: "The 16 is the bigger one.",
    from: "memory",
    columns: [{ key: "display", label: "Display", type: "text" }, { key: "price", label: "Price", type: "price" }],
    filter: { key: "price", max: 1500, label: "Under $1,500", rest: "over $1,500" },
    items: [
      item("13", "Maker Laptop 13", { display: { v: "13.5 in" }, price: { v: "$1,099" } }, { store: { name: "Maker", readable: true } }),
      item("16", "Maker Laptop 16", { display: { v: "16 in" }, price: { v: "$1,399" } }, { store: { name: "Maker", readable: true } }),
    ],
  };
  const offer = { type: "offer", ref: "option:13", price: { amount: 1409, currency: "EUR" }, seller: { name: "Maker" }, handoff: { url: "https://maker.example/13" },
    prov: { source: "maker.example", lane: "local", observed_at: new Date().toISOString(), ttl_s: 3600 } };
  const client = () => ({ on() {}, ready: Promise.resolve({ connected: true, names: ["read_offer"] }), names: ["read_offer"], isPending: () => false,
    records: (ref) => (ref === "option:13" ? [offer] : []), expired: () => false });
  for (const width of [1280, 375]) {
    const { document } = await draw("compare", data, { width, bind: client });
    assert.equal(document.getElementById("bar").textContent, "", `${width}px: no check and no filter to press`);
    assert.deepEqual(rows(document), { within: ["option:13", "option:16"], apart: [], heading: null }, `${width}px`);
    assert.match(rowText(document, "option:13"), /\$1,099, not checked/, `${width}px`);
    assert.match(rowText(document, "option:16"), /\$1,399, not checked/, `${width}px`);
    const page = document.body.textContent.replace(/\s+/g, " ");
    assert.doesNotMatch(page, /checked just now|€1,409|Price unknown|None is known|stores? don't allow/, `${width}px: ${page}`);
  }
});

// A value looked for on a page and not found there said "Not found · checked … ↗" on its row, above a line of what was
// missing that left it out: one card used the words for two things. It is named once, under "Still to confirm", with
// the page it was looked for on; the desktop table keeps its cell, which reads "Unknown".
test("compare on a phone: a missing value that can still be checked or opened stays on its row, and one looked for is named with its page", async () => {
  const data = laptopsData();
  data.columns[3] = { key: "price", label: "Price", type: "price" };
  data.sort = [{ key: "price", label: "Price, low to high", dir: "asc" }];
  data.items = [
    // one reason for two values: said once
    item("pro", "Maker Laptop Pro", { cpu: MAKER("Chip Ultra Series 3", "pro"), battery: { note: "maker.example did not answer" }, price: { v: "€1,349", src: "Shop", url: "https://shop.example/pro", date: DAY },
      weight: { note: "maker.example did not answer" } }),
    // a store that can be opened (no binder): "Price unknown · Open Shop ↗" stays on the right; notes that only say a
    // value is missing are not repeated
    item("air", "Maker Laptop Air", { cpu: MAKER("Chip Series 3", "air"), price: { note: "not read yet" }, battery: { note: "Battery not checked." }, weight: { note: "Unknown" } },
      { store: { name: "Shop", url: "https://shop.example/air", readable: true } }),
    // the maker's page was read and the weight was not found there: named once, with the page it was looked for on
    item("max", "Maker Laptop Max", { cpu: MAKER("Other Chip AI 300 Series", "max"), weight: { src: "Maker", url: "https://maker.example/max/specs", date: DAY, viewer: "server fetch" }, battery: { v: "85 Wh", url: "https://maker.example/max" } }),
    // two values looked for on one page share it, and a note that says why stays beside it
    item("mini", "Maker Laptop Mini", { cpu: MAKER("Chip Series 2", "mini"), battery: { src: "Maker", url: "https://maker.example/mini/specs", date: DAY, viewer: "server fetch" },
      weight: { src: "Maker", url: "https://maker.example/mini/specs", date: DAY, viewer: "server fetch" }, reviews: { src: "Maker", url: "https://maker.example/mini", date: DAY, viewer: "server fetch", note: "looked in its press section" } }),
  ];
  const { document } = await draw("compare", data, { width: 375 });
  const line = (name) => missingEntry(document, name)?.textContent ?? "";
  assert.equal(line("Maker Laptop Pro"), "Maker Laptop Pro: Battery and Weight (maker.example did not answer), Two independent reviews");
  assert.equal(line("Maker Laptop Air"), "Maker Laptop Air: Battery, Weight, Two independent reviews");
  assert.match(rowText(document, "option:air"), /Price unknown · not read yet · Open Shop ↗/, "the store link stays on the right");
  const max = rowText(document, "option:max");
  // a value with no source reads "<value>, not checked", and keeps where to check
  assert.match(max, /Battery85 Wh, not checked · where to check ↗/, `a value without its source keeps where to check: ${max}`);
  assert.match(line("Maker Laptop Max"), /^Maker Laptop Max: Weight \(not found · checked 27 Oct( 2026)? on maker\.example ↗\), Price, Two independent reviews$/, max);
  // what is missing is named once, under "Still to confirm": never also on the row, as "Still missing" or "Not found"
  for (const ref of ["option:pro", "option:air", "option:max", "option:mini"]) {
    const card = rowText(document, ref);
    assert.doesNotMatch(card, /Still missing|Not found|not found/, `${ref}: ${card}`);
  }
  assert.equal(confirmEntries(document).length, 5, confirmEntries(document).join(" | "));
  assert.equal(confirmEntries(document)[4], "How each holds up after a year");
  assert.match(line("Maker Laptop Mini"), /^Maker Laptop Mini: Battery and Weight \(not found · checked 27 Oct( 2026)? on maker\.example ↗\), Price, Two independent reviews \(not found · looked in its press section · checked 27 Oct( 2026)? on maker\.example ↗\)$/, line("Maker Laptop Mini"));
  // the page it was looked for on is a link to that page
  const links = missingEntry(document, "Maker Laptop Mini").querySelectorAll("a").map((a) => a.getAttribute("href"));
  assert.deepEqual(links, ["https://maker.example/mini/specs", "https://maker.example/mini"], links.join(" "));
  // the wide table keeps a cell for each, which reads "Unknown", beside the same entries
  const { document: wide } = await draw("compare", data, { width: 1280 });
  const maxWide = rowText(wide, "option:max");
  assert.match(maxWide, /Unknown/, maxWide);
  assert.doesNotMatch(maxWide, /Not found|maker\.example\/max\/specs/, maxWide);
  assert.deepEqual(confirmEntries(wide), confirmEntries(document));
  assert.equal(wide.getElementById("missing"), null);
});

// A phone row folded a price into its line of what is missing until the binder answered, then moved it to the right of the
// row with its store link: the row changed shape under the reader. A price whose store can be opened or checked stays
// on the row from the first view, and the link joins it there.
test("compare on a phone: a price whose store can be opened keeps its place while the binder answers", async () => {
  let answer;
  const ready = new Promise((resolve) => { answer = resolve; });
  const client = () => ({ on() {}, ready, isPending: () => false, records: () => [], expired: () => false });
  const page = await draw("compare", compareData(), { width: 375, search: "?show=all", bind: client });
  const right = () => rowText(page.document, "option:blocked");
  assert.match(right(), /Price unknown · shop-two\.example blocks automated price checks/, `on the right of the row: ${right()}`);
  assert.doesNotMatch(right(), /Still missing:.*Price/, right());
  answer({ connected: true, names: [] });
  assert.ok(await until(() => /Open Shop Two ↗/.test(right()), 1000), `the store link joins it: ${right()}`);
  assert.match(right(), /Price unknown · shop-two\.example blocks automated price checks · Open Shop Two ↗/);
  assert.doesNotMatch(right(), /Still missing:.*Price/, right());
});

// A check that could not read one row's store ("the store asks for a login") said why in the wide table, but a phone
// row whose store link is not https folded the price into its line of what is missing and lost the reason.
test("compare on a phone: a store a check could not read keeps its reason on the row", async () => {
  const data = compareData();
  data.items = [data.items[0], item("login", "Login Model", {}, { store: { name: "Shop Three", url: "http://shop-three.example/login", readable: true } })];
  const blocked = { type: "claim", cid: "clm_login", ref: "option:login", attr: "price", value: null, status: "uncertain", basis: "live", confidence: "low",
    note: "the store asks for a login", prov: { source: "shop-three.example", lane: "local", observed_at: new Date().toISOString(), ttl_s: 3600 } };
  const client = () => ({ on() {}, ready: Promise.resolve({ connected: true, names: ["read_offer"] }), names: ["read_offer"], isPending: () => false,
    records: (ref) => (ref === "option:login" ? [blocked] : []), expired: () => false });
  for (const width of [375, 1280]) {
    const { document } = await draw("compare", data, { width, search: "?show=all", bind: client });
    const row = rowText(document, "option:login");
    assert.match(row, /(Price u|U)nknown · the store asks for a login/, `${width}px: ${row}`);
    assert.doesNotMatch(row, /Still missing:.*Price/, `${width}px: ${row}`);
  }
});

// A column without a label (which `instafy bind check` accepts) made a phone row read "Not found yet: undefined".
test("compare on a phone: a column without a label is named by its key", async () => {
  const data = laptopsData();
  data.columns = [{ key: "cpu", label: "CPU", type: "text" }, { key: "colour", type: "text" }];
  const { document } = await draw("compare", data, { width: 375 });
  assert.deepEqual(confirmEntries(document), ["Maker Laptop Pro, Maker Laptop Air and Maker Laptop Max: colour", "How each holds up after a year"]);
  assert.doesNotMatch(document.body.textContent, /undefined/);
});

// Each redraw of a comparison (Details, Sort by, a live price, the binder's one-minute refresh) emptied the list and
// then read the page's width: measured with an empty list the page is as short as its header, so a phone reader
// scrolled down landed back at the top. The width is read while the list still holds its rows.
test("compare: a redraw reads the page's width while the list still holds its rows", async () => {
  const page = await draw("compare", laptopsData(), { width: 375 });
  const main = page.document.querySelector("main");
  const list = page.document.getElementById("list");
  const seen = [];
  Object.defineProperty(main, "clientWidth", { get: () => { seen.push(list.childNodes.length); return 375; } });
  page.site.render();
  assert.ok(seen.length > 0, "the redraw reads the width");
  assert.ok(seen.every((n) => n > 0), `the list held its rows each time the width was read: ${seen.join(", ")}`);
});

// A comparison sorted by a value no row had (every weight unknown): a phone showed "Weight unknown" on the right of
// every row, and the page's main criterion was a column of unknowns. A sort whose column no row has a value for is
// left out; one some rows have stays, with the rows without it listed last, and so does one in words.
test("compare: a sort by a column no row has a value for is left out", async () => {
  const laptop = (ref, battery, price) => item(ref, `Laptop ${ref.toUpperCase()}`, {
    cpu: { v: "8 cores", src: "Maker", url: `https://maker.example/${ref}`, date: DAY },
    weight: { note: "not on the maker's page" },
    ...(battery ? { battery: { v: battery, src: "Review", url: `https://review.example/${ref}`, date: DAY } } : {}),
    price: price ? { v: price, src: "Shop", url: `https://shop.example/${ref}`, date: DAY } : { note: "no price on the shop's page" },
  });
  const laptops = (items, sort) => ({
    title: "Laptops", lede: "", sort, items,
    columns: [{ key: "cpu", label: "CPU", type: "text" }, { key: "weight", label: "Weight", type: "text" },
      { key: "battery", label: "Battery", type: "text" }, { key: "price", label: "Price", type: "price" }],
  });
  const weight = { key: "weight", label: "Weight, light first", dir: "asc" };
  const battery = { key: "battery", label: "Battery, longest first", dir: "desc" };
  const price = { key: "price", label: "Price, low to high", dir: "asc" };
  const shownOnTheRight = (document) => document.querySelectorAll(".sortv").map((el) => el.querySelector(".v")?.textContent ?? el.textContent);

  // three laptops, no weight known: no row ends in "Weight unknown"; the page names the weight once, with why
  const three = laptops([laptop("a", "10 h", "€900"), laptop("b", "14 h", "€1,100"), laptop("c", "12 h", "€1,000")], [weight]);
  let { document } = await draw("compare", three, { width: 390 });
  assert.deepEqual(shownOnTheRight(document), [], "nothing on the right of the rows");
  assert.deepEqual(confirmEntries(document), ["Laptop A, Laptop B and Laptop C: Weight (not on the maker's page)"]);
  // a sort the rows have takes the right of each row instead
  ({ document } = await draw("compare", { ...three, sort: [weight, battery] }, { width: 390 }));
  assert.deepEqual(shownOnTheRight(document), ["10 h", "14 h", "12 h"]);

  // five laptops: "Sort by" offers only the sorts the rows have, and the first of those orders the rows
  const five = laptops([laptop("a", "10 h", "€900"), laptop("b", "14 h", "€1,100"), laptop("c", "12 h", "€1,000"),
    laptop("d", null, "€800"), laptop("e", "9 h", "€700")], [weight, battery, price]);
  ({ document } = await draw("compare", five));
  assert.deepEqual(document.getElementById("f-sort").querySelectorAll("option").map((o) => o.getAttribute("value")), ["battery", "price"]);
  assert.deepEqual(rows(document).within, ["option:b", "option:c", "option:a", "option:e", "option:d"], "longest battery first");
  assert.match(document.getElementById("list").textContent, /1 without a battery is listed last\./);
  // five laptops whose data asks for a sort, with one sort left: it still orders the rows, with no "Sort by" of one
  const byPrice = laptops([laptop("b", "14 h", "€1,100"), laptop("a", "10 h", "€900"), laptop("c", "12 h", null),
    laptop("d", null, "€800"), laptop("e", "9 h", "€700")], [price, weight]);
  ({ document } = await draw("compare", byPrice));
  assert.equal(document.getElementById("f-sort"), null, "no Sort by");
  assert.deepEqual(rows(document).within, ["option:e", "option:d", "option:a", "option:b", "option:c"], "cheapest first");
  assert.match(document.getElementById("list").textContent, /1 without a price is listed last\./);

  // a main criterion in words that the rows have stays on the right of each row
  const verdicts = {
    ...three,
    sort: [{ key: "verdict", label: "Verdict" }],
    columns: [...three.columns, { key: "verdict", label: "Verdict", type: "text" }],
    items: three.items.map((i, n) => ({ ...i, facts: { ...i.facts, verdict: { v: ["Best overall", "Best value", "Lightest"][n], src: "Review", url: `https://review.example/${n}`, date: DAY } } })),
  };
  ({ document } = await draw("compare", verdicts, { width: 390 }));
  assert.deepEqual(shownOnTheRight(document), ["Best overall", "Best value", "Lightest"]);

  // a sort written as one entry instead of a list orders nothing, and the page still draws
  ({ document } = await draw("compare", { ...three, sort: price }, { width: 390 }));
  assert.deepEqual(rows(document).within, ["option:a", "option:b", "option:c"]);
  assert.deepEqual(shownOnTheRight(document), []);

  // a price nobody has read but a store can check stays: the check's price lands where it is shown now
  const unread = laptops(["a", "b"].map((ref) => item(ref, `Laptop ${ref}`, { price: { note: "not read yet" } },
    { store: { name: "Shop", url: `https://shop.example/${ref}`, readable: true } })), [price]);
  ({ document } = await draw("compare", unread, { width: 390 }));
  assert.equal(document.querySelectorAll(".sortv").length, 2);
});

// Two builds of a comparison of three laptops wrote every column as text and no "sort", so the page said nothing under
// its title, although every row had its starting price ("From €619") and its weight ("1.3kg"). `instafy bind check`
// names the columns that read as a number; with an entry for each amount the person compares by among them, the line
// names the cheapest and the lightest, read as a sort reads them: the first number in each value. Under 5 options no
// row moves, and a phone shows the first entry's value on each row.
test("compare: with an entry for each amount the person compares by, the line under the title names the cheapest and the lightest", async () => {
  const at = (v, page) => ({ v, src: "Maker", url: `https://maker.example/${page}`, date: DAY });
  const built = () => ({
    title: "Three laptops",
    columns: [{ key: "cpu", label: "CPU", type: "text" }, { key: "weight", label: "Weight", type: "text" }, { key: "price", label: "Starting price", type: "text" },
      { key: "reviews", label: "Independent reviews", type: "text" }],
    items: [
      item("13-pro", "Maker Laptop 13 Pro", { cpu: at("Chip Ultra 5", "13pro?tab=specs"), weight: at("1.4 kg", "13pro?tab=specs"), price: at("€1,349", "13pro/configure"),
        reviews: at("Review One · Review Two", "13pro/reviews") }),
      item("12", "Maker Laptop 12", { cpu: at("Chip 3", "12?tab=specs"), weight: at("1.3kg", "12?tab=specs"), price: at("From €619", "12/configure"),
        reviews: { note: "two independent reviews not found" } }),
      item("16", "Maker Laptop 16", { cpu: at("Chip AI 300", "16?tab=specs"), weight: at("2.1 or 2.4 kg", "16?tab=specs"), price: at("From €1,409", "16/configure"),
        reviews: { note: "two independent reviews not found" } }),
    ],
  });
  // as built: nothing under the title, and the check names the columns that read as a number
  const asBuilt = await draw("compare", built());
  const site = asBuilt.site;
  let document = asBuilt.document;
  assert.equal(document.getElementById("lede").textContent, "");
  assert.equal(document.getElementById("lede").hidden, true);
  assert.deepEqual(unsortedNumbers(built()).map((c) => c.label), ["CPU", "Weight", "Starting price"]);
  // each value is read by its first number, on the page and by the check alike
  for (const [v, n] of [["From €619", 619], ["1.3kg", 1.3], ["€1,349", 1349], ["From €1,409", 1409], ["1.4 kg", 1.4], ["2.1 or 2.4 kg", 2.1]]) {
    assert.equal(site.known(at(v, "specs")), n, v);
    assert.equal(knownNumber(at(v, "specs")), n, v);
  }

  // an entry for the price and one for the weight, the amounts the person compares by: the CPU's number is a name's
  const sorted = { ...built(), sort: [{ key: "price", label: "Starting price, low to high", dir: "asc" }, { key: "weight", label: "Weight, light first", dir: "asc" }] };
  assert.deepEqual(unsortedNumbers(sorted), []);
  for (const width of [1280, 375]) {
    ({ document } = await draw("compare", sorted, { width }));
    assert.equal(document.getElementById("lede").textContent, "Lowest starting price and lowest weight: Maker Laptop 12", `${width}px`);
    assert.equal(document.getElementById("lede").hidden, false, `${width}px`);
    // three options keep the order they were written in
    assert.deepEqual(rows(document).within, ["option:13-pro", "option:12", "option:16"], `${width}px`);
  }
  // a phone's row shows the first entry's value beside its name, so the skill's "no row moves" is all a sort does there
  assert.deepEqual(document.querySelectorAll(".sortv").map((el) => el.textContent.split(" · ")[0]), ["€1,349", "From €619", "From €1,409"]);
  // the cheapest and the lightest apart
  const lighter = structuredClone(sorted);
  lighter.items[0].facts.weight = at("1.2kg", "13pro?tab=specs");
  ({ document } = await draw("compare", lighter, { width: 375 }));
  assert.equal(document.getElementById("lede").textContent, "Lowest starting price: Maker Laptop 12 · Lowest weight: Maker Laptop 13 Pro");
});

test("ranked: a stated limit lists apart the rows whose price is unknown", async () => {
  const data = {
    title: "Top three",
    lede: "Only Option A is known to be under $140.",
    filter: { key: "price", max: 140, label: "Under $140" },
    items: [
      { ref: "option:a", rank: 1, name: "Option A", price: { v: "$129", src: "Shop", url: "https://shop.example/a", date: DAY } },
      { ref: "option:b", rank: 2, name: "Option B", price: { note: "not sold online" } },
      { ref: "option:c", rank: 3, name: "Option C", price: { v: "TBD", src: "Shop", url: "https://shop.example/c", date: DAY } },
      { ref: "option:d", rank: 4, name: "Option D", price: { v: "$199", src: "Shop", url: "https://shop.example/d", date: DAY } },
    ],
  };
  const { document } = await draw("ranked", data);
  assert.deepEqual(rows(document), { within: ["option:a"], apart: ["option:b", "option:c"], heading: "Price unknown" });
  assert.match(rowText(document, "option:b"), /Price unknown · not sold online/);
  assert.doesNotMatch(rowText(document, "option:c"), /TBD/);
  assert.match(document.getElementById("list").textContent, /1 hidden · Show all/);
});

// A price as its shop writes it: German, French and Swiss shops group thousands with ".", a space or "'" and write
// cents after ",". "1.299,00 €" is over €600, never 1.299 € within it; "549,99 €" is within it, never 54,999 €.
const WRITTEN = [
  ["1.299,00 €", 1299], ["€1.099", 1099], ["1 199 €", 1199], ["1 249 €", 1249], ["1 049 €", 1049],
  ["CHF 1'299.–", 1299], ["€1,149.00", 1149], ["$1,299", 1299], ["1.299.000 Ft", 1299000], ["549,99 €", 549.99],
  ["€599.99", 599.99], ["8.000 Pa", 8000], ["6,000 Pa", 6000], ["4.6 of 5", 4.6], ["0.125 in", 0.125], ["10,5 cm", 10.5],
  ["12345.678", 12345.678], ["2 3-year plans", 2], ["180 min", 180], ["-5 °C", -5],
];

test("a price as its shop writes it is that amount: 1.299,00 € and 1 199 € are over €600, 549,99 € is within it", async () => {
  const priced = (ref, v) => item(ref, ref, { price: { v, src: "Shop", url: `https://shop.example/${ref}`, date: DAY } });
  const data = compareData();
  data.items = [priced("de", "1.299,00 €"), priced("dot", "€1.099"), priced("space", "1 199 €"), priced("narrow", "1 049 €"), priced("cents", "549,99 €"), priced("swiss", "CHF 1'299.–")];
  for (const width of [1280, 390]) {
    const { document } = await draw("compare", data, { width });
    assert.deepEqual(rows(document), { within: ["option:cents"], apart: [], heading: null }, `${width}px`);
    assert.match(document.getElementById("list").textContent, /5 more over €600 · Show/);
  }
  const ranked = { title: "Top two", lede: "", filter: { key: "price", max: 600, label: "€600 or less" }, items: [
    { ref: "option:a", rank: 1, name: "Option A", price: { v: "1.299 €", src: "Shop", url: "https://shop.example/a", date: DAY } },
    { ref: "option:b", rank: 2, name: "Option B", price: { v: "549,99 €", src: "Shop", url: "https://shop.example/b", date: DAY } },
  ] };
  assert.deepEqual(rows((await draw("ranked", ranked)).document), { within: ["option:b"], apart: [], heading: null });
  // the page and `instafy bind check` read every number the same way
  const { site } = await draw("compare", compareData());
  for (const [v, n] of WRITTEN) {
    assert.equal(site.num({ v }), n, `the page reads "${v}" as ${n}`);
    assert.equal(knownNumber({ v, src: "Shop", url: "https://shop.example/x", date: DAY }), n, `the check reads "${v}" as ${n}`);
  }
});

test("site.within: only a value the page shows is within a limit; everything unknown is 'unknown', never 'in'", async () => {
  const { site } = await draw("compare", compareData());
  const limit = { key: "price", max: 600 };
  const fact = (extra) => ({ src: "Shop", url: "https://shop.example/x", date: DAY, ...extra });
  const offer = (amount, at = new Date().toISOString()) => ({ type: "offer", ref: "option:x", price: { amount, currency: "EUR" }, prov: { observed_at: at, source: "shop.example" } });
  const claim = (status, value = null) => ({ type: "claim", ref: "option:x", attr: "price", status, value, prov: { observed_at: new Date().toISOString(), source: "shop.example" } });
  const cases = [
    ["a sourced price under the limit", fact({ v: "€549" }), "in"],
    ["a sourced price over it", fact({ v: "€699" }), "out"],
    ["exactly the limit", fact({ v: "€600" }), "in"],
    ["an estimate shown as one", { v: "about €500", est: true }, "in"],
    ["no fact at all", null, "unknown"],
    ["a page read without the price", fact({}), "unknown"],
    ["a note only", { note: "the shop blocks price checks" }, "unknown"],
    ["a dash", fact({ v: "—" }), "unknown"],
    ["n/a", fact({ v: "n/a" }), "unknown"],
    ["unknown", fact({ v: "Unknown" }), "unknown"],
    ["a price without its page", { v: "€399" }, "unknown"],
    ["a price only a web search gave", fact({ v: "€549", viewer: "provider search" }), "unknown"],
    ["text without a number", fact({ v: "ask in store" }), "unknown"],
    ["a live offer", offer(579), "in"],
    ["a check that could not read it", claim("uncertain"), "unknown"],
    ["a check that did not find it", claim("not_found"), "unknown"],
  ];
  for (const [what, value, expected] of cases) assert.equal(site.within(value, limit), expected, what);
  assert.equal(site.within(fact({ v: "€549" }), { key: "price", min: 550 }), "out", "a lower limit");
  assert.equal(site.within(fact({ v: "€549" }), null), "in", "no filter: every row is in");
  const parts = site.byFilter([{ id: 1, f: fact({ v: "€549" }) }, { id: 2, f: fact({}) }, { id: 3, f: fact({ v: "€700" }) }], limit, (r) => r.f);
  assert.deepEqual(JSON.parse(JSON.stringify(parts)), { in: [{ id: 1, f: fact({ v: "€549" }) }], unknown: [{ id: 2, f: fact({}) }], out: [{ id: 3, f: fact({ v: "€700" }) }] });
  // the generic check reads a seed fact the way the page draws it
  for (const [what, value] of cases) if (!value || !value.prov) assert.equal(knownNumber(value), site.known(value), `check and page agree: ${what}`);
});

// A blank page wrote its cards as site.h("article", { className: "card" }, …) and its links as site.h("a", { href,
// target: "_blank", rel: "noopener" }, "Official site"). site.h read only class, id, text, attrs and on, so the cards
// were unstyled and the links plain text, while the reply said the page links to both sites.
test("site.h takes className and plain attributes, so a link is a link, and never sets what could run script", async () => {
  const { site } = await draw("blank", null);
  const errors = [];
  const listeners = [];
  const saved = { error: console.error, listen: Element.prototype.addEventListener };
  console.error = (...args) => errors.push(args.join(" "));
  Element.prototype.addEventListener = function (type, fn) { listeners.push([this.tagName, type, typeof fn]); };
  try {
    const card = site.h("article", { className: "card", "data-ref": "visit:hours" },
      site.h("a", { href: "https://shop.example/en/", target: "_blank", rel: "noopener" }, "Official site"));
    assert.equal(card.className, "card");
    assert.equal(card.getAttribute("data-ref"), "visit:hours");
    const link = card.children[0];
    assert.deepEqual([link.tagName, link.attrs.href, link.attrs.target, link.attrs.rel, link.textContent],
      ["A", "https://shop.example/en/", "_blank", "noopener", "Official site"]);
    // an address on the page itself, mail and phone; class and className together; a second argument that is a child
    assert.equal(site.h("a", { href: "#hours" }).attrs.href, "#hours");
    assert.equal(site.h("a", { href: "mailto:hello@shop.example" }).attrs.href, "mailto:hello@shop.example");
    assert.equal(site.h("a", { href: "tel:+15550100" }).attrs.href, "tel:+15550100");
    assert.equal(site.h("p", { "class": "cap", className: "trust" }).className, "cap trust");
    assert.equal(site.h("p", "Every day, 9:00–19:30").textContent, "Every day, 9:00–19:30");
    assert.deepEqual(errors, []);

    // what could run script is left out, through attrs too, and said in the console (`instafy preview check` lists it)
    const refused = [
      { href: "javascript:alert(1)" },
      { href: " JaVaScRiPt:alert(1)" },
      { attrs: { href: "javascript:alert(1)" } },
      { src: "data:text/html,<script>alert(1)</script>" },
      { onclick: "alert(1)" },
      { attrs: { onmouseover: "alert(1)" } },
      { srcdoc: "<script>alert(1)</script>" },
    ];
    for (const props of refused) {
      const el = site.h("a", props, "x");
      assert.deepEqual(Object.keys(el.attrs), [], JSON.stringify(props));
      assert.equal(el.textContent, "x");
    }
    assert.equal(errors.length, refused.length, errors.join("\n"));
    // an event takes a function: onClick works as on: {click} does
    site.h("button", { onClick: () => {}, on: { focus: () => {} } }, "Show");
    assert.deepEqual(listeners, [["BUTTON", "click", "function"], ["BUTTON", "focus", "function"]]);
  } finally {
    console.error = saved.error;
    Element.prototype.addEventListener = saved.listen;
  }
});

// site.h refused every address that was not http(s), mailto, tel or relative, through attrs too, which site.js 1.6.1
// had set: a QR code drawn from a canvas (data:image/…), a photo the person picked (blob:), a "text this plan" link
// (sms:) and an "Add to calendar" file the page made (blob: with download) lost their address.
test("site.h takes a picture or a file the page made itself and a text-message link, and still nothing that could run script", async () => {
  const { site } = await draw("blank", null);
  const errors = [];
  const saved = console.error;
  console.error = (...args) => errors.push(args.join(" "));
  try {
    const picture = "data:image/png;base64,iVBORw0KGgo=";
    const file = "blob:https://site.example/5f0c8f2e";
    assert.equal(site.h("img", { src: picture, alt: "QR code" }).attrs.src, picture);
    assert.equal(site.h("img", { attrs: { src: file } }).attrs.src, file);
    assert.equal(site.h("video", { src: file, poster: picture }).attrs.poster, picture);
    assert.equal(site.h("a", { href: "sms:+15550100?body=Plan" }, "Text it").attrs.href, "sms:+15550100?body=Plan");
    assert.equal(site.h("a", { href: file, download: "trip.ics" }, "Add to calendar").attrs.href, file);
    assert.equal(site.h("a", { attrs: { download: "trip.ics", href: file } }, "Add to calendar").attrs.href, file);
    assert.deepEqual(errors, []);
    // a page or a script by address is still left out: data: and blob: only as a picture, a video or a download
    const refused = [
      ["iframe", { src: picture }],
      ["iframe", { src: file }],
      ["object", { data: picture }],
      ["embed", { src: picture }],
      ["a", { href: "data:text/html,<script>alert(1)</script>", download: "page.html" }],
      ["a", { href: file }],
      ["img", { src: "data:text/html,<script>alert(1)</script>" }],
      ["img", { src: "javascript:alert(1)" }],
      ["a", { href: "vbscript:msgbox(1)" }],
    ];
    for (const [tag, props] of refused) {
      const el = site.h(tag, props);
      assert.equal(el.getAttribute(Object.keys(props)[0]), null, `${tag} ${JSON.stringify(props)}`);
    }
    assert.equal(errors.length, refused.length, errors.join("\n"));
  } finally {
    console.error = saved;
  }
});

// A blank page wrote site.start({ data: {}, render }): site.start took the object for the address of a data file, asked
// the site for "[object Object]", and the page showed "This page couldn't load its data" in place of what it drew.
test("site.start takes a page's data itself, as well as the address of its data file", async () => {
  APP.inline = `site.start({ data: { stops: ["Livraria Lello"] }, render: function (data) {
    document.getElementById("list").replaceChildren(site.h("h2", {}, data.stops[0]));
  } });`;
  APP.empty = `site.start({ data: {}, render: function () {
    site.head({ title: "Livraria Lello" });
    document.getElementById("list").replaceChildren(site.h("p", {}, "Every day, 9:00 AM–7:30 PM"));
  } });`;
  const errors = [];
  const saved = console.error;
  console.error = (...args) => errors.push(args.join(" "));
  try {
    const inline = await draw("inline", null);
    assert.equal(inline.document.getElementById("list").textContent, "Livraria Lello");
    const empty = await draw("empty", null);
    assert.equal(empty.document.getElementById("list").textContent, "Every day, 9:00 AM–7:30 PM");
    assert.doesNotMatch(empty.document.body.textContent, /couldn't load its data/);
    assert.deepEqual(errors, []);
  } finally {
    console.error = saved;
    delete APP.inline;
    delete APP.empty;
  }
});

// A page to share (a local test, Nov 7) wrote its two source links as site.link("Livraria Lello official site",
// "https://…"): the name first, where site.link takes the address first. Both showed as plain text, an address the
// person could not press, and the reply said "links to both official sites". site.link takes the https address from
// either argument; anything but an https address is still plain text.
test("site.link takes the https address from either argument, so a page to share shows its links", async () => {
  APP.share = `site.start({ data: null, render: function () {
    site.head({ title: "A visit to the bookshop", lede: "Open daily, 9:00 AM–7:30 PM." });
    document.getElementById("list").replaceChildren(
      site.h("article", { "class": "card" }, site.h("p", { text: "Daily, 9:00 AM–7:30 PM." }),
        site.link("The bookshop's own site", "https://bookshop.example/en/")),
      site.h("article", { "class": "card" }, site.h("p", { text: "Route not confirmed." }),
        site.link("https://metro.example/", "The metro's site")),
      site.h("p", {}, site.link("Not a link", "http://plain.example/"), " ", site.link("javascript:alert(1)", "Not one either")),
      site.h("p", {}, site.link(undefined, "https://named-only.example/")));
  } });`;
  try {
    const { document } = await draw("share", null);
    const links = document.getElementById("list").querySelectorAll("a").map((a) => [a.getAttribute("href"), a.textContent]);
    assert.deepEqual(links, [
      ["https://bookshop.example/en/", "The bookshop's own site ↗"],
      ["https://metro.example/", "The metro's site ↗"],
      // an address with no name to go with it is its own link's words
      ["https://named-only.example/", "https://named-only.example/ ↗"],
    ]);
    const text = document.getElementById("list").textContent.replace("https://named-only.example/ ↗", "");
    assert.doesNotMatch(text, /https:\/\//, `no address shown as words: ${text}`);
    assert.match(text, /Not a link/);
    assert.match(text, /Not one either/);
  } finally {
    delete APP.share;
  }
});

// A comparison's review note was cut at 100 characters, mid-sentence: "…Tom's Hardware pages had no page at the
// requested". A note longer than 100 characters ends at a whole word with "…": in the entry of what is missing under
// "Still to confirm", and the search result's site a row is named by.
test("compare: a note longer than 100 characters ends at a whole word, with \"…\"", async () => {
  const note = "No independent review was read; the two review sites named in the request had no page at the requested addresses.";
  const result = `${"long-name-".repeat(12)}example.net`;
  /** `shown` is `full` cut at a whole word: at most 100 characters, ending in "…". */
  const wholeWords = (shown, full, why) => {
    assert.ok(shown.endsWith("…") && shown.length <= 100, `${why}: ${shown}`);
    const kept = shown.slice(0, -1);
    assert.ok(full.startsWith(kept) && /[\s,.;:]/.test(full.charAt(kept.length)), `${why}: stops mid-word: ${shown}`);
  };
  const data = laptopsData();
  data.items = [
    item("pro", "Maker Laptop Pro", { cpu: MAKER("Chip Ultra Series 3", "pro"), reviews: { note } }),
    item("air", "Maker Laptop Air", { cpu: MAKER("Chip Series 3", "air") }, { found: result }),
  ];
  const { document: wide } = await draw("compare", data, { width: 1280, search: "?open=air" });
  const named = wide.getElementById("list").textContent.match(/Named in a search result on (.*?…)/)?.[1] ?? "";
  assert.ok(named.endsWith("…") && named.length <= 100 && result.startsWith(named.slice(0, -1)), `the result's site: ${named}`);
  for (const width of [1280, 375]) {
    const { document } = await draw("compare", data, { width });
    const line = missingEntry(document, "Maker Laptop Pro").textContent;
    wholeWords(line.match(/Two independent reviews \((.*?…)\)/)?.[1] ?? "", note, `${width}px: the entry of what is missing`);
    assert.doesNotMatch(rowText(document, "option:pro"), /No independent review/, `${width}px: said there, not in the row`);
  }
  // a note of 100 characters or fewer is shown whole
  data.items[0].facts.reviews = { note: note.slice(0, 98) };
  const { document: short } = await draw("compare", data, { width: 1280 });
  const entry = missingEntry(short, "Maker Laptop Pro").textContent;
  assert.ok(entry.includes(`(${note.slice(0, 98)})`), entry);
  assert.doesNotMatch(entry, /…/);
});

// A phone named the values of an item whose own page wasn't opened under "Not checked", and every other missing value
// under "Not found yet", also values nobody looked for, whose note said why in other words ("Laptop 12 product page
// and reviews not checked"): two headings, and the one a value got hung on how its note was worded. The page names
// every missing value once, under "Still to confirm", with its note; the wide table's cells read "Unknown".
test("compare: every missing value is named once, under \"Still to confirm\", with its note", async () => {
  const data = laptopsData();
  const unopened = { note: "its own page wasn't opened" };
  const notRead = (model) => ({ note: `${model} product page and reviews not checked` });
  data.columns = [{ key: "cpu", label: "CPU", type: "text" }, { key: "battery", label: "Battery", type: "text" }, { key: "weight", label: "Weight", type: "text" },
    { key: "price", label: "Price", type: "text" }, { key: "reviews", label: "Independent reviews", type: "text" }];
  data.items = [
    item("pro", "Maker Laptop Pro", { cpu: MAKER("Chip Ultra Series 3", "pro"), battery: MAKER("Up to 20 hours (the maker's claim)", "pro/battery"),
      weight: { src: "Maker", url: "https://maker.example/pro/specs", date: DAY, viewer: "server fetch" }, price: { note: "Not checked" }, reviews: { note: "Its own page wasn’t opened." } }),
    item("air", "Maker Laptop Air", { cpu: unopened, battery: unopened, weight: unopened, price: unopened, reviews: unopened }),
    item("12", "Maker Laptop 12", { cpu: notRead("Laptop 12"), battery: notRead("Laptop 12"), weight: notRead("Laptop 12"), price: notRead("Laptop 12"),
      reviews: { note: "Two independent reviews not checked" } }),
  ];
  const { document } = await draw("compare", data, { width: 375 });
  const line = (name) => missingEntry(document, name)?.textContent ?? "";
  assert.equal(line("Maker Laptop 12"), "Maker Laptop 12: CPU, Battery, Weight and Price (Laptop 12 product page and reviews not checked), Independent reviews (Two independent reviews not checked)");
  assert.equal(line("Maker Laptop Air"), "Maker Laptop Air: CPU, Battery, Weight, Price and Independent reviews (its own page wasn't opened)");
  assert.match(line("Maker Laptop Pro"), /^Maker Laptop Pro: Weight \(not found · checked 27 Oct( 2026)? on maker\.example ↗\), Price, Independent reviews \(Its own page wasn’t opened\)$/, line("Maker Laptop Pro"));
  assert.doesNotMatch(document.body.textContent, /Not found yet|Not checked:|not checked:|Still missing/);
  const { document: wide } = await draw("compare", data, { width: 1280 });
  const air = rowText(wide, "option:air");
  assert.equal((air.match(/Unknown/g) || []).length, 5, air);
  assert.doesNotMatch(air, /its own page/, air);
  assert.deepEqual(confirmEntries(wide), confirmEntries(document));
});

// The comparison of three e-readers said what it didn't find three times: "Still missing for <model>: Weight (I didn't
// find weight), …" under its headline, "Unknown · I didn't find weight" in each cell, and the build's own "Weight, price
// and the requested independent reviews were not found in the pages read." under "Still to confirm" (a local test,
// Nov 10). The page names each row's missing values once, first under "Still to confirm"; a note that is only Octo's
// own words for the value ("I didn't find weight") says nothing more; and each cell reads "Unknown".
test("compare: what a page didn't find is named once, under \"Still to confirm\", in Octo's words", async () => {
  const reader = (ref, name, storage) => item(ref, name, {
    screen: { v: "6 in", src: "Maker", url: `https://maker.example/${ref}`, date: DAY },
    storage: { v: storage, src: "Maker", url: `https://maker.example/${ref}`, date: DAY },
    weight: { note: "I didn't find weight" },
    price: { note: "I didn't find a price." },
    reviews: { note: `I didn't find two independent reviews for ${name}` },
  });
  const data = {
    title: "Three e-readers",
    sort: [{ key: "storage", label: "Storage", dir: "desc" }],
    columns: [{ key: "screen", label: "Screen", type: "text" }, { key: "storage", label: "Storage", type: "text" }, { key: "weight", label: "Weight", type: "text" },
      { key: "price", label: "Price", type: "text" }, { key: "reviews", label: "Independent reviews", type: "text" }],
    items: [reader("a", "Reader A", "16 GB"), reader("b", "Reader B", "32 GB")],
    unchecked: ["Reader A's page at its first address wasn't at the address Octo tried."],
  };
  for (const width of [1280, 375]) {
    const { document } = await draw("compare", data, { width });
    assert.deepEqual(confirmEntries(document), [
      "Reader A: Weight, Price, Independent reviews (I didn't find two independent reviews for Reader A)",
      "Reader B: Weight, Price, Independent reviews (I didn't find two independent reviews for Reader B)",
      "Reader A's page at its first address wasn't at the address Octo tried.",
    ], `${width}px`);
    assert.equal(document.getElementById("missing"), null, `${width}px: nothing under the headline`);
    assert.equal(document.getElementById("lede").textContent, "Highest storage: Reader B", `${width}px`);
    const page = document.body.textContent;
    assert.equal((page.match(/I didn't find weight|Still missing/g) || []).length, 0, `${width}px: ${page}`);
    for (const ref of ["option:a", "option:b"]) {
      const row = rowText(document, ref);
      assert.doesNotMatch(row, /didn't find|not found|Still/i, `${width}px: ${row}`);
      assert.equal((row.match(/Unknown/g) || []).length, width >= 760 ? 3 : 0, `${width}px: ${row}`);
    }
  }
});

// A column's label often carries its unit in brackets ("Weight (g)"), which `instafy bind check` leaves out when it reads
// a label. Compared with the brackets, Octo's own words for a missing value ("I didn't find weight") and a note that only
// says the value isn't checked ("Price not checked") read as more than the label, and the page said the value twice:
// "Weight (g) (I didn't find weight)".
test("compare: a label's unit in brackets never makes \"Still to confirm\" say a missing value twice", async () => {
  const reader = (ref, name) => item(ref, name, {
    screen: { v: "6 in", src: "Maker", url: `https://maker.example/${ref}`, date: DAY },
    weight: { note: "I didn't find weight" },
    price: { note: "Price not checked" },
  });
  const data = {
    title: "Two e-readers",
    columns: [{ key: "screen", label: "Screen", type: "text" }, { key: "weight", label: "Weight (g)", type: "text" },
      { key: "price", label: "Price (€)", type: "text" }],
    items: [reader("a", "Reader A"), reader("b", "Reader B")],
  };
  for (const width of [1280, 375]) {
    const { document } = await draw("compare", data, { width });
    assert.deepEqual(confirmEntries(document), ["Reader A and Reader B: Weight (g), Price (€)"], `${width}px`);
  }
});

// `instafy bind check` ends a comparison's answer with one line for the reply, which the reply's first line follows:
// how many of its values the page shows (shownLine). A reply had opened "The comparison page covers location, reviewer
// comments and date-specific prices for all three hotels" over a page that showed one of those nine values (a local
// test, Nov 23). The line counts what this starter draws as found, so here it is read off the table as drawn, column by
// column: a cell that shows a value, never one that reads "Unknown", "Not found" or "Couldn't check", nor, on a page
// not from what Octo knows, a value with no source, which reads "<value>, not checked".
test("compare: the check's line for the reply counts the values the table draws, column by column", async () => {
  const at = new Date().toISOString();
  const older = new Date(Date.now() - 60000).toISOString();
  const read = { src: "Maker", url: "https://maker.example/a", date: DAY, viewer: "server fetch" };
  const claim = (ref, attr, value, status, when = at) => ({ type: "claim", cid: `clm_${ref}_${attr}`, ref: `option:${ref}`, attr, value, status, basis: "live",
    confidence: "high", prov: { source: "shop.example", lane: "local", observed_at: when, ttl_s: 86400 } });
  const offer = (ref, amount, when = at) => ({ type: "offer", ref: `option:${ref}`, price: { amount, currency: "USD" }, seller: { name: "Shop" },
    prov: { source: "shop.example", url: "https://shop.example/" + ref, lane: "local", observed_at: when, ttl_s: 86400 } });
  const store = { store: { name: "Shop", url: "https://shop.example/", readable: true } };
  const mixed = {
    title: "Four options",
    sort: [{ key: "price", label: "Price, low to high", dir: "asc" }],
    columns: [{ key: "price", label: "Price", type: "price" }, { key: "weight", label: "Weight", type: "number" },
      { key: "rating", label: "Rating", type: "number" }, { key: "battery", label: "Battery", type: "text" },
      { key: "cost", label: "Cost to run", type: "price" }, { key: "colour", label: "Colour", type: "text" }],
    items: [
      // a price a check read; an estimate; a value only a web search gave; a check's value in a price column of its own
      item("a", "Option A", { price: { note: "no price on the shop's page today" }, weight: { v: "about 9 oz", est: true, url: "https://maker.example/how" },
        rating: { v: "4.6 of 5", ...read }, battery: { v: "Weeks", ...read, viewer: "provider search" }, cost: { note: "not listed" }, colour: { v: "Grey", ...read } }, store),
      // a blocked check keeps the seed; a value with no page; a dash; a number
      item("b", "Option B", { price: { v: "$129", ...read }, weight: { v: "9.1 oz" }, rating: { v: "—", ...read }, battery: { v: 0, ...read }, cost: { v: "$4", ...read } }, store),
      // a page read without the value; "n/a"; nothing at all for the price, with a store that can be checked
      item("c", "Option C", { weight: { ...read }, rating: { note: "no rating found" }, battery: { v: "n/a", ...read } }, store),
      // a check that failed takes the seed's place; a value with a page but no source name
      item("d", "Option D", { price: { v: "$140", ...read }, weight: { v: "8 oz", url: "https://maker.example/d" }, rating: { v: "4.1 of 5", ...read } }, store),
    ],
  };
  const records = [offer("a", 120), claim("a", "cost", "$3 a year", "ok"), offer("b", 99, older), claim("b", "price", null, "uncertain"),
    claim("d", "price", null, "error")];
  const memory = { title: "Two options", from: "memory", columns: [{ key: "screen", label: "Display", type: "text" }, { key: "price", label: "Price", type: "price" }],
    items: [item("e", "Option E", { screen: { v: "6 in" }, price: { v: "$130" } }), item("f", "Option F", { screen: { v: "—" }, price: { note: "not known" } })] };
  const hotels = JSON.parse(fs.readFileSync(new URL("fixtures/hotel-comparison/data.json", import.meta.url), "utf8"));
  for (const [name, data, recs, line] of [
    ["the hotels", hotels, [], "The page shows 1 of 9 values: Location 1 of 3, What reviewers say 0 of 3, Price for 12–14 February 0 of 3."],
    ["the vacuums", compareData(), [], "The page shows 4 of 15 values: Price 2 of 5, Battery 1 of 5, Suction 1 of 5."],
    ["the options", mixed, records, "The page shows 9 of 20 values: Price 2 of 4, Weight 1 of 4, Rating 2 of 4, Battery 2 of 4, Cost to run 2 of 4."],
    ["from what Octo knows", memory, [], "The page shows 2 of 4 values, from what Octo knows and none checked: Display 1 of 2, Price 1 of 2."],
  ]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "compare-shown-"));
    try {
      fs.writeFileSync(path.join(dir, "data.json"), JSON.stringify(data));
      fs.mkdirSync(path.join(dir, "data", "records"), { recursive: true });
      fs.writeFileSync(path.join(dir, "data", "records", "read_offer.json"), JSON.stringify({ schema: "instafy.records@1", records: recs }));
      assert.equal(shownLine(dir), line, name);
      const client = () => ({ on() {}, ready: Promise.resolve({ connected: true, names: ["read_offer"] }), names: ["read_offer"], isPending: () => false,
        records: (ref) => recs.filter((r) => r.ref === ref), expired: () => false });
      const { document } = await draw("compare", data, { width: 1280, search: "?show=all", bind: client });
      const rows = document.getElementById("list").querySelectorAll("tr").filter((tr) => tr.getAttribute("data-ref"));
      assert.equal(rows.length, data.items.length, name);
      // the table's columns are the first five; a cell's value is drawn in its .v, after the option's own cell
      const found = (v) => !!v && (data.from === "memory" || !/, not checked$/.test(v.textContent));
      const columns = data.columns.slice(0, 5).map((c, i) => ({ label: c.label, shown: rows.filter((tr) => found(tr.children[i + 1].querySelector(".v"))).length }));
      const drawn = columns.reduce((n, c) => n + c.shown, 0);
      const memoryWords = data.from === "memory" ? ", from what Octo knows and none checked" : "";
      assert.equal(`The page shows ${drawn} of ${rows.length * columns.length} values${memoryWords}: ${columns.map((c) => `${c.label} ${c.shown} of ${rows.length}`).join(", ")}.`, line, name);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  // what the line counts as none reads "Unknown" in its cell, never "Not checked": "—", a page read without the value;
  // a value with no source reads "<value>, not checked"
  const { document } = await draw("compare", mixed, { width: 1280, search: "?show=all" });
  const cellText = (ref, key) => document.getElementById("list").querySelectorAll("tr").find((tr) => tr.getAttribute("data-ref") === `option:${ref}`)
    .children[mixed.columns.findIndex((c) => c.key === key) + 1].textContent;
  for (const [ref, key] of [["b", "rating"], ["c", "weight"]]) assert.equal(cellText(ref, key), "Unknown", `${ref}: ${key}`);
  assert.equal(cellText("b", "weight"), "9.1 oz, not checked");
});

// A comparison's Details said "WIRED review · Not read · checked 25 Nov on wired.com ↗": its data gave each review the
// reader's own words for a page nobody read ("Not read"), with that page, the day and the reader, and site.trust drew
// "checked" from them (a local test, Nov 25; tests/fixtures/tablet-comparison/data.json is that page's data). A value
// that says its page wasn't read, or a note that says it where there is no value, is drawn as a note, with its page as
// where to check: never "checked" or "seen", never a source. In a table of options it reads the starter's "Unknown ·
// <why>".
test("no page shows \"checked\" beside a value that says its page wasn't read: it is a note, and its cell reads \"Unknown · <why>\"", async () => {
  const fixture = JSON.parse(fs.readFileSync(new URL("fixtures/tablet-comparison/data.json", import.meta.url), "utf8"));
  for (const width of [1280, 390]) {
    const { document } = await draw("compare", fixture, { width, search: "?open=paper-pure" });
    // the row and its Details (a row of its own in the table)
    const pure = document.getElementById("list").textContent.replace(/\s+/g, " ");
    for (const review of ["The Verge review", "WIRED review", "Digital Trends review"]) {
      assert.match(pure, new RegExp(`${review}Not checked · Not read`), `${width}px: ${pure}`);
    }
    assert.match(pure, /The Verge reviewNot checked · Not read: page did not answer in time · where to check ↗/, `${width}px: ${pure}`);
    const page = document.body.textContent.replace(/\s+/g, " ");
    assert.doesNotMatch(page, /Not read[^·]*· (checked|seen)|(checked|seen) \d+ \w+ on (wired|digitaltrends|theverge)\.com/, `${width}px: ${page}`);
    // nor is a page nobody read named as a source
    assert.doesNotMatch(document.getElementById("notes")?.textContent ?? "", /wired\.com|digitaltrends\.com|theverge\.com/, `${width}px`);
  }
  // a cell whose value says its page wasn't read: "Unknown · <why> · where to check ↗", counted as none
  const data = structuredClone(fixture);
  data.columns = data.columns.slice(0, 5);
  for (const item of data.items) delete item.facts.warranty;
  data.items[0].facts.reviews = { v: "Not read: page did not answer in time", src: "The Verge", url: "https://www.theverge.com/review", date: "2026-11-25", viewer: "shared browser" };
  data.items[1].facts.reviews = { note: "its page couldn't be read", url: "https://reviews.example/pro-move" };
  const { document } = await draw("compare", data, { width: 1280 });
  const cell = (ref) => document.getElementById("list").querySelectorAll("tr").find((tr) => tr.getAttribute("data-ref") === ref).children[5].textContent;
  assert.equal(cell("tablet:paper-pure"), "Unknown · Not read: page did not answer in time · where to check ↗");
  assert.equal(cell("tablet:paper-pro-move"), "Unknown · its page couldn't be read · where to check ↗");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "compare-unread-"));
  try {
    fs.writeFileSync(path.join(dir, "data.json"), JSON.stringify(data));
    assert.equal(shownLine(dir), "The page shows 12 of 15 values: Screen 3 of 3, Battery life 3 of 3, Weight 3 of 3, Price 3 of 3, Independent reviews 0 of 3.");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // site.trust and site.cite draw it the same on any page
  const { site } = await draw("blank", null);
  const unread = { v: "Not read", src: "WIRED", url: "https://www.wired.com/review/x", date: "2026-11-25", viewer: "server fetch" };
  assert.equal(site.trust(unread).textContent, "Not checked · Not read · where to check ↗");
  assert.equal(site.trust(unread, { unknown: "Unknown" }).textContent, "Unknown · Not read · where to check ↗");
  // a dash is no value, so its note decides: never "Not found · … · checked <date>" of a page nobody read
  for (const v of ["\u2014", "n/a"]) {
    assert.equal(site.trust({ ...unread, v, note: "page did not answer in time" }, { unknown: "Unknown" }).textContent, "Unknown · page did not answer in time · where to check ↗", v);
  }
  assert.equal(site.cite(unread), null);
  assert.equal(site.readThere(unread), false);
  assert.deepEqual(Array.from(site.sourcesOf([unread, { v: "2 years", src: "Maker", url: "https://maker.example/warranty" }]), (s) => s.name), ["Maker"]);
  // a value that only has the words stays a value, with its page
  assert.match(site.trust({ v: "Did not answer requests for comment", src: "News", url: "https://news.example/a", date: "2026-11-25", viewer: "server fetch" }).textContent,
    /^Did not answer requests for comment · checked 25 Nov( 2026)? on news\.example ↗$/);
  // so does a value read on its page whose note says another page didn't answer, an estimate whose note says why it is
  // one, and a timeline's leg: read in any note, the words drew a shop's price "Unknown" (a review of this check, Dec 11)
  const shopPrice = { v: "EUR 399", src: "Shop", url: "https://shop.example/a", date: "2026-11-25", viewer: "server fetch", note: "the maker's page did not answer in time; this is the shop's price" };
  assert.match(site.trust(shopPrice, { unknown: "Unknown" }).textContent, /^EUR 399 · checked 25 Nov( 2026)? on shop\.example ↗/);
  assert.equal(site.shown(shopPrice), true);
  assert.match(site.trust({ v: "about 3 weeks", est: true, url: "https://maker.example/a", note: "its page could not be read, so this is estimated" }).textContent, /^about 3 weeks · Estimate/);
  assert.equal(site.valueText({ v: "25 min", note: "the planner did not answer, so this is the walking time" }), "25 min");
  // the browser's words for a page that stopped it, as a value or the note of a fact with no value: never "checked"
  const read = { src: "WIRED", url: "https://www.wired.com/review/x", date: "2026-11-25", viewer: "shared browser" };
  for (const fact of [{ v: "The page asks automated browsers not to read it", ...read }, { note: "WIRED's review page asked to sign in", ...read }, { v: "Not checked", ...read }]) {
    assert.doesNotMatch(site.trust(fact, { unknown: "Unknown" }).textContent, /checked \d|seen \d|Not found/, JSON.stringify(fact));
  }
  // the check reads the words as the page draws them: by the same patterns, in the value or in the note of one with none
  const page = vm.runInNewContext(`${SITE_JS.slice(SITE_JS.indexOf("var NO_VALUE ="), SITE_JS.indexOf("function unread("))}; [NO_VALUE, UNREAD_VALUE, UNREAD_NOTE].map(String)`);
  assert.deepEqual(Array.from(page), [NO_VALUE, UNREAD_VALUE, UNREAD_NOTE].map(String));
  const stops = ["asked to sign in", "showed a check that a person is browsing", "is behind a paywall", "couldn't be read", "asks automated browsers not to read it",
    "was a file to download", "showed private details, so Octo stopped there", "is on a site Octo only links to", "wasn't at the address Octo tried",
    "couldn't be reached", "didn't answer in time", "was covered by a cookie notice or dialog the browser couldn't close"].map((words) => `The page ${words}`);
  for (const words of ["Not read", "Not read: page did not answer in time", "Not checked", "its page couldn't be read", "The page can't be read", "robots.txt refused the reader",
    "Refused by robots.txt", "Refused by the site", "maker.example did not answer", "Not read because of a paywall", "The site did not answer at wired.com.",
    "The site refused the read (HTTP 403)", "The Verge timed out", ...stops,
    "Did not answer requests for comment", "Returns refused after 30 days", "Refused after 30 days", "Not readable in direct sun", "Up to 3 weeks", "Refused entry for dogs",
    "Refused without a charger in the box", "Site refused planning permission in 2024", "Staff refused the request for late checkout", "Articles can't be read offline",
    "Support at help.maker.com did not answer", "It cannot be read in bright sun, reviewers say", "Customer support did not answer in time", "Not read-only",
    "\u2014", 12, ["Not read"]]) {
    for (const fact of [{ v: words, src: "Site", url: "https://site.example/a" }, { note: words }, { v: "25 min", note: words }, { v: "—", note: words, ...read },
      { v: "n/a", note: words }, { v: "€499", note: words }, { v: words, note: "Not read" }]) {
      assert.equal(site.unread(fact), saysUnread(fact), `check and page agree: ${JSON.stringify(fact)}`);
    }
  }
});

// A comparison whose cells were read hold words a page that wasn't read would say ("Refused without a charger in the
// box"), or notes that another page wasn't ("the maker's page did not answer in time; this is the shop's price"): each
// is a value, drawn with its page, counted, and the line under the title still names the cheapest (a review of this
// check, Dec 11: read in any value or note, the words drew them "Unknown" and the line went).
test("compare: a value read on its page stays a value, whatever words it holds or its note says of another page", async () => {
  const at = (v, extra = {}) => ({ v, src: "Shop", url: "https://shop.example/a", date: "2026-11-25", viewer: "server fetch", ...extra });
  const data = {
    title: "Two tablets",
    sort: [{ key: "price", label: "Price, low to high", dir: "asc" }],
    columns: [{ key: "price", label: "Price", type: "price" }, { key: "box", label: "In the box", type: "text" }],
    items: [
      { ref: "tablet:a", name: "Tablet A", facts: { price: at("EUR 399", { note: "the maker's page did not answer in time; this is the shop's price" }), box: at("Refused without a charger in the box") } },
      { ref: "tablet:b", name: "Tablet B", facts: { price: at("EUR 449"), box: at("Site refused planning permission in 2024") } },
    ],
  };
  for (const width of [1280, 390]) {
    const { document } = await draw("compare", data, { width });
    assert.equal(document.getElementById("lede").textContent, "Lowest price: Tablet A", `${width}px`);
    const a = rowText(document, "tablet:a");
    assert.match(a, /EUR 399/, `${width}px: ${a}`);
    assert.doesNotMatch(a, /Unknown/, `${width}px: ${a}`);
    if (width === 1280) assert.match(a, /Refused without a charger in the box/, a);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "compare-look-alikes-"));
  try {
    fs.writeFileSync(path.join(dir, "data.json"), JSON.stringify(data));
    assert.equal(shownLine(dir), "The page shows 4 of 4 values: Price 2 of 2, In the box 2 of 2.");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A note beside a value says something of another page: €499, read on the maker's page with "the shop's page did not
// answer" as its note, was drawn "Unknown · €499 · …", left out of "€700 or less" and no longer the lowest price, over a
// check that passed. The value stands: read on its page, from a web search, an estimate, or with no source at all.
test("a value stands whatever its note says of another page: its source, its place under a limit and the line under the title stay", async () => {
  const note = "the shop's page did not answer; this is the maker's own price";
  const price = (v, id, extra = {}) => ({ v, src: "Maker", url: `https://maker.example/${id}`, date: "2026-11-25", viewer: "server fetch", ...extra });
  const laptop = (id, fact) => ({ ref: `laptop:${id}`, name: `Laptop ${id.toUpperCase()}`, facts: { price: fact } });
  const data = {
    title: "Three laptops under €700",
    filter: { key: "price", max: 700, label: "€700 or less", rest: "over €700" },
    sort: [{ key: "price", label: "Price, low to high", dir: "asc" }],
    columns: [{ key: "price", label: "Price", type: "price" }],
    items: [laptop("a", price("€499", "a", { note })), laptop("b", price("€649", "b")), laptop("c", price("€699", "c"))],
  };
  for (const width of [1280, 390]) {
    const { document } = await draw("compare", data, { width });
    assert.deepEqual(rows(document), { within: ["laptop:a", "laptop:b", "laptop:c"], apart: [], heading: null }, `${width}px`);
    assert.equal(document.getElementById("lede").textContent, "Lowest price: Laptop A", `${width}px`);
    assert.match(rowText(document, "laptop:a"), /€499.*seen 25 Nov( 2026)? on maker\.example ↗/, `${width}px`);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "compare-noted-"));
  try {
    fs.writeFileSync(path.join(dir, "data.json"), JSON.stringify(data));
    assert.equal(shownLine(dir), "The page shows 3 of 3 values: Price 3 of 3.");
    assert.deepEqual([checkValues(dir).problems, checkValues(dir).notes], [[], []]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const { site } = await draw("blank", null);
  const line = (fact) => site.trust(fact).textContent;
  assert.match(line(price("€450", "a", { viewer: "provider search", note })), /^€450 · from a web search, 25 Nov( 2026)? · maker\.example ↗$/);
  assert.equal(line({ v: "€450", est: true, note }), "€450 · Estimate");
  assert.equal(line({ v: "€450", note }), `€450, not checked · ${note}`);
});

// A comparison asked for from what Octo knows read "10.3-inch, not checked"; its spare took "from": "memory" off and
// read three of the same values "Unknown", with nothing to say why (a local test, Nov 25). A value with no source, on a
// page not marked from memory, reads "<value>, not checked" for the page's viewers, whom no reply reaches; it still
// counts as no value found, for a limit, a sort and the line for the reply.
test("a value with no source on a page not from memory reads \"<value>, not checked\", and is never counted as found", async () => {
  const data = {
    title: "reMarkable Paper Pure vs Paper Pro Move",
    note: "Paper Pure specifications were not found in the pages read. Its product page did not answer in time.",
    sort: [{ key: "price", label: "Price, low to high", dir: "asc" }],
    columns: [{ key: "screen", label: "Screen", type: "text" }, { key: "display", label: "Display", type: "text" },
      { key: "portability", label: "Portability", type: "text" }, { key: "price", label: "Price", type: "price" }],
    items: [
      { ref: "tablet:paper-pure", name: "reMarkable Paper Pure", facts: { screen: { v: "10.3-inch" }, display: { v: "Black-and-white E Ink" },
        portability: { v: "Larger; less pocketable" }, price: { note: "Paper Pure price not found in pages read" } } },
      { ref: "tablet:paper-pro-move", name: "reMarkable Paper Pro Move", facts: {
        screen: { v: "7.3-inch", src: "reMarkable Paper Pro Move comparison", url: "https://remarkable.com/products/remarkable-paper/pro-move/details/compare", date: "2026-11-25", viewer: "Instafy's browser" },
        display: { v: "Color E Ink", src: "reMarkable Paper Pro Move comparison", url: "https://remarkable.com/products/remarkable-paper/pro-move/details/compare", date: "2026-11-25", viewer: "Instafy's browser" },
        portability: { v: "230 g", src: "reMarkable Paper Pro Move comparison", url: "https://remarkable.com/products/remarkable-paper/pro-move/details/compare", date: "2026-11-25", viewer: "Instafy's browser" },
        price: { v: "EUR 479 starting price", src: "reMarkable Paper Pro Move", url: "https://remarkable.com/products/remarkable-paper/pro-move", date: "2026-11-25", viewer: "Instafy's browser" } } },
    ],
  };
  for (const width of [1280, 390]) {
    const { document } = await draw("compare", data, { width });
    const pure = rowText(document, "tablet:paper-pure");
    for (const value of ["10.3-inch", "Black-and-white E Ink", "Larger; less pocketable"]) assert.ok(pure.includes(`${value}, not checked`), `${width}px: ${value}: ${pure}`);
    // never named as missing: the page shows it, not checked
    assert.doesNotMatch(missingEntry(document, "reMarkable Paper Pure")?.textContent ?? "", /Screen|Display|Portability/, `${width}px`);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "compare-unsourced-"));
  try {
    fs.writeFileSync(path.join(dir, "data.json"), JSON.stringify(data));
    assert.equal(shownLine(dir), "The page shows 4 of 8 values: Screen 1 of 2, Display 1 of 2, Portability 1 of 2, Price 1 of 2.");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // on any page, through site.trust; a checklist says "to confirm", where "checked" is the tick
  const { site } = await draw("blank", null);
  assert.equal(site.trust({ v: "9.1 oz" }).textContent, "9.1 oz, not checked");
  assert.equal(site.trust({ v: "Gate closes 30 min before", url: "https://airport.example/gates" }, { unknown: "To confirm" }).textContent,
    "Gate closes 30 min before, to confirm · where to check ↗");
  assert.equal(site.shown({ v: "9.1 oz" }), false);
  assert.equal(site.within({ v: "€399" }, { key: "price", max: 600 }), "unknown");
});
