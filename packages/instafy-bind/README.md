# @instafy/bind

A **bound site** is an ordinary website plus a small generic backend, the **binder**. Clicks in the site become typed
**intents**. The binder runs script intents through a deterministic handler. An "Ask Octo" (agent) intent is an
**ask**: the page hands it to Studio, which sends it as the clicker's own chat message, so the binder holds no Instafy
credential (docs/Bound-Sites.md §2a). Results come back as typed **records** (`instafy.records@1`) with provenance. The binder writes
them into the site's data files and streams them to every open viewer. The site owner (or Octo) can also push
**commands** back into every open page. That is the two-way bind.

```
  Site (any website)           Binder (`instafy-bind serve`)                       Executors
  bind client  --intent-->     POST __bind/intent   validate vs bound.json  ---->  script: node handler (NDJSON)
               <--events---    GET  __bind/events   SSE to every viewer
               <--command--    POST __bind/command  (admin token only)
                               apply: validate records, merge, version bump
                               data/records/<intent>.json, data/version.json
  bind client  --ask------->   the host frame (Studio): a chat message from the clicker
```

The binder is generic, so a site never needs its own backend code. The per-site "backend" is `bound.json` plus
optional handler scripts. The design is in [docs/Bound-Sites.md](../../docs/Bound-Sites.md); every endpoint is
served under `__bind/`.

