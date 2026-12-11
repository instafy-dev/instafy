// A page someone asked for ends with its card. In a space, until a preview shows the site, a check that passes runs
// the command that serves the page and posts its card, and any other check ends with that command; `init`'s next step
// is that check, or, for a folder with nothing to check, the card's command. A next step that named only
// `instafy-bind serve` (which posts no card) and a check that named none left a finished page nobody could open; so
// did a failing check chained before the card's command (`check && preview open`), and a check that passed and named
// the command to a turn that never ran it. An init that named the card as well had it asked for twice.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { cardArgs, cardCommand, inSpace, lookAtPage, previewShows } from "../src/preview-host.mjs";
import { cardTitle } from "../src/check.mjs";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "instafy-bind.mjs");
const SPACE = "33a2c783-570e-49dd-bd51-17d088e21387";
const OTHER_SPACE = "b0f6a1de-2c4e-4d8a-9a51-6f0e3c7d2b19";
const OPEN = "instafy preview open --title '<short title>' --serve-cmd 'instafy bind serve . --port {port} --preview' --start --json";

/** A space as a runtime has it: its workspace (WORKSPACE_DIR/<space>), where turns run, the space's id, and a home for
 *  the CLI's record of the previews it opened. */
function space() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "bind-card-"));
  const workspace = path.join(base, "workspace");
  const project = path.join(workspace, SPACE);
  const home = path.join(base, "home");
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(home);
  // `instafy` on the turn's PATH, for the card's command a passing check runs: it notes where it ran and with what,
  // writes the page in the space's record of its pages the first time its card is opened, and answers, as
  // `instafy preview open --json` does. Asked to look at the page (`instafy preview check --json --text`), it answers
  // with what the test says the page drew (drawn.json), else as a page check that can't start does.
  const bin = path.join(base, "bin");
  const cardLog = path.join(base, "cards.jsonl");
  const drawnFile = path.join(base, "drawn.json");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "card.mjs"), `import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(cardLog)}, JSON.stringify({ cwd: process.cwd(), args }) + "\\n");
if (args[1] === "check") {
  if (fs.existsSync(${JSON.stringify(drawnFile)})) process.stdout.write(fs.readFileSync(${JSON.stringify(drawnFile)}, "utf8"));
  else process.stdout.write(JSON.stringify({ ok: false, exitCode: 4, error: "SKIPPED, nothing was checked: Playwright not found (no trusted copy)", skipped: true }) + "\\n");
  process.exit(fs.existsSync(${JSON.stringify(drawnFile)}) ? 0 : 4);
}
const root = fs.realpathSync(process.env.WORKSPACE_PROJECT_DIR || path.join(process.env.WORKSPACE_DIR, process.env.SPACE_ID));
const file = path.join(root, ".instafy", "pages", "pages.json");
let pages = [];
try { pages = JSON.parse(fs.readFileSync(file, "utf8")).pages; } catch {}
const folder = path.relative(root, process.cwd()).split(path.sep).join("/");
if (!pages.some((page) => page.folder === folder)) pages.unshift({ folder, title: args[args.indexOf("--title") + 1], server: ["instafy", "bind"], openedAt: new Date().toISOString() });
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, JSON.stringify({ version: 1, pages }));
process.stdout.write(JSON.stringify({ status: "live", port: 24087 }, null, 2) + "\\n");
`);
  fs.writeFileSync(path.join(bin, "instafy"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(bin, "card.mjs"))} "$@"\n`, { mode: 0o755 });
  const env = { PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: home, WORKSPACE_DIR: workspace, SPACE_ID: SPACE };
  const stateFile = path.join(home, ".instafy", "cli-preview-state.json");
  // what `instafy preview open --start`, run in a site's folder, records for its preview
  const preview = (siteDir, extra = {}) => ({
    previewId: "7b48c75d-3374-4b37-a261-9e9fdaf288a8", projectId: SPACE, title: "A page", localPort: 24087, path: "/",
    controllerUrl: "http://127.0.0.1:8788", pid: 4510, startedAt: "2026-11-02T13:14:07.000Z", hostSuffix: "preview.example.test",
    start: { argv: ["instafy", "bind", "serve", ".", "--port", "{port}", "--preview"], cwd: siteDir }, siteDir, ...extra,
  });
  const record = (...previews) => {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({ version: 1, previews }, null, 2));
  };
  return {
    base,
    project,
    env,
    stateFile,
    run: (args, { cwd = project, environment = env } = {}) => spawnSync(process.execPath, [BIN, ...args], { cwd, env: environment, encoding: "utf8" }),
    preview,
    record,
    open: (siteDir, extra = {}) => record(preview(siteDir, extra)),
    // what `instafy preview open` writes in the space's record of its pages, kept with the space's files (`.instafy/`)
    pages: (...folders) => {
      const file = path.join(project, ".instafy", "pages", "pages.json");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ version: 1, pages: folders.map(({ folder, chat }) => ({ folder, title: "A page", ...(chat ? { conversationId: chat } : {}), server: ["instafy", "bind"], openedAt: "2026-11-08T08:15:00.000Z" })) }, null, 2));
    },
    // the card commands a check ran: [{ cwd, args }]
    cards: () => (fs.existsSync(cardLog) ? fs.readFileSync(cardLog, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []),
    // what the page check finds the page drew, on each size (the phone's own text when given), and the errors on it;
    // a size in `unloaded` is one the page check could not load, as it reports one
    drawn: (text, { phone = text, errors = [], unloaded = [] } = {}) => {
      const view = (name, shown, own) => (unloaded.includes(name)
        ? { name, screenshot: null, blank: { blank: true, reason: "the page did not load" }, errors: ["the page did not load: page.goto: Timeout 30000ms exceeded."], warnings: [], blocked: [], text: "" }
        : { name, screenshot: `/tmp/instafy-preview-check-24087-a/${name}.png`, errors: own, warnings: [], blocked: [], text: shown });
      fs.writeFileSync(drawnFile, JSON.stringify({ ok: !errors.length && !unloaded.length, url: "http://127.0.0.1:24087/", viewports: [view("desktop", text, errors), view("phone", phone, [])] }));
    },
    done: () => fs.rmSync(base, { recursive: true, force: true }),
  };
}

const lastLine = (text) => text.trimEnd().split("\n").at(-1);
/** A check's last two lines: on a comparison, its step (or the card's answer) and then the line for the reply. */
const lastTwo = (text) => text.trimEnd().split("\n").slice(-2);
/** The line a check of the compare starter's own data.json ends with, for the reply: what the page shows. */
const STARTER_SHOWS = "The page shows 10 of 12 values: Price 2 of 3, Weight 3 of 3, Rating 3 of 3, Warranty 2 of 3.";

// A turn ran init, whose next step said "post its card", and then `bind check … && preview open --title '<another
// title>'`: the check had posted the card already, the second open was refused, and the reply said the page "wasn't
// opened separately". A starter's next step is its check alone, which posts the card when it passes.
test("in a space, a starter's next step is its check, which posts the card; init asks for the card only with nothing to check", () => {
  const s = space();
  try {
    const compare = s.run(["init", "sites/laptops", "--starter", "compare"]);
    assert.equal(compare.status, 0, compare.stderr);
    assert.equal(lastLine(compare.stdout),
      'next: put the real content in sites/laptops/data.json, then check it (`instafy bind check sites/laptops --expect "<item>,<item>"`)');
    assert.doesNotMatch(compare.stdout, /post its card|preview open/);
    // a blank page's content is its app.js, whose words the check reads too
    assert.equal(lastLine(s.run(["init", "sites/visit", "--starter", "blank"]).stdout),
      'next: put the real content in sites/visit/app.js, then check it (`instafy bind check sites/visit --expect "<item>,<item>"`)');
    // a folder with no starter's content has nothing to check: its card's command is its next step
    assert.equal(lastLine(s.run(["init", "sites/hello"]).stdout), `next: post its card: (cd sites/hello && ${OPEN})`);
    // run from inside its folder, the check names it "."
    fs.mkdirSync(path.join(s.project, "sites", "plan"));
    assert.equal(lastLine(s.run(["init", ".", "--starter", "timeline"], { cwd: path.join(s.project, "sites", "plan") }).stdout),
      'next: put the real content in data.json, then check it (`instafy bind check . --expect "<item>,<item>"`)');
    // outside a space the binder runs on its own: there is no card to post, and serving the site is the next step
    const away = s.run(["init", "sites/away", "--starter", "compare"], { environment: { PATH: process.env.PATH, HOME: s.env.HOME } });
    assert.equal(lastLine(away.stdout), "next: put the real content in sites/away/data.json, then instafy-bind serve sites/away");
  } finally {
    s.done();
  }
});

