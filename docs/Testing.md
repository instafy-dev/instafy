# Testing

## Playwright (Studio)
- Required frontend CI mirror: `pnpm quality:frontend:required`
- Frontend lint budget gate: `pnpm lint`
- Frontend unit gate: `pnpm --filter @instafy/frontend test:unit`
- Browser component/layout gate: `pnpm -C packages/frontend test:e2e:component`
- Current warning budget: `0` frontend warnings max
- Default product e2e: `pnpm test:e2e`
- Focused smoke subset: `pnpm test:e2e:smoke`
- Controller-focused subset: `pnpm test:e2e:controller`
- Benchmarks only: `pnpm test:e2e:bench`
- Large-chat scrolling, navigation and cache benchmark: `pnpm --filter @instafy/frontend test:e2e:conversation-perf`
- Headed: `pnpm test:e2e:headed`
- Target a failing spec: `pnpm -C packages/frontend test:e2e -- tests/playwright/app.spec.ts -g "renders landing hero content"`
- Gateway mode: `PLAYWRIGHT_GATEWAY_MODE=legacy|stateless` names the hosted gateway the local stack
  runs (helpers in `tests/playwright/utils/gatewayMode.ts`). Specs for the other mode skip, and specs
  that name the mode fail (never skip) when the project's default origin answers otherwise. No
  runner sets the variable, and specs read it unset as `legacy` (the stateful gateway), but the
  default local stack is stateless: `pnpm stack:up`, `pnpm runtime:test`,
  `pnpm runtime:controller:start` and the frontend Playwright runner
  (`packages/frontend/scripts/playwright-test.mjs`, which every `pnpm test:e2e` lane uses) set
  `GIT_CANONICAL=1` when it is unset, and that stack runs the gateway built from this repository,
  which answers `stateless: true`. Only the `smoke-core`, `controller` and `orgs` lanes set
  `GIT_CANONICAL=0`, where the gateway specs skip. Run the gateway specs with
  `PLAYWRIGHT_GATEWAY_MODE=stateless`. With the variable unset, the History spec (written for
  `stateless`) skips and the specs written for the stateful gateway run against the stateless one
  and fail: the Files specs' stateful flows (Save draft, then sync) make no probe
  (`assertGatewayMode` probes only when the mode is named), so they fail without saying why.

The default `pnpm test:e2e` loop is intentionally product-focused:
- it covers the regular Playwright regression surface
- it does not load the opt-in benchmark specs under `tests/playwright/bench`
- benchmark coverage stays available through `pnpm test:e2e:bench`, which sets `PLAYWRIGHT_RUN_BENCH=1`

The separate [conversation performance lane](../packages/frontend/tests/playwright/conversation-perf/README.md)
builds the production history/transcript components against synthetic HTTP. It needs no live
account, controller, database or compute. It counts row measurements at rest and during scrolling.
It also measures repeated warm switches, cancellation and failure recovery, cache eviction and
post-GC Chromium heap across a navigation soak. Its fixture
org/space/tab controls exercise conversation scopes; full Studio navigation and access checks
remain the responsibility of the application suites. Install Playwright Chromium first, or set
`PLAYWRIGHT_BROWSER_UI_CHANNEL=chrome` to select an installed Chrome explicitly. Measurements are
written under `packages/frontend/test-results/conversation-perf/`; serialized cache payload and
actual V8 heap are reported separately.

To check streaming behavior, run the focused frontend tests with
`pnpm --filter @instafy/frontend exec vitest run ConversationMessageRows.test replyDrafts.test replyDraftOneRow.test useConversationNotificationRead.test`.
They verify that drafts update in place as text arrives, saved messages replace them, and
changing a reply body does not require a full transcript scan for read receipts. The browser
lane separately checks that jumping through deferred rows restores the message body and shape.
Neither suite measures whole-client CPU.

## Mobile connected-flow review

Use both browser fixtures and a native candidate when changing mobile layouts. Record the
commit, app build, viewport, platform, keyboard, theme and text-size setting with each result.
Keep screenshots and traces outside source control and omit credentials or private chat content.
Use light and dark themes at 320px and 390px portrait widths, short landscape, and a desktop
width such as 1280px. Include default text and enlarged text; a 150% root font-size check also
enlarges rem-based spacing and controls, so label it separately from browser zoom and Android
OS font scale. None is a substitute for the others.

The secret-free [browser UI configuration](../packages/frontend/playwright.ci-ui.config.ts)
exercises production components with inert account and transport boundaries. Run the full lane
with `pnpm -C packages/frontend exec playwright test --config playwright.ci-ui.config.ts`;
its required-inventory reporter intentionally rejects incomplete runs. For focused iteration,
use a fixture's documented configuration or a separate local configuration with the list
reporter, then run the required lane before submission. Do not weaken its inventory or turn a
missing browser, database or native device into a pass.

Review these connected stories, including actions after scrolling rather than screenshots alone:

| Story | Checks | Isolated browser evidence |
| --- | --- | --- |
| Sign in and recover | Email, password and code fields retain values and focus as available height changes. Submit, errors and alternate sign-in remain reachable by normal scrolling. Repeat with a short landscape viewport. | [Login fixture](../packages/frontend/tests/fixtures/login-keyboard/README.md) |
| Connect the CLI | Open the page `instafy login` opens while signed in with an account. With a mouse, a click from a pointer at rest on a ready Connect or Copy says, under that button, to move the pointer, and a screen reader hears it said; nothing moves when that line shows, and at default text size the masked token keeps one line (enlarged text may wrap it). On a touch screen the line takes no room. | [CLI login layout fixture](../packages/frontend/tests/fixtures/cli-login-layout/README.md) checks the layout with a mouse and on touch screens; it presses nothing that sends. |
| Navigate and return | Open the chat picker, search, choose another chat, visit Files or settings, and navigate back. Check the header, bottom destinations, drawer Close and search results remain reachable. | [Mobile navigation spec](../packages/frontend/tests/playwright/component/mobile-thumb-navigation.spec.ts) uses synthetic retained input; verify the real composer draft separately. |
| Find and read older work | Search, open an older message, read image/text attachments, close them, return to the same results or the latest message. Preserve query, scope, scroll, keyboard focus and the composer draft. Exercise download failure and newer-history recovery. | [Search reading fixture](../packages/frontend/tests/fixtures/search-reading-flow/README.md) runs production search, history, transcript, attachment viewers and composer against inert Storage/search data. It does not prove live search indexing, RLS, native downloads or a remote browser transport. |
| Write without losing work | Enter a draft, attach several images, switch Chat/Browser both ways, open and close saved drafts and the queue, expand/collapse the editor, then confirm the original text and attachments remain. | [Composer fixture](../packages/frontend/tests/fixtures/conversation-view-tabs/README.md) |
| Manage queued messages | Scroll a six-item queue, reorder by keyboard and pointer, edit/save/cancel, send one now and remove one. Check order, draft protection, focus restoration and every action's full hit area, including enlarged text. | [Queue spec](../packages/frontend/tests/playwright/component/queue-composer.spec.ts); persistence and authorization require controller database tests. |
| Recover browser controls | Open and close the mobile keyboard utility, type, switch Shared/Personal, and exercise error/retry pending/completed states. Check focus and controls after resize. | [Browser keyboard/status fixture](../packages/frontend/tests/fixtures/browser-keyboard-status/README.md); remote page input and streaming need a live transport. |
| Find a visited website | Filter recent sites, navigate by keyboard, clear history, cancel an address draft, and correct an invalid address. Check focus after Tab/Shift+Tab, rotation, control loss and enlarged text. | [Browser address fixture](../packages/frontend/tests/fixtures/browser-address-review/README.md) uses production controls and local history with inert navigation. |

Staged chat attachments stay in account-scoped session memory when a Studio panel replaces
the composer. Test Home/settings/Files round trips as well as Chat/Browser switching: those
panels unmount the composer. Images and sent-page files must return to their originating chat,
and completing an upload while away must remove only the files that send carried. Signing out
releases the previews. Unsent files are not persisted across a page reload; the separate text
draft restoration and server queue persistence checks do not imply file persistence.

For the signed-in local app, follow [development setup](../DEV_SETUP.md) and mint a throwaway
local user with `node scripts/mint-test-user.mjs --json`. Use its returned storage key rather
than assuming a project reference. Keep the session data out of logs, screenshots and tracked
files, and clean up that exact user with `--cleanup <userId>` after the review. A fixture does
not prove real login, workspace access, controller persistence or a model turn; report which
of those were actually exercised against the local stack.

A throwaway user does not isolate controller background work. If the existing local database
contains automation jobs, starting a controller can claim due jobs for other local users even
with model providers disabled. Use a disposable database/stack for controller-connected review
instead of starting a controller against existing data; do not reset the shared database.