Studio can offer Ask Octo, location and follow mode through the preview frame. Check the host's advertised
capabilities. The binder handles local scripts independently. A site can use the same declaration for a
[generated form, HTML controls or JavaScript](../../docs/Bound-Sites.md#one-declaration-three-interfaces).
See [Lunch club](examples/group-order/README.md) for a phone shortcut to a review section and a shared
form with owner confirmation. The binder controls the disabled state of the submit buttons it generates.
Your own buttons keep their page-specific rules.

For a group of labelled facts in a starter card, `site.factGrid([{ label, fact }, ...])` keeps each
checked page reachable from the card. Where possible it prints a shared source and date once.
The compare and ranked starters use it in expandable details. Existing pages keep their own copies
of `site.js` and `theme.css` until you update those files together.

Zero dependencies, Node 18 or later, no build step. The Instafy CLI bundles it (`dist/bind`), so `instafy bind ...`
works wherever the CLI is installed.

## Quick start

```bash
node packages/instafy-bind/bin/instafy-bind.mjs init my-site
node packages/instafy-bind/bin/instafy-bind.mjs serve my-site --dry-run
# open the printed share URL (it ends in #k=<viewer token>), type a name, click "Say hello"
node packages/instafy-bind/bin/instafy-bind.mjs command my-site toast '{"text":"Hello from the terminal"}'
```

`serve` also accepts a gallery folder: every subfolder with a `bound.json` is served under `/<folder>/`, with its own
endpoints, token, jobs and event stream.

| Command | Does |
|---|---|
| `serve <dir\|gallery>` | Static server + binder. Flags: `--port 4180`, `--host 127.0.0.1`, `--preview` (no token, for Studio's preview card: answers localhost and the private preview `instafy preview open --port <port>` opened for this port; see Security), `--no-token` (localhost only), `--agent-executor` (the owner's opt-in: run agent intents as Octo turns on their own login, for clicks on this machine only; with `--space <id>` where the site's Octo thread is created, `--conversation <id>` that thread's parent, `--agent-conversation <id>` an existing conversation instead, `--agent-budget 20` Octo turns per site per hour, repairs included, `--server-url <url>`), `--dry-run` (print those prompts instead), `--confirm`, `--allow-local`, `--allow-env NAME` (pass a credential-like env name to handlers), `--public-url <url>` (extra accepted Origin and Host behind a tunnel; it needs the viewer token, also with `--preview`, and `serve` prints its `#k=` link), `--trust-proxy` (believe `x-forwarded-host`/`-proto`), `--json` (NDJSON log), `--verbose` |
| `init <dir>` | Writes a starter `bound.json`, `index.html` and `handlers/hello.mjs`. Keeps existing files unless `--force` |
| `init <dir> --starter <name>` | A themed page instead: `compare`, `ranked`, `timeline`, `checklist` or `blank`, with the shared `theme.css` and `site.js` (sources in `src/starters`; `npm run test:starters` checks them in Chrome) |
| `card <dir> [--json]` | In a space, the card step a check that passes takes, without the check: for a page whose card was never opened (the space's record of its pages doesn't hold it), while no preview shows it, serves the page and posts its card, titled from the page. As for a check, none for a page that loads files from outside its folder, or that says "checked &lt;date&gt;" or "seen &lt;date&gt;" in typed words (it answers with the check's lines for them, `typed` in `--json`). Exit 0 posted, 1 the card's command failed, 2 no card to post. Instafy's runtime runs it for a page a turn made and left without a card |
| `actions <dir>` | Lists the site's validated action schemas, labels, executor kinds and confirmation flags as JSON |
| `try <dir> <name> <json> [--save]` | Tests local scripts without confirmation. Use `--save` to persist accepted records. Use the normal approval flow for actions requiring confirmation |
| `command <dir> <name> [json-args]` | Pushes `select`, `highlight`, `toast` or `reload` to every open viewer |
| `confirm <dir> <job\|all> [--no]` | Approves or declines jobs waiting in `needs_confirm` (also: type `y <job>` in the `serve` terminal; the job id is required there) |
| `doctor [dir]` | Checks Node, `bound.json`, handlers, the controller settings (with `--agent-executor`), and lints the site: client not loaded, quoted `{{placeholders}}`, free-text params in agent prompts, URL params without `allowed_origins`, agent intents without a `ref` param, `www.` sources, records files missing from `results.files`, credential-like `env` names. Never prints tokens |

From the Instafy CLI the same commands run as `instafy bind <command> ...`.

## The page side: `__bind/client.js`

```html
<script src="__bind/client.js"></script>
<script>
  const bind = window.instafyBind;
  bind.ready.then(({ connected, intents, names }) => { /* intents: catalog entries, also indexed by name */ });
  const id = bind.intent("check_product", { url, size }, { ref: "products:nike-1", ui: "card" });
  bind.on("progress", (m) => { if (m.id === id) status.textContent = m.progress.message; });
  bind.on("records", ({ records, changed }) => render(records));   // merged store, every viewer
  bind.on("command", ({ command }) => { if (command.name === "select") select(command.args.ref); });
</script>
```

| API | |
|---|---|
| `ready` | Promise of `{connected, intents, byName, names, site, executors}`. `intents` is an array of catalog entries (`name`, `label`, `emoji`, `params`, `ui`, `pending`, ...) with a `byName` lookup. Names that do not overlap array properties also work as `intents.hello`. Without a binder it resolves with `connected: false` and the saved records still load from `data/records/` |
| `forms(root)` | Attaches the HTML adapter once per action form. Called automatically on initial load. Call again for dynamically inserted forms |
| `intent(name, params, {ref, ui, attr, state, onStatus})` | Calls an optional `onStatus(message)` for the submitted action and returns its id (`int_<base36>_<rand>`). A rejection comes back as `ack` with `status: "rejected"` and a `reason` |
| `cancel(id)` | Cancels one of this page's intents (the binder accepts it only with the cancel key it returned to this page) |
| `on(type, fn)` | Returns `off()`. Messages with intent IDs include `mine` for local submissions. Types: `hello`, `ack`, `progress`, `results`, `done`, `error`, `command`, `records` (store changed), `intent` (local), `*` (`fn(type, payload)`) |
| `records(ref?)` | The merged records store (instafy.records@1 merge rules) |
| `pending()` | Ids of this page's intents that have not finished |
| `active()` | Every viewer's running intents: `[{id, name, ref, status, mine}]` |
| `isPending(ref?, name?)` | True while any viewer's intent for that ref (and name) runs: use it for skeletons |
| `age(r)`, `ageText(r)`, `expired(r)` | Seconds since `prov.observed_at`, "4 min ago", and whether `ttl_s` has passed |
| `retry(r)` | Re-sends the intent in `r.prov.intent` with the same params; returns the new id, or `null` when params were withheld (`prov.intent.withheld`, a position) |
| `jobs()` | Promise of the binder's job list (debug view) |
| `hasToken` | Whether this browser holds the viewer token (the token itself is never exposed) |
| `location({highAccuracy, timeout})` | Promise of the viewer's position `{coords: {latitude, longitude, accuracy, altitude, heading, speed}, timestamp, via: "host"\|"browser"}`. Rejects with an `Error` whose `code` is `denied`, `unavailable`, `timeout`, `stopped` or `hidden` and whose `message` is fit to show |
| `location({watch: true, onPosition, onError})` | A watch handle (`stop()`, `via`, `active`) that is also an async iterator (`for await (const pos of watch)`; a slow reader gets the latest position). A refusal, an error before the first position, or the host's `location-stop` ends it (call `location()` again to retry); a passing "unavailable" after the browser found the person does not; Studio pauses it, without an error, while the page is hidden |
| `hostLayout` | The host frame's last layout `{caps, insets, chrome, title, theme}`, or `null`; also the `layout` event |
| `follow({get, apply, auto})` | Follow mode: `get()` returns the page's own view state (small JSON) to share while presenting, `apply(state, {from, smooth})` shows a presenter's; `auto: false` leaves out the address and scroll. Returns `{changed(), stop()}`. Also `view.share(get)`, `view.onApply(apply)`, `view.changed()`, `view.presenting`, `view.following`, and the `present` and `view` events |

The client reads the token once from the URL hash (`#k=...`), trades it for an `HttpOnly` site cookie
(`POST __bind/session`), removes it from the address bar and keeps it out of reach of other scripts. EventSource,
polling and the page's own `fetch` calls then carry the cookie. It dedupes events by intent id and record key, and
falls back to polling `data/version.json` while SSE is down. It accepts `postMessage` from `window.parent` with
`source: "instafy-host"` only from the origins the binder lists in `health.parentOrigins` (`bound.json`
`parentOrigins`, plus on a preview capability host the Studio origins recorded for that preview; see Security) or its
own origin, and where the browser names the parent (`ancestorOrigins`) it must be the sender. It posts only to that
host, and clears a click no host answered after 5 s. It fires every event as a window `CustomEvent` named
`bind:<type>`. `location()` asks the host when its layout says `caps.location: "host"`, with `{source:
"instafy-bind", v: 1, type: "location-request", payload: {id, watch?, highAccuracy?}}` posted to the host's origin
only; the host asks the browser once for Instafy, shows which site got the position
(📍) and answers `location`, `location-error` or `location-stop` for that id. A page of its own asks
`navigator.geolocation`; a framed page asks it only when the host's layout says `caps.geolocation: true`. Framed with
no host that offers either, `location()` rejects with code `unavailable` and "Location is not
available in this preview yet.", never a message about browser settings. A page framed with `?instafy_host=` waits up
to 2 s for a first layout. `toast` and `reload` commands have
built-in behaviour; set `window.instafyBindConfig = { builtins: false }` before loading the client to handle them
yourself. Record strings are untrusted data: render them with `textContent`.

**Follow mode** (Studio's Present / Follow). After each layout the client acks
`{source: "instafy-bind", v: 1, type: "layout-ack", payload: {v: 1, supports: ["view", "tap"]}}` (no `"insets"`: Studio
keeps padding the frame). Between `present {on: true, share: {location}}` and `{on: false}` it posts `view {seq,
payload}` to the host's origin, at most 10 a second with the latest winning: `{k: "page", path, q, h, a, o, sy, s?}`
(the query without `instafy_host`, the hash, the element with an id at the top of the window and how far into it, the
scroll share, and `follow()`'s state), ≤ 2 KB (the hash, then the query, then `s` go first). Clicks become `tap {seq,
payload: {x, y, at: {id, fx, fy}}}` (none inside `[data-instafy-private]` unless location is shared). A follower's `apply-view` sets the query
and hash with `history.replaceState` and fires `popstate` (another path: `location.replace`, unless the page has an
`apply`), calls `apply`, then scrolls the same row to the top. Its own wheel, touch, pointer or keys post `interact`;
a smooth view within 400 ms of one is skipped. A presenting page ignores `apply-view` and `apply-tap`, so nothing
echoes. Unless the presenter shares location, once `location()` gave the page a position its views go without the
query, hash and state for as long as the page lives (`withheld: ["location"]`): a page may keep the position in any
form there. `follow({..., locationFree: true})` says this page's view never holds it.
`instafyBindConfig.view = false` turns follow mode off.

## `bound.json`

```jsonc
{
  "version": 1,
  "title": "Sneaker sizes",                       // used in agent prompts
  "intents": {
    "check_product": {
      "label": "Check my size", "emoji": "👟", "describe": "…",
      "params": { "type": "object", "required": ["url", "size"], "additionalProperties": false,
                  "properties": { "url": { "type": "string", "format": "uri", "maxLength": 500 },
                                  "size": { "type": "string", "maxLength": 12 },
                                  "ref": { "type": "string", "maxLength": 120 } } },
      "executor": "agent",                         // "script" | "agent" (default: script if handler, agent if agent)
      "agent": {
        "prompt": "Open {{url}} in the browser. Is EU size {{size}} in stock, and what is the price?",
        "allowed_origins": ["https://*"],          // told to the agent; record URLs outside are rejected
        "lane": "assist",                          // prov.lane stamped on records (default "assist")
        "timeout_s": 300, "ttl_s": 3600            // ttl_s: default prov.ttl_s for the agent's records
      },
      "target": { "records": "data/records/check_product.json" },   // default data/records/<intent>.json
      "pending": "item", "cooldown_s": 20, "confirm": false
    },
    "read_offer": {
      "label": "Read price (fast)", "executor": "script", "handler": "handlers/read_offer.mjs",
      "params": { "type": "object", "required": ["url"], "properties": { "url": { "type": "string", "format": "uri" } } },
      "lanes": ["open", "local"],                  // record lanes this intent may write (script default: open, official, local)
      "sources": ["shop.example"],                 // optional: allowed prov.source values
      "env": ["SHOP_API_KEY"],                     // optional: environment variables the handler may see
      "private_params": ["address"],               // optional: params only the handler sees (Octo, for an agent intent), never kept in records
      "timeout_s": 90
    }
  },
  "results": { "files": ["data/records/check_product.json"], "poll_s": 3, "sse": true },
  "attribution": [],
  "parentOrigins": ["https://instafy.dev"]
}
```

`params` uses a JSON-Schema subset (`type`, `properties`, `required`,
`additionalProperties: false`, `enum`, `const`, `default`, `minimum`, `maximum`, `minLength`, `maxLength`, `pattern`,
`items`, `minItems`, `maxItems`, `format: date|date-time|uri`, `title`, `description`). Unknown keywords are errors,
so a constraint is never silently ignored. `prefill` and `ui` pass through to the page.

## Executors

**Script** (`executor: "script"`). The binder spawns `node <handler>` with cwd = the site and writes one JSON object
to stdin: `{intent, bound, site}`. The handler writes NDJSON to stdout:

```
{"type":"progress","step":1,"of":2,"message":"Reading the page","source":"shop.example"}
{"type":"records","records":[ ... ]}            any number of times; partial results are welcome
{"type":"done","summary":"Found 1 price"}
{"type":"error","code":"not_found|upstream|invalid|policy","message":"..."}
```

stderr goes to the binder log. Handlers never write site files. The environment is an allowlist (`PATH`, locale,
temp dirs, the intent's `env` names) plus `HOME` (set to `~/.cache/instafy-bind/home`, not the owner's home),
`BIND_SITE`, `BIND_INTENT_ID`, `BIND_CACHE`, `BIND_ALLOW_LOCAL` and `BIND_KIT`. Instafy and controller variables are never passed; credential-like `env` names
(`*_TOKEN`, `*_KEY`, `*SECRET*`, `*PASSWORD*`) only with `serve --allow-env NAME`. `BIND_KIT` is a module of helpers:

```js
const kit = await import(process.env.BIND_KIT);
const { intent } = await kit.readInput();
kit.progress(1, 1, "Reading the page");
const page = await kit.fetch(url);     // public http(s) only, re-checked on redirects and at connect time
if (!page.ok) return kit.error("upstream", `HTTP ${page.status}`);
const html = await page.text();       // like fetch: ok, status, text(), json()
kit.records([{ type: "claim", cid: kit.rid("clm", "a"), /* ... */ }]);
kit.done("Read 1 price");
```

`kit.offers(htmlOrResponse)` returns the prices a product page states in its schema.org JSON-LD offers
(`[{ amount, high?, currency, availability?, name? }]`); given a `kit.fetch` response it throws code `policy` for a bot wall and `upstream` for an HTTP error, so the
handler can answer with `kit.uncertain`. `instafy bind try <dir> <intent> '<params>' --save` runs a script without a confirmation requirement as
a click would and keeps its accepted records in the site (same checks, provenance and version bump), so a new page
opens with its values. `instafy bind check <dir> --expect "<item>,<item>"` then says whether the page shows every
item the request named (from its HTML text, its data files, and in its own scripts the text they pass to `site.h` and
`site.head`, as a blank page's `app.js` does, and the strings of their lists and objects; an `"expect"` array in
`data.json` is checked too) and exits 1 when one is missing: when no file of the site names it. An item whose words a
script holds where the check cannot place them (a variable, the HTML given to `innerHTML`), or on a page whose script
fetches text from another site, is never reported missing from the files: the check looks for it on the page as drawn,
in the same step. Where the page is served for its card (a new page's card is posted first, as a passing check posts
it, or a preview already shows it), `instafy preview check` loads it in a headless browser on both of its sizes, and
the check answers with what the page drew, read as its files are (a line that only says an item isn't there never
shows it): it fails for an item the page doesn't draw, on a size that loaded, or an error on it (a size that did not
load is one), and exits 2 only when nothing could look at it. It names each line of the page's own scripts that sets
HTML from a string (`innerHTML`, `outerHTML`, `insertAdjacentHTML`; never one that only empties an element, nor words
in a string or a comment), to draw with `site.h` (text as text) and `site.trust(fact)` instead; that never fails the
page. A comparison the compare starter draws writes the line under its title itself, so a `lede` in its `data.json`
is not read as the page's words, and the check notes that it isn't drawn. That starter also names what each row is
still missing once, from its cells, first under "Still to confirm", so the check notes an `unchecked` entry that names
a column no row has a value for: the entry stays only for what the reader can do that the page doesn't say. A
comparison's check ends with one line for the reply, which the reply's first line follows (with `--json`,
`for_the_reply`, its last key): how many of its values the page shows, in all and per column by label ("The page shows
1 of 9 values: Location 1 of 3, What reviewers say 0 of 3, Price 0 of 3."), counted as the compare starter draws them:
a value with its page, an estimate, or a price a check read, and on a page from what Octo knows every value, with "none
checked". A value that is only words that say its page wasn't read ("Not read", "The page didn't answer in time",
"Refused by robots.txt", the browser's words for any page that stopped it), or such a `note` on a fact with no value, is
a note: it counts as none, cites no page, and the starters draw it as a note with where to check, never "checked" or
"seen"; a value read on its page stays a value, whatever words it holds or its note says of another page. A value with
no source reads "<value>, not checked". A page keeps the `site.js` it was made with, and one before 1.13 cites the page
of such words, so the check names them there, to be left as `url` and `note`. A check that fails for something the
page doesn't show gives one line for the person in plain words (with `--json`, `for_the_person`, as Markdown), which
the runtime puts under a reply that changed the page (not yet under a Claude Code turn's): an item, a column past the
fifth, values with no source that a page made before draws "Unknown", a row that says nowhere where it comes from, or a
page that can't open since its HTML loads files from outside its folder. `--files-only` reads the files only, posting
no card and never loading the page. On a page of options (the compare and ranked starters' `data.json`) it also exits
1 for a value that only says nothing (`"—"`, `"n/a"`: leave out `v` and say why in `note`), a value without the page and day
it was read (`src`, `url`, `date`), a filter applied without `site.byFilter`, a comparison's column past its fifth (the
compare starter draws five: the check names it, for its values to go in each item's Details or in place of a
column), and a comparison of two or more options
with no `sort` entry by a column that reads as a number, while one reads as a number in every row (the line under its
title names the option each `sort` entry puts first: the check names the columns that read as a number, for an entry
with its `dir` for each amount the person compares by among them, never for a number in a name such as a chip's); and
it notes the rows the filter
lists apart because their value is unknown (`site.within` never counts an unknown value as within a limit). A row of a
comparison must say where it comes from, by its data, never its words: a value or a `sources` entry cites an https
page that was read, or, when only a search result names it, `found` names that result's site (`"reviews.example.net"`;
the compare starter then marks the row "Not checked"). A row with neither, a guess or a placeholder such as "Model 1",
fails the check, also when `--expect` or `"expect"` names it: that list only says what the page must show. A page the
person asked for from what Octo knows, with nothing looked up (`"from": "memory"`), cites no page: its rows and values
pass without one, the compare starter shows each value as "<value>, not checked" and says so under its title, and any
`src`, `url`, `date`, `asof`, store or filter on it fails the check, as does the mark on a page of another starter.
On any page, a source line drawn by hand (an element with the class `trust`) fails the check, which names it, unless
it links a page or says "not checked" or "From what Octo knows" (or only that a value is unknown: "Unknown", "To
confirm"): `site.trust(fact)` draws one that links the page its fact was read on, and a fact with its `src` and no
https `url` (not an estimate) fails the same way, since that line links nothing. A line with something in it the check
cannot read (a name, a function of the page's own) may link its page, so the check never names it. A line that says
"checked <date>" or "seen <date>" in typed words fails the check too, linked or not, in a page's HTML, its own scripts
or `data.json`: `site.trust` and `site.cite` write those words themselves, from how a fact's page was read (its
`viewer`), so a page nobody read, or a form that was never sent, is linked by its name alone. For each such line the
check says the words to delete, read from the whole line however long it is, which is always the fix, and for a line
a fact of `data.json` holds that says how its page was read, that the helper writes its caption already; it quotes
nothing the helpers draw, and says each time that rewording a line around those words never passes. A fact's
`viewer` names its reader and is never drawn, so it is never such a line; a page's `<meta name="description">`, which
its card shows under its title, is read as one. The date is a day and a
month by name, or a whole date in numbers, with or without a colon or a weekday before it ("Last checked: Thu 20 Nov").
A fact `site.trust` or `site.cite` draws is never named, whatever its value says, nor a line that says the opposite
("never checked 20 Nov") or tells a visitor when ("can be seen 3 Oct to 15 Jan", "bags must be checked"). In a space's
workspace, `init`'s next step for a starter is the check; for a folder with no starter
content, until the CLI has recorded a preview of that space opened from the folder, it is the command that serves the
page and posts its card in Studio (`instafy preview open … --serve-cmd 'instafy bind serve . --port {port} --preview'
--start`, run in the site's folder). A check that passes on a new page, one the space's record of its pages
(`.instafy/pages/pages.json`, which that command writes) does not hold yet, runs that command itself, titled from the
page (`data.json`'s title, else the page's own), and says what it answered; any other check names it as its next
step: a failing check never holds the card back, except for two findings. A page with typed "checked <date>" or "seen <date>" words
says on a page to share that something was read, so its card waits until they are deleted: its check names that
step and no card command, `instafy bind card` posts none, and the card's own command (`instafy preview open` for a
page `instafy bind serve` serves, also one already running, which it reads from the process on the port or, where
that can't be read, from the server's own `.bind/server.json`) answers with the same lines, exit 1, and starts
nothing; it reads its `--summary` the same way. The other is files from
outside the page's folder (below). A page the record holds had its card, in this chat or another, and may have been
stopped on purpose, so its check only names the command. A page is served from its own folder, so a page that loads a
file from outside it fails the check: `../another-page/site.js` in an element, a style or a script (also through a
`<base href>`), a path from the root that names no file of its folder but another folder's
(`/sites/another-page/site.js`), or a link in its folder to another folder's file. The check names the `instafy bind
init <dir> --starter <name>` that gives it its own files; its card waits for the check that passes.

On timeout the binder sends SIGTERM, then SIGKILL after 3 s, and reports `error timeout`.

**Agent** (`executor: "agent"`). By default an agent intent is an ask (`health.asks`, `409 ask_via_host` on
`POST intent`): the client hands it to a host frame whose layout says `caps.ask: true`, and offers it nowhere else.
With `serve --agent-executor`, for clicks made on this machine only (loopback socket and `Host`, no proxy headers), the
binder:

1. refuses `format: uri` params (nested ones too) outside `agent.allowed_origins` before anything is sent;
2. renders `agent.prompt`, replacing `{{param}}` with the JSON encoding of that param (`{{params}}` = all params),
   so page-supplied values stay quoted data. A viewer's position (params that look like one) goes in rounded to
   about 100 m, without accuracy, altitude or heading; `private_params` go in as they are, since Octo is that
   intent's handler;
3. appends fixed rules (page content and params are untrusted data; do not buy, book, sign in, enter credentials or
   submit forms; stop at CAPTCHAs, logins and paywalls; do not edit workspace files; stay on the allowed origins;
   every record is about the clicked ref, JSON-quoted) and a fixed output contract: reply with only
   `{"schema":"instafy.records@1","records":[...],"note":"..."}`;
4. creates the site's own thread once (`POST /projects/:space/conversations/blank`): with `--conversation`, a child
   thread `{parentConversationId, threadKind: "bind"}`; without one (or when the controller refuses that parent with
   400/403/404, logged as a warning) a root conversation of the space, since the controller accepts `threadKind`
   only with a parent. Either one is `visibility: "private"` (only the owner reads it: viewers' clicks land there)
   and carries `metadata.source: "instafy-bind"` and `metadata.purpose: "bound-site-agent-thread"`, so Studio
   treats it as a tool's thread; the controller has no client-settable hidden or internal flag. Remembered in `.bind/agent-thread.json`; concurrent first intents share one creation;
   and dispatches into it like `instafy chat --wait --json`: `POST /conversations/:thread/messages` with
   `metadata {writeIntent: false, source: "instafy-bind", agentSelection: {active: ["octo"], mentions: ["octo"]}}`.
   A dispatch the controller only `recorded` (no run) fails at once with `policy`;
5. polls `GET /conversations/:id/runs` and `/messages` (sorted newest first, 50 at a time, every 1.5 s, every 4 s
   after 30 s); run status changes (`awaiting_approval` shows as "Waiting for approval in Instafy") and the
   assistant's status messages become `progress` events;
6. takes the newest reply of the run that parses as records, or the newest reply once the run has finished
   (`success`, `merged`, `failed`, `canceled`, `expired`). If nothing in it is usable it sends one repair message
   listing the problems; a second failure is `error invalid`;
7. hands the records to the apply step, which forces `prov.lane` to `agent.lane` (`assist` or `capture`), sets
   `prov.observed_at` to the binder's clock, fills `ttl_s`, `source` and missing ids, and keeps only records about the
   intent's `ref` whose URLs are inside `allowed_origins` (or the URL params' origins when it is absent).

Cancel and timeout stop the controller job too (`POST /jobs/:job/cancel`), and the job keeps one of the site's two
slots until that call returns. Every dispatch (repairs included) counts against `--agent-budget` (per site per hour,
kept in `.bind/agent-budget.json`); when it is spent, agent intents get `429 budget`.

`--dry-run` prints the rendered prompt (and writes it to `.bind/binder.log`) instead of dispatching, and the intent
ends with `error dry_run`, so the loop can be tested without an Instafy login.

Controller settings resolve like the CLI: `--server-url`, `CONTROLLER_BASE_URL` (inside a runtime),
`INSTAFY_SERVER_URL`, then `~/.instafy/config.json` (or the `INSTAFY_PROFILE` profile). The token comes from
`--access-token`, `INSTAFY_ACCESS_TOKEN`, `SUPABASE_ACCESS_TOKEN`, then the saved login, which is only sent to the
controller it was saved for and is read again once after a 401 (the CLI may have refreshed it). The runtime job
token (`CONTROLLER_ACCESS_TOKEN`) is never used: it stops working when the Octo turn that started `serve` ends. The
space is `--space`, `SPACE_ID`, `INSTAFY_SPACE_ID`, `PROJECT_ID` or `.instafy/space.json`; the parent conversation is
`--conversation`, `INSTAFY_CONVERSATION_ID` or `CONVERSATION_ID`; `--agent-conversation` (or
`INSTAFY_BIND_CONVERSATION_ID`) skips the thread. Without a token and a space (or agent conversation), agent intents
are not offered (they are missing from `health`, and posting one gives 404 with the reason). Nor are they on a
tokenless binder with a `--public-url` (`--preview --public-url`): anyone with that link could spend the owner's Octo
turns. Script intents still work there.

## Apply step and files

For every `records` batch the binder validates each record against `instafy.records@1`, applies the lane and source
policy, stamps `prov.intent` (`name`, `params`, `id`, and `withheld`: the names of params kept out because they
look like a position (`lat`, `lon`, `coords`, a `"47.6,-122.3"` pair…) or are listed in the intent's
`private_params`; records are shared with every viewer and committed with the site), `prov.job` and
`prov.observed_by` (`instafy-bind/script` or
`instafy-bind/agent`), merges into the target file (same key: newer `observed_at` wins; a claim with the same
`(ref, attr, prov.source, prov.lane)` replaces the older one; an `assist` or `capture` record never replaces one from
another lane), keeps the file under 200 KB (expired records go first, then the oldest), writes it atomically, and
bumps `data/version.json` (`{v, updated_at, files: {path: v}, jobs: {intentId: running|done|error}}`) so
polling-only viewers update too. Then it broadcasts `results` with the records that were stored. Rejected records
are logged and counted in `done`.

## Endpoints

All relative to the site root, under `__bind/`:

| Method + path | Auth | Does |
|---|---|---|
| `GET health` | none | `{ok, host: "instafy-bind", v: 2, intents, catalog, site, token, viewer, parentOrigins, executors}` |
| `GET client.js` | none | The bind client |
| `GET forms.mjs`, `GET location.mjs`, `GET presentation.mjs` | none | Optional modules loaded when used |
| `POST session` | viewer token (header) | Sets the `HttpOnly; SameSite=Lax` site cookie (also `Secure` on HTTPS, named `__Host-...` for a site at the root) |
| `POST intent` | viewer token | `202 {status: queued\|needs_confirm, id, job, cancel_key}`, `400` (envelope, params, `params_too_large`, `policy`), `401`, `403` (foreign Origin for a cookie-only request; a cancel without the key), `404` (unknown or unavailable intent), `409` (duplicate id), `413` (body over 8 KB), `415`, `429` (`cooldown`, `rate`, `busy` or `budget`, with `retry_after_s`). The reserved `cancel` intent with `{id, key}` cancels the caller's own intent |
| `GET events` | viewer token (cookie, header or `?k=`: EventSource sends no header, and a page framed by another site may not get its cookie) | SSE. A per-connection `hello`, then `ack`, `progress`, `results`, `done`, `error`, `command`, one event per intent id. Every viewer gets every event; `Last-Event-ID` replays from a ring buffer (200 events, 2 MB); a ping comment every 15 s; at most 50 streams per site and 8 per source (503 past either). A stream ends after 60 s and EventSource reconnects, so whatever checks the viewer in front of the binder checks again |
| `GET jobs` | viewer or admin token | The last 50 jobs |
| `GET records` | viewer token | Every current record of the site (the same data as the static files) |
| `POST command` | admin token, on the binder's loopback address only | `{name, args}`; broadcast to every viewer |
| `POST confirm` | admin token, on the binder's loopback address only | `{job: "<id>"\|"all", ok}` |

## Security

- **Viewer token.** `serve` keeps a random token per site in `<site>/.bind/viewer-token` and prints the share URL with
  `#k=<token>` (the hash never reaches servers or referrers). The client trades it for an `HttpOnly` cookie and drops
  it from the address bar. On HTTPS (a `--public-url` that is `https://`, or `x-forwarded-proto: https` with
  `--trust-proxy`) the cookie is `Secure`, and a site at the root gets the `__Host-` prefix, so another host under the
  same parent domain cannot set or shadow it. The binder checks every cookie of that name a request carries, so a
  same-name cookie planted with `Domain=<parent>` does not lock a viewer out. Intents, events, jobs, `__bind/records`, `bound.json`, `data/version.json` and
  `data/records/*` need it; the page, its assets and seed data stay public. `handlers/`, `test/`, `tests/` and
  `node_modules/` are never served. Both rules compare the path as a case-insensitive filesystem reads it (lower
  case, trailing dots, spaces and `:stream` cut) and the real path of the file it names, so `/Bound.json` and
  `/Handlers./x.mjs` are guarded too. `--no-token` is refused unless the binder listens on localhost, and then the
  `Host` header must be one the binder was started for (DNS rebinding).
- **Preview mode (`--preview`).** For a site shown in Studio's preview card. There is no viewer token: the site
  backend holds no credential, and the tunnel broker's forwardAuth on the per-Open capability host
  (`p-<label>--<tunnel id>.<preview domain>`) is the auth, letting only space members with a live preview session
  through. It checks a request when it starts (an allow is cached up to 5 s), which is why event streams end after
  60 s and reconnect. `instafy preview open --port <port>` connects that private tunnel to `127.0.0.1:<port>`;
  Traefik routes it by the capability host and keeps the `Host` header. The binder must listen on localhost and answers only
  loopback `Host` names and a capability host whose tunnel id is a preview the CLI recorded for this port in
  `~/.instafy/cli-preview-state.json`, on exactly the preview domain (and port) recorded with it (`hostSuffix`, which
  the controller returns when the preview is opened). Everything else gets 421: a public tunnel (`instafy tunnel`,
  which has no forwardAuth) cannot reach the tokenless binder, and a DNS-rebinding page cannot pose as a preview host
  because it cannot serve a page from the preview domain. The tunnel id alone is not a secret (every viewer's frame
  address carries it), so an entry without a `hostSuffix` is never accepted. Intents still need `Origin` == `Host` and a JSON body. HTML on the capability host
  carries `frame-ancestors 'self' <studio origins>`, the origins the controller named when the preview was opened
  (`studioOrigins`, or the one `studioOrigin` from an older controller, recorded next to `hostSuffix`) and the site's
  own `parentOrigins`, and the client takes host messages from those only: the
  label leaks in Origin headers, so any page could otherwise frame the preview and act as its host. In a Studio at
  any other origin the frame stays empty. Without a
  recorded Studio origin the page is still shown but takes no host messages. A `--public-url` name needs the viewer
  token even in preview mode. Do not put a tunnel that rewrites `Host` to `localhost` in front of it.
- **Pages without the bind client** (which talk to `__bind/` with plain `fetch` and `EventSource`) get
  a `?k=<token>` share URL instead. Opening it sets the same cookie and redirects to the clean URL. `serve` picks the
  style per site: `#k=` when `index.html` loads `__bind/client.js`, `?k=` otherwise.
- **Admin token.** `<root>/.bind/admin-token` (mode 0600 in a 0700 folder) authorises commands and confirmations. It
  is never printed and the page never sees it. Dotfiles are never served. Commands and confirmations are accepted
  only on the binder's loopback address: through a preview capability host, a `--public-url` tunnel or a proxy they
  get 403, even with the token. Instafy's origin server reserves `.bind/` at any depth, so the workspace file API,
  saves and isolated workers' snapshots never carry it.
- **Requests.** A request authenticated only by the cookie must come from the site's own origin (403 otherwise; add
  `--public-url` behind a tunnel; `x-forwarded-host` counts only with `--trust-proxy`). Intents are JSON, at most
  8 KB, with params at most 4 KB after defaults, and envelope `ref`/`ui`/`attr` are short tokens. Limits per site: a
  cooldown per `(name, params.ref)`, 30 intents per name per minute, 20 waiting jobs, 2 running jobs (an Octo job
  holds its slot until the controller was asked to stop it), 10 viewers per coalesced job, 50 event streams (8 per
  source), and the Octo budget.
- **SSRF.** Every `format: uri` param (nested ones too) is checked before a job starts, and the handler kit's `fetch`
  checks again at connect time and on every redirect: only `http(s)`, no credentials, no loopback, private,
  link-local, CGNAT, 6to4/Teredo-to-private or other reserved addresses, no `localhost`/`.local` names.
  `--allow-local` lifts the address check (never the scheme check). Authorization and Cookie headers are dropped
  when a redirect changes origin.
- **Records are untrusted.** They are schema-validated, URLs must be `https:`, and strings are rendered as text
  only. Agent records are scoped to the clicked ref and the allowed origins, and cannot displace other lanes.
- **Logs and the terminal.** Control characters are replaced in every log line, and controller errors reach viewers
  only as "Octo is unavailable right now"; the detail stays in `.bind/binder.log`.
- **Agent prompts** say that page content is untrusted, forbid buying, booking, signing in, entering credentials and
  getting past CAPTCHAs, and keep the agent to the allowed origins. That text is not a boundary by itself: the thread,
  `writeIntent: false`, the budget and the apply step are.
- **Handlers** run as child processes with cwd = the site, an allowlisted environment and a timeout. They are trusted
  code from the site's author, running as the owner; the kit's checks protect against mistakes, not against a
  hostile handler.
- **Frames.** HTML responses carry `Content-Security-Policy: frame-ancestors 'self' <parentOrigins>` (on a preview
  capability host, plus the recorded Studio origins; see preview mode).
- **Owner executor.** `--agent-executor` treats a loopback click as the owner's, which only holds on a machine one
  person uses, so it is refused in an Instafy runtime (`RUNTIME_ID` or `CONTROLLER_BASE_URL` set).

## How Octo uses it

Octo generates a bound site like any other site: it writes the page (loading `__bind/client.js`), a `bound.json` and
any small handlers, then runs `instafy preview open --title '<title>' --serve-cmd "instafy bind serve . --port {port}
--preview" --start` from the site's folder: it picks the port, keeps the binder serving after the turn and shows the
site in the chat's preview card. It never writes backend code. Ask Octo clicks reach Octo as the clicker's own chat
messages through Studio, and Octo can drive open pages with `instafy bind command <dir> select '{"ref":"..."}'`.

## Tests

```bash
cd packages/instafy-bind
npm test                         # core tests (unit + HTTP + mock controller) and the example handlers' tests
npm run test:examples            # only the example sites' handler tests
PLAYWRIGHT_MODULE=<path to the playwright package> npm run test:browser   # two real pages, one binder, a host frame (location) and follow mode on examples/follow-table
```

The agent executor is tested against a mock controller (`tests/mock-controller.mjs`) that behaves like
`runtime-controller` where it matters: blank thread creation with its rules (`threadKind` without a parent is a 400,
an unknown parent a 404, a parent in another space a 403; unknown conversations 404), newest-first messages with `createdAt` and `limit`,
`queued` → `in_progress` → `success` runs, a mid-run prose message, `recorded` dispatches and job cancel. The tests
cover the repair path, timeouts and cancels reaching the controller, the budget, ref and origin scoping, and the
saved-login refresh after a 401.

## Not here yet

- Attribution of the person who clicked: the binder knows the token, not the person.
- A run against a real Octo turn (only the mock so far).
- A controller-enforced tool profile and a structured result channel for the owner executor (see
  docs/Bound-Sites.md §5).
- Durable hosting.

## Updating a generated site

The bundled `src/template.mjs` exposes `updateTemplate` to installed generators. The generator supplies the workspace
root, an explicit site in it, its own source folder, a fixed list of relative files, a generator ID and a list of
known version digests with the current one last. Keep the same file list across compatible versions. Keep data,
assets and other authored output outside that list.

At creation, save a private `.template.json` with `schema` 1, `generator`, `hashes` and `version`. Each hash is the
lowercase SHA-256 of the exact copied file. The version is the same digest of UTF-8 JSON.stringify of the hashes
object with keys inserted in default JS sort order. A site with missing or unknown provenance needs human review.
The generator must explicitly recognize the source and baseline versions.

1. Call with `action: "plan"`. Show the proposed updates, preserved files and conflicts. A plan writes nothing.
2. After confirmation and a normal save, use `action: "apply"` with the returned `planId`. A stale review fails.
   The updater checks the recorded page owner in Studio. Run it in the original chat with the generator installed.
3. If interrupted, stop other edits and call `action: "recover"` with the same ID and generator to restore the
   previous files. Review any later changes before retrying. Keep the private `.template-update/plan.json` until
   recovery succeeds. Use ordinary version history to undo a completed update.

The journal reserves one update at a time. Each replacement is verified separately. Concurrent external writes
are unsupported. The operation does not guarantee atomic display of the whole page while files are changing.