test("until a preview shows the site, a check that passes posts its card itself, and a failing one never holds it back", () => {
  const s = space();
  try {
    s.run(["init", "sites/laptops", "--starter", "compare"]);
    const expect = ["--expect", "Option A, Option B, Option C"];
    // the check runs the card's command in the site's folder, titled from the page, and says what it answered
    const passed = s.run(["check", "sites/laptops", ...expect]);
    assert.equal(passed.status, 0, passed.stdout + passed.stderr);
    const titled = "(cd sites/laptops && instafy preview open --title 'Compare three options' --serve-cmd 'instafy bind serve . --port {port} --preview' --start --json)";
    assert.ok(passed.stdout.includes(`\nPosted its card: ran ${titled}, which answered:\n{\n  "status": "live",`), passed.stdout);
    assert.deepEqual(lastTwo(passed.stdout), ["}", STARTER_SHOWS]);
    assert.doesNotMatch(passed.stdout, /^next:/m);
    assert.deepEqual(s.cards(), [{ cwd: fs.realpathSync(path.join(s.project, "sites", "laptops")), args: cardArgs("Compare three options") }]);
    // the card's command wrote the page in the space's record of its pages: no check posts it again, and while this
    // machine shows no preview of it, a check names the command, as before
    const json = JSON.parse(s.run(["check", "sites/laptops", ...expect, "--json"]).stdout);
    assert.equal(json.ok, true);
    assert.equal(json.card, undefined);
    assert.equal(json.next, `post its card: (cd sites/laptops && ${OPEN})`);
    assert.equal(json.for_the_reply, STARTER_SHOWS);
    assert.equal(Object.keys(json).at(-1), "for_the_reply");
    assert.deepEqual(lastTwo(s.run(["check", "sites/laptops", ...expect]).stdout), [`next: post its card: (cd sites/laptops && ${OPEN})`, STARTER_SHOWS]);
    assert.equal(s.cards().length, 1);

    // a check that fails says what to fix, and still names the card's command, before the line for the reply
    const failed = s.run(["check", "sites/laptops", "--expect", "Option D"]);
    assert.equal(failed.status, 1);
    assert.match(failed.stdout, /^MISSING: .*Option D\./m);
    assert.deepEqual(lastTwo(failed.stdout), [`next: post its card: (cd sites/laptops && ${OPEN})`, STARTER_SHOWS]);
    assert.equal(JSON.parse(s.run(["check", "sites/laptops", "--expect", "Option D", "--json"]).stdout).next, `post its card: (cd sites/laptops && ${OPEN})`);
    // so does a check with nothing to check
    const nothing = s.run(["check", "sites/laptops"]);
    assert.equal(nothing.status, 2);
    assert.deepEqual(lastTwo(nothing.stdout), [`next: post its card: (cd sites/laptops && ${OPEN})`, STARTER_SHOWS]);
    assert.equal(JSON.parse(s.run(["check", "sites/laptops", "--json"]).stdout).for_the_reply, STARTER_SHOWS);

    // `instafy preview open --start`, run in the site's folder, records the preview with that folder: the card is up
    s.open("sites/laptops");
    const shown = s.run(["check", "sites/laptops", ...expect]);
    assert.equal(shown.status, 0, shown.stdout + shown.stderr);
    const [read, shows] = lastTwo(shown.stdout);
    assert.match(read, /^Read \d+ file\(s\)/);
    assert.equal(shows, STARTER_SHOWS);
    assert.doesNotMatch(shown.stdout, /preview open/);
    const shownJson = JSON.parse(s.run(["check", "sites/laptops", ...expect, "--json"]).stdout);
    assert.deepEqual([shownJson.ok, shownJson.next], [true, undefined]);

    // a preview of another folder is not this site's card
    s.open("sites/other");
    assert.deepEqual(lastTwo(s.run(["check", "sites/laptops", ...expect]).stdout), [`next: post its card: (cd sites/laptops && ${OPEN})`, STARTER_SHOWS]);
    assert.equal(s.cards().length, 1);
  } finally {
    s.done();
  }
});

// A check that passes posts the card of a new page: one whose card was never opened, so the space's record of its pages
// (where `instafy preview open` writes each page with the chat its card went to) has no row for it. A page with a row
// had its card: another chat's page, a page whose site a person asked to stop, or any page once the space's machine
// started again, when this machine's home folder has no record of its preview. Posting there would send that page's
// card to whichever chat ran the check, or start a site someone stopped: the check names the card's command instead,
// as before.
test("a passing check posts no card for a page the space's record holds: another chat's, a stopped one, or after a restart", () => {
  const s = space();
  try {
    s.run(["init", "sites/laptops", "--starter", "compare"]);
    s.run(["init", "sites/tablets", "--starter", "compare"]);
    s.pages({ folder: "sites/laptops", chat: "6f0e3c7d-2b19-4d8a-9a51-b0f6a1de2c4e" }, { folder: "sites/old-plan" });
    const expect = ["--expect", "Option A, Option B, Option C"];
    const held = s.run(["check", "sites/laptops", ...expect]);
    assert.equal(held.status, 0, held.stdout + held.stderr);
    assert.deepEqual(lastTwo(held.stdout), [`next: post its card: (cd sites/laptops && ${OPEN})`, STARTER_SHOWS]);
    assert.doesNotMatch(held.stdout, /^Posted its card/m);
    const json = JSON.parse(s.run(["check", "sites/laptops", ...expect, "--json"]).stdout);
    assert.equal(json.next, `post its card: (cd sites/laptops && ${OPEN})`);
    assert.equal(json.card, undefined);
    // run from inside the folder, or with the record's folder written "./sites/laptops/", it is the same page
    assert.doesNotMatch(s.run(["check", ".", ...expect], { cwd: path.join(s.project, "sites", "laptops") }).stdout, /^Posted its card/m);
    s.pages({ folder: "./sites/laptops/" });
    assert.doesNotMatch(s.run(["check", "sites/laptops", ...expect]).stdout, /^Posted its card/m);
    assert.deepEqual(s.cards(), []);
    // a page the record does not hold is new: it gets its card
    assert.match(s.run(["check", "sites/tablets", ...expect]).stdout, /^Posted its card: /m);
    assert.deepEqual(s.cards().map((card) => card.cwd), [fs.realpathSync(path.join(s.project, "sites", "tablets"))]);

    // a space whose workspace is its own folder (WORKSPACE_PROJECT_DIR) keeps the record there
    const folder = path.join(s.base, "folder-b");
    fs.mkdirSync(path.join(folder, ".instafy", "pages"), { recursive: true });
    const b = { PATH: s.env.PATH, HOME: s.env.HOME, WORKSPACE_PROJECT_DIR: folder, SPACE_ID: SPACE };
    assert.equal(s.run(["init", "sites/laptops", "--starter", "compare"], { cwd: folder, environment: b }).status, 0);
    fs.writeFileSync(path.join(folder, ".instafy", "pages", "pages.json"), JSON.stringify({ version: 1, pages: [{ folder: "sites/laptops", title: "A page", server: ["instafy", "bind"], openedAt: "2026-11-08T08:15:00.000Z" }] }));
    const own = s.run(["check", "sites/laptops", ...expect], { cwd: folder, environment: b });
    assert.deepEqual(lastTwo(own.stdout), [`next: post its card: (cd sites/laptops && ${OPEN})`, STARTER_SHOWS], own.stdout);
    assert.equal(s.cards().length, 1);
  } finally {
    s.done();
  }
});

/** The files under `dir`, every level. */
const filesIn = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesIn(path.join(dir, e.name)) : [path.join(dir, e.name)]));

