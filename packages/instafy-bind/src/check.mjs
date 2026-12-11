// `instafy-bind check <dir> --expect "<item>,<item>"`: does the site show every item the request named?
// A builder that loses an item to a lookup that timed out, or trims a list to what fits, must not ship a page that
// quietly leaves it out. The check reads what the page can show without a browser: the text of its HTML pages, every
// string in its data files (data.json, data/**/*.json, records included, and GeoJSON layers: a map's places are
// in data/<layer>.geojson), and in its own scripts the text they pass to site.js's helpers (site.h, site.head…: a
// blank starter page keeps its words in app.js) and the strings of their lists and objects (script-text.mjs). Items
// come from --expect and from an "expect" array in data.json. Text that only says an item is unavailable ("Not found
// yet: Tokyo", a data file's "missing" list) does not count as showing it: builders are told to say on the page what
// they could not add, and that line must not pass the check. An item is missing only when no file of the site names
// it: one whose words a script holds where the check cannot place them, or that a script fetches from another site, is
// one its files can't tell about, which it looks for on the page as drawn (checkReport). On a page of options it also
// checks the values, where each row comes from and, on a comparison, that it sorts by a column that reads as a number,
// so something is said under its title (below); a comparison's check ends with how many of its values the page shows,
// for the reply's first line (shownLine). A source line drawn by hand (an element with the class "trust") links
// the page its fact was read on, unless it says it is not checked: written as plain text, a page to
// share once gave its sources as two lines nobody could open, where site.trust(fact) would have linked each. So does a
// fact site.trust draws: one with its source and no page draws a line that links nothing. The check names only a line
// it can tell links nothing: one with something in it the check cannot read (a name, a function of the page's own) may
// link its page, and one that only says a value is unknown names no source. "checked <date>" and "seen <date>" are the
// words site.trust and site.cite write themselves, from how a fact's page was read (its "viewer"): typed into a page's
// text they say so of anything, and a page captioned a journey planner whose form was never sent "<planner> · checked
// 20 Nov 2026; no connection result", inside a link, so the line passed. The check names each line that types them,
// linked or not (typedReads): a caption, never a fact site.trust or site.cite draws (its own "date" is no typed word),
// a line that says the opposite or a sentence for a visitor. For each it says the words to delete (typedWords), since
// that is always the fix: a page went out saying a planner nobody ran was "checked 20 Nov 2026", after its check had
// named that line twice and ended with the card's command each time, and the first answer to the check was to reword
// the caption. So those words hold the page's card until they are gone, at the check and at the card's own command
// (cardWaits), and each check says that rewording never passes. A page is served from its own
// folder, so the check also fails a page that loads a file from outside it ("../another-page/site.js"), and names the
// command that gives the page its own files. Pure helpers are exported for the tests.
// SPDX-License-Identifier: AGPL-3.0-only
import fs from "node:fs";
import path from "node:path";
import { codeOnly, readScript } from "./script-text.mjs";
import { STARTER_HTML, STARTERS, STARTERS_DIR } from "./init.mjs";
import { shellWord } from "./preview-host.mjs";

const SKIP_DIRS = new Set([".bind", "node_modules", "handlers", ".git", ".uwcache", "test", "tests"]);
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_FILES = 400;
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/** "Brooks Adrenaline GTS 24, Hoka Arahi 7" (commas, semicolons or new lines), a JSON array of names, or an array of
 *  names / { name } objects → unique names in order. */
export function parseExpect(raw) {
  let list = raw;
  if (raw == null || raw === "") return [];
  if (typeof raw === "string") {
    if (/^\s*\[/.test(raw)) {
      try {
        list = JSON.parse(raw);
      } catch (error) {
        throw new Error(`--expect is not a JSON array (${error.message})`);
      }
    } else list = raw.split(/[,;\n]/);
  }
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const entry of list) {
    const name = String(entry && typeof entry === "object" ? entry.name ?? "" : entry ?? "").trim();
    if (name && !out.some((x) => norm(x) === norm(name))) out.push(name);
  }
  return out;
}

const norm = (text) => String(text ?? "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** Does the text name the item, as whole words ("Gel-Kayano 31" in "ASICS Gel Kayano 31 review"; not "Arahi 7" in
 *  "Arahi 75")? Scripts written without spaces (日本語, 中文) match as a substring. */
export function names(text, item) {
  return named(hay(text), item);
}
/** A text made ready for `named`, once for every item looked for in it. */
const hay = (text) => ` ${norm(text)} `;
function named(text, item) {
  const want = norm(item);
  if (!want) return false;
  return CJK.test(want) ? text.includes(want) : text.includes(` ${want} `);
}

/** The visible text of an HTML page: no scripts, styles, comments or tags. */
export function htmlText(html) {
  return String(html ?? "")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|template)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/\s+/g, " ");
}

/** A line or string that only says an item is unavailable (the eval grader reads pages the same way). */
export const UNAVAILABLE_RE = /^\s*(not found( yet)?|(still )?missing|not on the (map|page)( yet)?|could ?n[o']t (find|add|place)|unavailable|not available)\b/i;
/** Data keys that list what the page could not show ("missing": [...] in the map pack's data); in a script, the keys
 *  and names of its lists of that. */
export const UNAVAILABLE_KEYS = new Set(["expect", "missing", "notfound", "not_found", "unavailable", "unplaced"]);

/** The visible text of an HTML page as lines (block ends and <br> break them). */
function htmlAllLines(html) {
  const blocks = String(html ?? "")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|template)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<br\s*\/?>|<\/(p|div|li|dt|dd|tr|td|th|h[1-6]|section|article|header|footer|aside|nav|figcaption|caption|summary|details|blockquote|pre|ul|ol|dl|table|main)\s*>/gi, "\n");
  return htmlText(blocks.replace(/\n/g, " \u0000 "))
    .split("\u0000")
    .map((line) => line.trim())
    .filter(Boolean);
}

/** The visible text of an HTML page as lines, without lines that only say an item is unavailable. */
export function htmlLines(html) {
  return htmlAllLines(html).filter((line) => !UNAVAILABLE_RE.test(line));
}

/** The line a card shows under its title when its command gives none: the page's own <meta name="description">, as
 *  [text] (none: []). It is no text of the page, so the page's lines never held it. */
function pageDescription(html) {
  const text = String(html ?? "").replace(/<!--[\s\S]*?-->/g, " ").replace(/<(script|style|template)\b[\s\S]*?<\/\1\s*>/gi, " ");
  for (const tag of text.matchAll(LOAD_TAG)) {
    if (tag[1].toLowerCase() !== "meta") continue;
    const attrs = new Map([...tag[2].matchAll(TAG_ATTR)].map((a) => [a[1].toLowerCase(), a[2] ?? a[3] ?? a[4] ?? ""]));
    if ((attrs.get("name") ?? "").toLowerCase() === "description" && attrs.get("content")?.trim()) return [htmlText(attrs.get("content")).trim()];
  }
  return [];
}

/** The source lines an HTML page draws by hand, each element whose class names "trust": [{ line, linked }], its words
 *  and whether a link (an <a> with an href) is in it. */
export function htmlSourceLines(html) {
  const text = String(html ?? "")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|template)\b[\s\S]*?<\/\1\s*>/gi, " ");
  const attr = (tag, name) => {
    const found = [...tag[2].matchAll(TAG_ATTR)].find((a) => a[1].toLowerCase() === name);
    return found ? found[2] ?? found[3] ?? found[4] ?? "" : null;
  };
  const out = [];
  for (const tag of text.matchAll(LOAD_TAG)) {
    if (!(attr(tag, "class") ?? "").split(/\s+/).includes("trust")) continue;
    // its content runs to the end tag that closes it
    const start = tag.index + tag[0].length;
    const ends = new RegExp(`<(/?)${tag[1]}\\b(?:[^>"']|"[^"]*"|'[^']*')*>`, "gi");
    ends.lastIndex = start;
    let end = text.length;
    for (let depth = 1, next; (next = ends.exec(text));) {
      if (!next[1]) depth += 1;
      else if (--depth === 0) {
        end = next.index;
        break;
      }
    }
    const inner = text.slice(start, end);
    const linked = [...inner.matchAll(LOAD_TAG)].some((t) => t[1].toLowerCase() === "a" && attr(t, "href") !== null);
    out.push({ line: htmlText(inner).replace(/\s+/g, " ").trim(), linked });
  }
  return out;
}

/** A source line that needs no link: it says nothing on it was checked ("…, not checked", "From what Octo knows"), or
 *  only that a value is unknown, in site.js's words ("Unknown", "Price unknown · why", "To confirm"). */
export const SAYS_UNCHECKED = /\bnot checked\b|\bfrom what octo knows\b|^(?:[\p{L} ]+ )?(?:unknown|to confirm)(?: · .*)?$/iu;

const MONTH = "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const WEEKDAY = "(?:mon|tue(?:s)?|wed(?:nes)?|thu(?:r(?:s)?)?|fri|sat(?:ur)?|sun)(?:day)?";
const DAY = `(?:\\d{1,2}(?:st|nd|rd|th)?\\.?(?:\\s+(?:of\\s+)?|-)${MONTH}\\b|${MONTH}\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?\\b|\\d{4}-\\d{1,2}-\\d{1,2}\\b|\\d{1,2}[./]\\d{1,2}[./]\\d{2,4}\\b)`;
// What makes the words a sentence, not a caption: before them, a word that says the opposite ("not checked 20 Nov",
// "never checked", "wasn't checked", "not yet checked") or a sentence for a visitor ("can be seen 3 Oct", "must be
// checked", "couldn't be checked", "best seen 12 Aug", "first seen 3 Sep"); after them, the rest of a span of days
// ("3 Oct to 15 Jan").
const NO_CAPTION_BEFORE = "(?<!(?:\\b(?:not|never|yet|be|been|being|best|first)|n['’]t)\\s+)";
const NO_SPAN_AFTER = `(?!(?:,?\\s*\\d{4})?\\s*(?:to|until|till|through|[–—-])\\s*(?:${WEEKDAY}\\.?,?\\s+)?${DAY})`;
/** "checked 20 Nov 2026", "seen 5 Aug", "Checked on November 8, 2026", "checked 2026-11-20", "Last checked: 20 Nov",
 *  "checked Thu 20 Nov": the caption site.trust and site.cite write from how a fact's page was read, here as typed
 *  words. A day is a day and a month by name, either way round, or a whole date in numbers (never "20/11", which
 *  "checked 2/3 of the rooms" would read as). Never a line that says the opposite or a sentence for a visitor (above),
 *  nor words put together while the page runs ("checked " + day), which the check cannot read. */
export const TYPED_READ = new RegExp(`${NO_CAPTION_BEFORE}\\b(?:checked|seen)(?:\\s*:)?\\s+(?:on\\s+)?(?:${WEEKDAY}\\.?,?\\s+)?(?:the\\s+)?${DAY}${NO_SPAN_AFTER}`, "i");

/** The typed words as a line holds them, each time it has them, for the check to say what to delete: "checked 20 Nov
 *  2026 on maker.example", with the day's year and the site the caption names after it, which are part of what was
 *  typed. A line that has them twice names both: deleting only the first, a check would find the second. */
const TYPED_WORDS = new RegExp(`${TYPED_READ.source}(?:(?:,?\\s+|-)\\d{4}\\b)?(?:\\s+on\\s+[\\w-]+(?:\\.[\\w-]+)+)?`, "gi");
export function typedWords(line) {
  return [...String(line ?? "").matchAll(TYPED_WORDS)].map((found) => found[0]);
}

/** A line of at most 160 characters that holds the words found in it at [at, end): the whole line when it is that
 *  short, its start when they are there, else from 60 characters before them, with "…" where it is cut. */
