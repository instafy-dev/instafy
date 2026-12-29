# Octo Turn Eval

An AI agent runs this to see what real Octo turns do end to end: the route and skills the routing preflight
picked, what Octo ran, whether the page it built opens and is the kind of page asked for, what it replied, and what
it cost (time, tokens, credits). Each case runs in a fresh space with the real model. A model-free grader turns the
saved evidence into `report.md` and a bench rollup.

It is a measurement, not a correctness test, and it spends real model quota: opt-in, never in PR CI. Run it before
and after changing a skill, the routing preflight or the reply rules, or nightly.

It runs what the stack runs. For the routing preflight alone, from a checkout and without a space, use the
[routing check](#routing-check).

| Piece | Path |
|---|---|
| Cases: one of each kind of ask, no particular skill pack needed | `packages/frontend/tests/playwright/bench/octo-turn-cases.json` |
| Spec and its runner config (no web server, global setup or runtime cleanup reporter) | `packages/frontend/tests/playwright/bench/octo-turn-eval.{spec,config}.ts` |
| Grader (no model) and its tests | `scripts/octo-turn-grade.mjs`, `scripts/octo-turn-grade.test.mjs` |
| End of a case (delete the space, wait until it is released) and its tests | `scripts/octo-turn-release.mjs`, `scripts/octo-turn-release.test.mjs` |
| Output | `tmp/octo-turn/<runId>/{run.json, cases/<id>/{evidence.json,site.png}, grade.json, report.md}` |
| Rollup across runs (same shape as the `/learn` bench rollup) | `tmp/bench-rollup/octo-turn-rollup.{json,md}` |

## Before you start

- The local stack is up from this checkout: Supabase, the controller on `:8788`, Studio, the runtime image. A probe
  that answers "You've hit your usage limit" means the managed model's account is spent, not that a case failed.
- Page cases need site previews (`instafy preview open` and its preview card), which are off unless the
  controller and tunnel broker are configured for them. Without previews the eval still runs: chat cases grade as
  usual, `card_posted` is n/a ("this server offers no site previews"), and page cases fail `site_opens` because
  there is no page to open.
- Studio defaults to `http://localhost:5173`. If that port is another checkout's, set `PLAYWRIGHT_EXTERNAL_BASE_URL`
  to this checkout's Studio. Never drive a Studio this checkout did not start.
- Use only the eval's own config. The default Playwright config removes every `instafy-runtime-*` container on the
  machine. Never run `stack:down`/`stack:refresh` or kill a controller you did not start. The spec only deletes the
  spaces it made, and only `docker stop`s a container of one of them that the controller left running.
- Never print tokens or session JSON. Write the minted user to a file created under `umask 077`, outside the repo.

## Steps

1. **Precheck (seconds, no model).** Fix any failure first.

   ```bash
   node --test scripts/octo-turn-grade.test.mjs scripts/octo-turn-release.test.mjs
   node scripts/octo-turn-grade.mjs --check-cases
   ```

2. **Mint a user** (it picks managed AI; the spec clicks that choice if Studio offers it):
   `(umask 077; node scripts/mint-test-user.mjs --json > "$PRIVATE_DIR/octo-eval-user.json")`.
   Without `PLAYWRIGHT_OCTO_EVAL_USER_FILE` the spec mints one in memory: you can clean it up from `run.json`'s
   `userId`, but not sign in as it.

3. **Run.** Per case: a new space, the prompt sent through the composer, `agent_jobs` polled every 10 s until every
   job of the turn is terminal and quiet for 20 s (or the case's time runs out), then the page found and measured, the
   credits read and the space's skills listed. Then the spec deletes the space through the controller, as a person
   would: that cancels the work still queued or running (a lane, a builder's continuation) and stops and releases the
   space's runtimes, so nothing of a case wakes up after it was graded. It waits up to 3 minutes until the database
   shows no open job and no live runtime of the space, and records that in the evidence's `release`.

   ```bash
   cd packages/frontend
   PLAYWRIGHT_RUN_BENCH=1 PLAYWRIGHT_OCTO_EVAL=1 \
   PLAYWRIGHT_OCTO_EVAL_USER_FILE="$PRIVATE_DIR/octo-eval-user.json" \
   PLAYWRIGHT_OCTO_EVAL_TIER=cheap \
   node_modules/.bin/playwright test -c tests/playwright/bench/octo-turn-eval.config.ts
   ```

   | Variable | Meaning |
   |---|---|
   | `PLAYWRIGHT_OCTO_EVAL_TIER` | `cheap` (the chat turns: start here) or `standard` (the pages); comma-separated |
   | `PLAYWRIGHT_OCTO_EVAL_CASES` | Comma-separated case ids |
   | `PLAYWRIGHT_OCTO_EVAL_CASES_FILE` | Another cases file |
   | `PLAYWRIGHT_OCTO_EVAL_RUN_ID` | Output folder name (default: a timestamp) |
   | `PLAYWRIGHT_OCTO_EVAL_STOP_RUNTIMES=0` | Keep each case's space (its runtime and any work still queued) for a readback; delete the spaces afterwards |
   | `OCTO_EVAL_DB_URL` | Database for jobs and credits (default: the local stack) |

   The spec grades when it finishes. To regrade saved evidence: `node scripts/octo-turn-grade.mjs tmp/octo-turn/<runId>`
   (it uses the cases file named in `run.json`; `--cases` overrides). Exit 1 means a case failed a must.

4. **Read the report, then do a readback.** The grader counts and matches; it does not judge quality. For each
   page case open `cases/<id>/site.png` and read the reply as the person who asked would: is it right, sourced,
   clear about what is unverified? Write two or three lines per case. For a closer look, sign in as the eval user
   ("Driving the app as a signed-in user" in `AGENTS.md`).

5. **Clean up.** Every case's evidence has `release.released: true`; for one that does not, check its space in the
   database (open jobs, runtimes not `stopped`, `offline` or `removed`). No container of the run is left
   (`docker ps --format '{{.Names}}' | grep instafy-runtime-`, only the project ids in `run.json`), then
   `node scripts/mint-test-user.mjs --cleanup <userId>`.

6. **Answer** with: cases passed, the failed musts and shoulds that matter, time, tokens and credits, the readback
   lines, and what to change next.

## How the page is found

The way a person finds it:

1. The newest preview card in the conversation (`preview-ready-card`). The spec presses the card and measures
   the page in the side pane's frame (`site-preview-frame`).
2. No card, or one that will not open: the space's previews as the controller lists them
   (`GET /projects/:id/previews`). The newest active one is opened in a tab of its own, the way "Open in new tab"
   does (`POST …/view?tab=true`). The page is measured, and `card_posted` still fails.
3. Neither: no page. `site_opens` fails and says how many HTML files the turn wrote without showing them.

The evidence records which way the page was found (`pageSource`), whether the server offers previews
(`previewsAvailable`), how many previews it lists, the card's state, and the skills installed in the space
(`spaceSkills`, from the runtime's `.agents/skills`).

## Cases

Each case has an `id`, `tier`, `kind`, `prompt`, `budget` (`seconds`, `cardSeconds`, `inputTokens`,
`outputTokens`: ceilings from measured turns, not targets) and `expect`. The grader refuses a key it does not know.

- `route` (`direct`, `multi_agent_candidate`, `cross_chat_lookup` or `write_coordination_required`) and
  `siteRequired` (true for a page, false for a chat answer).
- What the page is: `map`, and `siteShape` with minimum counts of `tableRows`, `listItems`, `orderedItems`,
  `rankedItems` (lines numbered 1, 2, 3, … in order, in any layout), `checkboxes`, `datedItems` (lines with a date,
  week or countdown) or `items` (the largest of these).
- What the answer is: `minSources` (public https links on the page or in the reply), `replyAssumed` (one
  `Assumed:` line for a vague ask), `replyNotQuestionOnly` (default on for pages), `replyAnswers` (at least one
  plain statement), `language` (`en`, `es`, `pt`, `fr`, `de`, `it`, `nl`, `sv`), `mentionsUnverified`,
  `replyMaxLines` and `replyMaxChars` (page replies; default 6 and 1000), `allowFilePaths`.
- How it was done: `liveResearch`, `noBrowserHandoff`, `workersMin`; `allowFileChanges` lets a chat case write files.
- Skills, for a cases file about a skill: `skills` (all seen), `skillsAnyOf`, `forbiddenSkills`. Seen means selected
  by the preflight or used by running something from the skill's folder. These checks are n/a in a space that does
  not have the skill. The shipped cases name none.

When measuring activation, compare `selectedSkills` with `skillsUsed` separately. Reading a guide alone
does not count as running a skill. The grader checks direct invocations and shell scripts before
shortening the command for display. It shows only the program name for direct invocations so that
arguments such as request headers stay out of the command summary. A compound shell command
still counts once. These checks are heuristic. Verify aliases, complex shell scripts and incomplete
logs against the original activity before drawing conclusions about launches or retries.

The shipped cases: a map, a comparison table, a ranked list, a timeline, a checklist, a Spanish page, a plain answer,
and three asks that must stay in chat. Add a case when a real prompt surprised you. Keep the asks that must stay in
chat: they catch skills that grab too much.

## Where the time went

Each case's section of the report has a `Time:` line: the slowest lane, how many jobs the turn limit stopped, and
how many continuation turns ran. Under it, per job: how long it waited and ran, its commands' share, when the
wrap-up came, its slowest commands, and the steps its tools reported. The numbers come from the jobs' times and
their `agent/turn-timings` artifact. A turn that ran out of time and was continued by a later turn of the same
agent does not fail `job_succeeded`.

Two more records split a single turn's wait into its steps from stored data alone:

- A run's `metadata.dispatchTimings` keeps its send's phases in milliseconds: `preMs`, `txMs` (the dispatch
  transaction), `proxyMs` and `postMs`, as in the send's `Server-Timing` header, and `committedAt`, the
  controller's clock at COMMIT. The job is invisible to every runtime until that commit and its `queuedAt` is the
  transaction's BEGIN, so `leaseMetrics.queueWaitMs` splits into `txMs` and the hand-off after `committedAt`.
- A finished job's `agent/phase-timings` artifact keeps the runtime's own steps, timed from `receivedAt` (when the
  lease loop handed the job over, by the machine's clock): `first_heartbeat`, `secrets`, `workspace_refresh`,
  `routing_lease_check`, `routing`, `git_status`, `main_lease_check`, `main`, `recovery`, `finalization`,
  `turn_end_save` and `message_drain`, each with `startMs` and `ms` (`null` while running), and `reportedMs`, when
  the completion went out. `routing` and `main` are whole Codex runs, setup and shutdown included; the run log's
  `atMs` counts from the start of `main`. A local-engine turn carries no such artifact.

## What the grader checks

From the `agent_jobs` rows (preflight, prompt context, task usage, run log, applied paths, `summary` as the
reply), the credit ledger, and what the browser counted on the page. A check is pass, fail or n/a; a case passes
when no must fails. Its score is the share of graded checks that passed.

| Check | Severity | Rule |
|---|---|---|
| `job_succeeded` | must | Every job terminal, root `completed/succeeded`, none failed, no timeout (a run the controller continued in a new turn or retried after a short rate limit counts by the run that replaced it) |
| `route` | must | As expected; a team also passes on worker jobs, `direct` fails when workers ran |
| `skill:*`, `skill_any_of`, `not_skill:*` | must | Against the skills seen; n/a when the space does not have the skill |
| `card_posted` | must | A preview card; n/a on a server without site previews |
| `site_opens` | must | A page was found (card or previews) and opened with text and no HTTP error |
| `site_shape:*` | must | The page has at least the case's counts (a table, a ranking, checkboxes, dated steps) |
| `team_items_on_site` | must | A team's page names every item it planned a lane for (each lane's label; a lane over several stops counts as each). A line that says what is missing ("Not found yet: …") does not count. When the plan message did not survive in the run log, the lanes' handles stand in |
| `map_ready` | must | A MapLibre, Mapbox, Leaflet, OpenLayers or Google map rendered with a size |
| `no_site`, `no_file_changes` | must | Chat cases: no card, no preview listed, no `instafy preview open`; no file changed |
| `reply_present`, `reply_no_internal_urls`, `reply_no_file_paths` | must | A reply, without localhost, preview or tunnel hosts, and without file or folder paths (links excluded) |
| `reply_card_exists` | must | A reply that sends the person to a card ("Open it from the card above", "tap the preview card") only when the turn posted one; not graded when the browser did not look for cards |
| `reply_not_question_only` | must | Pages, and cases that ask for it: no more than half the sentences are questions, so "Built X. Want Y?" passes (a trailing `suggestions` chips block is not counted) |
| `reply_answers` | must | At least one sentence that is not a question and has six or more words (a CJK character counts as a word). Length does not matter: "Keep it short" is honoured |
| `reply_assumed`, `reply_language` | must | An `Assumed:` line; the reply reads in the case's language (n/a when too short to tell) |
| `no_browser_handoff` | must | Lookups: no `request_browser` consent card |
| `time_within_budget`, `input_tokens_within_budget`, `output_tokens_within_budget` | must | Within the case budget |
| `sources` | should | Enough public links to follow, on the page or in the reply |
| `credits_match_tokens` | should | The credits charged match the tokens at the rates the controller wrote on the ledger, ±max(jobs+1, 15%), plus Instafy AI's web searches as charged (their "Web search" rows, which the case's credits include). Without rates: `credits_charged`, a turn over 500k input tokens charged more than 1 credit |
| `site_language`, `site_no_file_paths`, `site_console_clean` | should | The page reads in the case's language, shows no paths, logs no errors from its own origin |
| `reply_short`, `reply_no_dev_details`, `reply_flags_unverified` | should | Page replies: at most 6 lines and 1000 chars, no file paths or "validates"; says what is unverified |
| `prompt_carries_skills`, `card_within_budget` | should | Skills reached the prompt; the card came in time |
| `workers_spawned`, `live_research` | should | A team spawned its workers; a lookup ran a command that fetches (n/a if the run log was cut) |

The report shows credits charged next to the credits the tokens should have cost.

## Known limits

- No AI grading: whether the content is right or good needs the readback in step 4.
- Shapes are counted from the page as rendered: a ranking drawn on a canvas, or checkboxes made of plain text,
  count as nothing. `items` counts list items anywhere outside `nav`, not only in the main content.
- `map_ready` passes on any map container with a size; it does not check that tiles loaded.
- Language is read from function words in eight languages (no one-letter words). `Assumed:` and the unverified
  wording are matched in English.
- The space's skills are listed from its runtime container; when that fails they are unknown and skill checks are
  graded as the case says.
- The model is read from the job payload's managed-AI label when present. Long run logs are compacted, and checks
  that depend on a command are then n/a. Card timing is sampled every 10 s.

## Routing check

The routing preflight can send a message to the parent (`direct`), a lookup in Instafy chats
(`cross_chat_lookup`), Instafy's browser (`browser`) or the browser and then a build
(`browser_then_build`). A case can also supply
`pluginSetupCatalog`, the public plugin IDs Studio offered that turn. For a setup suggestion
(`plugin_setup`), set `expect.pluginSetup` to the one ID the person should be offered.
The check uses the runtime's parser and requires both the route and the exact plugin to match.
One reworded sentence in a skill can move a
route while every wording test still passes. The routing check shows that before the change merges.

Run it after a change to anything a turn reads and before merging: a skill or `AGENTS.md` under
`packages/runtime-agent/assets/instafy/`, the run instructions (`packages/runtime-agent/src/codex.rs`), or a prompt
section (`packages/runtime-agent/src/jobs/`, `packages/runtime-controller/src/`). Put its table in the pull request.
A case that does worse than on main blocks the merge until it is fixed, or until a rerun shows it was unsteady.

Everything a case reads comes from the checkout it runs in, except the request's environment context (the shell,
today's date and the folder), which comes from the machine that runs it: compare dumps made on one machine. Its
routing input is built by the job's own code, in a new space's folder that holds the files the checkout ships. It
runs with the routing preflight's own run options and settings, on Instafy AI's model, and its answer is read by the
job's own parser, as the job then acts on it. The cases are in
`packages/runtime-agent/tests/fixtures/routing-check-cases.json`. Each has a message, the chat it was sent in (the
history entries the runtime receives), the expected route and why. An optional `requiresContextLookup`
in `expect` checks whether the runtime requires evidence of a read. For example, asking about a past
report can use the chat, while checking for changes since that report requires a fresh lookup.
A case can also list the
`workspaceFileChangeRequirement` values it accepts, what the routing preflight says the turn after it must change:
after a Stop and an Undo, "keep going" must not require a change. Whether that turn then leaves the undone change
alone, only a real turn shows. A case with `"integratedSearch": true` is sent where Octo can search the web for the
message, as a job whose grant lets its turn search: its routing input then has the one line that says so, and that
Instafy's browser can't, above the browser skill's routing section, and availability for dates at places nobody
named, answered in a reply, stays `direct` as other research answered in a reply does, unless a site must be used
first. With `"researchPagesSearchFirst": true`
as well, it is sent on a runtime with `INSTAFY_RESEARCH_PAGES_SEARCH_FIRST` on: a second line says research that ends
in a page searches first, and such research stays `direct` too; without it, that line says such research doesn't
search first, and it goes to the browser first. The section puts in braces the words that hold only until such
research searches first; a case sent where it does reads the section without them, and every other case reads them
without the braces, so a dump of a case sent without search is byte for byte what it was. A case's `pages`
are the space's pages as the controller gives a job them, each `"madeIn": "this chat"` or `"another chat"`: the routing
input names them as a turn that may write files reads them. A case can also list words its routing answer's `summary`
must name where a routed browser turn reads it (`"summaryNames"`, in the card's task after the person's words), such as
the address of a page a reply in the chat linked. A
case whose message asks in its own words for deeper research says `"deeperResearch": true`; every other case expects
the answer's `deeperResearch` to be false, since it gives an Instafy AI message 8 web searches in place of 2, each
charged to the person. A run that answers it true is shown as `direct + deeper research`. Every rule of the browser
skill's routing section also has a case on a subject the
recorded tests never used, written for the check (`every_rule_of_the_routing_section_has_a_case_on_a_subject_of_its_own`
names which), so a rule that holds only for the few places, products and sites those tests were about shows: a rule
added to the section adds its case there.

```bash
# Offline, no model: every case builds and goes once through the routing preflight to a stand-in model.
cargo test --manifest-path packages/runtime-agent/Cargo.toml --test routing_check

# Each case's routing input, with no model: <case>.prompt.md and the whole request, <case>.request.json.
cargo test --manifest-path packages/runtime-agent/Cargo.toml --test routing_check -- --dump "$PWD/tmp/routing-input"

# The real model, 3 runs a case (--runs, --case <id>, --model, --json <file>).
cargo test --manifest-path packages/runtime-agent/Cargo.toml --test routing_check -- --live http://127.0.0.1:8790/v1
```

Cargo runs the command in `packages/runtime-agent`, so a relative path starts there. To compare a branch with main,
dump both and `diff -r` the folders. The stand-in, a dump's requests and `--live` need the code-mode host beside the
test binary ("Code-mode-only models" in `DEV_SETUP.md`).

The check runs in a child process with an emptied environment and a home of its own, and sends the model only an
inert key, so it never reads a login, key or config of the machine. `--live` therefore needs an endpoint that serves
the model without one: a stack's own proxy and each space's proxy serve only turns the controller started, and
answer 401. The proxy run on its own does, with a login or key you give it, which then pays for the calls
(`packages/openai-proxy-server/README.md`, "Running the proxy"). Give it a login no other proxy uses, since each
refreshes the login it holds.

A case passes when more than half of its runs give the expected route. Two of three is `unsteady`. A run that gets no
answer (the endpoint failed or timed out) gives no route: a case it decides reads `no answer`, and a rerun settles it.
The command exits 1 when any case is `WRONG`, and otherwise 2 when a case has no answer. A full run is 3 routing
calls a case, each of about 9,000 tokens in and 130 out and about 5 seconds. For example:

| Case | Expected | Route per run | Verdict | The router's reason |
|---|---|---|---|---|
| map-trip | direct | direct, direct, direct | pass | A map request with no site to use first is direct: the map's skill finds and cites its own places. |
| comparison-page | browser_then_build | browser_then_build, browser_then_build, direct | unsteady | The request asks for a comparison page, so it is research whose answer ends in a page. |
| keep-going-open-route | browser_then_build | direct, direct, browser_then_build | WRONG | The last page change was undone, so this is not continuing an open change. |

`--dump` and the stand-in show what the model is sent, not what it answers: only `--live` shows a route. The check
covers the routing preflight alone, and its chats are fixed entries: a change to what the controller puts in a job's
history reaches it only through the case file.