// A new chat asked for a comparison "from what you already know" wrote its own folder, but its index.html loaded the
// first chat's page's files ("../framework-laptops/site.js"): it could not be served from its own folder, had no card
// and would change whenever the other page did, and the check passed it with "next: post its card", which the turn
// never ran. The check fails such a page and names the command that gives it its own files; then it posts the card.
test("a page that loads another page's files fails the check with the command that gives it its own, then gets its card", async () => {
  const s = space();
  let server = null;
  try {
    s.run(["init", "sites/framework-laptops", "--starter", "compare"]);
    s.open("sites/framework-laptops");
    const first = path.join(s.project, "sites", "framework-laptops");
    const before = filesIn(first).map((file) => [file, fs.readFileSync(file, "utf8")]);
    const page = path.join(s.project, "sites", "framework-13-vs-16");
    fs.mkdirSync(page);
    const laptop = (name, size) => ({ ref: `laptop:${name.toLowerCase().replace(/\W+/g, "-")}`, name, why: "Modular", facts: { size: { v: size } } });
    fs.writeFileSync(path.join(page, "data.json"), JSON.stringify({ title: "Framework Laptop 13 vs 16", lede: "The 13 is easier to carry.", from: "memory",
      columns: [{ key: "size", label: "Screen and format", type: "text" }], items: [laptop("Framework Laptop 13", "13.5-inch"), laptop("Framework Laptop 16", "16-inch")] }));
    const html = fs.readFileSync(path.join(first, "index.html"), "utf8");
    fs.writeFileSync(path.join(page, "index.html"), html.replace(/(href|src)="(theme\.css|site\.js|app\.js)"/g, '$1="../framework-laptops/$2"'));
    const expect = ["--expect", "Framework Laptop 13, Framework Laptop 16"];

    const failed = s.run(["check", "sites/framework-13-vs-16", ...expect]);
    assert.equal(failed.status, 1, failed.stdout + failed.stderr);
    assert.match(failed.stdout, /^OUTSIDE: index\.html loads \.\.\/framework-laptops\/theme\.css, \.\.\/framework-laptops\/site\.js and \.\.\/framework-laptops\/app\.js, from outside sites\/framework-13-vs-16\. /m);
    assert.match(failed.stdout, /^Give it its own files: `instafy bind init sites\/framework-13-vs-16 --starter compare` adds the starter's files it lacks and keeps yours\. Load each from the page's own folder \(theme\.css, not \.\.\/framework-laptops\/theme\.css\), then check again\.$/m);
    assert.doesNotMatch(failed.stdout, /post its card|preview open/, "a page that can't be served on its own gets no card yet");
    assert.equal(JSON.parse(s.run(["check", "sites/framework-13-vs-16", ...expect, "--json"]).stdout).init, "instafy bind init sites/framework-13-vs-16 --starter compare");
    assert.deepEqual(s.cards(), []);

    // the command it names, then the page loads its own files: the check passes and posts the card
    assert.equal(s.run(["init", "sites/framework-13-vs-16", "--starter", "compare"]).status, 0);
    fs.writeFileSync(path.join(page, "index.html"), fs.readFileSync(path.join(page, "index.html"), "utf8").replaceAll("../framework-laptops/", ""));
    const passed = s.run(["check", "sites/framework-13-vs-16", ...expect]);
    assert.equal(passed.status, 0, passed.stdout + passed.stderr);
    assert.deepEqual(s.cards(), [{ cwd: fs.realpathSync(page), args: cardArgs("Framework Laptop 13 vs 16") }]);
    // once: its next check finds it in the space's record of its pages
    assert.doesNotMatch(s.run(["check", "sites/framework-13-vs-16", ...expect]).stdout, /^Posted its card/m);
    assert.equal(s.cards().length, 1);

    // nothing in its folder reaches above it, and it serves on its own, as its card serves it
    for (const file of filesIn(page)) assert.doesNotMatch(fs.readFileSync(file, "utf8"), /\.\.\//, file);
    server = spawn(process.execPath, [BIN, "serve", ".", "--port", "0", "--preview", "--json"], { cwd: page, env: s.env });
    const url = await new Promise((resolve, reject) => {
      let out = "";
      server.stdout.on("data", (chunk) => {
        out += chunk;
        const line = out.split("\n").find((l) => l.includes('"listening"'));
        if (line) resolve(JSON.parse(line).url);
      });
      server.on("exit", (code) => reject(new Error(`serve exited ${code}: ${out}`)));
      setTimeout(() => reject(new Error(`serve printed no listening event: ${out}`)), 10_000).unref();
    });
    for (const file of ["", "theme.css", "site.js", "app.js", "data.json"]) {
      const response = await fetch(new URL(file, `${url}/`));
      assert.equal(response.status, 200, `${file || "index.html"}: ${response.status}`);
    }
    // the first page is as it was, byte for byte
    assert.deepEqual(filesIn(first).map((file) => [file, fs.readFileSync(file, "utf8")]), before);
  } finally {
    if (server && server.exitCode === null) {
      const exited = new Promise((resolve) => server.on("exit", resolve));
      server.kill("SIGTERM");
      await exited;
    }
    s.done();
  }
});

// A turn wrote a comparison page by hand (`sites/framework-13-vs-16/index.html`) and posted no card: nobody could open
// the page, and its files' row named the folder, over two turns. The runtime now takes the card's step for a page a turn
// left without one, with `card`: the step a check that passes takes, the same command titled from the page, for a page
// whose card was never opened. Like the check, it posts none for a page the space's record of its pages holds (another
// chat's page, or one a person stopped) or a preview shows, and none outside a space.
test("card posts the card of a page that never had one, titled from the page, and none for a page that had one", () => {
  const s = space();
  try {
    const page = path.join(s.project, "sites", "framework-13-vs-16");
    fs.mkdirSync(page, { recursive: true });
    fs.writeFileSync(path.join(page, "index.html"), "<!doctype html>\n<title>Framework Laptop 13 vs 16</title>\n<h1>Which one to carry</h1>\n");
    const card = (dir, options) => s.run(["card", dir, "--json"], options);
    const posted = card("sites/framework-13-vs-16");
    assert.equal(posted.status, 0, posted.stdout + posted.stderr);
    const opened = "(cd sites/framework-13-vs-16 && instafy preview open --title 'Framework Laptop 13 vs 16' --serve-cmd 'instafy bind serve . --port {port} --preview' --start --json)";
    assert.deepEqual(JSON.parse(posted.stdout), { posted: true, title: "Framework Laptop 13 vs 16", command: opened, answer: { status: "live", port: 24087 } });
    // the command a check that passes runs: in the page's folder, with the title the check gives the page
    assert.equal(cardTitle(page), "Framework Laptop 13 vs 16");
    assert.deepEqual(s.cards(), [{ cwd: fs.realpathSync(page), args: cardArgs("Framework Laptop 13 vs 16") }]);
    // it wrote the page in the space's record of its pages: the card is posted once
    const again = card("sites/framework-13-vs-16");
    assert.equal(again.status, 2, again.stdout + again.stderr);
    assert.deepEqual(JSON.parse(again.stdout), { posted: false, reason: "its card was opened before" });
    // without --json it says the same in words, and the check's own lines when it posts
    assert.equal(s.run(["card", "sites/framework-13-vs-16"]).stdout, "No card to post: its card was opened before.\n");
    fs.mkdirSync(path.join(s.project, "sites", "plan"));
    fs.writeFileSync(path.join(s.project, "sites", "plan", "index.html"), "<title>Three days in Porto</title>\n");
    const words = s.run(["card", "sites/plan"]);
    assert.equal(words.status, 0, words.stdout + words.stderr);
    assert.equal(words.stdout.split("\n")[0], "Posted its card: ran (cd sites/plan && instafy preview open --title 'Three days in Porto' --serve-cmd 'instafy bind serve . --port {port} --preview' --start --json), which answered:");
    assert.equal(s.cards().length, 2);

    // another chat's page, and a page from before the record, are in the record: no card
    for (const folder of ["sites/laptops", "sites/old-plan"]) {
      fs.mkdirSync(path.join(s.project, folder), { recursive: true });
      fs.writeFileSync(path.join(s.project, folder, "index.html"), "<title>A page</title>\n");
    }
    s.pages({ folder: "sites/laptops", chat: "6f0e3c7d-2b19-4d8a-9a51-b0f6a1de2c4e" }, { folder: "sites/old-plan" });
    for (const folder of ["sites/laptops", "sites/old-plan"]) {
      const held = card(folder);
      assert.equal(held.status, 2, `${folder}: ${held.stdout}${held.stderr}`);
      assert.deepEqual(JSON.parse(held.stdout), { posted: false, reason: "its card was opened before" });
    }
    // a page a preview on this machine shows has its card
    fs.mkdirSync(path.join(s.project, "sites", "shown"));
    fs.writeFileSync(path.join(s.project, "sites", "shown", "index.html"), "<title>Shown</title>\n");
    s.open("sites/shown");
    assert.deepEqual(JSON.parse(card("sites/shown").stdout), { posted: false, reason: "a preview shows it" });
    // a folder of pages is no one page; outside a space nothing serves a card
    assert.deepEqual(JSON.parse(card("sites").stdout), { posted: false, reason: "the binder serves no one page from this folder" });
    fs.mkdirSync(path.join(s.project, "sites", "away"));
    fs.writeFileSync(path.join(s.project, "sites", "away", "index.html"), "<title>Away</title>\n");
    const away = card("sites/away", { environment: { PATH: s.env.PATH, HOME: s.env.HOME } });
    assert.equal(away.status, 2);
    assert.deepEqual(JSON.parse(away.stdout), { posted: false, reason: "the folder is not in a space" });
    assert.equal(s.cards().length, 2);

    // a card's command that fails says why, and posts nothing (exit 1)
    const failed = card("sites/away", { environment: { ...s.env, PATH: path.dirname(process.execPath) } });
    assert.equal(failed.status, 1, failed.stdout + failed.stderr);
    const said = JSON.parse(failed.stdout);
    assert.deepEqual([said.posted, said.title, said.error], [false, "Away", "the instafy command was not found"]);
    assert.equal(s.cards().length, 2);
    assert.match(s.run(["card"]).stderr, /usage: instafy-bind card <dir> \[--json\]/);
  } finally {
    s.done();
  }
});

// A page written by hand that loads another page's files ("../framework-laptops/site.js") can't be served from its own
// folder, so the check holds its card back and names the command that gives it its own files. The card step without
// the check holds it back too: its card would open a page whose files don't load, and the space's record would then
// hold it as carded. Instafy's runtime reads this reason word for word, and says under the turn's reply that the page
// isn't ready to open. Once the page loads its own files, the card step posts its card.
test("card posts no card for a page that loads files from outside its folder, as the check posts none", () => {
  const s = space();
  try {
    s.run(["init", "sites/framework-laptops", "--starter", "compare"]);
    s.open("sites/framework-laptops");
    const page = path.join(s.project, "sites", "framework-13-vs-16");
    fs.mkdirSync(page);
    const html = fs.readFileSync(path.join(s.project, "sites", "framework-laptops", "index.html"), "utf8");
    fs.writeFileSync(path.join(page, "index.html"), html.replace(/(href|src)="(theme\.css|site\.js|app\.js)"/g, '$1="../framework-laptops/$2"'));
    assert.match(s.run(["check", "sites/framework-13-vs-16", "--expect", "Framework Laptop 13"]).stdout, /^OUTSIDE: /m);

    const held = s.run(["card", "sites/framework-13-vs-16", "--json"]);
    assert.equal(held.status, 2, held.stdout + held.stderr);
    assert.deepEqual(JSON.parse(held.stdout), { posted: false, reason: "it loads files from outside its folder" });
    assert.equal(s.run(["card", "sites/framework-13-vs-16"]).stdout, "No card to post: it loads files from outside its folder.\n");
    assert.deepEqual(s.cards(), []);

    // with its own files, its card is posted
    assert.equal(s.run(["init", "sites/framework-13-vs-16", "--starter", "compare"]).status, 0);
    fs.writeFileSync(path.join(page, "index.html"), fs.readFileSync(path.join(page, "index.html"), "utf8").replaceAll("../framework-laptops/", ""));
    const posted = s.run(["card", "sites/framework-13-vs-16", "--json"]);
    assert.equal(posted.status, 0, posted.stdout + posted.stderr);
    assert.equal(JSON.parse(posted.stdout).posted, true);
    assert.deepEqual(s.cards().map((card) => card.cwd), [fs.realpathSync(page)]);
  } finally {
    s.done();
  }
});

// A failing check never holds the card back: it ends with the card's command, so a page with an item still to add is
// one the person can open. Two findings are the exception, and their card waits. One is files loaded from outside the
// page's folder (above). The other is a typed "checked <date>" or "seen <date>": a page to share went out saying a
// journey planner nobody ran was "checked 20 Nov 2026", after its check had named that line twice and ended with the
// card's command each time. Its fix is always to delete the words, so while they are there the check names no card
// command, and the card step without the check posts none and answers with the check's own lines: a page written by
// hand with no starter, which no check ran on, got its card from that step with "Specs are checked 20 Nov 2026 on …"
// on it. Every other finding still ends with the card's command.
test("typed \"checked <date>\" words hold the card: the check names no card command, the card step posts none, and any other finding still gets its command", () => {
  const s = space();
  try {
    const typed = (said) => `(function () {
  "use strict";
  var planner = "https://transit.example/planner?from=Main%20station&to=Museum";
  site.start({ data: null, render: function () {
    site.head({ title: "A visit to the museum", lede: "Opening hours and how to get there." });
    document.getElementById("list").replaceChildren(
      site.h("h2", { text: "Opening hours" }),
      site.h("p", { text: "Thursday: 10 am–8 pm" }),
      site.h("footer", { "class": "notes" }, site.h("p", {}, "Route planner · ", site.link(planner, "City timetable"), "${said}"))
    );
  } });
})();
`;
    const visit = path.join(s.project, "sites", "visit");
    s.run(["init", "sites/visit", "--starter", "blank"]);
    fs.writeFileSync(path.join(visit, "app.js"), typed(" · checked 20 Nov 2026; route details not confirmed"));
    const expect = ["--expect", "Opening hours"];
    const waits = "next: delete the typed words named above, then check again: the page's card waits until they are gone";
    const line = '- app.js: delete "checked 20 Nov 2026", from "Route planner · City timetable · checked 20 Nov 2026; route details not confirmed".';
    const rewording = "Rewording a line around those words never passes: only deleting them does.";
    const hold = 'No card to post: it says "checked <date>" or "seen <date>" in typed words.';

    const failed = s.run(["check", "sites/visit", ...expect]);
    assert.equal(failed.status, 1, failed.stdout + failed.stderr);
    assert.ok(failed.stdout.startsWith(`TYPED: 1 line(s) say "checked <date>" or "seen <date>" in typed words. Delete those words from each:\n${line}\n`), failed.stdout);
    assert.doesNotMatch(failed.stdout, /post its card|preview open/);
    assert.ok(failed.stdout.includes(`\n${rewording}\n`), failed.stdout);
    assert.equal(lastLine(failed.stdout), waits);
    const json = JSON.parse(s.run(["check", "sites/visit", ...expect, "--json"]).stdout);
    assert.deepEqual([json.ok, json.card, json.next, json.typed.length], [false, undefined, waits.slice("next: ".length), 1]);
    // with nothing named to check, the same
    const bare = s.run(["check", "sites/visit"]);
    assert.equal(bare.status, 1, bare.stdout);
    assert.doesNotMatch(bare.stdout, /post its card|preview open/);
    assert.deepEqual(s.cards(), []);

    // the card step without the check: no card, and the check's own lines
    const held = s.run(["card", "sites/visit", "--json"]);
    assert.equal(held.status, 2, held.stdout + held.stderr);
    assert.deepEqual(JSON.parse(held.stdout), { posted: false, reason: 'it says "checked <date>" or "seen <date>" in typed words',
      typed: [{ file: "app.js", line: "Route planner · City timetable · checked 20 Nov 2026; route details not confirmed", words: ["checked 20 Nov 2026"] }] });
    const words = s.run(["card", "sites/visit"]);
    assert.equal(words.status, 2, words.stdout + words.stderr);
    assert.deepEqual(words.stdout.trimEnd().split("\n"), [hold,
      'TYPED: 1 line(s) say "checked <date>" or "seen <date>" in typed words. Delete those words from each:', line, words.stdout.split("\n")[3],
      rewording, waits]);
    assert.match(words.stdout.split("\n")[3], /^Only site\.trust\(fact\) and site\.cite\(fact\) write those words, /);
    assert.deepEqual(s.cards(), []);

    // the words deleted, the planner linked by its name: the check passes and posts the card
    fs.writeFileSync(path.join(visit, "app.js"), typed(" · not run"));
    const passed = s.run(["check", "sites/visit", ...expect]);
    assert.equal(passed.status, 0, passed.stdout + passed.stderr);
    assert.doesNotMatch(passed.stdout, /TYPED/);
    assert.deepEqual(s.cards(), [{ cwd: fs.realpathSync(visit), args: cardArgs("A visit to the museum") }]);

    // a page written by hand, with no starter and no check: the card step reads it the same way
    const hand = path.join(s.project, "sites", "tablets");
    fs.mkdirSync(hand);
    const page = (note) => `<!doctype html>\n<title>Two tablets compared</title>\n<main><h1>Two tablets compared</h1>\n<table><tr><th>Display</th><td>10.3-inch</td><td>7.3-inch</td></tr></table>\n<p class="note">${note}</p></main>\n`;
    fs.writeFileSync(path.join(hand, "index.html"), page('Specs are checked 20 Nov 2026 on <a href="https://maker.example/compare">the maker\'s comparison</a>'));
    const byHand = s.run(["card", "sites/tablets"]);
    assert.equal(byHand.status, 2, byHand.stdout + byHand.stderr);
    assert.deepEqual(byHand.stdout.split("\n").slice(0, 3), [hold,
      'TYPED: 1 line(s) say "checked <date>" or "seen <date>" in typed words. Delete those words from each:',
      "- index.html: delete \"checked 20 Nov 2026\", from \"Specs are checked 20 Nov 2026 on the maker's comparison\"."]);
    assert.doesNotMatch(byHand.stdout, /check before this one/);
    assert.equal(s.cards().length, 1);
    fs.writeFileSync(path.join(hand, "index.html"), page('Specs from <a href="https://maker.example/compare">the maker\'s comparison</a>'));
    assert.equal(JSON.parse(s.run(["card", "sites/tablets", "--json"]).stdout).posted, true);
    assert.deepEqual(s.cards().map((card) => card.cwd), [visit, hand].map((dir) => fs.realpathSync(dir)));

    // any other finding still names the card's command: an item the page doesn't show, a source line that links
    // nothing, both at once
    const hours = path.join(s.project, "sites", "hours");
    s.run(["init", "sites/hours", "--starter", "blank"]);
    fs.writeFileSync(path.join(hours, "app.js"), typed(" · not run").replace('site.h("footer"', 'site.h("p", { "class": "trust" }, "Source: the museum\'s desk"),\n      site.h("footer"'));
    const other = s.run(["check", "sites/hours", "--expect", "Opening hours, Night bus"]);
    assert.equal(other.status, 1, other.stdout + other.stderr);
    assert.match(other.stdout, /^MISSING: .*Night bus\.$/m);
    assert.match(other.stdout, /^UNLINKED: 1 source line\(s\) link no page: "Source: the museum's desk" \(app\.js\)\.$/m);
    assert.equal(lastLine(other.stdout), `next: post its card: (cd sites/hours && ${OPEN})`);
    // and a value of a comparison with no page or day
    const options = path.join(s.project, "sites", "options");
    s.run(["init", "sites/options", "--starter", "compare"]);
    const data = JSON.parse(fs.readFileSync(path.join(options, "data.json"), "utf8"));
    const [name, facts] = [data.items[0].name, Object.keys(data.items[0].facts ?? {})];
    assert.ok(facts.length, "the compare starter's first option has facts");
    data.items[0].facts[facts[0]] = { v: "4.4 of 5" };
    fs.writeFileSync(path.join(options, "data.json"), JSON.stringify(data, null, 2));
    const values = s.run(["check", "sites/options", "--expect", name]);
    assert.equal(values.status, 1, values.stdout + values.stderr);
    assert.match(values.stdout, /^VALUES: 1 value\(s\) to fix in data\.json:$/m);
    assert.doesNotMatch(values.stdout, /TYPED/);
    // the price with no page reads "Unknown", so the page shows one price fewer
    assert.deepEqual(lastTwo(values.stdout), [`next: post its card: (cd sites/options && ${OPEN})`,
      "The page shows 9 of 12 values: Price 1 of 3, Weight 3 of 3, Rating 3 of 3, Warranty 2 of 3."]);
    assert.equal(JSON.parse(s.run(["check", "sites/options", "--expect", name, "--json"]).stdout).next, `post its card: (cd sites/options && ${OPEN})`);
    assert.equal(s.cards().length, 2);
  } finally {
    s.done();
  }
});

// A page whose only typed words were "seen 20 Nov" was held with the reason 'it says "checked <date>"', and the line
// under the reply told its person of a line that says "checked", which the page doesn't have. The reason names both.
test("a page held for a typed \"seen <date>\" is held for what it says: the reason names both words", () => {
  const s = space();
  try {
    const prices = path.join(s.project, "sites", "prices");
    fs.mkdirSync(prices, { recursive: true });
    fs.writeFileSync(path.join(prices, "index.html"), "<!doctype html>\n<title>Two tablets</title>\n<main><h1>Two tablets</h1><p>€549 at Shop · seen 20 Nov</p></main>\n");
    const held = s.run(["card", "sites/prices", "--json"]);
    assert.equal(held.status, 2, held.stdout + held.stderr);
    assert.deepEqual(JSON.parse(held.stdout), { posted: false, reason: 'it says "checked <date>" or "seen <date>" in typed words',
      typed: [{ file: "index.html", line: "€549 at Shop · seen 20 Nov", words: ["seen 20 Nov"] }] });
    assert.equal(s.run(["card", "sites/prices"]).stdout.split("\n")[0], 'No card to post: it says "checked <date>" or "seen <date>" in typed words.');
    assert.deepEqual(s.cards(), []);
  } finally {
    s.done();
  }
});

// A page a turn made, as it was saved (tests/fixtures/typed-captions/app.js): its hours and its tip came from pages
// that were read, and its route from a journey planner nobody ran, and each line had "checked 20 Nov 2026" typed after
// it. Its check named those lines and ended with the card's command; the turn reworded them, then ran the check and the
// card's command joined by ";", and the card went out. Now the check names the words to delete and no card command,
// says on each run that rewording never passes, and the card step answers with the same lines. Drawn by the
// starter's own site.cite and site.trust, with the planner linked by its name and "not run", the page passes and posts
// its card.
test("a saved page with typed \"checked\" captions fails its check with no card command, and passes once site.cite, site.trust and \"not run\" draw them", () => {
  const s = space();
  try {
    const dir = path.join(s.project, "sites", "museum");
    s.run(["init", "sites/museum", "--starter", "blank"]);
    const saved = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "typed-captions", "app.js"), "utf8");
    fs.writeFileSync(path.join(dir, "app.js"), saved);
    const expect = ["--expect", "Opening hours, From the main station"];
    const waits = "next: delete the typed words named above, then check again: the page's card waits until they are gone";
    const again = "Rewording a line around those words never passes: only deleting them does.";
    const named = (said = "") => [
      'TYPED: 3 line(s) say "checked <date>" or "seen <date>" in typed words. Delete those words from each:',
      '- app.js: delete "checked 20 Nov 2026 on museum.example", from "Tip: Choose Thursday for the latest regular closing time (8 pm). The museum · checked 20 Nov 2026 on museum.example".',
      `- app.js: delete "checked 20 Nov 2026", from "Hours and distance · The museum on city.example · checked 20 Nov 2026${said}".`,
      `- app.js: delete "checked 20 Nov 2026", from "Route planner · City timetable · checked 20 Nov 2026${said}; route details not confirmed".`,
    ];

    const failed = s.run(["check", "sites/museum", ...expect]);
    assert.equal(failed.status, 1, failed.stdout + failed.stderr);
    assert.deepEqual(failed.stdout.split("\n").slice(0, 4), named());
    assert.match(failed.stdout, /^Only site\.trust\(fact\) and site\.cite\(fact\) write those words, .* says "not run", with no day\. /m);
    // it names no card command, and quotes nothing the helpers draw
    assert.doesNotMatch(failed.stdout, /post its card|preview open|maker\.com|↗ ·/);
    assert.equal(lastLine(failed.stdout), waits);
    const json = JSON.parse(s.run(["check", "sites/museum", ...expect, "--json"]).stdout);
    assert.deepEqual([json.ok, json.card, json.next, json.typed.length], [false, undefined, waits.slice("next: ".length), 3]);
    assert.deepEqual(s.cards(), []);

    // reworded as that turn did: the same lines, and the second check says again that rewording never passes
    fs.writeFileSync(path.join(dir, "app.js"), saved.replaceAll('" · checked 20 Nov 2026', '" · checked 20 Nov 2026 in the browser'));
    const reworded = s.run(["check", "sites/museum", ...expect]);
    assert.equal(reworded.status, 1, reworded.stdout + reworded.stderr);
    assert.deepEqual(reworded.stdout.split("\n").slice(0, 4), named(" in the browser"));
    assert.ok(reworded.stdout.includes(`\n${again}\n`), reworded.stdout);
    assert.equal(lastLine(reworded.stdout), waits);
    // the card's step without the check: no card, the same lines
    const card = s.run(["card", "sites/museum"]);
    assert.equal(card.status, 2, card.stdout + card.stderr);
    assert.deepEqual(card.stdout.split("\n").slice(0, 5), ['No card to post: it says "checked <date>" or "seen <date>" in typed words.', ...named(" in the browser")]);
    assert.equal(lastLine(card.stdout), waits);
    assert.deepEqual(s.cards(), []);

    // the starter's own helpers draw what was read, and the planner nobody ran is linked by its name, "not run"
    const drawn = saved
      .replace('site.link("https://museum.example/en/plan-your-visit/", "The museum · checked 20 Nov 2026 on museum.example")',
        'site.cite({ src: "The museum", url: "https://museum.example/en/plan-your-visit/", date: "2026-11-20", viewer: "shared browser" })')
      .replace('"Hours and distance · ", site.link("https://city.example/en/visit/culture/museum", "The museum on city.example"), " · checked 20 Nov 2026"',
        '"Hours and distance · ", site.trust({ v: "Thursday until 8 pm", src: "The museum", url: "https://city.example/en/visit/culture/museum", date: "2026-11-20", viewer: "shared browser" })')
      .replace('" · checked 20 Nov 2026; route details not confirmed"', '" · not run"');
    assert.doesNotMatch(drawn, /checked 20 Nov/);
    fs.writeFileSync(path.join(dir, "app.js"), drawn);
    const passed = s.run(["check", "sites/museum", ...expect]);
    assert.equal(passed.status, 0, passed.stdout + passed.stderr);
    assert.doesNotMatch(passed.stdout, /TYPED|UNLINKED|Rewording/);
    assert.match(passed.stdout, /^Posted its card: ran \(cd sites\/museum && instafy preview open /m);
    assert.deepEqual(s.cards().map((posted) => posted.cwd), [fs.realpathSync(dir)]);
  } finally {
    s.done();
  }
});