function around(line, at, end) {
  if (line.length <= 160) return line;
  const from = end <= 159 ? 0 : Math.max(0, at - 60);
  const cut = line.slice(from, from + (from ? 158 : 159));
  return `${from ? "…" : ""}${cut.trim()}${from + cut.length < line.length ? "…" : ""}`;
}

/** The texts that say "checked <date>" or "seen <date>" in typed words, each once: `{ line, words }`, the text as one
 *  line of at most 160 characters with those words in it, and the words to delete as the whole text holds them
 *  (typedWords). Read from the line as quoted, a second caption past its cut went unnamed, and one at the cut was named
 *  in part ("checked 20 Nov" of "checked 20 Nov 2026 on museum.example"). */
function typedFinds(texts) {
  const out = [];
  for (const text of texts) {
    const whole = String(text ?? "").replace(/\s+/g, " ").trim();
    const found = TYPED_READ.exec(whole);
    if (!found) continue;
    const line = around(whole, found.index, found.index + found[0].length);
    if (!out.some((t) => t.line === line)) out.push({ line, words: typedWords(whole) });
  }
  return out;
}

/** The lines typedFinds quotes. */
export function typedReads(texts) {
  return typedFinds(texts).map((t) => t.line);
}

/** Every string a data file holds, whatever its key says of it, except its "expect" list (never shown) and a fact's
 *  "viewer", which names the reader that read its page and is never drawn: site.trust and site.cite only ask whether
 *  it names one. */
function everyString(value, out = []) {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const v of value) everyString(v, out);
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) if (!["expect", "viewer"].includes(k.toLowerCase())) everyString(v, out);
  return out;
}

/** Words that say a fact's page wasn't read: the browser's own for a page that stopped it (runtime-agent
 *  `browser_hand_back` STOP_WORDS: "The page didn't answer in time", "… asked to sign in", "… couldn't be read"), the
 *  reader's ("maker.example did not answer", "Not read: …", "robots.txt disallows …"), and "Not checked". Such a fact
 *  is no value but a note, as site.js reads it (site.unread): it counts as none, cites no page, and the page never
 *  draws "checked" or "seen" for it, whatever its source, day or reader say. A comparison's Details said "WIRED review ·
 *  Not read · checked 25 Nov on wired.com ↗" of a review whose page the reader was refused (a local test, Nov 25).
 *  A value is read so only when it is those words and nothing else (UNREAD_VALUE), never one that begins with or holds
 *  them ("Refused entry for dogs", "Did not answer requests for comment", "It cannot be read in bright sun"), and a note
 *  only when its fact has no value of its own (UNREAD_NOTE): a shop's price read on its page, noted "the maker's page
 *  did not answer in time", is that price. Read in any note, the words drew a shop's price "Unknown", and a review's
 *  "Refused without a charger in the box" a note (a review of this check, Dec 11). English only: a backstop for the
 *  page skill's rule, that a value whose page wasn't read is only its "url" (where to check) and a "note". site.js
 *  holds the same words. */
/** What wasn't read: a page, a site or what one holds, named or not ("the page", "WIRED's review page",
 *  "maker.example"), never a person or a thing a value is about ("Staff", "Customer support"). */
const UNREAD_SUBJECT = "(?:(?:the|its|this|that|their|one)\\s+)?(?:(?!(?:at|on|from|by|for|of|in|to|with|and|or)\\s)[\\w'’-]+\\s+){0,3}?"
  + "(?:page|site|website|article|review|server|planner|[\\w-]+(?:\\.[\\w-]+)*\\.[a-z]{2,})s?";
/** How it wasn't read. */
const UNREAD_HOW = "(?:" + [
  "(?:was|were|is|are)(?: not|n['’]t) (?:read|opened)",
  "(?:could(?: not|n['’]t)|cannot|can not|can['’]t) be (?:read|reached|opened|loaded)",
  "(?:did|does)(?: not|n['’]t) (?:answer|respond|load)(?: in time)?(?: at [\\w-]+(?:\\.[\\w-]+)+)?",
  "timed out",
  "(?:was |were )?(?:refused|blocked|disallowed)(?: by (?:the )?(?:robots\\.txt|reader|browser))?",
  "refused (?:the )?(?:read|reader|browser|request)",
  "(?:asked|asks) (?:to sign in|automated browsers not to read it)",
  "(?:is|was) behind a paywall",
  "showed a check that a person is browsing",
  "(?:is|was) a file to download",
  "showed private details(?:, so octo stopped there)?",
  "(?:is|was) on a site octo only links to",
  "(?:is|was)(?: not|n['’]t) at the address octo tried",
  "(?:is|was) covered by a (?:cookie )?(?:notice|dialog)(?: or dialog)?(?: the browser couldn['’]t close)?",
].join("|") + ")";
const UNREAD_BY = "(?:refused|blocked|disallowed) by (?:the )?(?:robots(?:\\.txt)?|reader|browser|site|page|server)";
const UNREAD_NOT = "not (?:yet )?(?:read|checked)(?: yet)?";
/** Why, after "Not read" or "Refused by robots.txt": "Not read: page did not answer in time", "Not read (robots.txt)",
 *  "Not read because of a paywall". */
const UNREAD_WHY = "(?:(?:\\s*[:·(,;]|\\s+[-–—]|\\s+(?:because|due to)\\b).*)?";
/** A value that is only words that say its page wasn't read, with why in brackets ("The site refused the read (HTTP
 *  403)"). */
export const UNREAD_VALUE = new RegExp(`^\\s*(?:${UNREAD_NOT}${UNREAD_WHY}|${UNREAD_BY}${UNREAD_WHY}`
  + `|robots\\.txt (?:refused|refuses|disallows|blocked|blocks)\\b.*|${UNREAD_SUBJECT}\\s+${UNREAD_HOW}(?:\\s*\\([^)]*\\))?)\\s*[.!]?\\s*$`, "i");
/** A note that says its fact's page wasn't read: the words anywhere in it. Never "not checked", which a note says of
 *  its value on a page that was read ("The homepage advertises rooms from £55 … Date-specific price not checked."). */
export const UNREAD_NOTE = new RegExp(["\\bnot (?:yet )?read(?: yet)?\\b", `\\b${UNREAD_BY}`, "\\brobots\\.txt\\b",
  `\\b${UNREAD_SUBJECT}\\s+${UNREAD_HOW}(?![\\w'’-])`, "\\bdid(?: not|n['’]t) answer in time\\b", "\\btimed out\\b"].join("|"), "i");
/** Does this fact say its page wasn't read: its value, when it has one, else its note (UNREAD_VALUE, UNREAD_NOTE)? Never
 *  a check's record, read by its status, nor a row or a page (an object that holds others): a row whose note said its
 *  maker's page did not answer hid its facts, read on a shop's page, from the check (a review of this check, Dec 11). */
export const saysUnread = (fact) => {
  if (!fact || typeof fact !== "object" || Array.isArray(fact) || (fact.prov && fact.type)) return false;
  if (Object.values(fact).some((value) => value && typeof value === "object")) return false;
  const value = fact.v == null ? "" : String(fact.v).trim();
  if (value && !NO_VALUE.test(value)) return UNREAD_VALUE.test(value);
  return !fact.est && fact.note != null && UNREAD_NOTE.test(String(fact.note));
};

/** A fact that says how its page was read, as site.js reads one: an https page and a "viewer" that names its reader,
 *  never a search, and no words that say its page wasn't read. Only for such a fact do site.trust and site.cite write
 *  "checked" or "seen". */
const readFact = (value) => typeof value.url === "string" && /^\s*https:\/\//i.test(value.url)
  && typeof value.viewer === "string" && !!value.viewer.trim() && !/(^|[^a-z])search/i.test(value.viewer) && !saysUnread(value);

/** The strings such a fact holds itself in a data file, as everyString reads them: its value, its source, its note. */
function readFactStrings(value, out = []) {
  if (Array.isArray(value)) for (const v of value) readFactStrings(v, out);
  else if (value && typeof value === "object") {
    const fact = readFact(value);
    for (const [k, v] of Object.entries(value)) {
      if (["expect", "viewer"].includes(k.toLowerCase())) continue;
      if (typeof v !== "string") readFactStrings(v, out);
      else if (fact) out.push(v);
    }
  }
  return out;
}

/** Every string value in a JSON value (keys are not shown, values are), except the "expect" list, lists of what is
 *  unavailable, and strings that only say an item is. */
export function jsonStrings(value, out = []) {
  if (typeof value === "string") {
    if (!UNAVAILABLE_RE.test(value)) out.push(value);
  } else if (typeof value === "number") out.push(String(value));
  else if (Array.isArray(value)) for (const v of value) jsonStrings(v, out);
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) if (!UNAVAILABLE_KEYS.has(k.toLowerCase())) jsonStrings(v, out);
  }
  return out;
}

function siteFiles(root) {
  const files = [];
  const walk = (dir, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (files.length >= MAX_FILES) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith(".") && depth < 4) walk(full, depth + 1);
      } else if (entry.isFile() && (/\.(html?|json|geojson|m?js|css)$/i.test(entry.name) || SOURCE.test(entry.name)) && entry.name !== "bound.json" && entry.name !== "package.json") {
        files.push(full);
      }
    }
  };
  walk(root, 0);
  return files;
}

/** Page code the check does not read as a script (JSX, TypeScript, a framework's components): its words are only words
 *  the page may show. */
const SOURCE = /\.(?:jsx|tsx|m?ts|vue|svelte|astro)$/i;
/** A source that fetches text from another site while the page runs (fetch, EventSource or WebSocket given its address). */
const SOURCE_LOADS = /\b(?:fetch|EventSource|WebSocket)\s*\(\s*[`'"]\s*(?:(?:https?|wss?):)?\/\//i;
/** The starters' shared helpers (site.js) define `site`: their own words are no page's text. */
const DEFINES_SITE = /\bwindow\.site\s*=\s*\{/;
/** The compare starter's app.js writes the line under a comparison's title itself, from its sorts and cells
 *  (`lede: verdict(…)`), so data.json's "lede" is not drawn on that page. A page made before keeps its own app.js,
 *  which draws it. */
const OWN_LEDE = /\blede\s*:\s*verdict\s*\(/;
/** The compare starter's app.js names what each row is still missing itself, from its cells (`gapsByRow(…)`): under
 *  "Still to confirm", or under its title on a page made before. A page with its own app.js may name nothing. */
const OWN_GAPS = /\bgapsByRow\s*\(/;
/** The compare starter's own columns(), which draws a comparison's first five: read from the code, since an app.js
 *  changed to draw more of them keeps its first comment. */
const COMPARE_APP = /\(data\.columns \|\| \[\]\)\.slice\(0, 5\)/;
/** The compare or ranked starter's own app.js, which draws each value with site.trust: only there does the check know
 *  how the page draws a value with no source. */
const STARTER_DRAWS = /^\s*\/\*\s*(?:Compare|Ranked) starter\b/;
/** Code that sets HTML from a string (`el.innerHTML = …`, `+=`, outerHTML, insertAdjacentHTML). The starters draw
 *  text with site.h, always as text, and a fact with site.trust, which links its page; HTML from a string is text the
 *  check cannot read, and runs whatever markup it holds. Read in code only (codeOnly), so words in a string, a comment
 *  or a regular expression set nothing. */
const SETS_HTML = /\.\s*(?:innerHTML|outerHTML)\s*(\+?)=(?!=)|\.\s*insertAdjacentHTML\s*\(/g;
/** What follows an `=` that only empties an element (`el.innerHTML = "";`): an empty string, and the assignment ends. */
const EMPTY_STRING = /^\s*(["'`])\1\s*(?:[;,)}]|$)/;
/** The lines of a script that set HTML from a string: [{ line, code }], numbered from `first`. A line that only empties
 *  an element draws nothing; one that also sets HTML is named. */
