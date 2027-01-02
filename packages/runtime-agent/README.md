# Runtime Agent (Rust)

Rust binary that runs inside the hosted runtime container. Responsibilities:

- Register a runtime (`/runtime/register`) and maintain leases/heartbeats.
  The embedded origin registers through the same HTTP pool with its own
  60-second timeout and current credential. Agent and job verifiers reuse
  that runtime's HTTP pool for public keys. Key requests have no controller
  bearer or controller request deadline. Each verifier caches its own keys.
  When rolling saves are enabled for a job, its pre-turn refresh reuses that
  job's HTTP pool. Each request still supplies its own verified credential.
- Renew that registration proactively: once half of the agent token's remaining
  lifetime has elapsed the agent re-registers with the runtime token minted by the
  previous register call, then swaps to the fresh tokens at the next idle point
  between jobs (an in-flight job is never interrupted). On a hosted machine,
  waiting for a `401` on the lease call would be too late: the stored runtime
  token expires at the same time as the agent token, and re-registration would
  fail forever. A person's own computer can still register with its last runtime
  token for 30 days
  ([how](../../docs/Self-Hosted-Runtime-Security.md#immutable-private-ownership)).
- If a tunnel needs renewal or exits unexpectedly while a job runs, remember the refresh
  request until the lease loop can re-register. In-flight work finishes first.
- After an ordinary batch, allow at least 500 ms between the lease request that returned
  the batch and the next request. The batch's own time counts, so a long turn can pick up
  queued work immediately. Empty polls and lease errors keep their separate backoffs.
- Terminal commands with explicit `writeIntent: false` keep their fresh checkout.
  When the verified controller token has no write capability and there is no
  separate workspace token, the agent skips the write lease and rolling saves.
  This changes no shell permissions or controller policy.
- Execute Codex workflows (headless) for each leased job.
  For prompt context, read conversation cards first. Request project cards
  only when fewer than four distinct matches remain. Both requests use
  the same connection pool within this lookup, with a ten-second timeout
  per request. A failed conversation lookup still allows a project lookup.
- Collect Codex event logs and return artifacts via `/agent/complete`.
- Heartbeat each running job every second: a Stop cancels the job on the controller, and the turn
  learns of it from its next heartbeat. A job whose first heartbeat or secrets request says it is
  no longer leased (a Stop as it was leased) ends there, before its folder is brought up to date,
  its thread restored or its prompt written, and reports nothing. A stopped turn that already changed files sends one end
  report of them via `/agent/stopped`, as does one whose completion the controller refused because
  a Stop reached it while it saved (see [Chat activity](../../docs/Chat-Activity.md#a-stopped-turns-changes)).
- Stop per-job heartbeat and secret-refresh requests when cleanup begins, including requests
  awaiting an HTTP response, so completed jobs cannot block the next lease poll.
- Report resource use with each lease request and job heartbeat. When the runtime can
  read a cgroup CPU counter it records a baseline before registration, so the first
  poll reports usage during startup. Without that counter it refreshes system CPU use
  from the previous reading. Closely spaced requests can report the same value until
  the operating system sampler's next update.

## Current state

- The agent now embeds `codex-core` + `codex-exec` directly. We run conversations in-process, collect streaming events via the JSONL event processor, and surface the final assistant JSON without spawning the CLI.
- Plan / approval flows are unimplemented placeholders and will be wired once Codex events feed into progress reporting.
- Credits are handled by the controller.

Ordinary jobs may use native Codex helpers within the parent job. The collaboration skill
chooses between direct work, available helpers and durable Instafy workers. Native helpers
share the parent workspace, permissions and proxy identity; space team-worker limits do not
set their capacity. Each attempt shuts down registered native threads before returning or retrying.
Unconfirmed cleanup prevents runtime reuse. See [Multi-Agent Evaluation](../../docs/Multi-Agent-Evaluation.md)
for delegation boundaries, usage coverage, deterministic proxy integration tests and the
remaining upstream child-admission cleanup gap.

On structured turns, workspace changes detected during an attempt take precedence over
final inline file snapshots. This uses the same Git-status fingerprints as change receipts;
inline-only generation remains available for unchanged paths. A recovery attempt starts
from a fresh baseline. Ignored files and changes committed entirely inside a tool call
remain outside that change detector.

## Runtime images (base vs webdev)

The canonical `docker/runtime/Dockerfile` defines multiple runtime image targets so we can keep the default image small and opt into heavier toolchains only when needed:

- `runtime` (default / base): minimal Debian image with `runtime-agent` + `rathole`.
- `runtime-webdev`: Playwright image + `runtime-agent` + `rathole` + Node tooling (includes `npm/npx`, enables `corepack` for `pnpm`, and installs `@instafy/cli`).

Both images record the global Node modules directory at build time so startup
can locate Playwright without launching npm. The entrypoint still calls
`npm root -g` if the record is missing, Playwright has moved or the runtime
sets `npm_config_prefix` or `NPM_CONFIG_PREFIX`.

Build locally:
- Base: `pnpm build:image:agent`
- Webdev: `pnpm build:image:agent:webdev`

The Debian base target explicitly refreshes gzip, PCRE2 and SQLite alongside
Chromium and checks committed minimum security versions. Installing only their
dependents can leave vulnerable packages inherited from the pinned base image.
The final image must still pass the publication vulnerability and secret scan;
version-floor checks are not a substitute for scanning.

## GHCR publication

Each protected-main commit is published in two lanes:

- `publish-runtime-agent.yml` is the production release. It builds, scans and
  pushes both targets for `linux/amd64` only, and seals the
  `runtime-agent-release-manifest` artifact with those scanned single-platform
  digests. Every production host is amd64, so arm64 never gates a release.
- `publish-runtime-agent-multiarch.yml` is a best-effort lane that starts once
  the production manifest is sealed. It builds and scans both targets natively
  for `linux/arm64`, re-scans the reused amd64 images, and only then creates
  the multi-arch `<sha>` and `webdev-<sha>` tags and seals the
  `runtime-agent-multiarch-manifest` artifact. The publication coordinator
  runs it at most four times per commit (three retries after the first
  failure). The first dispatch and each retry wait for the coordinator's next
  pass (a push, a Build completion or the six-hourly schedule), so this lane
  can lag the production release by hours, and it skips a commit once main has
  moved on.

Deployments and hosted compose consumers must use an immutable
`ghcr.io/instafy-dev/instafy-runtime-agent@sha256:...` reference from a
workflow summary or a sealed manifest. Tags are conveniences, not release
authority: a run pushes them before it seals, so an attempt that later fails
can leave a tag behind or re-point it. The `<sha>-linux-amd64` and
`webdev-<sha>-linux-amd64` tags exist for every published commit. The
multi-arch `<sha>` and `webdev-<sha>` tags can lag or be missing, and are
backed by a sealed manifest only once the arm64 lane has succeeded for the
commit. On an arm64 host, pin the index digest from the multi-arch manifest.
The `latest` and `webdev` convenience tags move only when someone dispatches
the multi-arch workflow with `update_channel_tags` set; the coordinator never
does, the production release refuses that input, and once the coordinator's
run has sealed a commit a later dispatch for it is refused. Promoting channel
tags from a sealed manifest is a follow-up (see
[Runtime image release lanes](../../docs/Testing.md#runtime-image-release-lanes)).

## Environment knobs

- `CONTROLLER_BASE_URL` — controller root URL (defaults to `http://host.docker.internal:8788`).
- `CONTROLLER_JWKS_URL` — controller JWKS endpoint used to verify controller-issued agent tokens. Defaults to `<CONTROLLER_BASE_URL>/.well-known/jwks.json`.
- `CODEX_DISABLED` — set to `1`/`true` to disable Codex automation (useful for smoke tests that stub job execution).
- `CODEX_MODEL`, `CODEX_MODEL_PROVIDER` — optional overrides for the model slug or provider id used by Codex.
- `CODEX_RUN_TIMEOUT_SECONDS` — optional overall execution budget. Unset or `0` permits ordinary Codex turns to finish without an implicit ten-minute cutoff. A positive value retains a hard wall-clock limit, including tools and waiting; a smaller explicit team deadline still applies. Invalid input logs a warning and uses a 600-second safety fallback. Cancellation, lease loss, bounded native retries and model read inactivity remain enforced. The experimental isolated tool-worker process retains its own explicit 600-second resource budget.
- `CODEX_MODEL_READ_TIMEOUT_SECONDS` — model read inactivity allowance, default 600 seconds. Direct scoped workers use it while waiting for headers and reset it on each body chunk; their connection establishment is bounded to 30 seconds and buffered responses to 64 MiB. Native proxy providers use this allowance when they have no explicit `stream_idle_timeout_ms` setting. This is not a total answer duration. Configure the proxy's `PROXY_MODEL_READ_TIMEOUT_MS` consistently when increasing it. An ordinary turn without a total budget may continue through many healthy requests; operators wanting a spending/time bound should set `CODEX_RUN_TIMEOUT_SECONDS` explicitly.
- `CODEX_RUNTIME_REASONING_EFFORT` — explicit reasoning effort for runtime runs (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, or `ultra`). Choose a value supported by the selected model and proxy. A valid setting takes precedence over job heuristics, including feature jobs and retries. When unset or invalid, the runtime retains the job's effort selection or defaults to `low`. A controller-supplied `CODEX_AGENT_REASONING_EFFORT` override remains authoritative.
- `CODEX_MANAGED_AI_REASONING_EFFORT`: set by the controller in a job's secrets, not by an operator. A chat turn (intent `feature`) that runs on Instafy AI, the managed tier, carries the controller's `MANAGED_AI_CHAT_REASONING_EFFORT` (`medium` by default, none when that is empty or `off`), and the runtime runs it at that effort instead of its own `high`. Shared Browser and Personal Browser turns are chat turns and get the same. A turn on the person's own login or API key never carries it and stays at `high`, and team planning, plan workers and lead checkpoints keep their own effort. An agent's reasoning setting (`CODEX_AGENT_REASONING_EFFORT`) and `CODEX_RUNTIME_REASONING_EFFORT` still take precedence. Only `minimal`, `low`, `medium` and `high` are read.
- `CODEX_PROFILE` — optional profile from the runtime home's `config.toml` used when loading configuration.
- Runtime configuration is loaded from `CODEX_HOME` when explicitly configured, otherwise from the workspace's `.codex` directory. Desktop jobs do not implicitly load the computer owner's Codex configuration, plugins, or MCP connections. Configure runtime integrations in that runtime home.
- `CODEX_SANDBOX_MODE` — choose `read-only`, `workspace-write` (default), or `danger-full-access` when overriding the sandbox.
- `CODEX_LINUX_SANDBOX_EXE` — optional path to the hardened sandbox binary (mirrors the CLI flag).
- `INSTAFY_EXPERIMENTAL_ISOLATED_TOOL_WORKERS=1` — opt into concurrent native tool workers for disjoint owned-path jobs on Linux and macOS. Disabled by default; other platforms fail before spawning a worker. Private bounded source copies, restricted filesystem access, no browser/MCP/attachments. See [experimental worker limits](../../docs/Multi-Agent-Evaluation.md#experimental-tool-workers). The default scoped file generator remains tool-free.
- `CODEX_BASE_INSTRUCTIONS` — inline override for the runtime's own base instructions, which ordinary runs and team plan workers send instead of the model prompt. MCP, Shared Browser and Personal Browser runs send the model's Codex prompt without its `# Apps (Connectors)`, `# Plugins` and `# Using skills` sections. Every run's prompt carries Instafy's `# Destructive Actions` section exactly once (it is appended unless the prompt already has a section with that title), because runtime agents run without approval prompts and with full filesystem access.
- `CODEX_INCLUDE_PLAN_TOOL`, `CODEX_INCLUDE_APPLY_PATCH_TOOL`, `CODEX_INCLUDE_VIEW_IMAGE_TOOL`, `CODEX_SHOW_RAW_AGENT_REASONING` — boolean toggles (`true`/`false`). Plan/apply_patch/view_image default to `true` when unset so the runtime exposes the full toolbelt out of the box.
- Native web search is available on ordinary turns only with the controller's signed `native_web_search` proxy grant: for an onboarded ChatGPT connection, or for an Instafy AI (managed) job, which the controller grants only with `MANAGED_AI_NATIVE_WEB_SEARCH` on. The grant defaults off; the proxy independently verifies the credential, or for a managed job its own `PROXY_MANAGED_NATIVE_WEB_SEARCH`. Each search Codex reports becomes the room's search step: its words and the pages it returned (`docs/Chat-Activity.md`, "Web searches"). A person's own ChatGPT login searches the AI's words as they are, so its step shows them only as the search bridge's query rules pass them (`search_query.rs`), and lists the pages only when those rules held nothing back. `CODEX_ENABLE_WEB_SEARCH`, Codex configuration and client metadata cannot authorize it. Routing preflight, browser and granted provider-tool turns keep search disabled. Codex selects hosted Responses search or native `web.run` for Responses Lite models; both use the scoped Instafy proxy. Codex's search response contract does not expose token usage, so its request count is separate from model token totals. An Instafy AI message runs at most 2 searches in all, or 8 when its routing step reads the person's own words as asking for deeper research, which the job tells the controller (`managed_web_search.rs`): the controller counts the message's searches across its jobs and the proxy asks it before each search, and this runtime's search tool also runs only the queries left; a search with none left does not run and tells the model so. A hand-back goes on with its message's allowance. A recovery retry that starts on a new thread reads what the first attempt's searches answered and the pages it read, and runs no search of its own. A job's later lease attempt (it went back to the queue) goes on with its earlier attempt's allowance on the runtime that ran it; on any other it starts over, and tells the controller, which gives the earlier attempt's searches back to the message. A grant renewed without search (the controller's switch turned off) keeps the job running, with search off for its later runs. The job's completion, whether it succeeded or failed, reports what its searches cost in one `ai/web-search-usage` artifact (from the proxy's `search_usage`, over all of the job's runs), which the controller charges in credits; a person's own ChatGPT login has no allowance and no charge. Provider-retrieved source content can support citations. Instafy ships no curated domain restrictions; supported direct readers and browsers honor explicit workspace policies while retaining private-network, authentication, consent and access-denial safeguards. Page/search budgets remain separate. Exact previously generated site lists are retired; edited policies are preserved.
- `INSTAFY_NATIVE_CHAT_IMAGES`: set to `0`/`false` to stop sending a chat turn's attached images to the model as image input. The prompt then only lists them for `view_image`. On by default; see [Chat attachments](../../docs/Chat-Attachments.md#images-as-model-input).
- `INSTAFY_RESEARCH_PAGES_SEARCH_FIRST`: set to `1`/`true`/`on`/`yes` to let research whose answer ends in a page (a comparison, news put on a page) search before Instafy's browser where the job's AI can search the web: the routing step then reads, after the line saying Octo can search for the message, a second one saying such research searches first, and such a message stays with Octo unless a site must be used first (availability at a place taking bookings that is named, the person's account, an order's status, a form or a planner). Both lines come above the browser skill's routing section, which the step then reads without the words the section puts in braces: those hold only until such research searches first. Off by default: where Octo can search, the second line then says such research doesn't search first, so those routes stay as they were, a person's own ChatGPT login's too; turn it off again to go back at once. The first line follows the job's grant alone: wherever Octo can search, availability for dates where nobody named the places stays with it when answered in a reply, as other research answered in a reply does, while put on a page it goes to the browser first until this setting is on. Hosted runtimes get it from the provider service's own environment (`docker/docker-compose.runtime.provider.yml`), self-hosted ones from `.env.local`. See how the routing step reads it in [Shared Browser](../../docs/Shared-Browser.md).
- `INSTAFY_HOLD_PAGES`: set to `0`/`false`/`off`/`no` to stop holding the pages another chat made. On by default: a step that would change a page another chat made fails at that step (an edit there is refused, and what a command changed there while it ran goes back as the command ends, through Codex hooks the runtime adds for the turn), what a step changed there anyway is put back once its model is done, a file it returns there is never written, and its reply says which page it didn't change (see [`instafy preview open`](../../docs/CLI.md), "Which chat made each page"). Off, nothing is refused, put back or left unwritten on this runtime, so a problem with holding needs no rollback; a turn is still told which chat made each page and that another chat's page is read-only. Where to set it on Desktop, on a self-hosted Docker runtime and on a hosted runtime (the provider service's own environment): [Which chat made a page](../../docs/Previews.md#which-chat-made-a-page), "The switch".
- `ORIGIN_ID`, `ORIGIN_LEASE_ID`, `RUNTIME_ACCESS_TOKEN` (also exported as `ORIGIN_INTERNAL_TOKEN` for compatibility), `ORIGIN_MODE`, `ORIGIN_PROTOCOLS`, `ORIGIN_METADATA` — supplied by the controller so the agent can register the filesystem origin via `/origin/register`. These are required for every runtime launch.
- `ORIGIN_MODE`, `ORIGIN_PROTOCOLS`, `ORIGIN_ENDPOINT`, `ORIGIN_DEVICE_ID`, `ORIGIN_METADATA` — optional hints forwarded to the controller when registering the origin instance. Defaults mirror the desktop runtime (`mode=desktop`, `protocols=http`).
- `INSTAFY_PERSONAL_BROWSER_CONTROL_URL`, `INSTAFY_PERSONAL_BROWSER_CONTROL_TOKEN`, `INSTAFY_PERSONAL_BROWSER_PROJECT_ID` — an all-or-nothing, short-lived capability supplied by the Electron host to its desktop runtime. When present for a Personal Browser turn, the runtime exposes only the native browser's token-authenticated high-level MCP tools (`status`, `snapshot`, `navigate`, `click`, `type`, `press`, `scroll`, `request_human_input`, and the tab tools `list_tabs`, `open_tab`, `select_tab` and `close_tab`) instead of Playwright/CDP. Manual-input handoff revokes this capability and requires a fresh turn after the user finishes. Never log or persist the token. Hosted runtimes must not receive these values.
- `INSTAFY_RUNTIME_AGENT_BIN` — absolute path to the current runtime-agent executable, set by the desktop launcher for its packaged Personal Browser client path; the model-facing turn uses the bounded MCP server rather than shell commands.
- Owner-local browser observation (optional, self-hosted Linux hosts only): run the runtime agent as a non-root account with empty inherited, permitted, effective, and ambient Linux capability masks, then set `INSTAFY_LOCAL_BROWSER_ENABLED=1` together with absolute paths in `INSTAFY_LOCAL_BROWSER_PLAYWRIGHT_PATH`, `INSTAFY_LOCAL_BROWSER_CHROMIUM_PATH`, and `INSTAFY_LOCAL_BROWSER_EGRESS_PROXY_PATH`. `INSTAFY_LOCAL_BROWSER_NODE_PATH` is optional when `node` is on `PATH`. The host owner must provision all configured code/executables and their ancestors as root-owned and not group- or world-writable; the Playwright package and Chromium directory are checked recursively and may not contain symlinks. The runtime advertises `localBrowser` and installs the read-only `instafy_local_browser.observe` MCP tool only after every required path validates. It re-enters the already-running runtime image through `/proc/self/exe`, launches a fresh sandboxed headless browser per call, forces all Chromium traffic through the hardened public-network egress proxy, and can save PNGs only below the active workspace's `artifacts/browser/` directory. It has no stored login state or interaction/arbitrary-JavaScript tools and is not Shared Browser. These checks protect the observer from direct modification by an ordinary unprivileged account; they do not turn a self-hosted runtime with passwordless sudo, a root-equivalent container socket, or another privilege-escalation path into a host sandbox.
- Tunnel helpers:
  - `ORIGIN_TUNNEL_ENABLED`: `1` serves the origin through a tunnel, `0` does not. Unset, it does so only under an `ORIGIN_MODE` other than `desktop` (the default), so a runtime started by Desktop or `instafy runtime start` has no tunnel. The controller reaches the files on a person's own machine only with `1`, unless it allows private networks (see [Where the controller contacts a person's own machine](../../docs/Self-Hosted-Runtime-Security.md#where-the-controller-contacts-a-persons-own-machine)).
  - `RATHOLE_BIN`, `RATHOLE_STATE_DIR` — rathole executable + state directory for self-hosted tunnels.
  - `RATHOLE_USE_SUBCOMMANDS` — set to `1` to force legacy `rathole client -c` CLI (defaults to auto-detect/new style).
  - Hosted runtime images include `rathole` in `/usr/local/bin` so self-hosted tunnels work out of the box.

Proxy routing still relies on the shared runtime proxy. Set the proxy variables documented in `docs/Architecture.md` to steer Codex traffic through it.

Ordinary proxy-backed turns use one retry owner: Codex may recover a failed sampling step
once in the same session (at most two requests to the proxy for that step). Nested HTTP retries and
whole-run restarts are disabled, preserving completed tool receipts. Terminal upstream
4xx errors stop immediately, except transient 408/429 responses. A routing preflight execution
failure fails the job instead of starting another main-agent request; a successful but
unrecognized routing decision still falls back to the direct route. `CODEX_MAX_RUN_RETRIES`
and the runtime's legacy `CODEX_MAX_STREAM_RETRIES` observer do not expand this proxy budget.
The bound applies per failed sampling step, not to the total requests in a successful tool
conversation. Browser execution retains its existing retry and shutdown policy, except that its
`CODEX_MAX_STREAM_RETRIES` observer counts only stream errors since the last completed response,
so a long turn that recovers from occasional rate limits is not aborted. A transient upstream
rate limit reaches Codex as a streamed `rate_limit_exceeded` failure, which Codex waits out and
retries inside the turn; when those retries run out, the run is not restarted. Codex does not
retry an HTTP 429 at all, so a proxy 429, such as a plan limit, a rate-limit window measured in
hours or a rate limit on a request that does not stream, ends the turn without waiting. A retry in progress
leaves no message of the turn's: the run log keeps the event and its cause, and the turn's line in
Studio keeps its step and then says "Thinking…" as after any pause. Only a failure that ends the
turn is reported as an error.

See `TODO.md` for upcoming work: streaming progress, implementing plan/approval, and tying into credit accounting.

## Subscription-only Support jobs

A reserved Support automation can require a particular ChatGPT subscription.
Update the controller, proxy and runtime together before enabling the route.
The controller binds the job to its own credential, signs a
`proxy-support-subscription` grant, and sends a separate `support.event`
token for claiming the event and reading its shared steps. The model receives
no prompt execution or Git token minting scope. Internal workspace access
stays separate.

The runtime checks the top-level job marker and the controller's four settings
for GPT-6.3 Astra Ultra. Missing or conflicting settings stop the job. The
turn uses the bundled Codex configuration and no granted project secrets.
It skips browser and team routing. Retries and native helpers share the
same proxy grant. Codex maps Ultra to `xhigh` in Responses requests.
Helpers cannot choose another model or service tier. Renewals must keep
the same subscription, job, lease and permissions.
Ordinary prompts and managed AI keep their own model and reasoning settings.

Run `cargo test --offline --locked --lib support_subscription_ -- --test-threads=1`
to check the grant, controller scopes and bundled Codex catalog offline.

## Persistent mode

Persistent is an opt-in agent setting for GPT-6.3 Astra (`gpt-6.3-astra`) on a person's own AI.
Update the runtime and its proxy together before enabling it. Both must accept the signed token
audience `proxy-persistent`. The controller also sends `CODEX_AGENT_REASONING_EFFORT=persistent`
and `CODEX_AGENT_PERSISTENT_ALLOWED=1` together in the job's initial secrets. Global settings and
project secrets cannot enable it.

Only the main chat turn uses Persistent. Routing, recovery, browser, device and team turns keep
their existing policies. Native subagents stay off for that turn because they would inherit its
effort. Saved conversations resume independently of reasoning effort.

Codex sends Persistent as `reasoning.effort=disabled` and gives the model follow-up instructions
and a 24-hour deadline that refreshes after 12 hours. Instafy caps the job at 50 model requests
across routing, retries and helpers. The model can check the time. Sleep stays off while a
runtime lease is held, and the model is instructed to report pending external work without busy
polling. The turn can finish earlier, and Stop, lease loss and configured timeouts still apply.

On Linux and macOS, the library tests include a complete leased job against a loopback proxy
with inert credentials. Build the [code-mode host](../../DEV_SETUP.md#build-supporting-binaries)
first, then run `cargo test --locked --lib persistent_ -- --test-threads=1` from this package.

## Skill discovery and interactive artifacts

A skill can run without a view. An interactive request can also use the [artifact workflow](assets/instafy/.agents/skills/instafy-interactive-artifacts/SKILL.md)
and an installed builder together. The [bound-site workflow](assets/instafy/.agents/skills/instafy-bound-sites/SKILL.md)
uses the site's declared intents for generated controls, HTML forms and JavaScript. The CLI lists
the same actions with `instafy bind actions <dir>`. Approval belongs to the host.

When someone accepts a suggested skill for a draft, Studio sends one named import with
`--start --request` followed by the original message on the next line. The runtime checks
that the draft matches `metadata.displayContent` exactly before importing. A successful
import continues that request in the same turn. Setup questions and approvals still apply.
Later edits keep their normal file change checks. Older runtimes reject the unknown flag.

To disambiguate a keyword in a skill's `SKILL.md` front matter, add a comma-separated
`routing_exclusions` list, for example `[invoice schema, invoices table]`. Only the matching
phrases lose weight for that skill. The router considers the first 32 entries with 2–12
folded words each. Keep declarations in the first 4 KiB.

A GitHub folder import requires the whole bundle. Only an explicit `SKILL.md` link may fall
back to the file alone. Disabled imports stay off even if a runtime pack shares their name.
Turn a skill back on to keep the local copy. `/skills update` and `--overwrite` replace its folder
and keep the old one in `.instafy/replaced-skills`, at most until the next time. A runtime from
before `/skills update` deletes the old folder on `--overwrite` and refuses the new command.

The optional offline tests check imports and skill hints on direct writes and restored chats.
Set `INSTAFY_SKILL_PACKS_DIR` to an installed pack directory containing `interactive-map/`
and `instafy-blender/`. Set `INSTAFY_TEST_SKILL_IMPORTS` to a folder containing the complete
`notion/`, `freefinance/`, `gmail/`, `outlook/`, `instafy-spatial/` and `instafy-ar/` directories from the companion repositories.
With Node 22+ on PATH, choose the test for the installed Maps guide.

- For legacy Maps 0.1.43, run `cargo test --locked --lib legacy_skill_routes_smoke -- --ignored`.
  Specific requests such as hotels on a map select the builder. The general “interactive map”
  request reaches it through the artifact workflow. This pack can still match array operations.
- For the pinned Maps 0.1.44 and newer packs with the `interactive map` phrase and
  `routing_exclusions`, run `cargo test --locked --lib first_party_skill_routes_smoke -- --ignored`.
  This also requires the builder to match that phrase directly and ignore “Map this array in JS”.

## Routing evidence

Conversation continuation restores the saved provider thread when possible. If actual restore
fails after prompt construction, the runtime stops before model sampling, rebuilds the current
turn with the existing lane-scoped history replay, and retries setup once within the original
deadline. It preserves the turn's permissions and does not replay completed tool work. Missing
or corrupt rollout files therefore do not defer history recovery until the next user message.
Low-level Codex callers that cannot supply a rebuilt prompt fail before sampling instead.

Ordinary routing receives sanitized current-conversation history. Required prior-context
retrieval and fresh workspace observations are tracked independently from successful command
receipts. The existing bounded recovery attempt preserves permissions and output format while
retaining evidence from the first attempt. See [Execution Evidence and Recovery](../../docs/Multi-Agent-Evaluation.md#execution-evidence-and-recovery)
for receipt limitations and compatibility behavior.

The preflight's `workspaceFileChangeRequirement` distinguishes `none` (no mutation requested),
`conditional` (edit only when review or validation warrants it), and `required` (the request
asks for an actual change). Conditional work can finish without a change. A required write that
changes nothing gets one recovery pass; when that pass changes nothing either, its reply is the
turn's result, with the runtime's line "Nothing was changed." under it. A reply that lists a
file missing from disk fails the turn, and so does a recovery pass that stops with no reply.
What a reply that changes nothing says is one rule in `AGENTS.md`'s replies guide. Every turn
that saves to the workspace lists the files it changed on disk. These are completion
requirements, not write
permissions: controller `writeIntent` and write scopes remain authoritative. Legacy Boolean
decisions remain readable, and artifacts retain `requiresWorkspaceFileChanges`, true only
for `required`. Invalid or conflicting requirements fail before the main turn. See the
[Routing Preflight Contract](../../docs/Multi-Agent-Evaluation.md#routing-preflight-contract).

## Code-mode cell diagnostics

The run log's `tool.activity` events never carry tool text, ids, names or paths. For function
and custom tool items they add `phase` (`call` or `output`) and, on an output, `success` (`true`,
`false`, or `null` for an interrupted call). An output of the code-mode `exec` tool, or of the
`wait` tool that resumes a cell `exec` left `running`, also carries `status`, read from the
cell's status line: `completed`, `script_failed`, `terminated` or `running`. When no cell result
came back, `status` is `harness_error` with an `error_class` of `host_spawn_failed`,
`host_handshake_failed`, `host_startup_timeout`, `host_exited`, `host_timeout`,
`session_shutdown` or `other`, and the runtime log gets a warning naming the job, the tool and
the class.

The code-mode host's stderr (V8 fatal errors, panics) stays out of the runtime log by default:
Codex logs it at debug. To debug a host that will not start, turn it on for that target only,
for example `RUST_LOG=info,codex_code_mode::remote_session=debug`. It is usually a few lines per
host spawn, but a host panic can print the running cell's output as one long line, including
file contents or environment values the script read and image data URLs, so turn it off again
once the cause is known.

## Structured file results

When a turn reports no files, the runtime infers changes from Git. It omits newly
appearing untracked files under `node_modules/` at any depth so dependency installs
do not crowd out the person's edits in chat or produce bulk save warnings. The
files stay on the machine. Lockfiles, edits to tracked or previously present files,
and paths the turn reports explicitly still go through the usual save policy.

Structured responses may include workspace files as read references using `change: "read"`,
`change: { "type": "read" }`, or `type: "read"`. Read markers are case-insensitive and allow
surrounding whitespace. An explicit read marker takes precedence over a conflicting write marker.
The runtime keeps the sanitized reference in the file artifacts, discards its inline content,
and never writes, deletes, moves, mirrors, or uploads a file because of that reference. References
also do not satisfy required file-change evidence or exempt a path from read-only restoration.
This applies to both the initial response and recovery responses. Studio leaves read references
out of the chat change card, so they never show Review changes, Undo or Revert.

Existing created/changed/deleted descriptors and legacy inline-write descriptors retain their
behavior. References do not change the controller's workspace permissions or the separate
`metadata.writeScope` policy; routing expectations are not permission grants.

## Native helper benchmark

On Linux or macOS with dependencies cached, run from this package.

```sh
INSTAFY_BENCH_ROUNDS=5 cargo test --offline --locked --test proxy_integration -- \
  --ignored --exact native_subagents::benchmark::compare_solo_and_native_helper --nocapture
```

Each sample runs one job in a fresh process with a disposable home, a scripted loopback
provider and real shell tools. The same two tasks run in separate turns (`serial`), as
two calls in one turn (`batch`), concurrently in one shell (`shell`), or split between
the parent and one native child (`helper`). Each task adds 0 or 400 ms of simulated work.

After one warm-up per combination, each JSON line reports job duration (`wall_ms`),
approximate task overlap from file timestamps (`file_overlap_ms`) and provider call counts.
Compare medians by mode and `work_ms`. Timing excludes fixture setup and teardown. No account
is used, so results measure local orchestration without model latency or routing decisions.

## Realistic browser-skill simulation (local Codex auth)

Use this when iterating browser skills before release. It runs a live runtime-agent apply job through the local proxy, loading credentials from `~/.codex/auth.json`.

```bash
cd packages/runtime-agent
RUST_MIN_STACK=33554432 \
	RUN_LIVE_BROWSER_SIM_TEST=1 \
	LIVE_BROWSER_SIM_PROMPT='Open a browser session and go to example.com' \
	LIVE_BROWSER_SIM_RUNTIME_FLAVOR=webdev \
	LIVE_BROWSER_SIM_EXPECT_PLAYWRIGHT_CLI=1 \
	CODEX_RUN_TIMEOUT_SECONDS=600 \
	cargo test codex_proxy_live_browser_prompt_simulation -- --nocapture
	```

Useful env toggles:

	- `LIVE_BROWSER_SIM_RUNTIME_FLAVOR=base|webdev` — test runtime-flavor-specific behavior.
	- `LIVE_BROWSER_SIM_PROMPT='...'` — exact user prompt to simulate.
	- `LIVE_BROWSER_SIM_EXPECT_PLAYWRIGHT_CLI=1` — assert at least one Playwright CLI command execution was emitted.
	- `LIVE_BROWSER_SIM_EXPECT_PROVIDER='playwright-browser-session-direct'` — assert selected provider path.
- `LIVE_BROWSER_SIM_EXPECT_HANDOFF=1` — require one `request_browser` card when running without an interactive browser attached (use `LIVE_BROWSER_SIM_RUNTIME_FLAVOR=base`). Use `LIVE_BROWSER_SIM_EXPECT_LOCATION=device|workspace` when testing an explicit location choice; otherwise it expects `auto`. This checks a real model's capability handoff, not browser execution or the Studio button.
- `CODEX_DEBUG_REQUEST_TOOLS=1` — print the exact tool names sent to the model.
- `CODEX_DEBUG_MCP_PREFLIGHT=1` / `CODEX_DEBUG_BROWSER_EVENTS=1` — log MCP startup + browser turn events.

When the run fails, the test logs structured failure artifacts (including `codex/run-log` tail events) to make skill iteration concrete.

Direct Codex probe (outside `run_apply_job`) for isolating MCP wiring vs orchestration behavior:

```bash
cd packages/runtime-agent
RUST_MIN_STACK=33554432 \
RUN_LIVE_BROWSER_DIRECT_PROBE_TEST=1 \
LIVE_BROWSER_DIRECT_EXPECT_PLAYWRIGHT_CLI=1 \
LIVE_BROWSER_DIRECT_RUNTIME_FLAVOR=webdev \
LIVE_BROWSER_DIRECT_TIMEOUT_SECONDS=600 \
CODEX_RUN_TIMEOUT_SECONDS=600 \
cargo test codex_proxy_live_browser_prompt_direct_codex_client_probe -- --nocapture
```

Optional toggles:

- `LIVE_BROWSER_DIRECT_RUNTIME_FLAVOR=base|webdev`
- `LIVE_BROWSER_DIRECT_EXPECT_PLAYWRIGHT_CLI=1`
- `LIVE_BROWSER_DIRECT_PROMPT='...'` — override the default strict browser prompt.

Quick strict probes (from repo root):

```bash
pnpm test:runtime:browser:strict
pnpm test:runtime:browser:direct
```

Both commands assert that at least one Playwright CLI command execution is emitted (detected via `connectOverCDP` in `command_execution` events).
If they fail with `playwright_cli_calls=0`, the runtime currently has browser wiring/auth/provider behavior that still needs fixing.
