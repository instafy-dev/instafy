const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
// Redaction, step classification and the page's secret checks come from
// @instafy/browser-action-policy, embedded ahead of this script by the runtime agent.
const redaction = globalThis.__instafyBrowserRedaction;
const actionPolicy = globalThis.__instafyBrowserActionPolicy;
const pageCapture = globalThis.__instafyBrowserPageCapture;
// The form submission a step makes, computed in the page the way the browser
// does; the Desktop Personal Browser runs the same rules.
const formSubmission = globalThis.__instafyBrowserFormSubmission;
if (
  !redaction || typeof redaction.redactPageObservation !== "function" ||
  !actionPolicy || typeof actionPolicy.classifyStep !== "function" ||
  !pageCapture || typeof pageCapture.pageSecretSignalsInPage !== "function" ||
  !formSubmission || typeof formSubmission.formSubmissionRulesInPage !== "function"
) {
  throw new Error("Shared Browser redaction and step policy are unavailable");
}
const { chromium } = require(
  validatePlaywrightModulePath(
    process.env.INSTAFY_SHARED_BROWSER_PLAYWRIGHT_PATH,
    process.env.INSTAFY_SHARED_BROWSER_TRUSTED_NODE_MODULES_ROOT,
  ),
);

// A prepared process has loaded only trusted code so far. Read the one
// request before consulting workspace policy, authority or browser state.
// Direct invocations (including the browser fixtures) pass the same fields
// on argv to `node -`.
function readCommand() {
  if (typeof readBrowserStep === "function") return readBrowserStep();
  const args = process.argv[1] === "-" ? process.argv.slice(2) : process.argv.slice(1);
  return { method: args[0], path: args[1], body: args[2] ? JSON.parse(args[2]) : null };
}
const command = readCommand();

// Optional workspace site restrictions. Instafy embeds an empty default ahead
// of this script; the space may explicitly add rules. Octo never opens, reads
// or acts on a "no-agents" site on it, nor on a translator's, cache's or
// archive's copy of one, in any tab: its own tabs and the page the person
// chose alike. A "no-reuse" site (its terms bar copying, not reading) is not
// refused. Matching is @instafy/browser-action-policy's linkOnly.js, embedded
// ahead of this script too and shared with `instafy web read` and the Personal
// Browser.
const LINK_ONLY = linkOnlyListForRun();
const LINK_ONLY_SITES = LINK_ONLY.list;

const ACTIONS_FILE =
  process.env.INSTAFY_BROWSER_ACTIONS_FILE ||
  "/tmp/instafy/playwright/actions.jsonl";
const CDP_URL = validateCdpUrl(
  process.env.INSTAFY_PLAYWRIGHT_CDP_URL ||
    `http://127.0.0.1:${process.env.INSTAFY_PLAYWRIGHT_CDP_PORT || 9223}`,
);
const EXPECTED_BROWSER_PAGE_ID = validateBrowserPageId(
  process.env.INSTAFY_SHARED_BROWSER_PAGE_ID,
);
const AGENT_CONTROL_FILE =
  process.env.INSTAFY_BROWSER_AGENT_CONTROL_FILE ||
  "/run/instafy/browser/agent-control.json";
const APPROVAL_DIR =
  process.env.INSTAFY_SHARED_BROWSER_APPROVAL_DIR ||
  "/run/instafy/browser/approvals";
const approvalProtocol = globalThis.__instafyCreateSharedBrowserApprovalProtocol({
  approvalDir: APPROVAL_DIR,
  markerPath: AGENT_CONTROL_FILE,
  browserPageId: EXPECTED_BROWSER_PAGE_ID,
  timeoutMs: process.env.INSTAFY_SHARED_BROWSER_APPROVAL_TIMEOUT_MS,
});
// The controls a reading lists, the Personal Browser's kinds among them: a
// details' summary, which opens its section, and the items of tabs, menus,
// trees and open lists, which pages often take out of the tab order. A
// control the page turned off is listed too, as `disabled`, so a button that
// waits for a form's fields never reads as missing. An element is not listed
// for `aria-expanded` alone: pages set it on the section a toggle opens too.
const INTERACTIVE_SELECTOR = [
  "a[href]",
  "button",
  "input:not([type=hidden])",
  "textarea",
  "select",
  "details > summary",
  "[role=button]",
  "[role=link]",
  "[role=checkbox]",
  "[role=radio]",
  "[role=switch]",
  "[role=combobox]",
  "[role=tab]",
  "[role=option]",
  "[role=menuitem]",
  "[role=menuitemcheckbox]",
  "[role=menuitemradio]",
  "[role=treeitem]",
  "[tabindex]:not([tabindex='-1'])",
].join(",");
const MAX_INTERACTIVE_ELEMENTS = 200;
// How many of a page's controls one reading judges, in page order, so where a
// page keeps its hidden ones (a closed list's options) never decides what the
// list holds. Past it, controls are only counted.
const MAX_JUDGED_CONTROLS = 5_000;
const MAX_LABEL_CHARS = 240;
const MAX_VISIBLE_TEXT_CHARS = 12_000;
const MAX_URL_CHARS = 4_096;
const MAX_TEXT_CHARS = 16_384;
// The longest option label a choose step names.
const MAX_OPTION_CHARS = 500;
const MAX_SCROLL_DELTA = 10_000;
const SNAPSHOT_ID_PATTERN = /^[0-9a-f]{64}$/;
const ALLOWED_PRESS_KEYS = new Set([
  "Enter",
  "Tab",
  "Escape",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Backspace",
  "Delete",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  " ",
  "Space",
]);
// The words that name a cookie or consent banner's container (its id, class,
// label or a dialog's title), for the page-side checks: the describer's
// consent context and a click's cover (clickLandingInPage).
const CONSENT_NAMES_SOURCE = "cookie|consent|gdpr|rgpd|dsgvo|privacy|datenschutz|privacidade|confidentialit";
// A document keeps this mark until a new page loads. It makes a page that was
// a secret screen, or on which a credential step ran, stay withheld across the
// separate controller processes of one run.
const WITHHELD_DOCUMENT_KEY = "instafy.sharedBrowser.withheldDocument";
// Regular-expression sources the page-side checks need, the same ones Send
// page uses, the consent names, and the key of a withheld page's mark. Values
// are tested in the page and only yes/no answers come back.
const PAGE_POLICY_SOURCES = Object.freeze({
  ...pageCapture.pagePolicySources(redaction),
  consentNames: CONSENT_NAMES_SOURCE,
  withheldKey: WITHHELD_DOCUMENT_KEY,
});
// Named categories ask even under routine browsing. Ordinary record changes
// ("change") still ask only at submission, except a button whose label commits
// a change (`commit: true`). Menus, tabs and navigation items never carry it.
const ROUTINE_CONFIRMED_CATEGORIES = new Set([
  "purchase",
  "transfer",
  "message",
  "permission",
  "credential",
  "download",
  "destructive",
  "may_show_secret",
]);
// Before one of these steps runs, the page and the page it opens are withheld.
const WITHHOLDING_CATEGORIES = new Set(["credential", "may_show_secret"]);
// The exit code when Instafy's browser or the run's own tab cannot be
// reached. The runtime ends a run that keeps getting it; its
// BROWSER_UNAVAILABLE_EXIT_CODE must stay equal to this.
const BROWSER_UNAVAILABLE_EXIT_CODE = 75;
let actionOrdinal = 0;

// The browser could not be reached over CDP, or the run's page target is gone.
class BrowserUnavailableError extends Error {}

// One step's time. A page can keep a step busy far longer than any step needs:
// a script that holds the page, or a load that never settles. The turn would
// then wait with the view and its line frozen. So a step's own time ends after
// STEP_TIME_MS, and the step answers with the page as it is (pageAsItIs). A
// prompt waiting for the person is not the step's time: the clock stops while
// one waits, and the approval keeps its own deadline. Once the time is up the
// step takes no further action (assertStepOnTime), so nothing it was about to
// do happens after it answered.
const STEP_TIME_MS = 20_000;
// How long reading the page as it is may take once the step's time is up.
const LATE_READ_MS = 8_000;
// How long ending a step's guards (guardStepDocuments) may take once its time
// is up. A busy page holds a guard's own release; the command's end lets go of
// the page anyway, and the windows are closed by their targets first.
const GUARD_RELEASE_MS = 1_000;
class StepTimeUp extends Error {
  constructor() {
    super("This step's time was up, so it took no further action.");
  }
}
function createStepClock(limitMs) {
  let left = limitMs;
  // "idle" before the step starts, "running" while its time counts, "paused"
  // while a prompt waits, and "over" once it answered or its time ran out.
  let state = "idle";
  let startedAt = 0;
  let timer = null;
  let prompts = 0;
  let up = false;
  let expire;
  const expired = new Promise((resolve) => {
    expire = resolve;
  });
  const run = () => {
    state = "running";
    startedAt = Date.now();
    timer = setTimeout(() => {
      state = "over";
      up = true;
      expire();
    }, Math.max(left, 0));
  };
  const pause = () => {
    clearTimeout(timer);
    left -= Date.now() - startedAt;
    state = "paused";
  };
  return {
    // Resolves when the step's time is up; never while a prompt waits.
    expired,
    isUp: () => up,
    // How much of the step's time is left: all of it before the step starts,
    // what was left while a prompt waits, and none once it answered or its
    // time is up.
    timeLeft: () => {
      if (up || state === "over") return 0;
      return Math.max(0, state === "running" ? left - (Date.now() - startedAt) : left);
    },
    start() {
      if (state === "idle") run();
    },
    stop() {
      clearTimeout(timer);
      state = "over";
    },
    // Runs `wait` (a prompt) with the clock stopped.
    async whilePersonAnswers(wait) {
      if (prompts++ === 0 && state === "running") pause();
      try {
        return await wait();
      } finally {
        if (--prompts === 0 && state === "paused") run();
      }
    },
  };
}
const stepClock = createStepClock(STEP_TIME_MS);
function assertStepOnTime() {
  if (stepClock.isUp()) {
    throw new StepTimeUp();
  }
}

// The run's page as resolveExpectedPage last found it.
let resolvedPage = null;
// The controls of the reading this step last gave (snapshot), in its order,
// for a step that names some of them in its answer (fieldListLine).
let readingControls = null;
// Whether that reading showed only the page's menu, header and footer, or
// none of its controls (notDrawnOf), or nothing while the page hides
// controls (addressOnly): a click or an open then waits for the rest and
// reads once more by itself (readOnceDrawn).
let readingNotDrawn = false;
// How long the step has waited for such a page when it reads it again, for
// that reading's words; null for a reading that waited for nothing.
let notDrawnLookMs = null;
// The page this command acts on: the page the person chose for the run
// (EXPECTED_BROWSER_PAGE_ID), or one of the tabs Octo opened in this run and
// selected (tabs.json). Snapshots, targets, approvals and the action feed are
// bound to it.
let activePageId = EXPECTED_BROWSER_PAGE_ID;

function inAgentTab() {
  return activePageId !== EXPECTED_BROWSER_PAGE_ID;
}

// Results from one of Octo's own tabs name it, with the label prompts,
// list_tabs and Studio all use for it.
function tabField() {
  return inAgentTab() ? { tabId: activePageId, tabLabel: tabName(activePageId) } : {};
}

// The list this run enforces: the bundled copy and the sites and wrappers the
// space's copy (INSTAFY_SHARED_BROWSER_SPACE_LINK_ONLY_FILE) adds. A space's
// copy can only add; one that does not load is left out with a warning and
// the bundled list still applies. Null when the bundled list or the matcher is
// missing or malformed, which keeps Octo from opening, reading or acting on
// anything in any tab.
function linkOnlyListForRun() {
  const api = globalThis.__instafyLinkOnly;
  if (
    !api ||
    typeof api.linkOnlyListFrom !== "function" ||
    typeof api.linkOnlyMatch !== "function" ||
    typeof api.barsAgents !== "function"
  ) {
    return { api: null, list: null, warnings: [] };
  }
  const file = String(process.env.INSTAFY_SHARED_BROWSER_SPACE_LINK_ONLY_FILE || "").trim();
  const copy = file && path.isAbsolute(file) ? readSpaceLinkOnlyCopy(file) : {};
  const additions = "data" in copy ? [{ data: copy.data, source: "the space's link-only-sites.json" }] : [];
  const merged = api.linkOnlyListFrom(globalThis.__instafyLinkOnlySites, additions);
  return { api, list: merged.list, warnings: [...(copy.warning ? [copy.warning] : []), ...merged.warnings] };
}

// The space's copy is read as data only: a regular file (never a link or a
// pipe) of at most 256 KiB holding JSON. Nothing of its text is repeated.
function readSpaceLinkOnlyCopy(file) {
  const ignored = (why) => ({ warning: `the space's link-only-sites.json ${why} and was ignored; the bundled list still applies` });
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  } catch (error) {
    return error && error.code === "ENOENT" ? {} : ignored("could not be read");
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 256 * 1024) return ignored("is not a file of at most 256 KiB");
    const text = fs.readFileSync(fd, "utf8");
    const retired = globalThis.__instafyLinkOnlySites?.retiredDefaultSha256;
    if (Array.isArray(retired) && retired.includes(crypto.createHash("sha256").update(text.trim()).digest("hex"))) return {};
    return { data: JSON.parse(text) };
  } catch (_) {
    return ignored("is not valid JSON");
  } finally {
    fs.closeSync(fd);
  }
}

// The "no-agents" site an address is on, or null. A wrapper's copy is named as
// the site with the wrapper: "Booking.com (its copy on the Wayback Machine)".
function linkOnlySiteOf(rawUrl) {
  if (LINK_ONLY_SITES === null) return null;
  const hit = LINK_ONLY.api.linkOnlyMatch(LINK_ONLY_SITES, String(rawUrl || ""));
  if (!LINK_ONLY.api.barsAgents(hit)) return null;
  return hit.via.length ? `${hit.site} (its copy on ${hit.via.join(", then ")})` : hit.site;
}

// The "no-agents" site a document's answer says it is a copy of, or null: an
// archive's Memento `Link: <…>; rel="original"` header names the page it
// copies even at a short address (archive.ph/AbCdE) that names no site.
// `headers` are CDP's [{ name, value }].
function linkOnlyCopyOf(headers, rawUrl) {
  if (LINK_ONLY_SITES === null) return null;
  const link = (Array.isArray(headers) ? headers : [])
    .filter((header) => String(header?.name || "").toLowerCase() === "link")
    .map((header) => String(header?.value || ""));
  const hit = link.length ? LINK_ONLY.api.linkOnlyCopyOf(LINK_ONLY_SITES, link, String(rawUrl || "")) : null;
  return LINK_ONLY.api.barsAgents(hit) ? `${hit.site} (a page that says it is a copy of it)` : null;
}

const LIST_UNAVAILABLE_MESSAGE =
  "The link-only site list is unavailable, so Octo opens, reads and does nothing in any tab. Nothing was opened, read or done.";
// Where a step that ends a page or an address sends Octo next: one fact, the
// same for every way a page ends (a link-only site, a cookie notice over it, an
// address with no page, one that did not answer or that nobody gave, and a page
// that keeps changing, runtime-agent's `shared_browser::NEXT_SOURCE`), while the
// browser skill's "Finding a page" says which source comes next. Each of these
// once named a next source of its own (the maker's, venue's, shop's, operator's
// or reviewer's own site, a journey planner), the lists disagreed, and what a
// kind of task reads first is a skill's judgement, not the browser's.
const NEXT_SOURCE = 'Go on in this turn as "Finding a page" says.';
// A refused address ends that address, not the task, and only a site the
// person asked for is theirs to open.
const SEND_PAGE_HINT = `${NEXT_SOURCE} Give the person this link only if they asked for this site: they may open it themselves and, if they want Octo to see it, use "Send page to Octo".`;
// What a cookie notice's refusal says of where Octo may go: a fact of the
// browser's, never a site, beside the step fact that points to "Finding a
// page" (NEXT_SOURCE). A site's root is never refused as an address nobody
// gave (refuseUngivenAddress, whose refusal says so in its own words); which
// site to open next is "Finding a page". Told only to open the official site
// of what the task names, a turn tried a path it made up on a bookshop's site,
// was refused, and ended without the opening hours it was asked for, which the
// bookshop's home page showed (a local test, Nov 9).
const HOME_PAGE_OPENS = "A site's home page, its address with no path, always opens.";

// Octo opens an address, in any tab, only when it is not on a site the skill
// keeps link-only, and only while that list is known. Called before any prompt.
function assertMayOpen(rawUrl) {
  if (LINK_ONLY_SITES === null) {
    throw new Error(LIST_UNAVAILABLE_MESSAGE);
  }
  const site = linkOnlySiteOf(rawUrl);
  if (site) {
    throw new Error(`${site} is link-only: Octo never opens it, in any tab. Nothing was opened. ${SEND_PAGE_HINT}`);
  }
}

// The link-only site a page is on, for list_tabs: "an unknown site" for every
// page while the list is unavailable.
function linkOnlySiteForPage(page) {
  if (isBlankPage(page)) return null;
  return LINK_ONLY_SITES === null ? "an unknown site" : linkOnlySiteOf(page.url());
}

function validatePlaywrightModulePath(modulePath, trustedRootPath) {
  const configuredModule = String(modulePath || "").trim();
  const configuredRoot = String(trustedRootPath || "").trim();
  if (!path.isAbsolute(configuredModule) || !path.isAbsolute(configuredRoot)) {
    throw new Error(
      "Shared Browser requires an absolute controller-provided Playwright module path",
    );
  }
  const trustedRoot = fs.realpathSync(configuredRoot);
  const resolvedModule = fs.realpathSync(configuredModule);
  if (path.relative(trustedRoot, resolvedModule) !== "playwright") {
    throw new Error(
      "Shared Browser Playwright module must be the trusted image-installed package",
    );
  }
  return resolvedModule;
}

function validateCdpUrl(raw) {
  const url = new URL(raw);
  const host = url.hostname.toLowerCase();
  const loopback =
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "[::1]";
  if (
    !loopback ||
    !["http:", "https:", "ws:", "wss:"].includes(url.protocol) ||
    url.username ||
    url.password
  ) {
    throw new Error("Shared Browser CDP endpoint must be a credential-free loopback URL");
  }
  return url.toString();
}

function validateBrowserPageId(raw) {
  const pageId = String(raw || "").trim();
  if (
    !pageId ||
    pageId.length > 256 ||
    !/^[A-Za-z0-9_-]+$/.test(pageId)
  ) {
    throw new Error(
      "Shared Browser requires one controller-provided browserPageId CDP target",
    );
  }
  return pageId;
}

// A page on a link-only site is neither read nor used by Octo, in any tab:
// one of its own tabs, or the page the person chose, whether the person went
// there or the page moved there by itself. Octo may only take the tab
// elsewhere (navigate) or close one of its own. Refused before any prompt.
function refuseLinkOnlyPage(page) {
  if (LINK_ONLY_SITES === null) {
    throw new Error(LIST_UNAVAILABLE_MESSAGE);
  }
  const site = linkOnlySiteOf(page.url());
  if (site) {
    const where = inAgentTab() ? tabName(activePageId) : "The page the person chose";
    const leave = inAgentTab()
      ? "Octo may navigate the tab elsewhere or close it with close_tab."
      : "Octo may navigate the page elsewhere only if the person asked for that.";
    throw new Error(
      `${where} is now on ${site}, which is link-only, so nothing there was read or done. Ask the person to use "Send page to Octo" or to do this themselves. ${leave}`,
    );
  }
}

// The label of one of Octo's tabs: "Octo's tab <number>", with the number the
// tab was opened with. Prompts, list_tabs and Studio all show this label.
function tabName(tabId) {
  const tab = approvalProtocol.readTabs().tabs.find((entry) => entry.tabId === tabId);
  return tab ? `Octo's tab ${tab.number}` : "Octo's tab";
}

// Site and step approvals for the page this command acts on. In one of
// Octo's own tabs the prompt names the tab, a site approval holds for that
// tab only, and a step approval is bound to the tab as well as to its target.
function tabLabel(label) {
  return inAgentTab() ? `${tabName(activePageId)}: ${label}` : label;
}

function siteApproved(rawUrl) {
  return approvalProtocol.isOriginApproved(rawUrl, inAgentTab() ? activePageId : null);
}

// `destinationUrl`: the exact address the step loads, when it loads one. The
// site's prompt is bound to it and its label names it. `label` may be a
// function, so a label that masks an address is made only when a prompt shows.
// This process runs one step. Set once the step waited on a prompt and the
// person allowed it, so its activity says it was allowed at its prompt.
let stepAllowedAtPrompt = false;
// What the step is, once the browser has judged it and before it asks the
// person: a search, or a form sent. A step the person says no to, or leaves
// unanswered, ends in an error, and its kind still names the clause the turn's
// line says ("you said no to a search"). Only these words, never page text.
const FAILED_STEP_KINDS = new Set(["search", "submit"]);
let stepKind = null;
// Which of the person's own steps the browser refused to take (the action
// policy's category: accepting a consent banner, signing in, choosing a
// file, showing a credential, typing a password, code or payment detail), so
// the turn's Details names it for what it was. Only these words.
const REFUSED_STEP_KINDS = new Set(["consent", "sign_in", "upload", "reveal_secret", "sensitive"]);
let refusedStep = null;

async function ensureSiteApproved(rawUrl, label, { destinationUrl = null } = {}) {
  assertStepOnTime();
  // A site the run already uses, or routine browsing, opens without a prompt.
  const prompts = !siteApproved(rawUrl);
  const origin = await stepClock.whilePersonAnswers(() => approvalProtocol.ensureOriginApproved(
    rawUrl,
    () => tabLabel(typeof label === "function" ? label() : label),
    inAgentTab() ? activePageId : null,
    { destinationUrl },
  ));
  if (prompts) {
    stepAllowedAtPrompt = true;
  }
  return origin;
}

// The address a prompt names, so the person approves the page the step will
// load and not only its site: masked like a snapshot's address (it keeps its
// host and path), and cut with "…" to fit a prompt's label.
const MAX_LABEL_ADDRESS_CHARS = 160;
function labelAddress(rawUrl) {
  const address = maskedUrl(rawUrl) || "";
  return address.length <= MAX_LABEL_ADDRESS_CHARS
    ? address
    : `${address.slice(0, MAX_LABEL_ADDRESS_CHARS - 1)}…`;
}

// Octo's own tabs are for reading: they take only the steps routine browsing
// takes without asking (reading, plain links, menus, ordinary clicks, typing
// that does not submit). A submission, a purchase, a message, a download, a
// commit button, an activation key or a risky address is refused there in
// every mode, before any prompt. A button, a form post or an activation key
// (`step`) with no named risk is sent to the chat's own tab, where the browser
// asks the person as it does for any such step: a turn that read a journey
// planner in its own tab stopped at the planner's button and replied that it
// couldn't run it. A named risk (a purchase, a message, a deletion or
// sign-out, a download, an access or key change, a step that may show a
// secret), a field the person fills, a choice and a risky address are left to
// the person. A sign-in is refused before this, in its own words.
const OWN_TAB_READING_MESSAGE =
  "Octo's own tabs are for reading, so this step was not performed there. Leave it to the person, or take it on the page they chose when they asked for it.";
const OWN_TAB_STEP_MESSAGE =
  "Octo's own tabs don't take this step, so nothing was done there. Open this page in the chat's own tab with navigate (its tabId is the one list_tabs shows opened by the person) and take the step there; the browser asks the person as usual.";

function refuseUnlessReadingStep(readingStep, step = null) {
  if (inAgentTab() && !readingStep) {
    throw new Error(
      step && !ROUTINE_CONFIRMED_CATEGORIES.has(step.category) ? OWN_TAB_STEP_MESSAGE : OWN_TAB_READING_MESSAGE,
    );
  }
}

async function allowStepOnce(stepDetails, options) {
  assertStepOnTime();
  // Only a site's own search leads its label with SITE_SEARCH_TITLE. A form
  // step's label of the page's own words that would lead with it (Enter on a
  // link named "Search this site") is led by "Change something", which Studio
  // shows as nothing, so no page's words read as a search. The label is
  // judged as the prompt shows it (displayLabel), whose spacing a page could
  // otherwise use: "Search", U+0085 and "this site" shows as "Search this site".
  const label = approvalProtocol.displayLabel({ label: stepDetails.label });
  const details = !stepDetails.categoryTitle && !inAgentTab() &&
    ["form-submit", "press-enter"].includes(stepDetails.operation) &&
    (label === SITE_SEARCH_TITLE || label.startsWith(`${SITE_SEARCH_TITLE}:`))
    ? { ...stepDetails, categoryTitle: actionPolicy.categoryTitle("change") }
    : stepDetails;
  // Routine browsing takes a routine step without a prompt; every other step
  // waits for the person's answer.
  const prompts = !(options?.routine === true && approvalProtocol.routineBrowsingAllowed());
  const request = await stepClock.whilePersonAnswers(() => (inAgentTab()
    ? approvalProtocol.allowOnce({
      ...details,
      label: tabLabel(details.label),
      payloadFingerprint: approvalProtocol.sha256(
        JSON.stringify({ tabId: activePageId, payload: details.payloadFingerprint }),
      ),
    }, options)
    : approvalProtocol.allowOnce(details, options)));
  if (prompts) {
    stepAllowedAtPrompt = true;
  }
  return request;
}

function strictlyMasked(value) {
  return redaction.redactText(String(value || ""), { strict: true }).text;
}

const DISPLAY_URL_PATTERN = /https?:\/\/[^\s'"<>]+/gi;

// Text for the action log, approvals and errors. Anyone who can read the
// project sees the action log, so every random-looking run between addresses
// is masked here. An address is masked like the snapshot's own address, so it
// keeps its host and path ("Go to https://github.com/org/repo/pull/615").
function maskedDisplayText(value) {
  const text = String(value || "");
  let masked = "";
  let last = 0;
  for (const match of text.matchAll(DISPLAY_URL_PATTERN)) {
    masked += strictlyMasked(text.slice(last, match.index));
    let address;
    try {
      address = new URL(match[0]).hostname ? redaction.redactUrl(match[0]).text : strictlyMasked(match[0]);
    } catch (_) {
      address = strictlyMasked(match[0]);
    }
    masked += address;
    last = match.index + match[0].length;
  }
  return masked + strictlyMasked(text.slice(last));
}

function maskedUrl(value) {
  return value ? redaction.redactUrl(String(value)).text : null;
}

// Set once this step began to act on the page: its click, key, typing,
// scroll or load, or the browser's own press on a cookie notice, goes to the
// action feed (emitAction) right before it is made. A step that failed before
// that did nothing on the page (stepFailureText, resolveExpectedPage).
let stepActed = false;

function emitAction(event) {
  if (event.type !== "nav_result") stepActed = true;
  try {
    fs.mkdirSync(path.dirname(ACTIONS_FILE), { recursive: true });
    fs.appendFileSync(
      ACTIONS_FILE,
      `${JSON.stringify({
        seq: Date.now() * 100 + ++actionOrdinal,
        ts: Date.now(),
        type: event.type,
        label: maskedDisplayText(event.label),
        url: maskedUrl(event.url),
        x: event.x ?? null,
        y: event.y ?? null,
        viewportW: event.viewportW ?? null,
        viewportH: event.viewportH ?? null,
        pageId: activePageId,
        // A step that sends the page's own search says so as it acts:
        // runtime-agent reads the mark while the step runs, and its line
        // reads "Searching <site>" from then on, not "Browsing <site>".
        ...(event.step === "search" ? { step: "search" } : {}),
        ...(event.type === "human_input" ? { humanInputRequest: event.humanInputRequest } : {}),
      })}\n`,
    );
  } catch (_) {
    if (event.type === "human_input") throw new Error("Could not publish manual-input guidance");
    // Cursor/ticker telemetry must never change browser control flow.
  }
}

// The page's title, or "" when it names nothing: an image or svg shown on
// its own can leave a bare media type ("image/svg+xml") as its title.
async function pageTitle(page) {
  const title = await page.title().catch(() => "");
  return typeof title === "string" && !actionPolicy.isPlaceholderName(title) ? title : "";
}

// Runs inside the page through Playwright: how far its document has loaded.
function loadStateInPage() {
  return document.readyState;
}

// Whether the page has loaded, for the status: its document is parsed. One
// still loading, or whose document went away while it was asked (a load, a
// reload or a redirect), has not, and a step that failed on such a page says
// to read it again once the status says it has (stepFailureText).
async function pageLoaded(page) {
  const state = await within(FIELD_READ_MS, page.evaluate(loadStateInPage, { kind: "load-state" }).catch(() => null), null);
  return state === "interactive" || state === "complete";
}

async function writeStdout(value) {
  await new Promise((resolve, reject) => {
    process.stdout.write(value, (error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
}

// Read live facts each time. While the step guards this exact page we
// already hold a CDP session for it. Only the guard may detach that session.
async function pageInfo(page, method) {
  const guarded = runningStepGuard?.sessionFor(page);
  if (guarded) return await guarded.send(method);
  if (typeof chromium._instafyPageInfo === "function") return await chromium._instafyPageInfo(page, method);
  const session = await page.context().newCDPSession(page);
  try {
    return await session.send(method);
  } finally {
    await session.detach().catch(() => {});
  }
}

async function cdpTargetIdForPage(page) {
  const response = await pageInfo(page, "Target.getTargetInfo");
  return String(response?.targetInfo?.targetId || "").trim();
}

// A page's URL or position cannot identify a tab. Check CDP ids in order
// and stop opening sessions once every target of interest is accounted for.
async function livePages(browser, wanted) {
  const pages = new Map();
  for (const page of browser.contexts().flatMap((context) => context.pages())) {
    const targetId = await cdpTargetIdForPage(page).catch(() => "");
    if (targetId && (!wanted || wanted.has(targetId)) && !pages.has(targetId)) {
      pages.set(targetId, page);
      if (pages.size === wanted?.size) break;
    }
  }
  return pages;
}

async function resolveExpectedPage(browser, candidate = resolvedPage) {
  // After an approval or a navigation, recheck the actual target every time.
  // Try the previous page first so a step needn't attach to every other tab
  // again. A closed or replaced page still goes through full discovery.
  const current = candidate && browser.contexts().some((context) => context.pages().includes(candidate));
  const matches = current && (await cdpTargetIdForPage(candidate).catch(() => "")) === activePageId;
  const page = matches ? candidate : (await livePages(browser, new Set([activePageId]))).get(activePageId);
  if (page) {
    resolvedPage = page;
    return page;
  }
  if (inAgentTab()) {
    // Not the browser going away: the person (or the page) closed the tab.
    throw new Error(
      stepActed
        ? "The tab Octo was using was closed as this step ended; check what the step did. Call list_tabs, then select_tab."
        : "The tab Octo was using was closed, so nothing was done. Call list_tabs, then select_tab.",
    );
  }
  throw new BrowserUnavailableError(
    `Shared Browser selected page ${EXPECTED_BROWSER_PAGE_ID} is unavailable; select a live browser tab and retry`,
  );
}

// Whether a failed command failed because Instafy's browser or the run's tab
// went away: the connection dropped, the page Playwright resolved for this
// run closed, or the run's page target is no longer among the browser's
// pages. Playwright's own "closed" error carries the plain name "Error" and a
// message that can quote page markup, so the browser itself is asked instead.
// A check that does not finish in time proves nothing.
async function browserWentAway(browser) {
  if (!browser.isConnected()) {
    return true;
  }
  if (resolvedPage && resolvedPage.isClosed()) {
    return true;
  }
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), 5_000);
  });
  const pageGone = resolveExpectedPage(browser).then(
    () => false,
    (error) => error instanceof BrowserUnavailableError,
  );
  try {
    return await Promise.race([pageGone, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

// Runs inside the page, joined into the page functions by withShownRule, so it
// must not use anything from this file's scope. It decides what a person can
// see. An element or a run of text is left out when it is not rendered or is
// transparent (checkVisibility with opacity and visibility), when it is under
// aria-hidden="true" or inert, when it lies wholly where the page cannot be
// scrolled to (a closed off-canvas drawer), or when a box it is laid out in
// clips it to nothing with overflow hidden or clip (a menu collapsed with
// max-height: 0). A scroll container with a real size only scrolls, so what it
// holds can be brought into its box and counts as reachable there. An open
// modal dialog or popover is drawn over the page, so no box around it clips it.
// A select's open list offers an option unless the page hides it, alone or in
// a group (optionOffered).
function shownRuleInPage() {
  // Less than half a pixel either way is nothing a person can see or click.
  const MIN_SIZE = 0.5;
  const VISIBILITY = {
    checkOpacity: true,
    opacityProperty: true,
    checkVisibilityCSS: true,
    visibilityProperty: true,
  };
  const styles = new Map();
  const boxes = new Map();
  const styleOf = (element) => {
    let style = styles.get(element);
    if (!style) {
      style = element.ownerDocument.defaultView.getComputedStyle(element);
      styles.set(element, style);
    }
    return style;
  };
  // The padding box, where overflow clips: the border box less its borders.
  const boxOf = (element) => {
    let box = boxes.get(element);
    if (!box) {
      const rect = element.getBoundingClientRect();
      const style = styleOf(element);
      const border = (value) => Number.parseFloat(value) || 0;
      const left = rect.left + border(style.borderLeftWidth);
      const top = rect.top + border(style.borderTopWidth);
      const right = Math.max(left, rect.right - border(style.borderRightWidth));
      const bottom = Math.max(top, rect.bottom - border(style.borderBottomWidth));
      box = { left, top, right, bottom, width: right - left, height: bottom - top };
      boxes.set(element, box);
    }
    return box;
  };
  const isElement = (node) => Boolean(node) && node.nodeType === 1;
  // The parent where the node renders: a slotted node's slot, a shadow
  // root's host, otherwise its DOM parent.
  const flatParent = (node) =>
    node.assignedSlot || node.parentElement || (node.parentNode && node.parentNode.host) || null;
  const hiddenFromPeople = (element) =>
    String(element.getAttribute("aria-hidden") || "").trim().toLowerCase() === "true" ||
    element.hasAttribute("inert");
  const rendered = (element, options = VISIBILITY) =>
    typeof element.checkVisibility === "function"
      ? element.checkVisibility(options)
      : styleOf(element).display !== "none" && styleOf(element).visibility === "visible";
  const overflowAxis = (overflow, size) => {
    const scrolls = overflow === "auto" || overflow === "scroll" || overflow === "overlay";
    if (overflow === "hidden" || overflow === "clip" || (scrolls && size < MIN_SIZE)) return "clip";
    return scrolls ? "scroll" : "";
  };
  const topLayer = new Map();
  // An open modal dialog or popover, or a fullscreen element, is drawn in the
  // top layer: over the viewport, whatever the boxes around it clip.
  const inTopLayer = (element) => {
    if (!topLayer.has(element)) {
      let found = false;
      for (const state of [":modal", ":popover-open", ":fullscreen"]) {
        try {
          found = found || element.matches(state);
        } catch (_) {
          // A browser without this state draws nothing of that kind there.
        }
      }
      topLayer.set(element, found);
    }
    return topLayer.get(element);
  };
  // Whether `rect`, laid out with `position` inside `from`, can be seen once
  // the page and its scroll containers are scrolled to it. Only the boxes that
  // contain it clip it: an absolutely positioned box escapes static ones, a
  // fixed one escapes all but a transformed or contained box, and nothing
  // outside a top-layer box clips what is in it.
  const reachable = (rect, from, startPosition, doc) => {
    if (!(rect.width >= MIN_SIZE && rect.height >= MIN_SIZE)) return false;
    let { left, top, right, bottom } = rect;
    let position = startPosition;
    for (
      let node = from;
      isElement(node) && node !== doc.body && node !== doc.documentElement;
      node = flatParent(node)
    ) {
      const style = styleOf(node);
      if (style.display === "contents") continue;
      const holdsFixed = (position === "fixed" || position === "absolute") && (
        style.transform !== "none" ||
        style.perspective !== "none" ||
        style.filter !== "none" ||
        (style.backdropFilter || "none") !== "none" ||
        /\b(?:layout|paint|strict|content)\b/.test(style.contain || "") ||
        /\b(?:transform|perspective|filter)\b/.test(style.willChange || "") ||
        (style.containerType || "normal") !== "normal"
      );
      const holds =
        position === "fixed"
          ? holdsFixed
          : position === "absolute"
            ? holdsFixed || style.position !== "static"
            : true;
      if (holds) {
        position = style.position;
        const { overflowX, overflowY } = style;
        const box = overflowX === "visible" && overflowY === "visible" ? null : boxOf(node);
        const x = box && overflowAxis(overflowX, box.width);
        const y = box && overflowAxis(overflowY, box.height);
        if (x === "clip") {
          left = Math.max(left, box.left);
          right = Math.min(right, box.right);
        } else if (x === "scroll") {
          left = box.left;
          right = box.right;
        }
        if (y === "clip") {
          top = Math.max(top, box.top);
          bottom = Math.min(bottom, box.bottom);
        } else if (y === "scroll") {
          top = box.top;
          bottom = box.bottom;
        }
        if (right - left < MIN_SIZE || bottom - top < MIN_SIZE) return false;
      }
      if (inTopLayer(node)) {
        position = "fixed";
        break;
      }
    }
    const view = doc.defaultView;
    const width = view.innerWidth;
    const height = view.innerHeight;
    const across = Math.min(right, width) - Math.max(left, 0);
    if (position === "fixed") {
      return across >= MIN_SIZE && Math.min(bottom, height) - Math.max(top, 0) >= MIN_SIZE;
    }
    // The page scrolls from its start, so nothing above it, or before it in
    // the writing direction, can be scrolled to.
    if (bottom + view.scrollY < MIN_SIZE) return false;
    const root = styleOf(doc.documentElement);
    if (root.direction === "rtl" ? left + view.scrollX > width - MIN_SIZE : right + view.scrollX < MIN_SIZE) {
      return false;
    }
    // A page that hides sideways overflow cannot be scrolled sideways. The
    // body's overflow is the page's when the root leaves its own visible.
    const body = doc.body ? styleOf(doc.body) : null;
    const pageOverflowX =
      root.overflowX === "visible" && root.overflowY === "visible" && body ? body.overflowX : root.overflowX;
    return !((pageOverflowX === "hidden" || pageOverflowX === "clip") && across < MIN_SIZE);
  };
  // The nearest box at or above `element`: a display: contents element (a
  // slot, for one) has none of its own.
  const boxed = (element) => {
    let node = element;
    while (isElement(node) && styleOf(node).display === "contents") node = flatParent(node);
    return isElement(node) ? node : null;
  };
  const renderedText = new Map();
  // Whether text laid out in `element` is rendered and opaque. Cached, since
  // a page has many runs of text per element.
  const textRendered = (element) => {
    const box = boxed(element);
    if (!box) return true;
    if (!renderedText.has(box)) renderedText.set(box, rendered(box));
    return renderedText.get(box);
  };
  const elementShown = (element) => {
    for (let node = element; isElement(node); node = flatParent(node)) {
      if (hiddenFromPeople(node)) return false;
    }
    const doc = element.ownerDocument;
    const rect = element.getBoundingClientRect();
    // A control drawn in the top layer itself is judged against the viewport.
    const drawnOnTop = inTopLayer(element);
    const from = drawnOnTop ? null : flatParent(element);
    const position = drawnOnTop ? "fixed" : styleOf(element).position;
    if (rendered(element) && reachable(rect, from, position, doc)) return true;
    // A native control that something else draws is still what a person
    // operates: checkbox and switch libraries lay it transparent over the
    // styled one, and a visually hidden one is operated through its label.
    // Only one Playwright can act on (rendered, visible, with a box) counts.
    if (
      !["INPUT", "SELECT", "TEXTAREA"].includes(element.tagName) ||
      !rendered(element, { checkVisibilityCSS: true, visibilityProperty: true }) ||
      !(rect.width > 0 && rect.height > 0)
    ) {
      return false;
    }
    const parent = boxed(flatParent(element));
    if ((!parent || rendered(parent)) && reachable(rect, from, position, doc)) return true;
    return Array.from(element.labels || []).some((label) => elementShown(label));
  };
  // Whether a select's open list offers `option`: neither it nor a group it
  // sits in is hidden (the `hidden` attribute, or display: none). A closed
  // list's options have no box, so their styles say it; the open list draws
  // none of a hidden group's options, and its keys skip them. A style that
  // cannot be read leaves the option offered.
  const optionOffered = (option) => {
    for (
      let node = option, depth = 0;
      isElement(node) && String(node.tagName).toUpperCase() !== "SELECT" && depth < 64;
      node = node.parentElement, depth += 1
    ) {
      if (node.hidden) return false;
      try {
        if (styleOf(node).display === "none") return false;
      } catch (_) {
        // Judged on the `hidden` attribute alone.
      }
    }
    return true;
  };
  // Why a person cannot see `element`, for a reading's count of the controls
  // the page hides: "" when they can; "marked" when it is under
  // aria-hidden="true" or inert; "unrendered" when it is not rendered or is
  // transparent; else "unreachable" (no size, clipped to nothing, or where
  // the page cannot be scrolled to).
  const hiddenWhy = (element) => {
    if (elementShown(element)) return "";
    for (let node = element; isElement(node); node = flatParent(node)) {
      if (hiddenFromPeople(node)) return "marked";
    }
    return rendered(element) ? "unreachable" : "unrendered";
  };
  // Whether `node` is itself the page's menu, header or footer, by the
  // landmarks a reading's `area` reads (describeInPage): a nav, or a header
  // or footer that is the page's own.
  const frameLandmark = (node) => {
    const tag = String(node.tagName).toUpperCase();
    const role = String(node.getAttribute("role") || "").trim().toLowerCase();
    if (tag === "NAV" || role === "navigation" || role === "banner" || role === "contentinfo") return true;
    return (tag === "HEADER" || tag === "FOOTER") && !(node.parentElement && node.parentElement.closest(
      "article, aside, main, nav, section, [role='article'], [role='complementary'], [role='main'], [role='navigation'], [role='region']",
    ));
  };
  const mainLandmark = (node) =>
    String(node.tagName).toUpperCase() === "MAIN" ||
    String(node.getAttribute("role") || "").trim().toLowerCase() === "main";
  // Whether `start` sits in the page's menu, header or footer and not in its
  // main part: a list of links a page's main part holds as a nav is that
  // page's content.
  const framed = (start) => {
    let found = false;
    for (let node = start, depth = 0; isElement(node) && depth < 64; node = flatParent(node), depth += 1) {
      if (mainLandmark(node)) return false;
      found = found || frameLandmark(node);
    }
    return found;
  };
  return {
    styleOf, isElement, flatParent, hiddenFromPeople, reachable, textRendered, elementShown, optionOffered, hiddenWhy,
    frameLandmark, mainLandmark, framed,
  };
}

// Runs inside the page (see withShownRule). The text a person can see, in
// reading order, judged by the same rule as the controls. Block boundaries
// become line breaks and table cells tabs, as in innerText; a closed select
// shows its chosen option as a word of its own, and one drawn open (a
// listbox) the options it offers. Field values are never read, and open
// shadow roots are read where they render. What a reading cannot read is
// named where it shows: a frame by its site ("[frame not read: <site>]"), a
// canvas as "[picture with no text]". A frame's site is an address, not page
// text: the text holds a placeholder as long as its marker, and the markers
// come back apart (`markers`), put in only after the page's own text is
// masked and judged.
//
// A page with more text than `request.window` is read from where the person
// scrolled it to: the window starts at the first line in view after lines
// scrolled out above it, so scrolling reaches every part of a long page.
// Text pinned in view (in a fixed or sticky box, such as a header) moves
// neither, and a long run of text is kept as lines of at most about
// SOFT_LINE_CHARS, split between words and joined by a space, each placed
// where it is drawn, so a long paragraph or a page of plain text is read in
// parts too. The answer is all the text read (at most `request.limit`
// characters, from the window's start when that is further), where the window
// starts and ends in it, how much text is above the window and below it,
// whether the reading stopped before the page's end, and before the part in
// view (`beyond`), and how far down the first line below the window is.
function shownTextInPage(rule, request) {
  const doc = document;
  const nothing = { text: "", start: 0, end: 0, above: 0, below: 0, more: false, beyond: false, scrollBy: null, markers: [] };
  if (!doc.body) return nothing;
  const limit = Number.isSafeInteger(request && request.limit) ? request.limit : 60_000;
  const windowChars = Number.isSafeInteger(request && request.window) ? Math.min(request.window, limit) : limit;
  const SOFT_LINE_CHARS = 1_000;
  const MAX_MARKERS = 50;
  const skipped = new Set([
    "SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "TEXTAREA", "INPUT", "VIDEO", "AUDIO",
  ]);
  const unread = new Set(["IFRAME", "FRAME", "OBJECT", "EMBED", "CANVAS"]);
  const blockLevel = (display) =>
    display !== "table-cell" && /^(?:block|flex|grid|list-item|table|flow-root|-webkit-box)/.test(display);
  const range = doc.createRange();
  // Whether an element is laid out in a fixed or sticky box: it stays in view
  // as the page scrolls. One inside a box that scrolls on its own, within
  // such a box (an app's panel), still moves as that box scrolls.
  const pinnedBoxes = new Map();
  const pinnedOf = (element) => {
    const chain = [];
    let pinned = false;
    for (let node = element, depth = 0; rule.isElement(node) && depth < 512; node = rule.flatParent(node), depth += 1) {
      if (pinnedBoxes.has(node)) {
        pinned = pinnedBoxes.get(node);
        break;
      }
      chain.push(node);
      const style = rule.styleOf(node);
      if (/^(?:auto|scroll|overlay)$/.test(style.overflowY) && node.scrollHeight > node.clientHeight + 1) break;
      if (style.position === "fixed" || style.position === "sticky") {
        pinned = true;
        break;
      }
    }
    for (const node of chain) pinnedBoxes.set(node, pinned);
    return pinned;
  };
  // Kept lines: their text, what joins them to the line before ("\n", or a
  // space inside a long run of text), whether they lie all above the view,
  // whether any of them scrolls with the page, and where their first part is
  // drawn (a box, or a run of a text node, measured when needed).
  const lines = [];
  let line = "";
  let joiner = "\n";
  let lineAt = null;
  let lineAbove = true;
  let lineFlows = false;
  let size = 0;
  // Characters walked past and not kept, before the kept lines.
  let dropped = 0;
  let walked = 0;
  // "top" until a line lies above the view, then "above" until one is in it
  // again: that line starts the window ("view", at `viewLine`). Only lines that
  // scroll with the page count.
  let state = "top";
  let viewLine = 0;
  // Characters kept from the window's first line on.
  let fromView = 0;
  let stopped = false;
  const markers = [];
  // `next` joins the line after this one: "\n", or " " inside a run of text.
  const flush = (next = "\n") => {
    const finished = line.replace(/\s+$/, "");
    if (finished.trim()) {
      const above = lineFlows && lineAbove;
      if (lineFlows && state === "top" && above) state = "above";
      else if (lineFlows && state === "above" && !above) {
        state = "view";
        viewLine = lines.length;
      }
      lines.push({ text: finished, joiner, at: lineAt, above, flows: lineFlows });
      size += finished.length + 1;
      walked += finished.length + 1;
      if (state === "view") fromView += finished.length + 1;
      // Before the view, and before the window when the kept text is full,
      // the earliest lines make room.
      while (size > limit && lines.length > 1 && (state === "above" || (state === "view" && viewLine > 0))) {
        const first = lines.shift();
        size -= first.text.length + 1;
        dropped += first.text.length + 1;
        if (state === "view") viewLine -= 1;
      }
      joiner = next;
    } else if (next === "\n") {
      joiner = "\n";
    }
    line = "";
    lineAt = null;
    lineAbove = true;
    lineFlows = false;
  };
  const place = (above, at, pinned) => {
    if (lineAt === null) lineAt = at;
    if (!pinned) {
      lineFlows = true;
      lineAbove = lineAbove && above;
    }
  };
  const topOf = (at) => {
    if (!at) return null;
    if (at.box) return at.box.top;
    range.setStart(at.node, at.start);
    range.setEnd(at.node, at.end);
    return range.getBoundingClientRect().top;
  };
  const add = (value, preserve) => {
    // Two noncharacters mark the window and the placeholders; page text holds neither.
    const clean = value.replace(/[\uFFFE\uFFFF]/g, "");
    const next = preserve || (line.trim() && !/\s$/.test(line)) ? clean : clean.replace(/^ +/, "");
    line += next;
  };
  const space = () => {
    if (line && !/\s$/.test(line)) line += " ";
  };
  const full = () =>
    (state === "top" && size + line.length >= limit) ||
    (state === "view" && fromView + line.length >= limit) ||
    walked >= limit * 20;
  // Where a long piece of text breaks next: before the space (any white space
  // when it is not preserved) that starts a run of them, at most
  // SOFT_LINE_CHARS on, else the first one after that; -1 when there is none.
  const breakOf = (piece, from, preserve) => {
    if (piece.length - from <= SOFT_LINE_CHARS) return -1;
    const blank = preserve ? (character) => character === " " : (character) => /\s/.test(character);
    let at = -1;
    for (let index = from + SOFT_LINE_CHARS; index > from; index -= 1) {
      if (blank(piece[index])) {
        at = index;
        break;
      }
    }
    if (at < 0) {
      for (let index = from + SOFT_LINE_CHARS + 1; index < piece.length; index += 1) {
        if (blank(piece[index])) {
          at = index;
          break;
        }
      }
    }
    while (at > from && blank(piece[at - 1])) at -= 1;
    return at > from ? at : -1;
  };
  const text = (node) => {
    const parent = rule.flatParent(node);
    const raw = node.nodeValue || "";
    if (!rule.isElement(parent) || !raw) return;
    const style = rule.styleOf(parent);
    if (style.visibility !== "visible") return;
    if (!raw.trim()) {
      space();
      return;
    }
    if (!rule.textRendered(parent)) return;
    range.selectNodeContents(node);
    const rect = range.getBoundingClientRect();
    if (!rule.reachable(rect, parent, "static", doc)) return;
    const pinned = pinnedOf(parent);
    const preserve = /^(?:pre|pre-wrap|break-spaces)$/.test(style.whiteSpace);
    const pieces = preserve || style.whiteSpace === "pre-line" ? raw.split("\n") : [raw];
    // A text across the view's top edge is placed part by part; elsewhere each
    // part lies where the whole text does.
    const across = rect.top < 0 && rect.bottom > 0;
    const aboveView = (start, end) => {
      if (!across) return rect.bottom <= 0;
      range.setStart(node, start);
      range.setEnd(node, end);
      const box = range.getBoundingClientRect();
      return box.height > 0 && box.bottom <= 0;
    };
    let offset = 0;
    for (let index = 0; index < pieces.length; index += 1) {
      const piece = pieces[index];
      if (index > 0) flush();
      let from = 0;
      do {
        if (full()) {
          stopped = true;
          return;
        }
        const cut = breakOf(piece, from, preserve);
        const to = cut < 0 ? piece.length : cut;
        if (from > 0) flush(" ");
        const value = piece.slice(from, to);
        if (value.trim()) {
          place(aboveView(offset + from, offset + to), { node, start: offset + from, end: offset + to }, pinned);
        }
        add(preserve ? value : value.replace(/\s+/g, " "), preserve);
        from = cut < 0 ? piece.length : cut + 1;
      } while (from < piece.length);
      offset += piece.length + 1;
    }
  };
  const select = (element) => {
    const chosen = element.multiple || element.size > 1
      ? Array.from(element.options || []).slice(0, 10_000).filter((option) => rule.optionOffered(option))
      : Array.from(element.selectedOptions || []);
    const value = chosen
      .map((option) => String(option.label || option.text || "").replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .join(", ");
    if (value && rule.elementShown(element)) {
      space();
      const box = element.getBoundingClientRect();
      place(box.bottom <= 0, { box }, pinnedOf(element));
      add(value, false);
      space();
    }
  };
  // What a person sees where the reading cannot look: a frame, named by the
  // site it shows, or a canvas, named by its own label. Too small to see (a
  // tracking frame) is nothing.
  const unreadPart = (element) => {
    if (!rule.elementShown(element)) return "";
    const rect = element.getBoundingClientRect();
    if (element.tagName === "CANVAS") {
      if (rect.width < 40 || rect.height < 40) return "";
      const label = String(element.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim().slice(0, 80);
      return label ? `[picture with no text: ${label}]` : "[picture with no text]";
    }
    if (rect.width < 16 || rect.height < 16) return "";
    let site = "";
    try {
      const address = element.tagName === "OBJECT" ? element.data : element.src;
      const url = new URL(address || "about:blank", doc.baseURI);
      site = url.protocol === "http:" || url.protocol === "https:"
        ? url.hostname
        : url.protocol === "about:" ? doc.location.hostname : "";
    } catch (_) {
      site = "";
    }
    return site ? `[frame not read: ${site.slice(0, 253)}]` : "[frame not read]";
  };
  const walk = (node, depth) => {
    if (stopped || depth > 512) return;
    if (full()) {
      stopped = true;
      return;
    }
    if (node.nodeType === 3) {
      text(node);
      return;
    }
    if (!rule.isElement(node) || skipped.has(node.tagName)) return;
    if (unread.has(node.tagName)) {
      const part = unreadPart(node);
      if (part) {
        flush();
        const box = node.getBoundingClientRect();
        place(box.bottom <= 0, { box }, pinnedOf(node));
        if (node.tagName === "CANVAS" || part === "[frame not read]") {
          // A canvas's label is page text, masked and judged as the rest is.
          add(part, false);
        } else if (markers.length < MAX_MARKERS) {
          // A frame's site is an address, never page text: a placeholder of
          // the marker's length holds its place (a noncharacter, the marker's
          // number, and more noncharacters).
          line += `\uFFFE${String.fromCharCode(0xE000 + markers.length)}${"\uFFFE".repeat(Math.max(0, part.length - 2))}`;
          markers.push(part);
        } else {
          add("[frame not read]", false);
        }
        flush();
      }
      return;
    }
    const style = rule.styleOf(node);
    // Hidden and transparent subtrees stay unseen whatever their contents say.
    if (style.display === "none" || rule.hiddenFromPeople(node) || Number.parseFloat(style.opacity) === 0) {
      return;
    }
    const block = blockLevel(style.display) || node.tagName === "BR";
    if (block) flush();
    if (style.display === "table-cell" && line.trim()) line = `${line.replace(/ +$/, "")}\t`;
    if (node.tagName === "SELECT") {
      select(node);
    } else if (style.contentVisibility !== "hidden") {
      const children = node.shadowRoot
        ? node.shadowRoot.childNodes
        : node.tagName === "SLOT"
          ? node.assignedNodes({ flatten: true })
          : node.childNodes;
      for (const child of children) {
        if (stopped) break;
        walk(child, depth + 1);
      }
    }
    if (block) flush();
  };
  walk(doc.body, 0);
  flush();
  const offsets = [];
  let total = 0;
  for (const entry of lines) {
    offsets.push(total);
    total += entry.text.length + 1;
  }
  const textRead = lines.map((entry, index) => (index ? entry.joiner : "") + entry.text).join("");
  const length = textRead.length;
  if (dropped === 0 && !stopped && length <= windowChars) {
    return { ...nothing, text: textRead, end: length, markers };
  }
  // The window's first line: the first in view after lines scrolled out
  // above, else the top, else (all of it above the view) the last lines.
  let first = state === "view" ? viewLine : 0;
  if (state === "above") {
    let room = 0;
    first = lines.length;
    while (first > 0 && room + lines[first - 1].text.length + 1 <= windowChars) {
      first -= 1;
      room += lines[first].text.length + 1;
    }
    first = Math.min(first, Math.max(lines.length - 1, 0));
  }
  let last = first;
  let used = 0;
  while (last < lines.length && used + lines[last].text.length + (last > first ? 1 : 0) <= windowChars) {
    used += lines[last].text.length + (last > first ? 1 : 0);
    last += 1;
  }
  const start = offsets[first] ?? 0;
  let end = last > first ? start + used : Math.min(length, start + windowChars);
  if (last === first && end < length) {
    // One line longer than the window: cut between words.
    const cut = textRead.lastIndexOf(" ", end);
    if (cut > start + windowChars / 2) end = cut;
  }
  // How far down the next line that scrolls with the page is, when it is below.
  let scrollBy = null;
  for (let index = last > first ? last : lines.length; index < lines.length && index < last + 50; index += 1) {
    if (!lines[index].flows) continue;
    const top = topOf(lines[index].at);
    scrollBy = Number.isFinite(top) && top > 0 ? Math.ceil(top) : null;
    break;
  }
  return {
    text: textRead,
    start,
    end,
    above: dropped + start,
    below: Math.max(0, length - end),
    more: stopped,
    beyond: stopped && state === "above",
    scrollBy,
    markers,
  };
}

// Runs inside the page through Playwright, so it must not use anything from
// this file's scope. It reads attributes and structure around the element,
// never field values; `policy` holds the structural facts the step classifier
// needs, the same ones the Desktop Personal Browser collects. A control a
// person cannot see is reported only as `shown: false` with its name, which
// the secret-screen check still reads; `mode: "name"` asks for that name alone,
// for a control the list leaves out (listInPage).
function describeInPage(rule, forms, names, element, sources, mode, pass) {
  const bounded = (value, max = 2_000) =>
    typeof value === "string"
      ? value.replace(/\s+/g, " ").trim().slice(0, max)
      : "";
  // A label's own words, as a person reads them beside the control: never the
  // text inside a control it holds, such as a list's options, a field's text or
  // a button's name, which are values or names of their own.
  const notLabelWords = new Set([
    "INPUT", "SELECT", "TEXTAREA", "BUTTON", "OPTION", "OPTGROUP", "DATALIST", "OUTPUT",
    "SCRIPT", "STYLE", "TEMPLATE", "NOSCRIPT",
  ]);
  const ownWords = (node) => {
    let words = "";
    const visit = (current, depth) => {
      if (depth > 32 || words.length > 4_000) return;
      for (let child = current.firstChild; child; child = child.nextSibling) {
        if (child.nodeType === 3) {
          words += child.nodeValue || "";
        } else if (child.nodeType === 1 && !notLabelWords.has(String(child.tagName).toUpperCase())) {
          visit(child, depth + 1);
        }
      }
    };
    try {
      if (node) visit(node, 0);
    } catch (_) {
      return "";
    }
    return words;
  };
  const labels = bounded(
    "labels" in element && element.labels
      ? Array.from(element.labels)
          .map(ownWords)
          .join(" ")
      : "",
  );
  const ariaLabelledBy = bounded(element.getAttribute("aria-labelledby"));
  const ariaLabelledByText = bounded(
    [...new Set(ariaLabelledBy.split(/\s+/).filter(Boolean))]
      .slice(0, 32)
      .map((id) => ownWords(element.ownerDocument?.getElementById(id)))
      .join(" "),
  );
  // The words a web component slots into the control (a button drawn in its
  // shadow root around the component's own text), which its text does not
  // hold: a person reads them on the control, so a step's checks read them
  // as its text, and the secret-screen check as one of its names. Its shown
  // name stays the reading's own (a card's heading names one with none). A
  // click lands on such a button through them, so its risk words must count.
  const slottedWords = () => {
    try {
      if (element instanceof HTMLTextAreaElement || typeof element.querySelectorAll !== "function") return "";
      return Array.from(element.querySelectorAll("slot"))
        .slice(0, 16)
        .map((slot) => typeof slot.assignedNodes === "function"
          ? slot.assignedNodes({ flatten: true }).map((node) => node.textContent || "").join(" ")
          : "")
        .join(" ");
    } catch (_) {
      return "";
    }
  };
  // Every name the control may be known by, its text included, for the
  // secret-screen check alone.
  const checkedName = () => {
    const image = element.querySelector("img[alt]");
    return bounded(
      [
        element.getAttribute("aria-label"), ariaLabelledByText, labels,
        element.getAttribute("placeholder"), element.getAttribute("title"),
        element.textContent, slottedWords(), element.getAttribute("name"),
        element.getAttribute("data-bs-original-title"), element.getAttribute("data-original-title"),
        element.getAttribute("data-tippy-content"), element.getAttribute("data-tooltip"),
        image ? image.getAttribute("alt") : "",
      ].filter((value) => typeof value === "string" && value.trim()).join(" "),
      4_000,
    );
  };
  // The first name a reading would show the control by (describeElement), for
  // one a full list leaves out (leftOutOf): its labels before its own text,
  // never what a field holds. Its text is the text it draws, as a listed
  // control's (shownText): never words its hidden parts, scripts or styles
  // hold, which a list's last links named run into their own (a local test,
  // Nov 22).
  const leftLabel = () => {
    const field = ["INPUT", "SELECT", "TEXTAREA"].includes(String(element.tagName).toUpperCase());
    const drawnText = () => {
      try {
        return names.shownTextOf(element, 240);
      } catch (_) {
        return "";
      }
    };
    return [
      element.getAttribute("aria-label"), ariaLabelledByText, labels, element.getAttribute("placeholder"),
      element.getAttribute("title"), field ? "" : drawnText(), element.getAttribute("name"),
    ].map((value) => bounded(value, 240)).find(Boolean) || "";
  };
  if (mode === "hidden") return { name: checkedName() };
  if (mode === "name") return { name: checkedName(), label: leftLabel() };
  let shown = true;
  try {
    shown = rule.elementShown(element);
  } catch (_) {
    // A control the rule cannot judge stays listed when it is rendered.
    try {
      shown = element.checkVisibility({ checkVisibilityCSS: true, visibilityProperty: true }) !== false;
    } catch (_) {
      shown = true;
    }
  }
  if (!shown) {
    return { shown: false, name: checkedName() };
  }
  const ownForm =
    "form" in element && element.form
      ? element.form
      : element instanceof HTMLElement
        ? element.closest("form")
        : null;
  // The submission the step through this element makes, as the browser
  // computes it: its own for a submit button (formaction, formmethod,
  // formenctype and formtarget included), the implicit one through the
  // default button for Enter in a field, or the form's own when the step
  // submits nothing. Addresses are absolute, resolved against <base href>.
  let submission = null;
  try {
    submission = forms.submissionOf(element, ownForm instanceof HTMLFormElement ? ownForm : null);
  } catch (_) {
    submission = null;
  }
  const form = submission ? submission.form : ownForm;
  const formAction = bounded(submission ? submission.action : "", 4_096);
  const formMethod = bounded(submission ? submission.method : "", 32);
  const formTarget = bounded(submission ? submission.target : "", 200);
  const formEnctype = bounded(submission ? submission.enctype : "", 64);
  const formText = bounded(form ? form.textContent || "" : "");

  const policyFacts = () => {
    const attribute = (node, name) =>
      node && typeof node.getAttribute === "function" ? node.getAttribute(name) : null;
    const tagOf = (node) =>
      node && typeof node.tagName === "string" ? node.tagName.toUpperCase() : "";
    const roleOf = (node) => bounded(attribute(node, "role"), 64).toLowerCase();
    const textOf = (node, max) =>
      bounded(
        node && typeof node.textContent === "string" ? node.textContent.slice(0, 4_000) : "",
        max,
      );
    const idText = (node, name) =>
      bounded(attribute(node, name))
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 32)
        .map((id) => node.ownerDocument?.getElementById(id)?.textContent || "")
        .join(" ");
    const credentialPattern = new RegExp(sources.credentialContext, "iu");
    const maskedPattern = new RegExp(sources.maskedText, "u");
    const headingSelector = "h1, h2, h3, h4, h5, h6, [role='heading'], legend, caption";
    const dialogSelector = "dialog, [role='dialog'], [role='alertdialog'], [aria-modal='true']";
    const isRow = (node) =>
      ["TR", "LI", "DT", "DD"].includes(tagOf(node)) ||
      ["row", "listitem", "option", "gridcell", "treeitem", "article"].includes(roleOf(node));

    // Enclosing areas, the nearest dialog's label and the nearest row.
    const areas = [];
    let dialogLabel = "";
    let row = isRow(element) ? element : null;
    for (
      let node = element.parentElement, depth = 0;
      node && depth < 64;
      node = node.parentElement, depth += 1
    ) {
      const role = roleOf(node);
      const tag = tagOf(node);
      let area = "";
      if (tag === "DIALOG" || role === "dialog" || role === "alertdialog" || attribute(node, "aria-modal") === "true") {
        area = "dialog";
      } else if (tag === "SEARCH" || role === "search") {
        area = "search";
      } else if (
        /pagination|pager|paginat|seitennavigation/i.test(
          [attribute(node, "aria-label"), attribute(node, "class"), attribute(node, "data-testid")]
            .filter(Boolean)
            .join(" "),
        )
      ) {
        area = "pagination";
      } else if (tag === "NAV" || role === "navigation") {
        area = "nav";
      } else if (["menu", "menubar", "tree", "tablist"].includes(role)) {
        area = role;
      }
      if (area && !areas.includes(area)) areas.push(area);
      if (area === "dialog" && !dialogLabel) {
        const heading = typeof node.querySelector === "function" ? node.querySelector(headingSelector) : null;
        dialogLabel = bounded(
          attribute(node, "aria-label") || idText(node, "aria-labelledby") || (heading ? heading.textContent || "" : ""),
          200,
        );
      }
      if (!row && isRow(node)) row = node;
    }

    // The nearest heading before the element, within six levels of it and not
    // inside a dialog the element is outside of.
    let heading = "";
    const headings = pass?.headings ?? Array.from(document.querySelectorAll(headingSelector));
    if (pass) pass.headings = headings;
    let low = 0;
    let high = headings.length - 1;
    let found = -1;
    while (low <= high) {
      const middle = (low + high) >> 1;
      const candidate = headings[middle];
      // 4 is DOCUMENT_POSITION_FOLLOWING: the element comes after the heading.
      if (candidate === element || (candidate.compareDocumentPosition(element) & 4) !== 0) {
        found = middle;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    let scope = element;
    for (let depth = 0; depth < 6 && scope.parentElement; depth += 1) scope = scope.parentElement;
    for (let index = found, steps = 0; index >= 0 && steps < 25; index -= 1, steps += 1) {
      const candidate = headings[index];
      if (candidate === element) continue;
      if (!scope.contains(candidate)) break;
      const dialog = candidate.closest(dialogSelector);
      if (dialog && !dialog.contains(element)) continue;
      heading = textOf(candidate, 200);
      break;
    }

    // The column header of the element's table cell, or the header row for a
    // row target.
    let header = "";
    if (tagOf(row) === "TR") {
      const table = row.closest("table");
      const headerRow = table
        ? table.tHead?.rows?.[0] ??
          Array.from(table.rows ?? []).find((candidate) => candidate.querySelector("th"))
        : null;
      if (headerRow && headerRow !== row) {
        if (element === row) {
          header = bounded(Array.from(headerRow.cells ?? []).map((cell) => cell.textContent || "").join(" "), 200);
        } else {
          const cell = element.closest("td, th");
          if (cell && cell.parentElement === row && Number.isInteger(cell.cellIndex)) {
            header = textOf(headerRow.cells?.[cell.cellIndex], 200);
          }
        }
      }
    }
    const rowText = row ? textOf(row, 500) : "";

    // A cookie or consent banner around the control: a container whose id,
    // class, label or test id names it, a dialog whose title does, or a
    // small container close by whose text speaks of cookies. With it, a
    // refusal's words go without a prompt and accepting words are refused
    // (the classifier's consent rejection and `step_refused_consent`). The
    // page's body and root are no banner, though a consent plugin may name
    // them after cookies ("cookies-not-set") while it waits for an answer.
    const consentPattern = new RegExp(sources.consentNames, "i");
    let consentContext = consentPattern.test(dialogLabel);
    const pageRoots = [element.ownerDocument?.body, element.ownerDocument?.documentElement];
    for (
      let node = element.parentElement, depth = 0;
      node && !pageRoots.includes(node) && depth < 16 && !consentContext;
      node = node.parentElement, depth += 1
    ) {
      const named = bounded(
        [attribute(node, "id"), attribute(node, "class"), attribute(node, "aria-label"),
          idText(node, "aria-labelledby"), attribute(node, "data-testid")].filter(Boolean).join(" "),
        400,
      );
      if (consentPattern.test(named)) {
        consentContext = true;
      } else if (depth < 6) {
        const raw = typeof node.textContent === "string" ? node.textContent : "";
        consentContext = raw.length <= 1_500 && /\bcookies?\b/i.test(raw);
      }
    }

    // Masked text counts only in the element's row or a small container
    // around it, never a whole card or page.
    const smallMasked = (node) => {
      const raw = node && typeof node.textContent === "string" ? node.textContent : "";
      return raw.length <= 400 && maskedPattern.test(bounded(raw));
    };
    let nearMaskedText = false;
    for (
      let node = element.parentElement, depth = 0;
      node && depth < 3 && !nearMaskedText;
      node = node.parentElement, depth += 1
    ) {
      nearMaskedText = smallMasked(node);
    }
    if (!nearMaskedText && row && row !== element) nearMaskedText = smallMasked(row);

    const iconChild = element.querySelector("svg, i, img, use");
    const iconHint = bounded(
      [
        attribute(element, "class"), attribute(element, "data-icon"), attribute(element, "data-testid"),
        attribute(iconChild, "class"), attribute(iconChild, "aria-label"), attribute(iconChild, "alt"),
        attribute(iconChild, "data-icon"), attribute(iconChild, "href"),
      ].filter(Boolean).join(" "),
      160,
    );
    const link = element.closest("a[href]");
    const expanded = attribute(element, "aria-expanded") ?? attribute(link, "aria-expanded");
    const popup = attribute(element, "aria-haspopup");
    // A control that names the region it shows or hides (aria-controls), or
    // a Bootstrap-style collapse, dropdown or offcanvas toggle, opens part of
    // the page the way an aria-expanded opener does.
    const controlsRegion = bounded(attribute(element, "aria-controls"), 200)
      .split(/\s+/)
      .some((id) => id && Boolean(element.ownerDocument?.getElementById(id)));
    const toggleKind = bounded(
      attribute(element, "data-bs-toggle") || attribute(element, "data-toggle") || "",
      32,
    ).toLowerCase();
    const pageToggle = ["collapse", "dropdown", "offcanvas", "sidebar"].includes(toggleKind);

    const controls = form ? Array.from(form.elements || []) : [];
    const isSubmit = (control) =>
      control.form === form &&
      ((control instanceof HTMLButtonElement && control.type === "submit") ||
        (control instanceof HTMLInputElement && ["submit", "image"].includes(control.type)));
    const submitLabel = (control) =>
      bounded(control.getAttribute("aria-label") || control.textContent || control.getAttribute("value") || "", 80);
    const submit = controls.find(isSubmit) ?? null;
    const editableTypes = ["", "text", "search", "email", "url", "tel", "number", "password", "date", "time", "datetime-local", "month", "week"];
    const isPassword = (control) =>
      control instanceof HTMLInputElement && String(control.type || "").toLowerCase() === "password";
    const firstPassword = controls.findIndex(isPassword);
    const identifier = firstPassword > 0
      ? controls.slice(0, firstPassword).reverse().find((control) =>
        control instanceof HTMLInputElement && ["", "text", "email", "tel"].includes(String(control.type || "").toLowerCase()))
      : null;
    const formPasswordCount = controls.filter(isPassword).length;
    // A field's shape, for its one-time-code mark (actionPolicy's
    // isOneTimeCodeField): its maxlength and size, its pattern, whether it
    // opens a list as a person types (a combobox, aria-autocomplete list or
    // both, a datalist, or a list it names: one with a list's role or
    // options, never a plain list of hints), whether another field of its
    // form is a sign-in's, and, for a field the mark marks, whether it is the
    // only field a person types into in its form or, in no form, on the page
    // (among those in no form, open shadow roots too). Null for any other
    // control.
    let fieldShape = null;
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
      const number = (name) => {
        const raw = bounded(attribute(element, name), 16);
        return /^\d+$/.test(raw) ? Number(raw) : null;
      };
      const namesList = (node) => ["aria-controls", "aria-owns"].some((name) =>
        bounded(attribute(node, name), 400).split(/\s+/).filter(Boolean).slice(0, 16).some((id) => {
          const named = node.ownerDocument?.getElementById(id);
          return Boolean(named) && (["listbox", "grid", "tree", "menu"].includes(roleOf(named)) ||
            tagOf(named) === "DATALIST" || Boolean(named.querySelector("[role=option]")));
        }));
      const combobox = element.closest("[role=combobox]");
      const signInMark = /(?:^|\s)(?:username|webauthn|current-password|new-password)(?:\s|$)/i;
      // A field a person sees and types text into: not one turned off, read
      // only, hidden, see-through, a dot, or placed off the page's edge.
      const drawn = (control) => {
        if (typeof control.getBoundingClientRect !== "function") return true;
        const box = control.getBoundingClientRect();
        const view = control.ownerDocument?.defaultView;
        if (!(box.width > 1 && box.height > 1 &&
          box.right + (view?.scrollX || 0) > 0 && box.bottom + (view?.scrollY || 0) > 0)) return false;
        return typeof control.checkVisibility !== "function" ||
          control.checkVisibility({ opacityProperty: true, visibilityProperty: true });
      };
      const typesText = (control) =>
        (control instanceof HTMLTextAreaElement || (control instanceof HTMLInputElement &&
          ["text", "search", "email", "url", "tel", "number"].includes(String(control.type || "").toLowerCase()))) &&
        control.disabled !== true && control.readOnly !== true && drawn(control);
      const alone = () => {
        if (form) return !controls.some((control) => control !== element && control.form === form && typesText(control));
        const roots = [element.ownerDocument];
        for (let seen = 0; roots.length;) {
          for (const node of roots.pop().querySelectorAll("*")) {
            seen += 1;
            // A page too large to look through keeps the mark as the sign.
            if (seen > 20_000) return true;
            if (node !== element && !node.form && typesText(node)) return false;
            if (node.shadowRoot) roots.push(node.shadowRoot);
          }
        }
        return true;
      };
      fieldShape = {
        maxLength: number("maxlength"),
        size: number("size"),
        pattern: bounded(attribute(element, "pattern"), 200),
        opensList: Boolean(combobox) ||
          ["list", "both"].includes(bounded(attribute(element, "aria-autocomplete"), 16).toLowerCase()) ||
          (element instanceof HTMLInputElement && element.list instanceof HTMLDataListElement) ||
          namesList(element) || (combobox ? namesList(combobox) : false),
        formSignIn: controls.some((control) => control !== element && control.form === form &&
          (isPassword(control) || signInMark.test(bounded(attribute(control, "autocomplete"), 200)))),
        alone: /(?:^|\s)one-time-code(?:\s|$)/i.test(bounded(attribute(element, "autocomplete"), 200)) ? alone() : false,
      };
    }
    return {
      href: link instanceof HTMLAnchorElement ? bounded(link.href, 4_096) : "",
      linkSelf: link instanceof HTMLAnchorElement && link === element,
      download: link instanceof HTMLAnchorElement && link.getAttribute("download") !== null,
      formActionUrl: formAction,
      formNewWindow: submission ? submission.newWindow === true : false,
      formSubmission: submission ? submission.via : null,
      formSubmits: submission ? submission.submits === true : false,
      formName: form
        ? bounded(
          (submit ? submitLabel(submit) : "") ||
            attribute(form, "aria-label") || idText(form, "aria-labelledby") ||
            attribute(form, "title") || attribute(form, "name") || "this form",
          200,
        )
        : "",
      formSubmitLabels: bounded(controls.filter(isSubmit).map(submitLabel).filter(Boolean).join(" | "), 200),
      formHasPassword: formPasswordCount > 0,
      formPasswordCount,
      formFieldCount: controls.filter((control) =>
        control.form === form && (
          (control instanceof HTMLInputElement && editableTypes.includes(String(control.type || "").toLowerCase())) ||
          control instanceof HTMLTextAreaElement ||
          String(control.tagName || "").toUpperCase() === "SELECT"
        )).length,
      signInIdentifier: Boolean(identifier) && identifier === element,
      contentEditable: element.isContentEditable === true,
      areas: areas.join(" "),
      menuOpener: expanded !== null || (popup !== null && popup !== "false") || controlsRegion || pageToggle,
      credentialContext: credentialPattern.test([dialogLabel, heading, header, rowText].join(" ")),
      consentContext,
      row: Boolean(row),
      nearMaskedText,
      iconHint,
      fieldShape,
    };
  };
  let policy = null;
  try {
    policy = policyFacts();
  } catch (_) {
    // Missing facts make every step ask.
    policy = null;
  }

  // Hints for naming a control the page left unnamed (an avatar or icon
  // button), so a prompt reads "profile picture button in the top right"
  // rather than an index: attributes, image text and geometry, and page text
  // only right beside it or at the start of its row or card. Never a field
  // value.
  let nameHints = null;
  try {
    const read = (node, name) =>
      node && typeof node.getAttribute === "function" ? node.getAttribute(name) : null;
    const image = element.querySelector(
      "img[alt], [role='img'][aria-label], svg title, svg[aria-label], i[aria-label], i[title], span[aria-hidden='true'][title]",
    );
    const imageTag = image && typeof image.tagName === "string" ? image.tagName.toLowerCase() : "";
    const imageText = !image
      ? ""
      : imageTag === "img"
        ? read(image, "alt")
        : imageTag === "title"
          ? image.textContent
          : read(image, "aria-label") || read(image, "title");
    // The label or title of any other element inside the control: it only
    // names an unnamed control and never feeds the step's category, so a
    // page cannot turn a button into a menu toggle through a child's label.
    const inner = element.querySelector("[aria-label], [title]");
    const innerName = inner ? read(inner, "aria-label") || read(inner, "title") : "";
    const describedBy = bounded(read(element, "aria-describedby"))
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 8)
      .map((id) => element.ownerDocument?.getElementById(id)?.textContent || "")
      .join(" ");
    const view = element.ownerDocument?.defaultView;
    const rect = element.getBoundingClientRect();
    const width = view?.innerWidth || 0;
    const height = view?.innerHeight || 0;
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    let position = "";
    if (width > 0 && height > 0 && x >= 0 && x <= width && y >= 0 && y <= height) {
      const row = y < height / 4 ? "top" : y > (3 * height) / 4 ? "bottom" : "";
      const column = x < width / 3 ? "left" : x > (2 * width) / 3 ? "right" : "";
      position = [row, column].filter(Boolean).join(" ") || "middle";
    }
    // The name an image button or an input button carries in its own
    // attributes: its alt text, or its value (the browser's own "Submit" or
    // "Reset" without one).
    const tag = typeof element.tagName === "string" ? element.tagName.toUpperCase() : "";
    const type = tag === "INPUT" ? String(element.type || "").toLowerCase() : "";
    const ownName =
      tag === "IMG" || tag === "AREA" || type === "image"
        ? read(element, "alt")
        : ["submit", "reset", "button"].includes(type)
          ? read(element, "value") ?? (type === "submit" ? "Submit" : type === "reset" ? "Reset" : "")
          : "";
    // An svg sprite's symbol (`<use href="#icon-search">`) names its icon.
    const sprite = element.querySelector("use");
    // The text beside it is read only for a control with no name of its own.
    let nearby = "";
    const ownText = (() => {
      if (element instanceof HTMLTextAreaElement) return "";
      try {
        return names.shownTextOf(element, 80);
      } catch (_) {
        return "";
      }
    })();
    if (
      !ownText && !ownName && !imageText && !innerName &&
      !read(element, "aria-label") && !read(element, "aria-labelledby") && !read(element, "title") &&
      !read(element, "placeholder") && !(element.labels && element.labels.length)
    ) {
      try {
        nearby = names.nearbyTextOf(element);
      } catch (_) {
        nearby = "";
      }
    }
    // The first words of its row or card, for a control with no words of its
    // own: none, or only marks ("+", "−"). A ticket shop's reading listed its
    // rows' buttons as "unnamed button", none told apart, and the turn could
    // neither highlight nor name the one for a ticket. They only tell it
    // apart where it is shown (describeElement's displayLabel), and never on
    // a withheld page (WITHHELD_DOCUMENT_KEY): they are the page's text,
    // which such a page does not show.
    let row = "";
    const worded = (value) => /[\p{L}\p{N}]/u.test(String(value || ""));
    const labelWords = element.labels && element.labels.length
      ? Array.from(element.labels, (label) => label.textContent || "").join(" ")
      : "";
    const withheld = (() => {
      try {
        const doc = element.ownerDocument;
        return Object.getOwnPropertyDescriptor(doc, Symbol.for(String(sources && sources.withheldKey))) !== undefined ||
          !Object.isExtensible(doc);
      } catch (_) {
        return true;
      }
    })();
    // With no row's words, the heading of its card names it ("button in
    // “Entree museum”"): a guided ticket page's reading listed its product
    // cards' controls as "unnamed button"s, as a button whose words sit
    // across a shadow root from them reads, and the turn pressed the basket's
    // button for a card's.
    let card = "";
    if (
      !withheld &&
      ![ownText, ownName, read(element, "aria-label"), read(element, "title"), read(element, "placeholder"), labelWords]
        .some(worded) && !read(element, "aria-labelledby")
    ) {
      try {
        row = names.rowTextOf(element);
      } catch (_) {
        row = "";
      }
      if (!row) {
        try {
          card = names.cardHeadingOf(element, 60, pass?.cards);
        } catch (_) {
          card = "";
        }
      }
    }
    nameHints = {
      tooltip: bounded(
        read(element, "data-bs-original-title") || read(element, "data-original-title") ||
          read(element, "data-tippy-content") || read(element, "data-tooltip") ||
          read(element, "data-tip") || read(element, "aria-description") || "",
        120,
      ),
      describedBy: bounded(describedBy, 120),
      image: bounded(imageText || "", 120),
      innerName: bounded(innerName || "", 120),
      ownName: bounded(ownName || "", 120),
      sprite: bounded(read(sprite, "href") || read(sprite, "xlink:href") || "", 160),
      nearby: bounded(nearby, 40),
      row: bounded(row, 40),
      card: bounded(card, 60),
      hasImage:
        Boolean(element.querySelector("img, picture, [role='img']")) ||
        /url\(/.test(view?.getComputedStyle(element).backgroundImage || ""),
      position,
    };
  } catch (_) {
    nameHints = null;
  }

  // Whether a toggle is open, and the part of the page the control sits in,
  // for reading the page; neither feeds the step policy.
  let expanded = null;
  let area = "";
  try {
    const state = bounded(element.getAttribute("aria-expanded"), 16).toLowerCase();
    if (state === "true" || state === "false") {
      expanded = state === "true";
    } else if (element.tagName === "SUMMARY" && element.parentElement?.tagName === "DETAILS") {
      expanded = element.parentElement.open === true;
    }
    const sectioned = (node) =>
      Boolean(node.parentElement?.closest(
        "article, aside, main, nav, section, [role='article'], [role='complementary'], [role='main'], [role='navigation'], [role='region']",
      ));
    for (
      let node = rule.flatParent(element), depth = 0;
      rule.isElement(node) && depth < 64 && !area;
      node = rule.flatParent(node), depth += 1
    ) {
      const tag = node.tagName;
      const role = bounded(node.getAttribute("role"), 64).toLowerCase();
      if (tag === "MAIN" || role === "main") break;
      if (tag === "DIALOG" || role === "dialog" || role === "alertdialog" || node.getAttribute("aria-modal") === "true") {
        area = "dialog";
      } else if (role === "menu" || role === "menubar") {
        area = "menu";
      } else if (role === "tablist") {
        area = "tabs";
      } else if (tag === "NAV" || role === "navigation") {
        area = "nav";
      } else if (tag === "SEARCH" || role === "search") {
        area = "search";
      } else if (role === "banner" || (tag === "HEADER" && !sectioned(node))) {
        area = "header";
      } else if (role === "contentinfo" || (tag === "FOOTER" && !sectioned(node))) {
        area = "footer";
      } else if (tag === "ASIDE" || role === "complementary") {
        area = "aside";
      }
    }
  } catch (_) {
    expanded = null;
    area = "";
  }

  // Whether the page turned the control off (disabled, in a disabled
  // fieldset, or aria-disabled), and whether it is the one of its group the
  // page shows chosen: a box, radio button, switch or pressed toggle that is
  // on (`checked`), or a tab, option or day marked selected (`selected`).
  // Only these yes or no answers leave the page, never a field's value. In the
  // list a field opens as a person types (a combobox's suggestions), the one
  // marked selected is only the one the keys reach, not what the field holds,
  // so it says nothing.
  let disabled = false;
  let checked = false;
  let selected = false;
  try {
    const flag = (name) => bounded(element.getAttribute(name), 16).toLowerCase() === "true";
    disabled = element.matches(":disabled") || flag("aria-disabled");
    checked = element instanceof HTMLInputElement && (element.type === "checkbox" || element.type === "radio")
      ? element.checked === true
      : flag("aria-checked") || flag("aria-pressed");
    const suggestion = () => {
      const list = element.closest("[role=listbox], [role=tree], [role=grid]");
      if (!list) return false;
      if (list.closest("[role=combobox]")) return true;
      if (!list.id) return false;
      return Array.from(element.ownerDocument.querySelectorAll(
        "[role=combobox][aria-controls], [role=combobox][aria-owns], input[aria-controls], input[aria-owns], [aria-autocomplete][aria-controls], [aria-autocomplete][aria-owns]",
      ))
        .slice(0, 200)
        .some((field) => `${field.getAttribute("aria-controls") || ""} ${field.getAttribute("aria-owns") || ""}`
          .split(/\s+/)
          .includes(list.id));
    };
    selected = flag("aria-selected") && !suggestion();
  } catch (_) {
    disabled = false;
    checked = false;
    selected = false;
  }

  // How many options a select's open list offers, counted as `choose` reads
  // them (selectOptionsInPage, by rule.optionOffered): an option the page
  // hides, alone or in a group, is left out. Only the number leaves the page
  // here; the options' names are page text, which `choose` lists when a name
  // misses.
  let optionCount = null;
  try {
    if (element instanceof HTMLSelectElement) {
      optionCount = Array.from(element.options)
        .slice(0, 10_000)
        .filter((option) => rule.optionOffered(option)).length;
    }
  } catch (_) {
    optionCount = null;
  }

  // Where the control is drawn, read in this same moment, so a reading lists
  // the controls one moment of the page shows: a carousel that turns between
  // two looks at the page drops no slide, and shifts no index after it.
  let rect = null;
  try {
    if (element.getClientRects().length) {
      const drawn = element.getBoundingClientRect();
      rect = { x: drawn.left, y: drawn.top, width: drawn.width, height: drawn.height };
    }
  } catch (_) {
    rect = null;
  }

  return {
    shown: true,
    expanded,
    area,
    optionCount,
    disabled,
    checked,
    selected,
    rect,
    tag: bounded(element.tagName.toLowerCase(), 64),
    role: bounded(element.getAttribute("role"), 128),
    idAttribute: bounded(element.getAttribute("id")),
    ariaLabel: bounded(element.getAttribute("aria-label")),
    ariaLabelledBy,
    ariaLabelledByText,
    placeholder: bounded(element.getAttribute("placeholder")),
    nameAttribute: bounded(element.getAttribute("name")),
    titleAttribute: bounded(element.getAttribute("title")),
    valueAttribute: bounded(element.getAttribute("value")),
    href: element instanceof HTMLAnchorElement ? bounded(element.href, 4_096) : "",
    inputType:
      element instanceof HTMLInputElement || element instanceof HTMLButtonElement
        ? bounded(element.type, 64)
        : "",
    autocomplete: bounded(element.getAttribute("autocomplete"), 512),
    inputMode: bounded(element.getAttribute("inputmode"), 64),
    formAction,
    formMethod,
    formTarget,
    formEnctype,
    formActionText: form
      ? `form ${formMethod} ${formAction} ${formText}`.slice(0, 2_000)
      : "",
    labels,
    // A text area's text is what it holds, a value, never its name.
    text: element instanceof HTMLTextAreaElement ? "" : bounded([element.textContent || "", slottedWords()].join(" ")),
    // The text the control draws: what textContent holds, less scripts,
    // styles, an svg's metadata, title and defs, and hidden parts.
    shownText: (() => {
      if (element instanceof HTMLTextAreaElement) return "";
      try {
        return bounded(names.shownTextOf(element));
      } catch (_) {
        return bounded(element.textContent || "");
      }
    })(),
    policy,
    nameHints,
  };
}

// Bounds and types the page's naming hints; anything malformed is empty.
const NAME_POSITIONS = new Set([
  "top left", "top right", "bottom left", "bottom right", "top", "bottom", "left", "right", "middle",
]);
function nameHintsOf(raw) {
  const valid = raw && typeof raw === "object" && !Array.isArray(raw);
  const text = (value, max) => (valid && typeof value === "string" ? value.slice(0, max) : "");
  return {
    tooltip: text(raw?.tooltip, 120),
    describedBy: text(raw?.describedBy, 120),
    image: text(raw?.image, 120),
    innerName: text(raw?.innerName, 120),
    ownName: text(raw?.ownName, 120),
    sprite: text(raw?.sprite, 160),
    nearby: text(raw?.nearby, 40),
    row: text(raw?.row, 40),
    card: text(raw?.card, 60),
    hasImage: valid && raw.hasImage === true,
    position: valid && NAME_POSITIONS.has(raw.position) ? raw.position : "",
  };
}

// The hints that name a control, without the ones that change while a
// person hovers (described-by tooltips), the layout moves (position) or the
// page around it updates (the text beside it or in its row), so fingerprints
// stay stable across an approval.
function stableNameHints(description) {
  const hints = description.nameHints || nameHintsOf(null);
  return {
    tooltip: hints.tooltip, image: hints.image, innerName: hints.innerName, ownName: hints.ownName,
    sprite: hints.sprite, hasImage: hints.hasImage,
  };
}

// Page functions run inside the page: Playwright sends their source, so they
// cannot use anything from this file's scope. The ones that judge what a
// person can see get the rule's source joined in front, so controls, text and
// a list's options are judged by one copy of it. Only this file's own
// functions are joined.
function withShownRule(pageFunction) {
  return new Function("...args", `return (${pageFunction})((${shownRuleInPage})(), ...args);`);
}
// The describer also gets the form submission rules (formSubmission.js),
// joined in the same way.
const DESCRIBE_IN_PAGE = new Function(
  "...args",
  `return (${describeInPage})((${shownRuleInPage})(), (${formSubmission.formSubmissionRulesInPage})(), (${actionPolicy.controlNameRulesInPage})(), ...args);`,
);
// Runs inside the page (DESCRIBE_ALL_IN_PAGE). Which of the page's controls
// the list holds, judged for all of them first: every one a person can see,
// up to `request.limit`. When more are shown, the options of the list the
// focused field opened as a person typed (fieldListRulesInPage) are kept
// first, so a type step names them and a click takes them on a page with more
// controls than a reading holds; then those scrolled past, above the view,
// are left out, and then those the page turned off, so scrolling down a long
// page reaches every control on it and a page full of taken seats still
// lists the free ones; past the limit the rest are left out in page order.
// Neither depends on how many controls lie below the view. Each control the
// list holds is described on its own (`describe`, DESCRIBE_IN_PAGE); every
// other one in a snapshot is reported with its name for the secret-screen
// check as `shown: false` or, shown and left out, `left: true`. One that
// cannot be described is null.
function listInPage(rule, rules, describe, request) {
  const elements = request.elements;
  // Playwright serializes even an empty attribute as a named property for
  // every control. Only omit exact defaults on complete descriptions. Keep
  // missing policy, field shapes and the names of omitted controls intact.
  const omitDefaults = (record, defaults) => {
    if (!record) return;
    for (let i = 0; i < defaults.length; i += 1) {
      const key = defaults[i][0];
      if (record[key] === defaults[i][1]) delete record[key];
    }
  };
  // Snapshots need even hidden names for masking. When every control
  // fits, describe checks visibility and ranking would read layout twice.
  // Target checks still filter hidden nodes before reading their names.
  const glances = request.omitted && elements.length <= request.limit ? [] : elements.map((element) => {
    let shown = true;
    try {
      shown = rule.elementShown(element);
    } catch (_) {
      try {
        shown = element.checkVisibility({ checkVisibilityCSS: true, visibilityProperty: true }) !== false;
      } catch (_) {
        shown = true;
      }
    }
    if (!shown) return { shown };
    let above = false;
    let off = false;
    try {
      above = element.getBoundingClientRect().bottom <= 0;
      off = element.matches(":disabled") ||
        String(element.getAttribute("aria-disabled") || "").trim().toLowerCase() === "true";
    } catch (_) {
      above = false;
      off = false;
    }
    return { shown, above, off };
  });
  let kept = glances.flatMap((glance, ordinal) => (glance.shown ? [ordinal] : []));
  if (kept.length > request.limit) {
    let first = [];
    try {
      const field = rules.focusedField(document);
      const rows = field ? rules.listOf(field).rows : [];
      const stands = new Set(rules.standIns(rows, kept.map((ordinal) => elements[ordinal]), [field]).values());
      first = kept.filter((ordinal) => stands.has(elements[ordinal]));
    } catch (_) {
      first = [];
    }
    let rest = kept.filter((ordinal) => !first.includes(ordinal));
    const room = Math.max(request.limit - first.length, 0);
    if (rest.length > room) rest = rest.filter((ordinal) => !glances[ordinal].above);
    if (rest.length > room) rest = rest.filter((ordinal) => !glances[ordinal].off);
    kept = [...first.slice(0, request.limit), ...rest.slice(0, room)].sort((a, b) => a - b);
  }
  const listed = glances.length ? new Set(kept.slice(0, request.limit)) : null;
  // Reuse the heading index and card headings for this synchronous list only.
  const pass = { cards: new Map(), headings: null };
  // What a reading says of the controls it leaves out (leftOutOf): whether
  // one is a form field, and whether it sits in the page's menu, header or
  // footer, as it says of the ones it lists.
  const fieldKind = (element) => {
    try {
      const tag = String(element.tagName).toUpperCase();
      if (tag === "TEXTAREA" || tag === "SELECT") return true;
      if (tag === "INPUT") return !["button", "submit", "reset", "image"].includes(String(element.type).toLowerCase());
      return ["combobox", "searchbox", "textbox", "spinbutton"].includes(
        String(element.getAttribute("role") || "").trim().toLowerCase(),
      );
    } catch (_) {
      return false;
    }
  };
  const framedIn = (element) => {
    try {
      return rule.framed(element);
    } catch (_) {
      return false;
    }
  };
  const whyHidden = (element) => {
    try {
      return rule.hiddenWhy(element);
    } catch (_) {
      return "";
    }
  };
  return elements.map((element, ordinal) => {
    try {
      if (!listed || listed.has(ordinal)) {
        const described = describe(element, request.sources, undefined, pass);
        if (described && typeof described === "object") {
          described.framed = framedIn(element);
          if (described.shown === true) {
            omitDefaults(described, request.defaults.attributes);
            omitDefaults(described.policy, request.defaults.policy);
            omitDefaults(described.nameHints, request.defaults.hints);
          }
          if (described.shown === false) {
            described.field = fieldKind(element);
            described.why = whyHidden(element);
          }
        }
        return described;
      }
      // Target checks consume only listed controls. Snapshots still check
      // every omitted name for secrets, including the ones never displayed.
      if (!request.omitted) return null;
      const field = fieldKind(element);
      if (glances[ordinal].shown) {
        const { name, label } = describe(element, request.sources, "name");
        return { shown: true, left: true, name, label, field };
      }
      const { name } = describe(element, request.sources, "hidden");
      return { shown: false, name, field, framed: framedIn(element), why: whyHidden(element) };
    } catch (_) {
      return null;
    }
  });
}
// The describer for every control of a page in one call: its source (over 50
// KB with the rules it carries) is sent and compiled once per read of the
// page, not once per control. Build the form and name helpers once within
// this synchronous read, inside the per-control error boundary. Keep each
// control's visibility caches local and every later read independent.
const DESCRIBE_ALL_IN_PAGE = new Function(
  "request", "selection",
  `const rules = (${fieldListRulesInPage})();
  if (selection) {
    // Focused fields can contribute additional rows. Custom elements can
    // expose labels and form ownership through main-world getters.
    if (rules.focusedField(document)) return null;
    const elements = request.slice(0, selection.judged);
    if (elements.some((node) => node.localName.includes("-") || node.hasAttribute("is"))) return null;
    request = { ...selection, elements };
  }
  const makeRule = ${shownRuleInPage};
  const describeControl = ${describeInPage};
  let forms, names;
  const describe = (element, sources, mode, pass) => describeControl(
    mode ? null : makeRule(),
    forms ??= (${formSubmission.formSubmissionRulesInPage})(),
    names ??= (${actionPolicy.controlNameRulesInPage})(),
    element, sources, mode, pass,
  );
  const entries = (${listInPage})(makeRule(), rules, describe, request);
  // Only the isolated world has a trusted JSON implementation. Its records
  // contain plain data, so avoid Playwright's per-property wire encoding.
  return selection ? JSON.stringify(entries) : entries;`,
);
// Runs inside the page, joined in front of the page functions that name a
// part of it (a click's cover, clickLandingInPage; what covers a page's main
// part, mainPartInPage), so it must not use anything from this file's scope.
// What `hit` is, for the browser's words: the tag, role and label of the
// nearest element around it that has a role, a label or is a control, else
// its own. Its label is what the page gives it as one (aria-label,
// aria-labelledby, title, alt); one with no role, or one that says it has
// none, and no label is named by its first words a person sees.
function partNameInPage(doc, hit, selector) {
  const roots = [doc.body, doc.documentElement];
  const up = (node) => node.assignedSlot || node.parentElement || (node.parentNode && node.parentNode.host) || null;
  let cover = hit;
  for (let node = hit, depth = 0; node && node.nodeType === 1 && !roots.includes(node) && depth < 8; node = up(node), depth += 1) {
    if (node.getAttribute("role") || node.matches(selector) ||
      ["aria-label", "aria-labelledby", "title", "alt"].some((name) => node.getAttribute(name))) {
      cover = node;
      break;
    }
  }
  const squeeze = (value) => String(value || "").replace(/\s+/g, " ").trim().slice(0, 120);
  const labelledText = String(cover.getAttribute("aria-labelledby") || "")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 8)
    .map((id) => (doc.getElementById(id) && doc.getElementById(id).textContent) || "")
    .join(" ");
  const coverRole = squeeze(cover.getAttribute("role")).split(" ")[0];
  const coverLabel = [
    cover.getAttribute("aria-label"),
    labelledText,
    cover.getAttribute("title"),
    cover.getAttribute("alt"),
  ].map(squeeze).find(Boolean) || "";
  const FIRST_WORDS = 8;
  const unseenTags = ["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "TEXTAREA"];
  const seen = (parent) => {
    for (let node = parent, depth = 0; node && node.nodeType === 1 && depth < 512; node = up(node), depth += 1) {
      if (unseenTags.includes(String(node.tagName).toUpperCase()) ||
        String(node.getAttribute("aria-hidden") || "").trim().toLowerCase() === "true" || node.hasAttribute("inert")) {
        return false;
      }
    }
    return typeof parent.checkVisibility !== "function" ||
      parent.checkVisibility({ checkOpacity: true, opacityProperty: true, checkVisibilityCSS: true, visibilityProperty: true });
  };
  const firstWords = () => {
    const words = [];
    const walker = doc.createTreeWalker(cover, 4);
    for (let node = walker.nextNode(), count = 0; node && words.length <= FIRST_WORDS && count < 400; node = walker.nextNode(), count += 1) {
      if (node.parentElement && seen(node.parentElement)) words.push(...String(node.nodeValue || "").split(/\s+/).filter(Boolean));
    }
    return words.length > FIRST_WORDS ? `${words.slice(0, FIRST_WORDS).join(" ")}\u2026` : words.join(" ");
  };
  const roleless = !coverRole || coverRole === "presentation" || coverRole === "none";
  const coverName = roots.includes(cover) ? "" : coverLabel || (roleless ? squeeze(firstWords()) : "");
  return { tag: String(cover.tagName || "").toLowerCase(), role: coverRole, name: coverName };
}
// Runs inside the page through Playwright, with the shown rule and
// partNameInPage joined in front (CLICK_LANDING_IN_PAGE), so it must not use
// anything from this file's scope. Where a click on `element` lands:
// Playwright clicks the middle of its first part in view, and what is drawn
// there takes the click.
// `other` is true when that is inside another control within this one (a
// form's button in a section, an item of a list or menu it holds), or inside
// a frame within it, which a reading never reads: the click would act on
// something the step was not judged for. `covered` is true when it is
// something outside the control (a notice, a dialog, a pinned bar), which
// the click would go to instead; its own label is the control's. `own` says
// that what is there is the menu, header or footer the control itself sits
// in, or a box of it around the control (the page gives the control no
// pointer there, or lays that part's own backdrop over it): nothing else
// covers it. `consent`
// says that cover is a cookie or consent notice: a container whose id, class,
// label or title names it (`request.consent`, the describer's words), or a
// small one close by whose text speaks of cookies. `cover` names what is
// there: the tag, role and label of the nearest element around the point that
// has a role, a label or is a control (a picker's dialog, not one of its days;
// a carousel's link), else of the element there. Its label is what the page
// gives it as one (aria-label, aria-labelledby, title, alt). One with no role
// (or one that says it has none: "presentation", "none") and no label is
// named by its first words a person sees instead (a bare `<ol>` read as no
// name at all): never text in a style sheet, a script or a part hidden from
// people, which no reading shows either (partNameInPage).
function clickLandingInPage(rule, nameOf, element, request) {
  const view = element.ownerDocument.defaultView;
  let point = null;
  for (const rect of Array.from(element.getClientRects())) {
    const left = Math.max(rect.left, 0);
    const top = Math.max(rect.top, 0);
    const right = Math.min(rect.right, view.innerWidth);
    const bottom = Math.min(rect.bottom, view.innerHeight);
    if (right > left && bottom > top && (right - left) * (bottom - top) > 0.99) {
      point = { x: (left + right) / 2, y: (top + bottom) / 2 };
      break;
    }
  }
  if (!point) return { other: false };
  const doc = element.ownerDocument;
  let hit = doc.elementFromPoint(point.x, point.y);
  for (let depth = 0; hit && hit.shadowRoot && depth < 32; depth += 1) {
    const inner = hit.shadowRoot.elementFromPoint(point.x, point.y);
    if (!inner || inner === hit) break;
    hit = inner;
  }
  if (!hit) return { other: false };
  const up = (node) => node.assignedSlot || node.parentElement || (node.parentNode && node.parentNode.host) || null;
  // Whether a press that starts at `from` reaches the control, and whether
  // it passes another control, a frame or another control's label inside it
  // on the way (`other`); null when it never reaches the control.
  const reaches = (from) => {
    let inside = false;
    for (let node = from, depth = 0; node && node.nodeType === 1 && depth < 512; node = up(node), depth += 1) {
      if (node === element) return { other: inside };
      const tag = String(node.tagName).toUpperCase();
      if (tag === "LABEL" && node.control === element) return { other: false };
      if (node.matches(request.selector) || ["IFRAME", "FRAME", "OBJECT", "EMBED"].includes(tag) || (tag === "LABEL" && node.control)) {
        inside = true;
      }
    }
    return null;
  };
  // A point over words a web component slots into the control (a button
  // drawn in the component's shadow root around the component's own text)
  // hits the component, the words' own element, and the press reaches the
  // control through the slot that draws them: a ticket card's "Tickets"
  // button read as covered by its own component. That way in is judged as
  // any other: a card that is a control around a button whose words are
  // slotted would take the press on that button, which the step was not
  // judged for.
  if (hit.shadowRoot && element.getRootNode() !== doc && typeof doc.caretRangeFromPoint === "function") {
    const range = doc.caretRangeFromPoint(point.x, point.y);
    const text = range && range.startContainer && range.startContainer.nodeType === 3 ? range.startContainer : null;
    const slotted = text && text.parentNode === hit ? reaches(text.assignedSlot) : null;
    if (slotted) return slotted;
  }
  const landed = reaches(hit);
  if (landed) return landed;
  const names = new RegExp(request.consent, "i");
  const roots = [doc.body, doc.documentElement];
  let consent = false;
  for (let node = hit, depth = 0; node && node.nodeType === 1 && !roots.includes(node) && depth < 16 && !consent; node = up(node), depth += 1) {
    const named = ["id", "class", "aria-label", "data-testid", "title", "name"]
      .map((name) => node.getAttribute(name) || "")
      .join(" ")
      .slice(0, 400);
    const labelledBy = String(node.getAttribute("aria-labelledby") || "")
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 8)
      .map((id) => (doc.getElementById(id) && doc.getElementById(id).textContent) || "")
      .join(" ")
      .slice(0, 400);
    const text = depth < 6 && typeof node.textContent === "string" ? node.textContent : "";
    consent = names.test(named) || names.test(labelledBy) || (text.length <= 1_500 && /\bcookies?\b/i.test(text));
  }
  // The part the control sits in takes the click itself only where that part
  // is the page's menu, header or footer around the control, or a box inside
  // it (rule.framed): never the page's body or root, nor a box that holds the
  // page's main part, which a page-wide dim behind an open dialog is drawn on.
  // Taken for the control's own part, a link under such a dim opened its
  // address past the dialog (a local test, Nov 22).
  let own = false;
  if (!roots.includes(hit) && rule.framed(hit) && !hit.querySelector("main, [role='main']")) {
    for (let node = up(element), depth = 0; node && depth < 512 && !own; node = up(node), depth += 1) own = node === hit;
  }
  return { other: false, covered: true, own, consent, cover: nameOf(doc, hit, request.selector) };
}
const CLICK_LANDING_IN_PAGE = new Function(
  "...args",
  `return (${clickLandingInPage})((${shownRuleInPage})(), (${partNameInPage}), ...args);`,
);
// Runs inside the page, with the shown rule and partNameInPage joined in
// front (MAIN_PART_IN_PAGE), so it must not use anything from this file's
// scope. What a page shows in its main part (its main landmark, else all of it
// outside its menu, header and footer), asked only of a reading that lists no
// control outside those (notDrawnOf): whether a person sees anything in that
// part (`shows`: text, a picture, a frame or a canvas, judged as the reading's
// text is; true too when the page is too large to say), so a chat button or a
// notice the page lays beside an empty main part is none of it; what
// is laid over the middle of the main part (`cover`, named as a click's cover
// is), the box that hides it or the first control it holds (`hider`: its tag
// and role, never its label, which no person sees, and how it is hidden),
// and how many form fields the page hides in it (`fields`).
function mainPartInPage(rule, nameOf, request) {
  const doc = document;
  if (!doc.body) return null;
  const view = doc.defaultView;
  const up = rule.flatParent;
  const skipped = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "TEXTAREA", "INPUT", "SELECT"]);
  const pictures = new Set(["IMG", "SVG", "VIDEO", "CANVAS", "IFRAME", "FRAME", "OBJECT", "EMBED"]);
  const range = doc.createRange();
  let budget = 20_000;
  let shows = false;
  const shownText = (node) => {
    const parent = up(node);
    if (!rule.isElement(parent) || !/\S/.test(node.nodeValue || "")) return false;
    if (rule.styleOf(parent).visibility !== "visible" || !rule.textRendered(parent)) return false;
    range.selectNodeContents(node);
    return rule.reachable(range.getBoundingClientRect(), parent, "static", doc);
  };
  const walk = (node, inMain, depth) => {
    if (shows || depth > 512) return;
    budget -= 1;
    if (budget <= 0) {
      shows = true;
      return;
    }
    if (node.nodeType === 3) {
      shows = shownText(node);
      return;
    }
    if (!rule.isElement(node)) return;
    const tag = String(node.tagName).toUpperCase();
    if (skipped.has(tag)) return;
    if (pictures.has(tag)) {
      const rect = node.getBoundingClientRect();
      shows = rect.width >= 40 && rect.height >= 40 && rule.elementShown(node);
      return;
    }
    const main = inMain || rule.mainLandmark(node);
    if (!main && rule.frameLandmark(node)) return;
    const style = rule.styleOf(node);
    if (style.display === "none" || rule.hiddenFromPeople(node) || Number.parseFloat(style.opacity) === 0 ||
      style.contentVisibility === "hidden") {
      return;
    }
    const children = node.shadowRoot
      ? node.shadowRoot.childNodes
      : tag === "SLOT"
        ? node.assignedNodes({ flatten: true })
        : node.childNodes;
    for (const child of children) walk(child, main, depth + 1);
  };
  // The page's main landmark: the first one it renders, as a page may keep
  // others hidden beside it (an ordinary page read as not drawn by the hidden
  // one ahead of it, a local test, Nov 22), else its first, which then hides
  // the part.
  const mains = Array.from(doc.querySelectorAll("main, [role='main']")).slice(0, 16);
  const rendered = (node) => {
    try {
      return rule.hiddenWhy(node) !== "unrendered";
    } catch (_) {
      return true;
    }
  };
  const main = mains.find(rendered) || mains[0] || null;
  walk(main || doc.body, Boolean(main), 0);
  const inside = (node, container) => {
    for (let current = node, depth = 0; current && depth < 512; current = up(current), depth += 1) {
      if (current === container) return true;
    }
    return false;
  };
  // The middle of the main part where it is in view, else of the view.
  let point = { x: view.innerWidth / 2, y: view.innerHeight / 2 };
  if (main) {
    const box = main.getBoundingClientRect();
    const left = Math.max(box.left, 0);
    const top = Math.max(box.top, 0);
    const right = Math.min(box.right, view.innerWidth);
    const bottom = Math.min(box.bottom, view.innerHeight);
    if (right - left >= 1 && bottom - top >= 1) point = { x: (left + right) / 2, y: (top + bottom) / 2 };
  }
  let hit = doc.elementFromPoint(point.x, point.y);
  for (let depth = 0; hit && hit.shadowRoot && depth < 32; depth += 1) {
    const inner = hit.shadowRoot.elementFromPoint(point.x, point.y);
    if (!inner || inner === hit) break;
    hit = inner;
  }
  // Only what the page lays over itself covers it: a box that is fixed,
  // absolute or sticky, or one inside such a box, that neither holds the main
  // part nor sits in it.
  let cover = null;
  const roots = [doc.body, doc.documentElement];
  if (hit && rule.isElement(hit) && !roots.includes(hit) && !(main && (inside(hit, main) || inside(main, hit)))) {
    for (let node = hit, depth = 0; rule.isElement(node) && !roots.includes(node) && depth < 64; node = up(node), depth += 1) {
      if (main && inside(main, node)) break;
      if (["fixed", "absolute", "sticky"].includes(rule.styleOf(node).position)) {
        cover = nameOf(doc, hit, request.selector);
        break;
      }
    }
  }
  // What hides `start`: the nearest box at or around it that the page turned
  // off, hid from people, does not display, or drew transparent.
  const hiderOf = (start) => {
    for (let node = start, depth = 0; rule.isElement(node) && !roots.includes(node) && depth < 64; node = up(node), depth += 1) {
      let how = "";
      const style = rule.styleOf(node);
      if (node.hasAttribute("inert")) how = "inert";
      else if (String(node.getAttribute("aria-hidden") || "").trim().toLowerCase() === "true") how = "aria-hidden";
      else if (style.display === "none") how = "display";
      else if (Number.parseFloat(style.opacity) === 0) how = "opacity";
      else if (style.visibility !== "visible") how = "visibility";
      if (how) {
        let box = node;
        // Visibility is inherited: the outermost box that has it hides the part.
        if (how === "visibility") {
          for (let parent = up(box), levels = 0;
            rule.isElement(parent) && !roots.includes(parent) && rule.styleOf(parent).visibility !== "visible" && levels < 64;
            parent = up(parent), levels += 1) {
            box = parent;
          }
        }
        return {
          tag: String(box.tagName || "").toLowerCase(),
          role: String(box.getAttribute("role") || "").trim().toLowerCase().split(/\s+/)[0],
          how,
        };
      }
    }
    return null;
  };
  // The main part itself, or else the first control in it that the page
  // hides, a form field before any other; and how many form fields the page
  // hides in it. A dialog the page keeps closed elsewhere is no part of it.
  let hider = main ? hiderOf(main) : null;
  let fields = 0;
  if (main) {
    let first = null;
    let firstIsField = false;
    for (const control of Array.from(main.querySelectorAll(request.selector)).slice(0, 2_000)) {
      let hidden = false;
      try {
        hidden = ["marked", "unrendered"].includes(rule.hiddenWhy(control));
      } catch (_) {
        hidden = false;
      }
      if (!hidden) continue;
      const field = ["INPUT", "TEXTAREA", "SELECT"].includes(String(control.tagName).toUpperCase());
      if (field) fields += 1;
      if (!first || (field && !firstIsField)) {
        first = control;
        firstIsField = field;
      }
    }
    if (!hider && first) hider = hiderOf(first);
  }
  return { kind: "main-part", shows, cover, hider, fields };
}
const MAIN_PART_IN_PAGE = new Function(
  "...args",
  `return (${mainPartInPage})((${shownRuleInPage})(), (${partNameInPage}), ...args);`,
);
const SHOWN_TEXT_IN_PAGE = withShownRule(shownTextInPage);
const AREA_NAMES = new Set(["dialog", "menu", "tabs", "nav", "search", "header", "footer", "aside"]);

// `hiddenNames` collects one name, empty when it has none, for each control a
// person cannot see; they are left out of the observation but still count for
// the secret-screen check, and their number tells the model some are left out.
// `described`: what DESCRIBE_ALL_IN_PAGE said of this control, when it was
// read with the rest of the page. `left`: the reading's record of the
// controls it leaves out (leftOutRecord), which takes this one when the page
// hides it.
async function describeElement(locator, index, hiddenNames, described = undefined, left = null) {
  const attributes = described !== undefined
    ? described
    : await locator.evaluate(DESCRIBE_IN_PAGE, PAGE_POLICY_SOURCES).catch(() => null);
  if (!attributes) return null;
  if (attributes.shown === false) {
    if (hiddenNames) {
      hiddenNames.push(typeof attributes.name === "string" ? attributes.name.slice(0, 4_000) : "");
    }
    if (left) left.hidden.push(leftOutFacts(attributes));
    return null;
  }
  // The box the page gave with the rest of the control's facts, when it gave
  // one; Playwright's own look at it comes a moment later.
  const drawn = attributes.rect;
  const box = drawn && typeof drawn === "object" &&
    [drawn.x, drawn.y, drawn.width, drawn.height].every((value) => Number.isFinite(value))
    ? drawn
    : await locator.boundingBox().catch(() => null);
  if (!box) {
    return null;
  }
  const policy = policyFactsOf(attributes.policy);
  const nameHints = nameHintsOf(attributes.nameHints);
  const shownText = typeof attributes.shownText === "string" ? attributes.shownText : attributes.text;
  // Text that names nothing (a bare media type an svg's metadata leaves)
  // is skipped.
  const named = [
    attributes.ariaLabel,
    attributes.ariaLabelledByText,
    attributes.labels,
    attributes.placeholder,
    attributes.titleAttribute,
    nameHints.ownName,
    shownText,
    attributes.nameAttribute,
  ]
    .find((value) => typeof value === "string" && value.trim() && !actionPolicy.isPlaceholderName(value))
    ?.trim();
  // An unnamed control gets a name from its own hints, never its index: the
  // index means nothing to the person reading a prompt.
  const unnamed = {
    tag: attributes.tag,
    role: attributes.role,
    type: attributes.inputType,
    ...nameHints,
    // An inner element's label names an unnamed control like its image.
    image: nameHints.image || nameHints.innerName,
    iconHint: [policy ? policy.iconHint : "", nameHints.sprite].filter(Boolean).join(" "),
  };
  // `label` is the name a step's checks read (its risk words, a cookie
  // notice's own choices, a pause's fields): its own hints, never its row or
  // its card's heading.
  const label = (named || actionPolicy.unnamedControlName({ ...unnamed, row: "", card: "" })).slice(0, MAX_LABEL_CHARS);
  // Where it is shown (a reading, a prompt, a step's result), one with no
  // words of its own is told apart from the alike controls of its list by
  // its row or card, or by its card's heading when the card has no first
  // words to use ("button in “Entree museum”"), and one named only by marks
  // ("+", "−") keeps them ("+ beside “Adult”"). Neither changes what a step
  // does: a "+" beside "How do I delete my account?" and a "×" over "Save
  // 10%" asked under routine browsing when its checks read them, and a
  // booking's icon button in a part that speaks of cookies was paused on as
  // a cookie notice's.
  const marks = named && !/[\p{L}\p{N}]/u.test(named) ? named : "";
  const displayLabel = ((marks ? "" : named) || actionPolicy.unnamedControlName({ ...unnamed, marks }))
    .slice(0, MAX_LABEL_CHARS);
  return {
    index,
    label,
    displayLabel,
    tag: attributes.tag,
    role: attributes.role,
    idAttribute: attributes.idAttribute,
    ariaLabel: attributes.ariaLabel,
    ariaLabelledBy: attributes.ariaLabelledBy,
    ariaLabelledByText: attributes.ariaLabelledByText,
    placeholder: attributes.placeholder,
    nameAttribute: attributes.nameAttribute,
    titleAttribute: attributes.titleAttribute,
    valueAttribute: attributes.valueAttribute,
    labels: attributes.labels,
    text: attributes.text,
    shownText: typeof shownText === "string" ? shownText : "",
    href: attributes.href,
    inputType: attributes.inputType,
    autocomplete: attributes.autocomplete,
    inputMode: attributes.inputMode,
    formAction: attributes.formAction,
    formMethod: attributes.formMethod,
    formTarget: typeof attributes.formTarget === "string" ? attributes.formTarget : "",
    formEnctype: typeof attributes.formEnctype === "string" ? attributes.formEnctype : "",
    formActionText: attributes.formActionText,
    policy,
    nameHints,
    expanded: typeof attributes.expanded === "boolean" ? attributes.expanded : null,
    area: AREA_NAMES.has(attributes.area) ? attributes.area : "",
    // Whether it sits in the page's menu, header or footer (the shown rule's
    // `framed`), for a reading that shows nothing else (notDrawnOf).
    framed: attributes.framed === true,
    optionCount: Number.isSafeInteger(attributes.optionCount) && attributes.optionCount >= 0
      ? Math.min(attributes.optionCount, MAX_SELECT_OPTIONS)
      : null,
    disabled: attributes.disabled === true,
    checked: attributes.checked === true,
    selected: attributes.selected === true,
    box: {
      x: Math.round(box.x),
      y: Math.round(box.y),
      width: Math.round(box.width),
      height: Math.round(box.height),
    },
  };
}

// Bounds and types the page's answers; anything malformed counts as missing.
function policyFactsOf(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const text = (value, max) => (typeof value === "string" ? value.slice(0, max) : "");
  const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? Math.min(value, 10_000) : 0);
  return {
    href: text(raw.href, MAX_URL_CHARS),
    linkSelf: raw.linkSelf === true,
    download: raw.download === true,
    formActionUrl: text(raw.formActionUrl, MAX_URL_CHARS),
    formNewWindow: raw.formNewWindow === true,
    formSubmission: ["button", "implicit", "nested", ""].includes(raw.formSubmission) ? raw.formSubmission : null,
    formSubmits: raw.formSubmits === true,
    formName: text(raw.formName, 200),
    formSubmitLabels: text(raw.formSubmitLabels, 200),
    formHasPassword: raw.formHasPassword === true,
    formPasswordCount: count(raw.formPasswordCount),
    formFieldCount: count(raw.formFieldCount),
    signInIdentifier: raw.signInIdentifier === true,
    contentEditable: raw.contentEditable === true,
    areas: text(raw.areas, 200),
    menuOpener: raw.menuOpener === true,
    credentialContext: raw.credentialContext === true,
    consentContext: raw.consentContext === true,
    row: raw.row === true,
    nearMaskedText: raw.nearMaskedText === true,
    iconHint: text(raw.iconHint, 160),
    fieldShape: fieldShapeOf(raw.fieldShape),
  };
}

// Bounds and types a field's shape (describeInPage). One that is missing or
// malformed is none, and then a one-time-code mark alone marks a code's field,
// as it did before the shape was read (actionPolicy's isOneTimeCodeField).
function fieldShapeOf(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const length = (value) => (Number.isSafeInteger(value) && value >= 0 ? Math.min(value, 1_000_000) : null);
  return {
    maxLength: length(raw.maxLength),
    size: length(raw.size),
    pattern: typeof raw.pattern === "string" ? raw.pattern.slice(0, 200) : "",
    opensList: raw.opensList === true,
    formSignIn: raw.formSignIn === true,
    // Only a page that says another field stands beside it makes it not alone.
    alone: raw.alone !== false,
  };
}

// The classifier's view of one observed element.
function policyTarget(description) {
  const facts = description.policy || {};
  const tag = String(description.tag || "").toLowerCase();
  const type = String(description.inputType || "").toLowerCase();
  const buttonLike =
    tag === "button" || (tag === "input" && ["button", "submit", "reset", "image"].includes(type));
  const hints = description.nameHints || nameHintsOf(null);
  return {
    tag,
    role: description.role || "",
    type,
    // An image's alt text is part of a button's accessible name, and a
    // tooltip library keeps the title in data-bs-original-title, so their
    // risk words count like any other name's.
    ariaLabel: description.ariaLabel || description.ariaLabelledByText || description.labels || hints.image || "",
    text: description.text || "",
    // What the control draws, for the visible label prompts show; risk words
    // still read every text inside it.
    shownText: typeof description.shownText === "string" ? description.shownText : undefined,
    title: description.titleAttribute || hints.tooltip || "",
    value: buttonLike ? description.valueAttribute || "" : "",
    placeholder: description.placeholder || "",
    name: description.nameAttribute || "",
    id: description.idAttribute || "",
    autocomplete: description.autocomplete || "",
    inputMode: description.inputMode || "",
    href: facts.href || "",
    linkSelf: facts.linkSelf === true,
    download: facts.download === true,
    formOwnerIdentity: description.formMethod ? "form" : "",
    formMethod: String(description.formMethod || "").toLowerCase(),
    formActionUrl: facts.formActionUrl || "",
    formNewWindow: facts.formNewWindow === true,
    formSubmission: typeof facts.formSubmission === "string" ? facts.formSubmission : null,
    formSubmits: facts.formSubmits === true,
    formActionText: facts.formName || "",
    formSubmitLabels: facts.formSubmitLabels || "",
    formHasPassword: facts.formHasPassword === true,
    formPasswordCount: facts.formPasswordCount || 0,
    formFieldCount: facts.formFieldCount || 0,
    signInIdentifier: facts.signInIdentifier === true,
    contentEditable: facts.contentEditable === true,
    areas: facts.areas || "",
    menuOpener: facts.menuOpener === true,
    credentialContext: facts.credentialContext === true,
    consentContext: facts.consentContext === true,
    // Never the page's: only the browser's own decline of a notice sets it
    // (besideAnAccept).
    consentAcceptBeside: facts.consentAcceptBeside === true,
    row: facts.row === true,
    nearMaskedText: facts.nearMaskedText === true,
    iconHint: facts.iconHint || "",
    // Absent when the page reported no shape: a one-time-code mark then
    // marks a code's field alone (actionPolicy's isOneTimeCodeField).
    ...(facts.fieldShape ? { fieldShape: facts.fieldShape } : {}),
  };
}

function classifyStep(op, description, context) {
  try {
    return actionPolicy.classifyStep(op, description ? policyTarget(description) : {}, context);
  } catch (_) {
    return { verdict: "ask", category: "change", reason: "classification failed" };
  }
}

// Revealing or copying a credential, signing in, choosing files and
// accepting a cookie banner are the user's steps in every mode. Refused
// before any prompt is shown.
function refuseUserStep(classification) {
  if (classification.verdict !== "refuse") {
    return;
  }
  if (REFUSED_STEP_KINDS.has(classification.category)) {
    refusedStep = classification.category;
  }
  const refusal = actionPolicy.refusalFor(classification.category);
  const message = refusal ? refusal.message : "This step is the user's.";
  throw new Error(`${message} [${classification.code || "step_refused"}]`);
}

// Under routine browsing a step still asks when its category is named, when
// its label commits a change ("Save", "Speichern", "Buchen"), when the older
// consequential pattern matches, or when the page's structural facts are
// missing. A commit button run by page script has no form for the submission
// checks to see, so its label is what tells it apart from an ordinary click.
function routineCovers(classification, description, { consequential = true } = {}) {
  if (!description.policy) {
    return false;
  }
  if (classification.verdict === "ask" && ROUTINE_CONFIRMED_CATEGORIES.has(classification.category)) {
    return false;
  }
  if (classification.verdict === "ask" && classification.commit === true) {
    return false;
  }
  return !consequential || !isConsequentialAction(description);
}

function approvalCategoryTitle(classification) {
  return actionPolicy.categoryTitle(classification.category) || "";
}

// What leads the label of a site's own search that asks, in place of a
// category: Enter in a search field, or typing into it with submit, that the
// policy puts in its search category and whose form makes it a search by its
// structure (siteSearchLabel). Studio then asks "Octo wants to search
// visitlisboa.com." (`SITE_SEARCH_TITLE` in browserApprovalLabel.ts). A search box
// whose field had no name asked as "send the form “Enter a search term” …
// Sends: Enter a search term", the field's words twice and no search (a local
// test, Nov 20). It changes no step's answer: a search that asked still asks.
const SITE_SEARCH_TITLE = "Search this site";

// A control's masked names: the text it shows, then its other name when the
// two differ ("Agree and close", also called "Agree and close: Agree to our
// data processing and close"). The text it shows leads: it is what the
// person finds on the page, and the other name can say more than it shows.
// One with no words of its own is told apart by its row ("+ beside “Adult”").
function controlNames(description) {
  const labels = actionPolicy.stepLabels(policyTarget(description));
  return labels.differ
    ? { shown: maskedDisplayText(labels.visible), other: maskedDisplayText(labels.accessible) }
    : { shown: maskedDisplayText(description.displayLabel || description.label), other: "" };
}

// The control's name, quoted, for the action log and the ticker:
// `"Agree and close" (also called "Agree and close: Agree to our data processing and close")`.
function quotedControlLabel(description) {
  const { shown, other } = controlNames(description);
  const bounded = (value) => Array.from(value).slice(0, MAX_LABEL_CHARS).join("");
  return other ? `"${bounded(shown)}" (also called "${bounded(other)}")` : `"${bounded(shown)}"`;
}

// What a step that fills a field did, in its result's `done`. A page's
// reading never shows what is typed into a field, so the reading after such a
// step matches the one before it, and a turn that could not tell the text went
// in gave up a form after its first field. The line names the field, how many
// characters went in and what the field holds when that differs, never the
// text: it may be private. One not sent says so: a turn read the list a page
// still showed after an unsent search as no result. A choose step's line is
// its own (chosenLine).
const FIELD_READ_MS = 1_000;

function characterCount(count) {
  return count === 1 ? "1 character" : `${count} characters`;
}

// What a field holds once a step typed into it, read here only to be counted
// and compared with the text typed; null when it is not a field with a value
// (an editable area) or could not be read.
async function heldText(locator) {
  return await within(FIELD_READ_MS, locator.inputValue().catch(() => null), null);
}

// What a type step without submit says it did not do: into a search field,
// "Nothing was searched yet.", and into any other field, "Nothing was sent
// yet.". Where Enter in the box, as it holds the text now, is a site search
// that goes without a prompt (freeSiteSearch), it says to press it.
const SEARCH_NOT_SENT = "Nothing was searched yet: press Enter to search (no prompt needed).";
const NOT_SEARCHED = "Nothing was searched yet.";
const NOT_SENT = "Nothing was sent yet.";

// `listed`, when the field opened a list as it was typed into, is that list's
// line (fieldListLine), between what was typed and what was not sent; an
// `unsent` of null says nothing of sending.
function typedLine(description, text, held, submitted, unsent = NOT_SENT, listed = null) {
  const field = quotedControlLabel(description);
  const count = Array.from(text).length;
  if (submitted) {
    return `Typed ${characterCount(count)} into ${field} and pressed Enter.`;
  }
  const did = count === 0 ? `Cleared ${field}` : `Typed ${characterCount(count)} into ${field}`;
  const holds = typeof held !== "string" || held === text
    ? ""
    : held === ""
      ? ", and the field is empty now"
      : `, and the field holds ${characterCount(Array.from(held).length)} now`;
  return [`${did}${holds}.`, "A page's reading never shows typed text.", listed, unsent].filter(Boolean).join(" ");
}

// A type step types as a person does: the text is set, and its last
// character typed over itself as a key press, so a field that opens its list
// as keys are pressed (a planner's stops, a search's suggestions) opens it.
// Setting the value alone presses no key: a planner's stop lists never
// opened, and turns pressed Tab or the wrong button, then said the planner
// gave no route (a local test, Nov 17). A field whose value no key types (a
// date, a time, a colour, a number), an empty text and a text whose last
// character is a key of its own (a new line, a tab) or no key's (an accent
// alone) are only set, so typing never presses Enter or moves the focus: what
// sends a form stays the person's or its own step's. So is a field the page
// moved on from as the text was set (lastKeyInPage): the key never goes to
// what the page focused instead, which was never the step's control.
const SET_VALUE_INPUT_TYPES = new Set(["color", "date", "datetime-local", "month", "number", "range", "time", "week"]);
const KEY_TYPED_CHARACTER = /^[\p{L}\p{N}\p{P}\p{S} ]$/u;
// The characters Playwright's keyboard has a key for. It types any other with
// no key press at all, so a field whose list a key opens never opened it for
// a text ending on "ö" (pressLastKey).
const KEYBOARD_CHARACTER = /^[\x20-\x7e]$/u;

async function typeLikeAPerson(page, target, text) {
  await target.locator.fill(text);
  const characters = Array.from(text);
  const last = characters[characters.length - 1];
  const inputType = String(target.description.inputType || "").toLowerCase();
  if (last === undefined || SET_VALUE_INPUT_TYPES.has(inputType) || !KEY_TYPED_CHARACTER.test(last)) return;
  const filled = await within(FIELD_READ_MS, target.locator.evaluate(lastKeyInPage, { kind: "last-key", last }).catch(() => null), null);
  if (typeof filled !== "string") return;
  await pressLastKey(page, target, last).catch(() => {});
  // A key that did not land as it should never leaves the field changed or
  // out of order: the text is set again, as setting it left the field.
  if ((await heldText(target.locator)) !== filled) await target.locator.fill(text).catch(() => {});
}

// Runs inside the page through Playwright, so it must not use anything from
// this file's scope. Whether the type step's text field, once its text is
// set, takes that text's last character as a key: it is still in the page and
// the focused element (as Playwright judges one, or its key would first move
// the caret to the start), its caret is at the end, and what it holds ends
// with that character. If so, that character is selected, for the key to type
// it over itself, and the answer is what the field holds; null otherwise.
// Neither changes what the field holds, however late the page runs it. A
// page that moved the focus to a suggestion, opened a field of its own or
// replaced the field as the text went in keeps the text as set.
function lastKeyInPage(element, request) {
  try {
    const last = typeof request?.last === "string" ? request.last : "";
    const doc = element.ownerDocument;
    const view = doc?.defaultView;
    if (!last || !view || !element.isConnected || element.readOnly || element.disabled) return null;
    const textField = element instanceof view.HTMLTextAreaElement ||
      (element instanceof view.HTMLInputElement && ["text", "search", "url", "tel"].includes(element.type));
    if (!textField || element.getRootNode().activeElement !== element || !doc.hasFocus()) return null;
    const value = String(element.value);
    if (!value.endsWith(last) || element.selectionStart !== value.length || element.selectionEnd !== value.length) {
      return null;
    }
    element.setSelectionRange(value.length - last.length, value.length);
    return value;
  } catch (_) {
    return null;
  }
}

// Presses the key that types `last` over the field's selected last
// character: Playwright's own for a character its keyboard has
// (KEYBOARD_CHARACTER), which focuses the field first; for any other, the
// browser's key event with that character, as a keyboard that has it sends
// one, to the field lastKeyInPage just found focused.
async function pressLastKey(page, target, last) {
  if (KEYBOARD_CHARACTER.test(last)) {
    await target.locator.type(last);
    return;
  }
  const session = await page.context().newCDPSession(page);
  try {
    const still = await target.locator.evaluate((element, length) =>
      element.getRootNode().activeElement === element && element.ownerDocument.hasFocus() &&
      element.selectionEnd === element.value.length && element.selectionEnd - element.selectionStart === length, last.length)
      .catch(() => false);
    if (still !== true) return;
    await session.send("Input.dispatchKeyEvent", { type: "keyDown", key: last, text: last, unmodifiedText: last });
    await session.send("Input.dispatchKeyEvent", { type: "keyUp", key: last });
  } finally {
    await session.detach().catch(() => {});
  }
}

// How long a type step looks for the list its field opens as a person types,
// and how often: as long as such a list takes to come from the site when the
// field says it opens one (a combobox), and a moment otherwise. A planner's
// stops came 1.5 to 3 seconds after a key in a field that said so (a local
// test, Nov 17).
const FIELD_LIST_WAIT_MS = 3_000;
const FIELD_LIST_QUIET_MS = 600;
const FIELD_LIST_EVERY_MS = 150;
// The page's options a person can see, looked for in page order, open shadow
// roots too, as a reading finds its controls (a closed list's hundreds of
// options never crowd out the ones shown); how many of them a look judges; how
// many a type step names, and how much of each name.
const FIELD_LIST_OPTIONS = "[role=option]:visible";
const MAX_FIELD_LIST_OPTIONS = 400;
const FIELD_LIST_NAMED = 4;
const MAX_FIELD_LIST_NAME_CHARS = 80;

// Runs inside the page through Playwright, joined in front of the page
// functions that look at the list a field opens as a person types
// (fieldListInPage, suggestionFieldInPage, listInPage and fieldRowsInPage), so
// it must not use anything from this file's scope. `listOf(field)` answers for
// a field and the combobox it sits in: whether it says it opens a list
// (`named`), the lists it names as its own (`lists`: aria-controls,
// aria-owns, the list its active option sits in, the combobox around it), and
// the rows a person can see and pick there (`rows`): the options
// (role=option) of the lists it names and of the combobox around it. A list
// that holds no option gives its plain rows, as a planner draws its stops:
// its items (li), else the most children it holds drawn alike, one under
// another. Those count only in a list that pops up at the field: one it names
// that has a list's role or is drawn over the page (it, or what holds it
// apart from the field, placed absolute or fixed), or, for a field that names
// none, the one drawn against it (just under or over it, over the page and
// holding neither the field nor anything around it); and only when a row
// there shares the start of a word with what the field holds. So a calendar a
// date field opens or names is no list of its stops, and neither is a list of
// the page's own that a filter box names. `listOf(field, true)` leaves that
// last check out: what stood at the field before a step typed. It answers too
// whether the field, or the combobox it sits in, says its list is open now
// (`expanded`: aria-expanded is "true", for a popup that is no dialog or grid,
// and no list it names is one or holds a grid or a table: a day field's
// calendar).
// `focusedField` is the focused element when a person types text into it (a
// box that is ticked is none, whatever it names). `standIns(rows, elements,
// fields)` gives, for each row, the element of `elements` that stands for it:
// the row itself, or, for a row that is no option, the first one inside it
// whose words share the start of a word with what one of `fields` holds (a
// stop's link beside a button that saves it), else the first that draws
// words, else the first. At most MAX_ROWS rows, each with words. What the
// field holds never leaves the page.
function fieldListRulesInPage() {
  const MAX_ROWS = 50;
  // How far under or over a field a list drawn against it may start.
  const GAP = 24;
  const MAX_NODES = 2_000;
  const LIST_ROLES = ["listbox", "grid", "tree", "menu"];
  const TEXT_TYPES = ["text", "search", "email", "url", "tel", "number"];
  // listOf, showsAt and the page's visible options often describe the same
  // nodes. Share DOM reads only within this synchronous look. The next one
  // starts fresh even if only CSS, focus or an open shadow root changed.
  const once = (read) => {
    const values = new Map();
    return (node) => {
      if (!values.has(node)) values.set(node, read(node));
      return values.get(node);
    };
  };
  const wordsOf = (element) => String(element.textContent || "").replace(/\s+/g, " ").trim();
  const shown = once((element) => {
    try {
      const box = element.getBoundingClientRect();
      if (!(box.width > 0 && box.height > 0)) return false;
      const style = element.ownerDocument.defaultView.getComputedStyle(element);
      return style.visibility !== "hidden" && style.display !== "none";
    } catch (_) {
      return false;
    }
  });
  const inside = (element, list) => {
    for (let node = element, depth = 0; node && depth < 512; node = node.parentNode || node.host, depth += 1) {
      if (node === list) return true;
    }
    return false;
  };
  const placedOver = (node) =>
    ["absolute", "fixed"].includes(node.ownerDocument.defaultView.getComputedStyle(node).position);
  const optionsOf = once((list) => Array.from(list.querySelectorAll("[role=option]")).filter(shown));
  // Words folded for a loose match: case, accents and ae, oe, ue aside.
  const folded = (text) => String(text || "").normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase()
    .replace(/ae/g, "a").replace(/oe/g, "o").replace(/ue/g, "u").replace(/\u00df/g, "ss")
    .split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const related = (rows, field) => {
    const held = typeof field.value === "string" ? field.value : String(field.textContent || "");
    const starts = folded(held).filter((word) => word.length >= 3 && /\p{L}/u.test(word)).map((word) => word.slice(0, 3));
    return starts.length > 0 && rows.some((row) => folded(wordsOf(row)).some((word) => starts.some((start) => word.startsWith(start))));
  };
  const plainRowsOf = once((list) => {
    const items = Array.from(list.querySelectorAll("li"))
      .filter((item) => !item.querySelector("li") && shown(item) && wordsOf(item));
    if (items.length) return items;
    let best = [];
    const queue = [list];
    for (let seen = 0; queue.length && seen < MAX_NODES; seen += 1) {
      const kids = Array.from(queue.shift().children).filter((kid) => shown(kid) && wordsOf(kid));
      const alike = kids.length >= 2 && kids.every((kid, at) => kid.tagName === kids[0].tagName &&
        (at === 0 || kid.getBoundingClientRect().top >= kids[at - 1].getBoundingClientRect().bottom - 1));
      if (alike && kids.length > best.length) best = kids;
      queue.push(...kids);
    }
    return best;
  });
  const drawnAgainst = once((field) => {
    const doc = field.ownerDocument;
    const view = doc.defaultView;
    const box = field.getBoundingClientRect();
    if (!(box.width > 0 && box.height > 0)) return null;
    const root = field.getRootNode();
    const at = (x, y) => (typeof root.elementFromPoint === "function" ? root : doc).elementFromPoint(x, y);
    const against = (rect) => {
      const across = Math.min(rect.right, box.right) - Math.max(rect.left, box.left);
      if (across < Math.min(rect.width, box.width) / 2) return false;
      return (rect.top >= box.bottom - 2 && rect.top <= box.bottom + GAP) ||
        (rect.bottom <= box.top + 2 && rect.bottom >= box.top - GAP);
    };
    const checked = new Set();
    for (const y of [box.bottom + 6, box.bottom + GAP, box.top - 6, box.top - GAP]) {
      for (const x of [box.left + box.width / 4, box.left + box.width / 2]) {
        if (x < 0 || y < 0 || x >= view.innerWidth || y >= view.innerHeight) continue;
        for (let node = at(x, y), depth = 0; node && depth < 32; node = node.parentElement, depth += 1) {
          if (node === doc.body || node === doc.documentElement || node.contains(field)) break;
          if (checked.has(node)) continue;
          checked.add(node);
          if (placedOver(node) && against(node.getBoundingClientRect())) return node;
        }
      }
    }
    return null;
  });
  // Whether a list a field names pops up at it.
  const popsUp = (list, field) => {
    if (LIST_ROLES.includes(String(list.getAttribute("role") || "").toLowerCase().trim())) return true;
    for (let node = list, depth = 0; node && depth < 8 && !inside(field, node); node = node.parentElement, depth += 1) {
      if (placedOver(node)) return true;
    }
    return false;
  };
  const listOf = (field, before = false) => {
    const doc = field.ownerDocument;
    const answer = { named: false, expanded: false, lists: [], rows: [] };
    const combobox = field.closest("[role=combobox]");
    const named = [];
    for (const node of (combobox && combobox !== field ? [field, combobox] : [field])) {
      const attribute = (name) => String(node.getAttribute(name) || "").toLowerCase().trim();
      if (attribute("role") === "combobox" || ["list", "both", "inline"].includes(attribute("aria-autocomplete")) ||
        (attribute("aria-haspopup") !== "" && attribute("aria-haspopup") !== "false") || node.hasAttribute("aria-expanded")) {
        answer.named = true;
      }
      // A popup it says is a dialog or a grid (a day field's calendar) is no
      // list of suggestions, open or not.
      if (attribute("aria-expanded") === "true" && !["dialog", "grid"].includes(attribute("aria-haspopup"))) {
        answer.expanded = true;
      }
      const root = node.getRootNode();
      const byId = (id) => typeof root.getElementById === "function" ? root.getElementById(id) : doc.getElementById(id);
      for (const name of ["aria-controls", "aria-owns"]) {
        for (const id of String(node.getAttribute(name) || "").split(/\s+/).filter(Boolean).slice(0, 16)) {
          const list = byId(id);
          if (list) {
            named.push(list);
            answer.named = true;
          }
        }
      }
      const activeId = node.getAttribute("aria-activedescendant");
      const active = activeId ? byId(activeId) : null;
      if (active) named.push(active.closest("[role=listbox], [role=grid], [role=tree], [role=menu]") || active);
      if (node === combobox && combobox !== field) answer.lists.push(combobox);
    }
    // Nor is a list it names that is a dialog or a grid, or holds a grid or a
    // table: a day field's calendar, where the field says only that it opens
    // something.
    if (answer.expanded && named.some((list) =>
      ["dialog", "alertdialog", "grid"].includes(String(list.getAttribute("role") || "").toLowerCase().trim()) ||
      list.querySelector("[role=grid], table") !== null)) {
      answer.expanded = false;
    }
    answer.lists.unshift(...named);
    const plain = (list) => {
      const rows = plainRowsOf(list);
      return before || related(rows, field) ? rows : [];
    };
    const rowsOf = (list, popped) => {
      const options = optionsOf(list);
      if (options.length) return popped && !before && !related(options, field) ? [] : options;
      return popped || popsUp(list, field) ? plain(list) : [];
    };
    const drawn = answer.lists.length ? null : drawnAgainst(field);
    const rows = [
      ...(drawn ? rowsOf(drawn, true) : named.flatMap((list) => rowsOf(list, false))),
      ...(combobox && combobox !== field ? optionsOf(combobox) : []),
    ];
    answer.rows = Array.from(new Set(rows)).slice(0, MAX_ROWS);
    return answer;
  };
  // The focused element, inside open shadow roots too, when it is a field
  // a person types text into; null otherwise.
  const focusedField = (doc) => {
    let field = doc.activeElement;
    for (let depth = 0; field && field.shadowRoot && field.shadowRoot.activeElement && depth < 64; depth += 1) {
      field = field.shadowRoot.activeElement;
    }
    if (!field || typeof field.matches !== "function") return null;
    if (field.matches("textarea, [contenteditable], [role=combobox], [role=searchbox], [role=textbox]")) return field;
    return field.matches("input") && TEXT_TYPES.includes(String(field.type || "").toLowerCase()) ? field : null;
  };
  const standIns = (rows, elements, fields) => {
    const found = new Map();
    const set = new Set(rows);
    if (!set.size) return found;
    // How well an element inside a row stands for it.
    const fit = (element) => (fields.some((field) => related([element], field)) ? 2
      : /[\p{L}\p{N}]/u.test(wordsOf(element)) ? 1 : 0);
    const fits = new Map();
    for (const element of elements) {
      for (let node = element, depth = 0; node && depth < 512; node = node.parentNode || node.host, depth += 1) {
        if (!set.has(node)) continue;
        if (node === element) {
          found.set(node, element);
        } else if (!node.matches("[role=option]") && found.get(node) !== node &&
          (!found.has(node) || fit(element) > fits.get(node))) {
          found.set(node, element);
          fits.set(node, fit(element));
        }
      }
    }
    return found;
  };
  // Whether the list a field says is open (listOf's `expanded`, with its
  // `lists`) shows anything a person could pick now, whatever its words: an
  // option turned on in a list the field names, in the combobox around it or
  // in a list drawn against it, looked for even when it names one; else a
  // plain row of the list, else a link, a button or a cell with words (a
  // calendar's days). The rows a type step names must share the start of a
  // word with what was typed, which a time's, a postcode's or a line's ("U2")
  // never do: a list showing them read as one that opened and stayed empty.
  const showsAt = (field, list) => {
    const on = (row) => !row.matches(":disabled") && !row.closest("[aria-disabled=true]");
    const combobox = field.closest("[role=combobox]");
    const picks = (popup) => {
      const options = optionsOf(popup);
      if (options.length) return options;
      const rows = plainRowsOf(popup);
      if (rows.length) return rows;
      return Array.from(popup.querySelectorAll("a[href], button, [role=button], [role=link], [role=gridcell], td"))
        .slice(0, MAX_NODES)
        .filter((control) => shown(control) && /[\p{L}\p{N}]/u.test(wordsOf(control)));
    };
    const drawn = drawnAgainst(field);
    return [...list.lists, ...(drawn ? [drawn] : [])].some((popup) =>
      (popup === combobox && combobox !== field ? optionsOf(popup) : picks(popup)).some(on));
  };
  return { listOf, showsAt, focusedField, standIns, inside, shown, MAX_ROWS };
}

// Runs inside the page through Playwright, with fieldListRulesInPage's rules
// joined in front (FIELD_LIST_IN_PAGE), so it must not use anything from this
// file's scope. Of the options or reading's controls, those a person can see and choose
// in the list `field` opens as they type (a combobox's suggestions, a
// planner's stops): its options and rows (fieldListRulesInPage), or the
// control that stands for a row (a stop's link). When the field, or the
// combobox it sits in, names a list of its own (aria-controls, aria-owns, the
// list its active option sits in) or holds one (`own`), those of that list (`listed`);
// when it names none, those shown anywhere, and the rows of the list drawn
// against it, that were not before the step typed (`fresh`; `request.before`
// holds the words of those that were). Another list on the page is never the
// field's: a step named a field's options under another field, and a page's
// "Sort by" under a search. An option turned off (a list's "Searching…" or
// "No matches" row) is none. Once the step typed (`request.typed`), the field
// counts with the one the page moved the focus to (a planner that opens its
// search in a field of its own). Answers too whether a field says it opens a
// list (`named`) and says it is open now (`expanded`), whether anything a
// person could pick shows once it typed (`showing`: in the list it says is
// open, whatever its words (fieldListRulesInPage's showsAt), or an option
// turned on anywhere that didn't show before), the words of each set
// (`ownWords`, `freshWords`, with the rows nothing in `request.elements`
// stands for, whose number is `unlisted`) and of every option shown
// (`shown`), a row's own words for the control that stands for it. Those
// words never leave the step: it only compares them.
function fieldListInPage(rules, subject, request) {
  const answer = {
    kind: "field-list", named: false, expanded: false, showing: false, own: false, listed: [], fresh: [], ownWords: [],
    freshWords: [], shown: [], unlisted: { own: 0, fresh: 0 },
  };
  try {
    // evaluateAll supplies the options in page order. For the final reading
    // we instead have the field and the reading's own indexed controls.
    const polling = Array.isArray(subject);
    const field = polling ? request.field : subject;
    const elements = (polling ? subject : request.elements).slice(0, 400);
    const before = new Set(Array.isArray(request && request.before) ? request.before.slice(0, 400) : []);
    const doc = field.ownerDocument;
    const view = doc.defaultView;
    const wordsOf = (element) => String(element.textContent || "").replace(/\s+/g, " ").trim().slice(0, 200);
    const focused = rules.focusedField(doc);
    const fields = [field];
    if (request && request.typed === true && focused && focused !== field && focused instanceof view.Element) {
      fields.push(focused);
    }
    const lists = [];
    const rows = [];
    // Before the step typed, a list drawn at the field counts whatever the
    // field holds: what stood there then is no suggestion the text brought.
    const typed = Boolean(request && request.typed === true);
    for (const each of fields) {
      const list = rules.listOf(each, !typed);
      if (list.named) answer.named = true;
      if (list.expanded) answer.expanded = true;
      if (typed && list.expanded && rules.showsAt(each, list)) answer.showing = true;
      lists.push(...list.lists);
      rows.push(...list.rows);
    }
    const inside = rules.inside;
    // A row stands for itself, or the control given inside it that draws
    // the stop does (its link, beside a button that saves it): the reading
    // lists that control, so the step names it and a click takes it.
    const given = elements.filter((element) => element instanceof view.Element && rules.shown(element));
    const stands = rules.standIns(rows, given, fields);
    const rowOf = new Map(Array.from(stands, ([row, element]) => [element, row]));
    const options = given.filter((element) => element.matches("[role=option]") || rowOf.has(element));
    // The rows nothing given stands for: a list the reading leaves out.
    const loose = rows.filter((row) => !stands.has(row));
    const said = (option) => wordsOf(rowOf.get(option) || option);
    const turnedOn = (option) => !option.matches(":disabled") && !option.closest("[aria-disabled=true]");
    const usable = options.filter(turnedOn);
    const usableLoose = loose.filter(turnedOn);
    const ownOf = (set) => lists.length ? set.filter((option) => lists.some((list) => inside(option, list))) : [];
    const freshOf = (set) => lists.length ? [] : set.filter((option) => !before.has(said(option)));
    const own = ownOf(usable);
    const fresh = freshOf(usable);
    const ownLoose = ownOf(usableLoose);
    const freshLoose = freshOf(usableLoose);
    answer.own = lists.length > 0;
    if (!polling) {
      const listed = new Set(own);
      const added = new Set(fresh);
      answer.listed = elements.map((element) => listed.has(element));
      answer.fresh = elements.map((element) => added.has(element));
    }
    answer.ownWords = [...own, ...ownLoose].map(said);
    answer.freshWords = [...fresh, ...freshLoose].map(said);
    answer.unlisted = { own: ownLoose.length, fresh: freshLoose.length };
    if (!typed) answer.shown = [...options, ...loose].map(said);
    // A list the field doesn't name may be the one it opened.
    if (typed && usable.some((option) => option.matches("[role=option]") && !before.has(said(option)))) {
      answer.showing = true;
    }
    return answer;
  } catch (_) {
    return {
      kind: "field-list", named: false, expanded: false, showing: false, own: false, listed: [], fresh: [], ownWords: [],
      freshWords: [], shown: [], unlisted: { own: 0, fresh: 0 },
    };
  }
}
const FIELD_LIST_IN_PAGE = new Function(
  "...args",
  `return (${fieldListInPage})((${fieldListRulesInPage})(), ...args);`,
);

// Evaluate the visible options together in the page, keeping Playwright's
// ordering and open shadow roots without creating a remote handle for each
// match on each look. Always pass the original field handle. The reading's
// controls are already handles, and older adapters can supply handles too.
async function fieldListOf(target, elements, before, typed) {
  return await within(FIELD_READ_MS, (async () => {
    const request = { kind: "field-list", before, typed };
    const answer = Array.isArray(elements)
      ? await target.locator.evaluate(FIELD_LIST_IN_PAGE, { ...request, elements })
      : await elements.evaluateAll(FIELD_LIST_IN_PAGE, { ...request, field: target.locator });
    return answer && answer.kind === "field-list" &&
      ["listed", "fresh", "ownWords", "freshWords", "shown"].every((key) => Array.isArray(answer[key]))
      ? answer
      : null;
  })().catch(() => null), null);
}

// The page's options, for a look at the list a field opens.
async function shownOptions(page) {
  const options = page.locator(FIELD_LIST_OPTIONS);
  if (typeof options.evaluateAll === "function") return options;
  return (await options.elementHandles().catch(() => [])).slice(0, MAX_FIELD_LIST_OPTIONS);
}

// What the page shows before a type step types: the words of every option
// (`shown`, the `before` of fieldListInPage) and of those of the field's own
// list (`own`), or none when it cannot say.
async function optionsShownBefore(page, target) {
  const answer = await fieldListOf(target, await shownOptions(page), [], false);
  return { shown: answer ? answer.shown : [], own: answer ? answer.ownWords : [] };
}

// Waits, after a type step, for the list its field opens as a person types:
// its own list's options once they differ from what it showed before the
// step (one it narrowed is named whole), or else the options that came
// (fieldListInPage), until they stop changing, for up to FIELD_LIST_WAIT_MS
// when the field says it opens one, says it is open or options came, and
// FIELD_LIST_QUIET_MS otherwise. While only rows turned off show (a list's
// "Searching…"), it keeps looking. Answers which of fieldListInPage's sets the
// step names (`set`: "listed" or "fresh", or null when no list came) and, when
// none came, whether the field's list opened and stayed empty (`empty`): the
// field, or the combobox it sits in, still said it was open after the whole
// FIELD_LIST_WAIT_MS, while nothing a person could pick showed
// (openedEmpty). A planner's start field opened its list as its stop was
// typed and showed nothing, the step said only that nothing was sent, and the
// turn wrote that the planner did not accept its step (a local test, Nov 23).
async function fieldListAfterTyping(page, target, before) {
  const started = Date.now();
  const original = before.own.join("\n");
  let last = null;
  for (;;) {
    const now = await fieldListOf(target, await shownOptions(page), before.shown, true);
    if (!now) return { set: null, empty: false };
    const set = now.own ? "listed" : "fresh";
    const words = (now.own ? now.ownWords : now.freshWords).join("\n");
    const came = words !== "" && words !== (now.own ? original : "");
    if (came && last === words) return { set, empty: false };
    const waited = Date.now() - started;
    const budget = now.named || now.expanded || came ? FIELD_LIST_WAIT_MS : FIELD_LIST_QUIET_MS;
    if (waited >= budget || stepClock.isUp()) {
      if (came) return { set, empty: false };
      return { set: null, empty: waited >= FIELD_LIST_WAIT_MS && openedEmpty(now) };
    }
    last = came ? words : null;
    await page.waitForTimeout(Math.min(FIELD_LIST_EVERY_MS, budget - waited)).catch(() => {});
  }
}

// Whether fieldListInPage's answer, once the step typed, reads as a list that
// opened and is empty: the field, or the combobox it sits in, says its list
// is open, and nothing a person could pick shows, whatever its words
// (`showing`). Rows that share no word with what was typed (a time's, a
// postcode's), a list the field doesn't name and a calendar's days show.
function openedEmpty(list) {
  return list.expanded === true && list.showing === false && list.ownWords.length === 0 &&
    list.freshWords.length === 0;
}

// Whether a type step's field's list that opened and stayed empty
// (fieldListAfterTyping) still reads so as the step answers: what came after
// the look, which its reading may list, is no list that stayed empty.
async function stillOpenedEmpty(page, target, before) {
  const now = await fieldListOf(target, await shownOptions(page), before.shown, true);
  return Boolean(now) && openedEmpty(now);
}

// What a type step says when its field's list opened and stayed empty
// (fieldListAfterTyping): that no suggestion came in the wait, then the
// page's requests that failed meanwhile (`failed`, none for a withheld page),
// by kind and site (failedRequestsOf), the browser's reason beside each.
function emptyListLine(failed) {
  const opened = `Its list opened, but no suggestion came within ${FIELD_LIST_WAIT_MS / 1000} s.`;
  return failed.length ? `${opened} Meanwhile, these failed: ${loadsListed(failed)}.` : opened;
}

// The kinds of request a page makes that a list's suggestions can come by:
// what its own code asks for (fetch, XHR, an event stream, a socket), a
// script (a site's answer as code) and a frame's page (a "document" of a
// frame, named a frame). Pictures, styles, fonts and media bring none.
const LIST_REQUEST_KINDS = new Set(["fetch", "xhr", "eventsource", "websocket", "other", "script", "document"]);

// Watches, from now on, the requests of the page that fail (failedLoadsOf
// looks only at its scripts and frames, and only once a reading shows no main
// part), and answers a function that stops watching and gives them: each by
// its kind (LIST_REQUEST_KINDS), its site and, where the browser gives one,
// its reason (a network error's code, or the error status the site answered
// with), as failedLoadsOf gives them. The tab's own page loading is no part of
// it, and a request the page cancelled itself (net::ERR_ABORTED: a list's
// search for the text so far, dropped for the next key's) failed nothing.
// A socket is no request to the browser: one that fails to open says so by
// its own error. Only the site is kept, never the path or query. What the
// browser itself kept from loading (its ad blocker) comes last.
function failedRequestsOf(page) {
  const loads = [];
  let watching = true;
  const keep = (kind, address, error) => {
    const site = loadSiteOf(address);
    if (watching && site && !loads.some((load) => load.kind === kind && load.site === site)) {
      loads.push({ kind, site, ...(error ? { error } : {}) });
    }
  };
  const add = (request, error) => {
    try {
      const type = request.resourceType();
      if (!LIST_REQUEST_KINDS.has(type) || (type === "document" && request.frame() === page.mainFrame())) return;
      keep(type === "document" ? "frame" : type, request.url(), error);
    } catch (_) {
      // A request the browser can no longer say anything of failed nothing.
    }
  };
  const failed = (request) => {
    let reason = "";
    try {
      reason = String((request.failure() && request.failure().errorText) || "");
    } catch (_) {
      reason = "";
    }
    const code = /net::ERR_[A-Z0-9_]{1,60}/.exec(reason);
    if (code && code[0] === "net::ERR_ABORTED") return;
    add(request, code ? code[0] : "");
  };
  const answered = (response) => {
    let status = 0;
    try {
      status = response.status();
    } catch (_) {
      return;
    }
    if (Number.isSafeInteger(status) && status >= 400 && status <= 599) add(response.request(), `HTTP ${status}`);
  };
  // "Error in connection establishment: net::ERR_NAME_NOT_RESOLVED", or
  // "Error during WebSocket handshake: Unexpected response code: 403".
  const socket = (webSocket) => {
    webSocket.on("socketerror", (message) => {
      const said = String(message || "");
      const code = /net::ERR_[A-Z0-9_]{1,60}/.exec(said);
      const status = /response code: ([45][0-9]{2})\b/.exec(said);
      try {
        keep("websocket", webSocket.url().replace(/^ws(s?):/i, "http$1:"), code ? code[0] : status ? `HTTP ${status[1]}` : "");
      } catch (_) {
        // A socket the browser can no longer say anything of failed nothing.
      }
    });
  };
  page.on("requestfailed", failed);
  page.on("response", answered);
  page.on("websocket", socket);
  return () => {
    watching = false;
    page.off("requestfailed", failed);
    page.off("response", answered);
    page.off("websocket", socket);
    const blocked = (load) => load.error === "net::ERR_BLOCKED_BY_CLIENT";
    return [...loads.filter((load) => !blocked(load)), ...loads.filter(blocked)].slice(0, FAILED_LOADS_LISTED);
  };
}

// The words of the list a field opened as it was typed into, from the reading
// the type step answers with (readingControls): how many options it shows and
// the first ones, by the names and indices that reading gives them, of the set
// fieldListAfterTyping chose. A reading lists a field's open options, its
// plain rows too, first under its cap (listInPage, collectInteractiveElements);
// those it still leaves out are counted, never named, since only a reading
// masks a page's words. A planner that lists a stop's names as a person types
// sends nothing until one is chosen. `next` ends it: what to do with them.
// Null when no option came, or the reading withholds the page.
async function fieldListLine(target, reading, before, set, next = "Click one.") {
  const controls = readingControls;
  if (!set || !before || !controls || !reading || reading.secretScreen === true ||
    !Array.isArray(reading.interactiveElements) || reading.interactiveElements.length !== controls.length) {
    return null;
  }
  const answer = await fieldListOf(target, controls.map(({ locator }) => locator), before.shown, true);
  if (!answer) return null;
  const options = reading.interactiveElements.filter((_, index) => answer[set][index] === true);
  const left = answer.unlisted && Number.isSafeInteger(answer.unlisted[set === "listed" ? "own" : "fresh"])
    ? answer.unlisted[set === "listed" ? "own" : "fresh"]
    : 0;
  const total = options.length + left;
  const count = total === 1 ? "1 suggestion" : `${total} suggestions`;
  if (!options.length) {
    return left > 0
      ? `${count} came under ${quotedControlLabel(target.description)}, but this reading doesn't list them, so none can be clicked here.`
      : null;
  }
  const name = (label) => {
    const characters = Array.from(String(label || ""));
    return characters.length > MAX_FIELD_LIST_NAME_CHARS
      ? `${characters.slice(0, MAX_FIELD_LIST_NAME_CHARS).join("")}…`
      : characters.join("");
  };
  const named = options.slice(0, FIELD_LIST_NAMED).map((option) => `"${name(option.label)}" (index ${option.index})`);
  return `${count} under ${quotedControlLabel(target.description)}: ${named.join(", ")}${total > FIELD_LIST_NAMED ? ", …" : ""}. ${next}`;
}

function isCheckableDescription(description) {
  const tag = String(description?.tag || "").toLowerCase();
  const type = String(description?.inputType || "").toLowerCase();
  const role = String(description?.role || "").toLowerCase();
  return (tag === "input" && (type === "checkbox" || type === "radio")) ||
    ["checkbox", "radio", "switch", "menuitemcheckbox", "menuitemradio"].includes(role);
}

// A click on a checkbox, a radio button or a switch says whether it is checked
// now; null for any other control, or when that cannot be read.
async function checkedLine(description, locator) {
  if (!isCheckableDescription(description)) return null;
  const checked = await within(FIELD_READ_MS, locator.isChecked().catch(() => null), null);
  if (typeof checked !== "boolean") return null;
  return `Clicked ${quotedControlLabel(description)}, and it is ${checked ? "" : "not "}checked now.`;
}

// What a click did, in its result's `done`, as a type step's and a choice's
// results say: the control it hit, by the name its reading gave it, cut short,
// and what changed. A click said only "Clicked the control." for every
// control: a turn that clicked a planner's map after typing a stop wrote that
// it had chosen the stop and sent the journey, and one that pressed a shop's
// basket for its ticket button wrote that the ticket button opened an empty
// basket. A withheld page's control is named by its own hints only.
const CLICKED_NAME_CHARS = 60;

function clickedName(description, withheld = false) {
  const raw = withheld ? strictlyMasked(description.label) : maskedDisplayText(description.displayLabel || description.label);
  const characters = Array.from(String(raw || "").replace(/\s+/g, " ").trim());
  if (characters.length <= CLICKED_NAME_CHARS) return `"${characters.join("")}"`;
  const cut = characters.slice(0, CLICKED_NAME_CHARS).join("");
  const end = cut.lastIndexOf(" ");
  return `"${(end >= CLICKED_NAME_CHARS / 2 ? cut.slice(0, end) : cut).trimEnd()}…"`;
}

// Runs inside the page (withShownRule). How many dialogs, open lists and
// menus, and options or menu items a person can see, open shadow roots
// included, a few hundred of each at most: compared before and after a
// click, they say a dialog or a list opened (clickedLine).
function shownPartsInPage(rule, request) {
  const limit = Number.isSafeInteger(request && request.limit) ? request.limit : 400;
  const parts = { kind: "shown-parts", dialogs: 0, lists: 0, items: 0 };
  const dialog = "dialog[open], [role=dialog], [role=alertdialog], [aria-modal=true]";
  const list = "[role=listbox], [role=menu], [role=tree], [role=grid]";
  const item = "[role=option], [role=menuitem], [role=menuitemcheckbox], [role=menuitemradio], [role=treeitem]";
  const selectors = [["dialogs", dialog], ["lists", list], ["items", item]];
  try {
    const roots = [document];
    let seen = 0;
    while (roots.length && seen < 50_000) {
      const root = roots.shift();
      const walker = document.createTreeWalker(root, 1);
      for (let node = walker.nextNode(); node && seen < 50_000; node = walker.nextNode()) {
        seen += 1;
        if (node.shadowRoot) roots.push(node.shadowRoot);
        for (const [key, selector] of selectors) {
          if (parts[key] < limit && node.matches(selector) && rule.elementShown(node)) parts[key] += 1;
        }
      }
    }
  } catch (_) {
    return null;
  }
  return parts;
}
const SHOWN_PARTS_IN_PAGE = withShownRule(shownPartsInPage);

// What shownPartsInPage counts on the page now, or null when the page cannot
// say in time.
async function shownPartsOf(page) {
  const parts = await within(
    FIELD_READ_MS,
    page.evaluate(SHOWN_PARTS_IN_PAGE, { kind: "shown-parts", limit: 400 }).catch(() => null),
    null,
  );
  return parts && parts.kind === "shown-parts" &&
    ["dialogs", "lists", "items"].every((key) => Number.isSafeInteger(parts[key])) ? parts : null;
}

// The line of a click whose page did not read as before: "Clicked "button in
// “Entree museum”": a list opened." Each thing it says changed was seen to:
// another document at another address is a new page, one at the same address
// the page loaded again; on the same document, another address is the page
// changing with its address (a script that writes it), another fragment the
// part or view of the page it names, masked as the reading's address is, and
// a dialog or a list a person can see now and could not before opened, a
// dialog gone closed. "The page changed" is said of a page read before the
// click and now that reads differently, and never of one that could not be
// read then or now (a page too busy to answer in time): a button that did
// nothing on such a page read as one that changed it. With nothing seen to
// change the line names the control alone. A page that reads as before says
// so instead (PAGE_UNCHANGED).
async function clickedLine(page, description, { before, beforeUrl, partsBefore, partsAfter, withheld }) {
  const name = clickedName(description, withheld);
  const url = page.url();
  let what = null;
  const documentNow = before && before.documentId !== null ? await documentOf(page) : null;
  const sameDocument = documentNow !== null && documentNow === before.documentId;
  if (addressWithoutFragment(url) !== addressWithoutFragment(beforeUrl)) {
    what = sameDocument
      ? "the page changed, and so did its address"
      : documentNow !== null ? "a new page opened" : "the page's address changed";
  } else if (documentNow !== null && !sameDocument) {
    what = "the page loaded again";
  } else if (url !== beforeUrl) {
    // The fragment as the reading's own address shows it (maskedUrl), then
    // masked as any shown text is: a pass in it ("#access_token=…") was
    // masked in the reading's address and written out here.
    const address = maskedUrl(url) || "";
    const fragment = address.includes("#") ? address.slice(address.indexOf("#")) : "";
    const shown = Array.from(strictlyMasked(fragment)).slice(0, CLICKED_NAME_CHARS).join("");
    what = shown.length > 1 ? `the page went to "${shown}"` : null;
  } else if (partsBefore && partsAfter) {
    if (partsAfter.dialogs > partsBefore.dialogs) what = "a dialog opened";
    else if (partsAfter.lists > partsBefore.lists || partsAfter.items > partsBefore.items) what = "a list opened";
    else if (partsAfter.dialogs < partsBefore.dialogs) what = "a dialog closed";
  }
  if (what === null) {
    const now = before ? await readingOf(page) : null;
    what = now !== null && now !== before.reading ? "the page changed" : null;
  }
  return what ? `Clicked ${name}: ${what}.` : `Clicked ${name}.`;
}

// The mark a type step leaves on a field that showed suggestions under it as
// it was typed into (the ones its result names): a digest of what the field
// held then, never the text (typedListMarkInPage). The next click, when it is
// on none of them, on no option and sends no search, chooses none of them,
// and its result says the field still holds what was typed
// (typedFieldsLeftLine). A field that only says it opens something (a date
// field's calendar, a search box that suggested nothing) is not marked: it
// was said to have suggestions it never showed. The mark is taken off by any
// click, by a key pressed in the field and by typing into it again, so the
// words are said once, and never of a field whose suggestion was chosen: one
// whose stop read as it was typed was said to hold no chosen stop on every
// later click.
const TYPED_LIST_KEY = "instafy.sharedBrowser.typedList";

function heldDigest(text) {
  return crypto.createHash("sha256").update(`typed-list:${text}`).digest("hex").slice(0, 32);
}

// Runs inside the page through Playwright, so it must not use anything from
// this file's scope. Sets, or with no digest takes off, the mark of a field a
// type step left with suggestions. The page may read it: a digest of what
// its own field holds is no more than the field shows it.
function typedListMarkInPage(element, request) {
  try {
    const key = Symbol.for(request.key);
    if (typeof request.digest === "string") {
      Object.defineProperty(element, key, { value: request.digest, configurable: true });
    } else if (Object.getOwnPropertyDescriptor(element, key) !== undefined) {
      delete element[key];
    }
  } catch (_) {
    // A field the page froze is not marked.
  }
  return true;
}

// Runs inside the page through Playwright, so it must not use anything from
// this file's scope. Takes the mark off a field (typedListMarkInPage) and
// answers the digest it was marked with, or null for a field with none.
function typedListMarkTakenInPage(element, request) {
  try {
    const key = Symbol.for(request.key);
    const mark = Object.getOwnPropertyDescriptor(element, key);
    if (mark === undefined) return null;
    delete element[key];
    return typeof mark.value === "string" ? mark.value : null;
  } catch (_) {
    return null;
  }
}

// Runs inside the page through Playwright, so it must not use anything from
// this file's scope. The fields a type step marked (typedListMarkInPage), in
// tree order, open shadow roots too: at most 8, among the page's first
// 50,000 elements.
function typedListFieldsInPage(request) {
  const found = [];
  try {
    const key = Symbol.for(request.key);
    const roots = [document];
    let seen = 0;
    while (roots.length && found.length < 8 && seen < 50_000) {
      const walker = document.createTreeWalker(roots.shift(), 1);
      for (let node = walker.nextNode(); node && found.length < 8 && seen < 50_000; node = walker.nextNode()) {
        seen += 1;
        const mark = Object.getOwnPropertyDescriptor(node, key);
        if (mark && typeof mark.value === "string") found.push(node);
        if (node.shadowRoot) roots.push(node.shadowRoot);
      }
    }
  } catch (_) {
    // Keep any marks we found before the read failed.
  }
  // An empty remote array would need two more CDP calls to read and release.
  return found.length ? found : null;
}

// Marks the field of a step with a digest of what it holds now (`held`), when
// suggestions came under it as the step typed (`suggested`); takes its mark
// off otherwise: a type step that sent the field, one no suggestions came
// for, or a key pressed in it, which may choose one or send it.
async function markTypedList(target, held, suggested) {
  const digest = suggested && typeof held === "string" && held !== "" ? heldDigest(held) : null;
  await within(
    FIELD_READ_MS,
    target.locator.evaluate(typedListMarkInPage, { kind: "typed-list-mark", key: TYPED_LIST_KEY, digest }),
    null,
  ).catch(() => {});
}

// After a click, the fields a type step left with suggestions that still hold
// what it typed, by their names: ""From" still holds what was typed: none of
// its suggestions is chosen." Never a field the page emptied, changed or drew
// anew. Every click takes the marks off, so this is said once. A click on one
// of a field's own suggestions (an option, or a row of the list it opened),
// on any other option, which may be a suggestion the page does not tie to its
// field, or one that sent the page's own search (`say` false) says nothing
// and only takes them off. Null when there is nothing to say.
async function typedFieldsLeftLine(page, withheld, say) {
  return await within(FIELD_READ_MS * 3, (async () => {
    const list = await page.evaluateHandle(typedListFieldsInPage, { kind: "typed-list-fields", key: TYPED_LIST_KEY });
    const names = [];
    try {
      for (const property of (await list.getProperties()).values()) {
        const field = property.asElement();
        if (!field) {
          await property.dispose().catch(() => {});
          continue;
        }
        const digest = await field
          .evaluate(typedListMarkTakenInPage, { kind: "typed-list-taken", key: TYPED_LIST_KEY })
          .catch(() => null);
        const held = !say || typeof digest !== "string" ? null : await heldText(field);
        if (typeof held === "string" && held !== "" && heldDigest(held) === digest) {
          const description = await describeElement(field, -1, null).catch(() => null);
          if (description && names.length < 3) names.push(clickedName(description, withheld));
        }
      }
    } finally {
      await list.dispose().catch(() => {});
    }
    if (!names.length) return null;
    const fields = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
    return names.length === 1
      ? `${fields} still holds what was typed: none of its suggestions is chosen.`
      : `${fields} still hold what was typed: none of their suggestions is chosen.`;
  })().catch(() => null), null);
}

// A prompt's label, with its category and tab, fits the approval's label
// bound (240 bytes): each of the control's names is cut on its own, and the
// fields a form step sends take the rest of it.
const PROMPT_NAME_BYTES = 44;

// `value` cut to `maxBytes` of UTF-8 between characters, ending in "…" when cut.
function boundedBytes(value, maxBytes) {
  const text = String(value || "");
  if (Buffer.byteLength(text) <= maxBytes) return text;
  let kept = "";
  let bytes = Buffer.byteLength("\u2026");
  for (const character of text) {
    const size = Buffer.byteLength(character);
    if (bytes + size > maxBytes) break;
    kept += character;
    bytes += size;
  }
  return `${kept.trimEnd()}\u2026`;
}

// The fields a form step sends as a prompt lists them in `maxBytes`: every
// name when the page named them all and they fit (the prompt wraps), else as
// many whole names as fit, then how many more of its `count` it sends ("and 2
// more"), so a form with more fields than the page names never reads as
// complete.
function sentFieldsText({ names, count }, maxBytes) {
  const all = names.join(", ");
  if (all && count === names.length && Buffer.byteLength(all) <= maxBytes) return all;
  const listed = [];
  for (const name of names) {
    const rest = count - listed.length - 1;
    const text = [...listed, name].join(", ") + (rest > 0 ? ` and ${rest} more` : "");
    if (Buffer.byteLength(text) > maxBytes) break;
    listed.push(name);
  }
  const more = count - listed.length;
  if (listed.length === 0) return count === 1 ? "1 field" : `${count} fields`;
  return more > 0 ? `${listed.join(", ")} and ${more} more` : listed.join(", ");
}

// The control's name in a prompt, the text it shows first and each name cut
// on its own, and for a step that sends a form the fields it sends, never
// their values: `Submit order · Sends: Customer name, Telephone`. The fields
// take what the label's bound leaves after the step's category
// (`categoryTitle`), the tab's name in one of Octo's own tabs, and the
// control's name, so a seven-field form lists all seven.
function promptLabel(description, fallback, sent = NO_SENT_FIELDS, categoryTitle = "") {
  const { shown, other } = controlNames(description);
  const name = !shown
    ? fallback
    : other
      ? `${boundedBytes(shown, PROMPT_NAME_BYTES)} (also called "${boundedBytes(other, PROMPT_NAME_BYTES)}")`
      : boundedBytes(shown, 2 * PROMPT_NAME_BYTES);
  if (sent.names.length === 0) return name;
  const lead = `${name} \u00b7 Sends: `;
  const around = [categoryTitle, inAgentTab() ? tabName(activePageId) : ""]
    .filter(Boolean)
    .map((part) => `${part}: `)
    .join("");
  const room = approvalProtocol.maxLabelBytes - Buffer.byteLength(around) - Buffer.byteLength(lead);
  return `${lead}${sentFieldsText(sent, room)}`;
}

// A list's own name, masked, for a choice: its label ("Start") or its title,
// never the option it holds or its options, which are values. Empty when it
// has none.
function listOwnName(description) {
  const target = policyTarget(description);
  const name = [target.ariaLabel, target.title]
    .map((value) => String(value || "").replace(/\s+/g, " ").trim())
    .find((value) => value && !actionPolicy.isPlaceholderName(value));
  return name ? maskedDisplayText(name) : "";
}

// A choice in a prompt: the option, then the list it is in by the list's own
// name, each cut on its own (`São Bento · In: Start`), or the option alone
// for a list with no name of its own.
function choicePromptLabel(description, option) {
  const list = listOwnName(description);
  const name = boundedBytes(maskedDisplayText(option), 2 * PROMPT_NAME_BYTES);
  return list ? `${name} \u00b7 In: ${boundedBytes(list, PROMPT_NAME_BYTES)}` : name;
}

// Runs inside the page through Playwright, with fieldListRulesInPage's rules
// joined in front (FIELD_ROWS_IN_PAGE), so it must not use anything from this
// file's scope. The rows of the list the focused field opened as a person
// typed (fieldListRulesInPage) that are no control and hold none
// (`request.selector`): a planner's stops drawn as plain rows. Empty for
// anything else.
function fieldRowsInPage(rules, request) {
  try {
    const field = rules.focusedField(document);
    const selector = String((request && request.selector) || "");
    if (!field || !selector) return null;
    const rows = rules.listOf(field).rows.filter((row) => !row.matches(selector) && !row.querySelector(selector));
    return rows.length ? rows : null;
  } catch (_) {
    return null;
  }
}
const FIELD_ROWS_IN_PAGE = new Function(
  "...args",
  `return (${fieldRowsInPage})((${fieldListRulesInPage})(), ...args);`,
);

// The rows fieldRowsInPage finds, as handles a reading lists after the
// page's controls; none when the page cannot say in time.
async function fieldRowsOf(page) {
  try {
    const found = await within(
      FIELD_READ_MS,
      page.evaluateHandle(FIELD_ROWS_IN_PAGE, { kind: "field-rows", selector: INTERACTIVE_SELECTOR }),
      null,
    );
    if (!found || typeof found.getProperties !== "function") return [];
    const rows = [];
    for (const handle of (await found.getProperties()).values()) {
      const element = handle.asElement();
      if (element) rows.push(element);
      else await handle.dispose().catch(() => {});
    }
    await found.dispose().catch(() => {});
    return rows;
  } catch (_) {
    return [];
  }
}

// A reading's record of the controls it leaves out: the ones the page hides
// (`hidden`: each with its names for the secret-screen check, why the shown
// rule left it out, whether it is a form field and whether it sits in the
// page's menu, header or footer), the
// ones a person can see that the full list has no room for (`full`: each also
// with the name a reading would list it by), how many
// lie past the controls a reading judges (`unjudged`), and how many are a
// cookie notice's accept (`accepts`). Before it a reading gave one number for
// all of them, and a planner page whose reading listed its menu's 11 controls
// with "95 left out" could not say whether the planner's fields were among
// the 95 (a local test, Nov 20).
function leftOutRecord() {
  return { hidden: [], full: [], unjudged: 0, accepts: 0 };
}
const HIDDEN_WHYS = new Set(["marked", "unrendered", "unreachable"]);
function leftOutFacts(entry) {
  return {
    name: entry && typeof entry.name === "string" ? entry.name.slice(0, 4_000) : "",
    label: entry && typeof entry.label === "string" ? entry.label.slice(0, MAX_LABEL_CHARS) : "",
    why: entry && HIDDEN_WHYS.has(entry.why) ? entry.why : "",
    field: Boolean(entry && entry.field === true),
    framed: Boolean(entry && entry.framed === true),
  };
}

// Defaults for the bulk transfer only. Restore the attributes before the
// normal description and fingerprint checks. The existing policy and name
// readers already restore their own defaults and validate every value.
const CONTROL_ATTRIBUTES = {
  expanded: null, area: "", optionCount: null, disabled: false, checked: false, selected: false,
  role: "", idAttribute: "", ariaLabel: "", ariaLabelledBy: "", ariaLabelledByText: "",
  placeholder: "", nameAttribute: "", titleAttribute: "", valueAttribute: "", href: "",
  inputType: "", autocomplete: "", inputMode: "", formAction: "", formMethod: "",
  formTarget: "", formEnctype: "", formActionText: "", labels: "",
};
const CONTROL_DEFAULTS = {
  attributes: Object.entries(CONTROL_ATTRIBUTES),
  policy: Object.entries(policyFactsOf({})),
  hints: Object.entries(nameHintsOf({})),
};

// The controls a person can see, in document order. Snapshots and actions
// both index this list, so an index means the same control in both. The page
// is asked once for its controls and once to judge and describe them all
// (listInPage): asking for each control on its own would send the describer
// again for every one, which takes seconds on a page with a few hundred
// links, and a click or a choice reads the page twice (its check, then its
// result). `hiddenNames` collects a name for each control a person cannot
// see, and `leftNames` one for each control shown but left out, or past the
// controls judged (empty): neither is in the list, both count for the
// secret-screen check and in `omittedControls`. A cookie notice's accept is
// left out too, so no step can target it: Octo never accepts cookies, and a
// turn that saw one listed pressed it, was refused, and stopped there.
// `accepts` collects them, for the browser's own decline of the notice
// (declineCookieBanner), which looks for its refusal beside them. `left`
// (leftOutRecord) takes what each control left out is and why, for the
// reading's split of that count. `within`, a handle on a part of the page,
// reads that part's controls alone, with no rows of a field's list: the
// browser's own decline reads a notice's settings so (declineCookieBanner),
// where the page's controls before the notice could take all of the list's
// room. Its entries' indices are its own, never a snapshot's.
async function collectInteractiveElements(page, hiddenNames = null, leftNames = null, accepts = null, left = null, within = null) {
  const request = {
    sources: PAGE_POLICY_SOURCES, limit: MAX_INTERACTIVE_ELEMENTS, defaults: CONTROL_DEFAULTS,
    omitted: Boolean(hiddenNames || leftNames || left),
  };
  // On large pages, inspect Playwright's original array in its isolated
  // world. Only the listed elements need individual handles in the main
  // world. Keep the same array through adoption, never look them up again by
  // position on a document that may already have changed.
  let selection = null;
  const select = async (group) => {
    // Chromium already describes short arrays on the handle. Use that
    // hint only to take the ordinary path, which counts the actual handles.
    // Always measure before selecting or accounting for omitted controls.
    const hint = /^Array\((\d+)\)$/.exec(group.preview());
    if (hint && Number(hint[1]) <= MAX_INTERACTIVE_ELEMENTS) return null;
    const count = await group.evaluate((elements) => elements.length);
    if (count <= MAX_INTERACTIVE_ELEMENTS) return null;
    // The withholding mark lives on the main-world document. An isolated
    // look cannot see it, so never use one for a marked or unreadable page.
    if (await documentWithheld(page)) return null;
    const judged = Math.min(count, MAX_JUDGED_CONTROLS);
    const encoded = await group.evaluate(DESCRIBE_ALL_IN_PAGE, { ...request, judged }).catch(() => null);
    if (!encoded) return null;
    const entries = JSON.parse(encoded);
    if (!Array.isArray(entries) || entries.length !== judged) return null;
    const indices = [];
    for (let i = 0; i < entries.length; i += 1) {
      if (entries[i]?.shown === true && !entries[i].left) indices.push(i);
    }
    const subset = await group.evaluateHandle((elements, indices) => indices.map((i) => elements[i]), indices);
    selection = { count, entries, indices };
    return subset;
  };
  const matches = within
    ? await (async () => within.$$(INTERACTIVE_SELECTOR))().catch(() => [])
    : typeof chromium._instafyControlHandles === "function"
      ? await chromium._instafyControlHandles(page, INTERACTIVE_SELECTOR, select)
      : await page.locator(INTERACTIVE_SELECTOR).elementHandles();
  const count = selection?.count ?? matches.length;
  const unjudged = Math.max(0, count - MAX_JUDGED_CONTROLS);
  if (leftNames) {
    for (let i = 0; i < unjudged; i += 1) leftNames.push("");
  }
  if (left) left.unjudged = unjudged;
  let handles, described;
  if (selection) {
    if (matches.length !== selection.indices.length) throw new Error("The page's controls changed while reading");
    handles = new Array(selection.entries.length);
    selection.indices.forEach((ordinal, index) => { handles[ordinal] = matches[index]; });
    described = selection.entries;
  } else {
    // Plain list rows follow the page's controls. Keep the regular bulk
    // evaluation for focused fields, scoped notices and stock Playwright.
    handles = [...matches.slice(0, MAX_JUDGED_CONTROLS), ...(within ? [] : await fieldRowsOf(page))];
    described = handles.length
      ? await page.evaluate(DESCRIBE_ALL_IN_PAGE, { ...request, elements: handles }).catch(() => null)
      : [];
  }
  // A page that could not answer for all of them at once is asked for each
  // control on its own, in page order.
  const together = Array.isArray(described) && described.length === handles.length;
  const elements = [];
  for (let ordinal = 0; ordinal < handles.length; ordinal += 1) {
    const entry = together ? described[ordinal] ?? null : undefined;
    const name = entry && typeof entry.name === "string" ? entry.name.slice(0, 4_000) : "";
    if (entry && entry.shown === false) {
      if (hiddenNames) hiddenNames.push(name);
      if (left) left.hidden.push(leftOutFacts(entry));
      continue;
    }
    // The list holds at most MAX_INTERACTIVE_ELEMENTS, whatever the page answered.
    if ((entry && entry.left === true) || elements.length >= MAX_INTERACTIVE_ELEMENTS) {
      if (leftNames) leftNames.push(name);
      if (left) left.full.push(leftOutFacts(entry));
      continue;
    }
    const locator = handles[ordinal];
    // The shown rule in describeInPage covers what Playwright's isVisible
    // checks (rendered, visibility visible, a box with a size).
    const attributes = entry?.shown === true ? { ...CONTROL_ATTRIBUTES, ...entry } : entry;
    const description = await describeElement(locator, elements.length, hiddenNames, attributes, left);
    if (!description) {
      continue;
    }
    if (isConsentAccept(description, page.url())) {
      if (leftNames) leftNames.push(name || description.label);
      if (accepts) accepts.push({ locator, description });
      if (left) left.accepts += 1;
      continue;
    }
    elements.push({ locator, description });
  }
  return elements;
}

// A button, link or toggle the action policy refuses as a cookie or consent
// notice's accept (`step_refused_consent`): only one the describer found in a
// notice, never a field or a list.
function isConsentAccept(description, pageUrl) {
  if (description.policy?.consentContext !== true) return false;
  const tag = String(description.tag || "").toLowerCase();
  const type = String(description.inputType || "").toLowerCase();
  if (tag === "select" || tag === "textarea" ||
    (tag === "input" && !["button", "submit", "image", "reset", "checkbox", "radio"].includes(type))) return false;
  const step = classifyStep("click", description, { pageUrl });
  return step.verdict === "refuse" && step.category === "consent";
}

function snapshotFingerprint(url, interactive) {
  // A restored conversation must observe again after human input or a new
  // control lease, even when the URL and element descriptors are unchanged.
  const { ownerId, runId } = approvalProtocol.authority();
  const elements = interactive.map(({ description }) => ({
    index: description.index,
    tag: description.tag,
    role: description.role,
    idAttribute: description.idAttribute,
    ariaLabel: description.ariaLabel,
    ariaLabelledBy: description.ariaLabelledBy,
    ariaLabelledByText: description.ariaLabelledByText,
    placeholder: description.placeholder,
    nameAttribute: description.nameAttribute,
    titleAttribute: description.titleAttribute,
    valueAttribute: description.valueAttribute,
    labels: description.labels,
    text: description.text,
    shownText: description.shownText,
    href: description.href,
    inputType: description.inputType,
    autocomplete: description.autocomplete,
    inputMode: description.inputMode,
    formAction: description.formAction,
    formMethod: description.formMethod,
    formTarget: description.formTarget,
    formEnctype: description.formEnctype,
    formActionText: description.formActionText,
    policy: description.policy,
    nameHints: stableNameHints(description),
  }));
  return crypto
    .createHash("sha256")
    .update(JSON.stringify({ ownerId, runId, pageId: activePageId, url, elements }))
    .digest("hex");
}

function targetFingerprint(description) {
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        pageId: activePageId,
        tag: description.tag,
        role: description.role,
        idAttribute: description.idAttribute,
        ariaLabel: description.ariaLabel,
        ariaLabelledBy: description.ariaLabelledBy,
        ariaLabelledByText: description.ariaLabelledByText,
        placeholder: description.placeholder,
        nameAttribute: description.nameAttribute,
        titleAttribute: description.titleAttribute,
        valueAttribute: description.valueAttribute,
        labels: description.labels,
        text: description.text,
        shownText: description.shownText,
        href: description.href,
        inputType: description.inputType,
        autocomplete: description.autocomplete,
        inputMode: description.inputMode,
        formAction: description.formAction,
        formMethod: description.formMethod,
        formTarget: description.formTarget,
        formEnctype: description.formEnctype,
        formActionText: description.formActionText,
        policy: description.policy,
        nameHints: stableNameHints(description),
      }),
    )
    .digest("hex");
}

// A field the person may be asked to fill (request_human_input).
const EDITABLE_FIELD_TAGS = new Set(["input", "textarea", "select"]);
const BUTTON_INPUT_TYPES = new Set(["button", "submit", "reset", "image"]);

// Whether a control a pause highlights is one the person fills in (a text
// box, a list, a check box) rather than one they press (a button, a link, an
// input drawn as a button): its label in the hand-off says which.
function isFilledField(description) {
  return (
    EDITABLE_FIELD_TAGS.has(description.tag) &&
    !(description.tag === "input" && BUTTON_INPUT_TYPES.has(String(description.inputType || "").toLowerCase()))
  );
}

// What a pause may hand the person, by what pressing the control does (the
// action policy's category). A sign-in, a payment or a booking's final
// button, a cookie notice's own choices and a control that opens a part of
// the page are theirs to press. A control that may show or change a secret is
// never handed over in this browser: the next reading would show Octo the
// value. Nor is a step the browser asks the person about before Octo takes it
// (deleting, sharing, moving money or ownership, sending a message,
// downloading): a highlight says nothing of what it does, so Octo asks in
// words first.
const PAUSE_SECRET_CATEGORIES = new Set(["reveal_secret", "may_show_secret", "credential"]);
const PAUSE_ASK_FIRST_CATEGORIES = new Set(["destructive", "permission", "transfer", "message", "download"]);

// A cookie notice's own settings, by the whole of a control's words, and the
// words that name a notice anywhere in them ("Cookie settings", "Privacy
// choices").
const NOTICE_SETTINGS_EXACT = /^(?:customi[sz]e|settings|preferences|options|more\s+options|manage(?:\s+(?:preferences|options|choices|settings))?|einstellungen|anpassen|verwalten|param[èe]tres|personnaliser|configurar|configuraci[óo]n|preferencias|personalizar|gestionar|impostazioni|personalizza|preferenze|defini[çc][õo]es|prefer[êe]ncias|instellingen|aanpassen|voorkeuren)$/iu;
const NOTICE_NAMED = new RegExp(`(?:${CONSENT_NAMES_SOURCE})`, "iu");

// A cookie notice's own choice, as a pause names it: a control inside the
// notice that refuses it (the policy's `consentRejection` or a dismissal),
// accepts only what is needed (`consentLimited`), or opens its settings, by
// words that name the notice or its settings. Its accept is never listed, so
// never highlighted. Anything else beside a notice, or in a small part of a
// page that speaks of cookies (a booking's "Book now" over "you agree to our
// cookie policy"), is a step of the person's, and a pause names it so: the
// person must never press a booking's button taking it for a notice's.
function isCookieChoice(description, pageUrl) {
  if (description.policy?.consentContext !== true) return false;
  const step = classifyStep("click", description, { pageUrl });
  if (step.consentRejection === true || step.consentLimited === true || step.category === "dismiss") return true;
  if (!["navigation", "change"].includes(step.category)) return false;
  const labels = actionPolicy.stepLabels(policyTarget(description));
  return [labels.visible, labels.accessible, description.label]
    .map((name) => String(name || "").trim())
    .some((name) => name && (NOTICE_NAMED.test(name) || NOTICE_SETTINGS_EXACT.test(name)));
}

// What a pause tells the run, by what it highlights: fields only are a
// sign-in or a form's details (human_input_required); a cookie notice's own
// choices are the person's choice on it (cookie_notice_required); anything
// else with a button or a link is a step only the person takes, such as a
// booking's or a payment's final button (human_step_required). The runtime
// words the person's reply from the code, never from the page.
function humanInputKind(selected, pageUrl) {
  if (selected.every(({ description }) => isFilledField(description))) {
    return { code: "human_input_required", wait: "filling the highlighted fields" };
  }
  if (selected.every(({ description }) => isCookieChoice(description, pageUrl))) {
    return { code: "cookie_notice_required", wait: "answering the highlighted cookie notice", kind: "cookies" };
  }
  return { code: "human_step_required", wait: "doing the highlighted step" };
}

// One editable field as a pause on fields checks it: its index, label and
// kind, and where its form sends, on the page's address. Unlike a snapshot's
// fingerprint, nothing else on the page is in it, so controls a page adds or
// changes elsewhere after it loads (a passkey button, a banner) leave it as it
// was.
function fieldFingerprint(url, description) {
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        pageId: activePageId,
        url,
        index: description.index,
        label: description.label,
        tag: description.tag,
        role: description.role,
        inputType: description.inputType,
        formAction: description.formAction,
        formMethod: description.formMethod,
      }),
    )
    .digest("hex");
}

// Records the editable fields a snapshot of the page the person chose shows,
// for request_human_input (approvalProtocol.recordObservedFields). Octo's own
// tabs are for reading and never ask the person to fill a field. Without the
// record, a pause checks the whole page, as before.
function recordObservedFields(snapshotId, url, interactive) {
  if (inAgentTab()) return;
  const fields = interactive
    .filter(({ description }) => EDITABLE_FIELD_TAGS.has(description.tag))
    .slice(0, approvalProtocol.maxObservedFields)
    .map(({ description }) => ({ index: description.index, field: fieldFingerprint(url, description) }));
  if (!fields.length) return;
  try {
    approvalProtocol.recordObservedFields(snapshotId, fields);
  } catch (_) {
    // The pause checks the whole page instead.
  }
}

// Records the controls a reading lists, each by its target fingerprint, a
// fingerprint of the text around it (aroundTextInPage: its card, its form's
// labels) and the name the reading gave it, in any tab: a step is judged by
// its own control against it (targetLocator), whether it asks the person or
// not, as a step the person said yes to is judged by the control they were
// asked about. Only the latest reading is kept; a step that names another
// checks the whole page, as before.
async function recordObservedControls(page, snapshotId, url, interactive, names) {
  const arounds = interactive.length === 0 ? [] : await page
    .evaluate(AROUND_ALL_IN_PAGE, {
      kind: "around-all",
      elements: interactive.map(({ locator }) => locator),
      maxChars: AROUND_TEXT_MAX_CHARS,
    })
    .catch(() => null);
  const aroundOf = (index) => {
    const around = Array.isArray(arounds) && arounds.length === interactive.length ? arounds[index] : null;
    return typeof around === "string" ? approvalProtocol.sha256(around.slice(0, AROUND_TEXT_MAX_CHARS)) : null;
  };
  try {
    approvalProtocol.recordObservedControls(snapshotId, {
      address: approvalProtocol.sha256(url),
      pageId: activePageId,
      controls: interactive.map(({ description }, index) => ({
        target: targetFingerprint(description),
        around: aroundOf(index),
        name: typeof names[index] === "string" ? names[index] : "",
      })),
    });
  } catch (_) {
    // A step checks the whole page instead.
  }
}

// Whether the fields a pause highlights are the ones Octo saw in the snapshot
// it names: each at its index with the same label and kind, in a form that
// sends to the same place, on the same address. The rest of the page may have
// changed since. A snapshot with no
// record of those fields is checked whole, as every step is.
function humanInputFieldsAsObserved(url, interactive, body) {
  const observed = approvalProtocol.observedFields(body.snapshotId);
  if (observed && body.indices.every((index) => observed.has(index))) {
    return body.indices.every((index) => {
      const entry = interactive[index];
      return Boolean(entry) && observed.get(index) === fieldFingerprint(url, entry.description);
    });
  }
  return snapshotFingerprint(url, interactive) === body.snapshotId;
}

// What the model reads about one control. Empty fields are left out to keep
// the observation small; the box stays internal, where the visible cursor
// uses it. A select says which option it holds (`chosen`), as a person sees it
// closed, and how many options it has (`options`), so the one it holds never
// reads as the whole list; `choose` sets it by any option's label. A control
// that is on says so (`checked`, `selected`), as one the page turned off does
// (`disabled`): each is there only when it is true.
function publicElementDescription(description) {
  const entry = { index: description.index, label: description.label, tag: description.tag };
  for (const field of ["role", "href", "inputType", "autocomplete", "area", "chosen"]) {
    if (typeof description[field] === "string" && description[field]) {
      entry[field] = description[field];
    }
  }
  if (Number.isSafeInteger(description.options) && description.options >= 0) {
    entry.options = description.options;
  }
  if (typeof description.expanded === "boolean") {
    entry.expanded = description.expanded;
  }
  for (const field of ["checked", "selected", "disabled"]) {
    if (description[field] === true) entry[field] = true;
  }
  return entry;
}

// A masked link on the page's own site, as its path. Masking keeps the scheme
// and host, so the path is a suffix of what would be shown in full.
function sameSitePath(pageOrigin, href) {
  if (!pageOrigin || typeof href !== "string" || !href.startsWith(pageOrigin)) {
    return href;
  }
  const rest = href.slice(pageOrigin.length);
  return /^[/?#]/.test(rest) ? rest : href;
}

function pageOriginOf(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : null;
  } catch (_) {
    return null;
  }
}

// Runs inside the page, from @instafy/browser-action-policy/pageCapture: every
// check returns a boolean and a failure returns null, so the page is withheld.
const pageSecretSignalsInPage = pageCapture.pageSecretSignalsInPage;

// Runs inside the page. The mark is a non-configurable property, so page
// scripts cannot remove it; a document that refuses new properties counts as
// marked.
function documentWithheldInPage(request) {
  const key = Symbol.for(request.key);
  return Object.getOwnPropertyDescriptor(document, key) !== undefined || !Object.isExtensible(document);
}

function withholdDocumentInPage(request) {
  const key = Symbol.for(request.key);
  if (Object.getOwnPropertyDescriptor(document, key) === undefined) {
    Object.defineProperty(document, key, { value: true });
  }
  return Object.getOwnPropertyDescriptor(document, key) !== undefined;
}

// The main frame's loader id names one loaded document. It changes on every
// new document and stays across same-document history changes; page scripts
// cannot set it. Null when it cannot be read.
async function documentIdentity(page) {
  try {
    const response = await pageInfo(page, "Page.getFrameTree");
    const loaderId = String(response?.frameTree?.frame?.loaderId || "");
    return /^[A-Za-z0-9_-]{1,128}$/.test(loaderId) ? loaderId : null;
  } catch (_) {
    return null;
  }
}

// True when a key change or "may show a secret" step ran on another document
// of this run and this is the first snapshot since: the page the step opened,
// however late it loaded. That document is marked and the record cleared.
// An unknown document stays withheld and keeps the record.
async function carriedWithholding(page) {
  // Only the page the person chose runs credential steps (Octo's own tabs
  // refuse them), so the record is that page's. Another tab neither uses nor
  // clears it.
  if (inAgentTab()) {
    return false;
  }
  const afterDocument = approvalProtocol.withholdNextDocumentAfter();
  if (afterDocument === null) {
    return false;
  }
  const current = await documentIdentity(page);
  if (current === null) {
    return true;
  }
  if (current === afterDocument) {
    // Still the page the step ran on, which the step marked itself.
    return false;
  }
  if (await withholdDocument(page)) {
    approvalProtocol.clearWithholdNextDocument();
  }
  return true;
}

async function pageSecretSignals(page) {
  const signals = await page.evaluate(pageSecretSignalsInPage, PAGE_POLICY_SOURCES).catch(() => null);
  if (!signals || typeof signals !== "object") {
    return null;
  }
  return {
    credentialContext: signals.credentialContext === true,
    secretField: signals.secretField === true,
    secretCode: signals.secretCode === true,
    maskedNearReveal: signals.maskedNearReveal === true,
  };
}

async function documentWithheld(page) {
  const withheld = await page
    .evaluate(documentWithheldInPage, { kind: "withheld-read", key: WITHHELD_DOCUMENT_KEY })
    .catch(() => null);
  // Anything but a plain "no" withholds the page.
  return withheld !== false;
}

async function withholdDocument(page) {
  const marked = await page
    .evaluate(withholdDocumentInPage, { kind: "withheld-mark", key: WITHHELD_DOCUMENT_KEY })
    .catch(() => false);
  return marked === true;
}

// A page is read in several steps, and it can change documents in between: a
// timed redirect that commits while the text is read, or a load the step's
// document guard does not see (a page restored from the back/forward cache,
// an activated prerender, a navigation a service worker answers). So the page
// is checked against the link-only list when the read starts and again once
// everything is read, and a read that ended on another site than it started
// on reports nothing.
function assertReadStayedOnOneSite(page, startUrl) {
  refuseLinkOnlyPage(page);
  if (approvalProtocol.normalizedOrigin(page.url()) !== approvalProtocol.normalizedOrigin(startUrl)) {
    throw new Error(
      "The page moved on to another site while Octo read it, so nothing was read. Take a fresh snapshot.",
    );
  }
}

// A page's text past this many characters is read from where it is scrolled
// to (shownTextInPage), and lines around it say what is left out and how to
// read it, within MAX_VISIBLE_TEXT_CHARS.
const TEXT_MARKER_CHARS = 300;
const TEXT_WINDOW_CHARS = MAX_VISIBLE_TEXT_CHARS - TEXT_MARKER_CHARS;
// Marks the window in the text while it is masked, so the window is masked
// as the whole text is (a key word above it still counts). It is a line of
// its own, a noncharacter no page text holds and no rule masks.
const TEXT_WINDOW_MARK = "\uFFFF\n";

// The page's answer (shownTextInPage), bounded; null when it is not one. A
// marker names a frame by its site, an address the page's text never holds.
const MAX_TEXT_MARKERS = 50;
const FRAME_MARKER_PATTERN = /^\[frame not read: \S{1,253}\]$/;
function shownTextOf(raw) {
  if (!raw || typeof raw !== "object" || typeof raw.text !== "string") return null;
  const text = raw.text.slice(0, MAX_VISIBLE_TEXT_CHARS * 5);
  const offset = (value) => (Number.isSafeInteger(value) && value >= 0 ? Math.min(value, text.length) : 0);
  const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : 0);
  const start = offset(raw.start);
  return {
    text,
    start,
    end: Math.max(start, offset(raw.end)),
    above: count(raw.above),
    below: count(raw.below),
    more: raw.more === true,
    beyond: raw.beyond === true,
    scrollBy: Number.isSafeInteger(raw.scrollBy) && raw.scrollBy > 0 ? Math.min(raw.scrollBy, MAX_SCROLL_DELTA) : null,
    markers: Array.isArray(raw.markers)
      ? raw.markers.slice(0, MAX_TEXT_MARKERS).map((marker) => (typeof marker === "string" && FRAME_MARKER_PATTERN.test(marker) ? marker : ""))
      : [],
  };
}

function aboutCharacters(count) {
  const rounded = count >= 1_000 ? Math.round(count / 100) * 100 : count;
  return rounded.toLocaleString("en-US");
}

// The frames' markers, put in where their placeholders hold their place
// (shownTextInPage), once the text around them is masked; a placeholder cut
// short, or one with no marker, leaves nothing.
function withFrameMarkers(text, shown) {
  const markers = shown ? shown.markers : [];
  return text.replace(/\uFFFE(?:([\uE000-\uE0FF])\uFFFE*)?/g, (_, mark) =>
    (mark ? markers[mark.charCodeAt(0) - 0xE000] || "" : ""));
}

// The text a reading returns: all of it when it fits, else the window the
// page chose, masked as the whole text was (`masked`), between lines that say
// how much is left out above and below and how to scroll to it. When the
// window cannot be masked exactly as the whole text was, the text is read from
// its top instead. A page whose part in view is further down than a reading
// reaches says so.
function readingText(masked, shown, mask) {
  const cutLine = (below, more, scrollBy, beyond) =>
    beyond
      ? "[Text cut here: the part of the page in view is further down than a reading reaches.]"
      : `[Text cut here: ${
        below > 0 ? `${more ? "over" : "about"} ${aboutCharacters(below)} more characters` : "more text follows"
      }.${scrollBy ? ` Scroll down (y: ${scrollBy}) to read on.` : ""}]`;
  const fromTop = () => {
    if (masked.length <= MAX_VISIBLE_TEXT_CHARS) return masked;
    const cut = masked.lastIndexOf("\n", TEXT_WINDOW_CHARS);
    const end = cut > TEXT_WINDOW_CHARS / 2 ? cut : TEXT_WINDOW_CHARS;
    return `${masked.slice(0, end)}\n${cutLine(masked.length - end, shown ? shown.more : false, null, false)}`;
  };
  if (!shown || (shown.start === 0 && shown.end >= shown.text.length && shown.above === 0 && !shown.more)) {
    return fromTop();
  }
  const raw = shown.text;
  // The end mark starts the line after the window, when there is one.
  const end = raw[shown.end] === "\n" ? shown.end + 1 : shown.end;
  const marked = `${raw.slice(0, shown.start)}${TEXT_WINDOW_MARK}${raw.slice(shown.start, end)}${TEXT_WINDOW_MARK}${raw.slice(end)}`;
  let parts;
  try {
    parts = mask(marked).split(TEXT_WINDOW_MARK);
  } catch (_) {
    parts = [];
  }
  if (parts.length !== 3 || parts.join("") !== masked) return fromTop();
  const shownWindow = parts[1].replace(/\n$/, "").slice(0, TEXT_WINDOW_CHARS);
  return [
    ...(shown.above > 0 ? [`[Text above not shown: about ${aboutCharacters(shown.above)} characters. Scroll up to read it.]`] : []),
    shownWindow,
    ...(shown.below > 0 || shown.more ? [cutLine(shown.below, shown.more, shown.scrollBy, shown.beyond)] : []),
  ].join("\n");
}

// Set once the browser declined a page's cookie banner in this step
// (declineCookieBanner): the step's activity says so (`declined: "cookies"`),
// and the turn's Details list it.
let declinedCookies = false;
// The guard of the step that is running (guardStepDocuments), for a press the
// browser makes while it reads the page.
let runningStepGuard = null;
// How long the browser's own press of a banner's refusal may wait for it.
const DECLINE_CLICK_TIMEOUT_MS = 2_000;

// Runs inside the page through Playwright, so it must not use anything from
// this file's scope. Whether `element` and one of `request.others` sit in one
// cookie banner: the nearest container that holds both, below the page's
// body, is a small part of the page, never a section that only happens to
// hold two, and that banner speaks of cookies or of tracking. It, or a
// container around it, is named after cookies (its id, class, label or test
// id, or a dialog's title), or its own words name cookies or tracking as a
// site's technology ("Website-Tracking-Technologien", in a notice that never
// says "cookie"): its text and that of the small containers around it, up to
// its dialog. A dialog that speaks only of privacy or consent (a policy to
// accept, a consent form) is no cookie banner, though its buttons are judged
// as a banner's (the describer's consent context), nor is one about a tracker
// or a tool that tracks. In a notice's own settings, which the browser showed
// by pressing the settings button of a banner found so (`request.settings`),
// that container sits in the notice those settings belong to
// (`request.root`, which held them hidden before the press:
// noticeSettingsInPage), whatever its size: the banner's words were read
// already, and the settings hold every purpose's text. A dialog the press
// showed outside that notice is never its settings.
function cookieBannerInPage(element, request) {
  const doc = element.ownerDocument;
  const roots = [doc.body, doc.documentElement];
  const up = (node) => node.assignedSlot || node.parentElement || (node.parentNode && node.parentNode.host) || null;
  const holds = (container, node) => {
    for (let current = node, depth = 0; current && depth < 512; current = up(current), depth += 1) {
      if (current === container) return true;
    }
    return false;
  };
  const others = Array.isArray(request && request.others) ? request.others : [];
  let banner = null;
  for (let node = up(element), depth = 0; node && node.nodeType === 1 && !roots.includes(node) && depth < 16; node = up(node), depth += 1) {
    if (others.some((other) => other && holds(node, other))) {
      banner = node;
      break;
    }
  }
  if (request && request.settings === true) {
    const root = request.root;
    return Boolean(banner && root && root.nodeType === 1 && holds(root, banner));
  }
  if (!banner || typeof banner.textContent !== "string" || banner.textContent.length > 4_000) return false;
  const cookieName = /cookie/i;
  // Tracking named as a site's technology ("tracking technologies",
  // "Website-Tracking-Technologien", "tracking pixels"): never a tracker a
  // person owns, a tool or service that tracks time or a parcel, or a
  // parcel's tracking number.
  const cookieText = /\bcookies?\b|\btracking[\s-]*(?:technolog|pixel)/i;
  const labelledText = (node) => String(node.getAttribute("aria-labelledby") || "")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 8)
    .map((id) => {
      const root = typeof node.getRootNode === "function" ? node.getRootNode() : doc;
      const labelled = (root && typeof root.getElementById === "function" ? root.getElementById(id) : null) || doc.getElementById(id);
      return (labelled && labelled.textContent) || "";
    })
    .join(" ")
    .slice(0, 400);
  const dialogSelector = "dialog, [role=dialog], [role=alertdialog], [aria-modal=true]";
  let ownText = true;
  for (let node = banner, depth = 0; node && node.nodeType === 1 && !roots.includes(node) && depth < 16; node = up(node), depth += 1) {
    const named = [
      ...["id", "class", "aria-label", "data-testid"].map((name) => node.getAttribute(name) || ""),
      labelledText(node),
    ].join(" ").slice(0, 800);
    if (cookieName.test(named)) return true;
    const dialog = typeof node.matches === "function" && node.matches(dialogSelector);
    if (ownText) {
      const text = typeof node.textContent === "string" ? node.textContent : "";
      if ((node === banner || text.length <= 1_500) && cookieText.test(text)) return true;
      const heading = dialog && typeof node.querySelector === "function"
        ? node.querySelector("h1, h2, h3, h4, h5, h6, [role=heading]")
        : null;
      if (heading && cookieText.test(String(heading.textContent || "").slice(0, 400))) return true;
      // The banner's text ends at its dialog, or where a container around it
      // is no small part of the page any more.
      if (dialog || text.length > 1_500) ownText = false;
    }
  }
  return false;
}

// Runs inside the page through Playwright, so it must not use anything from
// this file's scope. Where a notice's settings button (`element`) keeps the
// settings it shows, when the page holds them already, hidden, as a consent
// manager draws them. Its banner is the nearest container around it that
// holds one of `request.others` (the notice's accepts); each container around
// that banner, below the page's body, named after a notice (its id, class,
// label or test id, by `request.names`) is a place they may be. For each,
// nearest first: the names of the hidden buttons it holds outside the banner,
// and whether it holds a sign-in, password, code or payment field. With
// `request.level`, the container at that place instead, or null. Only names
// and attributes are read, never a field's value.
function noticeSettingsInPage(element, request) {
  const doc = element.ownerDocument;
  const roots = [doc.body, doc.documentElement];
  const up = (node) => node.assignedSlot || node.parentElement || (node.parentNode && node.parentNode.host) || null;
  const holds = (container, node) => {
    for (let current = node, depth = 0; current && depth < 512; current = up(current), depth += 1) {
      if (current === container) return true;
    }
    return false;
  };
  const others = Array.isArray(request && request.others) ? request.others : [];
  const level = request && Number.isInteger(request.level) ? request.level : null;
  const places = [];
  let banner = null;
  for (let node = up(element), depth = 0; node && node.nodeType === 1 && !roots.includes(node) && depth < 16; node = up(node), depth += 1) {
    if (others.some((other) => other && holds(node, other))) {
      banner = node;
      break;
    }
  }
  if (!banner) return level === null ? places : null;
  const noticeName = new RegExp(String(request.names), "i");
  const buttons = "button, [role=button], input[type=button], input[type=submit]";
  const personalFields = "input[type=password], input[type=email], [autocomplete*=password], [autocomplete~=username], " +
    "[autocomplete~=email], [autocomplete~=one-time-code], [autocomplete^=cc-], [autocomplete*=' cc-']";
  const hidden = (node) => {
    try {
      return !node.checkVisibility({ checkVisibilityCSS: true, visibilityProperty: true, opacityProperty: true });
    } catch (_) {
      return false;
    }
  };
  for (let node = up(banner), depth = 0; node && node.nodeType === 1 && !roots.includes(node) && depth < 16; node = up(node), depth += 1) {
    const named = ["id", "class", "aria-label", "data-testid"].map((name) => node.getAttribute(name) || "").join(" ").slice(0, 800);
    if (!noticeName.test(named)) continue;
    if (level !== null && places.length === level) return node;
    places.push({
      names: Array.from(node.querySelectorAll(buttons))
        .filter((button) => !holds(banner, button) && !button.closest("a[href]") && button.disabled !== true && hidden(button))
        .slice(0, 100)
        .map((button) => String(button.getAttribute("aria-label") || button.textContent || button.value || "").replace(/\s+/g, " ").trim().slice(0, 200))
        .filter(Boolean),
      personal: node.querySelector(personalFields) !== null,
    });
  }
  return level === null ? places : null;
}

// Runs inside the page through Playwright, so it must not use anything from
// this file's scope. Which of `request.elements` sit outside the banner of a
// notice's settings button (`element`): the nearest container around it that
// holds one of `request.others` (the notice's accepts), as
// noticeSettingsInPage finds it. Under the notice's container, those are its
// settings' own. None when the button has no such banner.
function outsideNoticeBannerInPage(element, request) {
  const doc = element.ownerDocument;
  const roots = [doc.body, doc.documentElement];
  const up = (node) => node.assignedSlot || node.parentElement || (node.parentNode && node.parentNode.host) || null;
  const holds = (container, node) => {
    for (let current = node, depth = 0; current && depth < 512; current = up(current), depth += 1) {
      if (current === container) return true;
    }
    return false;
  };
  const others = Array.isArray(request && request.others) ? request.others : [];
  const elements = Array.isArray(request && request.elements) ? request.elements : [];
  let banner = null;
  for (let node = up(element), depth = 0; node && node.nodeType === 1 && !roots.includes(node) && depth < 16; node = up(node), depth += 1) {
    if (others.some((other) => other && holds(node, other))) {
      banner = node;
      break;
    }
  }
  return elements.map((other) => Boolean(banner && other && !holds(banner, other)));
}

// Words that name a field whose value is a payment detail, a password or a
// code, in a frame element's own title, name, label or id: a payment
// provider's card fields sit in such a frame (sensitiveFrameInPage).
const SENSITIVE_FRAME_SOURCE =
  "\\b(?:payments?|credit[\\s_-]*card|card[\\s_-]*(?:number|details|data|holder)|cvv|cvc|security[\\s_-]*code|expir\\w*|password|passcode|one[\\s_-]*time|verification[\\s_-]*code|iban)\\b";

// Runs inside the page through Playwright, so it must not use anything from
// this file's scope. Whether the page holds a frame whose own element names
// a payment, password or code field (`request.pattern`): a checkout's card
// fields, which a reading never reads, sit in a payment provider's frame.
// Only the frame elements' own attributes in this document are read, never
// the frames.
function sensitiveFrameInPage(request) {
  const pattern = new RegExp(String(request && request.pattern), "i");
  return Array.from(document.querySelectorAll("iframe, frame")).some((frame) =>
    pattern.test(["title", "name", "aria-label", "id"].map((name) => frame.getAttribute(name) || "").join(" ").slice(0, 800)));
}

// Runs inside the page through Playwright, so it must not use anything from
// this file's scope. Whether a control is gone from what a person sees: out
// of the page, or hidden, faded out or drawn with no size.
function controlGoneInPage(element) {
  if (!element.isConnected) return true;
  if (typeof element.checkVisibility === "function") {
    return !element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  }
  const box = element.getBoundingClientRect();
  return box.width === 0 && box.height === 0;
}

// A field whose value is a password, a code, a payment detail or another
// secret: typing or choosing there is the person's step. `typed` is the text a
// type step puts in it, when there is one. A one-time-code mark makes a code's
// field only with a sign of a code (actionPolicy's isOneTimeCodeField): sites
// put the mark on a planner's stops too, to keep autofill out of them, and
// its words are no label of the field's.
function sensitiveField(description, step = "type", typed = undefined) {
  const sensitiveAutocomplete = new Set([
    "current-password",
    "new-password",
  ]);
  const autocompleteTokens = String(description.autocomplete || "")
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (autocompleteTokens.includes("one-time-code") &&
    actionPolicy.isOneTimeCodeField(policyTarget(description), typeof typed === "string" ? { typed } : {})) {
    return true;
  }
  // A list is judged by its own names and its form, never its options: they
  // are values ("Suzuki Swift" in a list of cars is no payment detail).
  const named = {
    ...description,
    autocomplete: autocompleteTokens.filter((token) => token !== "one-time-code").join(" "),
  };
  const content = step === "choose" ? listContent(named) : descriptionContent(named);
  const sensitiveLabel =
    /\b(password|passcode|pin|otp|2fa|mfa|one[- ]?time|verification[\s_-]*code|security[\s_-]*code|auth(?:entication)?[\s_-]*code|login[\s_-]*code|access[\s_-]*code|api[\s_-]*key|client[\s_-]*secret|secret|private[\s_-]*key|seed[\s_-]*phrase|recovery[\s_-]*phrase|wallet|credit[\s_-]*card|card[\s_-]*number|cvv|cvc|social[\s_-]*security|government[\s_-]*id|passport|driver(?:'s)?[\s_-]*licen[cs]e|tax[\s_-]*id|date[\s_-]*of[\s_-]*birth|birthdate|maiden[\s_-]*name|bank[\s_-]*account|routing[\s_-]*number|iban|swift)\b/i;
  return (
    String(description.inputType || "").toLowerCase() === "password" ||
    autocompleteTokens.some(
      (token) => sensitiveAutocomplete.has(token) || token.startsWith("cc-"),
    ) ||
    sensitiveLabel.test(content)
  );
}

// A page with a sign-in, a payment or another secret field among its
// controls: the browser presses nothing on it by itself.
function holdsPersonalFields(interactive) {
  return interactive.some(({ description }) =>
    (EDITABLE_FIELD_TAGS.has(description.tag) && sensitiveField(description)) ||
    actionPolicy.isSignInField(policyTarget(description)));
}

// What the browser may press on a notice by itself: a control that is on,
// leads to no address and sends no form.
function pressesNothingElse(description, pageUrl) {
  return description.disabled !== true &&
    !resolvedTargetDestination(description, pageUrl) &&
    !stepFormSubmission(description, "click") &&
    !isFormSubmissionControl(description);
}

// A notice's control as the action policy judges it beside an accept of the
// same notice (`consentAcceptBeside`): only there is a refusal worded with an
// accept's verb ("Nichts akzeptieren", "Accept none", "Do not accept") the
// notice's refusal. The page never sets it (policyFactsOf).
function besideAnAccept(description) {
  return { ...description, policy: { ...(description.policy || {}), consentAcceptBeside: true } };
}

// Whether `name` is given once among `names`, whatever its case or spaces:
// a notice's settings name their refusal of the whole notice once, and a
// purpose's own beside every purpose ("Nicht akzeptieren" beside each
// "Akzeptieren"). Pressed, a purpose's would refuse that purpose alone and
// leave the settings open over the page.
function namedOnce(name, names) {
  const key = (value) => String(value || "").replace(/\s+/g, " ").trim().toLowerCase();
  return names.filter((other) => key(other) === key(name)).length === 1;
}

// A notice's controls among those a reading lists: only a control the
// describer found in a consent banner can be one, each with the action
// policy's step for a click on it. Its accepts are those the reading leaves
// out of its list (`leftOut`, collectInteractiveElements) and any the policy
// refuses as one (`step_refused_consent`); its refusals are those the policy
// tells from an accept (`consentRejection`) that press nothing else. A
// refusal worded with an accept's verb, which a reading leaves out as an
// accept ("Nichts akzeptieren") or lists as an ordinary control ("Nicht
// akzeptieren"), is one of its refusals, and none of its accepts, only beside
// another of its accepts (besideAnAccept): one that stays an accept judged
// so, or, with `accepted`, one the notice is known to hold already (its
// settings, shown beside such an accept). In a notice's settings
// (`settings`), only one they name once is: a purpose's own is never pressed
// (namedOnce). Otherwise the notice is as before. `accepting`: it holds such
// an accept. `acceptsAsBefore`: its accepts judged as before, a refusal in an
// accept's words among them, for its settings button (declineCookieBanner).
function noticeControls(interactive, leftOut, pageUrl, { accepted = false, settings = false } = {}) {
  const judged = interactive
    .filter((entry) => entry.description.policy?.consentContext === true)
    .map((entry) => ({
      entry,
      step: classifyStep("click", entry.description, { pageUrl }),
    }));
  const accepts = [
    ...leftOut,
    ...judged.filter(({ step }) => step.verdict === "refuse" && step.category === "consent").map(({ entry }) => entry),
  ];
  const worded = [...leftOut.map((entry) => ({ entry, step: null })), ...judged]
    .filter(({ step }) => step?.consentRejection !== true)
    .map(({ entry }) => ({ entry, step: classifyStep("click", besideAnAccept(entry.description), { pageUrl }) }))
    .filter(({ step }) => step.verdict === "allow" && step.consentRejection === true);
  const others = accepts.filter((entry) => !worded.some((refusal) => refusal.entry === entry));
  const accepting = accepted || others.length > 0;
  const names = worded.map(({ entry }) => entry.description.label);
  const beside = accepting
    ? worded.filter(({ entry }) => pressesNothingElse(entry.description, pageUrl) &&
      (!settings || namedOnce(entry.description.label, names)))
    : [];
  return {
    judged,
    accepting,
    accepts: (beside.length ? others : accepts).map(({ locator }) => locator),
    acceptsAsBefore: accepts.map(({ locator }) => locator),
    refusals: [
      ...judged.filter(({ entry, step }) =>
        step.verdict === "allow" && step.consentRejection === true && pressesNothingElse(entry.description, pageUrl)),
      ...beside,
    ],
  };
}

// A settings word inside a longer name, beside a word that names the notice
// (NOTICE_NAMED): "Your privacy choices", "Cookie-Einstellungen".
const NOTICE_SETTINGS_WORD =
  /(?<![\p{L}\p{N}])(?:customi[sz]e|settings|preferences|choices|options|manage|einstellungen|anpassen|verwalten|param[èe]tres|personnaliser|configurar|configuraci[óo]n|preferencias|personalizar|gestionar|impostazioni|personalizza|preferenze|defini[çc][õo]es|prefer[êe]ncias|instellingen|aanpassen|voorkeuren)(?![\p{L}\p{N}])/iu;

// A notice's own settings button, which only shows its settings: a button
// named by them alone (NOTICE_SETTINGS_EXACT: "Customize", "Manage
// preferences") or by the notice and them ("Your privacy choices", "Cookie
// settings"). Never an accept, a refusal, a limited accept, a save or another
// commit ("Confirm my choices"), a switch or a box, a link or a form's button.
function isNoticeSettingsButton({ entry, step }, pageUrl) {
  const { description } = entry;
  const tag = String(description.tag || "").toLowerCase();
  const role = String(description.role || "").toLowerCase();
  const button = role === "button" || (tag === "button" && !role) ||
    (tag === "input" && String(description.inputType || "").toLowerCase() === "button");
  if (!button || description.checked === true) return false;
  if (step.verdict === "refuse" || step.consentRejection === true || step.consentLimited === true ||
    step.commit === true || !["change", "navigation", "disclosure"].includes(step.category)) return false;
  if (!pressesNothingElse(description, pageUrl)) return false;
  const labels = actionPolicy.stepLabels(policyTarget(description));
  return [labels.visible, labels.accessible, description.label]
    .map((name) => String(name || "").replace(/\s+/g, " ").trim())
    .some((name) => name && (NOTICE_SETTINGS_EXACT.test(name) || (NOTICE_NAMED.test(name) && NOTICE_SETTINGS_WORD.test(name))));
}

// Whether no frame of the page names a payment, password or code field
// (sensitiveFrameInPage); a page that cannot say holds one.
async function framesHoldNoSecretField(page) {
  const framed = await page
    .evaluate(sensitiveFrameInPage, { kind: "sensitive-frames", pattern: SENSITIVE_FRAME_SOURCE })
    .catch(() => null);
  return framed === false;
}

// The container that keeps the settings a notice's settings button shows,
// as a handle, when the page holds them already, hidden, with a refusal
// (noticeSettingsInPage): the nearest one, named after a notice, whose hidden
// buttons outside the button's banner include one the action policy reads as
// a refusal by its words, and that holds no sign-in, password, code or
// payment field. Null otherwise: settings a press would only draw, or ones
// with no refusal, are never shown, so none is left open over the page. The
// refusal pressed in them must sit in it (cookieBannerInPage). With
// `accepting`, the notice holds an accept that is no refusal in an accept's
// words (noticeControls), so such a refusal is one in its settings too
// (besideAnAccept), when they name it once: a purpose's own is no refusal of
// the notice (namedOnce).
async function noticeSettingsOf(entry, accepts, pageUrl, accepting = false) {
  const request = { kind: "notice-settings", others: accepts, names: CONSENT_NAMES_SOURCE };
  const places = await entry.locator.evaluate(noticeSettingsInPage, request).catch(() => null);
  if (!Array.isArray(places)) return null;
  const refuses = (name, names) => {
    const button = { tag: "button", text: name, policy: { consentContext: true } };
    if (classifyStep("click", button, { pageUrl }).consentRejection === true) return true;
    return accepting && namedOnce(name, names) &&
      classifyStep("click", besideAnAccept(button), { pageUrl }).consentRejection === true;
  };
  const level = places.findIndex((place) => Array.isArray(place?.names) &&
    place.names.some((name) => refuses(name, place.names)));
  if (level < 0 || places[level].personal !== false) return null;
  const handle = await (async () => entry.locator.evaluateHandle(noticeSettingsInPage, { ...request, level }))().catch(() => null);
  const root = typeof handle?.asElement === "function" ? handle.asElement() : null;
  if (!root) await (async () => handle?.dispose())().catch(() => {});
  return root;
}

// A notice's own refusal before a purpose's: settings that give each purpose
// a refusal of its own repeat its name ("Reject" beside every purpose's
// "Accept"), while the notice's own ("Reject All") is named once there.
function noticeRefusalFirst(refusals) {
  const nameOf = ({ entry }) => String(entry.description.label || "").replace(/\s+/g, " ").trim().toLowerCase();
  const named = new Map();
  for (const refusal of refusals) named.set(nameOf(refusal), (named.get(nameOf(refusal)) || 0) + 1);
  const once = refusals.filter((refusal) => named.get(nameOf(refusal)) === 1);
  return [...once, ...refusals.filter((refusal) => !once.includes(refusal))];
}

// Marks a page whose notice's settings the browser showed, as a covered
// control's mark is (coveredBeforeInPage): the document's, gone with it.
const NOTICE_SETTINGS_KEY = "instafy.sharedBrowser.noticeSettingsShown";

// The browser's own press of a notice's button: one whose middle it reaches,
// under the step's guard, which lets no form post leave the tab, shown in the
// action feed by `label`. `once`: the press is made only the first time on the
// page. `after` runs once the page settled, under the guard. Null when nothing
// was pressed, false when the press failed, else true.
async function pressOnNotice(page, entry, pageUrl, { once = false, label = "Decline cookies", after = async () => {} } = {}) {
  const landing = await clickLanding(entry);
  if (!landing || landing.other || landing.covered) return null;
  if (once) {
    const before = await page
      .evaluate(coveredBeforeInPage, { kind: "covered-mark", key: NOTICE_SETTINGS_KEY })
      .catch(() => true);
    if (before === true) return null;
  }
  const box = entry.description.box;
  return await guardedNoticePress(
    page,
    async () => ({
      type: "click",
      label,
      url: pageUrl,
      x: box.x + box.width / 2,
      y: box.y + box.height / 2,
      ...(await viewport(page)),
    }),
    () => entry.locator.click({ timeout: DECLINE_CLICK_TIMEOUT_MS }),
    after,
  );
}

// The browser's own press on a notice (`press`), shown in the action feed as
// `action` says, under the step's guard, which lets no form post leave the
// tab. `after` runs once the page settled, under the guard. False when the
// press failed, else true.
async function guardedNoticePress(page, action, press, after = async () => {}) {
  // A reading step's own guard holds the press; a look at the page has
  // none, so one is set up for it.
  const own = runningStepGuard === null;
  const guard = own ? await guardStepDocuments(page) : runningStepGuard;
  try {
    approvalProtocol.authority();
    assertStepOnTime();
    guard.limitFormPosts([]);
    emitAction(await action());
    const pressed = await (async () => press())().then(() => true, () => false);
    if (!pressed) return false;
    await settleAfterAction(page);
    if (own) guard.assertNoneBlocked();
    await after();
    return true;
  } finally {
    if (own) await guard.release();
  }
}

// Closes a notice's settings the browser showed and pressed no refusal in, or
// whose refusal it pressed is still there (declineCookieBanner), as a person
// closes them with nothing chosen, so they never stay open over the page:
// open, they would cover every control the page has under them, as no first
// layer of the notice did. `controls` are those shown in the notice's
// container (`within`, collectInteractiveElements); the settings' own are
// those outside the banner around its settings button (`button`), beside its
// accepts (`accepts`, outsideNoticeBannerInPage). They are closed with the
// first of their own dismissals ("Close", "×": the action policy's
// privacy-preserving dismissal, which presses nothing else), and when they
// have none, or it leaves them up, with Escape on one of their controls, as
// a person would close a dialog. Never an accept, a refusal, a save or
// anything else in them. Settings that show nothing of their own (a press
// that showed nothing) are left as they are.
async function closeNoticeSettings(page, button, accepts, controls, pageUrl) {
  if (!controls.length) return;
  const outside = await button.locator
    .evaluate(outsideNoticeBannerInPage, {
      kind: "notice-settings-controls",
      others: accepts,
      elements: controls.map(({ locator }) => locator),
    })
    .catch(() => null);
  if (!Array.isArray(outside) || outside.length !== controls.length) return;
  const settings = controls.filter((_, ordinal) => outside[ordinal] === true);
  if (!settings.length) return;
  const dismissal = settings.find(({ description }) => {
    const step = classifyStep("click", description, { pageUrl });
    return step.verdict === "allow" && step.category === "dismiss" && step.consentRejection !== true &&
      pressesNothingElse(description, pageUrl);
  });
  if (dismissal) {
    const closed = await pressOnNotice(page, dismissal, pageUrl, { label: "Close cookie settings" });
    if (closed === true) {
      const gone = await dismissal.locator
        .evaluate(controlGoneInPage, { kind: "control-gone" })
        .catch(() => false);
      if (gone === true) return;
    }
  }
  if (addressWithoutFragment(page.url()) !== addressWithoutFragment(pageUrl)) return;
  const [first] = settings;
  await guardedNoticePress(
    page,
    async () => ({ type: "type", label: "Close cookie settings", url: pageUrl }),
    () => first.locator.press("Escape", { timeout: DECLINE_CLICK_TIMEOUT_MS }),
  );
}

// Presses the first of a notice's refusals that sits in its banner beside one
// of `others` (cookieBannerInPage, with `request`). "declined" when it pressed
// one that is gone after the press, "pressed" when the one it pressed is
// still there, and false when it pressed none: a banner whose button took no
// press (its script not ready yet) is still up, and is not said to be
// declined.
async function refuseNotice(page, refusals, others, pageUrl, request = {}) {
  for (const { entry } of refusals) {
    const beside = await entry.locator
      .evaluate(cookieBannerInPage, { kind: "cookie-banner", others, ...request })
      .catch(() => false);
    if (beside !== true) continue;
    let gone = false;
    const pressed = await pressOnNotice(page, entry, pageUrl, {
      after: async () => {
        gone = (await entry.locator
          .evaluate(controlGoneInPage, { kind: "control-gone" })
          .catch(() => true)) === true;
        if (gone) declinedCookies = true;
      },
    });
    if (pressed !== true) return false;
    return gone ? "declined" : "pressed";
  }
  return false;
}

// Before Octo reads a page, the browser declines its cookie banner itself:
// the banner's own refusal ("Reject all", "Reject", "Only necessary",
// "Decline", or one worded with an accept's verb: "Nichts akzeptieren",
// "Accept none", "Nicht akzeptieren"), as the action policy tells a banner's
// refusal from its accept (`consentRejection`, noticeControls), only beside
// a button of the same banner that accepts (`step_refused_consent`), in a
// banner that speaks of cookies or tracking (cookieBannerInPage). A transit
// operator's notice whose only refusal read "Nichts akzeptieren" stayed over
// its planner's stops for four turns of a local test (Nov 25), every click
// on them refused. A banner whose own buttons hold no refusal it can press
// (none, or one in no banner with its accept) is refused in its own settings
// when the page holds them already, hidden, with a refusal and no sign-in or
// payment field (noticeSettingsOf): its settings button beside its accept
// (isNoticeSettingsButton) is pressed once on the page, only to show them,
// then a refusal they show ("Reject all", "Only necessary"), the notice's own
// before a purpose's (noticeRefusalFirst), beside an accept or that button,
// in that notice: read in the notice's container alone, so no number of the
// page's own controls before it leaves that refusal out. Settings it pressed
// no refusal in (none shown, or they showed a sign-in, password, code or
// payment field), or whose refusal it pressed is still there (a purpose's
// own), are closed again with their own "Close" or Escape
// (closeNoticeSettings), never with a choice, so they never stay open over
// the page. Never an accept, a save, a switch or anything else on it, never
// a link or a form's button, never one turned off or covered, and never in a
// frame: a reading lists the page's own controls only. The caller has ruled out a page that may show a secret or holds a
// sign-in or payment field, and a page whose frame holds a payment, password
// or code field (sensitiveFrameInPage) is left alone too. It shares nothing
// and switches nothing on, so it asks nobody in any mode, as Octo's own press
// of a refusal never did, and no form may leave the tab while it runs. The
// step says the banner was declined only once its refusal is gone. True when
// it pressed something, so the page is read again; a banner it could not
// press stays up.
// `leftOut`: the accepts the reading leaves out of its list
// (collectInteractiveElements). Notices that stayed up in local tests (Nov 22)
// stopped at no accept among the controls a reading lists (one drawn in a
// frame, or past the list's room), at a banner whose refusal was only in its
// settings, and at one whose words named tracking, never cookies.
async function declineCookieBanner(page, interactive, leftOut = []) {
  const pageUrl = page.url();
  const notice = noticeControls(interactive, leftOut, pageUrl);
  if (!notice.accepts.length) return false;
  const settings = notice.judged.filter((control) => isNoticeSettingsButton(control, pageUrl));
  if (!notice.refusals.length && !settings.length) return false;
  if (!(await framesHoldNoSecretField(page))) return false;
  // A refusal in no banner beside the notice's accept (one in another part
  // of the page) presses nothing, and leaves the notice to its settings.
  if (notice.refusals.length && (await refuseNotice(page, notice.refusals, notice.accepts, pageUrl))) return true;
  // The settings button and its settings are found beside the notice's
  // accepts as they were judged before a refusal in an accept's words was
  // told from them.
  const accepts = notice.acceptsAsBefore;
  for (const { entry } of settings) {
    const beside = await entry.locator
      .evaluate(cookieBannerInPage, { kind: "cookie-banner", others: accepts })
      .catch(() => false);
    if (beside !== true) continue;
    const root = await noticeSettingsOf(entry, accepts, pageUrl, notice.accepting);
    if (!root) continue;
    try {
      const shown = await pressOnNotice(page, entry, pageUrl, { once: true, label: "Open cookie settings" });
      if (shown !== true) return false;
      // A press that took the tab to another page leaves it there, to be read
      // as it is.
      if (addressWithoutFragment(page.url()) !== addressWithoutFragment(pageUrl)) return true;
      // The settings are read in the notice's container alone: a page that
      // holds nearly as many controls as a reading lists before its notice
      // leaves the settings' refusal, past their purposes, out of a reading
      // of the whole page.
      const settingsAccepts = [];
      const settingsControls = await collectInteractiveElements(page, null, null, settingsAccepts, null, root);
      const shownControls = await collectInteractiveElements(page);
      let refused = false;
      if (!holdsPersonalFields(shownControls) && !holdsPersonalFields(settingsControls) &&
        (await framesHoldNoSecretField(page))) {
        const inSettings = noticeControls(settingsControls, settingsAccepts, pageUrl, { accepted: notice.accepting, settings: true });
        refused = await refuseNotice(page, noticeRefusalFirst(inSettings.refusals), [...inSettings.accepts, entry.locator], pageUrl, {
          settings: true,
          root,
        });
      }
      // Settings with nothing pressed in them, or still there after the
      // press (a purpose's own refusal, or one that took no press yet), are
      // closed again, so they leave the page as their notice's first layer
      // did.
      if (refused !== "declined") await closeNoticeSettings(page, entry, accepts, settingsControls, pageUrl);
      return true;
    } finally {
      await (async () => root.dispose())().catch(() => {});
    }
  }
  return false;
}

// What a reading says of the controls it leaves out, beside their number
// (`omittedControls`): how many the page hides (`hiddenByPage`: in a closed
// menu or drawer, or not drawn yet) and how many of those are form fields
// (`hiddenFields`), how many a person can see that the full list has no room
// for (`listFull`: scrolling reaches them), with the names of the first of
// those, form fields before the rest (`listFullNames`), and how many are a
// cookie notice's accept, which is never listed (`cookieAccept`). A control
// the page hides is never named: its name is nothing a person can see.
// Nothing for a reading that leaves none out.
const LEFT_OUT_NAMES = 8;
const LEFT_OUT_NAME_CHARS = 80;
function leftOutOf(left, withheld) {
  const full = left.full.length + left.unjudged;
  if (!left.hidden.length && !full && !left.accepts) return null;
  const names = [];
  if (!withheld) {
    for (const entry of [...left.full.filter((each) => each.field), ...left.full.filter((each) => !each.field)]) {
      const name = Array.from(strictlyMasked(entry.label.replace(/\s+/g, " ").trim())).slice(0, LEFT_OUT_NAME_CHARS).join("");
      if (name && !names.includes(name)) names.push(name);
      if (names.length >= LEFT_OUT_NAMES) break;
    }
  }
  const hiddenFields = left.hidden.filter((entry) => entry.field).length;
  return {
    hiddenByPage: left.hidden.length,
    ...(hiddenFields ? { hiddenFields } : {}),
    listFull: full,
    ...(names.length ? { listFullNames: names } : {}),
    ...(left.accepts ? { cookieAccept: left.accepts } : {}),
  };
}

// What mainPartInPage says of the page, or null when the page cannot say in
// time or answers anything else.
async function mainPartOf(page) {
  const part = await within(
    FIELD_READ_MS,
    page.evaluate(MAIN_PART_IN_PAGE, { kind: "main-part", selector: INTERACTIVE_SELECTOR }).catch(() => null),
    null,
  );
  return part && part.kind === "main-part" && typeof part.shows === "boolean" ? part : null;
}

// Whether a reading's text names controls the page hides: two of their names
// (one, when it hides one) are lines of it. A page read while it was drawing
// reads so, its words shown and its controls not yet.
function textNamesHidden(hidden, text) {
  const lines = new Set(
    String(text || "").split("\n").map((line) => line.replace(/\s+/g, " ").trim().toLowerCase()).filter(Boolean),
  );
  const named = new Set();
  for (const entry of hidden) {
    const name = entry.name.replace(/\s+/g, " ").trim().toLowerCase();
    if (name.length >= 3 && lines.has(name)) named.add(name);
    if (named.size >= 2) return true;
  }
  return named.size >= 1 && hidden.length === 1;
}

// A reading that shows only a page's frame is no reading of the page: a
// journey planner read as its site's menu alone, 11 controls listed and 95
// left out, in all 11 readings of five turns, and each turn said the planner
// showed no route; a help article's click answered with no control, 42 left
// out and the site's shell, and the turn ended on it (a local test, Nov 20).
// So when every control a reading lists sits in the page's menu, header or
// footer, or it lists none, and the page hides more controls than it lists,
// the reading says so: when nothing else shows either (no text, picture or
// frame outside those parts: mainPartInPage), only the page's menu shows; and
// when it lists none while its text names some of them, none of its controls
// shows yet. Null for every other reading, and for a page that cannot say.
async function notDrawnOf(page, interactive, left, text) {
  if (left.hidden.length <= interactive.length) return null;
  if (!interactive.every(({ description }) => description.framed === true)) return null;
  const part = await mainPartOf(page);
  if (!part) return null;
  if (part.shows && !(interactive.length === 0 && textNamesHidden(left.hidden, text))) return null;
  return { part, onlyMenu: !part.shows };
}

// Runs inside the page. The addresses of the scripts and frames the page
// itself holds, each with the status its site answered with where the page
// may know it (its own site's, or one that lets it), for telling which of
// them did not load (failedLoadsOf).
function pagePartsInPage(request) {
  const statuses = new Map();
  try {
    for (const entry of performance.getEntriesByType("resource").slice(0, 2_000)) {
      if (Number.isSafeInteger(entry.responseStatus)) statuses.set(entry.name, entry.responseStatus);
    }
  } catch (_) {
    statuses.clear();
  }
  const parts = [];
  const add = (kind, address) => {
    const url = String(address || "");
    if (url) parts.push({ kind, url, status: statuses.get(url) || 0 });
  };
  for (const script of Array.from(document.scripts).slice(0, request.limit)) add("script", script.src);
  for (const frame of Array.from(document.querySelectorAll("iframe[src], frame[src]")).slice(0, request.limit)) {
    add("frame", frame.src);
  }
  return { kind: "page-parts", parts };
}

// The scripts and frames of the page that did not load, each as its kind,
// its site and, where the browser gives one, its reason (a network error's
// code, or the status the site answered with): a page whose main part a
// script draws stays empty when that script never came, and no reading could
// tell that from a page still drawing. Four things say so, whether or not
// anything watched the page load. The browser marks each script the page
// asked for that failed, an error status from another site's server too
// (Page.getResourceTree); it keeps a log of the requests that failed on the
// network, with the error, and hands it over when asked (Log.enable); the
// page knows the status of what its own site answered; and a frame whose
// page did not load holds the browser's own error page. Only a script or a
// frame the page itself holds counts, and only its site is kept, never its
// path or query. Empty when the browser or the page cannot say.
const FAILED_LOADS_LISTED = 4;

// The site of a load's address, as a failed load names it: an http(s) host
// name, never its path or query; "" for any other address.
function loadSiteOf(address) {
  try {
    const url = new URL(address);
    return ["http:", "https:"].includes(url.protocol) && /^[a-z0-9.-]{1,253}$/i.test(url.hostname) ? url.hostname : "";
  } catch (_) {
    return "";
  }
}

// Failed loads in a reading's or a step's words: each by its kind and site
// ("a script from cdn.example", "a request to api.example": what a page's own
// code asks for, of any kind), with the browser's reason where it gave one,
// each said once.
function loadsListed(loads) {
  const said = loads.map((load) => `${load.kind === "script" || load.kind === "frame" ? `a ${load.kind} from` : "a request to"} ${
    load.site}${load.error ? ` (${load.error === "net::ERR_BLOCKED_BY_CLIENT" ? "blocked by the browser" : load.error})` : ""}`);
  return [...new Set(said)].join(", ");
}

async function failedLoadsOf(page) {
  const failed = new Map();
  const failedScripts = new Set();
  let session = null;
  try {
    session = await page.context().newCDPSession(page);
    session.on("Log.entryAdded", (event) => {
      const entry = event && event.entry;
      if (!entry || entry.source !== "network" || entry.level !== "error" || typeof entry.url !== "string") return;
      const error = /net::ERR_[A-Z0-9_]{1,60}/.exec(String(entry.text || ""));
      if (error && !failed.has(entry.url)) failed.set(entry.url, error[0]);
    });
    // The entries kept so far come before the answer.
    await within(FIELD_READ_MS, session.send("Log.enable"), null);
    await session.send("Log.disable").catch(() => {});
    const tree = await within(FIELD_READ_MS, session.send("Page.getResourceTree").catch(() => null), null);
    const resources = tree && tree.frameTree && Array.isArray(tree.frameTree.resources) ? tree.frameTree.resources : [];
    for (const resource of resources.slice(0, 2_000)) {
      if (resource && resource.type === "Script" && resource.failed === true && typeof resource.url === "string") {
        failedScripts.add(resource.url);
      }
    }
  } catch (_) {
    failed.clear();
    failedScripts.clear();
  } finally {
    if (session) await session.detach().catch(() => {});
  }
  const answer = await within(
    FIELD_READ_MS,
    page.evaluate(pagePartsInPage, { kind: "page-parts", limit: 400 }).catch(() => null),
    null,
  );
  const parts = answer && answer.kind === "page-parts" && Array.isArray(answer.parts) ? answer.parts : [];
  const loads = [];
  const add = (kind, address, error) => {
    const site = loadSiteOf(address);
    if (site && !loads.some((load) => load.kind === kind && load.site === site)) {
      loads.push({ kind, site, ...(error ? { error } : {}) });
    }
  };
  for (const part of parts) {
    if (!part || !["script", "frame"].includes(part.kind) || typeof part.url !== "string") continue;
    const error = failed.get(part.url) ||
      (Number.isSafeInteger(part.status) && part.status >= 400 && part.status <= 599 ? `HTTP ${part.status}` : "");
    // Another site's error status is the page's to know only when that site
    // lets it, so such a script is named without a reason.
    if (error || (part.kind === "script" && failedScripts.has(part.url))) add(part.kind, part.url, error);
  }
  try {
    for (const frame of page.mainFrame().childFrames().slice(0, 50)) {
      if (!frame.url().startsWith("chrome-error://")) continue;
      const element = await within(FIELD_READ_MS, frame.frameElement().catch(() => null), null);
      const address = element ? await element.evaluate((node) => String(node.src || "")).catch(() => "") : "";
      add("frame", address, "");
    }
  } catch (_) {
    // The frames the page holds could not be asked.
  }
  // What the browser itself kept from loading (its ad blocker) comes last.
  const blocked = (load) => load.error === "net::ERR_BLOCKED_BY_CLIENT";
  return [...loads.filter((load) => !blocked(load)), ...loads.filter(blocked)].slice(0, FAILED_LOADS_LISTED);
}

// The words of a reading that shows only a page's frame (notDrawnOf): what
// covers the page's main part, by its tag and role (partTagWords), or that it
// is not drawn; the box that hides it and how; and the scripts and frames of
// the page that did not load. A reading a click or an open came back to after
// waiting says how long that was. They are the browser's own words, and the
// runtime reads why a step stopped from them (shared_browser_activity.rs,
// step_stop): a cover's name is the page's, so it is the reading's record's
// (coverRecordOf), never these words'. Named in them, a cover called "We
// couldn't reach that site" made a covered page read as one the browser could
// not reach, and a key in a cover's name went out unmasked (a local test,
// Nov 22).
const HIDDEN_HOW = {
  inert: "turned off",
  "aria-hidden": "marked as hidden",
  display: "not displayed",
  visibility: "not visible",
  opacity: "transparent",
};
const PART_TAG_PATTERN = /^[a-z][a-z0-9-]{0,40}$/;
const PART_ROLE_PATTERN = /^[a-z]{2,24}$/;
// A part of the page by its tag and role alone (" (<div role=\"status\">)"),
// or "" when the page gave no tag a reading names.
function partTagWords(part) {
  const tag = typeof part?.tag === "string" && PART_TAG_PATTERN.test(part.tag) ? part.tag : "";
  if (!tag) return "";
  const role = typeof part.role === "string" && PART_ROLE_PATTERN.test(part.role) ? part.role : "";
  return ` (<${tag}${role ? ` role="${role}"` : ""}>)`;
}
// What covers a page's main part, for the reading's record (`notDrawn.cover`):
// its tag, role and name, the name masked as the reading's text is and left
// out where the page's text may not be named (pageTextMayBeNamed), as a
// covered click's words leave it out. Null when the page gave no tag.
async function coverRecordOf(page, cover) {
  const tag = typeof cover?.tag === "string" && PART_TAG_PATTERN.test(cover.tag) ? cover.tag : "";
  if (!tag) return null;
  const role = typeof cover.role === "string" && PART_ROLE_PATTERN.test(cover.role) ? cover.role : "";
  const raw = typeof cover.name === "string" ? cover.name.replace(/\s+/g, " ").trim() : "";
  const name = raw && (await pageTextMayBeNamed(page))
    ? Array.from(strictlyMasked(raw)).slice(0, MAX_LABEL_CHARS).join("")
    : "";
  return { tag, ...(role ? { role } : {}), ...(name ? { name } : {}) };
}
function notDrawnMessage(state, notLoaded) {
  const { part, onlyMenu } = state;
  const what = onlyMenu ? "only its menu" : "none of its controls";
  const said = [];
  if (part.cover) {
    said.push(`Something else on the page covers its main part${partTagWords(part.cover)}, so ${what} could be read.`);
  } else if (onlyMenu) {
    said.push("The page is still busy: only its menu shows so far, and its main part is not drawn.");
  } else {
    said.push("The page is still busy: none of its controls shows yet, though its text names some of them.");
  }
  const hider = part.hider;
  if (hider && PART_TAG_PATTERN.test(String(hider.tag || "")) && HIDDEN_HOW[hider.how]) {
    const role = typeof hider.role === "string" && PART_ROLE_PATTERN.test(hider.role) ? ` role="${hider.role}"` : "";
    const fields = Number.isSafeInteger(part.fields) && part.fields > 0 ? part.fields : 0;
    said.push(
      `The page hides ${onlyMenu ? "that part" : "them"} (<${hider.tag}${role}>, ${HIDDEN_HOW[hider.how]})${
        fields ? `, with ${fields} form field${fields === 1 ? "" : "s"}` : ""}.`,
    );
  }
  if (notLoaded.length) {
    said.push(`Part of this page did not load: ${loadsListed(notLoaded)}.`);
  }
  const waited = notDrawnLookMs === null ? 0 : Math.max(1, Math.round(notDrawnLookMs / 1000));
  said.push(notDrawnLookMs === null
    ? "Take a snapshot in a moment."
    : `It still read so ${waited} second${waited === 1 ? "" : "s"} after this step: this result is the page as it is now.`);
  return said.join(" ");
}

// How long a click or an open whose own reading shows only its page's frame,
// or nothing while the page hides controls (notDrawnOf, addressOnly), waits
// for the rest before it reads the page once more by itself: as long as a
// step looks at a page that still reads as before it (UNCHANGED_LOOK_MS). It
// reads again as soon as the page reads otherwise, and, while the page goes
// on drawing in that time, at most twice more; its last reading says how long
// the step waited (notDrawnMessage). A click whose own look already found its
// page reading as before it (settleAfterAction) waits no more: `looked`.
// Left to the turn, the second look never came: each turn took the first
// reading for the page. The wait is the step's own time, never more: it
// leaves the step room for one more reading and its answer
// (notDrawnReserveMs), and no reading starts once that room is gone, so the
// last reading stands. A step that waited past its time lost its own answer
// to the late one (pageAsItIs): a page that answered after 14 seconds was
// said not to answer, and its address was refused for 10 minutes (a local
// test, Nov 22).
const NOT_DRAWN_LOOK_MS = 6_000;
const NOT_DRAWN_READS = 3;
// What a page that drew something takes to settle before it is read.
const NOT_DRAWN_SETTLE_MS = 1_250;
// The step's time a reading again needs, with the step's answer after it: at
// least NOT_DRAWN_READ_RESERVE_MS, and twice what the step's first reading of
// the page took.
const NOT_DRAWN_READ_RESERVE_MS = 3_000;
function notDrawnReserveMs(firstReadMs) {
  return Math.max(NOT_DRAWN_READ_RESERVE_MS, 2 * Math.max(0, firstReadMs));
}
async function readOnceDrawn(page, read, { looked = false } = {}) {
  readingNotDrawn = false;
  // A click that looked has waited already, and its reading says so.
  notDrawnLookMs = looked ? UNCHANGED_LOOK_MS : null;
  try {
    const firstAt = Date.now();
    let result = await read();
    if (!readingNotDrawn || looked) return result;
    const reserve = notDrawnReserveMs(Date.now() - firstAt);
    // Whether the step's time still holds a wait of `ms` and a reading after it.
    const holds = (ms = 0) => stepClock.timeLeft() - reserve >= ms;
    if (!holds(UNCHANGED_EVERY_MS)) return result;
    const startedAt = Date.now();
    let seen = await readingOf(page);
    for (let reads = 1; reads <= NOT_DRAWN_READS && readingNotDrawn; reads += 1) {
      // Past the window, the last reading is the page as it is.
      if (reads > 1 && Date.now() - startedAt >= NOT_DRAWN_LOOK_MS) break;
      let changed = false;
      while (!changed && Date.now() - startedAt < NOT_DRAWN_LOOK_MS && holds(UNCHANGED_EVERY_MS + NOT_DRAWN_SETTLE_MS)) {
        await page.waitForTimeout(UNCHANGED_EVERY_MS).catch(() => {});
        const now = await readingOf(page);
        changed = now !== seen;
        seen = now;
      }
      if (changed) {
        // What the page drew is read once it has settled.
        await page.waitForTimeout(250).catch(() => {});
        await page.evaluate(animationsSettledInPage, { kind: "animations-settled", timeoutMs: 1_000 }).catch(() => {});
      }
      if (!holds()) break;
      notDrawnLookMs = Date.now() - startedAt;
      readingNotDrawn = false;
      result = await read();
      if (!changed) break;
    }
    return result;
  } finally {
    notDrawnLookMs = null;
  }
}

// The model-facing view of the page: what a person can see of it. Text,
// title, address, control names and link targets are masked on every site and
// in every approval mode; a secret screen withholds the text and stays
// withheld until a new page loads. Whether a page is a secret screen is still
// judged on all of its rendered text and every control's name, seen or not.
// `decline`: the browser first declines the page's own cookie banner, once,
// when it lists a refusal beside an accept, or a banner's settings that hold
// one (declineCookieBanner), and reads the page again after it.
async function snapshot(page, { withhold = false, decline = false } = {}) {
  readingControls = null;
  readingNotDrawn = false;
  const startUrl = page.url();
  refuseLinkOnlyPage(page);
  const hiddenNames = [];
  const leftNames = [];
  const accepts = [];
  const left = leftOutRecord();
  const interactive = await collectInteractiveElements(page, hiddenNames, leftNames, accepts, left);
  const rawUrl = page.url();
  const renderedText = await page
    .locator("body")
    .innerText({ timeout: 5_000 })
    .catch(() => "");
  const shownText = shownTextOf(await page
    .evaluate(SHOWN_TEXT_IN_PAGE, { kind: "shown-text", limit: MAX_VISIBLE_TEXT_CHARS * 5, window: TEXT_WINDOW_CHARS })
    .catch(() => null));
  const visibleText = shownText ? shownText.text : renderedText;
  const title = await pageTitle(page);
  let signals = await pageSecretSignals(page);
  if (signals === null) {
    // A page that was still changing documents fails the check; try once
    // more after it settles.
    await page.waitForLoadState("domcontentloaded", { timeout: 2_000 }).catch(() => {});
    signals = await pageSecretSignals(page);
  }
  // Read after the page content, so a document that loaded meanwhile is the
  // one these answers describe.
  const carried = await carriedWithholding(page);
  const marked = await documentWithheld(page);
  assertReadStayedOnOneSite(page, startUrl);
  const checkFailed = signals === null;
  const shownNames = interactive.map(({ description }) => description.displayLabel || description.label);
  const observeText = (text, names, forceWithhold) =>
    redaction.redactPageObservation({
      url: rawUrl,
      title,
      text: String(text || "").slice(0, MAX_VISIBLE_TEXT_CHARS * 5),
      names,
      signals,
      withhold: forceWithhold,
    });
  // The shown page, withheld whenever the whole rendered page would be.
  const observe = (forceWithhold) => {
    const shown = observeText(visibleText, shownNames, forceWithhold);
    if (shown.secretScreen) return shown;
    const whole = observeText(renderedText, [...shownNames, ...hiddenNames, ...leftNames], forceWithhold);
    return whole.secretScreen ? observeText(visibleText, shownNames, true) : shown;
  };
  let view;
  let detected = false;
  try {
    view = observe(withhold || carried || marked || checkFailed);
    // A failed page check withholds this observation only. The document is
    // marked when a credential step ran or the page itself shows a secret,
    // so a page caught mid-navigation is read normally next time.
    detected = view.secretScreen && !marked &&
      (withhold || carried || !checkFailed || observe(false).secretScreen);
  } catch (_) {
    throw new Error("Shared Browser could not mask this page, so it was not read");
  }
  // A withheld page's controls are named by their own hints only: the words
  // of a row or card around one are the page's text, which it does not show.
  if (view.secretScreen) {
    view = { ...view, names: interactive.map(({ description }) => strictlyMasked(description.label)) };
  }
  if (detected) {
    await withholdDocument(page);
  }
  if (
    decline &&
    !view.secretScreen &&
    !(withhold || carried || marked || checkFailed) &&
    !holdsPersonalFields(interactive) &&
    (await declineCookieBanner(page, interactive, accepts))
  ) {
    // The page after the press is read as any page a step left: one that
    // moved to a site the run may not read says nothing of it.
    if (isBlankPage(page)) return blankPageResult(page);
    if (!siteApproved(page.url())) return approvalProtocol.redactedPageResult(tabField());
    return await snapshot(page, { withhold });
  }
  // A page that is not blank but reads with no text and no controls has not
  // drawn yet (still loading, or hidden while it loads). It is answered as
  // busy, never as an empty page, so Octo reads it again instead of taking
  // "nothing" for what the page says; a click or an open does so itself when
  // the page hides controls it will show (readOnceDrawn).
  if (!view.secretScreen && !view.text.trim() && interactive.length === 0) {
    readingNotDrawn = left.hidden.length > 0;
    return addressOnly(page);
  }
  // A page that shows only its menu, header and footer, or none of its
  // controls, has not drawn the rest: its reading says so, with what covers
  // or hides the rest and what of the page did not load. A withheld page says
  // nothing of what it holds.
  const notDrawn = view.secretScreen ? null : await notDrawnOf(page, interactive, left, visibleText);
  const notLoaded = notDrawn ? await failedLoadsOf(page) : [];
  const notDrawnWords = notDrawn ? notDrawnMessage(notDrawn, notLoaded) : "";
  const notDrawnCover = notDrawn && notDrawn.part.cover ? await coverRecordOf(page, notDrawn.part.cover) : null;
  readingNotDrawn = Boolean(notDrawn);
  const leftOut = leftOutOf(left, view.secretScreen);
  const pageOrigin = pageOriginOf(rawUrl);
  const maskLink = (href) => {
    if (!href) return href;
    const masked = redaction.redactUrl(href).text;
    return sameSitePath(pageOrigin, view.secretScreen ? strictlyMasked(masked) : masked);
  };
  // A sign-in page names its fields, so a sign-in the person needs pauses on
  // them for the person instead of ending the turn; a page with none yet names
  // the control that opens the sign-in page ("Sign in" in its header). Octo's
  // own tabs are for reading and never ask the person to fill fields.
  const signInHint = inAgentTab() || view.secretScreen ? null : signInHintOf(interactive);
  const snapshotId = snapshotFingerprint(rawUrl, interactive);
  recordObservedFields(snapshotId, rawUrl, interactive);
  await recordObservedControls(page, snapshotId, rawUrl, interactive, view.names);
  rememberGivenAddresses(rawUrl, interactive, view.secretScreen ? "" : view.text);
  readingControls = interactive;
  return {
    snapshotId,
    browserPageId: EXPECTED_BROWSER_PAGE_ID,
    ...tabField(),
    url: view.url,
    title: view.title,
    visibleText: view.secretScreen
      ? ""
      : withFrameMarkers(readingText(view.text, shownText, (text) => redaction.redactPageObservation({
        url: rawUrl, title, text, names: shownNames, signals, withhold: false,
      }).text), shownText),
    secretScreen: view.secretScreen,
    ...(view.message || notDrawnWords ? { message: view.message || notDrawnWords } : {}),
    interactiveElements: interactive.map(({ description }, index) =>
      publicElementDescription({
        ...description,
        label: view.names[index],
        href: maskLink(description.href),
        // Page-controlled attributes, masked like control names.
        role: description.role ? strictlyMasked(description.role) : description.role,
        autocomplete: description.autocomplete
          ? strictlyMasked(description.autocomplete)
          : description.autocomplete,
        // The option a select holds, page text masked like a control's name,
        // and how many options it has, never their names; a secret screen
        // says neither.
        chosen: isSelectDescription(description) && !view.secretScreen
          ? strictlyMasked(Array.from(description.shownText || "").slice(0, MAX_LABEL_CHARS).join(""))
          : "",
        options: isSelectDescription(description) && !view.secretScreen ? description.optionCount : null,
        // Which of a group is chosen, like the option a select holds: a
        // secret screen says neither.
        checked: description.checked === true && !view.secretScreen,
        selected: description.selected === true && !view.secretScreen,
      }),
    ),
    // How many controls were left out, because a person cannot see them yet,
    // the list is full or one is a cookie notice's accept, so a cut list does
    // not read as the whole page, and how many for each reason (leftOutOf).
    ...(hiddenNames.length + leftNames.length ? { omittedControls: hiddenNames.length + leftNames.length } : {}),
    ...(leftOut ? { leftOut } : {}),
    // For a reading that shows only the page's frame: why the shown rule left
    // out the controls the page hides, how many of them sit outside its menu,
    // header and footer, what covers its main part (its name masked), and the
    // scripts and frames that did not load.
    ...(notDrawn
      ? {
        notDrawn: {
          hidden: {
            notDisplayed: left.hidden.filter((entry) => entry.why === "unrendered").length,
            markedHidden: left.hidden.filter((entry) => entry.why === "marked").length,
            outOfReach: left.hidden.filter((entry) => entry.why === "unreachable").length,
          },
          hiddenOutsideMenu: left.hidden.filter((entry) => !entry.framed).length,
          ...(notDrawnCover ? { cover: notDrawnCover } : {}),
          ...(notLoaded.length ? { notLoaded } : {}),
        },
      }
      : {}),
    ...(signInHint ? { signIn: signInHint } : {}),
  };
}

// The one rule for a sign-in, as the policies and the browser skill state it:
// a sign-in the person asked for, or one a step they asked for needs, is
// opened and paused on for them; otherwise Octo never signs in, and a page
// that shows only a sign-in ends there, not the task. Neither hint says a page
// ends: a readable page with a sign-in link or a login box stays readable.
const SIGN_IN_WHEN = "If the person asked to sign in, or a step they asked for needs it,";

function signInHintOf(interactive) {
  // A field the page turned off is no field a person can fill yet.
  const fields = interactive
    .filter(({ description }) => description.disabled !== true && actionPolicy.isSignInField(policyTarget(description)))
    .map(({ description }) => description.index)
    .slice(0, 8);
  if (fields.length) {
    return {
      fields,
      next: `Signing in is the person's step. ${SIGN_IN_WHEN} call request_human_input with this snapshotId and these fields' indices, then end the turn: they sign in on the page and choose Let Octo continue. Otherwise never sign in: use what the page shows without it and go on with the task. Never type into these fields.`,
    };
  }
  const opener = interactive.find(({ description }) => actionPolicy.isSignInOpener(policyTarget(description)));
  if (!opener) return null;
  return {
    open: opener.description.index,
    next: `This opens the site's sign-in page. ${SIGN_IN_WHEN} click it, then pause on the sign-in page's fields with request_human_input. Otherwise leave it.`,
  };
}

// A browser that has just started shows about:blank, and a new tab opened in
// the viewer shows the new-tab page. Neither has an origin to approve, so they
// are reported as blank, which leaves the agent free to navigate to the task's
// site under that site's own approval. The reply is constant apart from the
// fixed address and nothing is read from the page: an about:blank document can
// inherit its opener's origin and hold script-written content. Every other
// origin-less page (data:, about:srcdoc, about:blank#..., other browser pages)
// still fails closed, and no action can target a blank page.
const BLANK_PAGE_URLS = new Set(["", "about:blank", "chrome://newtab/", "chrome://new-tab-page/"]);

function isBlankPage(page) {
  return BLANK_PAGE_URLS.has(page.url());
}

function blankPageResult(page, extra = {}) {
  const url = BLANK_PAGE_URLS.has(page.url()) ? page.url() : "about:blank";
  return {
    ...extra,
    snapshotId: snapshotFingerprint(url, []),
    browserPageId: EXPECTED_BROWSER_PAGE_ID,
    ...tabField(),
    blank: true,
    originApproved: false,
    redacted: false,
    url,
    title: "",
    visibleText: "",
    secretScreen: false,
    interactiveElements: [],
    message:
      "The page is blank. Call navigate with the http(s) address the task names, or, when it names none, with the official site of what the task names; any approval the browser asks for applies there. A task that names nothing to look up ends at once, with no page opened.",
  };
}

async function snapshotForResult(page, options = {}) {
  readingControls = null;
  if (isBlankPage(page)) {
    return blankPageResult(page);
  }
  if (!siteApproved(page.url())) {
    return approvalProtocol.redactedPageResult(tabField());
  }
  return await snapshot(page, options);
}

async function emitNavigationResult(page) {
  // A link-only page's title and address are not read into the feed either.
  const linkOnlySite = linkOnlySiteForPage(page);
  if (linkOnlySite) {
    emitAction({
      type: "nav_result",
      label: `Page changed to ${linkOnlySite}, which is link-only`,
      url: null,
    });
    return;
  }
  if (!siteApproved(page.url())) {
    emitAction({
      type: "nav_result",
      label: "Page changed to an unapproved origin",
      url: null,
    });
    return;
  }
  const title = await pageTitle(page);
  emitAction({
    type: "nav_result",
    label: title
      ? redaction.redactText(title, { credentialContext: redaction.hasCredentialWord(title) }).text
      : page.url(),
    url: page.url(),
  });
}

// The control a step is for, by its index in the snapshot Octo observed. On a
// page that still reads as that snapshot did (the run, the tab, the address
// and every control), the index names the control Octo saw. On one that
// changed elsewhere since (a carousel's next slide, a clock), it still does
// when the snapshot is the latest reading recorded (recordObservedControls),
// the address and the tab are the same, and the control at that index has
// the fingerprint and the text around it the reading recorded for it (a
// look-alike that a carousel shows in its place, another product's "Add to
// cart", is not it), and the controls that look like it are where the reading
// listed them (alikeInPlace: with one of two copies of a form gone, the index
// names the other): the check a step gets after the person says yes
// (approvedTarget). A step that asks the person is judged the same way: its
// prompt is built from that control as it is now, and approvedTarget checks
// it again after the answer. A control that is not as the reading showed it
// is refused by its reading's name. `asked` keeps what the person is asked
// about, for approvedTarget: that very control, the page's address and the
// text around the control.
async function targetLocator(page, body) {
  const interactive = await collectInteractiveElements(page);
  const target = interactive[body.index];
  const place = target ? await controlPlace(target.locator) : null;
  if (body.snapshotId !== snapshotFingerprint(page.url(), interactive)) {
    const reading = recordedReading(page, body);
    if (!reading) {
      // An earlier reading's id, or one this browser never gave: only
      // runtime-agent, which keeps the ids it gave the turn, tells them apart,
      // by these words (STALE_SNAPSHOT_WORDS in shared_browser.rs).
      pageChangedUnderStep = true;
      throw new Error(
        "Shared Browser snapshot is stale; take a fresh snapshot before acting",
      );
    }
    const read = reading.controls[body.index];
    if (!read) {
      throw new Error(
        `Shared Browser element index ${body.index} is unavailable; take a fresh snapshot`,
      );
    }
    if (!asRecorded(read, target, place) || !alikeInPlace(reading, read, interactive)) {
      pageChangedUnderStep = true;
      throw new Error(
        `${read.name ? `"${read.name}"` : "The control this step is for"} changed after the snapshot this step names, so nothing was done. Take a fresh snapshot, and do the step again if it still fits the request.`,
      );
    }
  }
  if (!target) {
    throw new Error(
      `Shared Browser element index ${body.index} is unavailable; take a fresh snapshot`,
    );
  }
  return {
    ...target,
    asked: { locator: target.locator, url: page.url(), around: place ? place.around : null },
  };
}

// The control a step holds, as approvedTarget compares it after the prompt:
// its page's address and the text around it now.
async function askedNow(page, target) {
  const place = await controlPlace(target.locator);
  return { locator: target.locator, url: page.url(), around: place ? place.around : null };
}

// The latest reading recorded (recordObservedControls), when it is the step's
// own snapshot, of this tab at this address; null otherwise.
function recordedReading(page, body) {
  const reading = approvalProtocol.observedControls(body.snapshotId);
  return reading &&
    reading.pageId === activePageId &&
    reading.address === approvalProtocol.sha256(page.url())
    ? reading
    : null;
}

// Whether `target`, with the text around it `place` (controlPlace), is the
// control `read` recorded: the same fingerprint, and the same text around it
// when the reading could tell.
function asRecorded(read, target, place) {
  return Boolean(
    target &&
    targetFingerprint(target.description) === read.target &&
    (read.around === null || (place && approvalProtocol.sha256(place.around) === read.around)),
  );
}

// Whether the controls that look like the step's own (the same fingerprint:
// two copies of one form, one button in every row) are where the reading
// listed them. When one came or went ahead of it, its index may name another
// of them, which neither its fingerprint nor the text around it tells apart.
function alikeInPlace(reading, read, interactive) {
  const listed = [];
  reading.controls.forEach((control, index) => {
    if (control.target === read.target) listed.push(index);
  });
  const now = [];
  interactive.forEach(({ description }, index) => {
    if (targetFingerprint(description) === read.target) now.push(index);
  });
  return listed.length === now.length && listed.every((index, at) => index === now[at]);
}

// After the person's answer, the step acts on the control they were asked
// about, whatever else on the page changed while they read the prompt: a
// carousel's slide, a clock, a live count. It is that very control, still
// shown, on the same address (its fragment too, which some sites keep their
// page in), with the same text around it (aroundTextInPage: its card, its
// form's labels), so a product, an order or a total that changed beside it is
// asked about again. A control the page drew again in its place stands for it only
// on a page that reads exactly as Octo's snapshot did. Anything else is not
// used (controlChanged). The run's authority is read again last, so a
// take-over or a new run still ends the step there. `around: false` leaves
// the text around it out, for the check right after the step's own focus,
// which may open a list beside a field.
async function approvedTarget(page, body, asked, { around = true } = {}) {
  const place = await controlPlace(asked.locator);
  let target = null;
  let placeNow = place;
  if (place && place.connected) {
    const description = await describeElement(asked.locator, body.index, null);
    target = description ? { locator: asked.locator, description } : null;
  } else {
    const interactive = await collectInteractiveElements(page);
    if (body.snapshotId === snapshotFingerprint(page.url(), interactive) && interactive[body.index]) {
      target = interactive[body.index];
      placeNow = await controlPlace(target.locator);
    }
  }
  if (
    !target ||
    page.url() !== asked.url ||
    (around && (!placeNow || asked.around === null || placeNow.around !== asked.around))
  ) {
    throw controlChanged();
  }
  approvalProtocol.authority();
  return { ...target, asked };
}

// Runs inside the page through Playwright, so it must not use anything from
// this file's scope. Whether the control is still in the page, and the text
// around it that tells what it acts on: that of the nearest element around it
// whose text is more than the control's own (a product's card, a form with its
// labels, a table's row), when that is a small part of the page. Text further
// away, such as a carousel elsewhere or a clock in the header, is not in it.
function aroundTextInPage(element, request) {
  const max = Math.min(Math.max(Number(request && request.maxChars) || 0, 0), 4_000);
  const textOf = (node) => String((node && node.textContent) || "").replace(/\s+/g, " ").trim();
  const own = textOf(element);
  let around = "";
  for (let node = element.parentElement; node; node = node.parentElement) {
    const text = textOf(node);
    if (text !== own) {
      around = text.length <= max ? text : "";
      break;
    }
  }
  return { connected: element.isConnected === true, around };
}

const AROUND_TEXT_MAX_CHARS = 2_000;
// The text around each of a reading's controls, in one call (`request.elements`
// in page order): what aroundTextInPage gives each, or null for one it could
// not judge.
const AROUND_ALL_IN_PAGE = new Function(
  "request",
  `const around = ${aroundTextInPage};
  return request.elements.map((element) => {
    try {
      return around(element, request).around;
    } catch (_) {
      return null;
    }
  });`,
);
async function controlPlace(locator) {
  const place = await locator
    .evaluate(aroundTextInPage, { kind: "around-text", maxChars: AROUND_TEXT_MAX_CHARS })
    .catch(() => null);
  return place && typeof place === "object" && typeof place.connected === "boolean" &&
    typeof place.around === "string"
    ? { connected: place.connected, around: place.around.slice(0, AROUND_TEXT_MAX_CHARS) }
    : null;
}

// Set when a step the person said yes to was not done because its control
// changed. The failed command says so on stdout, and runtime-agent ends the
// run at the second such step, so a page that keeps changing never turns into
// a chain of prompts.
let changedAfterYes = false;

// Set when a step was not done because the page changed under it while nobody
// was asked: the control or the fields it was for are not there as its
// snapshot showed them, or the page no longer reads as a snapshot with no
// record of its controls (targetLocator). The failed command says so on
// stdout, and runtime-agent counts such steps in a row, so a control that
// never holds still (a live count, a ticker) ends that page instead of a loop
// of snapshots.
let pageChangedUnderStep = false;

// The control a step is for is not on the page as it was when the step was
// judged, so nothing was done. This does not end the run: Octo looks at the
// page again and, if the step still fits, does it again, which asks the person
// again when it asked them before.
function controlChanged() {
  if (stepAllowedAtPrompt) {
    changedAfterYes = true;
  } else {
    pageChangedUnderStep = true;
  }
  return new Error(
    stepAllowedAtPrompt
      ? "The page changed after the person said yes, and the control this step was for is not there as it was, so nothing was done. Take a fresh snapshot and do the step again if it still fits the request: it asks the person again."
      : "The page changed before this step ran, and the control it was for is not there as it was, so nothing was done. Take a fresh snapshot and do the step again if it still fits the request.",
  );
}

// How long a click waits for something over its control to go (a toast that
// fades, a menu that closes) before it is refused, and how often it looks.
const COVER_SETTLE_MS = 600;
const COVER_LOOK_MS = 100;
// The browser presses a cookie notice's own reject button once a page settles
// (declineCookieBanner). A notice still over a control is one it could not
// decline: one with no reject button on it or in its settings, one in a
// frame or past the reading's list, one on a page it presses nothing on,
// or one that came after the page was read, which the next look declines
// when it can. Only a notice that really covers the control says it covers
// the page. A notice is never the person's step: nobody is asked to answer
// one, and its accept is never pressed or listed (collectInteractiveElements).
// A plain link under it is no click to refuse: its address opens instead
// (CoveredByNotice). Told to open such a link by its address, a turn wrote
// the address of a tourism site's listing into its own "stopped" line and
// never opened it (a local test, Nov 9).
const CONSENT_COVER_MESSAGE = `A cookie notice covers this page, and the browser could not decline it, so nothing was clicked. ${HOME_PAGE_OPENS} ${NEXT_SOURCE}`;
// What a click a cookie notice keeps from its control throws (refuseCovered),
// in the notice's words. The click step catches it for a plain link and opens
// the link's address instead (openLinkInstead).
class CoveredByNotice extends Error {
  constructor() {
    super(CONSENT_COVER_MESSAGE);
  }
}

async function clickLanding(target) {
  const landing = await target.locator
    .evaluate(CLICK_LANDING_IN_PAGE, { kind: "click-landing", selector: INTERACTIVE_SELECTOR, consent: CONSENT_NAMES_SOURCE })
    .catch(() => null);
  return landing && typeof landing.other === "boolean" ? landing : null;
}

// A click lands where a person would click: the middle of the control in view.
// When another control sits there inside it (a form's button in a section, an
// item of a menu or tree it holds), or a frame, the click would act on that,
// which the step was not judged or asked for, so nothing is done. When
// something outside the control covers its middle (a cookie notice, a dialog,
// a pinned bar), the click would go to that: the control is brought to the
// middle of the view, past a pinned header, and a cover that is still there
// after a short settle refuses the step at once, in words, where Playwright
// would wait out its timeout. A click that asks the person is looked at before
// they are asked (refuseUnlandableClick), so nobody is asked about a click that
// cannot land, and again here, as the page may have changed while they
// answered: a person waited 45 seconds to allow a search button a cookie
// notice covered, which was then refused, and the turn's line still said they
// allowed a click. Answers with the page as it was right before the click
// (readingBefore), with the pointer over the control and the focus on it
// (pointAtControl), for the step's settle. `wait.timeout`, when given (a plain
// link's LINK_CLICK_MS), bounds how long the page has to take the click, in
// view and still, before the click is made; the click's own wait for the
// load it starts is the click's as ever. A page that does not take it in
// that time throws ClickNotTaken. `shown` writes the click to the action feed
// (its pointer, ripple and ticker line), and runs only once the click is
// known to land, right before it is made: written before this look, a click a
// cover kept from its control drew a pointer and a ripple on the control and
// was listed as a click, though nothing was clicked (Nov 22).
async function clickControlItself(page, target, wait = {}, { keepFocus = false, shown = () => {} } = {}) {
  await refuseUnlandableClick(page, target, wait);
  await pointAtControl(target, { keepFocus });
  const before = await readingBefore(page);
  if (wait.timeout) {
    await target.locator.click({ trial: true, timeout: wait.timeout }).catch((error) => {
      throw notTaken(error);
    });
  }
  shown(target);
  await target.locator.click();
  return before;
}

// Whether a step's click failed because its control was no longer in the
// page when the browser came to act on it (the page took it out, or drew it
// again, after the step found it): nothing was clicked then. Only a failure
// that says so is asked about, and only for a moment: a click whose load the
// site never answered waited out the step's time on that question.
async function controlLeftThePage(target, error) {
  if (!/Element is not attached to the DOM/u.test(String(error && error.message ? error.message : error))) return false;
  const place = await within(FIELD_READ_MS, controlPlace(target.locator), null);
  return place !== null && place.connected === false;
}

// The control of a step nobody was asked about, found again after the page
// drew it anew before the click reached it (a field's list that redraws its
// options): by its reading's record of it, its fingerprint (its name, role
// and the rest) and the text around it, the check approvedTarget makes after
// a prompt, on the same address. Of the controls that match, the one in its
// place among those the reading recorded alike (two stops of one name); with
// no record, the only one. Null when it is gone, or the ones alike to it came
// or went.
async function controlFoundAgain(page, body, target) {
  const around = target.asked ? target.asked.around : null;
  if (typeof around !== "string" || page.url() !== target.asked.url) return null;
  const fingerprint = targetFingerprint(target.description);
  const matching = [];
  for (const entry of await collectInteractiveElements(page)) {
    if (targetFingerprint(entry.description) !== fingerprint) continue;
    const place = await controlPlace(entry.locator);
    if (place && place.connected && place.around === around) matching.push(entry);
  }
  const reading = recordedReading(page, body);
  const read = reading ? reading.controls[body.index] : null;
  if (!read || read.target !== fingerprint) return matching.length === 1 ? matching[0] : null;
  const listed = [];
  reading.controls.forEach((control, index) => {
    if (control.target === read.target && control.around === read.around) listed.push(index);
  });
  return listed.length === matching.length ? matching[listed.indexOf(body.index)] || null : null;
}

// The field whose own suggestions hold the control a step clicks
// (suggestionFieldInPage), as a handle, or null.
async function suggestionFieldOf(target) {
  const handle = await within(
    FIELD_READ_MS,
    (async () => target.locator.evaluateHandle(SUGGESTION_FIELD_IN_PAGE))().catch(() => null),
    null,
  );
  const field = typeof handle?.asElement === "function" ? handle.asElement() : null;
  if (!field) await (async () => handle?.dispose())().catch(() => {});
  return field;
}

// What a click on a field's suggestion answers when the option was gone by
// the time the click came and is not in the page again: nothing was clicked,
// and the field's own suggestions as the page reads now, by the names and
// indices of the reading it answers with (fieldListLine), or to type into it
// again. Only a list the field names as its own is listed: with no record of
// what the page showed before the step typed, every option on the page would
// read as the suggestions of a field that names none (a "Sort by" beside
// it). They are named, and never one to click: a turn told to click one may
// choose a stop nobody asked for. A turn whose clicks on a planner's stops
// all failed went on with arrow keys and Enter, which sent the planner's form
// with no stop chosen.
async function goneSuggestionResult(page, target, field, withholding) {
  const reading = await snapshotAfterStep(page, withholding);
  const description = await describeElement(field, -1, null).catch(() => null);
  const option = quotedControlLabel(target.description);
  let now = "";
  let own = false;
  if (description && reading.secretScreen !== true) {
    const fieldTarget = { locator: field, description };
    const name = quotedControlLabel(description);
    const controls = readingControls ? readingControls.map(({ locator }) => locator) : [];
    const answer = controls.length ? await fieldListOf(fieldTarget, controls, [], true) : null;
    own = Boolean(answer && answer.own);
    now = (own && await fieldListLine(fieldTarget, reading, { shown: [], own: [] }, "listed",
      `If the one wanted is among them, click it; otherwise type into ${name} again.`)) ||
      `Type into ${name} again to see its suggestions.`;
  }
  const list = own ? `the list under ${quotedControlLabel(description)}` : "its list";
  return withActivity(
    { ...reading, done: [`${option} was no longer in ${list} when the click came, so nothing was clicked.`, now].filter(Boolean).join(" ") },
    stepActivity(page, "snapshot", readingApproval()),
  );
}

// What a click on a plain link throws when the page does not take it in time
// (clickControlItself): the link keeps moving, or something the click's own
// look does not see takes its events. Nothing was clicked, so no load began;
// the click step opens the link's address instead (openLinkInstead).
class ClickNotTaken extends Error {
  constructor() {
    super("The page did not take this step in time, so it may not have happened. Take a fresh snapshot to see the page as it is now.");
  }
}
function notTaken(error) {
  return error && error.name === "TimeoutError" ? new ClickNotTaken() : error;
}

// Refuses a click that would not land on its control (clickControlItself).
async function refuseUnlandableClick(page, target, wait = {}) {
  const landing = await settledLanding(page, target, wait);
  if (landing.other) {
    throw new Error(
      `A click in the middle of ${quotedControlLabel(target.description)} would land on something else inside it (another control, or a frame), so nothing was done. Click that control itself, or another control, from a fresh snapshot.`,
    );
  }
  await refuseCovered(page, target, landing);
}

// Where a click on the control lands, once it is in view and what covers it
// had a moment to go.
async function settledLanding(page, target, wait = {}) {
  await target.locator.scrollIntoViewIfNeeded(wait).catch((error) => {
    throw wait.timeout ? notTaken(error) : error;
  });
  let landing = await clickLanding(target);
  if (landing && landing.covered === true) {
    await target.locator
      .evaluate((element) => element.scrollIntoView({ block: "center", inline: "center" }))
      .catch(() => {});
    landing = await clickLanding(target);
  }
  for (let waited = 0; landing && landing.covered === true && waited < COVER_SETTLE_MS; waited += COVER_LOOK_MS) {
    await page.waitForTimeout(COVER_LOOK_MS).catch(() => {});
    landing = await clickLanding(target);
  }
  if (!landing) throw controlChanged();
  return landing;
}

// A covered click is refused in words that name the cover. The first time a
// cover takes a control on its page, they say to try once more, and the page
// keeps a mark of it (coveredBefore); the next time, the step is left to the
// person. Told only to try again, a turn would ask the person again at every
// try under a cover that stays. When what takes the click is the part the
// control itself sits in (TakenByOwnPart), a plain link's address opens
// instead (openLinkInstead).
async function refuseCovered(page, target, landing) {
  if (landing.covered !== true) return;
  if (landing.consent === true) throw new CoveredByNotice();
  const control = quotedControlLabel(target.description);
  const cover = await coverWords(page, landing.cover);
  const words = (await coveredBefore(page, target))
    ? `Something else on the page still covers ${control}${cover}, so nothing was clicked. Leave this step to the person and tell them what covers it.`
    : `Something else on the page covers ${control}${cover}, so nothing was clicked. Take a fresh snapshot and try once more.`;
  throw landing.own === true ? new TakenByOwnPart(words) : new Error(words);
}

// What a click throws when the page gives it to the part its control sits
// in, not to the control: a menu that takes its links' pointer, or lays its
// own backdrop over them. Nothing else is in the way, and the refusal named
// that part as the cover: a menu's link was said to be covered by the menu's
// own nav (a local test, Nov 20). A plain link has an address, which opens
// instead; any other control keeps a covered click's words.
class TakenByOwnPart extends Error {}

// Runs inside the page. Whether a cover took the control on this page before,
// marking it now. The mark is the document's, like the withheld mark
// (withholdDocumentInPage): the page cannot take it away, and a new page loads
// without it. A document the page froze reads as marked.
function coveredBeforeInPage(request) {
  const key = Symbol.for(request.key);
  const before = Object.getOwnPropertyDescriptor(document, key) !== undefined || !Object.isExtensible(document);
  if (!before) Object.defineProperty(document, key, { value: true });
  return before;
}

const COVERED_CONTROL_KEY = "instafy.sharedBrowser.coveredControl";
// A page that cannot be asked counts as marked, so its words end the tries.
async function coveredBefore(page, target) {
  const before = await page
    .evaluate(coveredBeforeInPage, {
      kind: "covered-mark",
      key: `${COVERED_CONTROL_KEY}.${targetFingerprint(target.description)}`,
    })
    .catch(() => true);
  return before === true;
}

// What covers a control, for a covered click's words: the tag, role and label
// the page gives it ("<div role=\"dialog\"> named \"Choose a time\"", a page's
// own date picker), or the first words it shows when it has neither
// ("<ol> named \"Lines Timetables Fares\""), so the next try can close it or
// wait for it to go. Either is the page's words: left out on a page that may
// show a secret, as a list's options are.
async function coverWords(page, cover) {
  const tag = typeof cover?.tag === "string" && /^[a-z][a-z0-9-]{0,40}$/.test(cover.tag) ? cover.tag : "";
  if (!tag) return "";
  const role = typeof cover.role === "string" && /^[a-z]{2,24}$/.test(cover.role) ? cover.role : "";
  const name = typeof cover.name === "string" && cover.name.trim() && (await pageTextMayBeNamed(page))
    ? Array.from(cover.name.replace(/\s+/g, " ").trim()).slice(0, MAX_LABEL_CHARS).join("").replaceAll("\"", "'")
    : "";
  return ` (<${tag}${role ? ` role="${role}"` : ""}>${name ? ` named "${name}"` : ""})`;
}

// A control the page turned off (a reading lists it as `disabled`) takes no
// step: a click or a key would do nothing, and a field would not take text.
function assertControlOn(description) {
  if (description.disabled === true) {
    throw new Error(
      `${quotedControlLabel(description)} is turned off on the page right now, so nothing was done. Take a fresh snapshot once the page turns it on, for example after filling in what it needs first.`,
    );
  }
}

function descriptionContent(description) {
  return [
    description.label,
    description.tag,
    description.role,
    description.idAttribute,
    description.ariaLabel,
    description.ariaLabelledBy,
    description.ariaLabelledByText,
    description.placeholder,
    description.nameAttribute,
    description.titleAttribute,
    description.valueAttribute,
    description.labels,
    description.text,
    description.href,
    description.inputType,
    description.autocomplete,
    description.inputMode,
    description.formAction,
    description.formMethod,
    description.formActionText,
  ]
    .filter((value) => typeof value === "string")
    .join(" ")
    .trim();
}

// What a list says about itself, for the check below: everything a field's
// description holds but the text inside it (every option), the option it
// holds, and the name a snapshot gives it, which is that option when it has
// no label.
function listContent(description) {
  return descriptionContent({ ...description, label: "", text: "", valueAttribute: "" });
}

// Authentication, payment and identity fields are the person's to fill: a
// step that types into one, presses a key in one or chooses its option is
// refused. `typed`: the text a type step types.
function assertSafeTypeTarget(description, step = "type", typed = undefined) {
  if (sensitiveField(description, step, typed)) {
    refusedStep = "sensitive";
    throw new Error(
      step === "choose"
        ? "Shared Browser does not choose options in authentication, payment, or identity fields; let the user choose this value directly"
        : "Shared Browser refuses to type authentication, payment, or identity secrets; let the user enter this value directly",
    );
  }
}

// Routine browsing is a run-scoped grant (the person's choice, or the runtime's
// own at the start of a run on an attested browser host), not a claim that
// arbitrary website JavaScript is side-effect-free. Keep recognized consequential
// controls, commit buttons, form submissions and activation keys behind
// one-shot confirmation.
// English and the German of bookkeeping tools: steps that record, rebook,
// finalize, file, issue, pay or mark something paid stay consequential even
// on a menu item, while a menu item that only names a list ("Buchungen",
// "Stornobuchung") is navigation. The shared classifier's commit words hold
// the same verbs for buttons.
// French, Spanish, Italian, Portuguese and Dutch, as the classifier has them:
// buy, pay, order and check out, confirm an order or a payment, send, delete
// and save, and cancel where it ends a contract, subscription or booking, as
// "stornieren" does. A bare cancel ("Annuler", "Cancelar"), which also closes
// a dialog, stays out as "cancel" does, and so do "commander" and "payer",
// which are English words too ("Jeep Commander", "single-payer"); the
// classifier still asks for those on a control. A Dutch verb before a hyphen
// starts a shortened compound ("Verzend- en retourbeleid"), so it is no verb
// there.
const CONSEQUENTIAL_ACTION_PATTERN = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:${[
    "buy", "purchase", "pay", "checkout", "place[\\s_-]*order", "delete", "remove", "erase", "destroy", "send",
    "post", "publish", "submit", "authorize", "approve", "allow", "confirm[\\s_-]*(?:order|payment|purchase)",
    "transfer", "withdraw", "book", "reserve", "sign[\\s_-]*(?:contract|document|agreement)", "save", "finalize",
    "mark[\\s_-]*(?:as[\\s_-]*)?paid",
    "speichern", "buchen", "verbuchen", "(?:um|aus|ab|rück|zurück|gegen|storno)buchen", "übermitteln", "einreichen",
    "abgeben", "ausstellen", "festschreiben", "als[\\s_-]*bezahlt", "bezahlen", "überweisen", "freigeben", "absenden",
    "versenden", "löschen", "stornieren",
    // French.
    "acheter", "achetez", "j['’]ach[èe]te", "payez", "commandez", "je[\\s_-]*(?:commande|pa(?:ie|ye))",
    "(?:passer|valider|finaliser|confirmer|terminer)[\\s_-]*(?:(?:la|ma|votre|une)[\\s_-]*)?commande",
    "je[\\s_-]*(?:passe|valide|confirme|finalise|termine)[\\s_-]*(?:(?:la|le|ma|mon|votre)[\\s_-]*|l['’]\\s*)?" +
      "(?:commande|panier|achat|paiement)",
    "(?:valider|finaliser|confirmer)[\\s_-]*(?:l['’]\\s*|mon[\\s_-]*|votre[\\s_-]*)?achat",
    "valider[\\s_-]*(?:(?:le|mon|votre)[\\s_-]*)?panier", "confirmer[\\s_-]*(?:le[\\s_-]*)?paiement",
    "envoyer", "envoyez", "j['’]envoie", "supprimer", "effacer", "r[ée]silier", "je[\\s_-]*(?:supprime|r[ée]silie)",
    "j['’]efface", "enregistrer", "sauvegarder", "j['’]enregistre", "je[\\s_-]*sauvegarde",
    // Spanish and Portuguese.
    "comprar", "c[óo]mpralo", "pagar", "encomendar",
    "pedir[\\s_-]*(?:ahora|ya)", "(?:ir|proceder|continuar)[\\s_-]*al[\\s_-]*pago",
    "(?:finalizar|concluir|tramitar|realizar|hacer|fazer|confirmar|completar|efe(?:c)?tuar)[\\s_-]*" +
      "(?:(?:el|la|mi|tu|su|a|o|sua|seu|minha|meu)[\\s_-]*)?(?:compra|pedido|encomenda|pago|pagamento)",
    "fechar[\\s_-]*(?:(?:o|a)[\\s_-]*)?(?:pedido|compra|encomenda)",
    "enviar", "eliminar", "borrar", "suprimir", "apagar", "excluir", "dar(?:me|se)?[\\s_-]*de[\\s_-]*baja",
    "guardar", "salvar",
    // Italian.
    "acquistare", "pagare", "procedi[\\s_-]*all['’]\\s*(?:acquisto|ordine)",
    "procedi[\\s_-]*con[\\s_-]*(?:l['’]\\s*)?ordine", "concludi[\\s_-]*(?:l['’]\\s*)?(?:acquisto|ordine)",
    "vai[\\s_-]*alla[\\s_-]*cassa",
    "inviare", "eliminare", "cancellare", "disdici", "disdire", "salvare",
    // Dutch.
    "kopen", "koop[\\s_-]*nu", "betalen", "betaal(?!-)", "bestel(?!-)", "afrekenen", "reken[\\s_-]*af",
    "naar[\\s_-]*de[\\s_-]*kassa", "bestelling[\\s_-]*(?:plaatsen|afronden|bevestigen)",
    "(?:plaats|bevestig)[\\s_-]*(?:(?:je|jouw|uw|de)[\\s_-]*)?(?:bestelling|betaling)", "betaling[\\s_-]*bevestigen",
    "verzend(?!-)", "versturen", "verstuur", "verwijderen", "verwijder(?!-)", "opzeggen", "opslaan",
  ].join("|")})(?![\\p{L}\\p{N}])`,
  "iu",
);
// Words that are also a headline's verb ("Apple acquista una startup",
// "Governo elimina portagens") count only where a button puts its verb, first
// in one of a control's own names, after marks, an icon font's name or a
// "yes", or right after an "and" ("Elimina account", "Paga ora", "Sì,
// elimina", "Prenota e paga"), and never in an address: an article's address
// holds its headline. Dutch "verzenden" is shipping too ("Verzenden en
// retourneren"), so it counts last in a name, where Dutch puts the verb
// ("Bericht verzenden"). The classifier has the same words.
const CONSEQUENTIAL_FIRST_IN_NAME = new RegExp(
  "(?:^(?:[^\\p{L}\\p{N}]|[a-z]+(?:_[a-z]+)+(?![\\p{L}\\p{N}])|(?:yes|ok|oui|s[iìí]|sim|ja)(?![\\p{L}\\p{N}]))*" +
    "|(?<![\\p{L}\\p{N}])(?:e|ed|y|et)\\s+)" +
    `(?:${[
      "compra", "compre", "paga", "pague", "acquista", "ordina[\\s_-]*(?:ora|adesso|subito)",
      "(?:conferma|completa|finalizza)[\\s_-]*(?:l['’]\\s*)?acquisto",
      "(?:effettua|conferma|completa|invia)[\\s_-]*(?:l['’]\\s*)?ordine", "conferma[\\s_-]*(?:il[\\s_-]*)?pagamento",
      "invia", "env[íi]a", "envíe", "elimina", "elimine", "cancella", "borra", "borre", "apague", "exclua", "salva",
    ].join("|")})(?![\\p{L}\\p{N}-])`,
  "iu",
);
const CONSEQUENTIAL_LAST_IN_NAME = /(?<![\p{L}\p{N}])verzenden[^\p{L}\p{N}]*$/iu;

// The control's own names and address, the fields the Desktop Personal
// Browser's high-impact check reads, plus its id and name attributes. Never
// its structure: every <button> without a type attribute reports the input
// type "submit", every control in a POST form reports the method "post", and
// formActionText carries the text of the whole form, so scanning them made
// every typeless menu button, and every control on a page wrapped in one
// form, ask under routine browsing. Form submission is checked on its own
// (isFormSubmissionControl).
function controlNameContent(description) {
  return [...controlOwnNames(description), description.href]
    .filter((value) => typeof value === "string")
    .join(" ")
    .trim();
}

// The same names one by one, without the address.
function controlOwnNames(description) {
  const hints = description.nameHints || nameHintsOf(null);
  return [
    description.label,
    description.idAttribute,
    description.ariaLabel,
    description.ariaLabelledByText,
    description.placeholder,
    description.nameAttribute,
    description.titleAttribute,
    description.valueAttribute,
    description.labels,
    description.text,
    hints.tooltip,
    hints.image,
  ].filter((value) => typeof value === "string");
}

// A word that counts only first or last in one name.
function hasPlacedConsequentialWord(name) {
  return CONSEQUENTIAL_FIRST_IN_NAME.test(name) || CONSEQUENTIAL_LAST_IN_NAME.test(name);
}

function isConsequentialAction(description) {
  return CONSEQUENTIAL_ACTION_PATTERN.test(controlNameContent(description)) ||
    controlOwnNames(description).some(hasPlacedConsequentialWord);
}

function isFormSubmissionControl(description) {
  const tag = String(description.tag || "").toLowerCase();
  const type = String(description.inputType || "").toLowerCase();
  return (
    (tag === "input" && ["submit", "image"].includes(type)) ||
    (tag === "button" && type !== "button" && type !== "reset" &&
      Boolean(description.formAction || description.formMethod || description.formActionText)) ||
    // An element whose click reaches a submit button (its label, anything
    // inside it, a field inside it) submits too.
    ["button", "nested"].includes(description.policy?.formSubmission)
  );
}

// The form submission a step makes, from the page's own answer: a click,
// Enter or Space on a submit button, Enter in a form's field or typing with
// submit. Null when the step submits no form, or the page did not say.
function stepFormSubmission(description, step, key = "") {
  return formSubmission.stepSubmission(policyTarget(description), step, key === "Space" ? " " : key);
}

// Octo uses no other windows: a form step whose submission opens one
// ("_blank", or a window name that is no frame of the page) is refused
// before it asks. A window a page opens by itself is still stopped and
// closed by the step's guard. Nor does Octo take a form step through a field
// inside a submit button: a click sends the form through that button and
// Enter through the default button, which can go elsewhere.
function refuseNewWindowOrNestedSubmission(submission) {
  if (submission && submission.newWindow) {
    throw new Error(
      "This form opens another window, which Octo never uses, so it was not submitted. Nothing was sent. Open the address with open_tab instead, or leave the form to the person.",
    );
  }
  if (submission && submission.nested) {
    throw new Error(
      "This control sits inside the form's submit button, so a click and Enter send the form in different ways. Octo takes neither, so nothing was sent. Leave this form to the person.",
    );
  }
}

// The sites the page a step acts on may send a form to (POST) while the step
// runs, enforced by the step's guard on the request itself, so a page that
// moves its form between the check and the step (a keydown or click
// handler), or a submit button the page describer cannot see (in a closed
// shadow tree, or laid over the control), sends nothing elsewhere. A form
// step may post to the page's own site and the site it was approved for; an
// ordinary step (one routine browsing takes without asking) to the page's
// own site only. A step the person approved that sends no form of its own is
// not limited: a page may build and send one after it, as checkout pages do.
// A page the step went on to load is not the one it acted on, so the limit
// ends when one does. Like the link-only check, it covers the tab's own
// document, not the page's frames: a form the page sends into one of its
// frames goes out like any other request the page's script makes.
function stepPostOrigins(readingStep, sourceOrigin, submission, destination) {
  if (submission) return [sourceOrigin, destination.destinationOrigin];
  return readingStep ? [sourceOrigin] : null;
}

// Runs inside the page with the form submission rules joined in front
// (FORM_ENTRIES_IN_PAGE), so it must not use anything from this file's scope.
// The [name, value] entries Enter in `element` sends: every control of the
// form the browser would include, hidden fields and the default button's
// value too. The field's own entry is at `own`; a type step replaces its
// value, so the page is never given the text (`keepOwn: false` reports it as
// null). Read from the controls themselves, never with new FormData(), which
// would run the page's formdata handlers, and through HTMLFormElement's own
// `elements`, which a control named "elements" shadows on the form. A form
// the rules cannot read in full (a file chooser, a form-associated custom
// element, too many entries) is reported incomplete, and the step asks. A
// field that sends nothing of its own (no name) is at `own` -1, beside every
// other entry of its form: the page's own script sends its text, so the step
// asks too (freeSearchEntries), and its prompt reads those entries
// (siteSearchLabel).
function formEntriesInPage(forms, element, request) {
  const MAX_ENTRIES = 64;
  const MAX_CHARS = 4_097;
  const incomplete = { kind: "form-entries", complete: false, entries: [], own: -1 };
  let implicit = null;
  let controls = [];
  try {
    implicit = forms.implicitSubmission(element);
    if (!implicit || implicit.blocked || !(implicit.form instanceof HTMLFormElement)) return incomplete;
    controls = Array.from(Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, "elements").get.call(implicit.form));
  } catch (_) {
    return incomplete;
  }
  const bounded = (value) => String(value).slice(0, MAX_CHARS);
  const entries = [];
  let own = -1;
  // The values one control sends, as the browser builds the form's entries.
  const valuesOf = (control, tag, type) => {
    if (tag === "BUTTON" || (tag === "INPUT" && ["submit", "image", "reset", "button"].includes(type))) {
      return control === implicit.button && type !== "image" ? [control.value] : [];
    }
    if (tag === "INPUT" && (type === "checkbox" || type === "radio")) return control.checked ? [control.value] : [];
    if (tag === "SELECT") return Array.from(control.selectedOptions || [], (option) => option.value);
    return tag === "INPUT" || tag === "TEXTAREA" ? [control.value] : [];
  };
  for (const control of controls) {
    if (entries.length > MAX_ENTRIES) return incomplete;
    const tag = String(control.tagName || "").toUpperCase();
    if (tag.includes("-")) return incomplete;
    if (!control.name || control.matches(":disabled")) continue;
    const type = String(control.type || "").toLowerCase();
    if (tag === "INPUT" && type === "file") return incomplete;
    const name = bounded(control.name);
    const values = valuesOf(control, tag, type);
    if (control === element && values.length > 0) {
      own = entries.length;
      if (request && request.keepOwn === false) {
        entries.push([name, null]);
        continue;
      }
    }
    for (const value of values) entries.push([name, bounded(value)]);
  }
  if (entries.length > MAX_ENTRIES) return incomplete;
  return { kind: "form-entries", complete: true, entries, own };
}

const FORM_ENTRIES_IN_PAGE = new Function(
  "...args",
  `return (${formEntriesInPage})((${formSubmission.formSubmissionRulesInPage})(), ...args);`,
);

// The mark a type step leaves on the field it typed into (typedFieldMarkInPage),
// so the prompt of a step that sends the page's form names it first.
const TYPED_FIELD_KEY = "instafy.sharedBrowser.typedField";

// Runs inside the page through Playwright, so it must not use anything from
// this file's scope. Marks the field a type step typed into. The mark is the
// field's own, like the covered mark (coveredBeforeInPage): the page cannot
// take it away, and a new page loads without it.
function typedFieldMarkInPage(element, request) {
  try {
    const key = Symbol.for(request.key);
    if (Object.getOwnPropertyDescriptor(element, key) === undefined) {
      Object.defineProperty(element, key, { value: true });
    }
  } catch (_) {
    // A field the page froze is named as before.
  }
  return true;
}

// Runs inside the page (SENT_FIELDS_IN_PAGE), so it must not use anything
// from this file's scope. The fields of `element`'s page a type step marked
// (typedFieldMarkInPage), in tree order, inside open shadow roots too: at
// most 24, among the page's first 50,000 elements.
function typedFieldsInPage(element, request) {
  const found = [];
  try {
    const key = Symbol.for(request.key);
    const doc = element.ownerDocument;
    const roots = [doc];
    let seen = 0;
    while (roots.length && found.length < 24 && seen < 50_000) {
      const walker = doc.createTreeWalker(roots.shift(), 1);
      for (let node = walker.nextNode(); node && found.length < 24 && seen < 50_000; node = walker.nextNode()) {
        seen += 1;
        const mark = Object.getOwnPropertyDescriptor(node, key);
        if (mark && mark.value === true) found.push(node);
        if (node.shadowRoot) roots.push(node.shadowRoot);
      }
    }
  } catch (_) {
    return found;
  }
  return found;
}

// The fields a form step sends something from, named the way the page
// labels them, never their values, and how many it sends in all
// (formSubmission's sentFields): first those a step typed into on the page.
const SENT_FIELDS_IN_PAGE = new Function(
  "element",
  "request",
  `return (${formSubmission.formSubmissionRulesInPage})().sentFields(element, Boolean(request && request.typed), (${typedFieldsInPage})(element, request));`,
);

// A step that sends no fields.
const NO_SENT_FIELDS = Object.freeze({ names: [], count: 0 });

// What a prompt says a form step sends: the masked names of its first 24
// fields, those a step typed into on the page first (a planner's stops,
// which a prompt left out while it named the form's day and time fields),
// and how many it sends in all (`count`, which the prompt says when the
// names are fewer); none when the step sends no form, sends nothing (a
// dialog form) or the page did not say. `typed` is the text a type step puts
// in the field first.
async function sentFields(target, submission, typed = null) {
  if (!submission || submission.method === "dialog") return NO_SENT_FIELDS;
  const sent = await target.locator
    .evaluate(SENT_FIELDS_IN_PAGE, { kind: "sent-fields", typed: typeof typed === "string" && typed !== "", key: TYPED_FIELD_KEY })
    .catch(() => null);
  if (!sent || !Array.isArray(sent.names)) return NO_SENT_FIELDS;
  const reported = sent.names.filter((name) => typeof name === "string" && name.trim());
  const names = reported
    .slice(0, 24)
    .map((name) => maskedDisplayText(Array.from(name.replace(/\s+/g, " ").trim()).slice(0, 40).join("")));
  // Never fewer than the names it gave: a count the page did not give, or
  // gave short, still counts each of them.
  const count = Math.max(reported.length, Number.isSafeInteger(sent.count) ? sent.count : 0);
  return names.length > 0 ? { names, count } : NO_SENT_FIELDS;
}

// The entries a page reported for a free site search, with the typed text in
// the field's own entry, or null when the answer is not exactly that shape.
function freeSearchEntries(answer, typed) {
  if (
    !answer || answer.kind !== "form-entries" || answer.complete !== true ||
    !Array.isArray(answer.entries) || !Number.isInteger(answer.own) ||
    answer.own < 0 || answer.own >= answer.entries.length
  ) {
    return null;
  }
  const entries = [];
  for (const [index, entry] of answer.entries.entries()) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string") return null;
    const typedHere = index === answer.own && typed !== null;
    if (typedHere ? entry[1] !== null : typeof entry[1] !== "string") return null;
    entries.push([entry[0], typedHere ? typed : entry[1]]);
  }
  return entries;
}

// Enter in the page's own search box, or typing into it with submit, that
// goes without a prompt (actionPolicy.isFreeSiteSearch): only under routine
// browsing, never in a field for a password, a code, a payment detail or
// another secret (sensitiveField), and only when every entry the form sends
// was read, the field's own included, none looks like a key and the address
// they make is not a risky one. `typed` is the text a type step puts in the
// field, or null for a press. The entries are tested here and kept nowhere.
// The step's guard then lets no form post leave the tab
// (FREE_SEARCH_POST_ORIGINS). In one of Octo's own tabs the page was opened in
// this run, and routine browsing covers the run's tabs alike.
async function freeSiteSearch(page, target, typed) {
  if (!target.description.policy || sensitiveField(target.description, "type", typed ?? undefined) ||
    !approvalProtocol.routineBrowsingAllowed()) {
    return false;
  }
  const facts = policyTarget(target.description);
  const pageUrl = page.url();
  // The submission itself first, so a step that is no site search reads
  // nothing more from the page.
  if (!actionPolicy.isFreeSiteSearch(facts, pageUrl, [])) return false;
  const answer = await target.locator
    .evaluate(FORM_ENTRIES_IN_PAGE, { kind: "form-entries", keepOwn: typed === null })
    .catch(() => null);
  const entries = freeSearchEntries(answer, typed);
  return entries !== null && actionPolicy.isFreeSiteSearch(facts, pageUrl, entries);
}

// The entries a site search that asks sends, for its prompt's words
// (siteSearchLabel): those freeSearchEntries reads, or, for a field with no
// name (`own` -1), every other entry of its form, read in full. Null when the
// answer is not exactly that shape.
function searchEntries(answer, typed) {
  if (!answer || answer.kind !== "form-entries" || answer.complete !== true || answer.own !== -1) {
    return freeSearchEntries(answer, typed);
  }
  if (!Array.isArray(answer.entries) || !answer.entries.every((entry) =>
    Array.isArray(entry) && entry.length === 2 && typeof entry[0] === "string" && typeof entry[1] === "string")) {
    return null;
  }
  return answer.entries.map(([name, value]) => [name, value]);
}

// The label of a site search that asks, which SITE_SEARCH_TITLE leads, or
// null when it asks as the form it is. A step reads as a search only by its
// form's structure, never by its words: what its form sends, read in full,
// passes the free site search's own test (actionPolicy.isFreeSiteSearch), a
// GET of the page's own origin the browser sends on Enter, with no value that
// looks like a key and no address a navigation there would ask for (an
// export, a sign-out). It asks only outside routine browsing, or because its
// field has no name, so the page's own script sends the text; the rest of its
// form is read and tested all the same. A field in no form, which the policy
// takes for a search by its words or its type alone, and whose Enter does
// whatever the page's script does, asks as before, naming the field; so does
// a form that cannot be read in full, and a form that posts or goes to
// another site, never in that category whatever its words ("Find…"). After
// the title: nothing when the search is all the form sends of the person's;
// else the control and the fields it sends, as any form step says them (a
// box ticked beside it). `typed` is as freeSiteSearch's.
async function siteSearchLabel(page, target, typed, sent) {
  const answer = await target.locator
    .evaluate(FORM_ENTRIES_IN_PAGE, { kind: "form-entries", keepOwn: typed === null })
    .catch(() => null);
  const entries = searchEntries(answer, typed);
  const facts = policyTarget(target.description);
  if (entries === null || !actionPolicy.isFreeSiteSearch(facts, page.url(), entries)) return null;
  // A field searched in that sends no text of its own (Enter in an empty
  // box) leaves every field the form sends something else.
  const ownEmpty = typed !== null ? typed === "" : answer.own >= 0 && entries[answer.own][1] === "";
  return facts.formFieldCount <= 1 && sent.count <= (ownEmpty ? 0 : 1)
    ? ""
    : promptLabel(target.description, "Submit this form", sent, SITE_SEARCH_TITLE);
}

// A free site search sends a GET of the page's own origin, so while it runs
// the tab may post a form nowhere: a page script that turns the search into
// a post is stopped before it leaves the browser.
const FREE_SEARCH_POST_ORIGINS = Object.freeze([]);

// Runs inside the page with the form submission rules joined in front
// (SEARCH_FIELD_OF_BUTTON_IN_PAGE), so it must not use anything from this
// file's scope. The field Enter in which sends exactly what a click on
// `element` sends: the one text field of the form of the button the click
// reaches, when Enter there clicks that very button (the form's default
// button) and nothing blocks it. Null for any other control, and for a form
// with no text field or more than one (a planner's start and end): its button
// is no site search's own.
function searchFieldOfButtonInPage(forms, element) {
  const TEXT_TYPES = new Set(["text", "search", "email", "url", "tel", "password", "number"]);
  try {
    const button = forms.keyActivatedButton(element);
    const form = button ? button.form : null;
    if (!(form instanceof HTMLFormElement)) return null;
    const controls = Array.from(Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, "elements").get.call(form));
    const fields = controls.filter((control) =>
      control instanceof HTMLInputElement && TEXT_TYPES.has(String(control.type).toLowerCase()));
    if (fields.length !== 1) return null;
    const implicit = forms.implicitSubmission(fields[0]);
    return implicit && implicit.form === form && implicit.button === button && !implicit.blocked ? fields[0] : null;
  } catch (_) {
    return null;
  }
}

const SEARCH_FIELD_OF_BUTTON_IN_PAGE = new Function(
  "...args",
  `return (${searchFieldOfButtonInPage})((${formSubmission.formSubmissionRulesInPage})(), ...args);`,
);

// A click on the page's own search button, which goes without a prompt when
// Enter in its search field would (freeSiteSearch, the same test on the same
// field): the button is the one Enter there clicks, so the click sends what
// Enter sends. A turn kept the person waiting to allow a click on a site's
// search button, where Enter in its field would have asked nothing. A
// planner's button, whose form has two fields or none, still asks. The field
// is described as a reading describes it, and kept nowhere.
async function freeSiteSearchButton(page, target) {
  if (target.description.policy?.formSubmission !== "button" || !approvalProtocol.routineBrowsingAllowed()) {
    return false;
  }
  const handle = await (async () => target.locator.evaluateHandle(SEARCH_FIELD_OF_BUTTON_IN_PAGE))().catch(() => null);
  const field = typeof handle?.asElement === "function" ? handle.asElement() : null;
  if (!field) {
    await (async () => handle?.dispose())().catch(() => {});
    return false;
  }
  try {
    const description = await describeElement(field, target.description.index, null);
    return description !== null && (await freeSiteSearch(page, { description, locator: field }, null));
  } finally {
    await field.dispose().catch(() => {});
  }
}

// Runs inside the page with the form submission rules joined in front
// (FORM_BUTTON_IN_PAGE), so it must not use anything from this file's scope.
// The button that sends the form `element` is in: the first of the form's
// controls a click on which submits it, the one Enter in a field of the form
// clicks. Null for a control in no form, and for a form with no such button.
function formButtonInPage(forms, element) {
  try {
    const form = element.form;
    if (!(form instanceof HTMLFormElement)) return null;
    const controls = Array.from(Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, "elements").get.call(form));
    return controls.find((control) => {
      if (forms.keyActivatedButton(control) !== control) return false;
      const submission = forms.submissionOf(control, null);
      return Boolean(submission) && submission.form === form && submission.via === "button";
    }) || null;
  } catch (_) {
    return null;
  }
}

const FORM_BUTTON_IN_PAGE = new Function(
  "...args",
  `return (${formButtonInPage})((${formSubmission.formSubmissionRulesInPage})(), ...args);`,
);

// What a step that set a control and sent nothing says of the control's form
// in its result's `done`: nothing for a control in no form, or in a form
// with no button of its own, else "Nothing was sent yet.", as a type step
// says. It names the
// form's button only where a click on it goes without a prompt, by the click
// step's own test (freeSiteSearchButton), and only on a page whose text may
// be named: a turn chose a planner's two stations, never pressed its button
// and wrote that the planner returned no route. A button whose press asks
// the person is not named. The button is described as a reading describes
// it, and kept nowhere.
async function unsentFormLine(page, target, documents) {
  const found = (async () => target.locator.evaluateHandle(FORM_BUTTON_IN_PAGE))().catch(() => null);
  const handle = await within(FIELD_READ_MS, found, undefined);
  if (handle === undefined) {
    // One that comes late is let go.
    found.then((late) => late?.dispose()).catch(() => {});
    return null;
  }
  const button = typeof handle?.asElement === "function" ? handle.asElement() : null;
  if (!button) {
    await (async () => handle?.dispose())().catch(() => {});
    return null;
  }
  try {
    const free = async () => {
      const description = await describeElement(button, target.description.index, null);
      const goesFree = description !== null && description.disabled !== true && documents !== null &&
        classifyStep("click", description, { pageUrl: page.url() }).verdict !== "refuse" &&
        !isConsequentialAction(description) &&
        (await freeSiteSearchButton(page, { description, locator: button })) &&
        (await pageTextMayBeNamed(page));
      return goesFree ? quotedControlLabel(description) : null;
    };
    const name = await within(FIELD_READ_MS, free().catch(() => null), null);
    return name ? `Nothing was sent yet: the form's button is ${name} (pressing it needs no prompt).` : NOT_SENT;
  } finally {
    await button.dispose().catch(() => {});
  }
}

// What a choose step did, in its result's `done`: the option, masked and cut
// like a control's name, and the list by its own name, or, for the option the
// list held already, that it did.
function chosenLine(option, listName, already = false) {
  const bounded = (value) => Array.from(value).slice(0, MAX_LABEL_CHARS).join("");
  const name = `"${bounded(maskedDisplayText(option))}"`;
  return already ? `${name} was already chosen.` : `Chose ${name}${listName ? ` in "${bounded(listName)}"` : ""}.`;
}

// A list the page draws as a select: the control `choose` sets. A list a page
// builds from other elements is clicked and typed into instead.
function isSelectDescription(description) {
  return String(description?.tag || "").toLowerCase() === "select";
}

// The most options of one list a choose step reads, and the most characters
// of their labels an answer lists.
const MAX_SELECT_OPTIONS = 10_000;
const MAX_OPTIONS_TEXT_CHARS = 1_500;
// How long a choice waits for the option it was judged on to be in its place,
// and the list to be shown and turned on.
const CHOICE_SELECT_TIMEOUT_MS = 2_000;

// Runs inside the page (see withShownRule). A select's options as a person
// reads them once it is open: whether it holds several at once, the options
// whose label reads as `request.wanted` (as written, or else with case,
// accents and spacing aside), how many there are, how many the page lets a
// person pick, and the first of them, for an answer that lists them. Each
// gives its label, its index, whether the page turned it off and whether
// the list holds it now. An option the page hides, alone or in a group, is
// left out (rule.optionOffered): nobody can pick it.
function selectOptionsInPage(rule, element, request) {
  if (!(element instanceof HTMLSelectElement)) {
    return { kind: "select-options", select: false, multiple: false, matches: [], options: [], count: 0, enabled: 0 };
  }
  const tidy = (value) => String(value || "").replace(/\s+/g, " ").trim();
  const key = (value) => String(value || "").normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
  const limit = Math.min(Math.max(Number(request && request.limit) || 0, 0), 10_000);
  const listChars = Math.min(Math.max(Number(request && request.listChars) || 0, 0), 4_000);
  const wanted = tidy(request && request.wanted);
  const wantedKey = key(wanted);
  const exact = [];
  const close = [];
  const options = [];
  let listed = 0;
  let count = 0;
  let enabled = 0;
  for (const option of Array.from(element.options).slice(0, limit)) {
    if (!rule.optionOffered(option)) continue;
    const label = tidy(option.label || option.text).slice(0, 500);
    const entry = {
      index: option.index,
      label,
      disabled: option.matches(":disabled"),
      selected: option.selected === true,
    };
    count += 1;
    if (!entry.disabled) enabled += 1;
    if (label === wanted) {
      exact.push(entry);
    } else if (key(label) === wantedKey) {
      close.push(entry);
    }
    if (listed <= listChars) {
      options.push(entry);
      listed += label.length + 2;
    }
  }
  return {
    kind: "select-options",
    select: true,
    multiple: element.multiple === true,
    matches: (exact.length ? exact : close).slice(0, 32),
    options,
    count,
    enabled,
  };
}

const SELECT_OPTIONS_IN_PAGE = withShownRule(selectOptionsInPage);

// A select's options as the page reports them (selectOptionsInPage), for
// `wanted`. The step stops when the page did not say.
async function selectOptions(target, wanted) {
  const answer = await target.locator
    .evaluate(SELECT_OPTIONS_IN_PAGE, {
      kind: "select-options",
      wanted,
      limit: MAX_SELECT_OPTIONS,
      listChars: MAX_OPTIONS_TEXT_CHARS,
    })
    .catch(() => null);
  if (
    !answer || answer.kind !== "select-options" || answer.select !== true ||
    !Array.isArray(answer.matches) || !Array.isArray(answer.options)
  ) {
    throw new Error("Shared Browser could not read this list's options, so nothing was chosen. Take a fresh snapshot.");
  }
  const entries = (values) => values
    .filter((option) =>
      option && Number.isSafeInteger(option.index) && option.index >= 0 && typeof option.label === "string")
    .map((option) => ({
      index: option.index,
      label: option.label.slice(0, 500),
      disabled: option.disabled === true,
      selected: option.selected === true,
    }));
  const counted = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : 0);
  return {
    multiple: answer.multiple === true,
    matches: entries(answer.matches),
    options: entries(answer.options),
    count: counted(answer.count),
    enabled: counted(answer.enabled),
  };
}

// A list's options for an error: as many whole labels as fit, then how many
// more of the `total` there are.
function optionsText(options, total) {
  let text = "";
  let listed = 0;
  for (const option of options) {
    if (option.label) {
      const next = text ? `${text}, ${option.label}` : option.label;
      if (next.length > MAX_OPTIONS_TEXT_CHARS) break;
      text = next;
    }
    listed += 1;
  }
  if (!text) return total > 0 ? "Its options have no labels to choose by." : "It has no options to choose from.";
  const more = Math.max(total - listed, 0);
  return `Its options: ${text}${more > 0 ? ` and ${more} more` : ""}.`;
}

// A page's text (a list's options, what covers a control) goes into an
// answer only where a snapshot would show that text, never on a page that is
// withheld, that may show a secret (a credential context, a secret field,
// masked text beside a reveal) or that could not be checked.
async function pageTextMayBeNamed(page) {
  if (await documentWithheld(page)) return false;
  const signals = await pageSecretSignals(page);
  if (!signals || signals.credentialContext || signals.secretField || signals.maskedNearReveal) return false;
  return !redaction.hasCredentialWord(await pageTitle(page));
}

// The option `wanted` names in a list (selectOptions): the one whose label
// reads the same, as written or with case, accents and spacing aside, that the
// page lets a person pick. Otherwise nothing is chosen, and the error lists
// the list's options so the next try can name one exactly, unless the page
// may show a secret.
async function optionNamed(page, list, wanted, listName) {
  const option = list.matches.find((candidate) => candidate.disabled !== true);
  if (option) return option;
  const text = String(wanted).replace(/\s+/g, " ").trim();
  const name = listName ? `"${listName}"` : "this list";
  const unlisted = (await pageTextMayBeNamed(page))
    ? null
    : "This page may show a secret, so its options are not listed: leave this list to the person.";
  if (list.matches.length) {
    const enabled = list.options.filter((candidate) => candidate.disabled !== true);
    throw new Error(`The page has turned off "${list.matches[0].label}" in ${name}, so nothing was chosen. ${unlisted || optionsText(enabled, list.enabled)}`);
  }
  throw new Error(`No option in ${name} is called "${text}", so nothing was chosen. ${unlisted || `${optionsText(list.options, list.count)} Choose one of them by its label.`}`);
}

// What a step was, for the turn's plain-language activity line
// (docs/Chat-Activity.md): its kind, the page it left the tab on (masked like
// the result's own address, and only on a site the run may read) and how it
// was allowed. Made from the browser's own state, never from page text.
// runtime-agent keeps only the kind, the address's host, a key of the address
// and the approval.
function stepActivity(page, step, approval = null) {
  let url = null;
  try {
    if (page && !page.isClosed() && !isBlankPage(page) && siteApproved(page.url())) {
      url = maskedUrl(page.url());
    }
  } catch (_) {
    url = null;
  }
  return { step, url, ...(approval ? { approval } : {}), ...(declinedCookies ? { declined: "cookies" } : {}) };
}

// How a step was allowed: "once" when it waited on a prompt (its site's or
// its own) and the person allowed it, "routine" when routine browsing took it
// without one, and nothing when it needed no answer (reading a site the run
// already uses).
function stepApproval() {
  if (stepAllowedAtPrompt) {
    return "once";
  }
  return approvalProtocol.routineBrowsingAllowed() ? "routine" : null;
}

// A reading step asks only for its site, and only the first time: "once"
// when that prompt was answered in this step.
function readingApproval() {
  return stepAllowedAtPrompt ? "once" : null;
}

function withActivity(result, activity) {
  return { ...result, activity };
}

// Runs inside the page through Playwright, so it must not use anything from
// this file's scope. Waits, at most `timeoutMs`, for the running animations
// and transitions that end, such as a menu opening or a drawer sliding in.
// Endless ones, such as a spinner, are not waited for.
function animationsSettledInPage(request) {
  const timeoutMs = Math.min(Math.max(Number(request && request.timeoutMs) || 0, 0), 2_000);
  const running = typeof document.getAnimations === "function"
    ? document.getAnimations().filter((animation) => {
        try {
          return animation.playState === "running" &&
            Number.isFinite(animation.effect.getComputedTiming().endTime);
        } catch (_) {
          return false;
        }
      })
    : [];
  if (!running.length) return true;
  let timer;
  return Promise.race([
    Promise.all(running.map((animation) => animation.finished.catch(() => null))).then(() => true),
    new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); }),
  ]).finally(() => clearTimeout(timer));
}

// The site's answers that an address has no page: a guessed address, or a page
// that is gone. Any other answer, a page whose text says it was not found
// included, is the step's page.
const NO_PAGE_STATUSES = new Set([404, 410]);
class NoPageError extends Error {
  constructor() {
    super(`This address has no page. ${NEXT_SOURCE}`);
  }
}

// A load the network cut: the site's connection closed or was reset, it sent
// nothing back, or the network changed under it. Chromium loads such a page
// again by itself about a second after its error page shows, and the page
// often comes then: a step answered at once that Instafy's browser couldn't
// reach a shop's product page, which the tab showed two seconds later at the
// address the shop's redirect led to, and the turn ended without it (a local
// test, Nov 10). So the step waits for that reload, as a person would, and the
// page it brings is the step's (reloadBroughtAPage); the step fails only when
// the tab ends on no page. Any other failure ends the step at once.
const CUT_LOAD = /\bnet::ERR_(?:CONNECTION_(?:CLOSED|RESET|ABORTED)|EMPTY_RESPONSE|NETWORK_CHANGED)\b/u;
// How long a step whose load the network cut waits for the browser's own
// reload to begin.
const RELOAD_LOOK_MS = 2_500;

// Whether the browser's own reload of a load the network cut (CUT_LOAD)
// brought a page: the reload began within RELOAD_LOOK_MS, and the tab then
// showed a web page before `deadline`. A reload the network cut again fails
// in place, the error page still shown. It loads under the step's guards, as
// the step's own load did.
function reloadBroughtAPage(page, deadline) {
  const left = () => Math.max(deadline - Date.now(), 1);
  const tabLoad = (request) => {
    try {
      return request.isNavigationRequest() && request.frame() === page.mainFrame();
    } catch (_) {
      return false;
    }
  };
  return new Promise((resolve) => {
    let reloading = false;
    let timer = null;
    const end = (brought) => {
      clearTimeout(timer);
      page.off("request", began);
      page.off("framenavigated", shown);
      page.off("requestfailed", failed);
      resolve(brought);
    };
    const began = (request) => {
      if (reloading || !tabLoad(request)) return;
      reloading = true;
      clearTimeout(timer);
      timer = setTimeout(() => end(false), left());
    };
    const shown = (frame) => {
      if (reloading && frame === page.mainFrame()) end(/^https?:/iu.test(frame.url()));
    };
    const failed = (request) => {
      if (reloading && tabLoad(request)) end(false);
    };
    page.on("request", began);
    page.on("framenavigated", shown);
    page.on("requestfailed", failed);
    timer = setTimeout(() => end(false), Math.min(RELOAD_LOOK_MS, left()));
  });
}

// Loads the address navigate or open_tab asked for, as one page.goto that waits
// for the document to load would, but reads the site's answer as soon as the
// tab has it: an address with no page fails the step then (its line reads
// "Tried opening <site>"), without waiting for the not-found page to load. A
// load the network cut ends on the page the browser's own reload brings, if
// any (CUT_LOAD).
async function openAddress(page, url) {
  const deadline = Date.now() + 30_000;
  // The site's answer for the tab's own document, after any redirects, as it
  // comes: Chromium fails the load of a 404 or 410 with an empty body itself
  // (net::ERR_HTTP_RESPONSE_CODE_FAILURE), so page.goto never returns it. A
  // reload's answer counts the same.
  let status = null;
  const answered = (response) => {
    try {
      const request = response.request();
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) status = response.status();
    } catch (_) {
      // An answer that belongs to no frame is not the tab's document.
    }
  };
  page.on("response", answered);
  let response = null;
  try {
    response = await page.goto(url, { waitUntil: "commit", timeout: 30_000 });
  } catch (error) {
    const message = String(error?.message || "");
    if (NO_PAGE_STATUSES.has(status) && /\bERR_HTTP_RESPONSE_CODE_FAILURE\b/u.test(message)) {
      throw new NoPageError();
    }
    if (!CUT_LOAD.test(message)) throw error;
    if (!(await reloadBroughtAPage(page, deadline))) {
      throw NO_PAGE_STATUSES.has(status) ? new NoPageError() : error;
    }
  } finally {
    page.off("response", answered);
  }
  if (NO_PAGE_STATUSES.has(response ? response.status() : status)) {
    // The not-found page stops loading while the step's guards still hold, and
    // they hold as long after that as after any page a step loads
    // (settleAfterAction): what it would load next (a refresh, or a script
    // that sends the tab on, to a link-only site too) is stopped before it
    // leaves the browser, as it was while the step waited for the page.
    await within(GUARD_RELEASE_MS, stopLoading(page).catch(() => false), false);
    await page.waitForTimeout(250).catch(() => {});
    throw new NoPageError();
  }
  await page.waitForLoadState("domcontentloaded", { timeout: Math.max(deadline - Date.now(), 1) });
}

// Runs inside the page (PAGE_READING_IN_PAGE). What a step's reading is
// compared with before and after the step, as one short digest the page works
// out itself: nothing of the page leaves it. It is what the reading shows: the
// text a person can see, read by the reading's own rule (shownTextInPage), so
// a part a step shows in place (a section that slides open, a drawer, a menu
// that fades in) counts, as the body's whole text would not; what the fields
// a person can see hold, which no text shows (a field typed into, an option
// chosen, a box checked), never one nobody sees (a hidden field a page fills
// as it works, which kept a step from waiting for its result); the states a
// reading gives its controls (checked, pressed, selected, open); and where the
// page is scrolled to. Never whether a control is turned off: a button that
// turns itself off while its result loads would read as that result.
function pageReadingInPage(rule, shownText, request) {
  const doc = document;
  const body = doc.body;
  if (!body) return "";
  const shown = shownText(rule, { limit: request.limit, window: request.window });
  const states = [];
  const MAX_JUDGED = 2_000;
  let visited = 0;
  let judged = 0;
  const seen = (element) => {
    if (judged >= MAX_JUDGED) return true;
    judged += 1;
    try {
      return rule.elementShown(element);
    } catch (_) {
      return true;
    }
  };
  const visit = (root) => {
    const walker = doc.createTreeWalker(root, 1);
    for (let node = walker.nextNode(); node && visited < 50_000; node = walker.nextNode()) {
      visited += 1;
      const tag = String(node.tagName).toUpperCase();
      let state = null;
      if (tag === "INPUT") {
        const type = String(node.type).toLowerCase();
        state = type === "checkbox" || type === "radio"
          ? String(node.checked)
          : type === "password" ? String(node.value.length) : type === "hidden" ? null : node.value;
      } else if (tag === "TEXTAREA") {
        state = node.value;
      } else if (tag === "SELECT") {
        state = Array.from(node.selectedOptions || [], (option) => option.index).join(",");
      }
      const checked = node.getAttribute("aria-checked");
      const pressed = node.getAttribute("aria-pressed");
      const selected = node.getAttribute("aria-selected");
      const expanded = node.getAttribute("aria-expanded");
      if (checked !== null || pressed !== null || selected !== null || expanded !== null) {
        state = `${state === null ? "" : state}\u0002${[checked, pressed, selected, expanded].join(",")}`;
      }
      if (state !== null && seen(node)) states.push(state);
      if (node.shadowRoot) visit(node.shadowRoot);
    }
  };
  visit(body);
  const all = [
    `${Math.round(window.scrollX)},${Math.round(window.scrollY)}`,
    doc.title,
    shown.text,
    JSON.stringify([shown.start, shown.end, shown.above, shown.below, shown.more, shown.markers]),
    states.join("\u0001"),
  ].join("\u0000");
  let first = 0x811c9dc5;
  let second = 5381;
  for (let index = 0; index < all.length; index += 1) {
    const code = all.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193) >>> 0;
    second = (Math.imul(second, 33) + code) >>> 0;
  }
  return `${all.length}.${first.toString(16)}.${second.toString(16)}`;
}
const PAGE_READING_IN_PAGE = new Function(
  "...args",
  `return (${pageReadingInPage})((${shownRuleInPage})(), (${shownTextInPage}), ...args);`,
);

// Runs inside the page through Playwright, with fieldListRulesInPage's rules
// joined in front (SUGGESTION_FIELD_IN_PAGE), so it must not use anything from
// this file's scope. The field whose own list of suggestions holds `element`,
// an option a person picks as they type (a planner's stops): the focused
// field, inside open shadow roots too, when `element` is one of its list's
// rows or the one control in a row (fieldListRulesInPage), or an option in a
// list it or the combobox it sits in names as its own (`aria-controls`,
// `aria-owns`, the list its active option is in) or holds, or, for a field
// that says it opens a list and names none, any option. Null for anything
// else.
function suggestionFieldInPage(rules, element) {
  try {
    if (!element || typeof element.matches !== "function") return null;
    const field = rules.focusedField(element.ownerDocument);
    if (!field || field === element) return null;
    const inside = (node, list) => {
      for (let current = node, depth = 0; current && depth < 512; current = current.parentNode || current.host, depth += 1) {
        if (current === list) return true;
      }
      return false;
    };
    const list = rules.listOf(field);
    if (list.rows.some((row) => row === element || (!row.matches("[role=option]") && inside(element, row)))) {
      return field;
    }
    if (!element.matches("[role=option]")) return null;
    if (list.lists.length) return list.lists.some((each) => inside(element, each)) ? field : null;
    return list.named ? field : null;
  } catch (_) {
    return null;
  }
}
const SUGGESTION_FIELD_IN_PAGE = new Function(
  "...args",
  `return (${suggestionFieldInPage})((${fieldListRulesInPage})(), ...args);`,
);

// Runs inside the page. Moves focus as a press of `element` is about to: to
// the control, or out of the field that holds it when the control takes none.
// The field that holds it is looked for inside open shadow roots too, where
// the document names only their host.
function focusLikeAPressInPage(element) {
  const doc = element.ownerDocument;
  const focused = () => {
    let node = doc.activeElement;
    for (let depth = 0; node && node.shadowRoot && node.shadowRoot.activeElement && depth < 64; depth += 1) {
      node = node.shadowRoot.activeElement;
    }
    return node;
  };
  const inside = (node) => {
    for (let current = node, depth = 0; current && depth < 512; current = current.parentNode || current.host, depth += 1) {
      if (current === element) return true;
    }
    return false;
  };
  const before = focused();
  if (typeof element.focus === "function") element.focus({ preventScroll: true });
  const now = focused();
  if (now && now === before && now !== doc.body && now !== doc.documentElement && !inside(now) &&
    typeof now.blur === "function") {
    now.blur();
  }
  return true;
}

// How long a step whose page still reads as it did before it reads the page
// again, and how often. The look holds the snapshot the step's answer once
// left to the turn ("take a snapshot before saying nothing appeared"): turns
// took none and ended on a guess, one that a planner gave no route, and a list
// that came 4 seconds after a key press was in the step's reading while its
// answer said the page read as before (a local test, Nov 17). So the step
// looks as long as the turn's snapshot would have come, and answers with the
// page as it is then.
const UNCHANGED_LOOK_MS = 6_000;
const UNCHANGED_EVERY_MS = 250;
// What a step's result says when its page still reads as it did before it,
// in the reading the result gives too (stillAsBefore).
const PAGE_UNCHANGED = `The page still reads as it did before this step, ${UNCHANGED_LOOK_MS / 1000} seconds after it: this result is the page as it is now.`;

// A delayed navigation can finish between looks. Wake on a newly loaded
// document, never on a DOM mutation (a temporary loading message may come
// before the result). Remove the listener even if the page never loads.
async function waitForNextLook(page, ms) {
  let loaded;
  const event = new Promise((resolve) => { loaded = () => resolve(true); });
  page.on("domcontentloaded", loaded);
  try {
    return await within(ms, event, false);
  } finally {
    page.off("domcontentloaded", loaded);
  }
}

// The page's reading as a step finds it (pageReadingInPage), or null when the
// page cannot say in time.
async function readingOf(page) {
  const reading = await within(
    FIELD_READ_MS,
    page.evaluate(PAGE_READING_IN_PAGE, {
      kind: "page-reading",
      limit: MAX_VISIBLE_TEXT_CHARS * 5,
      window: TEXT_WINDOW_CHARS,
    }).catch(() => null),
    null,
  );
  return typeof reading === "string" ? reading : null;
}
// The page as a step finds it right before it acts: its address, its document
// and its reading, or null when the page cannot say in time.
async function readingBefore(page) {
  const [reading, documentId] = await Promise.all([readingOf(page), documentOf(page)]);
  return reading === null ? null : { url: page.url(), documentId, reading };
}
// The page's document (documentIdentity), or null when the browser cannot
// say in time.
async function documentOf(page) {
  return await within(FIELD_READ_MS, documentIdentity(page), null);
}

// Brings what a press of the control changes by itself into the page before
// the step reads it (readingBefore): the pointer over it and the focus on it.
// Read before them, a tip shown on hover, or a field's suggestions closed as
// it lost focus, read as the page answering the press, and the step returned
// before its result was drawn. An option of the field's own suggestions
// (`keepFocus`, suggestionFieldInPage) leaves the focus in the field: a
// person's press on one does, as such a list keeps it there, while the focus
// taken out of the field first closed a planner's list, and every click on a
// named stop failed on an option no longer in the page (a local test, Nov 19).
async function pointAtControl(target, { hover = true, keepFocus = false } = {}) {
  if (hover && typeof target.locator.hover === "function") {
    await Promise.resolve()
      .then(() => target.locator.hover({ timeout: POINT_AT_CONTROL_MS }))
      .catch(() => {});
  }
  if (keepFocus) return;
  await Promise.resolve()
    .then(() => target.locator.evaluate(focusLikeAPressInPage, { kind: "press-focus" }))
    .catch(() => {});
}
const POINT_AT_CONTROL_MS = 1_000;

// Waits for what a step loads. A step that opens a new document is read once
// it has loaded and settled. A result a page draws in place (a planner's
// route, a search's list) loads no new document, and was read before it was
// drawn: a click's reading matched the one before it, and the turn said the
// planner showed no route while the route was on the page. So a step given
// its page as it was before it (`before`) that left it on the same document,
// reading as it did, reads it again for up to UNCHANGED_LOOK_MS: at the same
// address, or at one the page put in its address bar itself (a search that
// writes its words there and draws its list after). True when the page still
// reads as it did then, which the step's result says (PAGE_UNCHANGED). Its
// fields count with its text, so a step that only changed a field (an option
// chosen, a box checked) does not wait.
async function settleAfterAction(page, before = null) {
  const settle = async () => {
    await page.waitForLoadState("domcontentloaded", { timeout: 8_000 }).catch(() => {});
    await page.waitForTimeout(250).catch(() => {});
    // A menu or drawer that opens with a transition is observed where it lands.
    await page
      .evaluate(animationsSettledInPage, { kind: "animations-settled", timeoutMs: 1_000 })
      .catch(() => {});
  };
  await settle();
  if (!before) return false;
  // Whether the page holds another document than the step began on, or, when
  // the browser does not say, `unknown`: one that reads as the last (a link to
  // the page it is on) loaded what the step asked for too.
  const newDocument = async (unknown) => {
    const current = before.documentId === null ? null : await documentOf(page);
    return current === null ? unknown : current !== before.documentId;
  };
  const until = Date.now() + UNCHANGED_LOOK_MS;
  for (let looks = 0; ; looks += 1) {
    // Another address is another page, unless the browser says the document
    // is the one the step began on.
    if (page.url() !== before.url && (await newDocument(true))) {
      // A document that came while the step looked loads and settles first.
      if (looks > 0) await settle();
      else await page.waitForLoadState("domcontentloaded", { timeout: 8_000 }).catch(() => {});
      return false;
    }
    const now = await readingOf(page);
    const last = Date.now() >= until || stepClock.isUp();
    if (now !== before.reading || ((looks === 0 || last) && (await newDocument(false)))) {
      // What came while the step looked is read once it has settled too.
      if (looks > 0) await settle();
      return false;
    }
    if (last) return true;
    const wait = Math.min(UNCHANGED_EVERY_MS, Math.max(0, until - Date.now()));
    if ((await waitForNextLook(page, wait)) && (await newDocument(false))) {
      await settle();
      return false;
    }
  }
}

// Whether a step whose look found its page as it was before it
// (settleAfterAction: `unchanged`) still finds it so once it has read the page
// its result gives: a list that came between the look and that reading was in
// the result while its answer said the page read as before.
async function stillAsBefore(page, before, unchanged) {
  return Boolean(unchanged && before && page.url() === before.url && (await readingOf(page)) === before.reading);
}

function resolvedTargetDestination(description, currentUrl) {
  // A dialog submission closes a dialog and sends nothing.
  const dialog = !description.href && String(description.formMethod || "").toLowerCase() === "dialog";
  const raw = dialog ? "" : description.href || description.formAction || "";
  if (!raw) {
    return null;
  }
  try {
    const destination = new URL(raw, currentUrl);
    if (
      !["http:", "https:"].includes(destination.protocol) ||
      !destination.hostname ||
      destination.username ||
      destination.password
    ) {
      return null;
    }
    return destination.toString();
  } catch (_) {
    return null;
  }
}

// An address without its fragment, the part a link to a place on its page
// adds: the page it loads.
function addressWithoutFragment(address) {
  try {
    const url = new URL(address);
    url.hash = "";
    return url.toString();
  } catch (_) {
    return address;
  }
}

// The step stays on the site it was judged on. A page that moved to another
// site after the person said yes in this step ends the browser run
// (approval_stale): their yes was for a step on that site, and the reply says
// the page changed after it. One that moved while nobody was asked only fails
// the step, and a fresh snapshot judges the site it is on now.
function assertSameOrigin(actualUrl, expectedOrigin) {
  if (approvalProtocol.normalizedOrigin(actualUrl) === expectedOrigin) {
    return;
  }
  if (stepAllowedAtPrompt) {
    throw new Error(
      "The page moved to another site after the person said yes, so the step was not done [approval_stale_non_retryable]",
    );
  }
  throw new Error("The page moved to another site, so nothing was done. Take a fresh snapshot.");
}

function assertSameTarget(
  actual,
  currentUrl,
  expectedFingerprint,
  expectedDestination,
  destinationMode = "target",
) {
  if (targetFingerprint(actual.description) !== expectedFingerprint) {
    throw controlChanged();
  }
  const targetDestination = resolvedTargetDestination(
    actual.description,
    currentUrl,
  );
  const actualDestination =
    destinationMode === "none"
      ? null
      : targetDestination ||
        (destinationMode === "target-or-page" ? currentUrl : null);
  const actualBinding = approvalProtocol.destinationBinding(actualDestination);
  if (
    actualBinding.destinationFingerprint !==
      expectedDestination.destinationFingerprint ||
    actualBinding.destinationOrigin !== expectedDestination.destinationOrigin
  ) {
    throw controlChanged();
  }
}

// Runs inside the page, before a scroll's wheel in the middle of the view and
// again after it (`settle`, two frames on, so the answer is the page's own).
// `offsets` is where the document and every box around the middle that can
// be scrolled stand, also one that hides its overflow and is scrolled by its
// page's script. `shows` is what the view shows at its middle and halfway
// from there to each edge: which element, where its box is, and its
// picture's address or the first 64 characters of its text, the text of the
// elements inside it included (a terminal's row of spans, an editor's line,
// a calendar's day). A part that moves what it shows without scrolling, like
// an editor or a carousel that shifts its content or a terminal that draws
// its rows anew, changes one of those. Neither changes when something in the
// middle took the wheel and moved nothing, like a map that zooms or a list
// at its end that keeps scrolls to itself. `corner` is where a wheel reaches
// the document itself then: the first corner of the view that is outside
// what the middle shows (a wheel there goes the way the first one went),
// with no frame around it, no box that scrolls that way by itself or keeps
// a scroll from passing on, and not on the field the focus is in (a wheel
// steps a number field). It is null when no second wheel is to be made: the
// document cannot scroll that way (down or up it needs room left that way,
// sideways any room, and the page must not hide that overflow), the middle
// shows a frame or something the page laid over itself (a dialog, a pane of
// its own), the view is zoomed in (a pinch, whose own scroll the offsets do
// not show), or every corner is taken. The body's overflow is the page's
// when the root leaves its own visible.
function wheelReachInPage({ x, y, at, settle }) {
  const read = () => {
    const root = document.scrollingElement;
    if (!root) return { kind: "wheel-reach", offsets: [], shows: [], corner: null };
    const rootStyle = getComputedStyle(document.documentElement);
    const bodyStyle = document.body ? getComputedStyle(document.body) : null;
    const bodyIsPage = rootStyle.overflowX === "visible" && rootStyle.overflowY === "visible" && bodyStyle !== null;
    const page = bodyIsPage ? bodyStyle : rootStyle;
    const isPage = (node) => node === document.documentElement || (bodyIsPage && node === document.body);
    const open = (overflow) => overflow !== "hidden" && overflow !== "clip";
    const scrolls = (overflow) => overflow === "auto" || overflow === "scroll" || overflow === "overlay";
    const roomY = (node) =>
      y > 0 ? node.scrollTop + node.clientHeight < node.scrollHeight - 1 : y < 0 && node.scrollTop > 1;
    const roomX = (node) => x !== 0 && node.scrollWidth > node.clientWidth + 1;
    const isFrame = (node) => ["IFRAME", "FRAME", "EMBED", "OBJECT"].includes(String(node.tagName).toUpperCase());
    const up = (node) => node.assignedSlot || node.parentElement || (node.parentNode && node.parentNode.host) || null;
    const hitAt = (left, top) => {
      let hit = document.elementFromPoint(left, top);
      for (let depth = 0; hit && hit.shadowRoot && depth < 32; depth += 1) {
        const inner = hit.shadowRoot.elementFromPoint(left, top);
        if (!inner || inner === hit) break;
        hit = inner;
      }
      return hit;
    };
    // Whether `visit` stopped the way up from what is at a point, short of
    // the page itself.
    const around = (left, top, visit) => {
      for (
        let node = hitAt(left, top), depth = 0;
        node && node.nodeType === 1 && depth < 512 && !isPage(node);
        node = up(node), depth += 1
      ) {
        if (visit(node, getComputedStyle(node))) return true;
      }
      return false;
    };
    const offsets = [root.scrollLeft, root.scrollTop];
    let overPage = false;
    around(at.x, at.y, (node, style) => {
      if (isFrame(node) || style.position === "fixed") overPage = true;
      if ((style.overflowX !== "visible" || style.overflowY !== "visible") && offsets.length < 256) {
        offsets.push(node.scrollLeft, node.scrollTop);
      }
      return false;
    });
    // The first 64 characters of the text inside `node`, read no further.
    const textOf = (node) => {
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
      let text = "";
      while (text.length < 64 && walker.nextNode()) text += walker.currentNode.nodeValue.replace(/\s+/g, " ");
      return text.slice(0, 64);
    };
    const samples = () => [
      [at.x, at.y],
      [at.x, at.y / 2],
      [at.x, at.y * 1.5],
      [at.x / 2, at.y],
      [at.x * 1.5, at.y],
    ].map(([left, top]) => {
      const hit = hitAt(left, top);
      if (!hit) return "";
      const box = hit.getBoundingClientRect();
      return [
        hit.tagName,
        Math.round(box.left),
        Math.round(box.top),
        Math.round(box.width),
        Math.round(box.height),
        hit.currentSrc ? String(hit.currentSrc).slice(-80) : textOf(hit),
      ].join(" ");
    });
    // Only the first look needs a candidate corner. No text comparison
    // will be made at all if it doesn't find one.
    if (settle) return { kind: "wheel-reach", offsets, shows: samples(), corner: null };
    const pinched = Boolean(window.visualViewport) && window.visualViewport.scale !== 1;
    if (overPage || pinched || !((open(page.overflowY) && roomY(root)) || (open(page.overflowX) && roomX(root)))) {
      return { kind: "wheel-reach", offsets, shows: [], corner: null };
    }
    const takes = (overflow, room, chaining) => scrolls(overflow) && (room || chaining === "contain" || chaining === "none");
    const takesWheel = (node, style) =>
      isFrame(node) ||
      (y !== 0 && takes(style.overflowY, roomY(node), style.overscrollBehaviorY)) ||
      (x !== 0 && takes(style.overflowX, roomX(node), style.overscrollBehaviorX));
    const shown = hitAt(at.x, at.y);
    const insideShown = (node) => {
      for (let depth = 0; node && depth < 512; node = up(node), depth += 1) {
        if (node === shown) return true;
      }
      return false;
    };
    let focused = document.activeElement;
    for (let depth = 0; focused && focused.shadowRoot && focused.shadowRoot.activeElement && depth < 32; depth += 1) {
      focused = focused.shadowRoot.activeElement;
    }
    const typedIn = focused && (["INPUT", "SELECT", "TEXTAREA"].includes(focused.tagName) || focused.isContentEditable);
    const right = root.clientWidth - 1;
    const bottom = root.clientHeight - 1;
    const corner = [
      [0, 0],
      [right, 0],
      [right, bottom],
      [0, bottom],
    ].find(([left, top]) => {
      const hit = hitAt(left, top);
      return hit && !insideShown(hit) && !(typedIn && focused.contains(hit)) && !around(left, top, takesWheel);
    });
    return { kind: "wheel-reach", offsets, shows: corner ? samples() : [], corner: corner ? { x: corner[0], y: corner[1] } : null };
  };
  if (!settle) return read();
  // A page nobody sees draws no frame: it is not waited for, and its answer
  // is not taken for settled. Nor is that of a page that drew none in time.
  if (document.visibilityState !== "visible") return null;
  return new Promise((resolve) => {
    let pending;
    const late = setTimeout(() => {
      cancelAnimationFrame(pending);
      resolve(null);
    }, 500);
    let frames = 0;
    const frame = () => {
      frames += 1;
      if (frames < 2) {
        pending = requestAnimationFrame(frame);
        return;
      }
      clearTimeout(late);
      resolve({ ...read(), settled: true });
    };
    pending = requestAnimationFrame(frame);
  });
}

// What the page answered wheelReachInPage, or null when it did not say.
function wheelReach(answer) {
  if (
    !answer ||
    answer.kind !== "wheel-reach" ||
    !Array.isArray(answer.offsets) ||
    !answer.offsets.every(Number.isFinite) ||
    !Array.isArray(answer.shows) ||
    !answer.shows.every((shown) => typeof shown === "string" && shown.length < 512)
  ) {
    return null;
  }
  const corner = answer.corner;
  return {
    offsets: answer.offsets.slice(0, 256),
    shows: answer.shows.slice(0, 8),
    corner: corner && Number.isFinite(corner.x) && Number.isFinite(corner.y) ? { x: corner.x, y: corner.y } : null,
    settled: answer.settled === true,
  };
}

async function viewport(page) {
  const size =
    page.viewportSize() ||
    (await page
      .evaluate(() => ({ width: globalThis.innerWidth, height: globalThis.innerHeight }))
      .catch(() => ({})));
  return { viewportW: size.width ?? null, viewportH: size.height ?? null };
}

// Only the form of a path is checked before the page is known.
const PATH_FORM_ORIGIN = "https://path.invalid";

// A navigation address: a full URL, or a path on the page's own site such as
// a snapshot link's href, resolved against `pageOrigin`. A path cannot leave
// that site, and a page without an http(s) origin takes full addresses only.
function validateNavigationUrl(raw, pageOrigin = PATH_FORM_ORIGIN) {
  if (typeof raw !== "string" || !raw.trim() || raw.length > MAX_URL_CHARS) {
    throw new Error("Shared Browser navigation requires a bounded URL string");
  }
  const value = raw.trim();
  let url;
  if (value.startsWith("/")) {
    if (!pageOrigin) {
      throw new Error("Shared Browser navigation needs a full address on a page without a site");
    }
    url = new URL(value, pageOrigin);
    if (url.origin !== pageOrigin) {
      throw new Error("Shared Browser navigation path must stay on the page's site");
    }
  } else {
    url = new URL(value);
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    !url.hostname ||
    url.username ||
    url.password
  ) {
    throw new Error("Shared Browser navigation requires a credential-free HTTP(S) URL");
  }
  return url.toString();
}

function validateOptionalTabId(body) {
  if (body.tabId !== undefined && !validTabId(body.tabId)) {
    throw new Error("Shared Browser tabId must be one tab id from list_tabs");
  }
}

function requireOnlyKeys(body, allowed) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("Shared Browser request body must be an object");
  }
  const unknown = Object.keys(body).find((key) => !allowed.has(key));
  if (unknown) {
    throw new Error(`Shared Browser request contains unsupported field ${unknown}`);
  }
}

// A step's control: one index of a reading, and that reading's snapshotId. An
// id that is no reading's at all (missing, or not 64 hex characters) is one
// this browser never gave, and nothing is done on the page. runtime-agent
// refuses such an id before this script runs, in the same words with the
// latest reading's id (snapshot_not_given_words in shared_browser.rs), which
// an error here could not carry: its words are masked.
function validateTarget(body) {
  const hasSnapshotId =
    typeof body.snapshotId === "string" && SNAPSHOT_ID_PATTERN.test(body.snapshotId);
  if (!hasSnapshotId) {
    throw new Error(
      "This snapshotId isn't one this browser gave in this run; use the latest reading's. Nothing was done on the page.",
    );
  }
  const hasIndex = Number.isInteger(body.index) && body.index >= 0 && body.index < 200;
  if (!hasIndex) {
    throw new Error(
      "Shared Browser action requires one valid index and its fresh snapshotId",
    );
  }
}

function validateRequestBody(requestPath, body) {
  if (requestPath === "/v1/request-human-input") {
    requireOnlyKeys(body, new Set(["indices", "snapshotId"]));
    if (!Array.isArray(body.indices) || body.indices.length < 1 || body.indices.length > 8 ||
        new Set(body.indices).size !== body.indices.length ||
        body.indices.some((index) => !Number.isInteger(index) || index < 0 || index >= 200) ||
        typeof body.snapshotId !== "string" || !SNAPSHOT_ID_PATTERN.test(body.snapshotId)) {
      throw new Error("Human input requires one to eight unique indices from a fresh snapshot");
    }
  } else if (requestPath === "/v1/navigate") {
    requireOnlyKeys(body, new Set(["url", "tabId"]));
    validateNavigationUrl(body.url);
    validateOptionalTabId(body);
  } else if (requestPath === "/v1/snapshot") {
    requireOnlyKeys(body, new Set(["tabId"]));
    if (!validTabId(body.tabId)) {
      throw new Error("Shared Browser snapshot needs one tab id from list_tabs");
    }
  } else if (requestPath === "/v1/tabs/open") {
    requireOnlyKeys(body, new Set(["url"]));
    validateNavigationUrl(body.url, null);
  } else if (requestPath === "/v1/tabs/select" || requestPath === "/v1/tabs/close") {
    requireOnlyKeys(body, new Set(["tabId"]));
    if (!validTabId(body.tabId)) {
      throw new Error("Shared Browser tab commands need one tab id from list_tabs");
    }
  } else if (requestPath === "/v1/click") {
    requireOnlyKeys(body, new Set(["index", "snapshotId"]));
    validateTarget(body);
  } else if (requestPath === "/v1/type") {
    requireOnlyKeys(body, new Set(["index", "snapshotId", "text", "submit"]));
    validateTarget(body);
    if (typeof body.text !== "string" || body.text.length > MAX_TEXT_CHARS) {
      throw new Error("Shared Browser type requires bounded text");
    }
    if (body.submit !== undefined && typeof body.submit !== "boolean") {
      throw new Error("Shared Browser type submit must be a boolean");
    }
  } else if (requestPath === "/v1/choose") {
    requireOnlyKeys(body, new Set(["index", "snapshotId", "option"]));
    validateTarget(body);
    if (typeof body.option !== "string" || !body.option.trim() || Array.from(body.option).length > MAX_OPTION_CHARS) {
      throw new Error("Shared Browser choose requires the option's label");
    }
  } else if (requestPath === "/v1/press") {
    requireOnlyKeys(body, new Set(["index", "snapshotId", "key"]));
    validateTarget(body);
    if (typeof body.key !== "string" || !ALLOWED_PRESS_KEYS.has(body.key)) {
      throw new Error("Shared Browser press key is not allowed");
    }
  } else if (requestPath === "/v1/scroll") {
    requireOnlyKeys(body, new Set(["x", "y"]));
    for (const key of ["x", "y"]) {
      if (
        body[key] !== undefined &&
        (!Number.isFinite(body[key]) || Math.abs(body[key]) > MAX_SCROLL_DELTA)
      ) {
        throw new Error(`Shared Browser scroll ${key} must be a bounded number`);
      }
    }
  }
}

async function clearHumanInputHighlights(page) {
  await page.evaluate(() => {
    const key = "__instafyHumanInputHighlights";
    const records = Array.isArray(globalThis[key]) ? globalThis[key].slice(0, 8) : [];
    for (const record of records) {
      if (!(record?.element instanceof HTMLElement)) continue;
      if (record.cue instanceof HTMLElement && record.cue.inert) record.cue.remove();
      if (record.element.style.outline === record.appliedOutline) record.element.style.outline = typeof record.outline === "string" ? record.outline : "";
      if (record.element.style.outlineOffset === "3px") record.element.style.outlineOffset = typeof record.offset === "string" ? record.offset : "";
    }
    globalThis[key] = [];
  });
}

// A credential or "may show a secret" step withholds the page before it runs,
// and the next other document a snapshot sees, however late it loads (see
// carriedWithholding). The step does not run when the page cannot be marked
// or identified.
async function withholdBeforeStep(page, classification) {
  if (!WITHHOLDING_CATEGORIES.has(classification.category)) {
    return false;
  }
  if (inAgentTab()) {
    // Octo's own tabs are for reading. A step that changes a key or may show
    // a secret belongs on the page the person chose, where its page stays
    // withheld across tabs and runs.
    throw new Error(
      "This step can change a key or show a secret, so Octo does not take it in its own tabs; it was not performed. Tell the person which step it is.",
    );
  }
  const documentId = await documentIdentity(page);
  if (!documentId || !(await withholdDocument(page))) {
    throw new Error(
      "Shared Browser could not keep this page withheld, so the step was not performed",
    );
  }
  approvalProtocol.withholdNextDocument(documentId);
  return true;
}

async function snapshotAfterStep(page, withholding) {
  if (withholding) {
    await withholdDocument(page);
  }
  return await snapshotForResult(page, { withhold: withholding, decline: !withholding });
}

// Octo's tabs. Next to the page the person chose for the run, Octo may open
// up to approvalProtocol.maxAgentTabs tabs of its own in the same, visible
// browser: every viewer sees them, they carry Octo's badge, and the person can
// take any of them over. Octo can use only those pages, never another tab the
// person or a page opened. runtime-agent closes them when the run ends, apart
// from the ones the person kept.
//
// Reads this run's tab record and drops tabs that are no longer open (the
// person closed one). The tab a command acts on is the record's current tab.
// A window a page in one of Octo's tabs opened by itself since the last step
// is closed first (see closeWindowsOpenedFromOctoTabs).
async function prepareTabs(browser, browserSession, useCurrentPage) {
  const before = approvalProtocol.readTabs();
  const wanted = new Set([EXPECTED_BROWSER_PAGE_ID, ...before.tabs.map((tab) => tab.tabId)]);
  let closedWindows = await closeWindowsOpenedFromOctoTabs(browserSession, before);
  let pages = await livePages(browser, wanted);
  let registry = approvalProtocol.readTabs();
  // Never prune a tab added while discovery was in flight as if it had
  // closed. Recheck popups and do the full scan for a changed target set.
  if (registry.tabs.some((tab) => !wanted.has(tab.tabId))) {
    closedWindows += await closeWindowsOpenedFromOctoTabs(browserSession, registry);
    pages = await livePages(browser);
    registry = approvalProtocol.readTabs();
  }
  const open = registry.tabs.filter((tab) => pages.has(tab.tabId));
  let currentTabId = registry.currentTabId;
  const lostCurrent = currentTabId !== null && !open.some((tab) => tab.tabId === currentTabId);
  if (lostCurrent) {
    currentTabId = null;
  }
  if (open.length !== registry.tabs.length || currentTabId !== registry.currentTabId) {
    registry = approvalProtocol.writeTabs({ currentTabId, tabs: open });
  }
  activePageId = registry.currentTabId ?? EXPECTED_BROWSER_PAGE_ID;
  const tabs = { pages, registry, lostCurrent };
  if (closedWindows) {
    // A window comes to the front when it opens; once it is closed, the tab
    // Octo acts on comes back to the front, never a neighbouring person's tab.
    await frontOctoTab(tabs);
  } else if (useCurrentPage && !before.tabs.length && !registry.tabs.length) {
    // Discovery just checked the run page's exact CDP id and we re-read
    // authority after it. No other tab, approval or navigation intervened.
    const page = pages.get(EXPECTED_BROWSER_PAGE_ID);
    if (page && !page.isClosed()) {
      resolvedPage = page;
      tabs.currentPage = page;
    }
  }
  return tabs;
}

// Between steps no controller is attached, so a page in one of Octo's tabs
// can open another window by itself (a timer, or a script still holding the
// activation of Octo's last click). Such a window is never one of Octo's tabs:
// it is not recorded, counted, badged or closed at the end of the run. So it
// is closed, together with any window it opened in turn, before the next step
// runs; runtime-agent closes them as they appear while the run holds the
// browser, and this catches any it has not closed yet. Windows the person's
// own pages open are left alone. Fails closed: a browser that cannot be
// asked takes no step.
async function closeWindowsOpenedFromOctoTabs(browserSession, registry) {
  const octoTabs = new Set(registry.tabs.map((tab) => tab.tabId));
  if (octoTabs.size === 0) return 0;
  let targetInfos;
  try {
    ({ targetInfos } = await browserSession.send("Target.getTargets"));
  } catch (_) {
    throw new Error("Shared Browser could not check for windows Octo's tabs opened, so nothing was done");
  }
  const pages = (Array.isArray(targetInfos) ? targetInfos : [])
    .filter((info) => info && info.type === "page" && validTabId(info.targetId));
  const fromOcto = new Set();
  for (let added = true; added;) {
    added = false;
    for (const info of pages) {
      const opener = typeof info.openerId === "string" ? info.openerId : "";
      if (
        opener && (octoTabs.has(opener) || fromOcto.has(opener)) &&
        !octoTabs.has(info.targetId) && info.targetId !== EXPECTED_BROWSER_PAGE_ID &&
        !fromOcto.has(info.targetId)
      ) {
        fromOcto.add(info.targetId);
        added = true;
      }
    }
  }
  for (const targetId of fromOcto) {
    await browserSession.send("Target.closeTarget", { targetId }).catch(() => {});
  }
  return fromOcto.size;
}

function validTabId(raw) {
  return typeof raw === "string" && raw.length > 0 && raw.length <= 256 && /^[A-Za-z0-9_-]+$/.test(raw);
}

// After Octo closes a tab or a window, the tab in front is one Octo uses: the
// tab it now acts on, else the page the person chose, else another of its own
// tabs. Never a tab the person or a page opened, so the person always sees a
// tab of the run, and its Take over, while Octo holds the browser.
async function frontOctoTab(tabs) {
  const candidates = [activePageId, EXPECTED_BROWSER_PAGE_ID, ...tabs.registry.tabs.map((tab) => tab.tabId)];
  for (const tabId of candidates) {
    const page = tabs.pages.get(tabId);
    if (page && !page.isClosed()) {
      await page.bringToFront().catch(() => {});
      return tabId;
    }
  }
  return null;
}

const UNKNOWN_TAB_MESSAGE =
  "Octo can use only the page the person chose for this run and the tabs Octo opened in it. Call list_tabs for their tab ids.";

// Makes `tabId` the tab later commands act on and brings it to the front, so
// viewers see the page Octo is working in.
async function selectTab(browser, tabs, tabId) {
  const isRunPage = tabId === EXPECTED_BROWSER_PAGE_ID;
  if (!isRunPage && !tabs.registry.tabs.some((tab) => tab.tabId === tabId)) {
    throw new Error(UNKNOWN_TAB_MESSAGE);
  }
  if (!tabs.pages.has(tabId)) {
    throw new Error(UNKNOWN_TAB_MESSAGE);
  }
  tabs.registry = approvalProtocol.writeTabs({
    currentTabId: isRunPage ? null : tabId,
    tabs: tabs.registry.tabs,
  });
  tabs.lostCurrent = false;
  activePageId = tabId;
  const page = await resolveExpectedPage(browser, tabs.pages.get(tabId));
  await page.bringToFront();
  return page;
}

// One line per tab Octo may use: its id, who opened it, whether it is the one
// Octo acts on, and its address and title once its site is approved in it.
async function describeTabs(tabs) {
  const kept = approvalProtocol.keptTabIds();
  const entries = [{ tabId: EXPECTED_BROWSER_PAGE_ID, openedBy: "person" }]
    .concat(tabs.registry.tabs.map((tab) => ({
      tabId: tab.tabId,
      openedBy: "octo",
      number: tab.number,
      label: `Octo's tab ${tab.number}`,
    })));
  const described = [];
  for (const entry of entries) {
    const page = tabs.pages.get(entry.tabId);
    if (!page) continue;
    const previous = activePageId;
    activePageId = entry.tabId;
    try {
      const line = {
        tabId: entry.tabId,
        openedBy: entry.openedBy,
        ...(entry.label ? { number: entry.number, label: entry.label } : {}),
        current: entry.tabId === previous,
        ...(kept.has(entry.tabId) ? { keptByPerson: true } : {}),
      };
      const linkOnlySite = linkOnlySiteForPage(page);
      if (isBlankPage(page)) {
        described.push({ ...line, blank: true, url: page.url() || "about:blank", title: "" });
      } else if (linkOnlySite) {
        described.push({ ...line, linkOnlySite, url: null, title: null });
      } else if (!siteApproved(page.url())) {
        described.push({ ...line, originApproved: false, url: null, title: null });
      } else {
        const title = await pageTitle(page);
        described.push({
          ...line,
          originApproved: true,
          url: redaction.redactUrl(page.url()).text,
          title: redaction.redactText(title, { credentialContext: redaction.hasCredentialWord(title) }).text,
        });
      }
    } finally {
      activePageId = previous;
    }
  }
  return {
    tabs: described,
    agentTabLimit: approvalProtocol.maxAgentTabs,
    agentTabsOpen: tabs.registry.tabs.length,
  };
}

async function executeTabCommand(browser, method, requestPath, body, tabs) {
  if (method === "GET" && requestPath === "/v1/tabs") {
    return withActivity(await describeTabs(tabs), stepActivity(null, "tabs"));
  }

  if (method === "POST" && requestPath === "/v1/tabs/select") {
    await selectTab(browser, tabs, body.tabId);
    return withActivity(await describeTabs(tabs), stepActivity(null, "tabs"));
  }

  if (method === "POST" && requestPath === "/v1/tabs/close") {
    const tabId = body.tabId;
    if (!tabs.registry.tabs.some((tab) => tab.tabId === tabId)) {
      throw new Error(
        "Octo can close only the tabs it opened in this run. Call list_tabs for their tab ids.",
      );
    }
    if (approvalProtocol.keptTabIds().has(tabId)) {
      throw new Error("The person kept this tab open, so Octo leaves it open. It was not closed.");
    }
    const page = tabs.pages.get(tabId);
    const remaining = tabs.registry.tabs.filter((tab) => tab.tabId !== tabId);
    // The record forgets the tab first: a tab that fails to close stays an
    // ordinary visible tab, never one Octo can still use.
    tabs.registry = approvalProtocol.writeTabs({
      currentTabId: tabs.registry.currentTabId === tabId ? null : tabs.registry.currentTabId,
      tabs: remaining,
    });
    activePageId = tabs.registry.currentTabId ?? EXPECTED_BROWSER_PAGE_ID;
    if (page) {
      await page.close({ runBeforeUnload: false });
      tabs.pages.delete(tabId);
    }
    // Chromium shows a neighbouring tab, which may be the person's; the tab
    // Octo now acts on comes to the front instead.
    await frontOctoTab(tabs);
    return withActivity({ closedTabId: tabId, ...(await describeTabs(tabs)) }, stepActivity(null, "tabs"));
  }

  if (method === "POST" && requestPath === "/v1/tabs/open") {
    if (tabs.registry.tabs.length >= approvalProtocol.maxAgentTabs) {
      throw new Error(
        `Octo already has ${approvalProtocol.maxAgentTabs} tabs open, so no tab was opened. Close one with close_tab, or reuse one with select_tab and navigate.`,
      );
    }
    if (tabs.registry.lastTabNumber >= approvalProtocol.maxAgentTabNumber) {
      throw new Error("Octo has opened as many tabs as one run may, so no tab was opened. Reuse one with select_tab and navigate.");
    }
    // A new tab has no site yet, so only a full address opens it.
    const url = validateNavigationUrl(body.url, null);
    assertMayOpen(url);
    refuseUnansweredAddress(url);
    refuseUngivenAddress(url);
    const step = classifyStep("navigate", null, { url });
    if (step.verdict === "ask" || addressWordsAsk(url)) {
      throw new Error(
        "Octo's own tabs are for reading, and this address does more than show a page, so no tab was opened. Leave it to the person.",
      );
    }
    const previousTabId = tabs.registry.currentTabId;
    activePageId = EXPECTED_BROWSER_PAGE_ID;
    const runPage = await resolveExpectedPage(browser, tabs.pages.get(EXPECTED_BROWSER_PAGE_ID));
    // The tab opens blank in the run's own browser context, where every
    // viewer sees it, and is recorded before anything asks or loads, so the
    // end of the run closes it whatever happens next.
    assertStepOnTime();
    const page = await runPage.context().newPage();
    const tabId = await cdpTargetIdForPage(page).catch(() => "");
    if (!validTabId(tabId) || tabId === EXPECTED_BROWSER_PAGE_ID) {
      await page.close({ runBeforeUnload: false }).catch(() => {});
      throw new Error("Shared Browser could not identify the new tab, so it was closed");
    }
    // The tab keeps this number, and its label, for as long as it is open.
    const number = tabs.registry.lastTabNumber + 1;
    tabs.registry = approvalProtocol.writeTabs({
      currentTabId: tabId,
      lastTabNumber: number,
      tabs: [...tabs.registry.tabs, { tabId, number, approvedOrigins: [] }],
    });
    tabs.pages.set(tabId, page);
    activePageId = tabId;
    let loading = false;
    try {
      await page.bringToFront();
      // A tab opens only a plain address (a risky one was refused above), so
      // the site's approval in this tab covers opening it: one prompt, which
      // names the exact address, and none once the site is approved here.
      await ensureSiteApproved(url, () => `Open ${labelAddress(url)} in a new tab`, { destinationUrl: url });
      const opened = await resolveExpectedPage(browser);
      stepStart = { page: opened, document: documentOf(opened) };
      const documents = await guardStepDocuments(opened);
      try {
        assertStepOnTime();
        emitAction({ type: "navigate", label: `Open a tab: ${url}`, url });
        loading = true;
        openingAddress = { url, startedAt: Date.now() };
        await openAddress(opened, url);
        await settleAfterAction(opened);
        documents.assertNoneBlocked();
      } catch (error) {
        documents.assertNoneBlocked(error);
        throw await unansweredLoadFailure(error, documents);
      } finally {
        await documents.release();
      }
      const settled = await resolveExpectedPage(browser);
      await emitNavigationResult(settled);
      return withActivity(
        { openedTab: true, ...(await readOnceDrawn(settled, () => snapshotForResult(settled, { decline: true }))) },
        stepActivity(settled, "open_tab", stepApproval()),
      );
    } catch (error) {
      if (!loading || error instanceof NoPageError) {
        // Nothing was approved or loaded, or the address has no page: the
        // tab goes again. When the run's authority is gone the record cannot
        // be written; the end of the run closes the tab then.
        try {
          const current = approvalProtocol.readTabs();
          tabs.registry = approvalProtocol.writeTabs({
            ...current,
            currentTabId: current.tabs.some((tab) => tab.tabId === previousTabId) ? previousTabId : null,
            tabs: current.tabs.filter((tab) => tab.tabId !== tabId),
          });
          activePageId = tabs.registry.currentTabId ?? EXPECTED_BROWSER_PAGE_ID;
          await page.close({ runBeforeUnload: false }).catch(() => {});
          tabs.pages.delete(tabId);
          await frontOctoTab(tabs);
          // The page the step acts on is the one Octo is back on, so the
          // closed tab never reads as the browser going away.
          await resolveExpectedPage(browser);
        } catch (_) {
          // Keep the approval error, which may end the run.
        }
      }
      throw error;
    }
  }

  throw new Error("Unsupported Shared Browser method/path combination");
}

// The steps that act in the tab they run in. One that ran in the chat's own
// tab marks it used for the run (chatTabUsed), so a later open_tab opens a
// tab of Octo's own; reading the page (snapshot, status) does not.
const CHAT_TAB_STEPS = new Set(["/v1/navigate", "/v1/click", "/v1/type", "/v1/choose", "/v1/press", "/v1/scroll"]);
// Set by execute: the step acts in the chat's own tab, and it is the turn's
// first page, which open_tab opened there (opensInChatTab).
let chatTabStep = false;
let openedInChatTab = false;
// What the turn's first open_tab says once its page opened in the chat's own
// tab. A turn opened a journey planner in a tab of its own for the third time,
// where neither a cookie notice's pause nor the planner's prompt can happen,
// though its run instructions say to work in the chat's tab and open a tab of
// its own only to keep a second page open.
const OPENED_IN_CHAT_TAB =
  "This turn's first page opened in the chat's own tab, not in a new one: open_tab opens a tab of Octo's own only to keep a second page open at the same time.";

// Whether an open_tab opens its page in the chat's own tab instead: the run
// has opened no tab of its own and no step of it has acted in the chat's tab
// yet, so there is no second page to keep open, unless the page there is one
// to keep (chatPageKept, which execute asks next). Only a plain address, which
// open_tab itself would open: one it refuses as doing more than show a page
// is still refused in its own words.
function opensInChatTab(method, requestPath, body, tabs) {
  if (method !== "POST" || requestPath !== "/v1/tabs/open") return false;
  if (tabs.registry.lastTabNumber !== 0 || tabs.registry.tabs.length !== 0 || approvalProtocol.chatTabUsed()) {
    return false;
  }
  let url;
  try {
    url = validateNavigationUrl(body.url, null);
  } catch (_) {
    return false;
  }
  return classifyStep("navigate", null, { url }).verdict !== "ask" && !addressWordsAsk(url);
}

// Runs inside the page through Playwright, so it must not use anything from
// this file's scope. Whether a field of the page holds a value someone typed or
// chose, one that is not the page's own default: an input's or a text area's
// text, a box's tick, a list's choice, a file picked. Hidden fields and buttons
// are left out (a page's own script sets those), and so are the page's frames,
// which a reading never reads; open shadow roots count. A page with more
// elements than it looks at reads as holding some.
function typedValuesInPage() {
  const MAX_ELEMENTS = 50_000;
  const NO_VALUE = new Set(["hidden", "submit", "button", "reset", "image"]);
  const changed = (element) => {
    if (element instanceof HTMLInputElement) {
      const type = String(element.type).toLowerCase();
      if (NO_VALUE.has(type)) return false;
      if (type === "checkbox" || type === "radio") return element.checked !== element.defaultChecked;
      if (type === "file") return Boolean(element.files && element.files.length);
      return element.value !== element.defaultValue;
    }
    if (element instanceof HTMLTextAreaElement) return element.value !== element.defaultValue;
    if (element instanceof HTMLSelectElement) {
      const options = Array.from(element.options);
      if (element.multiple || element.size > 1) return options.some((option) => option.selected !== option.defaultSelected);
      // A list shows its last option marked selected, else its first one
      // turned on.
      let shown = -1;
      options.forEach((option, index) => {
        if (option.defaultSelected) shown = index;
      });
      if (shown < 0) shown = options.findIndex((option) => !option.disabled);
      return element.selectedIndex !== shown;
    }
    return false;
  };
  let seen = 0;
  const roots = [document];
  while (roots.length) {
    const walker = document.createTreeWalker(roots.pop(), NodeFilter.SHOW_ELEMENT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      seen += 1;
      if (seen > MAX_ELEMENTS || changed(node)) return true;
      if (node.shadowRoot) roots.push(node.shadowRoot);
    }
  }
  return false;
}

// How long open_tab looks at the chat's page before it opens the turn's first
// page there.
const CHAT_PAGE_LOOK_MS = 2_000;

// Whether the chat's own tab keeps its page, so even the turn's first open_tab
// opens a tab of Octo's own, as open_tab does to keep a second page open: a
// page holding what someone typed or chose in its fields (a form the person
// was handed and filled in before Let Octo continue, notes they wrote), which
// navigating away would lose, or a frame for a payment, a password or a code
// (sensitiveFrameInPage); and a page on a link-only site, which Octo leaves
// only when the person asks. A page that cannot be looked at in time is kept
// too, and so is one the browser cannot find: open_tab then goes on as itself.
// A blank tab, or a page an earlier turn left that holds none of these, is
// the turn's to use.
async function chatPageKept(browser) {
  const page = await resolveExpectedPage(browser).catch(() => null);
  if (!page) return true;
  if (isBlankPage(page)) return false;
  if (LINK_ONLY_SITES === null || linkOnlySiteOf(page.url())) return true;
  const looked = await within(CHAT_PAGE_LOOK_MS, Promise.all([
    page.evaluate(typedValuesInPage, { kind: "typed-values" }),
    page.evaluate(sensitiveFrameInPage, { kind: "sensitive-frames", pattern: SENSITIVE_FRAME_SOURCE }),
  ]).catch(() => null));
  return !Array.isArray(looked) || looked.some((answer) => answer !== false);
}

// The step within its time (STEP_TIME_MS): its own answer, or, once its time is
// up, the page as it is.
async function executeWithinStepTime(browser, browserSession, method, requestPath, body) {
  stepBrowserSession = browserSession;
  stepClock.start();
  const step = execute(browser, browserSession, method, requestPath, body);
  const finished = await Promise.race([
    step.then((value) => ({ value }), (error) => ({ error })),
    stepClock.expired.then(() => null),
  ]);
  stepClock.stop();
  if (finished && "error" in finished) throw finished.error;
  // What the step still does stops at its next action (assertStepOnTime), and
  // its own answer no longer reaches anyone.
  if (!finished) step.catch(() => {});
  const result = finished ? finished.value : await pageAsItIs(browser);
  if (chatTabStep) approvalProtocol.markChatTabUsed();
  return openedInChatTab
    ? { ...result, message: [result.message, OPENED_IN_CHAT_TAB].filter(Boolean).join(" ") }
    : result;
}

// Resolves to `promise`'s value, or to `fallback` once `ms` have passed.
async function within(ms, promise, fallback = null) {
  promise.catch(() => {});
  let timer;
  try {
    return await Promise.race([promise, new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallback), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

// Stops the load a step started in its tab (guardStepDocuments) whose site has
// not answered, whatever started it: navigate, open_tab, a link, a form or a
// key. Null when no such load waits; otherwise whether the browser said it
// stopped, whether the site's answer came as it stopped (that page is then the
// step's), and the addresses that waited for nothing (waitedAddresses).
async function stopUnansweredLoad(guards) {
  const load = guards.map((guard) => guard.unansweredLoad()).find(Boolean) ?? null;
  if (!load) return null;
  const addresses = waitedAddresses(load, Date.now());
  const stopped = await within(GUARD_RELEASE_MS, stopLoading(load.page).catch(() => false), false);
  return { page: load.page, stopped, answered: load.answered, addresses };
}

// How long an address must have waited for nothing before navigate and
// open_tab refuse it (didNotAnswer): half a step's time. A navigation waits
// the step's whole time, and a link a click follows the click's own wait.
const UNANSWERED_WAIT_MS = STEP_TIME_MS / 2;

// The request a redirect chain began with: the address a step or the page
// asked the tab to open.
function firstRequestOf(request) {
  let first = request;
  try {
    while (first.redirectedFrom()) first = first.redirectedFrom();
  } catch (_) {
    return request;
  }
  return first;
}

// The addresses of a load whose site did not answer that waited for nothing
// for at least UNANSWERED_WAIT_MS at `now`: the address the load began with,
// by the whole load's wait, redirects included, and the one its last redirect
// led to, by that request's own. A redirect's target that a slow redirect led
// to just before the stop, or a load that began late in the step, barely
// waited and is not kept: its site may well answer, and a page's own server,
// which picks both where a redirect leads and when, could otherwise close any
// address it names.
function waitedAddresses(load, now) {
  try {
    const kept = [];
    if (now - load.loadStartedAt >= UNANSWERED_WAIT_MS) kept.push(firstRequestOf(load.request).url());
    if (now - load.requestedAt >= UNANSWERED_WAIT_MS) kept.push(load.request.url());
    return [...new Set(kept)];
  } catch (_) {
    return [];
  }
}

// The answer of a step whose time ran out: the page as it is now, read like a
// snapshot within LATE_READ_MS. It says that the step's time ran out, so Octo
// checks what the step did before it acts again, and its activity says it is a
// read of the page (or, on a site not approved yet, a look at the page it is
// on, as status names it). A load the step started whose site has not
// answered, whatever page the tab showed before and whatever started it, is
// stopped first (stopUnansweredLoad): while it waits, Instafy's browser cannot
// be reached by the next step, and it would land after the step ended. So the
// step opened nothing, and it fails (its line reads as the step it tried)
// saying the site did not answer and where to go next, never the page the tab
// still shows, nor the blank page's "Call navigate", which sent Octo to load
// the same site again. A site that answered as the time ran out has its page,
// which is read as it is; when navigate or open_tab opened it, the answer also
// names the next source, and the page is not opened again in the turn
// (OPENED_LATE_NEXT_SOURCE). A page still too busy to be read, a load the browser
// did not confirm stopped and a tab still blank fail the same way, as a site
// that did not answer (BUSY_UNANSWERED_MESSAGE): a turn told only "Take a
// snapshot in a moment" opened the same busy site again and never tried the
// place's own. Only a step that sent a form, or opened no page, answers with a
// busy page's address alone, and says to check what the step did: the form
// reached its site, and a click's script may have done what it was for. The
// step's guards still hold while the page is read, then end as a step's
// guards end: a window it opened is closed, and what they stopped fails the
// step as it would have in its time.
async function pageAsItIs(browser) {
  const guards = [...openStepGuards];
  const load = await stopUnansweredLoad(guards);
  const unanswered = load !== null && !load.answered;
  const read = unanswered
    ? null
    : await within(LATE_READ_MS, (async () => snapshotForResult(await resolveExpectedPage(browser)))());
  let stopped = null;
  try {
    await within(GUARD_RELEASE_MS, Promise.all(guards.map((guard) => guard.closeUnseenWindows())));
  } catch (_) {
    stopped = new Error("This step's time ran out, and Shared Browser could not check for windows it opened, so it stopped there. Take a snapshot before you act again.");
  }
  for (const guard of guards) {
    try {
      guard.assertNoneBlocked();
    } catch (error) {
      stopped ??= error;
    }
  }
  await within(GUARD_RELEASE_MS, Promise.all(guards.map((guard) => guard.release())));
  if (stopped) throw stopped;
  if (unanswered) {
    throw didNotAnswer(load.stopped ? unansweredLoadMessage(load.page) : BUSY_UNANSWERED_MESSAGE, load.addresses);
  }
  const view = read ?? addressOnly(resolvedPage);
  if (view.blank === true) {
    const stoppedBlankLoad = await within(GUARD_RELEASE_MS, stopLoading(resolvedPage).catch(() => false), false);
    throw didNotAnswer(stoppedBlankLoad ? UNANSWERED_PAGE_MESSAGE : BUSY_UNANSWERED_MESSAGE, waitedOpeningAddress());
  }
  // Only a page the step opened (navigate's or open_tab's address, or a load
  // the step started) is a site that did not answer. A form the step sent has
  // reached its site, and a step that loaded no page acted on the page it was
  // on (a script its click ran may have sent something), so that page, busy
  // or not, is the step's answer, and Octo checks what it did: it never does
  // it again.
  const openedPage = openingAddress !== null || guards.some((guard) => guard.newestLoad() !== null);
  if (isBusyPageResult(view) && openedPage && !guards.some((guard) => guard.sentForm())) {
    throw didNotAnswer(BUSY_UNANSWERED_MESSAGE, busyLoadAddresses(guards));
  }
  // Only a page that was read is "the page as it is now"; a busy one says so
  // in its own message.
  const readSomething = read !== null && !isBusyPageResult(read);
  // A page navigate or open_tab opened that was read as the time ran out says
  // where to go if it lacks the answer, and is not opened again in this turn:
  // the address asked for and the one the page is on.
  const openedLate = readSomething && openingAddress !== null;
  if (openedLate) approvalProtocol.rememberOpenedLate([openingAddress.url, resolvedPage?.url()]);
  const note = `This step was still running after ${STEP_TIME_MS / 1000} seconds, so it stopped where it was. ${
    readSomething ? "This is the page as it is now: check" : "Check"
  } what the step did before you act again.${openedLate ? ` ${OPENED_LATE_NEXT_SOURCE}` : ""}`;
  emitAction({ type: "nav_result", label: view.title || view.url, url: view.url });
  return withActivity(
    { ...view, stepTimedOut: true, message: [view.message, note].filter(Boolean).join(" ") },
    stepActivity(resolvedPage, readSomething ? "snapshot" : "status", null),
  );
}

const BUSY_PAGE_MESSAGE = "The page is still busy, so it could not be read yet. Take a snapshot in a moment.";
// What a load answers whose site sent nothing back before the step stopped
// waiting for it (its time ran out, or a click's own wait for the page did):
// the tab still shows what it showed before, and Octo goes to the next source
// in the same turn (the browser skill's "Finding a page"), never to the same
// address again: a turn read "the place's own site" as the one that had just
// failed, and opened it a second time.
const UNANSWERED_NEXT_SOURCE = `Don't open this address again in this turn. ${NEXT_SOURCE}`;
// What a navigate or open_tab adds whose page answered and was read only as
// the step's time ran out: the page may hold the answer, so it is kept, and
// its address is refused for the rest of the turn (refuseUnansweredAddress),
// a Let Octo continue of the same request included, never kept for the
// chat's next turns as one that did not answer. A turn told only to check what
// the step did read a tourism site twice at 20 seconds each and never tried
// the bookshop's own site.
const OPENED_LATE_NEXT_SOURCE = `If this page doesn't show what you need, don't open it again in this turn. ${NEXT_SOURCE}`;
const OPENED_LATE_AGAIN_MESSAGE = `This address was still loading after ${STEP_TIME_MS / 1000} seconds earlier in this turn, so it was not opened again. ${UNANSWERED_NEXT_SOURCE}`;
const UNANSWERED_PAGE_MESSAGE = `The site did not answer in time, so nothing was opened and the page is still blank. ${UNANSWERED_NEXT_SOURCE}`;
const UNANSWERED_LOADED_PAGE_MESSAGE = `The site did not answer in time, so nothing was opened and the tab still shows the page it showed before. ${UNANSWERED_NEXT_SOURCE}`;
// What a step answers whose page was still busy when its time ran out (too
// busy to be read, still loading, or still blank): its site did not answer
// in time either, so it gets the same next source and its address the same
// memory (didNotAnswer), and a browser turn calls it `timed-out` as it does
// the site that sent nothing.
const BUSY_UNANSWERED_MESSAGE = `The site did not answer in time, so nothing on its page could be read. ${UNANSWERED_NEXT_SOURCE}`;
// What navigate and open_tab answer for an address that did not answer in the
// chat's browser turns in the last 10 minutes (refuseUnansweredAddress): a turn
// opened such an address again in its next turn, and once more after the hint.
const UNANSWERED_AGAIN_MESSAGE = `This address did not answer in Instafy's browser in the last 10 minutes, so it was not opened again. ${UNANSWERED_NEXT_SOURCE}`;
// The address navigate or open_tab is loading, and when it began, for a tab
// still blank when the step's time is up whose load the step's guard did not
// see: kept only once it waited UNANSWERED_WAIT_MS, as a load the guard saw.
let openingAddress = null;

function unansweredLoadMessage(page) {
  return isBlankPage(page) ? UNANSWERED_PAGE_MESSAGE : UNANSWERED_LOADED_PAGE_MESSAGE;
}

// The address navigate or open_tab was opening, once it waited
// UNANSWERED_WAIT_MS, for a page still blank or busy when the step's time ran
// out.
function waitedOpeningAddress() {
  return openingAddress && Date.now() - openingAddress.startedAt >= UNANSWERED_WAIT_MS ? [openingAddress.url] : [];
}

// The addresses to keep for a page still busy when the step's time ran out:
// those of the newest load the step started, by the same waits as a load
// whose site sent nothing (waitedAddresses), and the address navigate or
// open_tab was opening. A page the step's load only just brought, or a load a
// page's script started late in the step, had barely waited, and is not kept.
function busyLoadAddresses(guards) {
  const now = Date.now();
  const loads = guards.map((guard) => guard.newestLoad()).filter(Boolean);
  return [...new Set([...loads.flatMap((load) => waitedAddresses(load, now)), ...waitedOpeningAddress()])];
}

// A step that failed on its own wait for the page a load would bring (a click
// or a key waits 15 seconds for the page it opens, so it may give up before the
// step's time does) while that load's site had not answered: the load is
// stopped, as it is once the step's time is up, and the step says the site did
// not answer. Any other failure is the step's own.
async function unansweredLoadFailure(error, guard) {
  if (error?.name !== "TimeoutError") return error;
  const load = await stopUnansweredLoad([guard]);
  return load?.stopped && !load.answered
    ? didNotAnswer(unansweredLoadMessage(load.page), load.addresses)
    : error;
}

// The failure of a step whose load's site did not answer. The addresses of
// the load that waited for nothing (waitedAddresses) are kept for the chat's
// browser turns, so navigate and open_tab refuse them at once for a while
// (refuseUnansweredAddress).
function didNotAnswer(message, addresses) {
  approvalProtocol.rememberUnanswered(addresses);
  return new Error(message);
}

// An address that did not answer in the chat's browser turns in the last 10
// minutes is not opened again: navigate and open_tab refuse it at once, before
// anything asks or loads, so nothing is sent to its site, with the same hint
// as the step that found it. Only these two steps: the person's own
// navigation, and the page's own links and forms, are never refused. So is,
// for the rest of the turn only (its Let Octo continue included), a page one
// of them opened that was read only as its step's time ran out
// (OPENED_LATE_NEXT_SOURCE).
function refuseUnansweredAddress(url) {
  if (approvalProtocol.didNotAnswerRecently(url)) {
    throw new Error(UNANSWERED_AGAIN_MESSAGE);
  }
  if (approvalProtocol.openedLateThisRun(url)) {
    throw new Error(OPENED_LATE_AGAIN_MESSAGE);
  }
}

// An address Octo made up is not opened: navigate and open_tab open a path
// past a site's root only when the person's messages, the turn's task or a
// page the chat's browser turns read gave it (its own address, a link or an
// address its text spells out), refused at once, before anything asks or loads. A turn opened two article
// addresses it guessed on a reviewer's site, one of which waited 20 seconds
// for nothing. The site's root, and an address on no public site (left to the
// browser's own network rules), always go on, and the refusal says so: it names
// the site's root when the chat was given the site (siteGiven: a message or the
// task named it, or a page read there past its root), and never the root of a
// site nobody gave. Sent to the root of any site it refused, a route question
// opened a search engine nobody named and asked the person to let it send a
// search, which they refused (a local test, Nov 8); a guessed path on a site
// nobody gave, told only of the generic way on, ended the turn with no hours,
// though the bookshop's home page would have opened (a local test, Nov 9).
// A search nobody gave (an address with a query) on a site nobody gave is told
// of no home page: told one always opens, a turn refused a search engine's
// results address opened that engine's home page, typed the search there and
// left the person a prompt for a search nobody asked for (a local test,
// Nov 20). The home page itself still opens, a reviewer's own site included.
// Where to go next is the generic step fact (NEXT_SOURCE). A refused address
// was never opened, so the turn writes no finding line for it: runtime-agent
// reads the refusal by its words (`shared_browser::address_not_given`) and
// leaves out one it wrote anyway.
function refuseUngivenAddress(url) {
  const asked = new URL(url);
  if (!actionPolicy.isPublicHost(asked.hostname) || !approvalProtocol.addressNotGiven(url)) {
    return;
  }
  const home = approvalProtocol.siteGiven(url)
    ? `this site's home page, ${asked.origin}/,`
    : asked.search.length > 1
      ? ""
      : "a site's home page";
  const opens = home ? `, and ${home} always opens` : "";
  throw new Error(
    `No message and no page Octo read gave this address, so it was not opened and gets no finding line: Octo opens only addresses it was given${opens}. ${NEXT_SOURCE}`,
  );
}

// Whether an address's words alone make opening it more than a reading step
// (navigate asks for it, open_tab refuses it): a word of
// CONSEQUENTIAL_ACTION_PATTERN in it, unless the person's own messages gave
// this exact address (typedByThePerson): they asked for it by typing it. The
// address the person typed, httpbin.org/forms/post, asked before anything
// else for its "post" (a local test, Nov 8). The policy's own address check
// (classifyAddress: files, sign-out, exports, one-time links, action
// addresses) still judges every address, and a form's submit still asks.
function addressWordsAsk(url) {
  return CONSEQUENTIAL_ACTION_PATTERN.test(url) && !approvalProtocol.typedByThePerson(url);
}

// Keeps the addresses a page gives, for refuseUngivenAddress: its own, its
// links' and the addresses its text spells out, and the page's own site when
// it is past the site's root (rememberGiven). A page that may show a secret
// gives them too: only their fingerprints are kept.
function rememberGivenAddresses(rawUrl, interactive, text) {
  const links = interactive.map(({ description }) => {
    try {
      return description.href ? new URL(description.href, rawUrl).toString() : null;
    } catch (_) {
      return null;
    }
  });
  approvalProtocol.rememberGiven([rawUrl, ...links, ...addressesInText(text)].filter(Boolean), [rawUrl]);
}

// The addresses a text spells out, read as runtime-agent reads a task's
// (`given_addresses_in_text`): each http(s) address, and each site name with a
// path written without a scheme ("visitporto.travel/en/lello"), read as https.
// A word ends at a space, a quote or a bracket, and at a mark no address holds
// as it is typed: the punctuation of Chinese, Japanese and Korean sentences
// (。、「」【】…), its full-width forms (，：；！？（）…), an ellipsis and a dash.
// "營業時間：https://news.example.org/museum/hours。謝謝" names the hours page.
const ADDRESS_WORD_DELIMITERS =
  /[\s<>"'`[\]{}“”‘’«»\u2014\u2026\u3001-\u3003\u3008-\u3011\u3014-\u301f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65]+/u;
const SITE_NAME_LABEL = /^[A-Za-z0-9-]+$/u;
function addressesInText(text) {
  const addresses = [];
  for (const word of String(text || "").slice(0, 64 * 1024).split(ADDRESS_WORD_DELIMITERS)) {
    const start = word.search(/https?:\/\//iu);
    if (start >= 0) {
      addresses.push(addressEnd(word.slice(start)));
    } else if (!word.includes("://")) {
      const address = addressEnd(word.replace(/^[(*]+/u, ""));
      const slash = address.indexOf("/");
      const labels = slash > 0 ? address.slice(0, slash).split(".") : [];
      if (
        labels.length >= 2 &&
        labels.every((label) => SITE_NAME_LABEL.test(label)) &&
        /^[A-Za-z]{2,}$/u.test(labels.at(-1))
      ) {
        addresses.push(`https://${address}`);
      }
    }
  }
  return addresses;
}

// An address as a sentence holds it, less the sentence's own marks after it
// and a closing parenthesis it does not open itself: "(see
// https://example.org/a)", but "https://en.wikipedia.org/wiki/Mercury_(planet)".
// The asterisks of emphasis around it go too: "**https://example.org/a**".
function addressEnd(word) {
  let address = word.replace(/[.,;:!?*]+$/u, "");
  while (address.endsWith(")") && address.split(")").length > address.split("(").length) {
    address = address.slice(0, -1).replace(/[.,;:!?*]+$/u, "");
  }
  return address;
}

// Stops what the page is still loading, as the browser's stop button does; true
// once the browser says it did.
async function stopLoading(page) {
  const session = await page.context().newCDPSession(page);
  try {
    await session.send("Page.stopLoading");
    return true;
  } finally {
    await session.detach().catch(() => {});
  }
}

// Whether a read answered that the page is still busy (addressOnly).
function isBusyPageResult(result) {
  return result?.message === BUSY_PAGE_MESSAGE || result?.message === BUSY_UNANSWERED_MESSAGE;
}

// The address alone of a page too busy to be read, checked and masked as a
// snapshot's is. It lists no text and no controls, so no action can use it.
// A page whose address was already kept as one that did not answer (a step
// that opened it ran out of time on it) is answered in that step's words,
// never "Take a snapshot in a moment": a turn read the busy page again and
// opened its address once more instead of the place's own site.
function addressOnly(page) {
  if (!page || page.isClosed()) {
    throw new Error("The page could not be read in time, so nothing was read. Take a snapshot.");
  }
  if (isBlankPage(page)) {
    return blankPageResult(page);
  }
  refuseLinkOnlyPage(page);
  if (!siteApproved(page.url())) {
    return approvalProtocol.redactedPageResult(tabField());
  }
  return {
    snapshotId: snapshotFingerprint(page.url(), []),
    browserPageId: EXPECTED_BROWSER_PAGE_ID,
    ...tabField(),
    url: redaction.redactUrl(page.url()).text,
    title: "",
    visibleText: "",
    secretScreen: false,
    interactiveElements: [],
    message: approvalProtocol.didNotAnswerRecently(page.url()) ? BUSY_UNANSWERED_MESSAGE : BUSY_PAGE_MESSAGE,
  };
}

async function execute(browser, browserSession, method, requestPath, body) {
  approvalProtocol.authority();
  const tabCommand = requestPath.startsWith("/v1/tabs");
  const tabs = await prepareTabs(browser, browserSession, !tabCommand && typeof body.tabId !== "string");
  if (tabCommand) {
    if (!opensInChatTab(method, requestPath, body, tabs) || (await chatPageKept(browser))) {
      return await executeTabCommand(browser, method, requestPath, body, tabs);
    }
    // The turn's first page: navigate in the chat's own tab, and say so.
    openedInChatTab = true;
    requestPath = "/v1/navigate";
    body = { url: body.url };
  }
  if (typeof body.tabId === "string") {
    // snapshot and navigate may name the tab they act on.
    await selectTab(browser, tabs, body.tabId);
  } else if (tabs.lostCurrent) {
    throw new Error(
      "The tab Octo was using was closed, so nothing was done. Call list_tabs, then select_tab.",
    );
  }
  chatTabStep = method === "POST" && CHAT_TAB_STEPS.has(requestPath) && !inAgentTab();
  const page = tabs.currentPage ?? await resolveExpectedPage(browser, tabs.pages.get(activePageId));
  // Waited for only if the step fails (pageWentOn).
  stepStart = { page, document: documentOf(page) };
  page.setDefaultTimeout(15_000);
  await page.bringToFront();
  if (requestPath !== "/v1/navigate") {
    refuseLinkOnlyPage(page);
  }
  if (method !== "POST") {
    return await executeOnPage(browser, method, requestPath, body, page, tabs);
  }
  // Every step Octo takes, in any tab, is guarded the same way.
  const documents = await guardStepDocuments(page);
  runningStepGuard = documents;
  try {
    const result = await executeOnPage(browser, method, requestPath, body, page, tabs, documents);
    documents.assertNoneBlocked();
    return result;
  } catch (error) {
    // A blocked load fails the step itself; say why. So does a load whose site
    // did not answer.
    documents.assertNoneBlocked(error);
    throw await unansweredLoadFailure(error, documents);
  } finally {
    runningStepGuard = null;
    await documents.release();
  }
}

// The guards (guardStepDocuments) of the step that is running, so a step whose
// time runs out still ends them (pageAsItIs).
const openStepGuards = new Set();
// The browser's own CDP session for this command (denyDownloads), which lists
// and closes windows whose page is too busy to answer.
let stepBrowserSession = null;

async function pageTargetIds() {
  const { targetInfos } = await stepBrowserSession.send("Target.getTargets");
  return (Array.isArray(targetInfos) ? targetInfos : [])
    .filter((info) => info && info.type === "page" && validTabId(info.targetId))
    .map((info) => info.targetId);
}

// While a step of Octo's runs, in any tab (its own tabs and the page the
// person chose alike), the tab itself loads no document from a link-only
// site: a link, form or redirect that would take it there is stopped before
// its request leaves the browser. Frames inside the page are not the tab
// going there and load as the page asks. Fails closed: a tab that cannot be
// guarded takes no step.
async function guardStepDocuments(page) {
  const blocked = [];
  // Where the tab may send a form while the step runs (stepPostOrigins):
  // null for anywhere, until the step says.
  let postOrigins = null;
  const strayPosts = [];
  // Another window a step opens (a target=_blank link, a script) would be a
  // tab Octo cannot see, count or close, outside this guard. While agent
  // control holds, no person opens a page, so every page that appears during
  // the step is such a window: its requests are stopped before they leave the
  // browser and it is closed when the step ends.
  const context = page.context();
  const knownPages = new Set(context.pages());
  const windows = [];
  const noteWindow = (opened) => {
    if (!knownPages.has(opened) && !windows.includes(opened)) windows.push(opened);
  };
  let windowRequestStopped = false;
  // Windows closed by their target alone (closeUnseenWindows).
  let unseenWindows = 0;
  let targetsAtStart = null;
  // The tab's own load that the step started and its site has not answered
  // yet (stopUnansweredLoad): the tab's newest document request, from when it
  // leaves the browser until the site's answer comes (`answered`) or the
  // request ends unanswered. Only a load that sends nothing (GET, through
  // every redirect) is one: a form the tab posted has reached its site even
  // when no answer came, so that load is left to run and the step answers as
  // it did, never that nothing was opened. It notes when its request left
  // (`requestedAt`) and when the load began (`loadStartedAt`: its first
  // request's, for a redirect's next hop), so a stop keeps only an address
  // that waited (waitedAddresses).
  let waitingLoad = null;
  // The tab's newest such load, answered or not, for a page still busy when
  // the step's time is up (busyLoadAddresses), and whether the tab sent a
  // form (a load that is no GET) during the step.
  let newestLoad = null;
  let sentForm = false;
  // When each of the tab's document requests left the browser.
  const requestedAt = new WeakMap();
  const tabDocument = (request) => {
    try {
      return request.isNavigationRequest() && request.frame() === page.mainFrame();
    } catch (_) {
      return false;
    }
  };
  const sendsNothing = (request) => {
    for (let hop = request; hop; hop = hop.redirectedFrom()) {
      if (hop.method() !== "GET") return false;
    }
    return true;
  };
  const loadStarted = (request) => {
    if (!tabDocument(request)) return;
    const now = Date.now();
    requestedAt.set(request, now);
    const first = firstRequestOf(request);
    waitingLoad = sendsNothing(request)
      ? { page, request, answered: false, requestedAt: now, loadStartedAt: requestedAt.get(first) ?? now }
      : null;
    newestLoad = waitingLoad;
    sentForm ||= waitingLoad === null;
  };
  const loadAnswered = (response) => {
    if (waitingLoad && waitingLoad.request === response.request()) {
      waitingLoad.answered = true;
      waitingLoad = null;
    }
  };
  const loadEnded = (request) => {
    if (waitingLoad && waitingLoad.request === request) waitingLoad = null;
  };
  const followLoads = (on) => {
    for (const [event, listener] of [["request", loadStarted], ["response", loadAnswered], ["requestfailed", loadEnded]]) {
      if (on) page.on(event, listener);
      else page.off(event, listener);
    }
  };
  const stopWindowRequests = async (route) => {
    const request = route.request();
    let owner = null;
    let frameless = false;
    try {
      owner = request.frame().page();
    } catch (_) {
      // A new window's first navigation is issued before its frame exists;
      // a worker's request belongs to no page and is not a navigation.
      frameless = true;
    }
    if ((owner && !knownPages.has(owner)) || (frameless && request.isNavigationRequest())) {
      if (owner) noteWindow(owner);
      windowRequestStopped = true;
      await route.abort("blockedbyclient").catch(() => {});
      return;
    }
    await route.fallback().catch(() => {});
  };
  let session;
  try {
    // The browser's list of pages too: a window a busy page opens is listed
    // there long before Playwright can show it as a page.
    targetsAtStart = new Set(await pageTargetIds());
    context.on("page", noteWindow);
    followLoads(true);
    await context.route("**/*", stopWindowRequests);
    session = await page.context().newCDPSession(page);
    // The tab's own document is what is guarded. A page may frame a
    // link-only site (a map, a sign-in button, a captcha), which Octo neither
    // reads nor drives: stopping that frame would only break the page and
    // fail the step as if Octo had gone there. A paused request that names no
    // frame counts as the tab's own.
    const { frameTree } = await session.send("Page.getFrameTree");
    const mainFrameId = frameTree?.frame?.id;
    if (typeof mainFrameId !== "string" || !mainFrameId) {
      throw new Error("The tab's main frame is unknown");
    }
    // Each document request pauses before it leaves, and again when its answer
    // arrives (CDP marks that stage with a status or an error), before the
    // page renders: an answer may say it is a copy of a link-only site.
    session.on("Fetch.requestPaused", (event) => {
      const url = event?.request?.url || "";
      const ownDocument = typeof event?.frameId !== "string" || event.frameId === mainFrameId;
      const answered = event?.responseStatusCode !== undefined || event?.responseErrorReason !== undefined;
      const site = !ownDocument
        ? null
        : LINK_ONLY_SITES === null
          ? "an unknown site"
          : linkOnlySiteOf(url) || (answered ? linkOnlyCopyOf(event.responseHeaders, url) : null);
      // A form the tab posts to a site the step may not send to, judged when
      // the request leaves: an answer belongs to a request already let
      // through. A redirect the server answers with is the server's own, so
      // only the browser's first request counts.
      const strayPost = !site && ownDocument && !answered && postOrigins !== null &&
        String(event?.request?.method || "").toUpperCase() === "POST" &&
        !event?.redirectedRequestId &&
        !postOrigins.has(approvalProtocol.normalizedOrigin(url));
      const answer = site || strayPost
        ? session.send("Fetch.failRequest", { requestId: event.requestId, errorReason: "BlockedByClient" })
        : session.send("Fetch.continueRequest", { requestId: event.requestId });
      if (site) blocked.push(site);
      if (strayPost) strayPosts.push(approvalProtocol.normalizedOrigin(url) || "an address that is not a web site");
      answer.catch(() => {});
    });
    await session.send("Fetch.enable", {
      patterns: [
        { urlPattern: "*", resourceType: "Document", requestStage: "Request" },
        { urlPattern: "*", resourceType: "Document", requestStage: "Response" },
      ],
    });
    // A new document in the tab ends the limit on where forms may be sent:
    // the page the step acted on is gone.
    session.on("Page.frameNavigated", (event) => {
      if (event?.frame && !event.frame.parentId) postOrigins = null;
    });
    await session.send("Page.enable");
  } catch (_) {
    if (session) await session.detach().catch(() => {});
    context.off("page", noteWindow);
    followLoads(false);
    await context.unroute("**/*", stopWindowRequests).catch(() => {});
    throw new Error("Shared Browser could not guard the tab against link-only sites, so the step was not performed");
  }
  let released = null;
  const guard = {
    sessionFor: (candidate) => candidate === page && !released ? session : null,
    // The sites the tab may send a form to from now on (stepPostOrigins).
    limitFormPosts: (origins) => {
      postOrigins = origins === null ? null : new Set(origins.filter(Boolean));
    },
    // The load the step started that its site has not answered yet, if any.
    unansweredLoad: () => waitingLoad,
    // The newest load the step started that sends nothing, answered or not.
    newestLoad: () => newestLoad,
    // Whether the step's tab sent a form, which reached its site.
    sentForm: () => sentForm,
    // Ends the guard once, whoever asks first: the step, or pageAsItIs once
    // the step's time is up (a busy page can hold the step's own release).
    release: () => (released ??= (async () => {
      await session.send("Fetch.disable").catch(() => {});
      await session.detach().catch(() => {});
      // A window that appeared after the step's last check is closed too.
      for (const opened of context.pages()) noteWindow(opened);
      context.off("page", noteWindow);
      followLoads(false);
      await context.unroute("**/*", stopWindowRequests).catch(() => {});
      for (const opened of windows) {
        await opened.close({ runBeforeUnload: false }).catch(() => {});
      }
      // Chromium shows the window's neighbour when it closes, which may be a
      // person's tab: the tab the step ran in comes to the front again.
      if (windows.length && !page.isClosed()) {
        await page.bringToFront().catch(() => {});
      }
    })().finally(() => openStepGuards.delete(guard))),
    // Once a step's time is up its page may be too busy for Playwright to show
    // a window the step opened as a page: such a window is closed by its
    // target, as every page that appears during the step is the step's.
    closeUnseenWindows: async () => {
      for (const targetId of await pageTargetIds()) {
        if (targetsAtStart.has(targetId)) continue;
        await stepBrowserSession.send("Target.closeTarget", { targetId }).catch(() => {});
        unseenWindows += 1;
      }
      // As release does, the tab the step ran in comes to the front again.
      if (unseenWindows) {
        await stepBrowserSession.send("Target.activateTarget", { targetId: activePageId }).catch(() => {});
      }
    },
    // An approval code in `cause` still ends the run, so it is kept.
    assertNoneBlocked: (cause = null) => {
      for (const opened of context.pages()) noteWindow(opened);
      if (cause && /\[[a-z_]+_non_retryable\]/.test(String(cause.message || ""))) {
        return;
      }
      if (blocked.length) {
        throw new Error(
          `A link or redirect that Octo's step followed led to ${blocked[0]}, which is link-only, so it was not opened. ${SEND_PAGE_HINT}`,
        );
      }
      if (strayPosts.length) {
        throw new Error(
          `During this step the page sent a form to ${maskedDisplayText(strayPosts[0])}, which the step was not approved to send to, so it was stopped before it left the browser. Nothing was sent there. Leave this form to the person.`,
        );
      }
      if (windows.length || windowRequestStopped || unseenWindows) {
        throw new Error(
          "The step opened another window, which Octo never uses, so it was closed before it loaded anything. Open the address with open_tab instead.",
        );
      }
    },
  };
  openStepGuards.add(guard);
  return guard;
}

// A control that leads to a link-only site is refused before any prompt. On a
// site already approved in this tab the step's own check below comes before
// every prompt; on one that is not, the control is looked up here first, so
// the site's prompt is not shown for a step that would be refused anyway.
// Nothing found here reaches Octo: a stale or missing target is reported by
// the step itself, after the site's checks.
async function refuseLinkOnlyTargetBeforeSitePrompt(page, body) {
  if (siteApproved(page.url())) return;
  let target;
  try {
    target = await targetLocator(page, body);
  } catch (_) {
    return;
  }
  const destination = resolvedTargetDestination(target.description, page.url());
  if (destination) {
    assertMayOpen(destination);
  }
}

// A navigate step: opens `rawUrl` (a full address, or a path on the tab's own
// site) in the tab, under the rules for opening an address.
async function openPageStep(browser, page, rawUrl) {
  const sourceOrigin = approvalProtocol.normalizedOrigin(page.url());
  const url = validateNavigationUrl(rawUrl, sourceOrigin);
  // Risky addresses (sign-out, exports, files, one-time links, action
  // addresses) are judged by the address alone and ask even under routine
  // browsing. Under routine browsing, an address for a site the run has not
  // used yet does not ask on its own.
  const step = classifyStep("navigate", null, { url });
  const readingStep = step.verdict !== "ask" && !addressWordsAsk(url);
  assertMayOpen(url);
  refuseUnansweredAddress(url);
  refuseUngivenAddress(url);
  refuseUnlessReadingStep(readingStep);
  // A plain address (a reading step) needs only its site's approval in this
  // tab: the site prompt names the exact address, and a site already
  // approved here opens without one. A risky address still asks for the
  // step itself, in every mode.
  await ensureSiteApproved(url, () => `Open ${labelAddress(url)}`, { destinationUrl: url });
  if (!readingStep) {
    await allowStepOnce({
      operation: "navigate",
      label: `Go to ${labelAddress(url)}`,
      categoryTitle: step.verdict === "ask" ? approvalCategoryTitle(step) : "",
      sourceOrigin,
      ...approvalProtocol.destinationBinding(url),
      snapshotId: null,
      targetFingerprint: null,
      payloadFingerprint: approvalProtocol.sha256("navigate"),
    });
  }
  page = await resolveExpectedPage(browser);
  if (sourceOrigin) {
    assertSameOrigin(page.url(), sourceOrigin);
  }
  const revalidatedUrl = validateNavigationUrl(rawUrl, sourceOrigin);
  // An address the agent opens itself is not the page a credential step
  // opened. That record belongs to the page the person chose, so a
  // navigation in one of Octo's own tabs leaves it.
  if (!inAgentTab()) {
    approvalProtocol.clearWithholdNextDocument();
  }
  assertStepOnTime();
  emitAction({ type: "navigate", label: `Go to ${url}`, url });
  openingAddress = { url: revalidatedUrl, startedAt: Date.now() };
  await openAddress(page, revalidatedUrl);
  await settleAfterAction(page);
  page = await resolveExpectedPage(browser);
  await emitNavigationResult(page);
  return withActivity(
    await readOnceDrawn(page, () => snapshotForResult(page, { decline: true })),
    stepActivity(page, "navigate", stepApproval()),
  );
}

// A click on a plain link that a cookie notice the browser could not decline
// keeps from its control (CoveredByNotice), or that the page did not take in
// time, opens the link's address in the same tab instead, as a navigate step
// to that address does and under its rules: the address is judged, its site
// asked for when the run has not used it, and a risky one asks the person.
// Its result says so, after `why`.
async function openLinkInstead(browser, page, url, why) {
  const opened = await openPageStep(browser, page, url);
  return { ...opened, done: `${why}, so its address was opened in this tab instead.` };
}
// How long a click on a plain link waits for the page to take it (the link in
// view, still and given the click) before its address opens instead: the
// rest of the step's time is the load's.
const LINK_CLICK_MS = 5_000;

async function executeOnPage(browser, method, requestPath, body, page, tabs, documents = null) {
  if (method === "GET" && requestPath === "/v1/status") {
    const shared = {
      ready: true,
      browserPageId: EXPECTED_BROWSER_PAGE_ID,
      pageCount: browser.contexts().flatMap((context) => context.pages()).length,
      agentTabCount: tabs.registry.tabs.length,
      ...tabField(),
      // A space's copy of the link-only list that was left out, so Octo can tell the person.
      ...(LINK_ONLY.warnings.length ? { linkOnlyListWarnings: LINK_ONLY.warnings } : {}),
    };
    if (isBlankPage(page)) {
      return blankPageResult(page, shared);
    }
    if (!siteApproved(page.url())) {
      return approvalProtocol.redactedPageResult(shared);
    }
    const title = await pageTitle(page);
    return {
      ...shared,
      originApproved: true,
      redacted: false,
      url: redaction.redactUrl(page.url()).text,
      title: redaction.redactText(title, { credentialContext: redaction.hasCredentialWord(title) }).text,
      loaded: await pageLoaded(page),
      activity: stepActivity(page, "status"),
    };
  }

  if ((method === "GET" || method === "POST") && requestPath === "/v1/snapshot") {
    // A blank observation is not action evidence: like status, it only shows
    // that the browser is reachable, so a turn that stops here is retried.
    if (isBlankPage(page)) {
      return blankPageResult(page);
    }
    const approvedOrigin = await ensureSiteApproved(
      page.url(),
      "Allow the assistant to read and interact with this site for this run",
    );
    page = await resolveExpectedPage(browser);
    assertSameOrigin(page.url(), approvedOrigin);
    await clearHumanInputHighlights(page);
    const result = await snapshot(page, { decline: true });
    emitAction({
      type: "nav_result",
      label: result.title || result.url,
      url: result.url,
    });
    // A busy page was not read: its line names the page it is on, as status does.
    return withActivity(
      result,
      stepActivity(page, isBusyPageResult(result) ? "status" : "snapshot", readingApproval()),
    );
  }

  if (method === "POST" && requestPath === "/v1/request-human-input") {
    if (inAgentTab()) {
      throw new Error(
        "Octo's own tabs are for reading, so nothing was highlighted. Stop at a sign-in or form and tell the person.",
      );
    }
    const sourceOrigin = await ensureSiteApproved(page.url(), "Allow the assistant to identify fields for your input");
    page = await resolveExpectedPage(browser);
    assertSameOrigin(page.url(), sourceOrigin);
    const interactive = await collectInteractiveElements(page);
    const selected = body.indices.map((index) => interactive[index]);
    // Only the controls it highlights must be as Octo saw them: a sign-in page
    // that adds a button under its form after it loads still pauses on its
    // fields. A field is checked against the fields recorded for a pause, and
    // any other control as a step's own control is (targetLocator).
    const fields = body.indices.filter((index) => interactive[index] && EDITABLE_FIELD_TAGS.has(interactive[index].description.tag));
    if (
      !selected.every(Boolean) ||
      (fields.length && !humanInputFieldsAsObserved(page.url(), interactive, { ...body, indices: fields }))
    ) {
      // runtime-agent reads these words as targetLocator's stale ones
      // (STALE_SNAPSHOT_WORDS in shared_browser.rs).
      pageChangedUnderStep = true;
      throw new Error("The page changed; take a fresh snapshot before requesting human input");
    }
    for (const index of body.indices) {
      if (!fields.includes(index)) await targetLocator(page, { index, snapshotId: body.snapshotId });
    }
    for (const entry of selected) {
      assertControlOn(entry.description);
      const { category } = classifyStep("click", entry.description, { pageUrl: page.url() });
      // A control that may show or change a secret is never handed over here:
      // the person would use it in this browser, and the next reading would
      // show Octo the value. They open that page in a browser of their own.
      if (PAUSE_SECRET_CATEGORIES.has(category)) {
        throw new Error(
          `${quotedControlLabel(entry.description)} may show or change a secret, so nothing was highlighted. Tell the person in words which control it is; they open this page in their own browser to use it.`,
        );
      }
      // A step the browser asks the person about before Octo takes it is
      // never handed over by a highlight, whose words say nothing of what it
      // does.
      if (PAUSE_ASK_FIRST_CATEGORIES.has(category)) {
        throw new Error(
          `${quotedControlLabel(entry.description)} is a step Octo takes only with the person's yes (${actionPolicy.categoryTitle(category)}), so nothing was highlighted. When their message named it, take it with \`click\`, which asks them; otherwise ask them in chat first, saying what it does.`,
        );
      }
      // Nor is a cookie notice's accept, should a page list one: Octo never
      // accepts cookies, and never asks the person to.
      if (category === "consent") {
        throw new Error(
          `${quotedControlLabel(entry.description)} accepts cookies, so nothing was highlighted: Octo never asks the person to accept them.`,
        );
      }
    }
    const pause = humanInputKind(selected, page.url());
    await clearHumanInputHighlights(page);
    try {
      // The person finds the step where the page shows it: the first control
      // highlighted is scrolled into view, as a step's own target is.
      await selected[0].locator.scrollIntoViewIfNeeded({ timeout: 2_000 }).catch(() => {});
      for (const entry of selected) {
        assertStepOnTime();
        await entry.locator.evaluate((element) => {
          // Fixed native DOM styling follows scrolling/reflow. No values or
          // DOM-derived text are copied to the handoff or action log.
          const key = "__instafyHumanInputHighlights";
          const records = Array.isArray(globalThis[key]) ? globalThis[key] : [];
          if (records.length >= 8) throw new Error("Human input highlight limit");
          const record = { element, outline: element.style.outline, offset: element.style.outlineOffset };
          records.push(record);
          globalThis[key] = records;
          element.style.outline = "3px solid #f59e0b";
          element.style.outlineOffset = "3px";
          record.appliedOutline = element.style.outline;
        });
      }
      // This decoration is optional. The existing outlines remain the fallback.
      assertStepOnTime();
      await page.evaluate(globalThis.__instafyBrowserHumanInput.showHumanInputCue).catch(() => {});
      // A step that answered with the page as it is asks the person for nothing.
      assertStepOnTime();
    } catch (error) {
      if (error instanceof StepTimeUp) await clearHumanInputHighlights(page).catch(() => {});
      throw error;
    }
    assertSameOrigin(page.url(), sourceOrigin);
    const authority = approvalProtocol.authority();
    const createdAtMs = Date.now();
    let buttons = 0;
    let filled = 0;
    emitAction({
      type: "human_input", label: "Human input needed", url: null,
      humanInputRequest: {
        version: 1, handoffId: crypto.randomUUID(), runId: authority.runId,
        initiatorUserId: authority.initiatorUserId, browserPageId: EXPECTED_BROWSER_PAGE_ID,
        origin: sourceOrigin, createdAtMs, expiresAtMs: createdAtMs + 600_000,
        ...(pause.kind ? { kind: pause.kind } : {}),
        // Fixed labels: nothing of the page goes along. Each says whether the
        // person fills it in or presses it.
        fields: selected.map(({ description }) =>
          isFilledField(description)
            ? { label: `Highlighted field ${++filled}` }
            : { label: `Highlighted button ${++buttons}` },
        ),
      },
    });
    // The MCP latch blocks all further observation/mutation for this turn.
    // The existing guard, not this helper, restores human authority only after
    // confirmed shutdown. Never remove the agent marker to lend control.
    throw new Error(
      `User input is needed. End this turn; the user will explicitly continue after ${pause.wait}. [${pause.code}_non_retryable]`,
    );
  }

  if (method === "POST" && requestPath === "/v1/navigate") {
    return await openPageStep(browser, page, body.url);
  }

  if (method === "POST" && requestPath === "/v1/click") {
    await refuseLinkOnlyTargetBeforeSitePrompt(page, body);
    const sourceOrigin = await ensureSiteApproved(
      page.url(),
      "Allow the assistant to interact with this site for this run",
    );
    page = await resolveExpectedPage(browser);
    assertSameOrigin(page.url(), sourceOrigin);
    let target = await targetLocator(page, body);
    assertControlOn(target.description);
    const step = classifyStep("click", target.description, { pageUrl: page.url() });
    refuseUserStep(step);
    const approvedTargetFingerprint = targetFingerprint(target.description);
    const rawDestination = resolvedTargetDestination(target.description, page.url());
    const destination = approvalProtocol.destinationBinding(rawDestination);
    const clickSubmission = stepFormSubmission(target.description, "click");
    // A cookie banner's refusal shares nothing, so it never asks, in any
    // mode: only a button in a consent banner, with a refusal's words, that
    // is no link and sends no form. Its step lets no form post leave the tab.
    const consentRejection = step.verdict === "allow" && step.consentRejection === true &&
      !rawDestination && !clickSubmission && !isFormSubmissionControl(target.description);
    if (rawDestination) {
      assertMayOpen(rawDestination);
    }
    refuseNewWindowOrNestedSubmission(clickSubmission);
    // A click on the page's own search button goes without a prompt under
    // routine browsing, as Enter in its search field does; every other
    // submission asks.
    const freeSearch = !consentRejection && documents !== null && !isConsequentialAction(target.description) &&
      (await freeSiteSearchButton(page, target));
    const readingStep = freeSearch || consentRejection || (routineCovers(step, target.description) &&
      !isFormSubmissionControl(target.description));
    refuseUnlessReadingStep(readingStep, step);
    // A plain link: one that leads to an http(s) address other than the page
    // it is on, sends no form, downloads nothing and names no risk
    // (routineCovers). A cookie notice the browser could not decline over it
    // opens that address instead (openLinkInstead); any other control under
    // one is refused in its words, a link to the page it is on too: one whose
    // `href="#"` only runs the page's script, opened as an address, moved
    // within the page, ran nothing, and the step said its address was opened.
    // So does a plain link the page does not take a click on in time
    // (ClickNotTaken: one that keeps moving, or whose events something else
    // takes), and one the page gives no click of its own (TakenByOwnPart):
    // a museum's "Opening hours" link timed out after 17 seconds, the
    // turn said that page did not finish loading, and the next message read
    // the hours at the link's address (a local test, Nov 17). A link whose
    // click began a load its site does not answer fails as such a load does,
    // and its address is not asked for again.
    const plainLink = Boolean(target.description.href) && Boolean(rawDestination) &&
      addressWithoutFragment(rawDestination) !== addressWithoutFragment(page.url()) && !clickSubmission &&
      !isFormSubmissionControl(target.description) && target.description.policy?.download !== true &&
      !WITHHOLDING_CATEGORIES.has(step.category) && routineCovers(step, target.description);
    const linkWait = plainLink ? { timeout: LINK_CLICK_MS } : {};
    const openedInstead = async (error) => {
      if (!plainLink) return null;
      if (error instanceof CoveredByNotice) {
        return await openLinkInstead(browser, page, rawDestination, `A cookie notice covers ${quotedControlLabel(target.description)}`);
      }
      if (error instanceof ClickNotTaken) {
        return await openLinkInstead(browser, page, rawDestination, `${quotedControlLabel(target.description)} did not take the click in time`);
      }
      if (error instanceof TakenByOwnPart) {
        return await openLinkInstead(browser, page, rawDestination, `The page gives a click on ${quotedControlLabel(target.description)} to the part it sits in, not to the link`);
      }
      return null;
    };
    // A click that asks the person is looked at where it would land first, so
    // nobody is asked about a click that cannot land; one nobody is asked
    // about is looked at right before it is made (clickControlItself). The
    // person is then asked about the page as it is: the look may have brought
    // the control into view, and the page may have answered that.
    const asksPerson = !consentRejection && !(readingStep && approvalProtocol.routineBrowsingAllowed());
    if (asksPerson) {
      try {
        await refuseUnlandableClick(page, target, linkWait);
      } catch (error) {
        const opened = await openedInstead(error);
        if (opened) return opened;
        throw error;
      }
      target = { ...target, asked: await askedNow(page, target) };
    }
    if (
      destination.destinationOrigin &&
      destination.destinationOrigin !== sourceOrigin
    ) {
      await ensureSiteApproved(
        rawDestination,
        () => `Follow this control to ${labelAddress(rawDestination)}`,
        { destinationUrl: rawDestination },
      );
    }
    if (freeSearch) {
      stepKind = "search";
    }
    if (!consentRejection) {
      await allowStepOnce({
        operation: "click",
        label: promptLabel(
          target.description,
          "Activate this control",
          freeSearch ? NO_SENT_FIELDS : await sentFields(target, clickSubmission),
          approvalCategoryTitle(step),
        ),
        categoryTitle: approvalCategoryTitle(step),
        sourceOrigin,
        ...destination,
        snapshotId: body.snapshotId,
        targetFingerprint: approvedTargetFingerprint,
        payloadFingerprint: approvalProtocol.sha256("click"),
      }, { routine: readingStep });
    }
    page = await resolveExpectedPage(browser);
    assertSameOrigin(page.url(), sourceOrigin);
    target = await approvedTarget(page, body, target.asked);
    assertSameTarget(
      target,
      page.url(),
      approvedTargetFingerprint,
      destination,
    );
    const withholding = await withholdBeforeStep(page, step);
    documents?.limitFormPosts(consentRejection || freeSearch
      ? FREE_SEARCH_POST_ORIGINS
      : stepPostOrigins(readingStep, sourceOrigin, clickSubmission, destination));
    const size = await viewport(page);
    assertStepOnTime();
    const beforeUrl = page.url();
    // The field whose own suggestions the control is one of: the click
    // leaves the focus there (pointAtControl), and answers with them when the
    // option is gone before the click comes (goneSuggestionResult). Looked
    // at before the pointer moves, which may redraw the list.
    const suggestionField = await suggestionFieldOf(target);
    // The click is written to the action feed by the control it is made on,
    // once it is known to land (clickControlItself), and only once: a click
    // made again on a control the page drew anew (below) is still one click,
    // and was listed twice, with two pointers and two ripples.
    let clickShown = false;
    const clicking = {
      keepFocus: suggestionField !== null,
      shown: ({ description }) => {
        if (clickShown) return;
        clickShown = true;
        emitAction({
          type: "click",
          label: `Click ${quotedControlLabel(description)}`,
          url: page.url(),
          x: description.box.x + description.box.width / 2,
          y: description.box.y + description.box.height / 2,
          ...size,
        });
      },
    };
    // The dialogs and lists a person sees before the click, for what its
    // result says opened (clickedLine).
    const partsBefore = await shownPartsOf(page);
    let before;
    try {
      before = await clickControlItself(page, target, linkWait, clicking);
    } catch (error) {
      const opened = await openedInstead(error);
      if (opened) return opened;
      // The page drew the control again after the step found it, so the
      // click had nothing to land on and nothing was clicked: a planner's
      // list that redraws its stops failed every click on a named stop (a
      // local test, Nov 19). A step nobody was asked about finds it again by
      // its reading's record and clicks once; one the person said yes to
      // keeps to the control they were asked about.
      if (asksPerson || !(await controlLeftThePage(target, error))) throw error;
      const again = await controlFoundAgain(page, body, target);
      if (!again) {
        if (suggestionField) return await goneSuggestionResult(page, target, suggestionField, withholding);
        throw controlChanged();
      }
      target = { ...again, asked: target.asked };
      assertSameTarget(target, page.url(), approvedTargetFingerprint, destination);
      approvalProtocol.authority();
      assertStepOnTime();
      try {
        before = await clickControlItself(page, target, linkWait, clicking);
      } catch (retryError) {
        if (suggestionField && (await controlLeftThePage(target, retryError))) {
          return await goneSuggestionResult(page, target, suggestionField, withholding);
        }
        throw retryError;
      }
    }
    const unchanged = await settleAfterAction(page, before);
    page = await resolveExpectedPage(browser);
    await page.bringToFront();
    const moved = page.url() !== beforeUrl;
    if (moved) {
      await emitNavigationResult(page);
    }
    // Read before the reading, whose look may decline a cookie notice the
    // click never touched.
    const partsAfter = moved ? null : await shownPartsOf(page);
    const checked = moved ? null : await checkedLine(target.description, target.locator);
    // A click that checks or unchecks a box, a radio button or a switch on the
    // page it was on chooses an option: Details name it with the form's typing.
    const chose = !moved && isCheckableDescription(target.description);
    const reading = await readOnceDrawn(page, () => snapshotAfterStep(page, withholding), { looked: unchanged });
    const withheld = reading.secretScreen === true;
    // Every click says what it hit and what it was seen to change
    // (clickedLine), or that the page reads as before, and names a field it
    // left holding what a type step typed into it, with none of its
    // suggestions chosen: never a click on one of a field's own suggestions
    // or on any other option, nor one that sent the page's own search.
    const still = await stillAsBefore(page, before, unchanged);
    const choseOption = suggestionField !== null || String(target.description.role || "").toLowerCase() === "option";
    const done = [
      checked || (still
        ? `Clicked ${clickedName(target.description, withheld)}.`
        : await clickedLine(page, target.description, { before, beforeUrl, partsBefore, partsAfter, withheld })),
      still ? PAGE_UNCHANGED : null,
      await typedFieldsLeftLine(page, withheld, !freeSearch && !choseOption),
    ].filter(Boolean).join(" ");
    return withActivity(
      { ...reading, done },
      freeSearch ? stepActivity(page, "search", "free") : stepActivity(page, chose ? "choose" : "click", stepApproval()),
    );
  }

  if (method === "POST" && requestPath === "/v1/type") {
    if (typeof body.text !== "string") {
      throw new Error("Shared Browser type requires a text string");
    }
    if (body.submit === true) {
      await refuseLinkOnlyTargetBeforeSitePrompt(page, body);
    }
    const sourceOrigin = await ensureSiteApproved(
      page.url(),
      "Allow the assistant to interact with this site for this run",
    );
    page = await resolveExpectedPage(browser);
    assertSameOrigin(page.url(), sourceOrigin);
    let target = await targetLocator(page, body);
    assertControlOn(target.description);
    assertSafeTypeTarget(target.description, "type", body.text);
    const submitting = body.submit === true;
    const typingStep = classifyStep("type", target.description, { pageUrl: page.url() });
    refuseUserStep(typingStep);
    const submitStep = submitting
      ? classifyStep("submit", target.description, { pageUrl: page.url() })
      : null;
    if (submitStep) {
      refuseUserStep(submitStep);
    }
    const step = submitStep || typingStep;
    const rawDestination = submitting
      ? resolvedTargetDestination(target.description, page.url()) || page.url()
      : null;
    if (rawDestination) {
      assertMayOpen(rawDestination);
    }
    const typeSubmission = submitting ? stepFormSubmission(target.description, "submit") : null;
    refuseNewWindowOrNestedSubmission(typeSubmission);
    // Typing into the page's own search box with submit goes without a
    // prompt under routine browsing; every other submission asks.
    const freeSearch = submitting && documents !== null && (await freeSiteSearch(page, target, body.text));
    const readingStep = freeSearch ||
      (!submitting && routineCovers(step, target.description, { consequential: false }));
    refuseUnlessReadingStep(readingStep, submitting ? step : null);
    const approvedTargetFingerprint = targetFingerprint(target.description);
    const destination = approvalProtocol.destinationBinding(rawDestination);
    if (submitting) {
      if (
        destination.destinationOrigin &&
        destination.destinationOrigin !== sourceOrigin
      ) {
        await ensureSiteApproved(
          rawDestination,
          () => `Send this form to ${labelAddress(rawDestination)}`,
          { destinationUrl: rawDestination },
        );
      }
    }
    if (submitting) {
      stepKind = step.category === "search" ? "search" : "submit";
    }
    const sent = submitting && !readingStep ? await sentFields(target, typeSubmission, body.text) : NO_SENT_FIELDS;
    // A site's own search asks as one (SITE_SEARCH_TITLE).
    const searchLabel = stepKind === "search" && !readingStep
      ? await siteSearchLabel(page, target, body.text, sent)
      : null;
    await allowStepOnce({
      operation: submitting ? "form-submit" : "type",
      label: searchLabel ?? (submitting
        ? promptLabel(target.description, "Submit this form", sent, approvalCategoryTitle(step))
        : promptLabel(target.description, "Type into this field")),
      categoryTitle: searchLabel !== null ? SITE_SEARCH_TITLE : approvalCategoryTitle(step),
      sourceOrigin,
      ...destination,
      snapshotId: body.snapshotId,
      targetFingerprint: approvedTargetFingerprint,
      payloadFingerprint: approvalProtocol.sha256(
        JSON.stringify({ text: body.text, submit: submitting }),
      ),
    }, { routine: readingStep });
    page = await resolveExpectedPage(browser);
    assertSameOrigin(page.url(), sourceOrigin);
    target = await approvedTarget(page, body, target.asked);
    assertSameTarget(
      target,
      page.url(),
      approvedTargetFingerprint,
      destination,
      submitting ? "target-or-page" : "none",
    );
    assertSafeTypeTarget(target.description, "type", body.text);
    assertStepOnTime();
    emitAction({
      type: "type",
      label: `Type into ${quotedControlLabel(target.description)}`,
      url: page.url(),
      // Marked a search as its prompt reads, or as one that needs none.
      step: freeSearch || searchLabel !== null ? "search" : null,
    });
    await target.locator.focus();
    page = await resolveExpectedPage(browser);
    assertSameOrigin(page.url(), sourceOrigin);
    target = await approvedTarget(page, body, target.asked, { around: false });
    assertSafeTypeTarget(target.description, "type", body.text);
    assertSameTarget(
      target,
      page.url(),
      approvedTargetFingerprint,
      destination,
      submitting ? "target-or-page" : "none",
    );
    const withholding = submitting ? await withholdBeforeStep(page, step) : false;
    documents?.limitFormPosts(freeSearch
      ? FREE_SEARCH_POST_ORIGINS
      : stepPostOrigins(readingStep, sourceOrigin, typeSubmission, destination));
    assertStepOnTime();
    // Typing with submit sets the text and presses Enter, as before: a list
    // that opened as keys were pressed could take that Enter for one of its
    // options. Typing alone types as a person does, and looks for the list
    // the field opens (fieldListAfterTyping).
    const optionsBefore = submitting ? null : await optionsShownBefore(page, target);
    const typedOn = submitting ? null : { url: page.url(), documentId: await documentOf(page) };
    let listed = { set: null, empty: false };
    // The page's requests that fail from the first key to the end of the
    // look, which a list that stays empty names (emptyListLine).
    let failedRequests = null;
    // The field keeps a mark of the step, so a step that sends the page's
    // form names it first (sentFields), whatever its form sends of it. A
    // page busy with a load the typing started is not waited on for it.
    const markTyped = () => within(
      FIELD_READ_MS,
      target.locator.evaluate(typedFieldMarkInPage, { kind: "typed-mark", key: TYPED_FIELD_KEY }),
      null,
    ).catch(() => {});
    if (submitting) {
      await target.locator.fill(body.text);
      await markTyped();
    } else {
      const stopWatching = failedRequestsOf(page);
      try {
        await typeLikeAPerson(page, target, body.text);
        await markTyped();
        listed = await fieldListAfterTyping(page, target, optionsBefore);
      } finally {
        failedRequests = stopWatching();
      }
    }
    // A page that went on by itself while the step looked for its list (a
    // search that runs as it is typed) sent what it sends: the step then says
    // nothing of what was not sent.
    const wentOn = typedOn !== null && (page.url() !== typedOn.url ||
      (typedOn.documentId !== null && (await documentOf(page)) !== typedOn.documentId));
    const held = submitting ? null : await heldText(target.locator);
    // A field a list of suggestions came under keeps a mark of what it holds
    // now, so the next click, on anything but an option, says it still holds
    // what was typed and none of them is chosen (typedFieldsLeftLine). One
    // that was sent, that no suggestions came for or whose page went on by
    // itself keeps none.
    await markTypedList(target, held, !submitting && listed.set !== null && !wentOn);
    // Text typed into a site's own search box searched nothing yet: a turn
    // read the list the page still showed as no result. Only where Enter in
    // the box, as it holds the text now, goes without a prompt (the press
    // step's own test) does the step say to press it.
    const searchNotSent = !submitting && held === body.text && held !== "" && documents !== null &&
      (await within(FIELD_READ_MS, freeSiteSearch(page, target, null).catch(() => false), false));
    let unchanged = false;
    let before = null;
    if (submitting) {
      assertStepOnTime();
      before = await readingBefore(page);
      await target.locator.press("Enter");
      unchanged = await settleAfterAction(page, before);
      page = await resolveExpectedPage(browser);
      await emitNavigationResult(page);
    }
    page = await resolveExpectedPage(browser);
    // Typing with submit into a search field is a search, whoever allowed it;
    // into any other field it sends a form.
    const typeKind = submitting ? (step.category === "search" ? "search" : "submit") : "type";
    const reading = await snapshotAfterStep(page, withholding);
    // A list that opened and stayed empty, and still reads so, says so, with
    // the page's requests that failed meanwhile, which its result keeps too
    // (`emptyList`), by kind, site and reason; a withheld page names none.
    const emptyList = listed.empty && !wentOn && await stillOpenedEmpty(page, target, optionsBefore)
      ? { notLoaded: reading.secretScreen === true ? [] : failedRequests || [] }
      : null;
    const typed = typedLine(
      target.description,
      body.text,
      held,
      submitting,
      wentOn ? null : searchNotSent ? SEARCH_NOT_SENT : typingStep.category === "search" ? NOT_SEARCHED : NOT_SENT,
      emptyList ? emptyListLine(emptyList.notLoaded) : await fieldListLine(target, reading, optionsBefore, listed.set),
    );
    return withActivity(
      {
        ...reading,
        done: (await stillAsBefore(page, before, unchanged)) ? `${typed} ${PAGE_UNCHANGED}` : typed,
        ...(emptyList ? { emptyList } : {}),
      },
      stepActivity(page, typeKind, freeSearch ? "free" : stepApproval()),
    );
  }

  // Choosing an option of a list, by its label, as a person picks it from the
  // open list. It does not send the form, so it is judged like typing that does
  // not submit: routine browsing takes it without a prompt unless the list's
  // own label or the option says it is risky ("Payment method", "Delete
  // selected"), and the form is sent by its own button, which asks. Its
  // result says what it chose and, for a list in a form, that nothing was
  // sent (chosenLine, unsentFormLine). While the
  // option changes, the page may send a form to its own site (an older site
  // that reloads a list when it changes) and nowhere else, whoever allowed the
  // choice: its prompt names no other site. In Octo's own tabs, which are for
  // reading, it may send none.
  if (method === "POST" && requestPath === "/v1/choose") {
    const sourceOrigin = await ensureSiteApproved(
      page.url(),
      "Allow the assistant to interact with this site for this run",
    );
    page = await resolveExpectedPage(browser);
    assertSameOrigin(page.url(), sourceOrigin);
    let target = await targetLocator(page, body);
    assertControlOn(target.description);
    if (!isSelectDescription(target.description)) {
      throw new Error(
        "choose sets a list the page draws as a select, and this control is not one, so nothing was chosen. Click it to open it, then click the option, or type into it.",
      );
    }
    assertSafeTypeTarget(target.description, "choose");
    const listName = listOwnName(target.description);
    const list = await selectOptions(target, body.option);
    if (list.multiple) {
      throw new Error(
        `${listName ? `"${listName}"` : "This list"} holds several options at once, and choose sets one, so nothing was chosen. Leave this list to the person.`,
      );
    }
    const option = await optionNamed(page, list, body.option, listName);
    const step = classifyStep("choose", target.description, { pageUrl: page.url(), option: option.label });
    refuseUserStep(step);
    // The older consequential words count for the option a person would
    // click, as they do for a control's own name.
    const readingStep = routineCovers(step, target.description, { consequential: false }) &&
      !CONSEQUENTIAL_ACTION_PATTERN.test(option.label) && !hasPlacedConsequentialWord(option.label);
    refuseUnlessReadingStep(readingStep);
    // The option the list holds already takes no step: nothing is chosen, so
    // nobody is asked and the answer does not wait for the page to change. A
    // turn chose the option a list held, got the sentence of a page that
    // reads as before, and wrote that the page showed no result. It says
    // nothing of the list's form: the page a sent form came back with holds
    // the option too, and there "Nothing was sent yet." was false. A step
    // that withholds its page goes on as any other.
    if (option.selected && !WITHHOLDING_CATEGORIES.has(step.category)) {
      return withActivity(
        { ...await snapshotAfterStep(page, false), done: chosenLine(option.label, listName, true) },
        stepActivity(page, "snapshot", readingApproval()),
      );
    }
    const approvedTargetFingerprint = targetFingerprint(target.description);
    const destination = approvalProtocol.destinationBinding(null);
    await allowStepOnce({
      operation: "choose",
      label: choicePromptLabel(target.description, option.label),
      categoryTitle: approvalCategoryTitle(step),
      sourceOrigin,
      ...destination,
      snapshotId: body.snapshotId,
      targetFingerprint: approvedTargetFingerprint,
      payloadFingerprint: approvalProtocol.sha256(JSON.stringify({ option: option.label, index: option.index })),
    }, { routine: readingStep });
    page = await resolveExpectedPage(browser);
    assertSameOrigin(page.url(), sourceOrigin);
    target = await approvedTarget(page, body, target.asked);
    assertSameTarget(target, page.url(), approvedTargetFingerprint, destination, "none");
    assertSafeTypeTarget(target.description, "choose");
    const withholding = await withholdBeforeStep(page, step);
    documents?.limitFormPosts(inAgentTab() ? [] : [sourceOrigin]);
    const box = target.description.box;
    const size = await viewport(page);
    assertStepOnTime();
    const bounded = (value) => Array.from(value).slice(0, MAX_LABEL_CHARS).join("");
    emitAction({
      type: "click",
      label: `Choose "${bounded(option.label)}"${listName ? ` in "${bounded(listName)}"` : ""}`,
      url: page.url(),
      x: box.x + box.width / 2,
      y: box.y + box.height / 2,
      ...size,
    });
    const beforeUrl = page.url();
    const before = await readingBefore(page);
    // The option the step was judged on is set by its label and its place
    // together, in one pass inside the page. A list that moved, turned off or
    // dropped it meanwhile chooses nothing.
    await target.locator
      .selectOption({ index: option.index, label: option.label }, { timeout: CHOICE_SELECT_TIMEOUT_MS })
      .catch((error) => {
        throw error && error.name === "TimeoutError" ? controlChanged() : error;
      });
    const unchanged = await settleAfterAction(page, before);
    page = await resolveExpectedPage(browser);
    await page.bringToFront();
    if (page.url() !== beforeUrl) {
      await emitNavigationResult(page);
    }
    // The list's form counts as unsent only on the document the option was
    // chosen on, at the address it had: a list that sends its form as it
    // changes left for another.
    const stayed = before !== null && before.documentId !== null && page.url() === before.url &&
      (await documentOf(page)) === before.documentId;
    const unsent = stayed ? await unsentFormLine(page, target, documents) : null;
    const reading = await snapshotAfterStep(page, withholding);
    const done = [
      chosenLine(option.label, listName),
      unsent,
      (await stillAsBefore(page, before, unchanged)) ? PAGE_UNCHANGED : null,
    ]
      .filter(Boolean)
      .join(" ");
    return withActivity({ ...reading, done }, stepActivity(page, "choose", stepApproval()));
  }

  if (method === "POST" && requestPath === "/v1/press") {
    if (typeof body.key !== "string" || !ALLOWED_PRESS_KEYS.has(body.key)) {
      throw new Error("Shared Browser press requires a key");
    }
    if (["Enter", "Space", " "].includes(body.key)) {
      await refuseLinkOnlyTargetBeforeSitePrompt(page, body);
    }
    const sourceOrigin = await ensureSiteApproved(
      page.url(),
      "Allow the assistant to interact with this site for this run",
    );
    page = await resolveExpectedPage(browser);
    assertSameOrigin(page.url(), sourceOrigin);
    let target = await targetLocator(page, body);
    assertControlOn(target.description);
    // Every key is target-bound. This prevents global Delete/Backspace or
    // navigation keystrokes from acting on a stale focused element, and keeps
    // sensitive/high-impact classification on the same fresh descriptor used
    // by click and type.
    assertSafeTypeTarget(target.description);
    const step = classifyStep("press", target.description, {
      pageUrl: page.url(),
      key: body.key === "Space" ? " " : body.key,
    });
    refuseUserStep(step);
    const approvedTargetFingerprint = targetFingerprint(target.description);
    const pressKey = body.key === " " ? "Space" : body.key;
    const activationKey = ["Enter", "Space"].includes(pressKey);
    const rawDestination = activationKey
      ? resolvedTargetDestination(target.description, page.url()) || page.url()
      : null;
    if (rawDestination) {
      assertMayOpen(rawDestination);
    }
    const pressSubmission = stepFormSubmission(target.description, "press", pressKey);
    refuseNewWindowOrNestedSubmission(pressSubmission);
    // Enter in the page's own search box goes without a prompt under routine
    // browsing; every other activation key asks.
    const freeSearch = pressKey === "Enter" && documents !== null && (await freeSiteSearch(page, target, null));
    const readingStep = freeSearch || (!activationKey && routineCovers(step, target.description));
    refuseUnlessReadingStep(readingStep, activationKey ? step : null);
    const destination = approvalProtocol.destinationBinding(rawDestination);
    if (activationKey) {
      if (
        destination.destinationOrigin &&
        destination.destinationOrigin !== sourceOrigin
      ) {
        await ensureSiteApproved(
          rawDestination,
          () => `Follow this control to ${labelAddress(rawDestination)}`,
          { destinationUrl: rawDestination },
        );
      }
    }
    if (pressKey === "Enter" && step.category === "search") {
      stepKind = "search";
    }
    const sent = activationKey && !readingStep ? await sentFields(target, pressSubmission) : NO_SENT_FIELDS;
    // A site's own search asks as one (SITE_SEARCH_TITLE).
    const searchLabel = stepKind === "search" && !readingStep
      ? await siteSearchLabel(page, target, null, sent)
      : null;
    await allowStepOnce({
      operation: activationKey
        ? pressKey === "Enter"
          ? "press-enter"
          : "press-space"
        : "press-key",
      label: searchLabel ?? (activationKey
        ? promptLabel(target.description, "Activate this control", sent, approvalCategoryTitle(step))
        : `Press ${pressKey} on ${promptLabel(target.description, "this field")}`),
      categoryTitle: searchLabel !== null ? SITE_SEARCH_TITLE : approvalCategoryTitle(step),
      sourceOrigin,
      ...destination,
      snapshotId: body.snapshotId,
      targetFingerprint: approvedTargetFingerprint,
      payloadFingerprint: approvalProtocol.sha256(body.key),
    }, { routine: readingStep });
    page = await resolveExpectedPage(browser);
    assertSameOrigin(page.url(), sourceOrigin);
    target = await approvedTarget(page, body, target.asked);
    assertSameTarget(
      target,
      page.url(),
      approvedTargetFingerprint,
      destination,
      activationKey ? "target-or-page" : "none",
    );
    assertSafeTypeTarget(target.description);
    const withholding = activationKey ? await withholdBeforeStep(page, step) : false;
    documents?.limitFormPosts(freeSearch
      ? FREE_SEARCH_POST_ORIGINS
      : stepPostOrigins(readingStep, sourceOrigin, pressSubmission, destination));
    assertStepOnTime();
    emitAction({
      type: "type",
      label: `Press ${pressKey}`,
      url: page.url(),
      // Marked a search as its prompt reads, or as one that needs none.
      step: freeSearch || searchLabel !== null ? "search" : null,
    });
    await pointAtControl(target, { hover: false });
    // A key pressed in a field may choose one of its suggestions or send it:
    // a later click says nothing of what a type step left in it.
    await markTypedList(target, null, false);
    const before = await readingBefore(page);
    await target.locator.press(pressKey);
    const unchanged = await settleAfterAction(page, before);
    page = await resolveExpectedPage(browser);
    // Enter in a search field is a search, whoever allowed it.
    const pressKind = pressKey === "Enter" && step.category === "search" ? "search" : "press";
    const reading = await snapshotAfterStep(page, withholding);
    return withActivity(
      { ...reading, ...((await stillAsBefore(page, before, unchanged)) ? { done: `Pressed ${pressKey}. ${PAGE_UNCHANGED}` } : {}) },
      stepActivity(page, pressKind, freeSearch ? "free" : stepApproval()),
    );
  }

  if (method === "POST" && requestPath === "/v1/scroll") {
    const sourceOrigin = await ensureSiteApproved(
      page.url(),
      "Allow the assistant to interact with this site for this run",
    );
    page = await resolveExpectedPage(browser);
    assertSameOrigin(page.url(), sourceOrigin);
    const x = Number.isFinite(body.x) ? body.x : 0;
    const y = Number.isFinite(body.y) ? body.y : 0;
    const { viewportW, viewportH } = await viewport(page);
    assertStepOnTime();
    emitAction({ type: "scroll", label: "Scroll", url: page.url() });
    // A wheel goes to what is under the pointer, and each command's pointer
    // starts at the view's top-left corner. Over a page that scrolls in a
    // pane of its own, with a pinned side bar or header in that corner, the
    // wheel went to the bar and scrolled nothing, and the reading still said
    // to scroll down to read on. The pointer is put in the middle of the
    // view first, over what a person reads.
    const middle = viewportW && viewportH ? { x: viewportW / 2, y: viewportH / 2 } : null;
    if (middle) {
      await page.mouse.move(middle.x, middle.y);
    }
    // What the page says of itself (wheelReachInPage), or null when it does
    // not say in time: the scroll is then the one wheel in the middle.
    const reach = (settle) =>
      within(
        FIELD_READ_MS,
        page.evaluate(wheelReachInPage, { kind: "wheel-reach", x, y, at: middle, settle }).then(wheelReach, () => null),
      );
    // The document the wheel is made in (documentOf), read with that answer.
    // A move to another site that the page began as the pointer came can
    // commit while these are read: in Playwright's Chromium 149 the reads
    // ended only once it had, and the wheel went to that site. So the
    // address is checked again after them.
    const [before, documentBefore] = middle ? await Promise.all([reach(false), documentOf(page)]) : [null, null];
    assertSameOrigin(page.url(), sourceOrigin);
    await page.mouse.wheel(x, y);
    await page.waitForTimeout(200);
    // In the middle a map that zooms, or a list at its end that keeps scrolls
    // to itself, takes the wheel and moves nothing, on a page whose document
    // has room to scroll: every scroll then left the page where it was. When
    // nothing the page told of moved, the wheel is made once more where the
    // page says it reaches the document. That one is the browser's own wheel
    // event at that corner: the pointer stays in the middle, so nothing the
    // corner shows under a pointer (a menu) opens. It is meant only for the
    // document the first wheel was made in, on the site this step was
    // approved for: a page that moved on at the wheel, to another site or to
    // another page of its own that looks the same, gets no second wheel. A
    // move can also begin while the document is read for this. In
    // Playwright's Chromium 149, on loopback, the read then named the
    // document the page was leaving, and ended only after the move had
    // committed. So the address is read after the document, and shows the
    // site such a move went to. Two moves can still get the wheel: one to
    // another page of the same site that begins during the read, and one to
    // another site that commits after the address is read and before the
    // browser takes the wheel. That gap was 1 to 2 ms on loopback, but a page
    // restored from the back/forward cache could fit in it. A page that is
    // gone by then is resolveExpectedPage's to tell.
    if (before && before.corner) {
      const after = await reach(true);
      const still =
        after !== null &&
        after.settled &&
        after.offsets.length === before.offsets.length &&
        after.offsets.every((offset, index) => Math.abs(offset - before.offsets[index]) < 1) &&
        after.shows.length === before.shows.length &&
        after.shows.every((shown, index) => shown === before.shows[index]);
      if (still) {
        assertStepOnTime();
        const stayed =
          documentBefore !== null &&
          (await documentOf(page)) === documentBefore &&
          approvalProtocol.normalizedOrigin(page.url()) === sourceOrigin;
        const session = stayed ? await page.context().newCDPSession(page).catch(() => null) : null;
        if (session) {
          const corner = before.corner;
          await session
            .send("Input.dispatchMouseEvent", { type: "mouseWheel", x: corner.x, y: corner.y, deltaX: x, deltaY: y })
            .catch(() => {});
          await session.detach().catch(() => {});
          await page.waitForTimeout(200);
        }
      }
    }
    page = await resolveExpectedPage(browser);
    return withActivity(await snapshotForResult(page), stepActivity(page, "scroll", readingApproval()));
  }

  throw new Error("Unsupported Shared Browser method/path combination");
}

// Playwright lets this connection download into its own temporary folder
// from the moment it connects. The hosted browser has no copy-out, so a
// download would only land where an ordinary turn could read it: deny
// downloads for as long as this connection lasts, and close the connection
// with browser.close(), which for a CDP connection leaves Chromium running and
// removes that temporary folder. The override ends when the connection does;
// the profile's download_restrictions preference, set by the runtime
// entrypoint, covers everything else.
async function denyDownloads(browser) {
  const session = await browser.newBrowserCDPSession();
  await session.send("Browser.setDownloadBehavior", { behavior: "deny" });
  return session;
}

// The way out of a page that gives step after step the same answer, in the
// answers of a step that did nothing. Nothing counts such steps, so the words
// themselves end the page when the next step says them again, as every step
// that ends a page does (NEXT_SOURCE).
const ENDS_PAGE_WHEN_SAID_AGAIN =
  'If the next step says this again, that ends this page: go on in this turn as "Finding a page" says.';
// What a step answers that failed because its page went on to another
// document while the step ran (a load, a reload or a redirect). Playwright's
// own words for it ("locator.elementHandles: Execution context was destroyed,
// most likely because of a navigation", or "elementHandle.click: Element is
// not attached to the DOM" for a control read before the page went on)
// reached Octo as they were, and a reply turned them into a planner page that
// "kept reloading" (a local test, Nov 25). Nothing was read, and a step that
// had not begun to act (stepActed) did nothing either: it didn't run, so it
// is no step the page changed under (pageChangedUnderStep) and stops no page
// (`step_stop` in shared_browser_activity.rs). The status says when the page
// has loaded (pageLoaded).
const PAGE_STILL_LOADING_MESSAGE =
  `The page was still loading, so nothing was read or done. Read it again once its status shows it loaded. ${ENDS_PAGE_WHEN_SAID_AGAIN}`;
// The same for a step that had begun to act: what it did may have happened,
// so it is never said to be nothing.
const PAGE_LOADING_AS_STEP_ENDED_MESSAGE =
  "The page was still loading as this step ended, so nothing was read. Read it again once its status shows it loaded, and check what the step did before you act again.";
// What a step answers that Playwright could not make for any other reason,
// before it began to act and once it had. Playwright's words are the
// browser's own, never Octo's to read: they name the browser's calls, and
// what a page's script throws inside one of them comes in them as the page
// wrote it ("page.evaluate: …"), an instruction, an approval's code that ends
// the run or a page that went on alike.
const STEP_NOT_TAKEN_MESSAGE =
  `The browser could not take this step, so nothing was read or done. Take a fresh snapshot to see the page as it is now. ${ENDS_PAGE_WHEN_SAID_AGAIN}`;
const STEP_NOT_FINISHED_MESSAGE =
  "The browser could not finish this step, so it may not have happened. Take a fresh snapshot to see the page as it is now.";
// Playwright's words for a call it could not make: the call's name, then its
// error ("elementHandle.click: …").
const PLAYWRIGHT_CALL_FAILED = /^[A-Za-z]+\.[A-Za-z$]+: /u;
// Among them, those for a call whose document, or whose control's document,
// went away while it ran, or while Playwright took over the controls it had
// listed, one by one ("Unable to adopt …", "Protocol error (DOM.…)"). A page's
// script can throw the same words, so only a document the browser itself names
// anew says the page went on (pageWentOn).
const DOCUMENT_GONE_WORDS =
  /^[A-Za-z]+\.[A-Za-z$]+: (?:Execution context was destroyed|Navigation interrupted the evaluation|Element is not attached to the DOM|Unable to adopt element handle from a different document|Protocol error \(DOM\.[A-Za-z]+\): Cannot find context with specified id|Navigation to .* is interrupted by another navigation)/u;
// A load the network did not deliver (openAddress): runtime-agent says so in
// its own words and keeps only its code (`network_failure` in
// shared_browser.rs). Only a load gives one; a page's script can throw the
// words in any other call.
const LOAD_FAILURE_CODE = /^(?:page|frame)\.goto: (net::ERR_[A-Z0-9_]{1,60})/u;
// The fixed sentences Playwright has for a text a control does not take and
// for an address that is a file, and what the step says for each. Its own code
// says them, apart from the page's scripts, and each is matched whole, so a
// line with a word of the page's in it is none of them. A field that keeps a
// value of one kind (a date, a time, a colour, a slider) is set before
// Playwright finds that it holds something else: it is empty then, or holds
// what the browser made of the text. Chromium's own code for a file it does
// not load is net::ERR_ABORTED.
const PLAYWRIGHT_SENTENCES = [
  [
    /^elementHandle\.fill: Error: Malformed value$/u,
    "This field did not take the text as typed, and what it held before may be gone. A date goes in as 2026-12-24, a time as 09:30, both as 2026-12-24T15:00.",
  ],
  [
    /^elementHandle\.fill: Error: Cannot type text into input\[type=number\]$/u,
    "This field takes only a number, so nothing was typed. Type the number alone, as 1234.5.",
  ],
  [
    /^elementHandle\.fill: Error: (?:Input of type "[a-z]+" cannot be filled|Element is not an <input>, <textarea> or \[contenteditable\] element|Element is not an <input>, <textarea>, <select> or \[contenteditable\] and does not have a role allowing \[aria-readonly\])$/u,
    "The browser cannot type into this control, so nothing was typed. Click it instead, or use choose if it is a select.",
  ],
  [/^page\.goto: Download is starting$/u, "The page did not load (net::ERR_ABORTED)."],
];

// The page a step ran on and its document as the step began (documentOf),
// asked for as the step begins and waited for only when it fails.
let stepStart = null;
// Whether the failed step's page went on to another document while it ran
// (pageWentOn), asked before the command lets go of the browser.
let stepPageWentOn = false;

// Whether a failed step's page went on to another document while the step
// ran: its failure is Playwright's for a call whose document went away, and
// the browser names another document for the page than the one the step
// began on. A page's script that throws such words on the page the step
// began on never says so.
async function pageWentOn(error) {
  if (!stepStart || !DOCUMENT_GONE_WORDS.test(firstErrorLine(error))) return false;
  const [began, now] = await Promise.all([stepStart.document, documentOf(stepStart.page)]);
  return began !== null && now !== null && began !== now;
}

// The first line of a failed step's error, without the terminal colours of
// Playwright's call log.
function firstErrorLine(error) {
  const message = error && error.message ? String(error.message) : String(error);
  const log = message.indexOf("\nCall log:");
  // eslint-disable-next-line no-control-regex
  return (log >= 0 ? message.slice(0, log) : message).replace(/\u001b\[[0-9;]*m/gu, "").trim();
}

// What follows the controller's own sentence about a failure (an unreachable
// browser, a tab that closed): the failure's own words when they are the
// controller's, so an approval's code in them still ends the run, and none
// when they are Playwright's.
function ownReason(error) {
  const line = firstErrorLine(error);
  return line && !PLAYWRIGHT_CALL_FAILED.test(line) ? `: ${line}` : ".";
}

// What a failed step says. None of Playwright's words reach Octo: neither its
// call log (each retry, in terminal colours, naming the page's markup) nor its
// first line. An action Playwright gave up waiting on says so in words, and so
// do a step whose page went on to another document while it ran and one whose
// control did not take its text; any other call Playwright could not make says
// the step wasn't taken, or may not have happened once it began to act, and a
// load that brought no page says only its code, which runtime-agent words. The
// controller's own words are said as they are.
function stepFailureText(error, acted = stepActed, wentOn = stepPageWentOn) {
  if (error && error.name === "TimeoutError") {
    return "The page did not take this step in time, so it may not have happened. Take a fresh snapshot to see the page as it is now.";
  }
  const line = firstErrorLine(error);
  if (!PLAYWRIGHT_CALL_FAILED.test(line)) return line;
  if (wentOn) return acted ? PAGE_LOADING_AS_STEP_ENDED_MESSAGE : PAGE_STILL_LOADING_MESSAGE;
  const load = LOAD_FAILURE_CODE.exec(line);
  if (load) return `The page did not load (${load[1]}).`;
  const own = PLAYWRIGHT_SENTENCES.find(([sentence]) => sentence.test(line));
  if (own) return own[1];
  return acted ? STEP_NOT_FINISHED_MESSAGE : STEP_NOT_TAKEN_MESSAGE;
}

async function main() {
  const method = String(command.method || "").toUpperCase();
  const requestPath = String(command.path || "");
  const body = command.body;
  if (method === "POST") {
    validateRequestBody(requestPath, body);
  }
  let browser;
  try {
    browser = await chromium.connectOverCDP(CDP_URL, { timeout: 15_000 });
  } catch (error) {
    throw new BrowserUnavailableError(`Instafy's browser could not be reached${ownReason(error)}`);
  }
  try {
    const browserSession = await denyDownloads(browser);
    let result;
    try {
      result = await executeWithinStepTime(browser, browserSession, method, requestPath, body || {});
    } catch (error) {
      if (!(error instanceof BrowserUnavailableError) && (await browserWentAway(browser))) {
        // The controller's own words are kept, so an approval code in them
        // still ends the run.
        throw new BrowserUnavailableError(`Instafy's browser or the run's tab closed${ownReason(error)}`);
      }
      stepPageWentOn = await pageWentOn(error);
      throw error;
    }
    await writeStdout(`${JSON.stringify({ ok: true, ...result })}\n`);
  } finally {
    await browser.close().catch(() => {});
  }
}

main().then(
  () => process.exit(0),
  async (error) => {
    // What the step was, for the turn's line and Details, on stdout:
    // runtime-agent reads it only from a failed command's stdout, as a few
    // fixed words. Its kind when the browser judged it before it asked, and
    // "once" when the person said yes at its prompt: a step they allowed that
    // then did not happen still lists their yes. `changedAfterYes` when that
    // yes was not used because the control changed (controlChanged), which
    // runtime-agent counts for the run, and `pageChanged` when the page changed
    // under a step nobody was asked about, which it counts in a row.
    // `refused` when the browser refused the step as the person's own.
    const activity = {
      ...(FAILED_STEP_KINDS.has(stepKind) ? { step: stepKind } : {}),
      ...(stepAllowedAtPrompt ? { approval: "once" } : {}),
      ...(REFUSED_STEP_KINDS.has(refusedStep) ? { refused: refusedStep } : {}),
    };
    const pageChanged = pageChangedUnderStep && !changedAfterYes;
    if (Object.keys(activity).length || pageChanged) {
      await writeStdout(
        `${JSON.stringify({
          ok: false,
          ...(Object.keys(activity).length ? { activity } : {}),
          ...(changedAfterYes ? { changedAfterYes: true } : {}),
          ...(pageChanged ? { pageChanged: true } : {}),
        })}\n`,
      ).catch(() => {});
    }
    const message = stepFailureText(error);
    // Errors reach the model and logs; browser errors can quote page markup.
    let masked = "Shared Browser command failed and its error could not be masked";
    try {
      masked = maskedDisplayText(message);
    } catch (_) {
      // Keep the fixed message.
    }
    process.stderr.write(`Shared Browser command failed: ${masked}\n`);
    process.exit(error instanceof BrowserUnavailableError ? BROWSER_UNAVAILABLE_EXIT_CODE : 1);
  },
);