function htmlFromStrings(source, first = 1) {
  const lines = String(source).split("\n");
  const out = [];
  codeOnly(source).split("\n").forEach((code, index) => {
    // m[1]: "" for "=", "+" for "+=", none for insertAdjacentHTML
    const sets = [...code.matchAll(SETS_HTML)].some((m) => m[1] !== "" || !EMPTY_STRING.test(code.slice(m.index + m[0].length)));
    if (!sets) return;
    const text = lines[index].trim();
    out.push({ line: first + index, code: text.length > 100 ? `${text.slice(0, 99)}…` : text });
  });
  return out;
}
/** The scripts an HTML page carries in itself: [attributes, source]. */
const INLINE_SCRIPTS = /<script\b(?![^>]*\bsrc\s*=)([^>]*)>([\s\S]*?)<\/script\s*>/gi;
/** An inline script's type that is JavaScript (none is too); a JSON block or a template is not the page's script. */
const SCRIPT_TYPE = /(?:^|\s)type\s*=\s*["']?\s*([^"'\s>]*)/i;
const JS_TYPE = /^(?:module|(?:text|application)\/(?:java|ecma)script)?$/i;

// ---------- what a page loads from outside its folder ----------
// A page is served from its own folder: its card serves the folder it runs in, at "/". So a file it loads from another
// folder is not there when it is served, and the page would change whenever that folder does. That is a path that
// climbs out of the folder ("../other-page/site.js", also through a <base href>), a path from the site's root that names
// no file of the folder but one of a folder above it ("/sites/other-page/site.js", or "/other-page/site.js" as a folder
// of sites serves it), and a link in the folder to another folder's file, which the binder never serves.

const SCHEME = /^[a-z][a-z\d+.-]*:/i;

/** A folder of the site paths start from: its path in the site (`parts`), whether that path came from the site's root
 *  (`rooted`) or climbed above it (`out`), and where it is on disk (`abs`; `root`, the site's folder). */
const folderAt = (root, from) => {
  const parts = from ? from.split("/").filter(Boolean) : [];
  return { parts, rooted: false, out: false, abs: path.join(root, ...parts), root };
};

/** A part of a path as the binder reads it ("%20" a space). */
const decoded = (part) => {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
};

/** Where `ref` lands from the folder `start`, as a folder of the same shape (`dir`: it names a folder), or null for an
 *  address of another site, a data: URL, a fragment or nothing. */
function land(ref, start) {
  const raw = String(ref ?? "").trim().replace(/\\/g, "/");
  if (SCHEME.test(raw) || raw.startsWith("//")) return null;
  // a browser reads "%2e" as a dot
  const file = raw.split(/[?#]/)[0].replace(/%2e/gi, ".");
  if (!file) return null;
  const rooted = file.startsWith("/");
  const parts = rooted ? [] : [...start.parts];
  let out = !rooted && start.out;
  let abs = rooted ? start.root : start.abs;
  for (const part of file.split("/")) {
    if (part === "..") {
      if (parts.length) parts.pop();
      else out = true;
      abs = path.dirname(abs);
    } else if (part && part !== ".") {
      parts.push(decoded(part));
      abs = path.join(abs, decoded(part));
    }
  }
  return { parts, rooted: rooted || start.rooted, out, abs, root: start.root, dir: file.endsWith("/") };
}

/** The folder a page's relative paths start from: its own, or the one its <base href> names; null when that is another
 *  site's address, so they load nothing from the site. */
function baseFolder(page, href) {
  const raw = String(href ?? "").trim();
  if (!raw) return page;
  if (SCHEME.test(raw) || raw.replace(/\\/g, "/").startsWith("//")) return null;
  const at = land(raw, page);
  if (!at) return page;
  if (!at.dir && at.parts.length) {
    at.parts.pop();
    at.abs = path.dirname(at.abs);
  }
  return at;
}

/** Where `ref`, given in a file in `from` (its folder in the site, "" at the top) under a page whose <base href> is
 *  `base`, lands when the site is served from its own folder at "/": `{ path, rooted }` (its path in the folder,
 *  "img/a.png"; `rooted` when given from the site's root, "/img/a.png"), `{ out: true }` when it climbs above the
 *  folder, or null for an address of another site, a data: URL, a fragment or nothing. */
export function servedPath(ref, from = "", base = null) {
  const start = baseFolder(folderAt("/site", from), base);
  const at = start && land(ref, start);
  if (!at) return null;
  return at.out ? { out: true } : { path: at.parts.join("/"), rooted: at.rooted };
}

const LOAD_TAG = /<([a-z][\w-]*)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi;
const TAG_ATTR = /([^\s=/>"']+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/g;
const CSS_LOAD = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]+))\s*\)|@import\s+(?:"([^"]*)"|'([^']*)')/gi;
/** A <link> that loads what it names (a style, an icon, a manifest, a preload), not one that only points at a page. */
const LOADING_LINK = /(?:^|\s)(?:stylesheet|icon|manifest|preload|modulepreload|prefetch)(?:\s|$)|-icon(?:\s|$)/i;
/** A string in a script that names a file: one above its own folder ("../other/data.json": fetched, imported, a data
 *  path), not a folder or a bare "../" that code compares with; or one from the site's root with an extension
 *  ("/sites/other/data.json"), not a route ("/api/save"). */