test("a card's command that fails leaves the check passed, and names the command to run again", () => {
  const s = space();
  try {
    s.run(["init", "sites/laptops", "--starter", "compare"]);
    // no `instafy` here: the card is not posted, and the check says why and what to run
    const environment = { ...s.env, PATH: path.dirname(process.execPath) };
    const out = s.run(["check", "sites/laptops", "--expect", "Option A, Option B, Option C"], { environment });
    assert.equal(out.status, 0, out.stdout + out.stderr);
    assert.match(out.stdout, /^The card was not posted: the instafy command was not found\.$/m);
    assert.deepEqual(lastTwo(out.stdout), ["next: post its card: (cd sites/laptops && instafy preview open --title 'Compare three options' --serve-cmd 'instafy bind serve . --port {port} --preview' --start --json)", STARTER_SHOWS]);
  } finally {
    s.done();
  }
});

// A page to share drew its text with document.createElement and its sources as HTML from a string. Its check could
// not read one stop, said "Look at the page itself instead: `instafy preview check --port <its port>`" in its middle and
// "next: post its card: …" last, and the turn ran only the card's command: nothing ever looked at the page. A check that
// can't read an item in the files takes both steps itself and gives one answer: it posts a new page's card as a
// passing check does, has the page check load the page where that card serves it, and answers with what it drew.
const DRAWS = `site.start({ data: null, render: function () {
  site.head({ title: "Bookshop hours and metro" });
  var stops = ["Sao Bento"].concat(window.more || []);
  var p = document.createElement("p");
  p.textContent = "Open daily. Metro from " + stops.join(" to ") + " to Aliados.";
  document.getElementById("list").replaceChildren(p);
  var src = document.createElement("p");
  src.innerHTML = 'Sources: <a href="https://example.com/hours">example.com</a>';
  document.getElementById("list").appendChild(src);
} });
`;
const OPENED = "instafy preview open --title 'Bookshop hours and metro' --serve-cmd 'instafy bind serve . --port {port} --preview' --start --json";
const LOOK = ["preview", "check", "--port", "24087", "--json", "--text"];