An Android emulator can exercise the installed Capacitor build, software keyboard,
portrait/landscape rotation, Android Back and OS font scale. Repeat the signed-in stories there
and record the emulator/device model, Android version and IME. With a field focused, the first
Back should dismiss the keyboard, the next should dismiss the active sheet/dialog, and only
then should underlying navigation change. Also check the top system-bar area, navigation inset,
and fields after returning from another app. Restore changed font/theme settings after testing.
See [native keyboard and navigation expectations](Capacitor.md#ios-release-boundary).

Browser viewport resizing and synthetic visual-viewport events prove layout and focus handling,
not the OS keyboard lifecycle. An emulator is native-shell evidence, not physical-device proof
of thumb reach, vendor keyboard behavior, password-manager integration or touch/drag feel.
Likewise, a stubbed retry or Shared/Personal switch does not establish real authentication,
WebRTC frames, browser ownership handoff or delivery of typed input to a remote page. Keep those
limits explicit and leave the corresponding physical-device or live-transport checks pending
when that environment is unavailable.

## Public CI verification

Public Build keeps its existing job names:

- Secret scan
- JavaScript packages
- Go packages
- Rust packages

It also calls the secret-free `Browser verification` workflow on every pull
request, `main` push, and manual Public Build run. That workflow has three
required checks: `Personal Browser E2E`, `Browser UI rendering`, and
`Shared Browser profile E2E`. The Shared check aggregates two complete,
independent fixture jobs, and the Browser UI check requires both component
shards and the separate co-browsing job. A failure in any of them fails Public Build,
including its downstream release-workflow result. Repository administrators
must also require the emitted browser job checks in branch protection; adding
workflow YAML does not change repository protection settings.

The four summary checks (`JavaScript packages`, `Rust packages`, `Rust tests`
and `Shared Browser profile E2E`) retain `always()` behavior for pull requests,
manual dispatches and other contexts. Only a canceled workflow from a protected
`main` push in the canonical repository may skip those aggregates, so an obsolete
Build need not retain workers for its summaries. An uncanceled Build still runs
the summaries and rejects every failed, canceled, skipped or missing child.
This exception does not change test commands, step-level artifact/stack cleanup,
runner routing or branch protection. Canceled/skipped Build runs are not successful
release evidence. Do not broaden this to PRs: GitHub can count a condition-skipped
required job as successful. See [workflow cancellation](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-cancellation)
and [required-check semantics](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks).
`node --test scripts/check-javascript-ci.test.mjs` covers all four predicates,
actual aggregate gates and complete workflow-byte preservation; these source
regressions do not prove GitHub scheduler behavior. The guard relies on GitHub's
native boolean [`github.ref_protected` context](https://docs.github.com/en/actions/reference/workflows-and-actions/contexts#github-context), not a caller-supplied string or
number; the fixtures also model Actions' numeric coercion for synthetic values.

System SDK and tool-cache reclamation is limited to GitHub-hosted runners.
Self-hosted runners retain their installed toolchains. Runtime image publication
checks its minimum 20 GiB free disk separately on every runner; skipping SDK
reclamation cannot skip that prerequisite. This safeguard does not select a
runner or enable publication. `node --test scripts/check-public-release-workflows.test.mjs`
includes the cleanup inventory and executable free-disk regression checks.

Pull requests are leak-gated by the separate
`Public boundary (trusted base)` check. Its `pull_request_target` workflow owns
the scanner, policy, and Gitleaks configuration from protected `main`, checks
the GitHub-generated merge tree out separately as data, verifies its observed
OID and exact event base/head parents (plus the payload merge OID when GitHub
supplies one), and never installs, imports, sources, caches, or executes
candidate code. It has read-only repository permission and no
repository or deployment secrets. Its candidate checkout is the one deliberate
`allow-unsafe-pr-checkout` exception required by current `actions/checkout`;
the trusted checkout does not opt out. Before public visibility, require this
check in addition to the Public Build checks above.

The same workflow emits that exact check name for every push to protected
`main`. The push lane binds its checkout to `github.sha`, treats that protected
commit as both the trusted controls and scanned tree, and repeats the policy and
Gitleaks gates without secrets or write permission. This gives release tooling
an exact-main attestation while the pull-request lane remains base-owned and
continues to treat candidate bytes only as unexecuted data.

The workflows that report `main`'s required checks (Public Build, npm
Package Releases, Trusted Public Boundary and Controller DB Tests) also run
for `merge_group` `checks_requested` events. GitHub sends those only for a merge queue required
on `main`; branch protection on `main` requires one (squash merge, only
non-failing pull requests). The
only change pull-request and push runs see is the `pull-requests: read`
permission added to the npm Changeset policy job. Merge-group runs always use
hosted runners and skip `Secret scan` through its main-only condition, as pull
requests do. The Cargo and migration-image `actions/cache` steps save only on
`refs/heads/main`, so a group restores them without saving. The pnpm store
cache of `actions/setup-node` behaves as on pull requests: on a miss it saves a
cache scoped to the queue ref. npm Package Releases runs only its Changeset
policy for a group, in a concurrency group keyed on the group ref rather than
the main release lock. The policy checks the group's own diff from
`merge_group.base_sha` (the group's parent: `main`, or `main` plus earlier
queued groups) to `merge_group.head_sha`. A separate lookup step reads the
queued pull request's head branch, head repository and author from the pulls
API, using the `pr-<number>` part of the `gh-readonly-queue/main/` ref, so a
queued generated version PR is checked against the changesets pending at the
group's parent. That step runs before the checkout and calls only the runner
image's `gh`, and it is the only step given the read-only token through its
`env:` block. The policy step reads the identity from the step's outputs and has no
token variable. This keeps the token out of the checked-out code's environment,
not out of the job: actions such as checkout still receive the job token by
default, and code in any step of a hosted job can reach the runner process that
holds it, so its read-only `contents` and `pull-requests` scopes are the actual
limit. Select, Version, Pack and Publish never run for a group.

Controller DB Tests also runs for every pull request and `merge_group` event,
so its `Controller database tests` check reports on every pull request and
group and `main` can require it. The workflow has no paths filter. A hosted
`Controller database relevance` job, with read-only `contents` and no secrets,
runs none of the code it checks out and lists which of the paths the filter used to list have
changed: for a pull request from the merge base of its base and head to the
head, as the filter compared them, and for a group from `merge_group.base_sha`
to `merge_group.head_sha`. When none of them changed, the database job
is skipped by its job-level `if:`, which GitHub reports as a passing required
check; push and manual runs always run it. Only a successful decision of
`relevant=false` skips it: a failed, cancelled or skipped decision still starts
the job, whose first step then fails it, and cancelling the workflow still
cancels a database run that has started. Merge-group runs use hosted runners
and restore the compiler cache without saving it. Controller DB Tests keys
concurrency on each queued group's own `github.ref`, so a newer group never
cancels an older one. `node --test scripts/check-database-ci-routing.test.mjs`
runs the decision step against fixture repositories and checks the job
condition; these source tests do not prove GitHub's queue behavior.

The boundary's merge-group lane is not base-owned: GitHub reads its workflow
file from the queued group commit, which contains the pull request's changes.
The lane checks out its regression tests, policy and Gitleaks configuration
from `merge_group.base_sha` and the group commit separately as unexecuted data.
It requires a `gh-readonly-queue/main/` ref equal to `GITHUB_REF`, a group head
equal to `GITHUB_SHA`, both checkouts at the event SHAs, a head that descends
from the parent and a parent that is `main` or built on `main`. It then repeats
the policy and both Gitleaks scans with read-only permissions and no secrets.
Workflow and boundary-control edits therefore stay gated by the pull request's
own base-owned `pull_request_target` check and CODEOWNERS review, not by this
lane. A change that the base-owned policy rejects by design, such as a new
gitlink or binary approval in `scripts/public-boundary-policy.json`, fails this
lane too. `node --test scripts/check-merge-queue-ci.test.mjs scripts/check-public-boundary-workflow.test.mjs`
covers both lanes with stubbed `gh` reads; these source tests do not prove
GitHub's queue behavior.

The image coordinator (`continuous-image-publication.yml`) counts a passed
merge-group Public Build as CI for the commit it tested once that commit is
current protected `main`. The queue fast-forwards `main` to the group commit,
so the group run and `main`'s push run build the same commit with the same
workflow file. The group run uses hosted runners and skips `Secret scan`,
which runs only for `main`.

The required checks can finish before the entire group Build. That Build
and the coordinator's push pass share the `public-build-<sha>` workflow
concurrency group with cancellation disabled. GitHub queues the pass behind
the running Build before assigning a runner. Other commits, scheduled and
manual passes and Build completions can proceed independently. Public Build
keeps cancelling superseded runs of the same ref for all other events.

The coordinator serializes its publication job across triggers. Each job
rechecks current `main` and inspects exact CI once. A successful group Build
allows dispatch while the push Build is running. A failed push Build still
blocks publication. If evidence is missing, a successful protected-main
push Build starts another pass through the existing guarded `workflow_run`
trigger, with the six-hour schedule as a fallback. Group completions start
no privileged workflow. `node --test scripts/check-image-coordinator.test.mjs`
checks both workflows' group expressions and the CI decision offline.

The boundary job alone has a temporary, default-off runner bootstrap switch:
`CI_BOOTSTRAP_SELF_HOSTED=true`. It selects a disposable Linux ARM64 runner only
while this repository is private, for same-repository `pull_request_target`
events targeting `main` or pushes to protected `main`. Public repositories,
fork pull requests, other events, and an unset or disabled switch retain
`ubuntu-latest`. The respective organization runner groups are `instafy-ci-pr`
and `instafy-ci-main`. A unique
`instafy-ci-bootstrap-<repository-id>-<run-id>-<attempt>-boundary` label replaces
the ordinary role label, so the bootstrap runner is scoped to this job and
attempt. Runner provisioning must independently authenticate that exact job
and destroy the disposable guest after it finishes. This switch does not
enable other CI jobs, change protection, or authorize release work.

Routing preserves the existing read-only permissions, trusted checkouts,
candidate-as-data boundary, scanner version and scans. The installer verifies
the pinned Gitleaks 8.30.1 archive for either Linux x64 or ARM64 and rejects
unsupported architectures. Remove or disable the switch to restore hosted
routing; no runner credentials or host configuration belong in this tree.

The standalone UI configs are `packages/frontend/playwright.ci-ui.config.ts`
and `packages/frontend/vite.ci-ui.config.ts`. Avoid `.br` inside these source
basenames: the pinned scanner's [archive matcher](https://github.com/mholt/archives/blob/v0.1.2/brotli.go)
treats that substring as Brotli, including ordinary `.browser` names.
The rename preserves the browser lane, fixture inventory and Vite cache path;
scanner rules, archive depth and unexpected-read failure behavior are unchanged.
`node --test scripts/browser-ci-workflow.test.mjs` covers the names, all consumers
and the existing browser-lane behavior.

The independent, default-off `CI_EXPANDED_SELF_HOSTED=true` switch covers only
four additional short jobs. It does not replace the boundary switch:

| Job | Eligible events | Literal runner-label suffix |
| --- | --- | --- |
| Secret scan | Protected `main` push | `public-secret-scan` |
| Go packages | Same-repository PR to `main`; protected `main` push | `public-go` |
| Require reviewed Changeset release intent | Same-repository PR to `main` | `public-npm-policy` |
| Rust formatting | Same-repository PR to `main`; protected `main` push | `public-rust-fmt` |

All four require this repository to remain private; forks, public visibility
and unsupported events keep their existing hosted selection. The three
non-PR-policy jobs also support the exact-main manual route described below.
Each disposable Linux ARM64 runner uses the same trust-specific organization
group and unique `instafy-ci-bootstrap-<repository-id>-<run-id>-<attempt>-<suffix>`
label format as the boundary lane, without an ordinary role label. Labels are
placement constraints, not an exclusive job reservation: provisioning must
authenticate the exact workflow source and assignment, retain bounded job and
cleanup deadlines, and destroy the guest. Unknown cleanup must quarantine
capacity, not trigger a blind retry. No host credentials belong in the guest.
Before checkout, each self-hosted job requires an actual non-root Linux ARM64
process, Node22, the ephemeral marker, no private environment directory and its
baseline tools. This prerequisite check does not itself prove guest isolation.

Release jobs remain outside these switches. JavaScript, Rust compilation/tests
and the two browser lanes have their own independent switches described below.
The four job names, permissions and timeouts are unchanged; the main scanner
uses the same pinned x64/ARM64 Gitleaks archives as the boundary. Disable the
expanded switch to restore hosted routing for new runs; already queued jobs
do not automatically move pools. Run `node --test scripts/check-expanded-ci-routing.test.mjs`
for routing regressions. These tests are not real ARM64 workload or teardown
qualification, which is required before enabling the switch.

### Protected-main manual CI

The existing lane-specific switches also cover 31 job definitions on an explicit
`workflow_dispatch` of protected, current `main`: 20 direct Public Build jobs,
the five Browser jobs, Auth Email, Controller database tests, the Git conflict
fixture, and npm Select, Version and Pack. No new switch enables unrelated lanes.
These manual routes require the canonical repository and ID, private visibility,
the exact defining workflow ref on main, and workflow SHA equal to the event SHA.
Other branches, public visibility, unrelated callers and disabled switches retain
the original hosted selection.

Browser permits either its direct manual workflow or the existing exact Public
Build caller. GitHub's [reusable-workflow context](https://docs.github.com/en/actions/reference/workflows-and-actions/reusing-workflow-configurations#github-context)
belongs to the caller; these two cases therefore have different run paths and job
names. Admission must distinguish them explicitly and retain exact-attempt callee
metadata and both workflow pins for the Build case.

Every manual job uses the existing Linux ARM64 main group and unique
repository/run/attempt/job label, with its unchanged commands, resource profile,
timeout and cleanup. The manager must independently re-read protected main and
reject a dispatch whose event SHA is no longer current; inputs cannot choose an
alternate source. The six reviewed workflow pins and exact manual tuples must be
enrolled before activation, including the standalone Browser workflow identity.
Source tests are not a cold workload or cleanup qualification.

Npm Version retains its existing exact-main freshness check before exposing the
version bot credential; this route is not credential-free. Npm Publish still uses
its original hosted runner and trusted-publisher OIDC. Image publication retains
its independent BUILD route. No schedule, PR, automatic route or release authority
is broadened by these manual additions.

`node --test scripts/check-manual-ci-routing.test.mjs` exercises the real selectors
and npm preflights and reconstructs all six complete preceding workflows.
It is also imported by the existing expanded-CI test entrypoint. The preceding
automatic-route tests use only that finite inverse; their original expectations
and byte hashes remain, alongside raw old/new selector equivalence checks.

The separate, default-off `CI_PUBLIC_CONTROL_SELF_HOSTED=true` switch covers
four protected-`main` push jobs: npm `select` (15 minutes, suffix
`public-npm-select`), npm `version` (15 minutes, suffix `public-npm-version`),
npm `pack` (25 minutes, suffix `public-npm-pack`) and the
image coordinator (7 minutes including the arm64 step, suffix `public-image-coordinator`). All require the
canonical private repository and repository ID, a protected main ref and their exact main workflow ref. They use
the disposable Linux ARM64 main group and per-run/attempt labels above. Public
visibility, PRs, forks, schedules and unsupported events retain
`ubuntu-24.04`. The three npm jobs also support the manual route above;
the image coordinator's scheduled/manual BUILD route is separate.

This source routing is not runner admission or a successful publication proof.
Before enabling it, provisioning must independently authenticate each exact
workflow/job/event tuple, install and qualify its baseline tools (`gh` for
Select, Version and the coordinator, plus `jq` and GNU `date -d` for the coordinator), and prove cold job
execution and teardown. The first steps fail closed on missing tools, wrong
source identity or a nonisolated runner; they do not install dependencies.
The npm selector retains read-only repository access. The coordinator retains
its existing GitHub-token `actions: write` permission to dispatch the two fixed
publishers, without receiving package, registry or production credentials.
Pack retains read-only actions/repository permissions and its exact selected
publish plan, package tests, pack verification and immutable artifact upload.
Its non-root Node22 preflight requires only the existing baseline tools; the
unchanged setup step then selects Node24 for the pack commands. It does not
receive npm OIDC or the version bot's credential. Version retains its existing
bot credential only in its two original steps, so this lane is not credential-free.
Before those steps, a fresh read must prove the event SHA is still protected main
and the checkout is exactly that SHA. API failure, source drift or failed runner
qualification prevents bot exposure. The original hosted fallback is unchanged.
This source-only route still needs exact runner admission and real cold
execution/cleanup qualification. npm publish remains hosted with its existing
trusted-publisher OIDC authority. A push coordinator can defer while Build is
incomplete. Its scheduled/manual follow-up and the image publishers have the
separate optional BUILD route below; the push-only control switch does not
enable that route. No `workflow_run` trigger is added. Run the source/fixture regressions with:

```bash
node --test scripts/check-public-release-workflows.test.mjs scripts/check-expanded-ci-routing.test.mjs
```

`TRUSTED_AMD64_BUILD_RUNNER_MODE=self-hosted` independently selects the
organization group `instafy-trusted-build` and static labels
`self-hosted`, `Linux`, `X64`, `instafy-build` for all four jobs in each exact-main
production image publisher, plus scheduled/manual image reconciliation. The
arm64 runtime lane, `publish-runtime-agent-multiarch.yml`, has no such route and
always runs on GitHub-hosted runners. The canonical
repository ID must still be private; main must be protected and the workflow
ref and source SHA must match. Manual requests must name that same source SHA.
PRs, forks, public visibility, other refs and a disabled/unset switch retain
their original hosted runners. The existing isolated ARM64 push coordinator
route takes precedence and is unchanged. This BUILD route uses trusted,
ephemeral jobs with the existing Docker-capable build profile; its static labels
are placement, not a claim of VM or network isolation.

The seven service cells, the two amd64 runtime cells, original 30/75-minute
limits, approval, scan-before-login gates, immutable manifests, GitHub-token
permissions and provenance settings are unchanged. The production runtime
publisher builds amd64 only; on BUILD its scanner uses the pinned x64 Trivy
binary. The arm64 cells run in the hosted multi-arch lane (see
[Runtime image release lanes](#runtime-image-release-lanes)). Hosted runner
matrix selections and scanner pins are unchanged. The five-minute
coordinator never waits for child publishers, so it releases a shared BUILD
runner before those jobs need it.

Debian service final stages explicitly refresh inherited security packages and
check distribution-specific minimum versions after installation. Installing an
unrelated package can leave inherited packages unchanged. Both releases
refresh `passwd` from the Debian shadow package. Bookworm also refreshes
`login` from shadow. Trixie refreshes `login.defs` from shadow and keeps
`login` in the util-linux group. The Trixie runtime uses the same checks.
Keep the `1:` epoch in both shadow version checks so an older release
cannot pass the comparison.
`node --test scripts/check-production-image-inputs.test.mjs`
checks every Debian publisher cell plus the standalone speech-host image.
The Alpine provider-service image installs musl, zlib, OpenSSL and the Docker CLI
toolchain at minimum versions (`"name>=${*_MIN_VERSION}"`), never exact pins:
Alpine drops a package's previous `-rN` build from its index when it rebuilds
the package, so an exact pin stops resolving and fails every publish. The same
test requires a floor for every package that stage installs, rejects exact and
fuzzy pins, and holds each floor at the last known-fixed version, so lowering
one fails too.
These source checks do not replace the unchanged scan-before-publication gate.

Self-hosted amd64 image cells select the digest-pinned **amd64** BuildKit
v0.32.2 image, even when the Docker daemon itself is ARM64. This lets a
Rosetta-enabled Docker VM use its registered x86 translator. An ARM BuildKit
daemon can fail its x86 capability probe and silently inject its bundled QEMU
instead; a Rust compiler crash mentioning `/dev/.buildkit_qemu_emulator` is
evidence of that fallback, not proof of an application defect. ARM image cells
and hosted builders keep their native/default builder. This selection does not
install Rosetta or make an unsupported host compatible. Qualify each runner
with an actual target compiler build and execution before enrollment; a builder
label or `buildx inspect` alone is insufficient. Do not restart the Docker VM or
change system-wide emulation while image jobs are active.

Image builders remain ephemeral on every runner: retaining Docker volumes would
violate the current BUILD runner's clean-daemon admission check. The runtime
publisher keeps its layer cache in a registry package instead (see
[Runtime image layer cache](#runtime-image-layer-cache)). Its export runs the same
way on hosted and BUILD runners, is bounded by a shell timeout and only warns when
it fails. Compilation, image loading, security scans, registry pushes and manifest
checks still fail closed. The services publisher uses no layer cache.

Before enabling this route, an operator must deliberately enroll this repository
and these three exact `@refs/heads/main` workflow refs in the BUILD group's
protected workflow allowlist and its existing registration policy. Qualify actual
Buildx builds and Trivy scans for the amd64 platform, at least 20 GiB free disk,
artifact commands and ephemeral cleanup on that profile. Source tests do not
prove physical capacity or successful image publication. Disable the switch to
restore hosted selection for new runs; queued jobs do not move automatically.

The version freshness regressions use credential-free Bash fixtures and an offline
`jq` projection of inert branch responses; both tools must be installed locally.

The path-filtered `Public Git Conflict Contract` has its own default-off
`CI_GIT_CONFLICT_SELF_HOSTED=true` switch. Only same-repository, non-fork PRs to
`main` and protected `main` pushes while this repository is private may select
the disposable Linux ARM64 pool. Exact-main manual runs use the route above;
public visibility, forks and unsupported events retain `ubuntu-latest`.
It uses the same trust-specific groups and
per-run/attempt label format above, with literal suffix `deterministic-conflict`.
The first step checks the isolated runner prerequisites before an exact-event,
non-persistent checkout. The five-minute `Deterministic conflict fixture` keeps
its read-only permission and original local Git conflict/rebase/push assertions.
Run `node --test scripts/check-git-conflict-ci.test.mjs` for routing and fixture
regressions; the workflow runs these tests as well. Enabling this switch still
requires independently reviewed exact-workflow admission and an actual cold
job/cleanup proof. It enables no release job.

The trusted gate rejects unreviewed environment templates, live
environment/auth files, private-only package/product markers, personal paths,
private hosts/networks, browser-exposed service-role names, token prefixes,
symlinks, Git LFS indirection, unexpected Git index modes, unknown or repinned
submodules, invalid UTF-8, and every unknown binary/archive. The policy
allowlists exactly 16 inert environment templates, the reviewed Codex gitlink
object, and 74 binary path/SHA-256 pairs. Marker matching covers paths, ordinary
UTF-8, common UTF-16/UTF-32 layouts, and bounded recursive URL, Base64, and hex
decoding for the private product marker.

Pinned Gitleaks 8.30.1 scans the candidate with path-aware rules and scans a
second path-independent stream of tracked bytes so inherited global filename
allowlists cannot hide secrets in files such as lockfiles or SVGs. It traverses
one archive level and three decoding levels, uses an empty ignore file,
disables inline allowances, has no target-size skip, redacts findings, and
fails on timeout. Protected `main` repeats the current-tree and introduced
history scans as defense in depth.

`.github/CODEOWNERS` assigns **all paths** to the existing trusted code owners,
`@instafy-bot` and `@instafy-bot-2`, including every explicit workflow/action and
boundary-control entry. CODEOWNERS uses the last matching rule, so those entries
must retain both owners. Outside contributions, including
ordinary product changes and edits to CODEOWNERS itself, need an applicable
owner's review. GitHub uses CODEOWNERS from the target branch, so a PR cannot
remove its own review requirement. Either trusted bot can approve the other's
PR or an outside contribution after reviewing it; GitHub does not allow a PR
author to approve their own PR.

Keep the blanket required-approval count at **zero**, code-owner review
**enabled**, and all required CI checks intact. Zero blanket approvals and
CODEOWNERS membership do not by themselves exempt a bot-authored PR from review.
The public repository's review-only ruleset marks `instafy-bot` as **exempt**
and retains `instafy-bot-2`'s **pull-request-only** exception. GitHub's
[exemption mode](https://github.blog/changelog/2025-09-10-github-ruleset-exemptions-and-repository-insights-updates/)
skips that ruleset for the exempt actor instead of requiring an explicit bypass;
it does not create a self-approval or a bypass audit entry. A separate active
`main-requires-pull-request` ruleset has **no bypass actors**, so the review
exemption does not permit direct pushes. Required CI, the merge queue and
conversation resolution stay in separate branch protection. Branches no longer
need to be up to date with `main`: the queue tests each pull request on top of
current `main` and any pull requests queued ahead of it before it merges.

This permits an explicitly authorized merge of a trusted bot's own changes
after review and exact-head CI, without fabricating an approving review. Do not
extend the exemption to CI, the PR requirement, release tags or deployment.
GitHub grants the exception to the acting account, not to a PR author: operators must still
require a trusted owner's approval for outside-authored changes. Never re-author
outsider changes as a bot PR or add an auto-approve Action to evade review. A new
trusted bot identity requires an explicit ownership-policy review; a name ending
in `[bot]` does not confer trust.

For a trusted bot's own feature or bugfix with merge authorization, finish
local validation and the existing review while the PR checks run. Mark the
draft ready as soon as the change is ready to ship. Verify the repository,
author, base and full reviewed head again. Set `REVIEWED_PR` to the PR number
and `REVIEWED_HEAD` to that full commit SHA. When required checks are pending
and no other blocker exists, request ordinary auto-merge on that head.

```bash
gh pr merge "$REVIEWED_PR" --repo instafy-dev/instafy --auto --squash \
  --match-head-commit "$REVIEWED_HEAD"
```

Independent PRs can each do this without waiting for earlier ones to merge.
Avoid updating a branch just because another PR landed. The queue checks the
combined result. Handle real conflicts and failed checks on the affected PR.
Check the PR's auto-merge request, queue entry and eventual merge separately
before reporting its status. A new head needs fresh validation.

When several agents share a bot account, give each branch one writer.
Keep the handoff tied to the repository, PR number, base commit and
reviewed head. Sharing a login does not transfer ownership of a change.
Use the PR and the queue entry as the shared record. Check them before
retrying a request, especially after a timeout.

| Current evidence | Author's next step |
| --- | --- |
| Another PR merged while this head was waiting | Leave the head alone. Let GitHub test the combined merge group. |
| Auto-merge already enabled or queue entry present | Observe that request. Do not refresh, push to, withdraw or resubmit another writer's branch. |
| Git reports a content conflict | Resolve it on the owning branch after confirming that no queue entry or outstanding request remains. Review both sides, rerun affected tests and hand off the new head. |
| A combined check failed | Inspect the failing group and identify which change needs repair. Do not retry an unchanged failing head. |
| PR merged | Record the merge commit. Publication and deployment need their own evidence. |

For a read-only check, set `REVIEWED_PR` to the PR number and run

```bash
gh pr view "$REVIEWED_PR" --repo instafy-dev/instafy \
  --json state,baseRefOid,headRefOid,mergeable,mergeStateStatus,autoMergeRequest,mergeCommit
gh api graphql -F number="$REVIEWED_PR" -f query='
  query($number: Int!) {
    repository(owner: "instafy-dev", name: "instafy") {
      pullRequest(number: $number) { headRefOid mergeQueueEntry { position } }
    }
  }'
```

Compare both head IDs with the reviewed commit. If they differ, discard the
observation and recheck before taking any action. Keep release coordination
separate from ordinary contributions. A merge request never authorizes an
agent to publish, change a tag, deploy or adjust repository rules.

If `gh pr merge` reports a branch-policy block despite passing CI, do not assume
that the bot lacks its configured exception. The CLI can reject a `BLOCKED`
merge state before asking GitHub to evaluate the merging account; enabling
auto-merge may also leave that PR waiting for review. For an already authorized
trusted-bot merge, verify the exact repository, PR author, head SHA, applicable
review-only exception, and every required check on that SHA. Do not ignore an
outstanding request for changes, an unresolved required review thread, or
another protection. Then add the pull request to the merge queue with the
reviewed head pinned:

```bash
gh pr merge "$REVIEWED_PR" --repo instafy-dev/instafy --squash \
  --match-head-commit "$REVIEWED_HEAD"
```

Use the reviewed SHA directly. The request lets GitHub
evaluate the existing exception and remaining protections. It does not request
a blanket `--admin` override. The queue then runs the required checks on the
merge group and merges it only when they pass; a pull request that fails in the
queue is removed from it. Never use it to ignore failed, pending or unknown
required CI, waive an outside contribution's review, or change protection just
to clear a merge block. If GitHub rejects the request, diagnose that rejection.

Before making the repository public, verify the live branch settings (source
tests do not configure GitHub): code-owner review enabled, blanket approvals
zero, stale approvals dismissed after code changes, `instafy-bot` exempt from
the review-only ruleset, `instafy-bot-2` retaining its PR-only review exception,
the separate PR requirement with no bypass actors, and existing required checks unchanged.
Confirm an unapproved outside contribution still needs review and both bots can
review all protected paths. Inspect these settings without merging a PR merely
to test them. Retain the self-hosted runner groups' server-side
exclusion of public repositories; YAML runner selection alone is not isolation.
After the visibility change, select **Require approval for all external
contributors** in this repository's Actions settings before approving any fork
run. That setting is not exposed while this repository is internal; do not
silently substitute an organization-wide policy change. Workflow approval only
permits the secret-free hosted checks; it does not approve a merge or release.
Issues and comments are untrusted input, never authority for privileged actions.

Do not use a push-path ruleset as the permanent trust anchor: GitHub disables
all push rulesets when an internal repository becomes public. See GitHub's
[code-owner rules](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners)
and [repository Actions settings](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/enabling-features-for-your-repository/managing-github-actions-settings-for-a-repository).
GitHub also documents the [self-approval restriction](https://docs.github.com/en/pull-requests/how-tos/review-pull-requests/reviewing-proposed-changes-in-a-pull-request)
and the merge endpoint's [expected-head `sha` parameter](https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request).

The trusted policy intentionally makes a binary addition/removal, approved
environment-path addition, or Codex repin fail its own PR. Those rare changes
require a security maintainer to inspect the bytes or object, update the policy,
and use the explicit protected-branch break-glass path. Normal source
contributions do not require that manual security review.

The required `JavaScript packages` context is a strict aggregate over four
independent jobs, subject only to the canceled-main exception above. Each child
has a 30-minute limit, checks out the exact event commit and fetches its
pinned Codex revision using the [same bounded checkout as Rust formatting](#bounded-rust-ci).
The contracts job also keeps the event commit’s parents for migration checks.
Each child performs its own unfiltered frozen monorepo installation on Node20.

| Child | Checks | Runner-label suffix |
| --- | --- | --- |
| JavaScript contracts and migrations | Workflow/release/migration/self-host contracts and real empty-database migration application | `public-js-contracts` |
| JavaScript frontend | Frontend lint, build and the complete unit suite | `public-js-frontend` |
| JavaScript CLI and provider contract | CLI package artifact and every CLI test file, each named by a reviewed step; provider-contract packing | `public-js-cli` |
| JavaScript Desktop and runtime | Runtime helper build/tests and complete Desktop build/tests | `public-js-desktop` |

Each file in `packages/instafy-cli/test` is named by a reviewed step of the CLI child, or is on a short
manual list in `scripts/check-javascript-ci.test.mjs`, which fails when a file is in neither.
The manual list holds the suites that need a live tunnel (`pnpm --filter @instafy/cli test:live`) or a
real controller and tunnel broker (`pnpm test:cli:tunnel:e2e`). The CLI's browser cases use Chrome when
the runner has one and skip otherwise. A new CLI test file is added to a step with its hash and a
reviewed comment, and the three `build.yml` pins are taken again.

The frontend's unit suite also builds every page under `packages/frontend/tests/fixtures` that has its
own `vite.config.ts` (`tests/unit/fixturePages.test.ts`). It fails when a page's stand-in for an app
module lacks a name that a component imports, because the browser would then show a blank page. It opens
no page, so an error in a page that is running still shows only in a browser.

Each tracked `scripts/**/*.test.mjs` file is named by a workflow, directly or by a folder glob, or is
imported by a test file that is, or is on the short manual list in `scripts/check-script-tests-ci.test.mjs`
with its one-line reason; that test fails when a file is in neither, or when a manual entry is gone or
also run. A new hermetic script test joins the contracts child's "Test public migration and self-host
contracts" step and `ADDED_BUILD_CONTRACT_TESTS` in `scripts/lib/buildContractTestsBaseline.mjs`, which
the `build.yml` pins strip, so no pin is taken again.

The Desktop test script installs the locked Electron binary once, with the
package's own `install-electron`, before `node --test` starts. Electron 42 and
newer download the binary on the first `require("electron")`, `node --test`
runs each test file in its own process, and several Desktop test files load
modules that require Electron. Without that single install, those processes
extract into the same `dist` directory at once and intermittently fail with
`File exists (os error 17)` or `No such file or directory (os error 2)`.
`node --test scripts/check-javascript-ci.test.mjs` pins the order.

The aggregate keeps the existing required name and fails if any fixed child
fails, times out, is cancelled, skipped or missing. It receives no repository
credentials and checks out no source. Its own label suffix is
`public-js-aggregate`, with a five-minute limit; it starts only after the child
jobs end, so it does not occupy a worker while waiting for another worker.

All five jobs default to hosted Ubuntu. The independent
`CI_JAVASCRIPT_SELF_HOSTED=true` switch selects isolated Linux ARM64 workers
only for private, same-repository PRs to main and protected-main pushes, using
the same group and per-job identity rules above. Neither the bootstrap switch
nor the expanded four-job switch enables these jobs. Exact-main manual dispatches
use the route above; other manual refs, forks and public visibility stay hosted.
Use canonical lowercase switch values.

Do not enable this switch until the manager admits all five exact job names,
labels and time budgets from the reviewed protected-main workflow. Its
existing 35-minute worker lifecycle may be retained; publication, migrations
outside the disposable fixture and credentials remain out of scope. Before
checkout, workers verify their native Linux ARM64 identity and ephemeral
marker; the migration child additionally checks a real Linux ARM64 Docker
daemon. Image acquisition needs a guest-owned Docker daemon configured to use
the restricted egress proxy. Node20 downloads, including Desktop speech assets,
must support that proxy without disabling TLS verification. Every child still
installs the full workspace, including approved dependency build scripts.
Splitting the source is not proof that cold installation/builds finish within
30 minutes: each actual ARM64 workload and complete cleanup needs qualification.
Disable the JavaScript switch to restore hosted selection for new runs;
already queued runs do not change runners. No required-check rule changes
are needed. Run `node --test scripts/check-javascript-ci.test.mjs` for routing,
coverage and aggregate regressions; these are not live workload qualification.

### Bounded Rust CI

`Rust formatting` checks every `packages/*/Cargo.toml` with
`cargo fmt --all --manifest-path "$manifest" --check`. Initialize the pinned
Codex source locally with `git submodule update --init codex` first. Cargo can
otherwise pass while omitting Codex path dependencies.

In CI this job reads the `codex` gitlink from the exact checkout and fetches
only that revision from the public Codex repository. Each fetch has 60 seconds
plus a five-second termination grace period. A failed transfer gets one retry
in a fresh directory. A missing gitlink, a different revision or a missing
Codex core manifest stops the job before formatting.

`Rust packages` and `Rust tests` retain their existing check names as strict
five-minute aggregates. The first requires all five compile-check children;
the second requires all six test children. Each child is independent, uses
the same exact event commit and recursive submodules, and has a 30-minute
limit, except `Rust test runtime agent`, which retains the 45-minute limit
set when its setup, code-mode host build and serial suite took 24 to 30 minutes.
Missing, skipped, cancelled or failed children fail the corresponding
aggregate. Aggregates have no repository permissions or checkout and are
scheduled only after their children finish; they do not hold a worker while
waiting for other workers. Only the canceled-main exception above skips them;
pull requests and manual runs retain always-run, fail-closed aggregation.

| Child | Preserved commands | Runner-label suffix |
| --- | --- | --- |
| Rust check runtime controller | Controller `cargo check --locked --all-targets` | `public-rust-check-controller` |
| Rust check runtime agent | Agent `cargo clippy --locked --all-targets -- -A clippy::all -D dead_code -D unused_imports` | `public-rust-check-agent` |
| Rust check git service | Git service `cargo check --locked --all-targets` | `public-rust-check-git` |
| Rust check runtime provider | Provider service `cargo check --locked --all-targets` | `public-rust-check-provider` |
| Rust check tunnel broker | Tunnel workspace `cargo check --locked --all-targets` | `public-rust-check-tunnel` |
| Rust test runtime contracts | Complete runtime-contracts suite | `public-rust-test-contracts` |
| Rust test runtime agent | Codex code-mode host build, then agent `--no-run` and two parallel groups on the same runner. One runs `--lib --test controller_client --test provider_mcp`, the hermetic local-engine turn targets and `run_instructions`. The other runs three `proxy_retry_budget` models and `proxy_integration` once per filter. All but `run_instructions` use `--test-threads=1`. | `public-rust-test-agent` |
| Rust test OpenAI proxy | Complete openai-proxy-server suite | `public-rust-test-proxy` |
| Rust test origin server | Complete origin-http-server suite | `public-rust-test-origin` |
| Rust test git service | Complete git-service suite | `public-rust-test-git` |
| Rust test tunnel broker | Complete tunnel-broker workspace suite, `--locked` | `public-rust-test-broker` |

The runtime-agent job requires a successful `scripts/fetch-rusty-v8.sh` before
building the code-mode host. A failed transfer or checksum check stops the
step even if a cached host is present.

On GitHub-hosted runners, this job includes the verified Codex gitlink,
[cache helper](../scripts/ci-codex-cache.mjs) and contents of the Codex Rust
tree in the existing compiler and lockfile cache key. The key also includes
the runner image identifiers when available. Only an exact hit with both
image identifiers and a matching build record can reset the modification times of those
sources and directories. This avoids rebuilding path dependencies when a
fresh checkout changes timestamps, including directories watched by Cargo
build scripts. A cold build or unidentified runner image retains checkout
times. A missing or mismatched record on an exact hit stops the job. Cargo
still checks its own build outputs. The helper also verifies the paths and
bytes of package lockfiles before using a restore. Hosted main checks the
sources and locks again after both test groups pass, before saving a new
cache. Other refs only restore.
The first run with a new key needs a cold build.

After `--no-run` compiles all targets, the proxy group runs the default model,
then `INSTAFY_TEST_CODEX_MODEL=own-ai-default` (`OWN_AI_DEFAULT_MODEL_ID`) and
`INSTAFY_TEST_CODEX_MODEL=gpt-5.5` before the integration filters. Those tests
all stage the same code-mode host and must run in sequence. Each group stops
on its own first failure. The step waits for both, prints the proxy log and
fails if either group failed.

Dead code and unused imports fail the Rust lanes. Every lane but runtime-agent's
sets `RUSTFLAGS="-D dead_code -D unused_imports"`. runtime-agent's check lane
denies the same two lints with `cargo clippy --all-targets -- -A clippy::all -D
dead_code -D unused_imports` instead: Cargo passes RUSTFLAGS uncapped to path
dependencies, so it would also lint the Codex crates under `codex/`, while clippy
lints only runtime-agent itself, and runtime-agent's test lane links with lld on
self-hosted Linux only while RUSTFLAGS is unset. No `Cargo.toml` or crate root
denies them, so local builds and the Desktop release build still only warn. The
clippy step builds default features, so code behind `code-mode-host` is not linted
there. In `packages/runtime-agent`, `cargo clippy --offline --locked --all-targets
-- -A clippy::all -D dead_code -D unused_imports` reproduces it; in another crate,
`RUSTFLAGS="-D dead_code -D unused_imports" cargo check --offline --locked
--all-targets` reproduces its check lane.

rustc counts every item a library crate exports, through pub modules or a
re-export, as used. So the gate reports dead private and `pub(crate)` items, and
pub items that nothing exports, but never an uncalled exported one.
runtime-agent's `lib.rs` declares most of its modules `pub`, so an uncalled pub
function in one of them passes the gate; finding that code still takes an audit.

Every module that `packages/runtime-agent/tests/proxy_integration.rs` declares, and
every test at its top level, runs under one filter of the runtime-agent test step or
is named in `scripts/check-rust-ci.test.mjs` with the reason it does not: the five
live probes need a switch and the machine's Codex login, the shared code-mode host
support module's one test runs with `proxy_retry_budget`, and the module with plain git
for the fixtures holds no test. The live probes run on a
thread with a 16 MiB stack, so a hand run reaches its switch in a debug build. The two
embedded-proxy cases (`codex_embedded_`) stage the code-mode host for the own-AI
default, the code-mode-only model the runtime falls back to for a job that names no
model, as theirs do not, so a local run needs the host built first.
`isolated_tool_workers::` runs its workers' tools in
Codex's sandbox: Seatbelt on macOS, and on Linux Codex's bubblewrap view, which needs
unprivileged user namespaces (GitHub's hosted Ubuntu runners, where the lane runs for
the public repository, allow them). That view starts from a private tmpfs root, where a
write outside the workspace lands in a throwaway file, so the module checks the
outside file from the host. That test fails when one is in neither, or when a
named one is gone or also run. It also fails when a filter matches no module
(`module::`) and no top-level test name, when a line of the step that names
`proxy_integration` is not exactly `cargo test --manifest-path
packages/runtime-agent/Cargo.toml --test proxy_integration <filter> --
--test-threads=1`, and when a `cargo test` there that runs tests does not name
each of its targets with `--lib` or `--test <name>`. A new module gets a filter
line, its assertions in `check-rust-ci`, and the three `build.yml` pins taken again.

The `native_compaction::` selector runs four isolated, localhost lifecycle
tests for ChatGPT streaming and API-key JSON responses through the real proxy.
They use inert credentials and temporary runtime homes to verify native compaction,
preference correction before the next sampling request, opaque checkpoint
preservation, and preference removal after cold rollout resume. Empty and corrupt
rollouts also verify that history is replayed before the first model request and
is not duplicated on the following turn. The selector does not include the
live-auth proxy integration tests.

The `native_images::` selector runs one isolated, localhost test with inert credentials. It
sends a turn with a downloaded chat image through the real proxy and checks that the image
reaches the provider once, as an `input_image` in the user message, and that a resumed
turn does not send it again.

All eleven original Cargo commands keep their repository-root working
directory. The check children now check all targets, runtime-agent's through
the clippy dead-code gate above, and the test children keep their arguments.
The contracts, proxy, origin and Git test jobs use Node 20 for the workflow
checks without installing workspace packages. The origin browser fixture
also runs JavaScript directly with Node. Only the runtime agent Rust tests
need the frozen pnpm install for their pinned Playwright fixture.
The later tunnel broker test child runs one `cargo test --locked` over the
broker workspace and, like the check children, needs no pnpm install or hosted
disk cleanup.
Stable native Rust and debug-info settings are unchanged. Each child has its
own target directory; Cargo caches are partitioned by job, operating system,
CPU architecture, the exact workspace Cargo lockfiles and the installed
compiler, with no cross-arch, old-lock or other-compiler fallback.
Self-hosted Rust compile/test children restore these caches
with the pinned restore-only action; they do not upload caches in a post-job step.
This keeps an optional large cache save from exhausting the job after its Cargo
checks pass. A cache miss still runs every command cold and must fit the same
job limit. GitHub-hosted children save only from `refs/heads/main` (pushes
and manual dispatches); pull requests and other refs use the restore-only step
and read main's entries, because PR-scoped entries would use the shared cache
budget yet serve only that PR. Keys include every `packages/*/Cargo.lock` with
no fallback, so a pull request that changes a lockfile compiles cold on each push
until it merges. Keys end with a fingerprint of `rustc -vV` from the child's own
`Set up stable Rust` step, because Cargo rebuilds in full a target directory
another compiler built: after a new stable release each child misses until its
next passing hosted `main` job saves a fresh entry, and pull requests compile
cold until then. The contracts lane's migration-image cache is split by ref only:
it saves from `refs/heads/main` on any runner, self-hosted included, and every
other ref restores only. Cargo caches hold only `~/.cargo/registry/index`,
`~/.cargo/registry/cache`, `~/.cargo/git/db` and the target directory; Cargo
re-extracts crate sources and does not compare file times under `CARGO_HOME`,
so cached registry and git dependencies stay fresh, while workspace and path
crates still rebuild. An uncanceled Build never ignores a test
failure, child cancellation or aggregate failure.
The existing unused-toolchain disk cleanup runs only on
GitHub-hosted images, never against a self-hosted host or guest image.

Only the self-hosted Linux `Rust test runtime agent` Cargo test step defaults unset
`RUSTFLAGS` to `-C link-arg=-fuse-ld=lld`; its scoped prerequisites already install
and verify `lld`. Explicit flags, including an empty opt-out, are preserved.
Hosted and non-Linux execution and other Rust children are unchanged. The default
retains the existing compiler driver and both full Cargo commands, including
compilation of every integration target before the database-free tests run.
It addresses a separately observed default-linker signal9 failure in that broad
compile path, which does not use the Shared fixture's JavaScript compiler helper.
Signal9 alone does not prove an out-of-memory cause. Cold completion and memory
use still require the real job; source regressions are not that qualification.

All thirteen jobs default to `ubuntu-latest`. Only the independent
`CI_RUST_SELF_HOSTED=true` switch may select isolated Linux ARM64 workers, for
private same-repository PRs to `main` and protected-main pushes. It uses the
same trust-specific organization groups and per-run, per-attempt, per-job
labels as the JavaScript split. The aggregate suffixes are
`public-rust-check-aggregate` and `public-rust-test-aggregate`. Other switches
do not enable Rust compilation or tests; Rust formatting remains separately
controlled by `CI_EXPANDED_SELF_HOSTED`. Exact-main manual dispatches use the
route above; forks, public visibility and unsupported contexts keep hosted runners.

Do not enable this switch before independently enrolling the reviewed workflow
and all thirteen exact job identities in the runner manager. Its existing
35-minute worker lifecycle remains sufficient only if the actual cold setup
and each full child workload fit their allotted window; the runtime agent test
child's 45-minute limit is longer than that lifecycle. Before checkout,
self-hosted children require non-root Linux ARM64, Node22, the ephemeral marker,
no private environment directory, and native Rust/C build tools. Those checks
do not prove that native libraries, downloads or workload timings are ready.
Each self-hosted child then installs the fixed missing native package set
(`clang`, `lld`, `cmake`, `libcap-dev`, `protobuf-compiler`) in a visible,
five-minute GitHub step inside the child's job limit. The package list
stays unchanged. The install waits at most 120 seconds for the
DPkg lock if Ubuntu's automatic updater is finishing; it never deletes lock
files, kills the updater or skips package verification. Lock exhaustion still
fails within the existing five-minute step. Hosted jobs and
aggregates do not run that step. The manager must first qualify only APT's
fixed proxy configuration in the fresh guest; package installation stays in
the workflow, without changing the base image, repository trust or TLS rules.
The corresponding qualification resource profile is 8GiB/two CPUs and two
parallel Cargo jobs for these ten children only; aggregates and unrelated
jobs retain their existing resources. That configuration is not compile or
memory evidence.
Qualify each real cold ARM64 compile/test, Cargo and Node20 proxy downloads,
memory/disk use and complete guest teardown first. A split or a warm cache hit
is not that qualification; never reduce the test selection or ignore a timeout
to make a job green. No database, provider, signing or release credentials are
introduced by this lane.

The same compiler-cache policy applies to the Shared Browser children and
Controller database tests: self-hosted runs and refs other than `main` restore
only, and only hosted `main` runs save; the Shared Browser profile child never
saves (see below). Both workflows include the installed `rustc -vV`
fingerprint in their Cargo cache keys. A stable Rust update therefore allows
a new entry even when the lockfiles are unchanged. The first run with a new
key must still build cold. Their pnpm caches are unchanged. Shared Browser no longer
restores the standalone migration-image cache (see below). Cache restoration
is an optimization, not evidence that a cold workload has passed.

Disable the Rust switch to restore hosted selection for new runs; already
queued jobs retain their selected pools. No required-check rule changes are
needed. Run `node --test scripts/check-rust-ci.test.mjs` for the exact command
inventory, routing and strict aggregate regressions. These source tests do not
run Cargo or establish real ARM workload completion.

The empty-database test
prefetches its digest-pinned Postgres image with bounded retry/backoff and then
disables implicit pulls; image acquisition may retry, while container, SQL, and
schema-verification failures remain fatal. The Go and Rust jobs test
the public service packages directly. The browser lanes below run real browser
processes separately from frontend unit tests. The Shared Browser job also
runs one signed-in Studio journey against real local authentication, the
controller, and runtime agent. Cloud-provider allocation, model-driven
browsing, and cross-user collaboration remain outside these public checks.

Environment-gated suites remain non-required:
- payments
- voice / speech / desktop voice
- private GitHub / secrets-dependent flows
- other packaged-release Desktop and hardware-specific smokes

Stripe-backed payment tests are opt-in and require test-mode Stripe credentials. They are not part
of the default public CI gate.

Automation browser cleanup:
- repo-launched Playwright Chromium sessions now run under `tmp/automation-browsers`
- the Playwright wrapper and smoke scripts clean up those owned browser trees on normal exit, failures, and handled interrupts
- if a prior run was killed hard and left owned automation browsers behind, run `pnpm test:automation:cleanup`

For the full-stack suites, run the local stack first:
- `pnpm stack:up`
- `pnpm stack:down` when finished.

## Runtime image release lanes

The runtime-agent image is published in two lanes, so an arm64-only problem
(such as a Debian security update that reaches arm64 hours after amd64) can no
longer hold a backend release.

- **Production, amd64.** `publish-runtime-agent.yml` builds, scans and pushes
  the base and webdev images for `linux/amd64` only, then seals
  `runtime-agent-release-manifest` with those scanned single-platform digests
  (schema v1, unchanged keys). Every production host is amd64, and release
  consumers read only this workflow's artifact. The run pushes only the
  `<sha>-linux-amd64` architecture tags; it creates no multi-arch index and
  refuses `update_channel_tags=true`.
- **Best effort, arm64.** `publish-runtime-agent-multiarch.yml` binds to the one
  sealed first-attempt production run for the exact current main and checks
  that its manifest archive matches the recorded artifact digest. It then builds,
  scans and smokes the base and webdev images natively on `ubuntu-24.04-arm`,
  re-scans the two reused amd64 digests straight from the registry
  (anonymously, same pinned Trivy, flags and
  [scan exceptions](#image-scan-exceptions)), and only then creates the `<sha>`
  and `webdev-<sha>` indexes. Each index must hold exactly the sealed amd64 image
  and this run's arm64 image. It seals `runtime-agent-multiarch-manifest`
  (`kind: runtime-agent-multiarch`, with the production run ID, its manifest
  digest and every index and child reference) and, like production, refuses a
  second successful publication for the same commit. Its arm64 and assemble
  jobs refuse a re-run attempt before anything is pushed, so "Re-run failed
  jobs" cannot reuse an earlier approval; a fresh dispatch is the only retry.
  It never rebuilds amd64.

`continuous-image-publication.yml` runs the arm64 lane as a third lane, as the
last step of a pass. It dispatches only when that pass found the production
runtime manifest sealed, no arm64 run for the commit is active or sealed, fewer
than four arm64 runs have failed for it, the production release is exactly one
successful first-attempt run (the only kind the arm64 workflow can bind to),
and main still equals the commit. So a commit gets at most four arm64 runs:
the first attempt and three retries. Any unsuccessful run counts, including a
cancelled one or a rejected `ghcr-release` approval; each run needs its own
approval. Because the coordinator does not wait, the first dispatch comes in the
pass after production seals, and each retry in a later pass (a push, a Build
completion or the six-hourly schedule), so four attempts on a quiet main can
span about a day.

A sealed but expiring multi-arch manifest, an exhausted retry cap, a production
release the lane cannot bind to, an arm64 run active for more than six hours
(usually an approval nobody gave) or any API error ends in a `::warning::` and a
summary line, never a failed pass. The step writes only its own `multiarch_*`
outputs and its script always ends with status 0; the runner also bounds the
step to two minutes with `continue-on-error`, so even a stalled API call cannot
fail the pass. The job's timeout is the production steps' five minutes plus
those two. Once four runs have failed, the summary reads "arm64 lane exhausted
for `<sha>`; production unaffected; dispatch
`publish-runtime-agent-multiarch.yml` manually". A manual dispatch, after fixing
the cause, is the only further attempt for that commit. The lane serves only
current main: a commit that main moved past before its arm64 lane succeeded
keeps amd64-only tags.

Consequences for consumers:

- Only the digests in a sealed manifest are release authority. Every tag is
  pushed before its run seals, so a failed attempt can leave a `-linux-<arch>`
  tag behind, and a failed multi-arch attempt can leave `<sha>` or
  `webdev-<sha>` pointing at an unsealed index until a later attempt re-points
  it.
- `<sha>-linux-amd64` and `webdev-<sha>-linux-amd64` exist for every published
  commit; the multi-arch `<sha>` and `webdev-<sha>` tags may lag or be missing.
  The pull-request runtime browser smoke therefore pulls
  `webdev-<sha>-linux-amd64`, which may come from an attempt that scanned and
  smoked the image but did not seal.
- The two halves of an index are scanned at different times; the amd64 re-scan
  before assembly keeps both at the same database standard.
- The `latest`/`webdev` channel tags still move only on an explicit
  `update_channel_tags=true` dispatch, now of the multi-arch workflow. The
  coordinator always dispatches it with `false`, and its once-per-commit seal
  then blocks a later dispatch for that commit. A separate path that promotes
  channel tags from a sealed multi-arch manifest without rebuilding is a
  follow-up.

`node --test scripts/check-image-coordinator.test.mjs` runs the coordinator's
real step Bash against inert fixtures, including a replay of an arm64-only scan
lag (production seals and ships while arm64 fails three times, then the fourth
arm64 run seals), the retry cap, and the CI decision over a commit's push and
merge-queue Builds.
`node --test scripts/check-runtime-multiarch-workflow.test.mjs` runs both
runtime publishers' binding, verification, assembly and re-scan steps against
stub `gh`, `docker` and `trivy`.

## Nightly image scan

`.github/workflows/image-scan.yml` builds and scans every image the
protected-main publishers release, so a broken input surfaces before a release
rather than during one. It covers the two amd64 runtime cells of
`publish-runtime-agent.yml` (base and webdev on `ubuntu-24.04`), the two arm64
runtime cells of `publish-runtime-agent-multiarch.yml` (base and webdev on
`ubuntu-24.04-arm`) and the seven services of
`publish-production-services.yml` (amd64). Both the scan and the publisher
run up to four services at a time so the longer controller build can overlap
the other six. Each release still owns the publication lock until all seven
services finish and its manifest is sealed. Each cell uses the publisher's
Dockerfile, target, platform and build arguments, the same pinned Trivy binary
and the same blocking scan: vulnerabilities and secrets, HIGH and CRITICAL,
fixed versions only, and no ignore file other than the dated
[image scan exceptions](#image-scan-exceptions). Webdev cells also run the Shared Browser
start check that publication requires. The runtime build reads the publisher's
layer cache anonymously and always rebuilds the final stage, so OS and npm
packages are as current as a release would get them.

Nothing is published: no step logs in to a registry, pushes, tags a registry
reference or writes a cache, and images stay in the runner's Docker engine.
The workflow runs at 03:17 UTC every night, on manual dispatch, and on pull
requests that change Dockerfiles, `docker/**`, `.dockerignore`, the files those
builds pin, the Shared Browser smoke, any of the three publishers, or this
workflow and its tests. The pinned files are every dependency manifest and
lockfile a Dockerfile copies (the root `package.json`, `pnpm-lock.yaml`,
`pnpm-workspace.yaml` and `patches/`, and the CLI package manifests, whose
production dependencies ship in the runtime image; the Rust `Cargo.toml`/`Cargo.lock`
files; the browser helpers' Go modules), the `codex` submodule and
`scripts/fetch-rusty-v8.sh`. Other source changes to the copied packages are
left to the nightly run. Pull request runs get a read-only token and report
only in their checks. Every cell runs to the end
(`fail-fast: false`), and each cell's job summary names its image and platform,
the check that failed and, for a failed scan, every finding with its package,
installed version and fixed version.

Scheduled and manual runs on `main` keep one issue titled "Nightly image scan
failing" up to date: the first failure opens it with the failing jobs, links and
findings, later failures update its body and comment, and the next passing run
closes it. Only that reporting job holds `issues: write`, and it never runs for
pull requests. No other notification channel or secret is used.

When it fails:

1. Open the failing job from the issue and read its summary.
2. A **scan failure** names packages with a fixed version available. Base-image
   packages usually need a refreshed digest pin or a raised minimum-version
   argument in the Dockerfile (the `*_MIN_VERSION` floors). npm's vendored
   copies are patched by the `*_VERSION`/`*_SHA256` arguments in
   `docker/runtime/Dockerfile`. Make the fix in a pull request; the path filter
   runs these same cells on it before merge.
3. A **build failure** often means an upstream repository stopped serving a
   pinned package version, as when Alpine rebuilt OpenSSL and dropped the exact
   build the provider image used to pin. Install the package at a
   `*_MIN_VERSION` floor rather than an exact version, so a rebuild still
   resolves; where an exact version is unavoidable, update it (and
   `scripts/check-production-image-inputs.test.mjs`) to one the repository
   serves.
4. A failure on **one architecture only**, such as a Debian security update
   that reached amd64 hours before arm64, usually clears on its own. Dispatch
   the workflow again later, or re-run its failed jobs; the issue then lists
   only that attempt's failures. An arm64-only failure does not hold a
   production release, which is amd64 only, but the arm64 lane's own scan keeps
   the arm64 images and multi-arch tags back until it passes.
5. Never make the scan pass by weakening it. The flags, the exception file
   and the pinned Trivy must stay identical to the publishers';
   `scripts/check-image-scan-workflow.test.mjs` derives them from all three
   publisher files and fails on any difference. A finding that has a fixed
   version nothing can install yet is handled only as a dated
   [image scan exception](#image-scan-exceptions).

`node --test scripts/check-image-scan-workflow.test.mjs` checks that the cells,
build inputs, Trivy pin and scan flags match the publishers, that nothing writes
to a registry, the permission and trigger rules, and the summary and issue
reporting against a stub `gh`.

## Image scan exceptions

`docker/image-scan-exceptions.yaml` lists findings the image scan does not
report. It is the only ignore file any scan reads. The gate and the findings
listing of the nightly scan, the gate of each publisher and the multi-arch
lane's re-scan of the sealed amd64 images all pass it to Trivy with
`--ignorefile`, and each takes it from the commit it scans. The scan jobs and
the publishers' build jobs read it from their checkout of that commit. The
multi-arch assemble job has no other use for the source, so it checks out that
one file at the release commit. Trivy treats an ignore file it cannot find as
empty and says nothing, so every blocking scan step first fails if the file is
missing or unreadable.

An exception accepts a known finding for a limited time, which relaxes a
security gate. A maintainer decides each one in a pull request that states the
reason. The rules:

- **When.** Only for a finding with no usable fix: a fixed version exists (the
  scan already skips findings without one), but nothing can install it in the
  image today. A finding whose fix can be installed is fixed, not excepted.
- **What an entry holds.** Exactly four keys. `id` is one CVE or GHSA id.
  `paths` lists the exact files Trivy reports the finding in, without
  wildcards, so the same package anywhere else in an image still fails the
  scan. `expired_at` is a date. `statement` gives the reason and the tracking
  issue. That is an issue of its own, not "Nightly image scan failing", which the
  nightly scan closes as soon as it passes. The file holds the `vulnerabilities`
  list and nothing else. Trivy ignores a key it does not know, so a misspelt
  `paths` would cover every file and a misspelt `expired_at` would never expire.
- **Expiry.** Trivy itself stops honouring an entry when its `expired_at` date
  begins (00:00 UTC). From then on the nightly scan and the publishers fail on
  the finding again, until it is fixed or a new pull request decides again.
  Nothing in this repository has to remember the date.
- **Removal.** Remove an entry in the pull request that makes its fix
  installable. The path filter runs the scan cells on that pull request, so a
  finding that is still present fails that run. When the last entry goes, keep
  the file with `vulnerabilities: []`, because the scan steps require it.

Each cell's job summary says how many exceptions the scan read and when the
next one ends.

The mechanism was proven when the first entries were added, with the pinned
Trivy 0.72.0 on a hosted runner and fixture images that hold tar 7.5.22 at the
two `usr/local/lib` paths listed then, npm's and pnpm's. With an empty ignore
file the scan failed on all 38 findings (19 advisories in two copies). With the
entries it passed. An image with a third copy at a path the entries do not list
still failed, on that copy's 19 findings. With `expired_at` set to a past date
all 38 findings failed again. With one id left out, that advisory's two findings
failed. The fixtures did not hold the `usr/lib` copies of the webdev image;
those two paths come from the scan's own report of that image.

`node --test scripts/check-image-scan-exceptions.test.mjs` checks the file's
shape and rules, that every Trivy command in the workflows reads this file and
has no other flag or `TRIVY_` variable that changes what a scan reports, that
each scanning job takes the file from one checkout of the commit it scans, and
that the entries for the tar copy npm vendors last only while
`docker/runtime/Dockerfile` still installs the tar version they cover.
`node --test scripts/check-runtime-multiarch-workflow.test.mjs` runs the
publishers' scan steps against a stub `trivy`, with and without the file.

## Building both Git service images

`pnpm run build:images` and the aggregate push command request both Git
binaries from one locked Cargo invocation. The second Dockerfile can reuse
the resulting layer on the same builder, platform and source revision.
Each final image still takes only its own executable. Individual commands
such as `pnpm run build:image:git-edge` keep their single-binary builds.
There is no shared registry cache. The release and nightly jobs have separate
builders and continue to build and check each image independently.

## Runtime image layer cache

The runtime-agent publishers keep one BuildKit layer cache per flavor and
architecture in a dedicated GHCR package, `ghcr.io/instafy-dev/instafy-build-cache`,
tagged `publish-runtime-agent-<flavor>-<architecture>`. The production release
writes the amd64 tags and the multi-arch lane writes the arm64 tags, by the same
rules. It is never written to the release package. It replaced the GitHub
Actions cache: one release's `mode=max` export is about 10 GiB, more than the
repository's Actions cache holds, so every release evicted its own entries
along with the CI caches. This reverses the
earlier rule that the publisher would never use a registry cache.

- The audit build reads the cache (`cache-from: type=registry`) before any
  registry login. The read is anonymous, so it only hits once the package is
  public; until then the build runs cold and nothing fails. The final stage, the
  matrix target, is always rebuilt (`no-cache-filters`), so the OS and npm
  packages the scan sees are current; the builder stages, including the
  cargo-chef dependency build, come from the cache.
- Nothing writes the cache until the image has passed the scan and, for webdev,
  the Shared Browser check, and has been pushed and recorded. A final step then
  repeats the audit build on the same builder with `--output type=cacheonly` and
  `--cache-to type=registry,...,mode=max,ignore-error=true`. It creates no image,
  tag or local copy, so it cannot change the published bytes. A shell `timeout`
  bounds it to 15 minutes (16 with the kill grace), and the job's
  `timeout-minutes` includes that bound, so a slow export cannot time out a cell
  that has already published. A failed or timed-out build only logs a warning.
  With `ignore-error=true` a failed cache write does not fail the build; BuildKit
  reports it as an `ERROR` line in the plain progress log, and the step also turns
  that into a warning. Either way the next release may build cold.
- The production services publisher uses no layer cache. Its former Actions-cache
  flags never took effect (a plain `run:` step has no Actions cache token), and a
  public cache would expose the layers of its private images.

One-time setup: the first export creates the package with `GITHUB_TOKEN`. If it is
not public, an organization owner sets its visibility to Public in the package
settings. This is irreversible; the cached layers are built from public source. The
owner also limits the package's Actions access to this repository and reviews who
else has write or admin access to it. Check the package's "Inherit access from
source repository" setting: while it is on, everyone with write access to this
repository can also write the package. For Actions-only writes, turn it off and
grant this repository's Actions write access explicitly.

Trust boundary: an Actions cache scoped to `main` could only be written by runs on
`main`. A registry tag can be overwritten by any workflow run of this repository,
on any branch, that requests `packages: write`, and by anyone with write or admin
access to the package (including repository writers while access is inherited).
Fork pull request runs receive a read-only token and cannot write it. A
`pull_request_target` workflow would run with this repository's token, so no
workflow triggered by pull requests may request `packages: write`; a test in
`scripts/check-production-image-inputs.test.mjs` enforces that. A release build
reuses whatever cached layers match its build steps, and the image scan would not
detect layers placed there by such a writer. Treat write access to this package
like write access to the release workflow.

To reset a suspect cache:

1. First review the package's write and admin access and any workflow that holds
   `packages: write`, and remove whatever allowed the suspect write, so the cache
   cannot be written again before the reset.
2. Delete the package's versions in its settings. GitHub refuses to delete a
   version of a public package that has more than 5,000 downloads; in that case,
   move the cache to a new tag in a reviewed pull request (updating the tests that
   pin the reference), so the old tag is never read again.
3. The next release builds cold and exports a fresh cache.
4. The scan cannot clear a release built from a suspect cache, so rebuild and
   republish every runtime release whose build read the cache after the suspect
   write.

A merely broken cache only needs step 2. Deleting the whole package also works,
but the one-time setup must then be repeated. Each export leaves the previous
cache manifest untagged, and deleting untagged versions is safe.

`node --test scripts/check-production-image-inputs.test.mjs scripts/check-image-build-routing.test.mjs`
covers the read-before-login and export-after-publication order, the exact
cache-only command (run against a stub `docker`), the final-stage filter and the
reconstruction of the previously reviewed workflow bytes.

## Supabase CI image mirror

ECR Public caps anonymous pulls by data volume per source IP, and GitHub-hosted
runners share IPs, so CI stacks failed with `toomanyrequests: Data limit
exceeded` and reruns did not help. CI therefore pulls the Supabase images it
starts from GHCR by the same digest, with ECR Public as the fallback.

- `supabase/image-mirror.lock.json` pins the ten images the locked Supabase CLI
  2.92.0 starts in CI, each by its upstream index digest, and records which
  startup profiles use it. Its tests fail until the lock matches the CLI version
  in `pnpm-lock.yaml`, that CLI's image tags, and the digest pinned by the
  empty-database migration test.
- `.github/workflows/mirror-supabase-images.yml` runs only on protected `main`
  (lock, script or workflow changes, weekly, or manual dispatch; never for pull
  requests). It copies each index unchanged to
  `ghcr.io/instafy-dev/supabase/<name>` under the upstream tag with
  `docker buildx imagetools create`, skips images whose index, tag and child
  manifests GHCR already serves (a deleted tag or child manifest is copied
  again), and then proves anonymously that every index, tag and child manifest
  resolves to the locked digest. The source is ECR Public, with Docker Hub (identical digests)
  as its fallback. Only `GITHUB_TOKEN` with `packages: write` is used. These are
  unmodified upstream images, not Instafy builds.
- `scripts/ensure-supabase-postgres-image.mjs` (the contracts lane and the
  private composition job) makes one bounded GHCR pull after the local and cache
  checks, then falls back to its unchanged five-attempt ECR pull. Either pull is
  by digest, so the digest-bound cache tag is unchanged.
- `pnpm supabase:up` pulls each locked image the selected profile needs (four
  for database-only, seven for Auth-only, ten for browser-test and full) from
  GHCR by digest, or from ECR Public by digest, and tags it with the CLI's own
  `public.ecr.aws/supabase/<name>:<tag>` reference. The pinned CLI finds that
  reference locally and skips its own pull. The CLI registry is not redirected.
  Full mode, which no CI lane uses, also starts Edge Runtime. That image is not
  in the lock, so the CLI still pulls it from ECR Public.
  Pulls run one at a time, bounded to three minutes each and ten minutes in
  total. A pull that times out or cannot reach its registry is not retried, and
  that registry is skipped for the rest of the start, so a stalled GHCR costs
  one three-minute timeout rather than the whole budget. A failure is logged
  with the same fixed hints as serial preparation and leaves that image to the
  CLI's own pull, which was the previous behavior.

`SUPABASE_IMAGE_MIRROR=ghcr` turns the mirror on and `off` turns it off. Unset,
it is on only when `GITHUB_ACTIONS=true`, so local startup is unchanged unless
you opt in. Anonymous GHCR pulls work locally once the packages are public.
Startup leaves pulls to the CLI when `SUPABASE_INTERNAL_IMAGE_REGISTRY` is set or
when the installed CLI is not the locked version. Running
`pnpm test:migrations:empty-db` on its own still pulls from ECR Public; run
`node scripts/ensure-supabase-postgres-image.mjs` first to use the mirror.

When the Supabase CLI is bumped, update the lock's tags and digests in the same
change. The mirror workflow copies them after merge; until then CI falls back to
ECR Public. If the workflow reports that a package is not anonymously pullable,
an organization owner must set that `supabase/<name>` package's visibility to
Public in its package settings. This is irreversible, and the upstream images
are already public. Run
`node --test scripts/lib/supabaseImageMirror.test.mjs scripts/mirror-supabase-images.test.mjs scripts/ensure-supabase-postgres-image.test.mjs`
for offline regression tests.

## Docker Hub build image mirror

Docker Hub limits anonymous pulls per source IP. The self-hosted publishers
share one egress IP and hosted runners share IP pools, so image publication and
the nightly image scan failed with `429 Too Many Requests` on digest-pinned base
images, and `Set up Docker Buildx` timed out pulling the BuildKit image. Image
builds therefore pull Docker Hub images from GHCR by the same digest, with
Docker Hub as the fallback.

- There is no lock file. `scripts/lib/dockerHubImageMirror.mjs` discovers every
  digest-pinned Docker Hub reference from the checkout: `FROM` lines, `# syntax=`
  frontends, image-valued `ARG` defaults and `COPY --from` images in every
  tracked Dockerfile outside `codex/`, plus the `moby/buildkit@sha256:` pins in
  the workflows. Other registries, `scratch` and stage names are skipped. A
  Docker Hub reference without a digest is reported and not mirrored.
- `.github/workflows/mirror-docker-hub-images.yml` runs only on protected `main`
  (Dockerfile, BuildKit-pin workflow, script or workflow changes, daily, or
  manual dispatch; never for pull requests). It copies each
  `docker.io/<path>@<digest>` to `ghcr.io/instafy-dev/dockerhub/<path>` with
  `docker buildx imagetools create --prefer-index=false` under the immutable tag
  `<upstream tag>-<first 12 digest hex>` (`pinned-<hex>` without a tag). That
  keeps index and single-manifest digests unchanged, unless buildx adds an
  attestation it finds only through the source's referrers API; the anonymous
  check refuses any changed digest. Official `library/` images are read from
  `public.ecr.aws/docker/library` first, which serves the same digests without
  Docker Hub's anonymous limit, and from Docker Hub only when ECR Public fails.
  The mirror pulls `moby/buildkit` from Docker Hub. Service builds use the
  Dockerfile frontend bundled with that pinned builder, avoiding an extra
  registry request before the first build step. The mirror skips images
  whose manifest, tag and child manifests GHCR already serves, retries rate
  limits with backoff, and then proves anonymously that every digest, tag and
  child manifest resolves. A copy cut short by a rate limit fails the run and is
  finished by the next daily run or a manual dispatch. The job summary lists each image's
  state, unpinned references and skipped registries. Only `GITHUB_TOKEN` with
  `packages: write` is used.
- Both image scans and the three publisher build jobs install Buildx from
  its exact GitHub release with [the pinned installer](../scripts/install-pinned-buildx.sh).
  The installer verifies the Linux runner's binary before execution, then
  checks the Docker plugin in a fresh job-local directory. Leave the setup
  action's version input unset so it uses this plugin without a separate
  release list request. When updating Buildx, verify both architecture
  checksums and the release commit, and update the installer and its tests
  together with the mirror jobs' version pins. The runtime manifest jobs
  run an inline copy before any checkout. The workflow tests require both
  copies to match the installer exactly.
- Every docker-container Buildx builder that builds images (both image scan
  jobs and the three publishers) sets `buildkitd-config-inline` to
  `[registry."docker.io"] mirrors = ["ghcr.io/instafy-dev/dockerhub"]`. BuildKit
  maps `docker.io/library/rust` to `ghcr.io/instafy-dev/dockerhub/library/rust`,
  tries the mirror first and falls back to Docker Hub when the mirror lacks an
  image, so a missing entry is never fatal.
- dockerd pulls the BuildKit image itself, outside that mirror. A
  `Resolve the BuildKit image` step before each builder runs
  `scripts/resolve-buildkit-image.mjs`, which selects
  `ghcr.io/instafy-dev/dockerhub/moby/buildkit@<digest>` when GHCR serves that
  digest and every child manifest anonymously within a minute, and
  `moby/buildkit@<digest>` from Docker Hub otherwise. The workflow still chooses
  the digest: self-hosted x86 builds keep the amd64 image, and hosted builders
  use the pinned multi-platform BuildKit index instead of the action's unpinned
  default. The imagetools-only manifest jobs use the docker driver and pull no
  BuildKit image.

When a base image or BuildKit digest changes, nothing else needs to change. The
next push to `main` mirrors the new digest; until then builds fetch it from
Docker Hub exactly as before. The hosted BuildKit index no longer follows
`buildx-stable-1`, so a BuildKit upgrade is a deliberate change: replace the
digest everywhere `git grep` finds it (the `BUILDKIT_IMAGE` lines in the four
image workflows and the constants in their contract tests and
`scripts/lib/imageBuildRoutingTestBaseline.mjs`) with the new
`moby/buildkit:buildx-stable-1` index digest, in the same pull request. If the workflow reports that a package is not
anonymously pullable, an organization owner must set that `dockerhub/<path>`
package's visibility to Public in its package settings. Run
`node --test scripts/lib/dockerHubImageMirror.test.mjs scripts/mirror-docker-hub-images.test.mjs scripts/check-docker-hub-mirror-workflows.test.mjs`
for offline regression tests, and
`node scripts/mirror-docker-hub-images.mjs plan --offline` to print the
discovered set.

## Disposable database and auth-email CI

For a clean, unlinked local stack on a connection-constrained Docker host,
`SUPABASE_SERIAL_PULL=true pnpm supabase:up` prepares image references one at a
time before the unchanged startup command. The default is unchanged. The option
requires the locked Supabase CLI 2.92.0: its ten-image `services --output json`
inventory is supplemented with the four ancillary images from that exact CLI.
Full-stack mode prepares all 14 images, including disabled extras (an intentional
download/disk cost); database-only mode prepares only its resolved Postgres image.
The explicit Auth-only profile prepares seven images after validating the same
complete pinned inventory: five persistent services plus Realtime and Storage
images for the CLI's one-shot schema initialization. Serial preparation itself does not change the selected
startup profile, skip tests, alter TLS, or increase runner limits.
The separate browser-test profile validates that complete inventory too, then
prepares all 13 images except Edge Runtime. When the
[GHCR mirror](#supabase-ci-image-mirror) is on, it runs first, so serial
preparation finds the ten mirrored references already present. It still pulls
Logflare, Vector and Supavisor from ECR Public: the mirror does not copy them,
because `config.toml` disables Analytics and the pooler and no profile starts
them.

Preparation uses an empty temporary CLI/Docker home and anonymous public-ECR
pulls against the default local Docker daemon. Linked projects, local dotenv
files, registry/Docker/configuration overrides and credential-bearing proxies
are refused on this opt-in path. Only validated HTTP(S) proxy origins are copied;
existing developer homes and credentials are not loaded. A fixed invalid token
sentinel also prevents the CLI from consulting the operating-system keychain.
Each pull is bounded to three minutes and total preparation to ten minutes inside the existing job
timeout. Exact-ref local inspection must succeed before startup; failures stop
without entering the normal startup retry. Failed Docker commands report only
the fixed preparation stage/image name, bounded exit/signal/error-code fields,
and fixed hints derived from at most 32 KiB of stderr. Raw output, image tags,
URLs, paths and credentials are not logged. Hints are Docker-reported symptoms,
not proof of the underlying cause; a signal is not proof of an out-of-memory
failure. The `tls` hint retains compatible classification, with additional
`tls-certificate`, `tls-handshake-timeout` or `tls-handshake-rejected` hints
when Docker reports that specific symptom. Do not treat a certificate failure
as a network timeout or disable verification to make the pull succeed.
Missing/oversized/unrecognized diagnostics remain unclassified. This
does not retry a failed pull, skip an image or change the failure result.
CLI upgrades require updating and
testing the pinned ancillary inventory. Run
`node --test scripts/lib/supabaseSerialPull.test.mjs` for offline regression tests.
These do not qualify real cold downloads or concurrent connection usage.

The independent, default-off `CI_DATABASE_SELF_HOSTED=true` switch covers only
`Controller database tests` (30 minutes) and `signup -> email -> activate`
(25 minutes). Both preserve their complete existing commands, frozen Node20
workspace installation, and read-only checkout. Controller tests use the local
Postgres-only stack and all public migrations; auth-email explicitly sets
`SUPABASE_AUTH_ONLY=1` for its startup step. This fixed profile retains Postgres,
GoTrue, Kong, Mailpit and PostgREST; PostgREST is needed for the unchanged CLI
status reader to report `API_URL`. Both initial startup and its existing retry
exclude Realtime, Storage, imgproxy, Edge Runtime, Postgres Meta, Studio,
Logflare, Vector and Supavisor. Template-mount verification, every migration,
status resolution and all signup/email/OTP/activation assertions remain intact.
With the pinned CLI 2.92.0 and Postgres 17, enabled Realtime and Storage still run
their sequential initialization containers before service exclusions apply.
Their images are therefore prepared too; configuration and schema initialization
are not disabled merely because those persistent services are unnecessary here.

For the same local profile, run `SUPABASE_AUTH_ONLY=1 pnpm supabase:up`, optionally
with `SUPABASE_SERIAL_PULL=true`. Auth-only accepts only unset, `0` or `1`, and
cannot be combined with `SUPABASE_DATABASE_ONLY=1`. Neither flag changes default
full-stack startup; database-only startup still uses `supabase db start`.
An already-running stack retains the existing reuse behavior, so the Auth workflow
explicitly stops stale stacks first. A passing Auth-only run does not qualify the
separate browser-test workloads used by Shared Browser. Neither lane needs
production credentials, an external mailbox, a deployment, or released images.

Only private, same-repository PRs to `main` and protected-main pushes may use
native Linux ARM64 guests in the corresponding `instafy-ci-pr` or
`instafy-ci-main` group. Exact-main manual dispatches use the route above;
forks, public visibility, other manual refs and disabled switches retain hosted
Ubuntu. Exclusive label suffixes are
`public-controller-db` and `public-auth-email`, prefixed with the repository ID,
run ID and attempt as in the other bounded lanes. Separate source authentication,
exact job assignment, complete guest destruction and credential revocation are
still provisioning requirements; the inline prerequisite check cannot prove them.

The controller needs native Rust, a C/C++ compiler, Make, pkg-config and OpenSSL
development files. Its protobuf compiler is vendored by the locked Rust build,
not a host installation. Cargo uses two compile jobs and an OS/architecture/lock-
specific cache. Auth-email does not compile Rust. Both need a real ARM64 Linux
Docker daemon, with its own restricted download proxy and loopback bypass for
the disposable stack. No cross-architecture Docker cache is introduced. Keep
TLS verification enabled. Both workflows stop their local stack on exit; failed
or interrupted cleanup still requires destruction of the whole guest.

Run `node --test scripts/check-database-ci-routing.test.mjs` for selector,
command-parity, prerequisite and cache regressions. These are not real cold ARM
workload qualification. Before enabling the switch, the manager must admit both
exact workflow identities, their PR/push/manual tuples and the 25-minute Listener
budget, then prove both complete workloads and cleanup within the unchanged
bounded worker lifecycle. Disable the switch for hosted routing of new runs;
already queued runs do not move pools automatically.

## Controller tests on plain PostgreSQL

When a change touches `supabase/`, the workflow
`.github/workflows/controller-plain-postgres-tests.yml` also runs the
controller's tests on the official `postgres:17` image. It fails when a
migration, or a query that a test runs, needs something only Supabase has. It is
not a required check.

`supabase/tests/plain_postgres_bootstrap.sql` stands in for what the migrations
and the tests take from Supabase: three roles, `auth.users`, `auth.uid()` and the
default grants on new objects in `public`. To run the same locally, use the
commands of the job's steps.

A passing run says nothing about sign-in, file storage, realtime updates or
moving an existing database.

## Status feedback simulation

The status-feedback fixture uses production toasts, toolbar clearance, workspace
banners and preview notices with inert local boundaries. From `packages/frontend`:

```bash
pnpm exec playwright test --config tests/fixtures/status-feedback/playwright.config.ts
```

This runs Chromium, Firefox and WebKit. The same spec belongs to the required
Chromium browser UI lane. It checks action preservation, passive confirmations,
long text, banner movement, concurrent preview notices and short visual viewports.
It also exercises recovery priority, focused message updates, clipped reading
timers, absolute Undo deadlines and focus return after location Stop/dismiss.
Unit/integration coverage in `Status.test.tsx`, `SitePreviewAsk.test.tsx` and
`SitePreviewFollow.test.tsx` covers hidden documents, superseded follow events,
and approvals invalidated by Reload or a new iframe document.
Missing browser binaries fail explicitly. See the fixture README for interactive
states, safe-area and text-size simulations. These checks do not replace native
keyboard or Electron WebContentsView verification; report those separately.

## Composer and browser shared-style review

The [composer/browser feedback fixture](../packages/frontend/tests/fixtures/composer-browser-feedback/README.md)
mounts the production composer actions, goal and recording panels, browser status
marks and attached feedback with inert data boundaries. Its focused browser checks
cover 320/390px touch and 768/1280px desktop in light and dark themes, plus keyboard
activation, disabled actions, enlarged text and short landscape. Start its Vite
server, then run the documented fixture configuration. The same fixture supports
pre-change source loading for before/after comparisons without duplicating the UI.

This is presentation and local-interaction evidence. It does not exercise audio
capture, native keyboards, browser transport or controller persistence.

The [browser/composer consistency fixture](../packages/frontend/tests/fixtures/browser-composer-consistency/README.md)
extends this review to long Personal Browser tabs, shared-tab controls, taking
back control, composer access notices and mention/editor typography. It mounts
the production components with inert sharing and account boundaries. Use its
focused configuration for mobile/desktop theme checks, keyboard interactions,
pending/error recovery and enlarged-text layouts. The same fixture can load
pre-change sources for matched before/after captures; keep the resulting images
outside source control. These checks do not establish native Personal Browser
availability on mobile or exercise a real control grant or streamed page.

## Support workflow simulation

The support component browser suite exercises the production profile menu, report composer,
inbox, follow-up form and support notification hook in desktop and narrow phone viewports.
It uses synthetic authentication and controller responses with the real frontend HTTP client;
it needs no account, database, model, or provider credentials. From `packages/frontend`, run:

```bash
node ./node_modules/@playwright/test/cli.js test --config playwright.support-ci.config.ts
```

Use `PLAYWRIGHT_BROWSER_UI_CHANNEL=chrome` to select an installed Chrome when the pinned
Playwright Chromium is unavailable. The dedicated configuration launches the existing minimal
Vite component server directly and does not load local environment files. This is browser UI
simulation; it does not prove a deployed controller or external push delivery.

The corresponding controller checks require an isolated Postgres database with the public
migrations applied, selected explicitly by `TEST_DATABASE_URL`. Run from the repository root:

```bash
cargo test --manifest-path packages/runtime-controller/Cargo.toml tests::support_workflow_tests
cargo test --manifest-path packages/runtime-controller/Cargo.toml tests::support_report_messages_are_owner_scoped_safe_and_idempotent -- --exact
cargo test --manifest-path packages/runtime-controller/Cargo.toml tests::support_report_routes_enforce_customer_privacy_boundary -- --exact
```

These exercise the real report routes and database. The first group checks required and stale
triage versions, customer activity checks during resolution, simultaneous resolution-alert
claims, and viewing a resolution before the polling loop claims it. The lifecycle check covers
operator replies, review, resolution, acknowledgement, customer follow-up, and re-resolution.
The privacy check verifies owner isolation, operator boundaries, and account mismatch rejection.

## Secret-free browser CI lanes

The independent, default-off `CI_BROWSER_SELF_HOSTED=true` switch covers only
`Browser verification / Browser UI rendering` with its two parts and
`Browser verification / Personal Browser E2E`, called by Public
Build. It requires private visibility, a same-repository PR to `main` or a
protected-main push, and the exact `build.yml` caller. The manual route above
also permits the direct Browser workflow. Forks, public visibility, other
manual refs and unrelated callers retain `ubuntu-24.04`; Shared Browser has its
own independent switch below. Both short browser jobs have a 30-minute
limit, including their hosted fallback, to leave room for cold workspace,
browser and system-package installation. This is a conservative capacity bound,
not a measured completion claim. The worker lifecycle remains bounded to
35 minutes with its existing cleanup reserve; browser test-level timeouts,
commands, permissions, locked installations and required reports are unchanged.

The label suffixes are `public-browser-ui` (the required check),
`public-browser-ui-1` and `public-browser-ui-2` (its parts) and
`public-browser-personal`, using the same trust-specific groups and per-run/attempt labels described
above. Provisioning must authenticate both caller and callee bytes at the same
tested commit and protected main, including the exact attempt's reusable-workflow
metadata. A caller-supplied input or matching label is not source authority.
Initially enable this switch only for supervised cold ARM64 qualification;
require both jobs and their cleanup to pass before routine use. Workers require
Node22, Xvfb and xauth before checkout; the unchanged
Playwright installation obtains Chromium and system libraries. The self-hosted
Personal job also explicitly installs Ubuntu24.04's GTK3 runtime package for
Electron before building its fixture. Restricted
workers also prepare the exact locked Electron binary with
`pnpm --filter @instafy/desktop-app exec install-electron` before the test process.
[Electron 42 and newer download lazily](https://www.electronjs.org/blog/electron-42-0), so a successful package install alone
does not prove that binary exists. The five-minute preparation step enables
Node's environment-proxy support (available since Node 22.21); it uses the installed package and its bundled
checksums, not an unpinned `npx` download. Proxy settings still do not enter the
scrubbed Playwright or Electron fixture environments. Restricted
workers must configure the disposable guest's APT proxy too: sudo does not
preserve the browser installer's proxy environment. Keep TLS and browser
sandbox protections intact. No template, host paths or proxy credentials belong
in the public workflow. Disable the switch to restore hosted routing for new
runs; queued jobs retain their original selection. The routing and prerequisite
regressions run in `node --test scripts/browser-ci-workflow.test.mjs`; they are
not a substitute for real browser execution and teardown.

### Bounded Shared Browser CI

`Browser verification / Shared Browser profile E2E` retains its required name
as a strict five-minute aggregate, with only the canceled-main exception above.
It succeeds only when both fixed children finish successfully; missing, skipped,
cancelled or failed children
fail the aggregate. It has no repository permissions or checkout and starts
only after the children end, without holding a worker while waiting.

| Child | Complete command | Runner-label suffix |
| --- | --- | --- |
| Shared Browser profile lifecycle | `xvfb-run -a node scripts/browser-profile-e2e.mjs` | `public-shared-browser-profile` |
| Shared Browser Studio journey | `xvfb-run -a node scripts/shared-browser-studio-e2e.mjs` | `public-shared-browser-studio` |

Each child has a 30-minute limit and repeats the full locked workspace,
Chromium, Go/Rust, system-library and fixture-safety preparation (hosted
children skip Playwright's own APT pass, as described below). Each owns a
fresh migrated Supabase stack with local authentication and always attempts
stack teardown. The profile-only script still permits a separately provisioned
migrated loopback database; the signed-in Studio journey needs real local
GoTrue. No fixture command, scenario, receipt, cleanup or safety check is
replaced by the aggregate. Only the same fixed credential-free receipt paths
are uploaded, separately per child. Both children use one compiler cache key,
which includes the operating system, architecture, every workspace Cargo
lockfile and the compiler fingerprint, with no fallback keys. Only the Studio child
saves it, from hosted `main`; the profile child restores that entry and never
saves.

The display, database and compiler prerequisite installation has a ten-minute
step limit inside each child's unchanged 30-minute budget. Slow but progressing
APT downloads can exceed five minutes. Both steps retain two download retries,
30-second HTTP/HTTPS timeouts, noninteractive installation and explicit package
verification; an incomplete installation still fails before the fixture runs.
The step installs Ubuntu's `cmake` only when no CMake is on `PATH`. Hosted
images already put a newer CMake in `/usr/local/bin`, ahead of the package's
`/usr/bin` copy, so hosted builds used it before this change too; self-hosted
guests without one still install the package, in a second APT call. Either way
the step logs the resolved CMake's path, then fails with an error naming that
CMake and its version unless the version is at least 3.28, Ubuntu 24.04's
version; only plain version numbers reach the comparison. It also proves the
`ld.lld` driver that the Linux Cargo fixtures link with.

On hosted runners each child installs the locked Chromium with
`playwright install chromium`, then runs
`node scripts/ensure-hosted-chromium-host.mjs install` within a ten-minute
step limit, instead of Playwright's `--with-deps` APT call, which accepts no
options. The script runs only on a GitHub-hosted Ubuntu 24.04 x64 runner. It
reads the locked Playwright's Ubuntu 24.04 dependency table and fails, asking
for re-review, when that table names a package outside the reviewed list. It
names to APT only the reviewed packages that the image lacks, never an
installed one, with the same retries and timeouts, and logs their names. APT
may still add or upgrade their dependencies from the signed Ubuntu archive, and
its own output in the step log lists each of them. It then requires every
reviewed package and checks with `ldd` that both locked Chromium executables
load all of their shared libraries. The reviewed list is Playwright's Chromium
libraries, `xvfb`, the font configuration libraries and the Liberation and Noto
emoji fonts; it leaves out seven CJK, Thai, Cyrillic and X11 core font packages
that no Shared fixture renders. On 2026-10-26 the hosted Ubuntu mirror served
packages at about 33 kB/s: the former `--with-deps` pass spent 11 minutes on
22.7 MB of fonts and upgrades, Ubuntu's unused 13.6 MB CMake chain took almost
six more, and five profile and two Studio children hit the 30-minute limit. The
current image already holds every reviewed package, so the Chromium step
downloads no packages and the prerequisite step about 2.7 MB.

The two restore-only compiler steps used by self-hosted runs set
`SEGMENT_DOWNLOAD_TIMEOUT_MINS=2`; the Studio step also serves hosted runs
outside `main`.
For the pinned action's Azure SDK downloader, this limits each 128 MiB segment
to two minutes of wall time, even if bytes are arriving. It is not a total
restore/job or inactivity timeout; legacy/non-Azure download paths do not use
this setting. A segment timeout aborts that download and continues as a cache
miss; migrations, compilation and both full fixtures still run. The 30-minute
job limit remains, so cold compilation must fit it. See the
[cache action's timeout guidance](https://github.com/actions/cache/blob/55cc8345863c7cc4c66a329aec7e433d2d1c52a9/tips-and-workarounds.md#cache-segment-restore-timeout).

The children use `pnpm supabase:up` to prepare their actual CLI-selected images
and apply migrations. They do not restore `~/.instafy-image-cache` or run
`ensure-supabase-postgres-image.mjs`: that helper prepares a digest-derived local
tag consumed by the separate empty-database migration test, not by CLI startup.
The standalone migration lane retains its image cache and helper. Removing this
extra archive transfer/load/save leaves browser image pulls, compiler caches,
authentication, assertions and teardown intact. Docker layers can overlap, so
measure both complete cold child jobs before claiming an end-to-end speedup.

On GitHub-hosted runners, each Shared child reserves the local stack ports
before starting Supabase and compiling its locked runtime target in parallel.
The profile build uses `--no-run`. Studio builds the runtime binary. If ports
cannot be reserved, compilation stays in the normal fixture step. Self-hosted
jobs keep serial startup. On hosted jobs, a failed or cancelled setup stops
both child process groups before teardown. If a child fails or setup is
interrupted, the runner tries to write a failed `result.json` at that lane's
existing upload path. It records the lane, setup stage, elapsed time and an
empty proof list. It never writes a browser pass or includes child output.
A missing or unwritable receipt leaves the original failure in effect.
The compiler receives the fixture's restricted environment.
Both fixtures still resolve their own artifacts and run the
complete journey after migration and the safety checks. Compare combined
startup and fixture time, plus the full required gate, on matching cache hits
and misses. A shorter fixture step alone can just reflect earlier compilation.

Both children explicitly set `SUPABASE_BROWSER_TEST=1` only for startup. This
fixed profile excludes **only Edge Runtime**, using `supabase start --exclude
edge-runtime` on initial startup and the existing retry. Postgres, GoTrue, Kong,
Mailpit, PostgREST, Realtime, Storage and every other configured service remain
unchanged. The fixtures do not contain or invoke Edge Functions: the lifecycle
fixture exercises the real database/controller/browser, and the Studio journey
uses local Auth plus controller APIs. Excluding Edge Runtime avoids its unrelated
bootstrap module downloads; it does not replace any browser assertion, disable
schema initialization, change global Supabase configuration or grant network
access. New function-dependent scenarios require re-reviewing the profile.

For the same local profile, start a fresh stack with
`SUPABASE_BROWSER_TEST=1 pnpm supabase:up`, optionally adding
`SUPABASE_SERIAL_PULL=true` for the 13-image preparation. The profile accepts
only unset, `0` or `1`, and cannot be combined with Auth-only or database-only.
Default startup is still the full stack, database-only still uses `db start`,
and Auth-only retains its five persistent services plus two schema images.
Existing-stack reuse is unchanged: stop a previous stack before switching
profiles. This source change does not qualify cold Shared Browser execution;
both complete child scenarios and cleanup must still pass on the target runner.

All three jobs default to hosted Ubuntu24.04. The separate, default-off
`CI_SHARED_BROWSER_SELF_HOSTED=true` switch uses the same private, same-repository
PR/protected-main and exact Public Build caller guards as the other browser
lanes. Its aggregate suffix is `public-shared-browser-aggregate`. Forks, public
visibility, other manual refs and unrelated callers stay hosted; exact-main
manual runs follow the route above. The manager must pin
both caller and callee source at the same tested commit and protected main and
authenticate exact-attempt reusable-workflow metadata before issuing a runner.
Neither the ordinary browser switch nor another CI switch enables this lane.

Only the two Shared compiler children use 8GiB/two CPUs, two parallel Cargo
jobs, and fresh-guest APT plus Docker proxy preparation; the aggregate retains
standard resources and neither daemon setup. Self-hosted children keep
Playwright's `--with-deps` installation; the hosted-image script never runs
there. The prerequisite step is shared by both runner types, so guests also
install Ubuntu's `cmake` only when they have none and must pass the same CMake
3.28 floor and LLD check; an Ubuntu 24.04 guest meets both, but a guest whose
`PATH` resolves an older CMake fails that step. Native package
installation is visible in the workflow and bounded inside each job. The base
template, TLS checks, network restrictions and 35-minute worker/cleanup budget
are unchanged.
Before checkout, each child verifies a non-root ephemeral Linux ARM64 runner,
Node22 and an actual Linux ARM64 Docker daemon.

The self-hosted fixture step explicitly opts into compiler-only proxy handling.
The six Go/Cargo build calls receive only validated credential-free HTTP/HTTPS
proxy origins and their derived tool aliases, alongside the existing scrubbed
compiler environment. Database commands, display probes, production runtime
helpers, controller services and browser processes retain their existing
proxy/credential scrubbing. No general inherited environment, bypass list,
private endpoint, credential or TLS override is added to the public source.

On Linux, the four Cargo fixture builds default to `RUSTFLAGS="-C link-arg=-fuse-ld=lld"`
only when `RUSTFLAGS` is unset. This keeps the existing compiler driver and
requires `lld` on the build host; both Shared workflow children already install
it. Every explicit `RUSTFLAGS` string, including an empty opt-out, is preserved
byte-for-byte. Other platforms and the two Go builds retain their existing
compiler environment. The default aims to reduce peak linker memory without
changing Cargo arguments, features, fixture assertions or runtime environments.
A warm final-link result alone does not qualify cold end-to-end CI or its memory
and time budgets.

Cold ARM64 completion within 30 minutes is unproven: prior hosted timings or
warm caches do not qualify these split jobs. Keep activation supervised until
both full jobs and guest teardown pass; do not shorten scenarios or ignore
timeouts. Disable the switch to restore hosted selection for new runs;
already queued jobs keep their chosen pool. Run
`node --test scripts/check-shared-browser-ci.test.mjs scripts/ensure-hosted-chromium-host.test.mjs scripts/browser-profile-e2e.test.mjs scripts/shared-browser-studio-e2e.test.mjs`
for local routing and environment regressions, not live browser qualification.
The prerequisite test runs the real step body with stub package tools under
bash 4.1 or newer from `PATH`; it fails rather than skips without one, and
macOS's `/bin/bash` 3.2 is too old.

These lanes use disposable data, do not load local `.env` files, and do not
need a real account, model API key, or production controller. Personal and UI
lanes run through `pnpm test:browser:ci <lane>`, which removes ambient
credentials and development endpoint overrides before starting Playwright.
Their strict reporter requires the known test inventory and a single passing
attempt per test: skips, expected failures, retries, filtered subsets, and zero
tests fail the lane. Failure traces and a machine-readable result are retained
under `packages/frontend/test-results/browser-ci/<lane>`.

Each Browser UI shard checks out the exact event commit and uses the
[Rust formatting checkout](#bounded-rust-ci) to fetch the pinned Codex
revision directly. A failed transfer gets one retry in a fresh directory
before dependency setup. Self-hosted runners for these two jobs also need
GNU `timeout`.

CI runs the serial `browser-ui` lane in two parts, one job each:
`pnpm test:browser:ci browser-ui --shard=1/2` and `--shard=2/2`, which
Playwright splits by test count. A part's reporter checks only its own cases
(each passes on its single attempt; skips, expected failures and retries still
fail) and records which part it is. The required `Browser UI rendering` check
waits for both parts and the co-browsing job. A failed, skipped, cancelled or
missing job fails the check. It then checks the whole component inventory on
both parts' receipts together, so a case that no part ran fails the lane. Locally,
`pnpm test:browser:ci browser-ui` still runs the whole lane in one run with the
same inventory check. Each part keeps the lane's 30-minute suite budget and
its job's 40-minute limit; on hosted runners a part's cases take about five
minutes. Each test still has a 30-second limit, with no retries or skips
allowed. During setup, Playwright can repeat a local Vite GET once if the
connection resets while reading the entrypoint, React or ReactDOM. HTTP
errors, missing imports and a second reset still fail the test.

The settings component cases mount production Notifications and segmented controls.
They cover phone and desktop switch alignment, disclosure, single-channel preference
updates, and pointer-aware segmented control sizing: compact options for mouse input
at every width and at least 44px targets for touch pointers. Radio choices also exercise
real keyboard focus, arrow-key selection and touch activation. Their HTTP
responses are disposable fixtures; they do not prove operating-system push delivery.

| Lane | What it proves | Local requirements |
| --- | --- | --- |
| `personal` | Real Electron profile/cookie persistence across restarts and projects, per-user isolation, clear, kill switch, renderer ownership revocation, and native form-owner/type descriptors (4 tests) | Installed workspace dependencies and compiled Desktop fixture; no Docker or database |
| `browser-ui` | Real Chromium rendering of browser chrome, cursor overlay, routine approval, expansion/takeover sequencing, rendered-frame checks, full Shared modal safe-area/keyboard geometry, focused-editable reveal, phone session/resume/save-status controls, the code editor opening, checking and saving files with every other host blocked, retained-editor Unicode input isolation, mobile drawer safe-area/focused-search geometry and Escape drill-in dismissal, Studio history/scroll navigation, focused-chat header/overview dock/picker navigation with simulated keyboard geometry and a synthetic retained input, Octo's hatchlings on the AI tile in one ink, clear of its corners at every face size in light and dark, and a plan's helper chips: on touch nothing visible under Workstreams' or Cancel group's 44px targets, a tap anywhere on a chip opening its run trace and a long-press its menu, with a mouse or keyboard the menu button taking the status slot without moving anything, and in a job-thread preview no focus ring or touch target cut by the card's clip (with an explicit required test inventory) | Installed workspace dependencies and Playwright Chromium; no Docker, database, or controller |
| Shared co-browsing tool fixture | Production browser tools in real Chromium: one routine grant across two sites, highlighted manual fields, fresh continuation observation, and local action timings | Installed workspace dependencies and locked Playwright Chromium; no Docker, database, controller, model or real accounts |
| Shared profile fixture | Real Chromium HttpOnly/JS cookies, localStorage and server cookie echo; production runtime save/restore; controller authorization, encrypted database storage, stale-writer rejection, and clear/no-resurrection | Disposable Linux, Xvfb, Chromium, Go, Rust, and fully migrated loopback Postgres |
| Shared Studio fixture | Real signed-in application, authorized project creation, Shared launch, CDP pixels/input, periodic snapshot, acknowledged provider stop, replacement login restoration, and UI clear | Disposable Linux, Xvfb, Chromium, Go, Rust, `x11-utils`, `sqlite3`, `psql`, and fresh local Supabase including GoTrue |

After `pnpm install --frozen-lockfile`, run Personal locally with:

```bash
pnpm --filter @instafy/desktop-runtime-agent build
pnpm --filter @instafy/desktop-app exec tsup
pnpm test:browser:ci personal
```

Linux also needs the browser/display system dependencies and `xvfb-run -a`
before the last command, as shown in `.github/workflows/browser-e2e.yml`.
Run the component lane with:

```bash
pnpm --filter @instafy/frontend exec playwright install chromium
pnpm test:browser:ci browser-ui
```

If a browser download is unavailable, an already installed Google Chrome can
be used explicitly with
`PLAYWRIGHT_BROWSER_UI_CHANNEL=chrome pnpm test:browser:ci browser-ui`.
That verifies the installed channel, not the lockfile's Chromium revision;
CI always installs and uses the locked Playwright browser.

To verify Shared/Personal handoffs in the actual Desktop app without a remote
runtime or account, run the explicit native switching lane:

```bash
pnpm --filter @instafy/desktop-app build
pnpm --filter @instafy/frontend exec playwright test --config playwright.electron-switch.config.ts
```

This launches the built Electron app with its real preload, native Personal
WebContentsView and a disposable profile. It mounts production browser surfaces
with a controlled Shared pixel transport and loopback identity fixture. The four
cases cover narrow and wide Desktop windows in both themes, repeated switches,
returning before Shared repaints, Personal menu/resize capture ordering, and
preserved native page, draft and scroll position. A missing Electron build fails
the lane. It does not prove remote runtime allocation, live network transport or
mobile native browsing. Screenshots are retained under
`packages/frontend/test-results/electron-browser-switch`; Personal reference
images composite the separately captured native view into the renderer.

The two Shared session/status cases mount the complete production modal at
390×844 and 844×390 with touch input and safe-area insets. They verify bounded
scrolling, readable save-status guidance, 44px touch controls, token-free resume
links, and exact session selection. Controller/status responses, transport and
clipboard delivery are simulated; these cases do not prove a live cross-device
runtime, native clipboard integration, or login recovery.

The retained-editor input case uses the production CDP/WebRTC input binding and
real Chromium pointer/keyboard events. It checks that Unicode text aimed at the
remote canvas cannot edit a previously focused local draft, and that disabled
input authority forwards no text. Its message sink is simulated; it does not
prove every operating-system IME or noncancelable composition event sequence.

The two expanded Shared mobile safe-area cases also simulate a visual-only
keyboard shrink while keeping the layout viewport unchanged. They check
visible height, viewport panning, restoration, and stable focused controls
without remounting the browser surface. This is layout coverage, not proof that
a physical iOS/Android keyboard opened or that a live remote field scrolled.

The focused-editable case extracts the exact fixed reveal script from the
origin and executes it after a real Chromium viewport shrink. It verifies
clipped editable fields, open shadow roots, nested scrollers, and non-editable
or already-visible no-ops without reading field values. This script-level case
does not substitute for the origin's resize-acknowledgement and control checks.

The mobile-sidebar keyboard case mounts the production drawer, drill-in and
workspace switcher with inert teams/spaces. It simulates visual-only keyboard
shrink and panning, including a search that filters away every following row,
and checks centered focus, retained text, restoration and unchanged backdrop
safe areas. Native iOS accessory controls are not part of Chromium's viewport:
physical verification must compare the field with both the keyboard and any
separate accessory toolbar, then verify normal clear/Back/close cleanup.

The mobile editor cases mount the production Skills import and agent profile dialogs.
They verify that the title, dismissal and action controls fit the visual viewport while the form
scrolls, and that drafts and input nodes survive simulated keyboard resize and rotation. At
152px of visible landscape height, they check that the focused field stays visible, actions
remain reachable by scrolling, and returning to portrait restores fixed actions.
Native Back/dirty-editor tests separately verify modal dismissal, discard confirmation,
pending-save protection and unchanged page history. These fixtures do not open a real software
keyboard or save an agent/import a skill; replay those flows on a native candidate.

Studio navigation cases combine the production tab provider, routing hook, destination API,
chat scroll orchestration and mobile sidebar history with real Router/browser entries. They
check exact chat and job IDs, repeated visits with different reading positions, rapid navigation,
Home-style direct links, unloaded conversations and abandoned cross-space hydration. Separate
cases exercise URL-driven Settings sections and delayed panel scroll restoration, plus the
native-shell Back/Forward controls with 44px targets. Authentication, conversation/project data
and transcript rows are synthetic. These are not signed-in controller or physical-device proofs;
Android system Back, native keyboard ordering, iPhone Safari/WKWebView and the packaged Electron
shell still need explicit smoke checks against the candidate assets.

The three mobile navigation viewport cases use the production header, overview-only dock policy,
destination bar and compact picker. They verify that conversations omit the overview bar, stable
Home/Chats/Spaces overview destinations, direct-entry Chats fallback, exact Back/Forward visits,
remote-only space selection without legacy store mutation, and retained input/picker geometry
across simulated keyboard transitions. Project access/data and the retained draft are inert
fixture boundaries; these cases do not replace full Studio/native keyboard verification.

Origin protocol unit tests also preserve fractional pointer coordinates, wheel
deltas, and device pixel ratios with the runtime's actual JSON parser features.
They retain strict field/type checks and the existing finite-value and viewport
bounds; successful integer-coordinate clicks alone are insufficient coverage.

The **Shared Browser co-browsing** job runs alongside both component shards
on one GitHub-hosted Ubuntu runner. It uses the locked Chromium browser and
needs no Codex submodule. Its seven-day `shared-cobrowsing` artifact is
separate from the two `browser-ui-rendering-*` component receipts.
Two fixtures run at a time. Page reading and step timing start first because
they deliberately wait on slow sites. Each fixture has its own disposable
home, browser profile, loopback ports and result files. After a failure the
runner waits for the other active fixture to finish cleanup and starts no
more fixtures. Run the same eight fixtures locally with:

```bash
node --test scripts/shared-browser-cobrowsing-e2e.test.mjs
node scripts/shared-browser-cobrowsing-e2e.mjs
```

The page-reading and step-time fixtures run their controllers with a fresh
private copy of Playwright built by the runtime image installer. The fixture
driver uses stock Playwright. The step-time fixture counts Chromium node
adoptions on a 535-control planner to catch a return to transferring every
match. Page reading checks an indexed click after scrolling past 1,000 seats,
a custom control's label and a withheld page's action messages.

The fixture creates two loopback websites and a disposable browser profile. It
executes the production approval/tool scripts, grants routine browsing once,
checks real field outlines at desktop and phone widths, waits for tool exit,
enters inert values manually and starts a fresh observation. It checks that the
password-style fixture value does not enter tool output or action telemetry.
It also checks that ordinary non-submitting form buttons use routine approval,
while genuine submission buttons wait for an explicit one-shot decision before
the inert form's submission handler runs. A synthetic bookkeeping page then
checks that snapshots list only what a person can see: submenus and an account
menu collapsed with `max-height: 0` and a drawer moved off-canvas are left out
of controls and text and counted in `omittedControls`, opening the account menu
or the drawer shows up in the click's result, every control after the header
and the open drawer section is the next receipt row's up to the 200-control
limit, a link path navigates on the page's own site, and the snapshot stays
within a 7,000-token budget (about 10,800 before this check, about 5,300 now).
Pages for single rules check that controls under `aria-hidden` or `inert` are
left out, that library-drawn and visually hidden checkboxes stay listed, that a
dropdown escapes a static clipping bar but not a positioned one, that an open
popover and a modal dialog inside small clipping boxes are listed with their
text, that a closed select reads apart from the label beside it, and that a
click's result shows a menu with a 900 ms opening transition fully open.
Only fixed-schema results, timing summaries and inert-page screenshots are kept
under `packages/frontend/test-results/browser-ci/shared-cobrowsing`; the profile
and raw session files are removed.

The same step then runs `scripts/shared-browser-form-submission-e2e.mjs`. It
takes every case of the form-submission table both browsers share
(`packages/browser-action-policy/formSubmissionCases.json`) in real Chromium and
checks that the shared rules report what Chromium then sends (default buttons,
`formaction`/`formmethod`/`formtarget`, `<base href>`, dialogs, new windows).
It then drives the production controller through a hostile default button, a
label of a hidden submit button, a form that opens another window, a
`<base href>` to another site, a keydown handler that moves the form after
approval, submit buttons in a closed shadow tree or laid over a control, and
controls nested inside a hostile submit button, and checks that no cross-site
POST goes out without the prompts for that site. Then a journey planner: under
routine browsing it chooses a start and an end station by label with no prompt
and nothing sent, the planner's own button asks once and the route is read; a
choose says what it chose and, in a form that was not sent, that nothing was
sent yet, naming the form's button with the words about a prompt only where a
press of it needs none, and the option a list already holds says only that, at
once, on the page a sent form came back with too; a
list is named by its own label or the option it holds; a list the page posts
when it changes reaches only the page's own site; the same planner under a
carousel that turns by itself between every snapshot and the step after it
(which changes the page's snapshot id and nothing its reading lists) still has
both stations chosen with the snapshot each step returned, a list that changed
itself is refused by its name and counted, and the planner's button asks once
with a snapshot from before a turn and the route is read; a planner whose stops
have no name its form posts them by names the stops typed into first in the
prompt of its button and of Enter in a stop ("Sends: From, To, Day, Time"),
never a field typed into in another form or in none; and Ask mode asks for each choice, naming the option and the
list, or the option alone for a list with no label. Last, other lists: one inside its own label is named by the label's own
words, a car list with a "Swift" is no payment field, a list that holds several
options is left to the person, an option past the first thousand is found, a
risky choice the person allows and a choice in Octo's own tab send no form
elsewhere, an option that signs in with another account is refused, an answer
on a page that may show a secret names no option, and a list that moves its
options while Octo chooses never gets another option. The Personal Browser lane runs
the same table through the built page bridge in Electron, and a keydown handler
that moves the form there too.

Then `scripts/shared-browser-sign-in-e2e.mjs` plays a task that goes on past a
sign-in ("sign in, then star the repository") on a loopback code host. The
signed-out repository page has no sign-in fields, so its result names its "Sign
in" link, which opens the sign-in page without a prompt; the sign-in page's
result names its username and password fields and says to pause there with
`request_human_input`;
typing into them is refused; the page then draws more buttons under its form (a
passkey), after the click that opened it read it, and the pause with that read
still highlights exactly those fields and ends the turn with nothing sent. The
person then signs in on the page, and a fresh run on the same page (what **Let
Octo continue** starts) stars the repository, asking once before the form post.
A planner whose fields the site marks against autofill alone
(`autocomplete="one-time-code"`) is typed into, a start that opens its list as
a person types with digits too, and the page names no sign-in; digits, or a
word of letters and digits, typed into its destination, a numeric "Code"
field, one that holds 6 characters and one that takes digits are refused
before any prompt, and the code page names them as a sign-in's. So are the only field of a form labelled in words the
rules do not know, a code field that names a list of hints, and one that says
it opens a list while it takes digits. The person's values never reach a
tool's output or the action feed.

Last, `scripts/shared-browser-allowed-step-e2e.mjs` answers prompts on loopback
pages that change by themselves while a prompt waits. On a journey planner, a
carousel shows its next slide, a clock in a link ticks, a live count goes up and
the form is drawn again as it was: the allowed click, typing that sends the form
and Enter in a field each run once, on the control the person was asked about,
and of two controls alike it is always the one they were asked about. A
control swapped for another, a form sent elsewhere, the page's address or
fragment moved (an app that went to another order in its fragment), a shop
carousel's next "Add to cart" shown in place of the one asked about, another
product drawn beside the control in place, a countdown inside its form, a form
given another field, and the twin left once the one asked about went are not
used: the step fails without a terminal code, says it asks the person again,
and its failed command lists their yes and says it went unused (runtime-agent
ends the run at the second, which its unit tests cover); asked again, the new
prompt names the form as it is now. The twin left once the copy Octo read went
before the step is not used either: nobody is asked, and the step is refused
by its name as one the page changed under. A take-over while the prompt waits still
ends the step, and a page that left its site after the yes ends the run with
`approval_stale`. The planner's button under the page's own time picker,
under a carousel's slide laid over the page, or under a banner with no name
whose markup holds a style sheet and hidden words, is refused at once after the
yes, naming the cover by its tag, role and label and never by its text, with
nothing sent; once the cover goes, the next try asks again and runs. Under a
cover that stays, the first refusal says to try once more, and every later try
on that page is left to the person before anyone is asked.

After it, `scripts/shared-browser-page-reading-e2e.mjs` reads loopback pages
whose parts a reading could hide. A details' summary and a tab out of the tab
order are listed and say whether they are open or selected, and opening one
reads what it showed, without a prompt; the radio button, box, radio link and
list option shown chosen say so, and a field's highlighted suggestion does
not; a planner's list and button waiting for its first field are listed as
disabled, and a click, a choice or a pause for the person on them is refused
at once with nothing sent or asked, as a sign-in's pause never names its
password field turned off; a page of 170 taken seats lists its 80 free ones
and its button; a
text area is never named by what it holds. A frame of the page's site and one
of another site are named by their site, canvases as pictures with no text, a
tracking frame and an icon not at all, and no word of a frame is read; a
random-looking frame site under a title with a credential word makes no secret
screen. A long review with a skip link and a pinned header, the same review as
a plain-text file, and one paragraph longer than a reading each read to their
end in parts by following the cut line's scroll, every part within the
reading's 12,000 characters, and a page whose part in view is out of a
reading's reach says so. A page of 701 links lists its last one once scrolled
down, counting those left out, and a closed list of 650 options never crowds
its form's fields out. Password, card and code fields in a frame or a shadow
root carry no value into the reading, a key in a shadow root's read-only
field, or in a control's name the list leaves out, still makes a secret
screen, and a code drawn in boxes of its own is masked. A section a page marks
open is not listed, and a click whose middle lands on a form's button or a
frame inside the control is refused with nothing sent or asked. A cookie banner
is declined by the browser itself once a page settles, whether a step opened
the page or Octo looked at it: its own reject button is pressed and never its
accept or settings, in a banner named after cookies or whose own text speaks
of them (a refusal of only the optional cookies, "Optionale Cookies ablehnen"
or "Reject optional cookies", too, and one worded with an accept's verb,
"Nichts akzeptieren" or "Accept none", beside the banner's accept), the step
says so once the banner is gone, and the reading is the page under it; a banner whose button takes no press yet is pressed and not said to
be declined; a banner with no reject button, one in a frame, one on a page with
a sign-in field or with a frame holding card fields, and a dialog about a
privacy policy on the person's signed-in page that never speaks of cookies are
left alone. A click under a consent notice the browser could not decline, or
under a loading screen, is refused at once in words with no call log (the
loading screen named by its tag and the first words it shows, with "try once
more", as is one whose role says it has none), and a cover that goes a moment
after the page moves is waited for. A
cookie notice is never Octo's step: its accept is never listed, in any
notice, and is counted among the controls left out, while its settings, a
limited accept and a button dressed up beside it stay listed; a click under a
notice the browser could not decline says where to go instead, never to pause
on it; a pause on a notice's own choices is a cookie notice's pause with fixed
labels and each choice outlined, while one on a refusal in words no list knows,
or on a booking's button in small print that speaks of cookies, is a step of
the person's, the booking's button scrolled into view from far down its page;
a pause on an account's deletion a page dressed up as a notice is refused with
nothing outlined or published, and in Octo's own tab nothing is outlined,
nothing is pressed and the notice is never answered; and under a bar whose only
button accepts, the planner's own button works with no prompt. A click whose route the page draws in place 1.5 s later reads it,
after a hidden field, a tip on hover, a suggestion a field drops as it loses
focus or the address changed first, one whose page still reads as before a few
seconds on says so, and a click that changes the page, shows a section, menu,
drawer or carousel item in place, turns a switch on, opens a page or loads the
same one again, a type step, a choice and a choice of the option already chosen
answer at once; a link to a part of the page already in view is read with the
words the page draws for it 1.2 s later; a search typed and not sent says
nothing was searched yet. A field's own suggestion is chosen by a click from a
list that closes as its field loses focus and from one that draws its stops
anew under the pointer, found again by the reading's record and clicked once;
a stop the list no longer shows is not clicked, and the step answers with the
field's suggestions as they read now; for a field that names no list of its
own beside a "Sort by" list, it names no other list's options. On a page with
more controls than a reading holds, the options a field opened past the cap,
and the plain rows of a list drawn under a field that names none (marked
against autofill alone), are listed first and named with the indices a click
then takes to choose one, a row that holds two controls by the one that draws
the stop. A calendar under a day field, one the field names, a list a ticked
box names and a list of the page's own that a search box filters name no
suggestions and add no rows to a reading. A ticket shop's
controls with no name of their own are named by their row or card ("+ beside
“Adult”") and highlighted by that name, while the same rows in a frame are
named by the frame's site and none is listed or counted. A row's words only
tell its controls apart where they are named: reading steps in rows that speak
of deleting, booking or saving go without a prompt, in Octo's own tab too; a
pause on a booking's icon button under a line about cookies is the person's
step; a key beside an icon button names no control, whole or in part; and a
withheld page's controls are named without their rows' words, in its reading
and in a step's words. Every click says which control it hit and what it was
seen to change ("a new page opened", "the page loaded again", "the page
changed, and so did its address", "the page went to "#weekend"", "a dialog
opened", "a dialog closed", "a list opened", "the page changed"), a pass in
the fragment a click went to is masked as the reading's address masks it, and
a button that does nothing on a page too busy to be read is not said to have
changed it. A click on a planner's zoom button after a stop was typed adds that the
field still holds what was typed with none of its suggestions chosen: once,
and never after its own stop was clicked (a stop that reads as it was typed
too), after a key was pressed in the field, or for a date field with a
calendar and a search box that showed no suggestions. A guided
ticket page modelled on one a reading listed with three "unnamed button"s and
no card's "Tickets" is read with each card's control drawn as a button, in a
frame, hidden, as a control of no kind a reading knows, and across a shadow
root (a web component's button with its words slotted into it, and a button
slotted into a card a web component draws): a frame leaves the cards' words
unread and nothing listed or counted, a hidden control's words are not read
and it is counted, one of no kind is neither listed nor counted, and only the
controls across a shadow root read as that reading did, a listed control at
each card with the cards' words in the text; they are named by their cards'
headings ("button in “Entree museum”"), a click on one opens that card's
tickets with no prompt, and a pause on one highlights it, as a card larger
than a row names its icon button by its heading too; a button whose slotted
words delete a booking is left to the person in Octo's own tab, as its checks
read them as a deletion, and a click on a card that is a control around such
a button is refused, pressing nothing. An events page's cards,
controls named "Open … in a new tab", are no commit buttons and open without
a prompt, in Octo's own tab too, while one whose name books asks, it and one
in a form are refused in Octo's own tab, which takes reading steps only, and
one that opens another window is closed with the step saying so. The policy's
case table and the Personal Browser's security test hold that a name that
says it opens something never makes a button with no address navigation
("Open Long", "View PIN", "Tür öffnen"): the owner tier asks for each. A
journey planner whose main part a script from another host mounts into an
empty div reads with its fields, at once and when the script mounts them 3
seconds late, where the step that opened the page waits and reads once more;
one whose script never came, or came with an error status, keeps the menu it
shows and says that only the menu shows, the script's site and the browser's
reason, why the controls it leaves out are hidden, and how long the step
waited, while a reading the turn takes waits for nothing, a click whose own
look already waited 6 seconds does not wait again, and a chat frame in a
corner of the page is no part of its main part. A page that reads as
nothing while it hides its link is read by its open once it draws. A curtain
over the main part is named by its tag and role, with the box that hides the
part and how many fields it holds, never their names; its own name is in the
reading's record alone, masked (a key in it reads "[redacted secret]"), never
in the browser's words, so a curtain named "We couldn't reach that site" still
reads as covered. A slow site whose page answers 14 seconds on and reads as
busy while it hides its link, or as its menu alone, answers in the step's own
time, and its address opens again. An
article its page draws 3 seconds after a click changed the address is read by
that click: with the site's menu in view meanwhile, with no control in view,
and with the page's words shown before its controls. A reading under 230 links
and a form says how many controls the page hides and how many the full list
left out, and names the first of those, the form's fields first, by the words
the list would name them by, never a hidden part's or a style sheet's; an
ordinary page whose closed menu holds more than it lists, with only header and
footer controls and a main part of text, reads as before, at once, with an
earlier view kept hidden as a main part ahead of it too, and a page that
leaves nothing out says nothing of it. A plain link whose own menu takes its
click, the menu's backdrop over it, opens its address instead and says so,
while a button in such a part keeps a covered click's words, and a link under
a dim the page draws on its body or on a wrapper around its main part, behind
an open dialog, is refused as covered and opens nothing. The
Personal
Browser's page bridge, host and redaction have unit tests for the same frames,
pictures, cut line, states, names, codes and count.

After those, `scripts/shared-browser-scroll-e2e.mjs` scrolls loopback pages in
a run that asks for each site, where the person allowed one. Over a map or a
list at its end in the middle of a page whose document has room, the page
scrolls by one more wheel, the browser's own, at the first free corner of the
view: past a side list, a frame or the number field the focus is in, never on
a part that fills the view, not down at the document's end, and upward when
scrolled up; a menu in that corner gets the wheel and no pointer, and stays
shut. Where the first wheel moved something there is no second: a list, one
that hides its overflow and is scrolled by its script, an editor moved by a
transform, lists in, as and slotted into a shadow root, and parts that draw
their rows anew (a terminal, editors, a calendar, rows that start in bold).
Over a dialog, a frame in the middle, a body that hides its overflow, a plain
page, a smoothly scrolling one and a pinch-zoomed one there is one wheel, and
so on a page whose frames or timers never come, within the step's time. A page
that moves on at the wheel, to a site the person never allowed or to another
page of its own, gets no second wheel. Most cases stand for one check in the
scroll step and fail without it. Some checks have no case here, among them the
site half of the check before the second wheel: a move to another site is a
new document too, so these cases pass without it. The Rust test
`a_page_that_moved_on_at_the_wheel_gets_no_second_wheel` pins that half, and
pins that the step reads the address only after the document. Another is the
address check before the first wheel, which the Rust test
`a_page_that_moved_on_at_the_pointer_gets_no_wheel` pins. The result is
`scroll-result.json`, beside the step's other results.

The accompanying UI tests use production React controls with a synthetic native
host to prove Take over waits for confirmed quiescence, keeps manual state across
Expand/Collapse, and sends an explicit Done continuation. Rust/native/hook tests
separately cover shutdown, stale ownership and exact dispatch. These are layered
proofs, not a complete live-model, signed-in Studio handoff or deployment proof.

The tool fixture reports five-sample min/median/max wall times for snapshot and
click at two page sizes. These include process startup, CDP attachment and
settling; they are local responsiveness observations, not pixel-transport latency
or a release performance threshold. Hidden Shared action polling and overlapping
requests have separate regression coverage.

The Shared fixture command on a disposable Linux machine is:

```bash
TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres \
  xvfb-run -a node scripts/browser-profile-e2e.mjs
```

It invokes explicitly selected Rust browser/controller tests, requires both
completion receipts, and fails when dependencies or migrations are missing.
The Shared job retains only a fixed-field `shared-profile/result.json` receipt
under the browser CI results directory, never the profile archive or tokens.
It refuses pre-existing `/tmp/instafy` resources. Both Shared fixtures check the
actual X-display connection after the long builds. A failed profile fixture
retains only fixed diagnostic categories from at most the last 64 KiB of its
owned Chromium log, never raw log lines. Categories are observations, not a
root-cause diagnosis; missing or unrecognized evidence remains explicit.

The four Shared fixture Cargo builds keep JSON artifact discovery unchanged.
On a failed build they report at most eight compiler-error headings and bounded
repository-relative Rust source locations. Quoted payloads, URLs, absolute
paths and credential-like headings are redacted; source snippets, linker
arguments, build-script environment, other JSON records and arbitrary child
stdout are not printed. Each JSON record is limited to 256 KiB for diagnostics;
oversized or unrecognized records are omitted, not inferred. This diagnostic
path does not make a failing compiler or missing executable pass. Crate-relative
locations use the fixed agent/controller callsite context only when Cargo's
manifest matches that exact checkout crate; dependency locations are omitted.
Absolute, Windows and escaping span paths are refused. Reproduce
the complete fixture on disposable Linux to obtain the real compiler error;
passing parser tests alone does not qualify the browser workload.

Compiler child notes can add only fixed observed categories: `linker-failed`,
`linker-killed`, `missing-library`, `undefined-symbol`, `disk-full`, or
`allocation-failed`. No matched note, command, environment, symbol or library
name is printed. Notes are explicitly `absent`, `unclassified`, `matched`,
`limited`, or `invalid`. The reader examines at most 16 direct notes, each at
most 64 KiB UTF-8, 128 lines and 2048 bytes per line; it never recurses. The
existing eight-error/256-KiB-record limits remain. Credential/URL/command-shaped
lines are ignored. These categories report compiler text, not proven causes:
in particular, linker SIGKILL is **not proof of an out-of-memory kill**.

The standard hosted workflow uses Docker to provision disposable migrated
Supabase (Postgres and local authentication); Chromium and runtime/controller
processes run natively on Linux. The profile-only command also accepts a
separately provisioned compatible migrated loopback database. No local Docker
installation is needed to run these checks on GitHub-hosted runners.

The Shared fixture uses a test-only HTTP bridge so the browser receives real
cookies without weakening the production public-only egress policy. It does
not prove network egress enforcement, container isolation, provider stop
ordering, full Studio streaming/control, or model-driven browsing. Those need
their own larger integration fixtures; a green profile lane is not evidence
that those paths ran.

### Signed-in Shared Studio journey

On a disposable Linux host with a **fresh, empty local Supabase stack**:

```bash
xvfb-run -a node scripts/shared-browser-studio-e2e.mjs
```

This separate runner deliberately does not import the general developer
Playwright harness or its environment/credential loaders. It refuses an
occupied database or pre-existing browser resources, obtains only the local
stack configuration, and creates separate throwaway Studio and controller-service
users with `mint-test-user.mjs`. The service identity is explicitly configured
and never enters the renderer; automatic service-account bootstrap is not part
of this lane. It creates the Studio user's project through the real
authenticated controller API, then enables persistence for only that project
on the disposable controller.

The Studio-driving Playwright process uses an empty fixture home and a fresh
browser context. The runner resolves and checks the installed, lockfile-pinned
Chromium executable before that environment isolation, then passes only the
executable path to Playwright. Sharing installed browser binaries does not share
browser profiles, cookies, localStorage, or developer credentials. A missing
installation fails the fixture preflight rather than skipping the journey.
Runtime generations also receive distinct mode-0700 temporary directories
directly below the owned fixture root. These paths are bounded to leave room
for Chromium's ProcessSingleton Unix socket; nesting them below runtime and
lease UUIDs exceeds Linux's socket-path limit and prevents Chromium startup.
The temporary data stays fixture-owned and is removed during final cleanup.

On failure the runner records only fixed provider-validation/launch stages,
numeric response/exit codes, runtime/origin counts, and a closed vocabulary of
runtime startup observations. The owned guardian drains process output with a
bounded classifier; raw log text, grant bodies, URLs, and session material are
never emitted or retained. The run also prints the categories found in Vite's
output, as `[shared-studio] vite diagnostics: ["listening"]` (`null` when Vite
never started), so the job log shows why Vite stopped without the receipt's
artifact. These observations narrow the failing boundary but
do not themselves establish a root cause or count as a passing journey.
Response observers accept the application's `127.0.0.1` → `localhost`
controller normalization only at the exact fixture port, including grant and
clear responses. Browser capability/status and WebSocket diagnostics retain
only fixed operation/event names, never payloads or connection URLs.
If the rendered-page pixel check fails, its console diagnostics include only
canvas and layout dimensions, aggregate light/dark/opaque pixel counts,
live/frozen visibility flags, and bounded counts of browser socket events.
They never include pixel data, page text, URLs, grants or session values; the
existing rendering assertion and timeout still determine the result.

The fresh database must contain only its unchanged migration-seeded provider.
The runner registers its additional disposable provider through the controller's
service-role-only API; environment fallback does not override a populated registry.

Studio launches an actual native runtime-agent through a test-only loopback
allocator implementing the controller's existing provider protocol. The
production runtime restores and launches Chromium; Studio receives real
controller grants and drives the real origin pixel/input paths. Only website
traffic for the inert test origin is bridged into the owned HTTP fixture;
production egress policy remains enabled. The fixture is not a cloud allocator,
container-isolation or network-egress proof. The existing
`VITE_DISABLE_AUTO_RUNTIME_ENSURE` switch disables background workspace
allocation in this lane; the explicit Shared Browser UI launch remains real.

Before restart, the runner inspects the actual encrypted stored snapshot for
the test cookie records and localStorage marker. It then stops the runtime
through the controller/provider acknowledgment path. A replacement must restore
the exact website login state; the test does not rely on a final shutdown save.
Finally, the visible clear action must retire the browser, start a fresh one,
and show empty website data while Studio remains signed in. No model job is
submitted. Only fixed-field result receipts are retained; traces, video,
screenshots, raw service logs, profiles, and session values are not uploaded.
Cleanup removes only this fixture's project, provider registration, both users,
processes and temporary data, leaving the migration-seeded provider untouched.

## Stripe E2E
- `PLAYWRIGHT_STRIPE_E2E=1 pnpm -C packages/frontend test:e2e:payments`

Requires env vars:
- `STRIPE_SECRET_KEY`
- `STRIPE_WEBHOOK_SECRET`
- `STRIPE_PRICE_ID_PRO`
- `STRIPE_PRICE_ID_SCALE`

## Group Conversation Participation

Run `pnpm test:e2e:orgs` against the local stack for the collaboration contract in
`docs/Group-Conversation-Participation.md`. The suite covers permission-filtered participant
discovery, human-only sends without AI credentials, per-sender AI preferences, explicit agent
mentions, idempotent message persistence, and race handling around active agent jobs.

For manual cross-client validation, use disposable local test accounts and the debug bundle built
from the current checkout. Confirm that the same conversation syncs across web, Electron, and the
selected mobile clients, and use `scripts/android-debug-ota-proof.mjs` before trusting Android UI
evidence. Hosted smoke accounts, production endpoints, and release sign-off orchestration are
maintained outside the public repository.

## Provider Requests

`pnpm test:controller provider_request` runs the provider request queue's database tests: held
dispatches on a small pool, the claim window, late answers, a request's age, device targeting, a
job's requests being its requester's alone, and a job's open requests being canceled when a
person interrupts it, its runtime reports it failed, its plan group is canceled or its space is
deleted, and when a device claims one whose job has ended, while a job that holds no grant ends
without locking the request table. They act as the device and the runtime
through the controller's routes, with no hardware and no model, and check that only the
controller reaches the provider tables. They, `tests_job_trigger` and `device_grants` share the
space in `tests_provider_space.rs`.

`pnpm test:controller tests_job_trigger` runs what started a job and an owned device's rules,
with device grants off and on for a list of people (`DEVICE_GRANTS_USER_IDS`), and for a person
the list leaves out.

`pnpm test:controller device_grants` runs device grants on and off, a granted turn leased once,
only within its minute and only by a runtime that says `grantedTurns`, a stopped device serving no grant and what its stop and resume pause, a
stop that ends a granted turn or pauses its grant while one of its calls waits on it, a stop
taking the grants before their requests, a Stop or cancel by any route that pauses the grants
whatever it finds, a new grant replacing those it could not work beside, even one made at the
same moment, and a steer,
which cancels that call and answers it once the turn took the new words. The runtime half runs without a model key, and CI runs it: `cargo test --manifest-path
packages/runtime-agent/Cargo.toml --test provider_mcp` (the broker) and `--test proxy_integration
granted_turns:: -- --test-threads=1` (a granted turn through the real proxy and a scripted model:
on `gpt-5.5`, which calls the broker's tools directly, and on `gpt-6-luna` and the own-AI default,
which are code-mode-only and call them from a code cell, so these need the code-mode host built
first, as [DEV_SETUP.md](../DEV_SETUP.md) describes).

## Local Tri-Client Camera Smoke
- Run: `pnpm test:camera:tri-client:smoke`
- Requires:
  - local stack up (`pnpm stack:up`)
  - a connected Android device over adb with the Instafy debug app installed
  - `.env.user` with `TEST_USER_1_EMAIL` / `TEST_USER_1_PASSWORD`, or `TRI_CLIENT_EMAIL` / `TRI_CLIENT_PASSWORD`
- What it does:
  - creates a fresh local project and conversation
  - opens the same conversation in browser, Electron, and the connected Android app
  - attaches the Android app device as `Camera`
  - sends `@octo capture a front selfie` from Electron
  - verifies the phone captures and the assistant result lands back in the shared conversation
- Useful overrides:
  - `TRI_CLIENT_BASE_URL`
  - `TRI_CLIENT_CONTROLLER_URL`
  - `TRI_CLIENT_SERIAL`
  - `TRI_CLIENT_PROMPT`
  - `TRI_CLIENT_EXPECTED_RESPONSE`
  - `TRI_CLIENT_DESKTOP_CDP_PORT`
  - `TRI_CLIENT_ANDROID_WEBVIEW_PORT`

## Local Two-Device Camera Smoke
- Simulator-backed day-to-day lanes:
  - `pnpm test:camera:tri-client:smoke:ios-simulator`
  - `pnpm test:camera:tri-client:smoke:desktop-provider:ios-simulator`
  - use these when no physical iPhone is connected; they prove provider routing and chat/capture lifecycle without proving real iPhone hardware or permission prompts
- Recommended day-to-day lane:
  - `pnpm test:camera:tri-client:smoke:recommended`
- Physical Android + second Camera device:
  - `pnpm test:camera:tri-client:smoke:two-devices`
- Physical Android + iPhone simulator:
  - `pnpm test:camera:tri-client:smoke:two-devices:ios-simulator`
- Recommended default:
  - use `pnpm test:camera:tri-client:smoke:two-devices:ios-simulator` for the regular multi-device lane
  - use the fully physical lane only when you specifically need real iPhone hardware validation
- Device checklist:
  - Android stays connected over adb
  - both phones stay in the same Instafy space
  - both phones stay unlocked long enough for setup and capture
  - when running the physical iPhone lane, watch for Apple automation or trust prompts
- What it does:
  - creates a fresh local project and conversation
  - attaches Android as the first Camera device
  - attaches an iPhone device as the second Camera device
  - sends one capture request to Android
  - switches the preferred Camera device in `Extensions`
  - sends a second capture request and verifies it routes to the newly preferred iPhone device
- Physical iPhone notes:
  - the phone must stay unlocked and awake during XCTest startup
  - Apple UI automation approval may need to be accepted on-device
  - the separate XCTest runner app (`dev.instafy.studio.uitests.xctrunner`) can require a developer-certificate trust step on the phone even if `Instafy` itself already launches
  - if the run fails before the Instafy flow starts with a certificate-trust or `xctrunner` launch error, trust the developer certificate in `Settings -> General -> VPN & Device Management`, then rerun
  - Apple’s physical-device XCTest automation can still fail before the Instafy flow starts; if that happens, rerun the simulator-backed lane to validate product logic first
  - the run currently needs enough free space on the phone to reinstall `Instafy` for the UI test bundle; if iOS reports insufficient storage, free space on the device or use the simulator-backed lane instead

Recommended camera validation matrix:
- regular camera regression lane: `pnpm test:camera:tri-client:smoke:recommended`
- strongest Android hardware lane: `pnpm -C packages/frontend test:android:camera:smoke`
- strongest cross-device hardware lane: `pnpm test:camera:tri-client:smoke:two-devices`
- use the full physical two-device lane only when you specifically need real iPhone camera hardware evidence

Interpretation:
- use the recommended lane for normal product work and regressions
- use the Android hardware lane when you are changing the Android native capture path
- use the full physical two-device lane only for final confidence that browser/Electron can route to two real phones and switch the preferred device correctly

## iPhone Camera Smoke
- Run: `pnpm test:ios:camera:smoke`
- Requires:
  - a connected iPhone with Developer Mode enabled
  - `Settings > Safari > Advanced > Web Inspector` enabled
  - the Instafy iPhone app installed
  - the phone unlocked during the first automation run
- What it does:
  - opens `Extensions`
  - attaches the current iPhone as `Camera`
  - grants camera permission if needed
  - captures a real photo on the device and verifies Camera records it
