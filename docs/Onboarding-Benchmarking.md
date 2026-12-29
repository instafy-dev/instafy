# Chat-First Onboarding & Benchmarking

Instafy should treat onboarding as a conversation contract, not a separate product maze.

## Product contract

The canonical user flow is:

- The user types a repo intent in chat, for example:
  - `Continue working on my project https://github.com/org/repo`
  - `Import github.com/org/repo`
  - `Open this repo and help me fix the tests`

The system should then:

1. Treat the current space as the target workspace.
2. Import the repo into the current space.
3. If access is missing, trigger GitHub onboarding and then retry the same repo intent in the same space.

Dedicated onboarding UI may still exist, but only as a shortcut surface. It should not contain a separate decision tree from the chat flow.

Cross-space repo reuse is intentionally out of scope here. Spaces are isolation boundaries; a repo prompt should not silently jump the user into another space just because the same repo exists elsewhere on the team.

### First-screen contract

The empty conversation should be task-first and usable without completing a wizard:

- Keep the composer active so experienced users can type their intent immediately. A draft may temporarily hide the AI-choice surface, but must not persist onboarding as completed.
- When the user has no personal AI connection, offer both explicit routes immediately:
  - **Start with included Instafy AI**, using the live daily allowance returned by the controller.
  - **Connect AI I already pay for**, opening the existing AI connection wizard at provider selection.
- Do not repeat these AI choices for a user who already has a personal AI connection.
- Persist a settled included-AI choice as an insert-only per-user/project record so another
  signed-in device adopts it without a lossy client metadata merge. Local storage is only the
  optimistic/offline cache; a failed durable write retries while the choice remains relevant.
- An empty server-created conversation is still empty. A controller conversation id by itself must not suppress the first-run experience; only meaningful message history or an explicit dismissal may do that.
- Do not show the large **Choose your AI** surface when a person enters a known multi-human conversation with AI disabled. This is a human-collaboration entry point, not an AI-onboarding entry point. For a public conversation, consider permission-filtered project peers and already-authorized organization peers as well as people who have already opened the conversation, so the owner-first state does not flash the card. Direct-project guests must not trigger protected organization-directory requests. Preserve the two explicit choices for single-user and AI-enabled conversations when the user lacks a settled personal AI connection; an explicit `@octo` turn still opens the intent-scoped AI setup path when needed.
- AI requirement discovery runs in the background and must not lock or dim the composer.

Interest/task starters stay collapsed behind a user-invoked **Need ideas?** disclosure. They must not render automatically just because the conversation is empty. Opening one only prefills the same composer; it does not create a separate mandatory onboarding path. Once AI access is settled, the collapsed disclosure is the only remaining first-run guidance.

## ChatGPT device-code connection

Browser users can connect their ChatGPT subscription without installing Instafy Desktop:
enable device-code authorization in ChatGPT Settings → Security (or ask the workspace admin
to allow it), generate a code in Instafy, then open the OpenAI login page and enter that code.
Keep the Instafy tab open; it waits for approval and finishes connecting automatically.

The controller must treat HTTP **403 and 404 from the token polling endpoint as pending**,
matching Codex's device-login client. These responses can arrive before the user even opens
the OpenAI page; they do not establish that the user's device-code setting is disabled.
Keep the code usable until authorization, cancellation, or its 15-minute expiry. A 404 when
initially requesting a code means the configured authentication server's device-code endpoint
is unavailable, not that a particular user's ChatGPT setting is off.

## Private-repo fallback

When repo access fails because GitHub auth or scope is missing:

- Prefer GitHub device auth / integration onboarding over asking for pasted tokens in chat.
- After GitHub auth completes, retry the original repo action instead of forcing the user into a new flow.
- Keep follow-up prompts minimal and explicit.

This keeps the UX small while still making private onboarding obvious.

## Hosted import durability

Hosted GitHub import must be durable, not just locally applied.

Expected hosted flow:

1. Download GitHub zipball.
2. Repack and apply it through the space's Origin as one `/apply` with the import's idempotency key.
3. Follow with Origin `/git/sync {expectedRev}`.

What those steps do depends on the origin:

- On the hosted workspace gateway, the `/apply` is itself the commit on canonical `main`, and that
  commit is the import's receipt: a resumed import asks `POST /apply/status` for it before it
  applies anything. `/git/sync {expectedRev}` commits nothing; it checks that the import's commit
  is on `main`, which is how an interrupted import resumes. See
  [Hosted workspace gateway](Git-Service.md#writes).
- On a workspace runtime or Desktop origin, the `/apply` writes the files and commits them locally
  as a baseline, and `/git/sync` pushes that commit to canonical history when the origin has a git
  remote. If that sync is skipped, onboarding can appear successful while the imported files are
  not yet durable in canonical git.

## Benchmark goals

We care about the time it takes for a user to become productive, not just the time it takes to finish a backend task.

Primary metrics:

- `prompt_to_first_file_visible_ms`
  - from sending/importing the repo intent to the first imported file being readable in the workspace
- `prompt_to_import_complete_ms`
  - from repo intent to the controller import response completing
- `prompt_to_canonical_durable_ms`
  - from repo intent to the imported file being readable from the canonical git remote

Secondary metrics:

- `runtime_ready_ms`
  - if hosted runtime/origin startup is part of the path
- `auth_recovery_ms`
  - if private onboarding required GitHub device auth
- `second_user_conversation_visible_ms`
  - from repo intent to the shared conversation becoming visible for another teammate in the same project
- `second_user_file_visible_ms`
  - from repo intent to another teammate being able to open an imported file from the same shared space

## Benchmark matrix

Benchmark these cases separately:

- Public repo, first import
- Private repo, first import with GitHub device-auth fallback
- Small repo
- Medium repo
- Large repo / monorepo
- Whole repo import
- Subfolder-focused import
- Default branch import
- Explicit branch/ref import
- One team, two users, one shared project/space
  - user 1 imports by chat prompt
  - user 2 is already idle in the same space
  - both users should see the shared conversation update
  - both users should be able to open the imported file tree
  - canonical git should contain the same imported file content

## Coverage plan

Minimum required coverage:

- Correctness smoke: imported files are visible locally after onboarding
- Durability smoke: imported files are visible in canonical git after onboarding
- Auth fallback smoke: private repo path requests GitHub onboarding when access is missing
- Human-only shared entry: no AI-choice card or flash while conversation participants and public project/org peers load, including owner-first and invitee-first entry; direct-project guests never enumerate the protected org directory
- Regression boundaries: single-user and AI-enabled conversations retain the intended first screen, while explicit `@octo` still enters AI setup when credentials are missing

Current foothold:

- Playwright smoke coverage now includes both:
  - direct controller import durability
  - chat-first repo-link import durability
- A hermetic Playwright bench now also exists for large public repos:
  - `packages/frontend/tests/playwright/bench/github-import-chat-bench.spec.ts`
  - default repo: `astral-sh/uv`
  - default metrics:
    - `prompt_to_import_complete_ms`
    - `prompt_to_first_file_visible_ms`
    - `prompt_to_canonical_durable_ms`
- Shared-space collaboration coverage now also includes:
  - one user importing by chat prompt
  - a second user observing the same shared conversation in the same project
  - both users opening the imported file through the Files panel
  - canonical durability verification against the git remote
- Auth fallback smoke now checks that a private/access-restricted repo prompt turns into a GitHub connect card in chat.
- Durability smokes should measure and assert:
  - the repo intent/import succeeds
  - at least one imported file becomes readable
  - canonical git remote contains the same imported file content

## Anti-bloat rule

Do not add new dedicated onboarding UI unless the same behavior cannot be expressed as:

- a chat intent
- a small skill/policy rule
- a reusable backend/import primitive
- a thin action-card fallback for auth/consent

If a proposed onboarding step only exists because the system cannot yet resume or retry intelligently, prefer fixing the primitive first.

## Standard public-repo bench

Default command:

```bash
PLAYWRIGHT_RUN_BENCH=1 \
PLAYWRIGHT_ONBOARDING_BENCH_REPO=astral-sh/uv \
pnpm -C packages/frontend test:e2e -- \
  tests/playwright/bench/github-import-chat-bench.spec.ts \
  --max-failures=1
```

Notes:

- This bench is intentionally hermetic.
- It cleans up the created project/workspace/canonical repo after the run instead of keeping benchmark artifacts in the workspace.
- The JSON result is written into the Playwright output directory for that run.

## Hosted benchmark boundary

The public benchmark harness assumes local, disposable state and must not be pointed at a live
deployment. A hosted benchmark runner needs independently reviewed authentication, project-scoped
cleanup, and safeguards that prevent global setup/teardown from mutating unrelated resources.
Deployment-specific endpoints, identities, and invocation are maintained separately.

## Live continuous typing

This opt-in benchmark spends personal ChatGPT subscription quota. Use a disposable
local Docker stack with the [BYOC defaults](../DEV_SETUP.md#42-self-hosted-supabase-docker)
and a current local sign-in from `codex login`. Start in a shell without hosted
endpoint, project or credential overrides. The fixture creates a guest, connects
the subscription through the controller, requests a runtime and turns on
**Continuous typing** in Studio. The browser only needs the guest session.

```bash
pnpm stack:up
PLAYWRIGHT_RUN_BENCH=1 PLAYWRIGHT_LIVE_CONTINUOUS_TYPING=1 \
PLAYWRIGHT_CONTINUOUS_TYPING_PROFILE=five-minute \
PLAYWRIGHT_EXTERNAL_STACK=1 PLAYWRIGHT_FORCE_FRESH_SERVER=1 \
PLAYWRIGHT_CODEX_SANDBOX_MODE=read-only \
pnpm -C packages/frontend test:e2e -- \
  tests/playwright/bench/continuous-typing-live.spec.ts \
  --project=chromium --no-deps --reporter=list --trace=off --workers=1
```

`PLAYWRIGHT_EXTERNAL_STACK` here means the local services were started separately.
Keep `--no-deps` and `--reporter=list` to avoid suite-wide account setup and runtime
cleanup. The fixture removes the credential, project and guest after the test.
Stop the disposable stack with `pnpm stack:down` when finished.

Choose a [script](../packages/frontend/tests/playwright/bench/continuousTypingBench.ts)
with `PLAYWRIGHT_CONTINUOUS_TYPING_PROFILE`.

| Profile | What is typed |
| --- | --- |
| `standard` (default) | Eight short streams at several speeds including a typo, a delayed qualifier, cancellation, corrections and unfinished text. |
| `sustained` | 24 unpunctuated thoughts at 102 ms per key with one 1.15 s pause for a qualifier, then a short burst, cancellation, a late correction and an unfinished thought. |
| `group` | Unnamed specialist requests in both orders, two questions split and routed in one check, conversational follow-ups and a topic switch, typos, a general request, an explicit override and follow-up, a named correction, an unknown handle and a conflicting draft. |
| `five-minute` | 24 graded questions in one continuous stream of 1,898 keys at 160 ms per key. Includes a misspelled Rome headline, a count with nulls, two contextual follow-ups and a switch to an unnamed specialist. |

Both group profiles use two Luna agents sharing the disposable user's sign-in.
The driver types through previews and acknowledgments, leaving natural typos
unchanged. To vary speed, set `PLAYWRIGHT_CONTINUOUS_TYPING_DURATION_MS` to a
target total typing time for the selected profile. It scales the per-key delays
between 25 and 500 ms, rounded up to whole milliseconds. Pauses, browser
overhead, setup and verification take additional time. After each stream the
driver observes for 13.9 seconds and waits up to one more minute for any active
check, preview or delivery to finish. It clears retained drafts between cases.

Save `continuous-typing.json` from the Playwright output directory before another
run. It reports exact sent and retained wording, order, duplicate or unconfirmed
sends, focus, routing and separation of draft checks. A late correction may join
the preceding request or arrive separately if that request already left. Preview,
first dispatch and acknowledgment latencies start at each phrase's last key.
Acknowledgment includes retries under the same ID. A queue
entry confirms queuing. Steering requires an applied command on the expected job
with a message ID. `refusedSteers` counts explicit `no_active_job` and
`active_job_conflict` refusals. Both leave the draft for review.
Medians use the midpoint and p95 uses nearest rank. Canceled checks can count
as failed checks. Check counts include observation time and do not measure quota.

In the group profile, `semantic-split` counts checks containing the first
question and one or more complete words of the second (`jointProbes`).
Exactly one check must select the first question and its correct recipient
before delivery (`jointChecks`). A wait or superseded whole-draft approval
doesn't count as a successful split. `jointCheckStartMs` measures the time
from the first question's last key to the start of that successful check.
If the same decision contains the complete second question and its
recipient, Studio can preview it after the first receipt. If the second
question is still being typed it needs a fresh check. Both deliveries must
match the original wording, order and intended recipients.

The final `verification` checks durable user messages against completed runs and
recipients. The browser checks dispatch order. Another agent can start a run
while a prior request is still queued, so verification allows that agent's
message to be recorded first. The order within each queue must match.
Each direct or queued request must start a run. A steer must reuse
one. The five-minute profile also grades the final assistant reply on each run,
excluding commentary, hidden messages and tool output. It requires a four-word
headline mentioning Rome, one short sentence explaining the changed count and
exact short answers for the other questions, ignoring case and simple Markdown
wrappers. Inspect `verification.answers` for the expected answer, short observed
answer and correctness per question. Unexpected free text and sensitive-looking
values are withheld. Other profiles check delivery only. The report is saved
before and during verification, so use the test exit status to confirm success.

## Credential reuse

For local benches:

- Playwright treats the maintained `~/.codex/auth.json` from `codex login` as the canonical local subscription login; it does not require a pre-existing proxy mirror
- the Codex backend preflight copies that file into a disposable auth directory with directory mode `0700` and `auth.json` mode `0600`, mounts the copy into its temporary proxy, and removes it afterward, so proxy token refresh cannot mutate the canonical login
- when an application-facing test user needs Codex, Playwright sanitizes the subscription auth JSON and provisions it as that user's controller-scoped credential; default BYO/`remote_dynamic` routing therefore exercises user credential enforcement rather than a generic application-proxy auth mirror
- `tmp/proxy-codex/auth.json` remains only a fallback when the canonical login is unavailable; `OPENAI_API_KEY` is the no-file fallback for the isolated preflight

For any external benchmark, authenticate independently and reuse a credential already connected to
that disposable test account. Never copy a developer's local Codex authentication into a hosted
environment.