test("a page whose text the check can't read gets one answer from one check: its card, and what the page as drawn shows", () => {
  const s = space();
  try {
    s.run(["init", "sites/visit", "--starter", "blank"]);
    fs.writeFileSync(path.join(s.project, "sites", "visit", "app.js"), DRAWS);
    s.drawn("Bookshop hours and metro\n\nOpen daily. Metro from Sao Bento to Aliados.\n\nSources: example.com");
    const out = s.run(["check", "sites/visit", "--expect", "Sao Bento, Aliados, Open daily"]);
    assert.equal(out.status, 0, out.stdout + out.stderr);
    assert.doesNotMatch(out.stdout, /UNREAD|MISSING|next:|Look at the page itself/);
    assert.match(out.stdout, /^3 of 3 expected item\(s\) shown: Sao Bento, Aliados, Open daily\.$/m);
    assert.match(out.stdout, /^Looked at the page as drawn on port 24087 \(desktop and phone\) for what its files don't say: Aliados and Open daily\. Screenshots: \/tmp\/instafy-preview-check-24087-a\/desktop\.png, \/tmp\/instafy-preview-check-24087-a\/phone\.png\.$/m);
    assert.match(out.stdout, new RegExp(`^Posted its card: ran \\(cd sites/visit && ${OPENED.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\), which answered:$`, "m"));
    // the card first, then the page where it serves it: one card, one look
    const site = fs.realpathSync(path.join(s.project, "sites", "visit"));
    assert.deepEqual(s.cards().map((c) => [fs.realpathSync(c.cwd), c.args[1]]), [[site, "open"], [fs.realpathSync(s.project), "check"]]);
    assert.deepEqual(s.cards()[1].args, LOOK);
    // the line that draws HTML from a string is named, with what to draw it with, and passes
    assert.match(out.stdout, /^NOTE: app\.js:8 sets HTML from a string \(src\.innerHTML = 'Sources: <a href="https:\/\/example\.com\/hours">example\.com<\/a>';\): draw its text with site\.h, which sets text as text, and each fact with site\.trust\(fact\), which links its page\.$/m);
    // a page a preview shows now: no second card; the page is looked at where that preview serves it
    s.open("sites/visit");
    const again = JSON.parse(s.run(["check", "sites/visit", "--expect", "Sao Bento, Aliados", "--json"]).stdout);
    assert.deepEqual([again.ok, again.drawn.port, again.drawn.shown, again.drawn.missing, again.card, again.next], [true, 24087, ["Aliados"], [], undefined, undefined]);
    assert.deepEqual(again.markup.map((m) => [m.file, m.line]), [["app.js", 8]]);
    assert.deepEqual(s.cards().map((c) => c.args[1]), ["open", "check", "check"]);
  } finally {
    s.done();
  }
});

// After a turn that changed a page, the runtime checks it and puts the check's line for the person under the reply when
// it fails (runtime-agent `jobs::page_cards`). That check reads the files only (`--files-only`): in a space it posts no
// card, even for a new page whose check passes, and never loads the page as drawn, so it changes nothing and waits on
// nothing. A failing one says what the page doesn't show, for the person (`for_the_person`).
test("a check with --files-only posts no card and never loads the page; a failing one has a line for the person", () => {
  const s = space();
  try {
    s.run(["init", "sites/laptops", "--starter", "compare"]);
    const expect = ["--expect", "Option A, Option B, Option C"];
    const passed = s.run(["check", "sites/laptops", ...expect, "--json", "--files-only"]);
    assert.equal(passed.status, 0, passed.stdout + passed.stderr);
    const json = JSON.parse(passed.stdout);
    assert.deepEqual([json.ok, json.card, json.next, json.for_the_person, json.for_the_reply], [true, undefined, undefined, undefined, STARTER_SHOWS]);
    const failed = s.run(["check", "sites/laptops", "--expect", "Option D", "--json", "--files-only"]);
    assert.equal(failed.status, 1, failed.stdout);
    assert.equal(JSON.parse(failed.stdout).for_the_person, "“Compare three options” doesn't show Option D.");
    // a page whose items its files can't tell about, served by a preview: not loaded, so the check can't tell (2)
    s.run(["init", "sites/visit", "--starter", "blank"]);
    fs.writeFileSync(path.join(s.project, "sites", "visit", "app.js"), DRAWS);
    s.drawn("Bookshop hours and metro\n\nOpen daily. Metro from Sao Bento to Aliados.");
    s.open("sites/visit");
    const unseen = s.run(["check", "sites/visit", "--expect", "Sao Bento, Aliados", "--json", "--files-only"]);
    assert.equal(unseen.status, 2, unseen.stdout);
    assert.deepEqual(JSON.parse(unseen.stdout).drawn, { port: null, error: "the check read the files only" });
    assert.deepEqual(s.cards(), []);
    // without it, the same check of the new comparison posts its card
    assert.equal(s.run(["check", "sites/laptops", ...expect]).status, 0);
    assert.deepEqual(s.cards().map((c) => c.args[1]), ["open"]);
  } finally {
    s.done();
  }
});

test("an item the page as drawn doesn't show fails the check, named, and so does an error on the page", () => {
  const s = space();
  try {
    s.run(["init", "sites/visit", "--starter", "blank"]);
    fs.writeFileSync(path.join(s.project, "sites", "visit", "app.js"), DRAWS);
    s.drawn("Bookshop hours and metro\n\nOpen daily. Metro from Sao Bento.", { phone: "Bookshop hours and metro" });
    const out = s.run(["check", "sites/visit", "--expect", "Sao Bento, Aliados, Open daily"]);
    assert.equal(out.status, 1, out.stdout + out.stderr);
    assert.match(out.stdout, /^MISSING: the request named 2 item\(s\) the page as drawn does not show: Aliados, Open daily \(not on the phone size\)\.$/m);
    assert.match(out.stdout, /^1 of 3 expected item\(s\) shown: Sao Bento\.$/m);
    // its card was posted all the same: a failing check never holds it back
    assert.match(out.stdout, /^Posted its card: ran /m);
    assert.doesNotMatch(out.stdout, /next:/);
    s.open("sites/visit");
    s.drawn("Open daily. Metro from Sao Bento to Aliados.", { errors: ["uncaught: stops is not defined"] });
    const broken = s.run(["check", "sites/visit", "--expect", "Sao Bento, Aliados"]);
    assert.equal(broken.status, 1, broken.stdout);
    assert.match(broken.stdout, /^PAGE: the page as drawn has 1 error\(s\) to fix:\n- desktop: uncaught: stops is not defined$/m);
  } finally {
    s.done();
  }
});

// The files check never counts a line that only says an item isn't there ("Not found yet: Aliados") as showing it: a
// page says what it couldn't add, and that line must not pass. The page as drawn is read the same way.
test("a line of the page as drawn that says an item isn't there never counts as drawing it", () => {
  const s = space();
  try {
    s.run(["init", "sites/visit", "--starter", "blank"]);
    fs.writeFileSync(path.join(s.project, "sites", "visit", "app.js"), DRAWS);
    s.drawn("Bookshop hours and metro\n\nOpen daily. Metro from Sao Bento.\nNot found yet: Aliados\n\nStill missing for the route: Aliados");
    const out = s.run(["check", "sites/visit", "--expect", "Sao Bento, Aliados"]);
    assert.equal(out.status, 1, out.stdout + out.stderr);
    assert.match(out.stdout, /^MISSING: the request named 1 item\(s\) the page as drawn does not show: Aliados\.$/m);
    assert.match(out.stdout, /^1 of 2 expected item\(s\) shown: Sao Bento\.$/m);
  } finally {
    s.done();
  }
});

// A size the page check couldn't load drew nothing anyone saw: that is an error on the page, never an item it leaves
// out, and the sizes the check looked at are the ones that loaded. With none loaded, nothing looked at the page.
test("a size the page check couldn't load is an error on the page, never an item it doesn't draw", () => {
  const s = space();
  try {
    s.run(["init", "sites/visit", "--starter", "blank"]);
    fs.writeFileSync(path.join(s.project, "sites", "visit", "app.js"), DRAWS);
    s.drawn("Bookshop hours and metro\n\nOpen daily. Metro from Sao Bento to Aliados.", { unloaded: ["phone"] });
    const out = s.run(["check", "sites/visit", "--expect", "Sao Bento, Aliados"]);
    assert.equal(out.status, 1, out.stdout + out.stderr);
    assert.doesNotMatch(out.stdout, /MISSING|Add each one/);
    assert.match(out.stdout, /^PAGE: the page as drawn has 1 error\(s\) to fix:\n- phone: the page did not load: page\.goto: Timeout 30000ms exceeded\.$/m);
    assert.match(out.stdout, /^2 of 2 expected item\(s\) shown: Sao Bento, Aliados\.$/m);
    assert.match(out.stdout, /^Looked at the page as drawn on port 24087 \(desktop\) for what its files don't say: Aliados\. Screenshots: \/tmp\/instafy-preview-check-24087-a\/desktop\.png\.$/m);
    s.open("sites/visit");
    s.drawn("", { unloaded: ["desktop", "phone"] });
    const none = s.run(["check", "sites/visit", "--expect", "Sao Bento, Aliados"]);
    assert.equal(none.status, 2, none.stdout + none.stderr);
    assert.doesNotMatch(none.stdout, /MISSING|PAGE:|Looked at/);
    assert.match(none.stdout, /^The page as drawn could not be looked at \(the page did not load: page\.goto: Timeout 30000ms exceeded\.\), so the check cannot tell whether it shows: Aliados\.$/m);
  } finally {
    s.done();
  }
});

test("a page check that can't start, or a page nothing serves, says plainly the check cannot tell (exit 2)", () => {
  const s = space();
  try {
    s.run(["init", "sites/visit", "--starter", "blank"]);
    fs.writeFileSync(path.join(s.project, "sites", "visit", "app.js"), DRAWS);
    // no drawn.json: the page check answers as one with no browser does
    const out = s.run(["check", "sites/visit", "--expect", "Sao Bento, Aliados"]);
    assert.equal(out.status, 2, out.stdout + out.stderr);
    assert.match(out.stdout, /^The page as drawn could not be looked at \(SKIPPED, nothing was checked: Playwright not found \(no trusted copy\)\), so the check cannot tell whether it shows: Aliados\.$/m);
    assert.doesNotMatch(out.stdout, /MISSING|next:/);
    assert.match(out.stdout, /^Posted its card: ran /m);
    // a page the space's record holds, which no preview shows now: its card isn't posted again, so nothing serves it
    const recorded = s.run(["check", "sites/visit", "--expect", "Sao Bento, Aliados"]);
    assert.equal(recorded.status, 2, recorded.stdout);
    assert.match(recorded.stdout, /^Nothing serves the page yet, so the check cannot tell whether it shows: Aliados\. Once its card serves it, check again\.$/m);
    assert.equal(lastLine(recorded.stdout), `next: post its card: (cd sites/visit && ${OPEN})`);
    assert.deepEqual(s.cards().map((c) => c.args[1]), ["open", "check"]);
  } finally {
    s.done();
  }
});

test("the page check is bounded: one that hangs or isn't there gives its reason in time", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bind-look-"));
  try {
    fs.writeFileSync(path.join(dir, "instafy"), "#!/bin/sh\nexec /bin/sleep 30\n", { mode: 0o755 });
    const started = Date.now();
    assert.deepEqual(lookAtPage(24087, { timeoutMs: 2000, env: { PATH: dir } }), { error: "the page check did not finish within 2 s" });
    assert.ok(Date.now() - started < 10_000, `${Date.now() - started} ms`);
    fs.rmSync(path.join(dir, "instafy"));
    assert.deepEqual(lookAtPage(24087, { env: { PATH: dir } }), { error: "the instafy command was not found" });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a preview shows a folder when the CLI recorded it as the folder its site is served from", () => {
  const s = space();
  try {
    const site = path.join(s.project, "sites", "laptops");
    fs.mkdirSync(site, { recursive: true });
    const shows = (env = s.env) => previewShows(site, { env, file: s.stateFile });
    assert.equal(shows(), false, "no preview recorded");
    fs.mkdirSync(path.dirname(s.stateFile), { recursive: true });
    fs.writeFileSync(s.stateFile, "{ not json");
    assert.equal(shows(), false, "an unreadable record shows nothing");
    s.open("sites/laptops/");
    assert.equal(shows(), true, "the folder, written with a slash at the end");
    assert.equal(shows({ PATH: process.env.PATH, HOME: s.env.HOME }), false, "without the space's workspace the folder cannot be placed");
    s.open("sites/laptops", { projectId: "another-space" });
    assert.equal(shows(), false, "another space's folder of the same name");
    s.open("sites/laptops", { projectId: "../another-space" });
    assert.equal(shows(), false, "a space that is not one name");
    s.open(".");
    assert.equal(shows(), false, "a site served from the workspace itself");
    assert.equal(previewShows(s.project, { env: s.env, file: s.stateFile }), true);
    // without the space's id, each preview's folder is placed in its own space's workspace (WORKSPACE_DIR/<space>)
    const { SPACE_ID, ...unnamed } = s.env;
    s.open("sites/laptops");
    assert.equal(shows(unnamed), true);
    s.open("sites/laptops", { projectId: "another-space" });
    assert.equal(shows(unnamed), false);

    // a space with a folder of its own (WORKSPACE_PROJECT_DIR): only its own previews are placed in it
    const pinned = { ...s.env, WORKSPACE_PROJECT_DIR: s.project };
    s.open("sites/laptops", { projectId: OTHER_SPACE });
    assert.equal(shows(pinned), false, "another space's preview of a folder with the same name");
    s.record(s.preview("sites/laptops", { projectId: OTHER_SPACE }), s.preview("sites/laptops"));
    assert.equal(shows(pinned), true, "its own preview of the folder");
    assert.equal(shows({ ...unnamed, WORKSPACE_PROJECT_DIR: s.project }), false, "without its id, no preview is known to be its own");
    assert.equal(shows({ ...unnamed, WORKSPACE_PROJECT_DIR: s.project, CONTROLLER_SPACE_ID: SPACE }), true, "the id as the CLI also reads it");
  } finally {
    s.done();
  }
});

test("another space's preview is not this site's card, though their folders have the same name", () => {
  // One machine runs several spaces as one user (a desktop runtime, each space with a folder of its own): they share the
  // CLI's record of the previews it opened.
  const s = space();
  try {
    const folder = path.join(s.base, "folder-b");
    fs.mkdirSync(folder);
    const b = { PATH: s.env.PATH, HOME: s.env.HOME, WORKSPACE_PROJECT_DIR: folder, SPACE_ID: OTHER_SPACE };
    const run = (args) => s.run(args, { cwd: folder, environment: b });
    assert.equal(run(["init", "sites/laptops", "--starter", "compare"]).status, 0);
    const expect = ["--expect", "Option A, Option B, Option C"];
    // the other space's page of the same name has its card: this one gets its own
    s.open("sites/laptops");
    const passed = run(["check", "sites/laptops", ...expect]);
    assert.equal(passed.status, 0, passed.stdout + passed.stderr);
    assert.match(passed.stdout, /^Posted its card: ran \(cd sites\/laptops && instafy preview open /m);
    assert.deepEqual(s.cards().map((card) => card.cwd), [fs.realpathSync(path.join(folder, "sites", "laptops"))]);
    // written in its own space's record of its pages, it is posted once
    assert.equal(JSON.parse(run(["check", "sites/laptops", ...expect, "--json"]).stdout).next, `post its card: (cd sites/laptops && ${OPEN})`);
    assert.equal(s.cards().length, 1);
    // its own preview of the folder is its card
    s.record(s.preview("sites/laptops"), s.preview("sites/laptops", { projectId: OTHER_SPACE, localPort: 24088 }));
    const shown = run(["check", "sites/laptops", ...expect]);
    assert.equal(shown.status, 0, shown.stdout + shown.stderr);
    assert.doesNotMatch(shown.stdout, /preview open/);
  } finally {
    s.done();
  }
});

test("init names the card only for a folder with nothing to check, and only while no preview shows it", () => {
  const s = space();
  try {
    assert.equal(lastLine(s.run(["init", "sites/hello"]).stdout), `next: post its card: (cd sites/hello && ${OPEN})`);
    s.open("sites/hello");
    const plain = s.run(["init", "sites/hello"]);
    assert.equal(plain.status, 0, plain.stderr);
    assert.doesNotMatch(plain.stdout, /^next:|preview open|instafy-bind serve/m);
    // a preview of another folder, or another space's of a folder with the same name, is not this page's card
    s.record(s.preview("sites/hello"), s.preview("sites/plan", { projectId: OTHER_SPACE }));
    assert.equal(lastLine(s.run(["init", "sites/plan"]).stdout), `next: post its card: (cd sites/plan && ${OPEN})`);
    // a page shown before keeps its content and is checked again: no new card
    s.run(["init", "sites/laptops", "--starter", "compare"]);
    s.open("sites/laptops");
    const again = s.run(["init", "sites/laptops", "--starter", "compare"]);
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /^kept {2}sites\/laptops\/data\.json/m);
    assert.equal(lastLine(again.stdout),
      'next: put the real content in sites/laptops/data.json, then check it (`instafy bind check sites/laptops --expect "<item>,<item>"`)');
    assert.doesNotMatch(again.stdout, /preview open|instafy-bind serve/);
  } finally {
    s.done();
  }
});

test("in a space, serve --preview names its card from the folder it serves, so the preview records that folder", async () => {
  const s = space();
  const serve = (args, cwd = s.project) => {
    const child = spawn(process.execPath, [BIN, "serve", ...args, "--port", "0", "--preview", "--json"], { cwd, env: s.env });
    let out = "";
    const listening = new Promise((resolve, reject) => {
      child.stdout.on("data", (chunk) => {
        out += chunk;
        const line = out.split("\n").find((l) => l.includes('"listening"'));
        if (line) resolve(JSON.parse(line));
      });
      child.on("exit", (code) => reject(new Error(`serve exited ${code}: ${out}`)));
      setTimeout(() => reject(new Error(`serve printed no listening event: ${out}`)), 10_000).unref();
    });
    const stop = () => {
      child.kill("SIGTERM");
      return new Promise((resolve) => (child.exitCode !== null ? resolve() : child.on("exit", resolve)));
    };
    return { listening, stop };
  };
  try {
    s.run(["init", "sites/laptops", "--starter", "compare"]);
    s.run(["init", "gallery/a"]);
    s.run(["init", "gallery/b"]);
    for (const [args, cwd, dir, at] of [
      // a binder started by hand from the workspace: the card's command runs where the site is
      [["sites/laptops"], s.project, "(cd sites/laptops && ", ""],
      // the binder `instafy preview open --start` runs in the site's folder
      [["."], path.join(s.project, "sites", "laptops"), "", ""],
      // a folder of sites is served, and started again, from that folder
      [["gallery"], s.project, "(cd gallery && ", " --path /a/"],
    ]) {
      const binder = serve(args, cwd);
      try {
        const listening = await binder.listening;
        const port = new URL(listening.url).port;
        const title = at ? "Bound site starter" : "Compare three options";
        assert.equal(listening.sites[0].preview_command,
          `${dir}instafy preview open --port ${port}${at} --title "${title}" --serve-cmd 'instafy bind serve . --port ${port} --preview'${dir ? ")" : ""}`);
      } finally {
        await binder.stop();
      }
    }
    // Run there, with --serve-cmd, the CLI records the folder it runs in as the site's: the check then names no card.
    // The line without them, run from the workspace, recorded the folder the binder runs in: the workspace itself.
    const expect = ["--expect", "Option A, Option B, Option C"];
    s.open(".");
    assert.match(s.run(["check", "sites/laptops", ...expect]).stdout, /^Posted its card: /m);
    s.open("sites/laptops", { start: undefined });
    assert.doesNotMatch(s.run(["check", "sites/laptops", ...expect]).stdout, /preview open/);
  } finally {
    s.done();
  }
});

test("only a page in a space's workspace gets the card's command", () => {
  const s = space();
  try {
    s.run(["init", "sites/laptops", "--starter", "compare"]);
    s.run(["init", "sites/plan", "--starter", "timeline"]);
    fs.mkdirSync(path.join(s.project, "notes"));
    fs.writeFileSync(path.join(s.project, "notes", "data.json"), JSON.stringify({ items: [{ name: "Option A" }] }));
    const check = (dir, expect, environment = s.env) => s.run(["check", dir, "--expect", expect], { environment });
    // a page without a bound.json is served all the same
    const plan = check("sites/plan", "Set up the room");
    assert.equal(plan.status, 0, plan.stdout + plan.stderr);
    assert.deepEqual(s.cards(), [{ cwd: fs.realpathSync(path.join(s.project, "sites", "plan")), args: cardArgs("A three-day plan") }]);
    // not a folder of sites, nor a folder with no page
    for (const [dir, expect, why] of [["sites", "Option A", "a folder of sites"], ["notes", "Option A", "a folder with no page"]]) {
      const out = check(dir, expect);
      assert.equal(out.status, 0, `${why}: ${out.stdout}${out.stderr}`);
      assert.doesNotMatch(out.stdout, /preview open/, why);
    }
    const away = check("sites/laptops", "Option A", { PATH: s.env.PATH, HOME: s.env.HOME });
    assert.equal(away.status, 0);
    assert.doesNotMatch(away.stdout, /preview open/, "outside a space");
    assert.equal(s.cards().length, 1);
    assert.equal(inSpace(os.tmpdir(), s.env), false);
    assert.equal(inSpace(s.project, { WORKSPACE_PROJECT_DIR: s.project }), true);
    // a folder the shell would split is quoted; run from inside the folder, the command needs no cd
    assert.equal(cardCommand("my sites/it's"), `(cd 'my sites/it'\\''s' && ${OPEN})`);
    assert.equal(cardCommand("."), OPEN);
  } finally {
    s.done();
  }
});