const SCRIPT_PATH = /(["'`])((?:\.\/)*\.\.\/[^"'`\s$]*[\w-]|\/(?![/*])[^"'`\s$?#]*\.[A-Za-z\d]{1,8})\1/g;
const cssLoads = (css) => [...String(css).matchAll(CSS_LOAD)].map((m) => m.slice(1).find((v) => v != null) ?? "");
const scriptPaths = (source) => [...String(source).matchAll(SCRIPT_PATH)].map((m) => m[2]);

/** What an HTML page loads, from where its relative paths start: what an element loads (src, srcset, poster, an
 *  <object>'s data, a loading <link>'s href, an SVG image's href), what its styles load, and the paths its scripts (and
 *  an import map) name; and its <base href>, if any. */
function htmlLoads(html) {
  const refs = [];
  const text = String(html).replace(/<!--[\s\S]*?-->/g, " ").replace(/<(script|style)\b([^>]*)>([\s\S]*?)<\/\1\s*>/gi, (all, tag, attrs, body) => {
    // a script the page carries reads its paths from the page; a JSON block or a template is no script
    if (tag.toLowerCase() === "style") refs.push(...cssLoads(body));
    else if (JS_TYPE.test(SCRIPT_TYPE.exec(attrs)?.[1] ?? "") || /^importmap$/i.test(SCRIPT_TYPE.exec(attrs)?.[1] ?? "")) refs.push(...scriptPaths(body));
    return `<${tag}${attrs}>`;
  });
  let base = null;
  for (const [, name, attrs] of text.matchAll(LOAD_TAG)) {
    const tag = name.toLowerCase();
    const values = Object.fromEntries([...attrs.matchAll(TAG_ATTR)].map(([, key, ...v]) => [key.toLowerCase(), v.find((x) => x != null) ?? ""]));
    if (tag === "base") {
      if (base === null && "href" in values) base = values.href;
      continue;
    }
    for (const [key, value] of Object.entries(values)) {
      if (key === "srcset") for (const each of value.split(",")) refs.push(each.trim().split(/\s+/)[0]);
      else if (key === "src" || key === "poster" || (key === "data" && tag === "object")) refs.push(value);
      else if ((key === "href" || key === "xlink:href") && ((tag === "link" && LOADING_LINK.test(values.rel ?? "")) || tag === "image" || tag === "use" || tag === "feimage")) refs.push(value);
      else if (key === "style") refs.push(...cssLoads(value));
    }
  }
  return { refs, base };
}

/** Whether `inner` is `outer` or a path under it. */
function within(outer, inner) {
  const rel = path.relative(outer, inner);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** The real path of `file`, or the path itself when it cannot be resolved. */
function realOr(file) {
  try {
    return fs.realpathSync(file);
  } catch {
    return file;
  }
}

function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** What the site in `root` loads from outside its folder, `{ outside, targets }`: in `outside`, each file that loads
 *  something from there with what it names (`{ file, loads }`) and each link to another folder's file (`{ file, link }`,
 *  the link and where it points from the folder); in `targets`, the files those name on disk. A script's path above its
 *  folder counts only when it climbs out from the script's folder and from the top of the site alike (fetch reads it
 *  from the page, an import from the script). */
function outsideLoads(files, root) {
  const real = realOr(root);
  const above = [];
  for (let dir = path.dirname(real); !above.includes(dir); dir = path.dirname(dir)) above.push(dir);
  // where a path lands, when that is outside the folder: a file it names there (or the path), else null
  const outsideOf = (at) => {
    if (!at) return null;
    if (at.out) return at.abs;
    // a path from the site's root names a file of the folder, or the binder's own (__bind/)
    if (!at.rooted || at.dir || !at.parts.length || at.parts[0] === "__bind" || fs.existsSync(path.join(root, ...at.parts))) return null;
    return above.map((dir) => path.join(dir, ...at.parts)).find(isFile) ?? null;
  };
  const outside = [];
  const targets = [];
  for (const { file, rel, raw } of files) {
    const from = path.posix.dirname(rel) === "." ? "" : path.posix.dirname(rel);
    const here = folderAt(root, from);
    const found = [];
    if (/\.html?$/i.test(file)) {
      const { refs, base } = htmlLoads(raw);
      const start = baseFolder(here, base);
      if (start) for (const ref of refs) found.push([ref, outsideOf(land(ref, start))]);
    } else if (/\.css$/i.test(file)) {
      for (const ref of cssLoads(raw)) found.push([ref, outsideOf(land(ref, here))]);
    } else if (/\.m?js$/i.test(file)) {
      for (const ref of scriptPaths(raw)) {
        const target = outsideOf(land(ref, here));
        found.push([ref, target && (!from || outsideOf(land(ref, folderAt(root, "")))) ? target : null]);
      }
    }
    const loads = [];
    for (const [ref, target] of found) {
      if (!target || loads.includes(ref.trim())) continue;
      loads.push(ref.trim());
      targets.push(target);
    }
    if (loads.length) outside.push({ file: rel, loads });
  }
  // a link in the folder to a file or folder of another (the binder serves none: it would answer 404)
  const walk = (dir, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        let target;
        try {
          target = fs.realpathSync(full);
        } catch {
          try {
            target = path.resolve(dir, fs.readlinkSync(full));
          } catch {
            continue;
          }
        }
        if (within(real, target)) continue;
        outside.push({ file: path.relative(root, full).split(path.sep).join("/"), link: path.relative(real, target).split(path.sep).join("/") });
        targets.push(target);
      } else if (entry.isDirectory() && depth < 4) walk(full, depth + 1);
    }
  };
  walk(root, 0);
  return { outside, targets };
}

/** The starter whose files a page loads from another folder, from the first line of a starter's script among them
 *  ("/* Compare starter: …"), else blank: every starter brings theme.css and site.js, and blank nothing else a page
 *  would load. */
function borrowedStarter(targets) {
  for (const target of targets) {
    if (!/\.m?js$/i.test(target)) continue;
    let head = "";
    try {
      const fd = fs.openSync(target, "r");
      try {
        const buffer = Buffer.alloc(200);
        head = buffer.toString("utf8", 0, fs.readSync(fd, buffer, 0, 200, 0));
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      continue;
    }
    const name = /^\s*\/\*\s*([A-Za-z]+) starter\b/.exec(head)?.[1]?.toLowerCase();
    if (name && Object.hasOwn(STARTERS, name)) return name;
  }
  return "blank";
}

/** site.js's version, [major, minor, patch], or null. */
function siteVersion(source) {
  const m = /\bversion\s*:\s*["'](\d+)\.(\d+)(?:\.(\d+))?["']/.exec(source);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : null;
}
const before = (version, [major, minor]) => !!version && (version[0] < major || (version[0] === major && version[1] < minor));

/** What the site can show: [{ file, kind, text }] for its HTML pages, data files and scripts ("html", "data",
 *  "script"), the "expect" list of data.json, its own scripts ([{ file, other, loads }]: a script file, or the
 *  scripts an HTML page carries; `other`, the words they hold where the check cannot place them, and `loads`, whether
 *  they fetch text from another site), the source lines its pages and scripts draw by hand ([{ file, line, linked }]),
 *  the lines that say "checked <date>" or "seen <date>" in typed words (`typed`: [{ file, line, words }], `words` those
 *  to delete, from what the build writes by hand: its HTML pages with the description its card shows, its own scripts
 *  and data.json; never a file a command writes, such as a check's records or a map's layers, which may quote a page's
 *  own words; `fact`: true on a line that a fact of data.json holds which says how its page was read, so its caption
 *  is drawn already), the lines that set HTML from a string (`markup`), what it loads from outside its folder
 *  (`outside`) and the starter whose files those are (`starter`). */
export function readSite(dir) {
  const root = path.resolve(dir);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new Error(`no site folder at ${dir}`);
  const parts = [];
  const scripts = [];
  const trust = [];
  const typed = [];
  const markup = [];
  let declared = [];
  const files = [];
  const typedIn = (file, texts, facts = []) => {
    const inFact = new Set(typedReads(facts));
    for (const { line, words } of typedFinds(texts)) if (!typed.some((t) => t.file === file && t.line === line)) typed.push({ file, line, words, ...(inFact.has(line) ? { fact: true } : {}) });
  };
  for (const file of siteFiles(root)) {
    try {
      if (fs.statSync(file).size > MAX_FILE_BYTES) continue;
      files.push({ file, rel: path.relative(root, file).split(path.sep).join("/"), raw: fs.readFileSync(file, "utf8") });
    } catch {
      continue;
    }
  }
  // site.js before 1.7.0 draws nothing for a second argument to site.h that is not its props (h("p", "text"))
  const childArg = !files.some(({ file, raw }) => /\.m?js$/i.test(file) && DEFINES_SITE.test(raw) && before(siteVersion(raw), [1, 7]));
  // `typed`, what a script types: its lines with each fact's own fields apart (the "date" after a value that ends
  // "… must be checked" is no "checked <date>": site.trust writes that fact's caption), and every other string it holds
  const read = (source) => {
    const script = readScript(source, { childArg, lists: UNAVAILABLE_KEYS });
    return { ...script, typed: [...readScript(source, { childArg, lists: UNAVAILABLE_KEYS, apart: true }).lines, ...script.data, ...script.other] };
  };
  const ownLede = files.some(({ rel, raw }) => rel === "app.js" && OWN_LEDE.test(raw));
  const shownText = (script) => [...script.lines, ...script.data].filter((text) => !UNAVAILABLE_RE.test(text));
  const otherText = (script) => script.other.filter((text) => !UNAVAILABLE_RE.test(text));
  for (const { file, rel, raw } of files) {
    if (/\.css$/i.test(file)) continue;
    if (/\.html?$/i.test(file)) {
      // an HTML page's own scripts, each line numbered as it is in the page; never the page's text
      for (const m of raw.matchAll(INLINE_SCRIPTS)) {
        if (!JS_TYPE.test(SCRIPT_TYPE.exec(m[1])?.[1] ?? "") || DEFINES_SITE.test(m[2])) continue;
        const start = m.index + m[0].indexOf(">") + 1;
        markup.push(...htmlFromStrings(m[2], raw.slice(0, start).split("\n").length).map((line) => ({ file: rel, ...line })));
      }
    } else if (!/\.(geo)?json$/i.test(file) && !DEFINES_SITE.test(raw)) markup.push(...htmlFromStrings(raw).map((line) => ({ file: rel, ...line })));
    if (/\.(geo)?json$/i.test(file)) {
      let value;
      try {
        value = JSON.parse(raw);
      } catch {
        continue;
      }
      if (rel === "data.json" && Array.isArray(value?.expect)) declared = parseExpect(value.expect);
      // a comparison's stored lede is not drawn: only the words the page shows count
      if (rel === "data.json" && ownLede && value && typeof value === "object" && "lede" in value) value = { ...value, lede: undefined };
      parts.push({ file: rel, kind: "data", text: jsonStrings(value).join("\n") });
      if (rel === "data.json") typedIn(rel, everyString(value), readFactStrings(value));
    } else if (SOURCE.test(file)) {
      scripts.push({ file: rel, other: raw, loads: SOURCE_LOADS.test(raw) });
    } else if (/\.m?js$/i.test(file)) {
      if (DEFINES_SITE.test(raw)) continue;
      const script = read(raw);
      parts.push({ file: rel, kind: "script", text: shownText(script).join("\n") });
      scripts.push({ file: rel, other: otherText(script).join("\n"), loads: script.loads });
      for (const line of script.trust) trust.push({ file: rel, ...line });
      typedIn(rel, script.typed);
    } else {
      const inline = [...raw.matchAll(INLINE_SCRIPTS)]
        .filter(([, attrs, source]) => JS_TYPE.test(SCRIPT_TYPE.exec(attrs)?.[1] ?? "") && source.trim() && !DEFINES_SITE.test(source))
        .map(([, , source]) => read(source));
      parts.push({ file: rel, kind: "html", text: [...htmlLines(raw), ...inline.flatMap(shownText)].join("\n") });
      if (inline.length) scripts.push({ file: rel, other: inline.flatMap(otherText).join("\n"), loads: inline.some((s) => s.loads) });
      for (const line of [...htmlSourceLines(raw), ...inline.flatMap((s) => s.trust)]) trust.push({ file: rel, ...line });
      typedIn(rel, [...htmlAllLines(raw), ...pageDescription(raw), ...inline.flatMap((script) => script.typed)]);
    }
  }
  const { outside, targets } = outsideLoads(files, root);
  return { root, parts, declared, scripts, trust, typed, markup, outside, starter: outside.length ? borrowedStarter(targets) : null };
}

/** Which expected items the site shows, and where; which it leaves out; and which it cannot tell about (`unknown`):
 *  their words are in a script where the check cannot place them, or a script fetches text from another site, so the
 *  page may show them all the same (`unread`: those scripts). An item no file of the site names is missing. `outside`:
 *  the files its pages, styles and scripts load from outside its folder, and its links to another folder's files, with
 *  the starter whose files those are (`starter`). `unlinked`: the source lines that link no page ([{ file, line }]):
 *  each drawn by hand with nothing in it that links (or that the check cannot read), and each fact site.trust would
 *  draw with its source and no page; never one that says it is not checked, or only that a value is unknown.
 *  `typed`: the lines that say "checked <date>" or "seen <date>" in typed words ([{ file, line }]), linked or not.
 *  `markup`: the lines that set HTML from a string ([{ file, line, code }]). */
export function checkSite(dir, expect = []) {
  const site = readSite(dir);
  const items = parseExpect([...site.declared, ...parseExpect(expect)]);
  const parts = site.parts.map((p) => ({ file: p.file, text: hay(p.text) }));
  const scripts = site.scripts.map((s) => ({ file: s.file, loads: s.loads, text: hay(s.other) }));
  const shown = [];
  const missing = [];
  const unknown = [];
  const unread = new Set();
  for (const item of items) {
    const where = parts.filter((p) => named(p.text, item)).map((p) => p.file);
    if (where.length) {
      shown.push({ item, files: where.slice(0, 3) });
      continue;
    }
    const held = scripts.filter((s) => s.loads || named(s.text, item)).map((s) => s.file);
    if (!held.length) missing.push(item);
    else {
      unknown.push(item);
      for (const file of held) unread.add(file);
    }
  }
  const unlinked = site.trust.filter((t) => t.line && !t.linked && !t.unread && !SAYS_UNCHECKED.test(t.line)).map(({ file, line }) => ({ file, line }));
  return { items, shown, missing, unknown, unread: [...unread], unlinked, typed: site.typed, markup: site.markup, files: site.parts.map((p) => p.file), outside: site.outside, starter: site.starter };
}

// ---------- the values of a page of options (the compare and ranked starters' data.json) ----------
// Each value on such a page names the page it was read on and the day ("checked 27 Oct on maker.com"), and a value
// nobody found says so with why; a dash or "n/a" is not a value. A filter from a stated limit ("under €600") counts
// only values the page shows: the starters' site.byFilter lists a row whose value is unknown apart ("Price
// unknown"), never as within the limit. A row of a comparison is a candidate a page read names (a value's or a
// "sources" page), or only a search result ("found": its site, drawn "Not checked"). A page the person asked for from
// what Octo knows, with nothing looked up ("from": "memory"), cites no page at all: each value reads "<value>, not
// checked". The line under a comparison's title names the option each "sort" entry puts first, so two or more options
// with no entry by a column that reads as a number, while one reads as a number in every row, are asked for one per
// amount the person compares by. A value that says its page wasn't read ("Not read", "did not answer") is a note, and
// a comparison draws five columns: one past them is named, never left off silently.
// These rules read the data the same way site.js and the compare starter draw it.

/** A value that only says nothing is known: blank, dashes, "?", "n/a", "unknown", "TBD" (site.js: no value). */
export const NO_VALUE = /^(?:[\s\-\u2010-\u2015?.\u00b7\u2026/]*|n\s*\/\s*a|unknown|tb[ad])$/i;
const valueOf = (fact) => (fact && typeof fact === "object" && fact.v != null ? String(fact.v) : "");
/** A value the page shows: neither one that says nothing (NO_VALUE) nor one that says its page wasn't read (UNREAD). */
const hasValue = (fact) => !!valueOf(fact) && !NO_VALUE.test(valueOf(fact).trim()) && !saysUnread(fact);
const httpsUrl = (url) => {
  try {
    return new URL(String(url)).protocol === "https:";
  } catch {
    return false;
  }
};

/** The first number in a text, read the way shops write it (site.js: numberIn): a ".", ",", space or "'" before
 *  exactly three digits groups thousands ("1.299", "1 299", "1,299" are 1299), and the last "." or "," is the decimal
 *  mark otherwise ("1.299,00" is 1299, "549,99" is 549.99, "4.6" is 4.6). */
export function numberIn(text) {
  const m = /(-?)(\d+)((?:[.,'\u2019 \u00a0\u2009\u202f]\d+)*)/.exec(String(text ?? ""));
  if (!m) return null;
  const head = m[2];
  const parts = m[3] ? m[3].match(/[.,'\u2019 \u00a0\u2009\u202f]\d+/g) : [];
  const decimalMark = (p) => p[0] === "." || p[0] === ",";
  let dec = -1;
  parts.forEach((p, i) => {
    if (decimalMark(p)) dec = i;
  });
  // the last "." or "," groups thousands when three digits follow it, one to three (not just 0) lead, and no other kind
  // of decimal mark comes before it: "1.299", "1,299,000"
  if (dec >= 0 && parts[dec].length === 4 && head.length <= 3 && head !== "0" && parts.slice(0, dec).every((p) => !decimalMark(p) || p[0] === parts[dec][0])) dec = -1;
  let whole = head;
  for (const part of parts.slice(0, dec >= 0 ? dec : parts.length)) {
    // a mark that does not group thousands ends the number: "2 3-year plans" is 2
    if (head.length > 3 || part.length !== 4) return Number(m[1] + whole);
    whole += part.slice(1);
  }
  return Number(m[1] + whole + (dec >= 0 ? `.${parts[dec].slice(1)}` : ""));
}

/** A fact only a web search gave (a "viewer" that names a search: "provider search", or "search result" as `instafy
 *  web search` gives it; site.fromSearch): shown with that label, never counted as within a limit nor named first
 *  under the title. */
const fromSearch = (fact) => !!fact && typeof fact.viewer === "string" && /(^|[^a-z])search/i.test(fact.viewer);

/** The number a page shows for a seed fact (site.known): a value with its source, or an estimate; else null. */
export function knownNumber(fact) {
  if (!hasValue(fact) || !(fact.src || fact.est)) return null;
  if (typeof fact.n === "number") return fact.n;
  return numberIn(valueOf(fact));
}

/** Is this data.json a page of options: compare (columns of facts per item) or ranked (a price and specs per item)? */
export function isOptionsData(data) {
  if (!data || typeof data !== "object" || !Array.isArray(data.items)) return false;
  return Array.isArray(data.columns) || data.items.some((i) => i && typeof i === "object" && ("price" in i || "specs" in i || "rank" in i));
}

/** Every value of a page of options: [{item, ref, label, key, fact, price}]. Compare: each column of each item;
 *  ranked: each item's price (when it has one or a store), specs and details. */
export function optionCells(data) {
  const out = [];
  if (!isOptionsData(data)) return out;
  const columns = Array.isArray(data.columns) ? data.columns.filter((c) => c && typeof c === "object" && c.key) : null;
  for (const item of data.items) {
    if (!item || typeof item !== "object") continue;
    const base = { item: String(item.name ?? item.ref ?? "an item"), ref: item.ref };
    if (columns) {
      for (const c of columns.slice(0, 5)) out.push({ ...base, label: String(c.label ?? c.key), key: c.key, fact: item.facts?.[c.key], price: c.type === "price" });
      continue;
    }
    if ("price" in item || item.store) out.push({ ...base, label: "Price", key: "price", fact: item.price, price: true });
    for (const fact of Array.isArray(item.specs) ? item.specs : []) out.push({ ...base, label: "spec", key: null, fact });
    for (const d of Array.isArray(item.details) ? item.details : []) out.push({ ...base, label: String(d?.label ?? d?.key ?? "detail"), key: d?.key ?? null, fact: d?.fact });
  }
  return out;
}

/** The newest live record per ref and attribute in the site's record files (what a check wrote): Map ref -> record[]. */
function liveRecords(root) {
  const byRef = new Map();
  const dir = path.join(root, "data", "records");
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    return byRef;
  }
  for (const file of files) {
    let value;
    try {
      value = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
    } catch {
      continue;
    }
    for (const r of Array.isArray(value?.records) ? value.records : []) {
      if (!r || typeof r !== "object" || typeof r.ref !== "string") continue;
      (byRef.get(r.ref) || byRef.set(r.ref, []).get(r.ref)).push(r);
    }
  }
  return byRef;
}

/** Does a check record give the row a value for `key` that the page shows (a priced offer, or a claim that found it)? */
function liveValue(records, key) {
  const list = (records || []).filter((r) => (key === "price" && r.type === "offer" && typeof r.price?.amount === "number") || (r.type === "claim" && r.attr === key));
  const newest = list.sort((a, b) => (Date.parse(b.prov?.observed_at) || 0) - (Date.parse(a.prov?.observed_at) || 0))[0];
  if (!newest) return null;
  if (newest.type === "offer") return newest.price.amount;
  if (["uncertain", "not_found", "error"].includes(newest.status) || newest.value == null) return null;
  return NO_VALUE.test(String(newest.value).trim()) ? null : numberIn(String(newest.value));
}

/** A page made from what Octo knows, at the person's ask, with nothing looked up ("from": "memory"). */
export const fromMemory = (data) => !!data && typeof data === "object" && data.from === "memory";

/** The keys that say a value was read, on which page and when, and a row's store, which the page offers to check. */
const READ_KEYS = new Set(["src", "url", "date", "asof", "store"]);

/** On a page from what Octo knows, as problems: every source, address, day or store it gives, since nothing was read,
 *  so each would claim or offer a check ("checked 1 Mar on maker.com"); a filter, under which no value counts as known;
 *  and the mark on a page only the compare starter draws. One problem per row, and one for the rest of the page. */
export function memoryCitations(data) {
  if (!fromMemory(data)) return [];
  if (!Array.isArray(data.columns)) return [`the page: only the compare starter ("columns" and "items") draws a page from what Octo knows ("from": "memory"). Build it with that starter, each value only its "v" (or a "note").`];
  const keysIn = (value, keys = new Set()) => {
    if (Array.isArray(value)) for (const v of value) keysIn(v, keys);
    else if (value && typeof value === "object") {
      for (const [k, v] of Object.entries(value)) {
        // a row's "facts" are keyed by its columns ("date" for a "Released" column): only the values say anything
        if (k === "facts" && v && typeof v === "object") keysIn(Object.values(v), keys);
        else if (READ_KEYS.has(k) && v != null && String(v).trim() !== "") keys.add(k);
        else keysIn(v, keys);
      }
    }
    return keys;
  };
  const listed = (keys) => [...keys].map((k) => `"${k}"`).join(", ").replace(/, ([^,]*)$/, " and $1");
  const problem = (label, keys) => `${label}: this page is from what Octo knows ("from": "memory"), so nothing on it was read: leave out its ${listed(keys)}. Each value is only its "v" (or a "note"), and reads "<value>, not checked". A page you read is cited on a page without "from": "memory".`;
  const out = [];
  const items = Array.isArray(data.items) ? data.items : [];
  for (const item of items) {
    const keys = keysIn(item);
    if (keys.size) out.push(problem(String(item?.name ?? item?.ref ?? "a row"), keys));
  }
  const rest = keysIn({ ...data, items: [] });
  if (rest.size) out.push(problem("the page", rest));
  if (data.filter && typeof data.filter === "object") {
    out.push(`the filter "${String(data.filter.label || data.filter.key || "")}": nothing on a page from what Octo knows was checked, so no value on it counts as within the limit. Leave out "filter", and say in the reply how each compares with it.`);
  }
  return out;
}

/** A page a row cites: a value with its source and https page, or a "sources" entry with an https page. A fact that
 *  says its page wasn't read cites none (saysUnread). */
const citesPage = (fact) => !!(fact && typeof fact === "object" && !fact.est && fact.src && httpsUrl(fact.url)) && !saysUnread(fact);

/** A site as a search result names it ("reviews.example.net"): a host name, not a word or an address. */
const SITE_NAME = /^(?=.{1,253}$)(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+\p{L}[\p{L}\p{N}-]*$/u;

/** The rows of a comparison (the compare starter's data: "columns" and "items") that say nowhere where they come from:
 *  no value or "sources" entry cites a page that was read, and no "found" names the site of the search result that
 *  alone names them. Such a row is a guess or a placeholder ("Model 1"): [{item, problem}]. Judged by the data's
 *  shape, never by the row's words. A list of names the same turn writes (`--expect`, data.json's "expect") only says
 *  what the page must show; it never vouches for a row. */
export function uncitedRows(data) {
  // a page from what Octo knows cites no page by design: its values say "not checked" (memoryCitations)
  if (!isOptionsData(data) || !Array.isArray(data.columns) || fromMemory(data)) return [];
  const out = [];
  for (const item of data.items) {
    if (!item || typeof item !== "object") continue;
    const name = String(item.name ?? item.ref ?? "");
    const facts = [...Object.values(item.facts && typeof item.facts === "object" ? item.facts : {}), ...(Array.isArray(item.more) ? item.more.map((m) => m?.fact) : [])];
    const sources = Array.isArray(item.sources) ? item.sources : [];
    if (facts.some(citesPage) || sources.some((s) => s && typeof s === "object" && httpsUrl(s.url))) continue;
    if (typeof item.found === "string" && SITE_NAME.test(item.found.trim())) continue;
    const label = name || "a row";
    out.push({
      item: label,
      problem: `${label}: nothing says where this row comes from. Cite the page you read that names it (a value's "src" and "url", or "sources": [{"name", "url"}]). When only a search result names it, put that result's site in "found" ("found": "example.com"): the page then says it is not checked. Naming it in --expect or "expect" does not count. A row nothing named (a guess, "Model 1") does not belong on the page.`,
    });
  }
  return out;
}

/** The columns of a comparison that every row shows no value for, which the compare starter names first under "Still to
 *  confirm", from the cells, each with its note: a value nobody found, or one looked for on a page and not found there.
 *  A price whose store the page can open or check is no such value: its row offers that instead. */
function missingColumns(data) {
  const columns = data.columns.filter((c) => c && typeof c === "object" && c.key).slice(0, 5);
  const items = data.items.filter((item) => item && typeof item === "object");
  const canCheck = (item) => !!(item.store && typeof item.store === "object" && (item.store.readable === true || httpsUrl(item.store.url)));
  if (!items.length) return [];
  return columns.filter((c) => items.every((item) => !hasValue(item.facts?.[c.key]) && !(c.type === "price" && canCheck(item))));
}

/** The "unchecked" entries of a comparison that name a column no row has a value for, which the compare starter already
 *  names as missing from its cells: its label, or that label in the plural, as whole words in any case (a label's part
 *  in brackets, "Weight (kg)", left out). The page would say it twice: a comparison of three e-readers said under "Still
 *  to confirm" that "Weight, price and the requested independent reviews were not found in the pages read", beside its
 *  cells' own (a local test, Nov 10). Read from the page's own labels, never a list of words. Naming a label is no
 *  repeat by itself: "Check train times on Taiwan Railway before you book" says what the reader can do, so each is a
 *  note for the build to judge, never a problem. A column some rows have is left to the entry: "Today's prices" says
 *  more than the one price missing. A page from what Octo knows looked nothing up, so its "unchecked" says what that
 *  leaves unchecked. [{entry, labels, note}] */
export function uncheckedRepeats(data) {
  if (!isOptionsData(data) || !Array.isArray(data.columns) || !Array.isArray(data.unchecked) || fromMemory(data)) return [];
  const words = (text) => String(text ?? "").toLowerCase().replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
  const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const labels = missingColumns(data)
    .map((c) => ({ label: String(c.label ?? c.key), words: words(c.label ?? c.key) }))
    .filter((l) => l.words)
    .map((l) => ({ ...l, named: new RegExp(`(?:^|[^\\p{L}\\p{N}])${escape(l.words)}(?:e?s)?(?=$|[^\\p{L}\\p{N}])`, "u") }));
  const out = [];
  for (const entry of data.unchecked) {
    if (typeof entry !== "string" || !entry.trim()) continue;
    const named = labels.filter((l) => l.named.test(words(entry))).map((l) => l.label);
    if (!named.length) continue;
    const list = named.length > 1 ? `${named.slice(0, -1).join(", ")} and ${named[named.length - 1]}` : named[0];
    out.push({
      entry,
      labels: named,
      note: `"unchecked": "${entry.trim()}" names ${list}, which the page already names as still missing, from its cells, with each value's "note". Keep the entry only for what the reader can do that the page doesn't say; leave out one that only says again what is missing.`,
    });
  }
  return out;
}

/** The values data.json gives a day ("date" or "asof") with their source and not how they were read ("viewer": the
 *  reader, a browser or a skill's command), each named by what it is about and its key ("Option A · price"): a page
 *  shows such a value's page alone, never "checked" or "seen" (site.readThere). A page captioned "checked 19 Nov on
 *  <site>" what a web search's excerpt said, with no reader named (a local test, Nov 19). An estimate says it is one,
 *  a value only a web search gave says so ("viewer": "provider search"), and a page from what Octo knows cites
 *  nothing (memoryCitations). */
export function unsaidReaders(data) {
  if (fromMemory(data)) return [];
  // a fact that says its page wasn't read names no reader: it is a note (saysUnread)
  return namedFacts(data, (fact) => said(fact.src) && (said(fact.date) || said(fact.asof)) && !fact.est && !said(fact.viewer) && !saysUnread(fact));
}

const said = (v) => typeof v === "string" && v.trim() !== "";
/** The facts of a data.json that `picks` takes, each named by what it is about and its key ("Option A · price"). */
function namedFacts(data, picks) {
  const out = [];
  if (!data || typeof data !== "object") return out;
  const visit = (value, name, key) => {
    if (Array.isArray(value)) {
      for (const v of value) visit(v, name, key);
      return;
    }
    if (!value || typeof value !== "object") return;
    if (picks(value)) {
      out.push(name ? `${name} · ${key}` : key);
      return;
    }
    const own = [value.name, value.text].find(said);
    for (const [k, v] of Object.entries(value)) visit(v, own ? own.trim() : name, said(value.label) ? value.label.trim() : k);
  };
  for (const [k, v] of Object.entries(data)) visit(v, "", k);
  return out;
}

/** The labels of a comparison's columns past its fifth, which the compare starter never draws (its columns() keeps the
 *  first five, the starter's data contract): a sixth column's values were left off the page with no word, under a reply
 *  that said "Added the one-year limited warranty to each tablet's comparison" (a local test, Nov 25; Nov 21 and 22 the
 *  same). The check fails each one by name, so the build puts its values in each row's Details or in place of a column,
 *  and the person's value still shows. */
function pastFiveColumns(data) {
  if (!Array.isArray(data?.columns)) return [];
  return data.columns.slice(5).filter((c) => c && typeof c === "object" && c.key).map((c) => String(c.label ?? c.key).trim() || String(c.key));
}
const ORDINALS = ["sixth", "seventh", "eighth", "ninth", "tenth"];

/** The values of a site's page of options, and where its rows come from: problems to fix before the card, and notes
 *  for the reply or on what the page already says. On any page, a note names each value that doesn't say how it was
 *  read (unsaidReaders). With them, for the line under a reply that changed the page (personLine): the labels of the
 *  columns the page never draws (`undrawn`), how many values with no source it doesn't show at all (`unshown`: its
 *  own site.js is older, and the compare or ranked starter's own app.js draws each "Unknown"), and the rows that say
 *  nowhere where they come from (`uncited`). */
export function checkValues(dir) {
  const root = path.resolve(dir);
  const problems = [];
  const notes = [];
  let data;
  try {
    data = JSON.parse(fs.readFileSync(path.join(root, "data.json"), "utf8"));
  } catch {
    return { checked: false, problems, notes };
  }
  // a script of the page, "" where it has none
  const script = (file) => {
    try {
      return fs.readFileSync(path.join(root, file), "utf8");
    } catch {
      return "";
    }
  };
  const few = (names) => (names.length > 8 ? `${names.slice(0, 8).join(", ")} and ${names.length - 8} more` : listed(names));
  // a page keeps the site.js it was made with: before 1.13 it cited a page nobody read ("Not read · checked 25 Nov on
  // …"), and drew a value with no source as none ("Unknown"; a ranked row's spec has always said "not checked")
  const older = before(siteVersion(script("site.js")), [1, 13]);
  const cited = older ? namedFacts(data, (fact) => saysUnread(fact) && said(fact.src) && [fact.date, fact.asof, fact.viewer].some(said) && !fromSearch(fact)) : [];
  if (cited.length) problems.push(`${cited.length} value(s) say their page wasn't read, and this page's own site.js cites that page for them as if it had been: ${few(cited)}. Leave each only its "url" (where to check) and a "note".`);
  const unsaid = unsaidReaders(data);
  if (unsaid.length) {
    notes.push(`${unsaid.length} value(s) give a day but not how they were read ("viewer"), so the page shows each one's page alone, never "checked" or "seen": ${few(unsaid)}. For each one read on its page, add the reader that read it: "viewer": "server fetch" (instafy web read), "shared browser" or "personal browser" (Instafy's browser), or a skill's own command. A value only a web search gave gets "provider search".`);
  }
  if (!isOptionsData(data)) return { checked: false, problems, notes };
  const memory = fromMemory(data);
  const app = script("app.js");
  if (typeof data.lede === "string" && data.lede.trim() && OWN_LEDE.test(app)) {
    notes.push(`data.json's "lede" is not drawn: the line under a comparison's title comes from its sorts and cells. Say in the reply what it says.`);
  }
  let unshown = 0;
  for (const cell of optionCells(data)) {
    const { fact } = cell;
    const where = `${cell.item} · ${cell.label}`;
    if (!fact || typeof fact !== "object") continue; // drawn "Unknown": nothing was found, and the page says so
    // a value that says its page wasn't read is a note, drawn "Unknown" with its words and never "checked"
    if (saysUnread(fact)) continue;
    if (fact.v != null && !hasValue(fact)) {
      problems.push(`${where}: "${valueOf(fact).trim() || " "}" says nothing. Leave out "v" and say why in "note" ("price not found on maker.com's page"), or give the page you read without finding it there ({"src", "url", "date"}); the page then says "Unknown".`);
      continue;
    }
    // a value from what Octo knows names no page and no day (memoryCitations, below)
    if (memory || !hasValue(fact) || fact.est) continue;
    const lacks = [!fact.src && '"src"', !httpsUrl(fact.url) && '"url" (the page)', !fact.date && !fact.asof && '"date" (the day)'].filter(Boolean);
    const list = lacks.length > 1 ? `${lacks.slice(0, -1).join(", ")} or ${lacks[lacks.length - 1]}` : lacks[0];
    const hidden = older && !fact.src && !(cell.key === null && cell.label === "spec");
    if (lacks.length) problems.push(`${where}: "${valueOf(fact)}" has no ${list}: add the page that gives this value and the day you read it, and its reader in "viewer" ("server fetch", "shared browser" or "personal browser"). When no page gives it (such as a count of what you found, with none found), leave out "v" and say why in "note".${fact.src ? "" : ` Without a source the page ${hidden ? "doesn't show it" : "shows it as not checked"}.`}`);
    // only where the compare or ranked starter's own app.js draws it: another app.js may draw it its own way
    if (hidden && STARTER_DRAWS.test(app)) unshown += 1;
  }
  const uncited = uncitedRows(data);
  for (const row of uncited) problems.push(row.problem);
  const undrawn = COMPARE_APP.test(app) ? pastFiveColumns(data) : [];
  undrawn.forEach((label, i) => {
    problems.push(`${label} is a ${ORDINALS[i] ?? `${i + 6}th`} column, which the page never draws (a comparison shows five): put it in each item's Details ("more": [{"label": ${JSON.stringify(label)}, "fact": {…}}]) or in place of a column.`);
  });
  problems.push(...memoryCitations(data));
  // only where app.js names each row's missing values itself
  if (OWN_GAPS.test(app)) for (const repeat of uncheckedRepeats(data)) notes.push(repeat.note);

  const filter = data.filter;
  // a page from what Octo knows has no filter (memoryCitations)
  if (filter && typeof filter === "object" && !memory) {
    const label = String(filter.label || "the filter");
    const columns = Array.isArray(data.columns) ? data.columns : null;
    const isNumber = (v) => v != null && v !== "" && Number.isFinite(Number(v));
    if (!filter.key) problems.push(`the filter "${label}" has no "key".`);
    if (!filter.label) problems.push('the filter has no "label" (what the person asked for: "€600 or less").');
    else if (columns && !columns.some((c) => c && c.key === filter.key)) problems.push(`the filter's key "${filter.key}" is not a column, so "${label}" filters nothing.`);
    if (!isNumber(filter.max) && !isNumber(filter.min)) problems.push(`the filter "${label}" has no number in "max" or "min".`);
    if (app && !/\bsite\.byFilter\s*\(|\bsite\.within\s*\(/.test(app)) {
      problems.push(`data.json has a filter, and app.js applies it without site.byFilter: a row whose value is unknown may be listed as "${label}". Use the starter's filter code (site.byFilter), which lists such rows apart.`);
    }
    if (filter.key) {
      const live = liveRecords(root);
      // per item, as the page's filter reads it: its value for the key (none counts as unknown), or a check's
      const factOf = (item) => columns ? item.facts?.[filter.key]
        : filter.key === "price" ? item.price : (Array.isArray(item.details) ? item.details : []).find((d) => d?.key === filter.key)?.fact;
      const unread = data.items
        .filter((item) => item && typeof item === "object")
        .filter((item) => liveValue(live.get(item.ref), filter.key) == null);
      const name = (item) => String(item.name ?? item.ref ?? "an item");
      const unknown = unread.filter((item) => knownNumber(factOf(item)) == null).map(name);
      // a value only a web search gave is shown with its label, and never counted as within the limit (site.within)
      const searched = unread.filter((item) => knownNumber(factOf(item)) != null && fromSearch(factOf(item))).map(name);
      const col = columns?.find((c) => c && c.key === filter.key);
      const what = String(col?.label ?? filter.key).toLowerCase();
      const title = filter.unknown || `${col?.label ?? (filter.key === "price" ? "Price" : filter.key)} unknown`;
      const apart = `The page lists them apart ("${title}"), never as "${label}"; say so in ${columns ? "the reply" : "the lede and the reply"}`;
      if (unknown.length) notes.push(`${unknown.length} item(s) have no ${what} the page can show: ${unknown.join(", ")}. ${apart}, with why for each.`);
      if (searched.length) notes.push(`${searched.length} item(s) have a ${what} only a web search gave: ${searched.join(", ")}. ${apart}.`);
    }
  }
  // the line under a comparison's title comes from its sorts, where the compare starter's own app.js draws it
  const numbers = OWN_LEDE.test(app) ? unsortedNumbers(data, liveRecords(root)).map((c) => c.label) : [];
  if (numbers.length) {
    problems.push(`the sort: no "sort" entry is by a column that reads as a number, so nothing is said under the title. Of the columns that do (${listed(numbers)}), add an entry, with "dir", for each that is an amount the person compares by (a price, a weight, a size): once every row shows its value, the page names the option it puts first under its title ("Lowest price: Option B"), and under 5 options no row moves. A number in a name (a chip, a model, a version) is no amount: if no column is one, add none, and nothing is said there.`);
  }
  return { checked: true, problems, notes, undrawn, unshown, uncited: uncited.map((row) => row.item) };
}

/** Does the compare starter draw a value in this cell (app.js valueOf and cell, site.trust)? A fact with its page or
 *  an estimate; in the price column a price a check read, unless that check found the store blocked; on a page from
 *  what Octo knows, any value ("<value>, not checked"). Neither a fact without its page nor a page read without the
 *  value draws one. */
function drawsValue(cell, records, memory) {
  const { fact } = cell;
  if (memory) return hasValue(fact);
  if (cell.price) {
    const newest = (list) => list.sort((a, b) => (Date.parse(b.prov?.observed_at) || 0) - (Date.parse(a.prov?.observed_at) || 0))[0];
    const priced = (r) => r.type === "offer" && typeof r.price?.amount === "number";
    const live = newest(records.filter((r) => (cell.key === "price" && priced(r)) || (r.type === "claim" && r.attr === cell.key)));
    const top = newest(records.filter((r) => priced(r) || (r.type === "claim" && r.attr === "price")));
    const blocked = top?.type === "claim" && top.status !== "error" && (top.status === "uncertain" || top.status === "not_found" || top.value == null);
    if (live && !blocked) {
      if (priced(live)) return true;
      return !["uncertain", "not_found", "error"].includes(live.status) && live.value != null && !NO_VALUE.test(String(live.value).trim());
    }
  }
  return hasValue(fact) && !!(fact.src || fact.est);
}

/** The check's last line, which the reply's first line follows: how many of a comparison's values the page shows, in
 *  all and per column, by each column's label in the page's order ("The page shows 1 of 9 values: Location 1 of 3, What
 *  reviewers say 0 of 3, Price 0 of 3."), as the compare starter draws them (drawsValue). A reply opened "The
 *  comparison page covers location, reviewer comments and date-specific prices for all three hotels" over a page that
 *  showed one of those nine values, after a check that counted only the hotels it named (a local test, Nov 23). On a
 *  page from what Octo knows it says none is checked. null for a page that is no comparison, or has no rows. */
export function shownLine(dir) {
  const root = path.resolve(dir);
  let data;
  try {
    data = JSON.parse(fs.readFileSync(path.join(root, "data.json"), "utf8"));
  } catch {
    return null;
  }
  if (!isOptionsData(data) || !Array.isArray(data.columns)) return null;
  const memory = fromMemory(data);
  const live = memory ? new Map() : liveRecords(root);
  const columns = new Map();
  for (const cell of optionCells(data)) {
    const column = columns.get(cell.key) ?? columns.set(cell.key, { label: cell.label, shown: 0, of: 0 }).get(cell.key);
    column.of++;
    if (drawsValue(cell, live.get(cell.ref) ?? [], memory)) column.shown++;
  }
  const counts = [...columns.values()];
  const of = counts.reduce((n, c) => n + c.of, 0);
  if (!of) return null;
  const shown = counts.reduce((n, c) => n + c.shown, 0);
  return `The page shows ${shown} of ${of} values${memory ? ", from what Octo knows and none checked" : ""}: ${counts.map((c) => `${c.label} ${c.shown} of ${c.of}`).join(", ")}.`;
}

/** A price whose source dates it ("asof") over 30 days ago may have changed (site.old), so no sort names it first. */
const OLD_PRICE_MS = 30 * 86400000;

/** The line under a comparison's title is the compare starter's own (its verdict): it names the option a "sort" entry
 *  puts first when every row the page draws shows a number for that column, a fresh one for a price, and they are not
 *  all the same. Two builds wrote every column of a comparison as text and no "sort", and their pages said nothing
 *  there although each row had a price and a weight (a local test, Nov 9). The numbers are read as the page reads them
 *  (site.known): a value with its source, or an estimate, by its "n" or else the first number in its text ("From €619"
 *  is 619, "1.3kg" 1.3); for a price, what a check read first. The rows are those the page draws first: under a stated
 *  limit, the ones within it and the ones it cannot place. With two or more of them, a column that would say something
 *  under the title, and no entry by a column that reads as a number in any of them: the columns that do, [{key,
 *  label}], in the page's order; else []. Which of them are amounts the person compares by, and which way each goes, is
 *  the build's to say. A number in a name reads as one too ("Chip Ultra 5" is 5), and a line from it would name an
 *  option for no reason, so an entry by any column that reads as a number settles it, also one that says nothing yet
 *  (a row lacks the value, the rows all show the same, or a price may have changed): the page says it once they do. */
export function unsortedNumbers(data, records = new Map()) {
  if (!isOptionsData(data) || !Array.isArray(data.columns) || fromMemory(data)) return [];
  // the page draws its first 5 columns, and an entry sorts by one of them
  const columns = data.columns.slice(0, 5).filter((c) => c && typeof c === "object" && c.key);
  const read = (item, col) => (col.type === "price" ? liveValue(records.get(item.ref), col.key) : null);
  // a row's number for a column, as a sort reads it: what a check read first, else its own value's
  const numberOf = (item, col) => read(item, col) ?? knownNumber(item.facts?.[col.key]);
  // the rows the line speaks of are those the page draws first: under a stated limit, the rows within it and those it
  // cannot place (site.within, which counts an old price too, and never a web search's)
  const filter = data.filter && typeof data.filter === "object" ? data.filter : null;
  const bound = (value) => (value == null || value === "" ? null : Number(value));
  // a row whose own value only a web search gave, with no check's to draw instead
  const searched = (item, col) => read(item, col) == null && fromSearch(item.facts?.[col.key]);
  const drawn = (item) => {
    if (!filter) return true;
    const col = columns.find((c) => c.key === filter.key) ?? { key: filter.key };
    const n = searched(item, col) ? null : numberOf(item, col);
    const [max, min] = [bound(filter.max), bound(filter.min)];
    return n == null || ((max == null || n <= max) && (min == null || n >= min));
  };
  const rows = data.items.filter((item) => item && typeof item === "object" && drawn(item));
  if (rows.length < 2) return [];
  // the line names an option for a column only when every row shows a number for it, never a price that may have
  // changed nor a value only a web search gave, and they are not all the same
  const fresh = (item, col) => {
    const asof = col.type === "price" && read(item, col) == null ? Date.parse(item.facts?.[col.key]?.asof ?? "") : NaN;
    return (Number.isFinite(asof) && Date.now() - asof > OLD_PRICE_MS) || searched(item, col) ? null : numberOf(item, col);
  };
  const decides = (col) => {
    const values = rows.map((item) => fresh(item, col));
    return values.every((n) => n != null) && new Set(values).size > 1;
  };
  if (!columns.some(decides)) return [];
  const numbers = columns.filter((col) => rows.some((item) => numberOf(item, col) != null));
  const sorts = Array.isArray(data.sort) ? data.sort : [];
  if (sorts.some((s) => s && typeof s === "object" && numbers.some((c) => c.key === s.key))) return [];
  return numbers.map((c) => ({ key: c.key, label: String(c.label || c.key) }));
}

/** The page's title for its card: data.json's "title", else the title its script gives site.head, else its HTML's
 *  <title> unless a starter wrote it ("Compare"), else its folder's name. */
export function cardTitle(dir) {
  const read = (file) => {
    try {
      return fs.readFileSync(path.join(dir, file), "utf8");
    } catch {
      return "";
    }
  };
  let data = null;
  try {
    data = JSON.parse(read("data.json"));
  } catch {
    /* no data.json */
  }
  const words = (text) => String(text ?? "").replace(/\s+/g, " ").trim();
  const titleOf = (html) => words(htmlText(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html)?.[1] ?? ""));
  const head = /\bsite\.head\(\s*\{[\s\S]{0,400}?\btitle\s*:\s*(["'`])((?:\\.|(?!\1)[^\\\n])+)\1/.exec(read("app.js"))?.[2]?.replace(/\\(.)/g, "$1");
  const starters = new Set([STARTER_HTML, ...Object.values(STARTERS).map((files) => fs.readFileSync(path.join(STARTERS_DIR, files["index.html"]), "utf8"))].map(titleOf));
  const html = titleOf(read("index.html"));
  const title = [typeof data?.title === "string" ? data.title : "", head, starters.has(html) ? "" : html].map(words).find(Boolean);
  return (title || words(path.basename(path.resolve(dir)).replace(/[-_]+/g, " "))).slice(0, 120);
}

const listed = (texts) => (texts.length > 1 ? `${texts.slice(0, -1).join(", ")} and ${texts.at(-1)}` : texts[0] ?? "");

/** The lines for files a page loads from outside its folder and links to another folder's files, and the command that
 *  gives it its own. */
function outsideLines(dir, outside, starter) {
  const own = new Set(Object.keys(STARTERS[starter]));
  const refs = outside.flatMap((o) => o.loads ?? []);
  const links = outside.filter((o) => o.link).map((o) => o.file);
  const named = [...refs, ...outside.filter((o) => o.link).map((o) => o.link)];
  const other = [...new Set(named.filter((ref) => !own.has(path.posix.basename(ref.split(/[?#]/)[0]))))];
  const first = refs[0];
  const init = `instafy bind init ${shellWord(dir)} --starter ${starter}`;
  const unlink = !links.length ? "" : links.length > 1 ? `delete the links first (${listed(links)}; that leaves the files they point to alone), then ` : `delete the link first (${links[0]}; that leaves the file it points to alone), then `;
  return {
    init,
    lines: [
      `OUTSIDE: ${outside.map((o) => (o.link ? `${o.file} is a link to ${o.link}` : `${o.file} loads ${listed(o.loads)}`)).join("; ")}, from outside ${dir}. A page is served from its own folder, so there it can't load ${named.length > 1 ? "them" : "it"}, and it would change whenever that other folder does.`,
      `Give it its own files: ${unlink}\`${init}\` adds the starter's files it lacks and keeps yours.${other.length ? ` Copy ${listed(other)} into its folder too.` : ""}${first ? ` Load each from the page's own folder (${path.posix.basename(first.split(/[?#]/)[0])}, not ${first}), then check again.` : " Then check again."}`,
    ],
  };
}

/** The sizes of a page check's report (`instafy preview check --json --text`), and the ones it loaded: a size it could
 *  not load drew nothing anyone saw (no screenshot, "the page did not load"). */
function viewsOf(report) {
  const views = (Array.isArray(report?.viewports) ? report.viewports : []).filter((v) => v && typeof v === "object");
  return { views, loaded: views.filter((v) => v.screenshot !== null && v.blank?.reason !== "the page did not load") };
}

/** What the page drew on each size the page check loaded (`report`), for the items its files can't tell about:
 *  `{ port, sizes, shown, missing: [{ item, sizes }], errors, shots }`, or null when it loaded no size. The text each
 *  size drew is read as the files are: a line that only says an item isn't there ("Not found yet: Aliados") never
 *  shows it. An item the page drew on one size and not the other is missing on that one. `errors`: the page's own on
 *  every size, as the page check lists them ("phone: uncaught: …"), a size it could not load among them. */
export function drawnItems(report, items, port) {
  const { views, loaded } = viewsOf(report);
  if (!loaded.length) return null;
  const sizes = loaded.map((v) => String(v.name ?? "page"));
  const texts = loaded.map((v) => hay(String(v.text ?? "").split("\n").filter((line) => !UNAVAILABLE_RE.test(line)).join("\n")));
  const shown = [];
  const missing = [];
  for (const item of items) {
    const without = sizes.filter((_, k) => !named(texts[k], item));
    if (!without.length) shown.push(item);
    else missing.push({ item, sizes: without.length < sizes.length ? without : [] });
  }
  const errors = [...new Set(views.flatMap((v) => (Array.isArray(v.errors) ? v.errors : []).map((e) => `${v.name}: ${e}`)))];
  return { port, sizes, shown, missing, errors, shots: loaded.map((v) => v.screenshot).filter(Boolean) };
}

/** Why a page check that ran loaded no size of the page: what it said of each ("the page did not load: …"). */
function unloadedWhy(report) {
  const said = [...new Set(viewsOf(report).views.flatMap((v) => (Array.isArray(v.errors) ? v.errors : [])))];
  return said.length ? said.slice(0, 2).join("; ") : "the page check loaded no size of it";
}

/** The port the card's command answered with (`instafy preview open --json`), or null. */
function answeredPort(output) {
  const port = Number(answerOf(output)?.port);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
}

/** The words of a check that named typed "checked <date>" or "seen <date>" lines: for each line the words to delete,
 *  and for one a fact holds that says how its page was read, that its caption is drawn already. They quote nothing
 *  site.trust or site.cite draw: quoted, a drawn caption was the shape of the captions typed afterwards. Each check
 *  says that rewording a line around them never passes: a turn's first answer to those lines was to reword them. */
function typedLines(typed) {
  const lines = [`TYPED: ${typed.length} line(s) say "checked <date>" or "seen <date>" in typed words. Delete those words from each:`];
  for (const { file, line, words = typedWords(line), fact } of typed.slice(0, 8)) {
    const where = words.length === 1 && words[0] === line ? "the whole line" : `from "${line}"`;
    lines.push(`- ${file}: delete ${words.map((w) => `"${w}"`).join(" and ")}, ${where}${fact ? '. Its fact says how its page was read, so site.trust(fact) or site.cite(fact) writes them from its "date" and "viewer"' : ""}.`);
  }
  if (typed.length > 8) lines.push(`- and ${typed.length - 8} more line(s): delete them there too.`);
  lines.push('Only site.trust(fact) and site.cite(fact) write those words, from a fact that says how its page was read ({"v", "src", "url", "date", "viewer"}): where a line is about such a fact, that call goes in the words\' place. A tool or a form nobody ran has no such fact: its line keeps its name and its link and says "not run", with no day. A day that is the page\'s own content, not when a source was read, goes in a cell or field of its own.');
  lines.push("Rewording a line around those words never passes: only deleting them does.");
  return lines;
}
/** The step after those lines, where a card's command would be named: the card waits. */
const TYPED_NEXT = "delete the typed words named above, then check again: the page's card waits until they are gone";

/** What makes the card of the page in `dir` wait, as the card's own command reads it (`instafy preview open` for a page
 *  the binder serves, and `instafy bind card`): the check's own lines for its typed "checked <date>" and "seen <date>",
 *  or null when it types none. A check and the card's command joined by ";", a change nobody checked and a page
 *  written by hand with no starter all meet the same scan there. `summary`: the line the command puts under the card's
 *  title (`--summary`), read the same way. */
export function cardWaits(dir, { summary = null } = {}) {
  const said = summary ? typedFinds([summary]).map((found) => ({ file: "--summary", ...found })) : [];
  const typed = [...said, ...readSite(dir).typed];
  return typed.length ? { typed, lines: [...typedLines(typed), `next: ${TYPED_NEXT}`] } : null;
}

/** A page's own words (its title, an item's name, a column's label) in a line of a reply, which is Markdown: shown as
 *  they are, never as a link, code or emphasis the page wrote into the runtime's own words. */
const asText = (words) => String(words).replace(/[\\`*_~[\]<]/g, "\\$&");

/** The line under a reply that changed the page, when the page's check fails (--json: for_the_person): what the page
 *  doesn't show, in plain words and the page's own (its title, an item's name, a column's label), for the person, who
 *  never reads the check. A reply said "Added the one-year limited warranty to each tablet's comparison" over a page
 *  that never drew that sixth column, and another replied over a check that listed values with no page (local tests,
 *  Nov 25): the runtime puts this line under such a reply (runtime-agent `jobs::page_cards`), as it does for a page
 *  that isn't ready to open. One failure, the first the person would notice: a page whose own HTML loads files from
 *  outside its folder, so it can't open; items it doesn't show; columns it never draws; values with no source that a
 *  page made before draws "Unknown" (a starter's own app.js with a site.js before 1.13); rows that say nowhere where they
 *  come from. What else fails a check is the build's to fix and gives no line: a page with a typed "seen 11 Dec" (a
 *  bird log's own words), a source line with no link or a script it never loads works, and every change to it would
 *  end in that line. Nor does a value the page shows marked "<value>, not checked": the page says so itself, and the
 *  line said "not checked" too of values that a page with its own app.js, or an older site.js, drew otherwise (a
 *  review of this check, Dec 11). */
function personLine(dir, { missing, outside, values, drawn }) {
  const title = `“${asText(cardTitle(dir))}”`;
  const few = (names) => {
    const first = names.slice(0, 5).map(asText);
    return names.length > 5 ? `${first.join(", ")} and ${names.length - 5} more` : listed(first);
  };
  const given = (count) => (count === 1 ? "one value: no page read gives it" : `${count} values: no page read gives them`);
  const absent = [...missing, ...(drawn ? drawn.missing.map((m) => m.item) : [])];
  if (outside.some((o) => /\.html?$/i.test(o.file))) return `${title} can't open as it is: it uses files from outside its own folder.`;
  if (absent.length) return `${title} doesn't show ${few(absent)}.`;
  if (values.undrawn?.length) return `${title} doesn't show ${few(values.undrawn)}: a comparison page shows five columns.`;
  if (values.unshown) return `${title} doesn't show ${given(values.unshown)}.`;
  if (values.uncited?.length) return `${title} doesn't say where ${few(values.uncited)} ${values.uncited.length === 1 ? "comes" : "come"} from.`;
  return null;
}

/** The CLI's lines and exit code: 0 every item shown and every value fine, 1 an item missing, a value to fix, a source
 *  line that links no page, a typed "checked <date>" or "seen <date>", a file loaded from outside the site's folder or
 *  an error on the page as drawn, 2 nothing to check, or items it could tell about neither from the files nor from the
 *  page as drawn. `card`: the command that serves the site and posts its card, while no preview shows it. A check that
 *  passes takes that step itself with `post` (which runs the command and says what it answered); any other answer
 *  names the command as its next step, since a failing check never holds the card back, except for two findings. A
 *  page that loads files from outside its folder can't load them served on its own, so its card waits for the check
 *  that passes. And a typed "checked <date>" or "seen <date>" says on a page to share that something was read: its fix
 *  is always to delete the words, so the card waits until they are gone, and the answer names that step in the
 *  command's place. On a comparison every answer ends with one line for the reply (`for_the_reply` with --json): how
 *  many of its values the page shows (shownLine), which the reply's first line follows. An item whose words a script
 *  holds where the check cannot read them (a page that draws its text with document.createElement, or as HTML from a
 *  string) is looked for on the page as drawn, in the same step: a new page's card is posted first, as a passing check
 *  posts it, and `look` runs the page check on the port it is served on (that card's, else `served`'s: a preview that
 *  already shows it). Each line that sets HTML from a string is named, with how to draw it instead, and never fails
 *  the page. A check that fails for something the page doesn't show has one line for the person too in its --json answer
 *  (`for_the_person`, personLine), and with `filesOnly` the check reads the files alone: no card, and no page as drawn
 *  (the runtime's check after a turn). */
export function checkReport(dir, expect, { json = false, card = null, post = null, look = null, served = null, filesOnly = false } = {}) {
  const { starter, ...result } = checkSite(dir, expect);
  const values = checkValues(dir);
  const reply = shownLine(dir);
  const replyLines = reply ? [reply] : [];
  const replyKey = reply ? { for_the_reply: reply } : {};
  const { missing, unknown, unlinked, typed, outside, markup } = result;
  const fix = outside.length ? outsideLines(dir, outside, starter) : null;
  // where a card's command would be named, a page that types those words is told its card waits for their deletion
  const next = !card || fix ? null : typed.length ? TYPED_NEXT : `post its card: ${card}`;
  const nextLines = next ? [`next: ${next}`] : [];
  const markupNotes = markup.slice(0, 5).map((m) => `NOTE: ${m.file}:${m.line} sets HTML from a string (${m.code}): draw its text with site.h, which sets text as text, and each fact with site.trust(fact), which links its page.`);
  if (markup.length > 5) markupNotes.push(`NOTE: ${markup.length - 5} more line(s) set HTML from a string: draw them the same way.`);
  if (!result.items.length && !values.problems.length && !unlinked.length && !typed.length) {
    const message = 'nothing to check: pass --expect "<item>,<item>" (each item the request named) or put "expect": [...] in data.json';
    const exit = fix ? 1 : 2;
    const line = fix ? personLine(dir, { ...result, values }) : null;
    const person = line ? { for_the_person: line } : {};
    if (json) return { exit, lines: [JSON.stringify({ ok: false, error: message, values, markup, ...(fix ? { outside, init: fix.init } : {}), ...(next ? { next } : {}), ...person, ...replyKey })] };
    return { exit, lines: [...(fix ? fix.lines : []), message, ...values.notes.map((n) => `NOTE: ${n}`), ...markupNotes, ...nextLines, ...replyLines] };
  }
  const failing = missing.length || values.problems.length || unlinked.length || typed.length || fix;
  // the check that passes posts the card itself, while no preview shows the site; so does one that can't read an item
  // in the files, which then looks for it on the page as drawn, served for that card or for one already showing it
  const posted = !failing && card && post ? post() : null;
  let port = null;
  if (!failing && unknown.length) port = posted ? (posted.ok ? answeredPort(posted.output) ?? served?.() ?? null : null) : served?.() ?? null;
  const looked = port && look ? look(port) : null;
  const drawn = looked?.report ? drawnItems(looked.report, unknown, port) : null;
  const unseen = !failing && unknown.length && !drawn ? (filesOnly ? "the check read the files only" : looked?.error ?? (looked ? unloadedWhy(looked.report) : port ? "nothing looked at it" : null)) : null;
  const exit = failing || drawn?.missing.length || drawn?.errors.length ? 1 : unknown.length && !drawn ? 2 : 0;
  if (json) {
    const step = posted ? { card: { posted: posted.ok, command: posted.command, ...(posted.ok ? { answer: answerOf(posted.output) } : { error: posted.error }) }, ...(posted.ok ? {} : { next: `post its card: ${posted.command}` }) } : next ? { next } : {};
    const page = drawn ? { drawn } : unknown.length && !failing ? { drawn: { port, error: unseen ?? "nothing serves the page" } } : {};
    const line = exit === 1 ? personLine(dir, { ...result, values, drawn }) : null;
    const person = line ? { for_the_person: line } : {};
    return { exit, lines: [JSON.stringify({ ok: exit === 0, ...result, values, ...(fix ? { init: fix.init } : {}), ...page, ...step, ...person, ...replyKey })] };
  }
  const lines = [...(fix ? fix.lines : [])];
  const absent = [...missing, ...(drawn ? drawn.missing.map((m) => (m.sizes.length ? `${m.item} (not on the ${listed(m.sizes)} size)` : m.item)) : [])];
  if (absent.length) {
    lines.push(`MISSING: the request named ${absent.length} item(s) the ${missing.length ? "site" : "page as drawn"} does not show: ${absent.join(", ")}.`);
    lines.push("Add each one to the page, or say plainly in the reply which are missing and why.");
  }
  if (drawn?.errors.length) {
    lines.push(`PAGE: the page as drawn has ${drawn.errors.length} error(s) to fix:`);
    for (const error of drawn.errors.slice(0, 8)) lines.push(`- ${error}`);
  }
  if (values.problems.length) {
    lines.push(`VALUES: ${values.problems.length} value(s) to fix in data.json:`);
    for (const problem of values.problems) lines.push(`- ${problem}`);
  }
  if (unlinked.length) {
    lines.push(`UNLINKED: ${unlinked.length} source line(s) link no page: ${unlinked.map((u) => `"${u.line}" (${u.file})`).join(", ")}.`);
    lines.push('Draw each fact with site.trust({"v", "src", "url", "date", "viewer"}), which links the page it was read on, or link that page in the line. Something no page gave says "not checked".');
  }
  if (typed.length) lines.push(...typedLines(typed));
  for (const note of values.notes) lines.push(`NOTE: ${note}`);
  lines.push(...markupNotes);
  if (result.items.length) {
    const shown = [...result.shown.map((s) => s.item), ...(drawn ? drawn.shown : [])];
    lines.push(`${shown.length} of ${result.items.length} expected item(s) shown${shown.length ? `: ${shown.join(", ")}` : ""}.`);
    lines.push(`Read ${result.files.length} file(s): the HTML text, the data files, and the text the page's scripts pass to site.h and site.head or hold in their lists and objects.`);
    if (drawn) lines.push(`Looked at the page as drawn on port ${drawn.port} (${listed(drawn.sizes)}) for what its files don't say: ${listed(unknown)}.${drawn.shots.length ? ` Screenshots: ${drawn.shots.join(", ")}.` : ""}`);
    else if (unknown.length && failing) lines.push(`Its files don't say whether the page shows ${listed(unknown)}: once the rest passes, the check looks at the page as drawn.`);
    else if (unknown.length) {
      const how = unseen ? "" : next ? " Once its card serves it, check again." : " Look at it where it is served: `instafy preview check --port <its port>`.";
      lines.push(`${unseen ? `The page as drawn could not be looked at (${unseen})` : "Nothing serves the page yet"}, so the check cannot tell whether it shows: ${unknown.join(", ")}.${how}`);
    }
  } else {
    lines.push('No items to check: pass --expect "<item>,<item>" (each item the request named) or put "expect": [...] in data.json.');
  }
  if (posted?.ok) lines.push(`Posted its card: ran ${posted.command}, which answered:`, ...(posted.output ? posted.output.split("\n") : []));
  else if (posted) lines.push(`The card was not posted: ${posted.error}.`, `next: post its card: ${posted.command}`);
  return { exit, lines: [...lines, ...(posted ? [] : nextLines), ...replyLines] };
}

/** What the card's command answered: its JSON, or its words. */
function answerOf(output) {
  try {
    return JSON.parse(output);
  } catch {
    return output;
  }
}
