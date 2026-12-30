# Credits and Billing

Credits are team-scoped and enforced by the runtime controller. The Credits panel surfaces balance, ledger activity, and Stripe-backed subscription management.

Checkout is initiated from the active project context, but any subscription or refill applies to the owning org's shared ledger rather than only that project.

The important product rule is that Instafy keeps one shared team balance and one ledger. AI prompts, hosted runtimes, and tunnels should all debit the same pool, with category-specific metadata attached to the ledger rows so teams can understand what they paid for without reconciling multiple quota systems.

The current controller still stores that balance as integer billing units. The Credits panel can now render those units directly or approximate them in USD using `BILLING_UNITS_PER_USD`, which keeps the accounting integer-safe while making the UI easier to reason about.

Ledger posts are idempotent. A burn or refill that carries an idempotency key (the managed-AI reserve, adjustment and refund, a hosted-runtime billing bucket, a tunnel grant, or a keyed `POST /credits`) writes at most one row per org, project and key, and a repeated key never moves the balance. The ledger's insert trigger enforces this under the org balance lock, before it changes the balance, so concurrent retries are covered too: the first post wins, and no later post with that key writes a row or moves the balance. The controller normally reports such a retry as `deduped`. If the balance ran short in between, a burn retry can instead be rejected as insufficient credits. A post without a project or without a key is never deduplicated.

Instafy AI uses OpenAI `gpt-6-luna` (GPT-6 Luna) by default. The operator pays for managed turns and charges the shared team balance. The controller pins `CODEX_MODEL_PROVIDER=openai` and sends `MANAGED_AI_MODEL_ID` as configured. Operators should choose a model OpenAI still serves because the runtime replaces retired ids such as `gpt-4*` and `o3*`.

Personal connections use the owner’s subscription or API account. A ChatGPT login, including **Codex on this computer**, defaults to `gpt-6.3-astra`. An OpenAI API key defaults to `gpt-6.1-sol`. Older ChatGPT connections with the previous automatic Sol default inherit Astra without a database migration. An agent with a saved Sol or Luna choice keeps it. Earlier versions sometimes saved Sol automatically on the agent itself. Those rows look identical to a deliberate choice, so they also stay on Sol. To follow the connection’s default, choose **Default** for that agent’s model.

The compatibility floor for older OpenAI model ids remains `gpt-6.1-sol` (`OWN_AI_DEFAULT_MODEL_ID` in `runtime-contracts`). When a job starts, the controller raises older versions, including mini, nano and `o`-series ids, to that floor without rewriting saved agents. It preserves picks at the same or a newer version, an older higher tier such as `gpt-6-astra`, and the deliberate lower-cost option `gpt-6-luna` (`OWN_AI_SMALL_MODEL_ID`). A native Codex child agent can request a different model on personal connections. Model availability depends on the account’s plan.

The pricing envs define the rates users are actually charged. The defaults match the public `gpt-6-luna` standard-tier API list prices verified on September 22, 2026:
- input: `$0.10 / 1M` (`MANAGED_AI_INPUT_USD_MICROS_PER_1K=100`)
- cached input: `$0.01 / 1M` (`MANAGED_AI_CACHED_INPUT_USD_MICROS_PER_1K=10`)
- output: `$0.50 / 1M` (`MANAGED_AI_OUTPUT_USD_MICROS_PER_1K=500`)

The previous managed default, `gpt-5.6-luna`, listed at `$0.20 / $0.02 cached / $1.20 per 1M`, so the same turn now costs users roughly half the credits.

For comparison, `gpt-6.1-sol`, the OpenAI API key default, lists at `$2 / $0.10 cached / $10 per 1M` (standard tier, prompts up to 272K input tokens, verified October 27, 2026), the same as the previous own-AI default `gpt-6-sol` except for cached input, which is half of `gpt-6-sol`'s `$0.20`. OpenAI's model pages also list prompt-cache writes for both at `$2.50 per 1M`. If you set `MANAGED_AI_MODEL_ID=gpt-6.1-sol` (or any other model), set the three pricing envs to that model's rates in the same change; the defaults only make sense for Luna.

If you point the managed path at a different provider/model, update the pricing envs accordingly.

## Plans
- **starter**: 200 billing units / day (free, approx. `$0.20/day` at the default `BILLING_UNITS_PER_USD=1000`)
- **pro**: 2,000 billing units / day (Stripe)
- **scale**: 10,000 billing units / day (Stripe)

The plan catalog is stored in Postgres (`billing_plans`) and seeded via `supabase/migrations/20260000000022_billing_plans.sql`. Controllers read this table to resolve `planId`, daily credit limits, and default platform limits.

### Platform Limits (today)
- **starter**: 3 active tunnels (default), 1 active Instafy Cloud runtime
- **pro**: 10 active tunnels (default), 3 active Instafy Cloud runtimes
- **scale**: 25 active tunnels, 8 active Instafy Cloud runtimes

The runtime limits come from `supabase/migrations/20260000000045_fundable_runtime_concurrency.sql`. When a space is refused by the limit, the controller hands it an idle runtime from another space in the same team; see `RUNTIME_LIMIT_RECLAIM_IDLE_SECONDS` in the controller README. A message queued behind the limit is retried in the background and sends once a hosted machine is free; after 30 minutes on the limit it fails with a reason and its managed-AI reserve is refunded (see [Runtime Machines](Runtime-Machines.md#waiting-on-the-runtime-limit)).

Limits are overrideable per team through a protected server-side administration path. Never expose
service-role credentials to the browser.

### Credits-only tunnels
If the tunnel broker is configured to call the controller ACL hook, you can make tunnel uptime consume credits:
- Set `TUNNEL_BROKER_HOOK_SECRET` + broker config
- Set `TUNNEL_CREDIT_BURN_AMOUNT` and interval envs (`TUNNEL_CREDIT_BURN_INTERVAL_SECONDS`, `TUNNEL_CREDIT_BURN_LEAD_SECONDS`)

Recommended defaults (Starter = 200 credits/day):
- `TUNNEL_CREDIT_BURN_INTERVAL_SECONDS=480` (8 minutes)
- `TUNNEL_CREDIT_BURN_AMOUNT=10` (~75 credits/hour → ~80 tunnel-hours/month)
- `TUNNEL_CREDIT_BURN_LEAD_SECONDS=60`

### Credits-only Instafy Cloud runtimes
Instafy Cloud runtimes (provider `instafy-cloud`) can burn credits while a runtime has an active lease:
- Set `HOSTED_RUNTIME_CREDIT_BURN_AMOUNT` and `HOSTED_RUNTIME_CREDIT_BURN_INTERVAL_SECONDS`
- When a burn fails due to insufficient credits, the controller stops and releases only the lease it tried to charge. A replacement lease on the same machine is billed separately.

Note: the controller defaults `HOSTED_RUNTIME_CREDIT_BURN_AMOUNT=0`, so hosted runtime metering is disabled until you configure these env vars. Until then the Credits panel leaves hosted machines out of Usage and out of its line on what spends credits, which names only what the policy meters (`isMeteredRate`: enabled and above 0 credits a minute).

You can also override hosted runtime metering per runtime type via
`runtime_providers.metadata.billing` (controller reads `creditBurnAmount` plus
`creditBurnIntervalSeconds`). Restart the local controller after changing it.

Propagation: provider billing config is cached in the running controller. Restart the controller
after updating `runtime_providers.metadata.billing`; hosted deployments may instead use their
protected administration plane.

Recommended defaults (Starter = 200 credits/day, assuming tunnels are also enabled):
- `HOSTED_RUNTIME_CREDIT_BURN_INTERVAL_SECONDS=480` (8 minutes)
- `HOSTED_RUNTIME_CREDIT_BURN_AMOUNT=90` (plus tunnel burn ~= 100 credits/8 minutes total → ~8 runtime-hours/month)

### Credits-only managed AI
Managed Instafy AI can run without a user-provided provider key and burn the shared team balance per prompt:
- Set `MANAGED_AI_ENABLED=true`
- Set `MANAGED_AI_LABEL` to the user-facing product name
- Set `MANAGED_AI_CREDIT_BURN_AMOUNT` to the reserve debit taken before a prompt runs
- Set `MANAGED_AI_DAILY_PROMPT_LIMIT` to cap the managed-AI prompts a person sends in any 24 hours
  (default 20). The window rolls: a prompt counts for 24 hours after it is sent, so once the cap is
  reached the next prompt is free 24 hours after the oldest one counted
  (`count_recent_managed_ai_prompts`), not at the start of a day
- Set `MANAGED_AI_MODEL_ID` to the upstream model id used for managed turns (default `gpt-6-luna`)
- Set `MANAGED_AI_MODEL_LABEL` to the managed model name shown in the UI (default `GPT-6 Luna`)
- Set `MANAGED_AI_CHAT_REASONING_EFFORT` to the reasoning effort of a managed chat turn (default `medium`; empty or `off` keeps the runtime's `high`)
- Set `MANAGED_AI_INPUT_USD_MICROS_PER_1K` (default `100`, that is `$0.10 / 1M`)
- Set `MANAGED_AI_CACHED_INPUT_USD_MICROS_PER_1K` (default `10`, that is `$0.01 / 1M`)
- Set `MANAGED_AI_OUTPUT_USD_MICROS_PER_1K` (default `500`, that is `$0.50 / 1M`)
- Set `MANAGED_AI_WEB_SEARCH_USD_MICROS_PER_SEARCH` to what one web search of Instafy AI costs
  (default `10000`, that is `$0.01`: OpenAI's `$10 / 1K` searches), charged on top of its tokens;
  see [Web search for Instafy AI](#web-search-for-instafy-ai)
- Set `BILLING_UNITS_PER_USD` if you want the UI to expose USD equivalents for the shared balance

By default, spaces use a person's default AI connection when they have one and can use
managed AI otherwise. When managed AI is available, the first personal ChatGPT setup offers a
preselected account-wide default. Clear **Use ChatGPT as my default AI** before signing
in to keep using the included allowance. Pre-existing accounts keep their saved choices.

Studio checks `canDefaultFirstChatGpt` from `GET /me/credentials/requirements`. It saves
the new connection without switching (`makeDefault: false` on import or
`preserveDefault: true` on device start). If selected, Studio requests
`POST /me/credentials/:id/default-if-first` after saving the login and, for device
sign-in, verifying it. The controller checks the account again so this operation cannot
replace another default. Studio never retries a refused selection as an unconditional
switch. The explicit **Make default** action and `makeDefault` on
`POST /me/credentials/codex` remain available. When managed AI cannot run turns, the
controller can still select a first connection as before.

`GET /me/credentials/requirements` reports
`managedAi.available` whether or not the person has a default, and `managedAi.unavailableReason`
when it is false: `disabled`, `no_proxy` (`PROXY_BASE_URL` unset), `proxy_unreachable` (its
`/healthz` failed), `proxy_needs_credential` (it reports `requiresCredential=true` and the
controller has no `MANAGED_AI_OPENAI_API_KEY` to lease) or `daily_limit_reached`.

Managed AI still runs through the proxy, and the proxy that matters is the one the runtime calls:
hosted runtimes talk to their own per-runtime proxy sidecar (`http://proxy:8789` in
`docker/docker-compose.runtime.provider.yml`), not to the controller's `PROXY_BASE_URL` proxy.
A managed turn carries a proxy token with no credential id, and the sidecar has two ways to serve
it:
- Set `MANAGED_AI_OPENAI_API_KEY` on the controller (`OPENAI_API_KEY` in the controller environment is honoured as the fallback, which is how hosted deployments already pass the key). The controller serves that key through the
  proxy credential-lease route under a fixed managed credential id, so a sidecar without static
  credentials (`remote_dynamic`) leases it like any other credential. The key stays on the
  controller; provider hosts and runtime containers never hold it. This is the recommended setup.
- Give every proxy a runtime calls static credentials (`OPENAI_API_KEY` or an API-key `auth.json`
  at `/opt/instafy/proxy-codex/auth.json` on each provider host), and set `PROXY_PINNED_MODEL` on
  it to `MANAGED_AI_MODEL_ID`. Without it the proxy serves managed turns on its key with whatever
  model a job asks for, speech, transcription and hosted tools such as web search included, and
  logs once that the managed model is not pinned. Both runtime compose files set the sidecar's
  `PROXY_PINNED_MODEL` from the environment that runs `docker compose`, which on a provider host
  is the provider service's: `PROXY_PINNED_MODEL` there, or else `MANAGED_AI_MODEL_ID`; an
  explicitly empty `PROXY_PINNED_MODEL` means no pin. That entry overrides the sidecar's env file,
  so a value in `proxy-credential-lease.env` has no effect.

A sidecar with neither refuses managed turns with `proxy token missing credential_id for BYOC
request`. Only a job token, which carries a run id, is a managed turn. The controller also signs
credential-less tokens without a run id at agent login and runtime register; every proxy with
controller integration refuses those with the same error, so they never spend the platform key,
static credentials included. (A proxy with `PROXY_REQUIRE_CREDENTIAL_CLAIM` refuses every
credential-less token earlier, with `proxy token missing valid credential_id claim`.)

Managed turns run only on Instafy-hosted runtimes. A managed dispatch whose job would be pinned
to a desktop or another private self-hosted runtime, through the chosen runtime or the agent's
own runtime setting, is refused with "Instafy AI runs on hosted machines, not on your own
computer. In Machines, press "Use best available" or unpin the agent, or connect your own AI to
use this computer." (error code `managed_ai_hosted_runtime_required`, with the runtimes
in `details.runtimeIds`) before the proxy check, the daily prompt count and the reserve, so it
spends nothing.

A private runtime nobody chose is left, not refused. A desktop is selected for its owner the
moment it connects, Studio names whichever machine it finds ready, and a chat keeps asking for
the machine it was last on. The managed jobs of a dispatch that comes to a private runtime in one
of these ways go as if no computer were connected: to the hosted runtime selected for the space,
or, with none selected, unpinned to the space's hosted runtime, started first when it is off. A
hosted runtime works from the space's saved version. Such a turn does not see files changed in the
computer's folder and not saved to the space yet, nor any file of a Desktop that syncs with no git
remote. The person's message then names no machine. Its agents on the person's own AI stay on their
computer while it is up, and so does a message that needs no Instafy AI, for which the computer
stays selected.

The computer is not left when no hosted runtime of the space is up and none can be started for its
team, because the provider has no endpoint or is closed to that team: the dispatch is refused. The
person's own pick in Machines, a runtime a request names that its chat has not been on and an
agent's own runtime setting are choices, and are refused. So is a dispatch that follows its runtime
for another reason: a browser turn, a spread plan, a send an agent's job makes and a service-role
dispatch. For automations see [Automations](Automations.md#where-a-run-happens).

The exception to the refusal is a chosen runtime that is not dispatch-ready: not ready or
running, without a heartbeat in the last 90 seconds, or without the agent and origin
capabilities, as a stopped desktop is. Dispatch unpins its queued jobs from such a runtime,
private or not, and a hosted runtime of the space answers the turn, reserved and charged like
any other managed turn. That job is not refused. A ready private runtime is refused, and so is an
agent's own runtime setting that names a private runtime other than the chosen one, even one
without a recent heartbeat. A setting whose
[machine is off](Runtime-Machines.md#an-agents-own-machine) does not count: the agent's jobs go where
those of an unpinned agent go. Dispatch queues such a platform job unpinned in its own transaction,
so nothing after the commit can leave it pinned to the stopped runtime.
With `MANAGED_AI_ENABLED=false` there is no Instafy AI to point at, so a user's dispatch there
gets the usual "Managed Instafy AI is unavailable right now" refusal instead. In a skill-mode
ambient turn such a managed participant is skipped instead, by the same rule: it gets no job, its
run is closed with `metadata.managedAiSkipped.reason = "self_hosted_runtime"`, and the human's
message and any own-key participants go ahead.

A private self-hosted runtime never leases a platform AI job, whatever `MANAGED_AI_ENABLED` says,
so unpinned managed work waits for a hosted runtime; own-key jobs and terminal commands still run
there. With managed AI off the controller refuses the managed credential lease, so only a proxy's
own static key can serve a credential-less job, and a private runtime calls the proxy the
controller names unless its owner sets `PROXY_BASE_URL`. That key belongs to the deployment, so
the rule does not relax with the flag. Service-role dispatches, which have no managed gate (plan
workers, lead continuations, and queued sends with no user), are therefore refused the same way
whether or not managed AI is on:
- A skill-authored plan whose workers have no credential of their own would run them only on
  the planning agent's desktop or self-hosted runtime. A plan that reuses the runtime pins them
  there. A plan that spreads them leaves them unpinned, but only its parent runtime and the
  extra runtimes started for it, on the parent's provider, may take them, and those are private
  too. While the planning runtime is dispatch-ready, as it normally is right after the planning
  turn, the workers stay in that workspace rather than moving to a hosted runtime, so none is
  queued: the planning run fails with the reason, the conversation gets it as an error message,
  and a message queued behind the planning turn is sent. A reusing plan whose runtime is no
  longer dispatch-ready (the desktop stopped, say) is not refused: its workers are unpinned as
  above, and a hosted runtime runs them. A spreading plan is refused whatever its runtime's
  state.
- A refused lead checkpoint is written to the conversation as an error message, once per plan.
  A lead checkpoint whose runtime is no longer dispatch-ready is unpinned instead, like the
  workers of a reusing plan.
- A refused queued send is marked failed in the send queue.

A platform AI job that is already queued where only private runtimes could lease it (pinned to
one, or a spread plan worker whose parent runtime and plan runtimes are all private), queued
before this refusal existed, or by any path around the refusal, is failed by the controller's
idle sweep once it has been queued for 30 seconds, with the same reason in its run and
conversation. A job unpinned between the sweep's check and its failure is left queued. A
managed-AI reserve it never used is refunded, as for an expired requeued job. A plan worker
failed this way runs its plan's lead checkpoint as a canceled worker does: once no worker of
the plan is left live, the lead is queued, or refused as above, once per plan.

The controller puts `CODEX_MODEL=MANAGED_AI_MODEL_ID` and `CODEX_MODEL_PROVIDER=openai` in the
job secrets (`/agent/secrets`, `secrets.rs`) of every job on the platform lane: an AI job whose
target has no credential, whether or not it names an agent. This keys on the job itself rather
than the `managedAiUsed` flag, so skill-mode ambient evaluations that have not answered yet and
service-role worker and lead-continuation dispatches get the managed model too. Own-key jobs and
terminal commands keep their agent's model, and with `MANAGED_AI_ENABLED=false` no job is
changed, because the credential-less lane is then the proxy's own key. Not every platform job
reads those secrets, though: a write-scoped worker lane that the runtime runs in parallel never
fetches job secrets, and a job whose secrets fetch failed has none. Both still ask for the
runtime's fallback model (`OWN_AI_DEFAULT_MODEL_ID`), which lists far above Luna's rates (see the comparison above).
The managed credential lease therefore carries `pinnedModel`, and the proxy
sends every request on it as `MANAGED_AI_MODEL_ID`, whatever model the job asked for; speech and
transcription are refused on it. A pinned request also forwards only codex's client tool types
(`function`, `custom`, `namespace`, and `tool_search` with `execution: "client"`), in `tools` and in
the `additional_tools` and `tool_search_output` input items, and drops any tool that names its own
model, so a hand-built hosted tool such as `image_generation` cannot run on the platform key.
Hosted OpenAI tools are off on a pinned lease: credits price tokens, and a hosted tool bills per
call on top of them. The proxy therefore also drops any tool search OpenAI would run from the tools
a pinned request finally carries, including the default tools the proxy adds for a ChatGPT login.
The tool filter follows the pin, like the model and the audio refusal, not the lane: only the
platform lane is ever pinned, and a user's own key or ChatGPT login is never pinned. The pin needs
both a controller and a proxy that know `pinnedModel`. Either can be updated first: until both
are, requests keep the model they ask for. This is separate from the key rollout order in the
next paragraph. Native web search is available on ordinary turns using an onboarded ChatGPT
account. The controller identifies that credential for the runtime, and the proxy independently
requires an authenticated BYO lane with a leased ChatGPT credential. An unpinned lease alone
does not qualify: managed, static and API-key connections still cannot forward hosted web
search. Bounded browser and provider-tool turns keep their existing tool restrictions.
Search on a ChatGPT connection uses that account's provider allowance; Instafy does not infer
subscription quota consumption from token counts or charge its managed token credits for it.
Native searches do not use the CLI search counters or direct-reader page budgets. Those limits,
private-network checks, actual access refusals, explicit user site policies and browser permissions continue
to apply to Instafy's own readers. Instafy supplies no curated website denylist.
Codex selects the search transport for the model: Responses Lite uses the proxy's native search
route. On a person's own ChatGPT login its provider response has no token-usage receipt, so search
attempts are recorded separately with unknown usage; model token totals do not measure the
account's complete search cost or quota. A managed run on the controller's OpenAI API key has no
ChatGPT login, and OpenAI's ChatGPT search endpoint does not serve an API key. With the proxy's
`PROXY_MANAGED_NATIVE_WEB_SEARCH` on (off by default), the proxy answers such a run's native search
itself with OpenAI's hosted `web_search` on the platform key, which OpenAI bills at $10 per 1,000
searches plus the search content's tokens at the model's input rate. A static ChatGPT login serving
managed runs (a local stack) searches the same way through the login's own search, on its
allowance. The proxy logs each of these searches with its job, model, tokens and billable
searches, never its query (see the proxy README), and tells the runtime what each search cost,
which the person pays in credits. The controller grants native search to a managed run only with
its own `MANAGED_AI_NATIVE_WEB_SEARCH` on, so a managed run searches only with both switches on;
see [Web search for Instafy AI](#web-search-for-instafy-ai).
Static proxy credentials serving managed turns get the same pin from `PROXY_PINNED_MODEL`, as described above.

The pricing envs are standard-tier rates, so the platform key also serves only OpenAI's standard
service tier. `priority` costs about twice as much per token, `flex` and `scale` are priced apart,
and a request that names no tier runs on the OpenAI project's own default tier, which the project's
settings decide (`auto` follows it too). The proxy therefore sends every managed Responses and Chat
Completions request to the OpenAI API with `service_tier: "default"` explicitly. A managed request
that asks for any other string tier, such as `priority`, which codex's Fast mode sends, is
overridden to `default` rather than refused, so a stray codex setting never fails a managed turn.
The proxy logs each override when it hands the request to its upstream HTTP client, and counts it
as `serviceTierOverrides` in the `platformLane` health object, next to `serviceTier`; a request
refused before that, for bad input or a failed lease, is not counted. A tier that is not a string,
which codex never sends, is refused with 400 `service_tier_not_allowed` before the proxy leases a
credential or contacts the provider. A static ChatGPT login serving managed turns sends the ChatGPT endpoint no
tier, as before, since how that endpoint treats one is unverified; its overrides are counted and
logged with no tier sent. The tier goes only to OpenAI's own API by default:
`PROXY_PLATFORM_SERVICE_TIER_ENDPOINTS` is `openai` (hosts under `openai.com`), `all` (any endpoint
that takes a tier, for an OpenAI-compatible provider that accepts `default`) or `none`, since such
a provider may reject the field or its value. A request to an endpoint the setting leaves out goes
with no tier, as before this rule, and its override is counted and logged the same way. The
`serviceTier` health field says whether the lane's requests carry the tier; for the controller's
managed lease, whose endpoint comes with each lease, it says what the setting implies. Speech and
transcription refuse any tier but `default` with the same 400 instead of overriding it, since the
proxy forwards audio bodies as sent and codex sends them no tier. This rule follows the lane, not
the pin: it holds however the platform lane is served, pinned or not. A user's own key or ChatGPT
login is sent no tier, as before this rule, whatever its request asks for. The rule needs only the
proxy, so it can ship before any codex upgrade: today's runtime sends no tier, and every managed
Responses and Chat Completions request to the OpenAI API now goes out as `default`.

Roll the proxy out first. Setting `MANAGED_AI_OPENAI_API_KEY` is what makes the controller
advertise managed AI and charge for managed turns, so every provider host must already run a
proxy image built from this change (`RUNTIME_PROXY_IMAGE`) before the key goes on the
controller. Set the key first and an older sidecar keeps rejecting the turns the controller is
already charging for.

The managed lane's job secrets also set the reasoning effort of a managed chat turn. A
platform-lane job with the default chat intent (`feature`), Shared Browser and Personal Browser
turns included, gets `CODEX_MANAGED_AI_REASONING_EFFORT` next to `CODEX_MODEL`, set from
`MANAGED_AI_CHAT_REASONING_EFFORT` (default `medium`). The runtime runs the turn at that effort
instead of the `high` it uses for a chat turn on the person's own login or key. Own-key jobs,
every job with `MANAGED_AI_ENABLED=false`, and a job whose secrets fetch failed keep `high`, and so
does every managed chat turn when `MANAGED_AI_CHAT_REASONING_EFFORT` is empty or `off`. Team
planning turns, plan workers (`multi_agent_plan`) and lead checkpoints keep their own effort on
either lane. An agent's own reasoning setting and the runtime's `CODEX_RUNTIME_REASONING_EFFORT`
still win, and a recovery retry or finalization pass still drops to `low` as before. A runtime
older than this change ignores the value and keeps `high`.

A desktop or other private self-hosted runtime never runs a managed turn, so its turns keep
`high`. A self-hosted controller is different: `MANAGED_AI_ENABLED` is on unless it is set to
`false`, so a controller that never sets it treats a credential-less job on its own hosted
runtimes as managed, and that chat turn drops to `medium` even when the lane is the operator's own
proxy key. Set `MANAGED_AI_CHAT_REASONING_EFFORT` empty or `off` there to keep `high`.

BYOC users connect an API key or sanitized `auth.json` through the credential flow. Neither
credential path belongs in a Vite environment or browser bundle. Only the controller writes
credential rows: a signed-in person reads their own but cannot change or delete one directly, and
a lease always sends an API key to its provider's own endpoint, never to one stored in the row.
A turn sent on a person's own AI connection never moves to the managed lane: when the connection's
row is gone, which deleting its person does too, no runtime leases the turn. The idle sweep fails
it once (`ai_connection_removed`) and says why in its conversation. Removing a connection in Studio
or the CLI keeps its row and revokes it: a turn already queued on it still starts, and then fails
because the credential lease refuses the connection.
`MANAGED_AI_STARTUP_CHECK=true` makes the controller fail closed when its own proxy can serve
neither path; it does not probe per-runtime sidecars. When the check passes, the controller logs
how that proxy serves managed turns, from the `platformLane` object on the proxy's `/healthz` (see
the proxy README): the controller's lease or the proxy's static credentials, with their kind and
pinned model.

The controller now reserves units at prompt dispatch and then reconciles the final charge after completion from actual input/cached/output token usage. Cached tokens are a subset of the reported input tokens, so only the uncached remainder is billed at the input rate and the cached prefix is billed once at the cached rate. The shared ledger keeps both the usage metadata and any follow-up adjustment row when the final charge differs from the reserve.

A message to several agents, some on Instafy AI and some on the person's own AI connection (an agent saved with its own key or login), holds one reserve and one daily prompt slot, and only its Instafy AI turns settle that reserve or give it back. Dispatch marks the prompt managed, and stamps the managed markers (`aiAccessMode: managed`, `managedAiUsed` and the reserve's trace, `managedAiCredit`) only on the jobs and runs of the targets without a credential. An own-connection target's job and run get `aiAccessMode: byoc`, `managedAiUsed: false` and none of the reserve's markers, as in a message with no Instafy AI target. Completion reconciliation, the failed-turn refunds and the expiry sweep read those markers per job, so an own-connection turn is billed by that account and never in credits, whichever reply ends first: its tokens never measure the prompt's charge, its failure gives nothing of Instafy AI's back, and its reply is worded as the person's own connection's.

When several of a message's agents answer on Instafy AI, the message is charged every one of their replies' tokens. The first of their turns to settle settles against the reserve under the prompt's adjustment key (`managed-ai-adjustment:{promptId}`), and the reserve row records that turn (`settledJobId`) and its cost. Each later Instafy AI turn of the message is charged its whole cost under a key of its own (`managed-ai-adjustment:{promptId}:{jobId}`). Every adjustment names its turn (`jobId`) and the message's reserve (`reserveIdempotencyKey`), and the Credits log adds a message's rows up into its one row. The reserve and the daily prompt slot come back only with the last of the message's Instafy AI turns to end, when none answered. While another of them is still queued or running, or once one has answered, a refused or empty turn gives nothing back. A queued turn that no runtime has held in a deleted space does not count, since it never runs. One message's settlements and refunds take turns on its prompt row (`select … for no key update`), so exactly one settlement goes against the reserve, and none races a refund.

That usage is the `turn.completed` event at the end of the turn's Codex run log, so every turn that runs to its end, with a reply or a failure, is settled from its own tokens, short or long (a failed one may then be given back: "Failed turns" below). A turn the person stops is not: it sends no usage, and costs its reserve ("Stopped turns" below). The runtime cuts a long run log down to its first and last events within the completion payload's limit of 80 entries per list, which keeps that last event. (A runtime older than this keeps only the first 80 events of a long log, so a turn of more than 80 events reaches the controller without its usage and costs only its reserve.)

Reconciliation never holds a turn's reply back. The completion first commits and publishes the reply and the run's end, and then lets the conversation's next queued send dispatch, which reserves its own credits; after a plan worker's turn that drain waits until the lead's continuation is queued. The completion then writes Home's rows, reconciles in a transaction of its own, and only after that queues a plan lead's continuation and announces `credits.updated`; its response waits for all of it. An attempt fails when the reconciliation returns an error (the org lookup, a ledger write) or when any statement in it failed, even one that was only logged (a ledger reference, the run's credit trace): Postgres turns `COMMIT` on such an aborted transaction into a rollback without an error, so the controller checks the transaction before it commits. A failed attempt is logged as an error, rolled back whole and tried once more, right away; the adjustment row is idempotent per turn (the prompt's key for the turn that settled its reserve, the turn's own for any later one), so a retry never charges twice. A reconciliation whose second attempt fails too no longer fails the completion: the run keeps its reply, the reserve stands as the charge, the controller logs the failure as an error, and nothing retries it later.

A multi-agent planning turn becomes terminal when the controller dispatches or refuses its plan,
before the runtime submits its completion receipt. The controller accepts that receipt once from
the original runtime, job attempt and runtime generation, retaining the planning calls' usage and
artifacts without reopening the job or dispatching workers again. It uses the same managed-AI
reconciliation as ordinary completion; repeated delivery does not charge again or add completion
events. Task-usage diagnostics remain separate from the primary run-log usage used for billing.

Known gap, recorded only: until the proxy metering cutover, this reconciliation charges the token
counts codex reports, and codex multi-agent v2 subagent requests never get one, so legacy billing
under-charges them. The proxy sees their upstream usage, so its meter charges them once metering
moves there; nothing changes the legacy charge before then.

A failed managed-AI turn gives back its prompt reserve and its daily prompt slot
(`refund_managed_ai_reserve_on_failed_completion`) when the request was refused before any model
answered and nothing shows a model was reached. The refusals are:

- the proxy refused the request (auth, configuration, a sign-in it could not renew, or the
  provider refusing access: a 401, 424 `upstream_credential_refresh_failed` "Upstream
  credentials could not be refreshed.", 424 `upstream_configuration_error` or 403
  `upstream_access_denied`; refund reason `proxy_auth_rejected`);
- the provider refused it for a spent plan window or quota ("You've hit your usage limit",
  `usage_limit_reached`, `usage_not_included`, `insufficient_quota`, or the proxy's sentences
  for them; reason `provider_limit_rejected`);
- the proxy or the provider refused the request as sent: any other client error the proxy
  answered, such as its own 400 or the provider's 400, 404 or 413 (reason `request_rejected`).
  The proxy answers with a status only before it streams anything.

Nothing shows a model was reached when there is no completed Codex turn, no visible message or
tool update (the routing pre-observation, a command the runtime runs and shows before the
model's first call, does not count), and no call in the job's usage receipt that did not end in
an error or that recorded usage (a call records usage only from a model response that
completed). Codex stores only the proxy's message, not its JSON code, so each code's fixed
sentence counts as the code. A timeout (408), a throttling 429, a 5xx or a dropped connection is
no such refusal: it may have cut a paid answer short. A failed turn that left the person nothing
is refunded anyway, under the rule in "Failed turns" below, which covers every failure. The
refund row is keyed per prompt, so a completion delivered again, the other rule, or the expiry
sweep reaching the same prompt, never writes a second one. The Studio tells a managed-AI run that hit the limit that Instafy AI is unavailable
(`aiAccessMode` on the run's final message), with no "Try again", since a resend before the
window reopens fails the same way. It says when to come back, in the reader's own clock ("Try
again after Sun, Nov 15, 12:03 AM."): Codex words the reset in its machine's clock, and the
runtime passes it on as the moment in UTC (`usage_limit_reset.rs`). A copy of the chat carries
the same sentence, never the service's own.

Ambient multi-human evaluation turns defer the managed reserve and prompt count until
the agent actually answers. Telemetry and explicitly hidden progress do not start a
charge; a completion-only answer does, before usage reconciliation. Streaming followed
by completion charges once. A swallowed `NO_RESPONSE` stays uncharged, while a later
real answer starts normal billing. BYOC and scheduled-automation billing keep their
existing rules. See [group participation](Group-Conversation-Participation.md).

Starter guidance with the current defaults:
- 200 units/day is the whole shared free budget
- managed AI has a soft cap of 20 prompts in any 24 hours by default
- tunnels and hosted runtimes burn from the same pool, so heavy infra usage reduces how much managed AI remains that day
- once per UTC day the balance tops back up to the daily limit, so what is left of one day's
  credits never adds to the next day's: the first status read or charge of the day that finds
  the balance under the limit adds the difference. A balance at or above the limit gets nothing
  then, but that day's top-up is still to come: the first time a later read or charge finds it
  under the limit, that day, it is topped back up, at whatever hour that is, by however much it
  fell (`attempt_daily_refill` and `daily_window_allows` in `credits.rs`)

### Turn off Instafy AI in a space

A space owner can open **Space settings → Overview → AI usage** and turn off
**Allow Instafy AI**. Members can see the setting. Existing spaces start with it on.
Turning it on leaves the deployment's AI settings, account limits and any stricter
automation requirements in force.

When it is off, choose a personal subscription or API key in **Your AI → Connections**.
Make it your default or choose it for an agent. If no eligible connection exists, the
controller refuses turns that require Instafy AI. This also applies to automations,
delegated work and retries. Changing the setting doesn't change anyone's default or
share a login. A personal API key can still incur charges from its provider.

You can still use Instafy Cloud. [Machines](#credits-only-instafy-cloud-runtimes)
and [tunnels](#credits-only-tunnels) have their own rates. To use one particular
subscription for an automation, keep that connection's specific requirements in place.
The space setting permits any otherwise eligible personal connection.

Wait for active managed turns to finish or stop them before switching off. Blocked
queued jobs cannot acquire a lease. The controller settles them through the existing
failed-job process and refunds unused reservations. Already incurred usage can still
settle. A later change to the setting does not resubmit failed work.

For self-hosted upgrades, apply `20261230093000_project_ai_policies.sql` before
updating the controller, then update the proxies and clients. The controller checks
eligibility before reserving credits and granting or renewing work. A controller-connected
proxy also checks the signed space on each managed request, including requests using a
cached or static key. Only HTTP 204 from `POST /internal/managed-ai/authorize` permits
the request. Upgrade the controller first because old controllers lack this route.
An old proxy cannot recheck already issued tokens. Standalone proxies without a
controller have no notion of spaces.

### Web search for Instafy AI

Instafy AI (a managed run) searches the web with the AI's own search only when two switches are
on. Both are off by default, and each is read at startup: a value that is not a boolean (`1/0`,
`true/false`, `yes/no`, `on/off`) stops the service.

| Switch | Set on | Default | What it does |
|---|---|---|---|
| `MANAGED_AI_NATIVE_WEB_SEARCH` | the controller, the same on every node | off | Puts `native_web_search` in the signed proxy grant of a managed job (no credential of its own, on a run, an intent that runs the AI) when it is leased and each time its grant is renewed. The runtime then turns search on for that job's ordinary turns, never for its routing step or a browser or granted turn. The proxy also asks the controller before every search, and the controller refuses it while this switch is off: the live off-switch. |
| `PROXY_MANAGED_NATIVE_WEB_SEARCH` | every proxy that serves managed runs | off | Lets a run with that grant search through the proxy's search bridge: OpenAI's hosted web search on the platform's API key, or, where the managed lane is a static ChatGPT login (a local stack), that login's own search, on its allowance. Each search is logged (see the proxy README). A machine's proxy reads it when the machine starts, and keeps it until the machine stops. |

A person's own ChatGPT login is not affected by either switch: its grant follows the live login,
as before, and its searches run on that person's plan, with no Instafy credits and no limit of
Instafy's. A person's own API key gets no search.

**What a search costs.** Each search Instafy AI runs costs the person credits, at what OpenAI
charges for it, passed through:

- **The price.** One search costs `MANAGED_AI_WEB_SEARCH_USD_MICROS_PER_SEARCH` (default 10,000
  micro-dollars: OpenAI's $10 per 1,000 searches), plus its request's tokens, the pages' content
  among the input, at the managed rates (`MANAGED_AI_*_USD_MICROS_PER_1K`), each kind of token in
  whole micro-dollars rounded up as a turn's are. A turn's searches together are rounded up to
  whole credits at `BILLING_UNITS_PER_USD` (`calculate_managed_ai_web_search_charge` in
  `credits.rs`). At the defaults (1,000 credits a dollar) one search is 10 credits plus its
  reading: one that read 8,412 tokens of pages and wrote 391 costs 12 credits, and two such cost 23.
  The search runs as the managed model, or as `PROXY_MANAGED_WEB_SEARCH_MODEL` when the proxy sets
  one, but its tokens are priced at the managed rates either way.
- **What counts as a search.** One query the proxy's search bridge searched: the queries the
  chat's "Searched the web" step names. A query the bridge refused, merged with another or did not
  run, and a search that failed, cost nothing. On a local stack, whose managed lane is a static
  ChatGPT login, a search reports no tokens and costs its price alone.
- **When it is charged.** With the turn's completion, whether the turn succeeded or failed: the
  runtime adds up what the bridge said each search of the job cost (the proxy README's
  `search_usage`), over all of the job's runs (a recovery retry's searches are its job's too), and
  the completion carries it as one `ai/web-search-usage` artifact (`searches`, `input_tokens`,
  `cached_input_tokens`, `output_tokens`). A turn that searched and then ended in an error or its
  time limit has no `turn.completed`, so none of its tokens are reconciled, but its searches ran
  and are charged. The completion charges them on the turn's message (its `promptId`), once per
  job: a `managed_ai_web_search` row with the key `managed-ai-web-search:{promptId}:{jobId}`,
  apart from the turn's reserve and adjustment, so a completion settled again writes nothing new.
  The searches have run, so their cost is owed whatever the balance: a balance that cannot cover
  them is charged what it holds, and the row records the rest as `cost.unpaidUnits`, as a turn's
  tokens are settled (an empty balance gets no row, and the controller logs what went unpaid). A
  turn that costs nothing (one Instafy started that ended without a reply and left nothing, a
  failed turn that left nothing) is not charged its searches either; a search step is a step that
  worked, so a turn that searched leaves something. A turn the person stopped sends no
  completion, so its searches are not charged. Only a job charged as Instafy AI
  (`managedAiUsed`) is charged its searches. A background check that may decline (an ambient
  evaluation, whose charge waits for it to speak: `managedAiBillingDeferred`) gets no search
  until it answers (below), and one that declines is charged nothing, its searches included. A
  job on the person's own AI connection never is, whatever its completion says.
- **In Credits.** The activity log shows the row as "Web search" with its credits, next to the
  turn's own row, and the graph counts it with the AI.

**At most 2 searches a message.** A message runs at most 2 searches in all, or 8 when the person's
own words in it ask to research in depth or to search further or more thoroughly (a comparison,
reviews or a page to make do not by themselves): its routing step says so (`deeperResearch` in its
answer), and its job tells the controller (`POST /agent/jobs/:job_id/web-searches`). The
controller keeps the message's count, and the proxy asks it before each search
(`POST /internal/managed-web-search/claim`, runtime-controller `managed_web_search.rs`):

- the count is the message's, kept with its task budget: a team plan's jobs (its lead, each
  worker, the lead's continuation), the replies of a message to several agents, and a build
  Instafy starts after the browser (a hand-back, with the turn whose card it carries on) share it,
  whichever machines they run on;
- a search sends only as many of its queries as the message has left, and the model reads that
  only the first of them ran;
- a search with none left does not run, and the model reads, in place of its results, that the
  message has already used its web searches, to answer from what it has already found or read, to
  read a page whose address it has, and to say what it could not check; and that a message gets
  more only when the person's own words ask for deeper research. Nothing is searched or charged
  for it, and the chat shows no search;
- the proxy settles each check with how many of its searches ran, and the rest (a search that
  failed) go back to the message (`POST /internal/managed-web-search/settle`). Each check has
  the proxy's own id, so the same check asked or settled again changes nothing more, and one
  whose answer the proxy never read (the controller was slow, or the answer was lost) is settled
  with none: nothing is searched or charged for it, the model reads that web search could not be
  checked just now, and the message keeps its searches, even if the check lands only afterwards;
- a native helper, and a recovery retry of the turn, search from the turn's searches. A retry
  that starts afresh, on a new thread, reads what the earlier attempt's searches answered and the
  pages it read, and does not search: the message's searches are charged once;
- a turn put back in the queue (its machine stopped, its lease lapsed, or a short rate limit) runs
  again as the job's next lease attempt. On the machine that ran the attempt before, it goes on
  with that attempt's searches, as before. Any other machine, or that one after it started again,
  holds none of them, and no completion charged them: the job tells the controller the attempt
  starts over (`starts_over`, with the same report), those searches go back to the message, and
  the attempt may search again, charged for what it searches. It does not read what the earlier
  attempt found, which only that attempt's machine had;
- a background check that may decline (an ambient evaluation) is not let search until it answers:
  the model reads that, to answer, it says in a short sentence what it will look up, unless it
  already has, and then searches like any turn. That sentence reaches the controller as the
  search goes out, so a search the check makes waits up to 3 seconds for it before it is refused.

The runtime keeps to the limit as well, for the turns it runs itself: a hand-back goes on with
the allowance of the turn whose card it carries on, and a job's later attempt with its earlier
attempt's, while the runtime that ran them is up. Searches a call held and did not run go back to
the message. The limits are `MANAGED_WEB_SEARCHES_PER_MESSAGE` and
`MANAGED_WEB_SEARCHES_FOR_DEEPER_RESEARCH` in `runtime-contracts` (`research.rs`).

**Turning it on.** OpenAI bills the platform key for each search, and each costs the person
credits. A controller or runtime from before the per-search charge lets searches run uncharged and
without the allowance, and a proxy from before it reports no tokens, so searches cost their price
alone. A proxy from before the controller's check runs a message's searches without asking it
(each job keeps only its runtime's limit), and a proxy that asks a controller from before it runs
none: update all three before turning search on in production. To turn it on in a test
environment:

1. **The proxy first.** Set `PROXY_MANAGED_NATIVE_WEB_SEARCH=true` where the proxies that serve
   managed runs read their environment (both runtime compose files pass it through,
   `docker/docker-compose.runtime.yml` and `docker/docker-compose.runtime.provider.yml`), and
   restart them. On an API key, check once that the managed model can search:
   `openai-proxy search-probe --model <MANAGED_AI_MODEL_ID>` where the key is (one billed search).
2. **Then the controller.** Set `MANAGED_AI_NATIVE_WEB_SEARCH=true` in its environment and
   restart it; with several controller nodes, set it the same on every one of them (each reads
   it at its own startup, and decides from it every grant it leases or renews and every search
   the proxy asks it for). Its log says the switch is on. Jobs leased from then on get search.
3. **Check one turn.** Ask Instafy AI something that needs today's information. The turn's line
   says it searched the web, its Details list the words each search sent and the pages it
   returned, the proxy logs one `[proxy] managed web search {…}` line per search, and Credits shows
   a "Web search" row with the searches' credits beside the turn's own.

To turn search off at once, turn the controller's switch off (set it off and restart the
controller, every node). The proxy asks the controller before every search, so the next search on
every machine is refused: the model reads that web search is off for now and answers without it,
nothing is searched or charged, and the chat shows no search. Running jobs go on: none is stopped,
and a job whose grant is renewed after that keeps running with search off for its later turns.
While controller nodes disagree, a search is let run or refused by the node that answers it, so
change every node together. The proxy's own switch is read when each proxy starts, and a
machine's proxy starts with the machine, so turning it off reaches only proxies started since;
such a proxy answers each Instafy AI search as not searched, as above, and the turn goes on. With
only the controller's on, the proxy answers each search the AI tries the same way.

### Failed turns

A turn that ends in a failure ("…so this turn stopped." with **Try again**) costs nothing when it
left the person nothing: no reply or note, no step that worked and no file written. A step is a
command, a tool call, a web search or a file change, and it worked unless its last report is a
failure or a command's non-zero exit (one whose end never arrived counts, since it may have
worked). Looking at the browser's tabs, its state or
the page it is on (`list_tabs`, `status`, `snapshot`), or at what the turn's tools offer (Codex's
`list_mcp_resources`, `list_mcp_resource_templates` and `read_mcp_resource`), is not a step that
worked, and neither is the routing pre-observation the runtime runs itself before the model. Such a turn gets its reserve and
its daily prompt slot back (refund reason `failed_turn_without_result`), and its tokens are not
charged, even though its model ran: a browser turn whose every page failed to open is one. A turn
the sweep fails after its machine was lost is judged the same way, whether or not a runtime held
it, under the sweep's own refund reason (`system_turns.rs` `turn_left_nothing`). So is a browser
turn that a stop of its machine fails on the spot, since it cannot move to another machine ("The
Shared Browser closed when its machine stopped."; `give_back_reserve_of_lost_browser_turn`). Its
reserve comes back with the end of its run, just after the stop commits, never inside the stop
itself; if that write is lost, the idle sweep ends the run, and gives the reserve back, from 60 s
after the stop. It comes back once, whichever of them ends the run.

A failure alone is not proof that the person got nothing. The runtime fails a turn whose model
ended without a final answer, and a model can be asked to do that after doing the work: the files
stay in the space, and a command's output and Octo's notes stay in Details. So a failed turn that
left any of these is charged as any turn is, from its own tokens. The refusals above leave nothing
by definition, so they keep their own refund reasons.

The failure says when the message cost nothing. When everything the person's message started adds up
to nothing in the end, its failure block shows one plain line under its sentence: "This message used
no credits." Everything is each of the message's prompts' reserve, settlements and refunds, and any
card, browser turn or search it paid for: a message whose routed card was paid ("Turns Instafy
starts by itself" below), or whose earlier try was charged before Try again or Instafy's own retry sent it again,
cost something, and its failure says nothing of credits. The controller adds up the ledger rows
that name those prompts when it writes the failure, and stamps the sum on it (`messageCredits`:
`used`, in credits, and the `promptIds` it covers; `message_credits.rs`). A message's parts are
the jobs its failed job's record leads back to: a card's browser turn to the turn that posted the
card, a hand-back to its browser turn and card, a resend to the failure it sends again, a Continue
to the runs its Stop ended, and a Let Octo continue to the run it goes on with. A refund that lands
after the failure is written, as when the turn of an agent named after this one in the same message
ends without an answer and so gives the message's reserve back, writes the failure again with the
new sum. So does a charge that lands after it: a turn's tokens and searches are charged just after
the turn ends, so the failure of another agent's turn of the same message, refused in that moment,
says the message used no credits only until that charge lands. Only a turn on Instafy AI gets a sum: a
turn on the person's own AI never uses credits, so its failure says nothing of them. Nor does a
turn of a team plan, whose planning turn is charged once its plan goes out, or a failed turn whose
tokens or searches are still to be charged. A message a member records in the chat themselves
never carries a sum: only the controller writes one. Instafy AI's usage-limit row already says
the stop is not the person's credits or plan, so it shows no second line. What is charged and
refunded is the same as without the line: it only says what happened.

### Stopped turns

A turn the person stops (**Stop** in the chat) costs its reserve, 1 credit by default, however
much or little it used. The Stop cancels its job and its run at once and gives nothing back
(`conversation_stop.rs`), whether or not a machine had started it. The turn sends no usage after
the Stop (a report it sends then names only what it changed: `agent/stopped_turn.rs`), so its
tokens are never settled against the reserve, neither more nor less, and its daily prompt slot
stays used. A message the routing step sent to Instafy's browser has already paid for that step's
card (1 credit, "Turns Instafy starts by itself" below), so stopping its browser turn leaves 2
credits in all. A turn Instafy started by itself follows its own rule below:
stopped, it costs nothing unless it had already done what that rule charges for.

**Continue** and **Retry** under a stopped turn send no extra words. When Stop interrupted the build
after a browser turn that had finished, **Continue** sends that build's hand-back again, a hand-back too
("Turns Instafy starts by itself" below). Otherwise **Retry** sends the stopped request again in the
person's name, which runs as any message they send does: it holds its reserve, uses a daily prompt
slot, and costs what its turns use.

### Undo

**Undo** under a turn's files is no message, so it costs nothing and uses no daily prompt slot:

- a change the turn's save took is undone by a new saved version that reverses it
  (`POST /git/revert-commit` on the space's origin);
- a change a turn the person stopped left unsaved is undone by putting its files back in the folder
  the turn ran in, as the saved version has them (`POST /git/revert` on that folder's own origin,
  which keeps what it undoes under Unsaved work).

The one line an Undo leaves in the chat's history ("The person undid the change from “…”") is no
message either: it is not shown, runs no turn and costs nothing.

When neither can undo it (other work is in the files: a later turn's, the person's own, or the
saved version holds more than this change; or a save that failed), the card offers **Ask the agent
to undo it**. That sends a message in the person's name, which runs a turn as any message does: it
holds its reserve, uses a daily prompt slot, and costs what its turn used.

### Turns Instafy starts by itself

A turn Instafy starts by itself, not the person, costs nothing unless it does what it is
charged for. There are three:

- a browser hand-back, which takes what a browser turn read back to the turn that is building a
  page or a map, or takes the person's message there when the browser turn the routing step sent
  it to opened no page and asked Octo to make it, or opened no page with a build after it anyway;
  the controller sends that one itself, in the
  person's name, as that browser turn ends ("Hand-back" in [Shared Browser](Shared-Browser.md));
- an automatic retry, which Studio sends once when a turn fails for a passing reason, a dropped
  reply or a short rate limit ([Chat activity](Chat-Activity.md));
- a card's browser turn: the browser turn that carries on Octo's `request_browser` card with the
  card's own task. Studio opens it by itself, or the person presses the card; billing cannot tell
  the two apart, and both ask only what Octo asked.

**Try again** on a hand-back whose turn failed, and **Continue** on one the person stopped, send
that hand-back again (its claim on the browser turn, never the words its prompt is stored with), so
each is a hand-back too, charged as one.

Each kind reserves its credit at dispatch like any other. A hand-back or an automatic retry is
charged when it ends with a reply (it succeeded and posted something that is not empty), and its
usage is then reconciled like any turn's. `NO_RESPONSE` is no reply only where the controller
swallows it and posts nothing, as for an evaluation turn in a group chat; any other turn posts it
as its message, so it is a reply. A team plan it writes is its reply once the plan goes out. One
that ends without a reply is charged all the same when it left the person something, by the test
in "Failed turns" above: a note, a step that worked or a file written. Otherwise it could do the
work and then fail, or be stopped, for free; and since the failed turn an automatic retry repeats
costs nothing when it left nothing, the whole request would be free. A decline the controller
swallows still costs nothing, as it does for an evaluation turn the person sent.

A card's browser turn is charged when it did something in the browser beyond looking at the page
it was given: it opened a page or a tab, clicked, typed, pressed a key or scrolled, or ran any
other step that worked. A step whose time ran out before its site answered stops that load, so
it opened nothing; it fails and does not count. Looking at the tabs, the browser's state or the
page does not count, and
neither does its reply: a refusal is a reply too, as when the turn finds the browser on a page that
has nothing to do with its task and stops.

A turn of any of these kinds that is not charged (a hand-back or an automatic retry that left
nothing and fails, is stopped, expires, ends without a reply or has its plan refused, or a card's
browser turn that did nothing in the browser, including one that a stop of its machine failed)
gets its reserve and its daily prompt slot back (refund reason `system_turn_without_reply`, or
`browser_card_without_page` for a card's browser turn), and its tokens are not charged, even when
a runtime already ran it; the runtime's later receipt for a refused plan bills nothing either. The
turn it continues or retries follows the rules for a turn the person sent ("Failed turns" above).

Each of these turns also takes a prompt slot of the person whose turn it continues when it is
dispatched, as a message they send does, and gives it back when it is not charged. So one card flow
uses up to three of the default 20 prompts in any 24 hours: the turn that posts the card, the card's
browser turn, and the hand-back when the card continues building.

A message the routing step sends straight to Instafy's browser runs no model turn of its own: its
job posts the browser card alone, so it costs its reserve (1 credit by default), and the routing
step is not billed. That card's task is the person's own words (with, in a chat with no browser
turn yet, a line on what they carry on), so its browser turn is not a card's
browser turn above but the person's own turn, charged as any turn they send: looking at the page and
replying is charged too, and it is refunded only when it fails and leaves them nothing ("Failed
turns" above). It uses two prompt slots, three with a hand-back. A message typed right after a
browser turn goes through the routing step too, so one it sends to the browser ("keep going") costs
the same.

Billing reads only the controller's own marks on the job (`system_turns.rs`):

- the `browserHandBack` record that dispatch stamps on a hand-back it checked;
- `metadata.automaticRetry`, which dispatch stamps on a resend marked `retryAutomatic: true` only
  when the message its `retryOfMessageId` names is this conversation's and belongs to a failed run
  of a prompt the sender sent, at most 10 minutes ago; the resend repeats that prompt's words, with
  no attachments and no browser, as Studio's own resend does; that run was not itself a turn
  Instafy started; nobody has sent a prompt in the conversation since; and no other automatic
  retry of it was dispatched;
- `metadata.browserCardTurn`, which dispatch stamps on a browser send that names its card in
  `browserRequestOf` (`"job:<card job>"`) only when the card is the `action_request` message that
  turn's runtime posted, the card's turn is one the sender sent and not itself a turn Instafy
  started, the send asks the card's task and nothing else (the task alone, or after Studio's
  continuation prefix, `system_turns_fixtures.json`), it carries no attachments, and no browser
  turn carried that card on before. A card a turn Instafy started posted stays the person's own
  to carry on, so free turns never chain. For a card the routing step posted for the person's own
  message (`browserRequest.routed`), the stamp adds `routed: true`, and billing reads that turn as
  one the sender sent. It also says what that card answers (`answers`: the person's new `message`,
  or a `continue` under a Stop with `requestSentAt`, when the request it sends again first went
  out), which only the choice of the turn's browser thread reads, never billing.

A send that fails a check still goes out, as an ordinary turn, and a client's own copy of any mark
is dropped at dispatch and on recorded messages. Nothing of the person's rides on these turns:
whatever words a hand-back was sent with, it asks only Studio's "Continue building with what the
browser turn found." (one that carries on a message sent straight to the browser reads that
message's own words as its request, from the controller's record, never the send's), and one that
carries attachments is refused. A send that carries words for
one agent (`agentPromptSegments`, or `agentSelection.promptSegments`, which dispatch hands that
agent in place of the send's own words) is never stamped as an automatic retry or a card's browser
turn, and a hand-back that carries some is refused. Words someone sends into any of these turns
while it runs (a steer) make it theirs: the steer marks the job `steeredByPerson`, and from then on
it is charged as a turn they sent.

### Local-engine turns

A local-engine turn, one message whose sender had their own Claude Code carry it out on their own
computer ([Local-engine turns](Local-Engine-Turns.md)), costs no credits, whether it succeeds,
fails or is stopped. Instafy AI and the Instafy proxy take no part in it: it runs on the sender's
own Claude Code sign-in, under Anthropic's current terms, and that sign-in may bill their Claude
plan or their own API or cloud account. So dispatch takes no reserve and no daily prompt slot and
writes no `ai_usage_jobs` row, the turn adds no ledger row (the Credits panel's log shows none),
and its completion reconciles nothing: it drops any `codex/run-log` artifact the job sends, so no
usage it reports can be billed.

The usage such a turn shows is Claude Code's own report, in Details only: "Claude Code reported:
input N, cached M, output K", with the model it ran (a `claude_code_turn_usage` row marked
`billed: false`). Input counts every input token Claude Code reported, its cache writes and reads
included, as a Codex turn's input includes its cached tokens, and cached counts the cache reads;
a message's stats count them the same way and name the model. It counts tokens and never shows a
cost: the runtime drops Claude Code's own cost estimate, which is an API price, not what a Claude
plan costs.

### What one turn is billed for

A turn is billed once, from the tokens of its first attempt: the `turn.completed` usage at the end
of its first Codex run log (`extract_turn_usage_from_artifacts`). When the runtime tries again
inside the same turn (a recovery retry, a final wrap-up pass after a missing answer, the
wrap-up pass that asks a browser turn for the finding lines it left out, or the second pass
that reads the pages a browser turn named unread before its build), that
attempt is not billed, and neither is the routing check the
runtime makes with the model before a building turn. An automatic retry that Studio sends is a turn
of its own (above).

A turn's charge is its exact cost rounded up. Each kind of token (uncached input, cached input,
output) is priced in whole micro-dollars, rounded up, and the turn's sum is rounded up to a whole
credit, so a turn that used any tokens costs at least one credit (`calculate_managed_ai_usage_charge`
in `credits.rs`). Over many short turns the rounding adds up: 16 turns whose exact costs add up to
112.87 credits are charged 123.

### Why a short follow-up can cost as much as a long turn

Uncached input sets the floor of a turn's price: $0.10 per million tokens, against $0.01 cached.
Every request of a turn sends its thread's history again; the provider bills it as cached only from
the start of the request up to where it first differs from a request it saw before. That start
depends on the turn's lane (runtime-agent `final_output_mode_for_runtime_job` and
`runtime_base_instructions`):

- a turn that writes files runs `plain_text_write`, with its own base instructions and no output
  schema;
- a question or a one-command turn runs `strict_structured`, with other base instructions and the
  final JSON schema, which the provider puts ahead of the instructions;
- a Shared Browser turn runs with the `strict_structured` output format, base instructions of its
  own (the `strict_structured` ones without the command tool and file writes, which its thread
  keeps for its life), the browser's developer instructions and only the browser's tools: a page's
  text is untrusted, so it has no shell, file or helper-agent tools.

Each chat keeps two Codex threads (runtime-agent `ThreadLane`). Its Shared Browser turns resume its
browser thread, which holds only those turns: each starts from what it is asked (the person's words
or a card's task), and a new or lost browser thread is given the chat's earlier browser turns (what
each was asked, and what it found quoted as a building turn reads it: its findings and what it
didn't find) and of the rest only the person's own messages. Each request of a resumed browser
thread sends every page its turns read again: a comparison's fill-in on a thread whose latest
request was about 114k tokens made 25 requests of 117k to 193k tokens, nearly all cached, and cost
49 credits. So the browser part of a new message the routing step sent to the browser starts a new
browser thread from the chat's replay once the thread's latest request sent more than 60k input
tokens (what its card answers comes from the controller's stamp on the part's send, as the
history a turn is given lists no card); a shorter thread is resumed, and so are the turns of one
message (its second pass, a Let Octo continue, and a Continue under a Stop whose thread ran a turn
of the stopped message). A stopped or failed part saves no thread, so a Continue whose thread's
latest request came before the person sent the message it carries on, and the Try again of a part
that failed after leaving a long thread, start a new thread too.
How a turn is charged is unchanged. Every other turn
resumes the building thread, which never holds a page: what the browser read reaches it only as
quoted page data. A building turn on a restored thread reads the browser turns since that thread's
last turn (each one's request and reply, bounded and labelled as a hand-back's record is), a
hand-back reads its checked record, and a new or lost building thread reads the same turns quoted in
its replay of the chat. A chat whose turns shared one thread before starts both threads again once.

So a turn's requests reuse its own lane's earlier requests, and only while the provider still holds
them (a few minutes). Moving between building and browsing no longer sends the other lane's turns
again: a browser turn after building turns starts with its browser thread's last request, and a
building turn after browser turns with the building thread's, plus the short quoted list. A lane's
first turn in a chat pays its start uncached, about what a chat's first turn pays, and so does a
turn after a pause. Inside the building lane a question and a build still start differently, so the
first build after a question, or the first question after a build, pays what the thread added since
that kind of turn's last request. A one-command turn ("open the map"), the chat's first in its
lane, sent its 75k-token history uncached once and cached once, and cost 9 credits; with the start
cached it would cost about 2. A browser follow-up after a browser turn was 97% cached.

A run's developer instructions (its lane's rules and browser policy) are sent when a thread starts
and again, once, at a turn whose run differs from the one the thread last read: an ordinary turn
after a write turn adds its own rules again (about 370 tokens), and a browser turn whose approvals
start differently its browser policy (about 1.8k). A note for one turn only (a page another chat left open)
adds about 100 tokens, and the thread's next turn without it withdraws it in about 25. Each stays in
the thread's history, at the start of the turn that sent it, until the thread is compacted. The
proxy puts the developer messages that open a thread, with Codex's own instructions, into the
instruction message at the start of each request, and leaves each later one in its place, as a
developer message. So a turn that changes its run instructions or adds or withdraws a note sends
them after the history its thread already sent, and its first request starts with the whole of its
lane's last request, which a provider that still holds it serves from its cache.
`tests/run_instructions.rs` prints, for every turn, the share of its first request that starts as
its thread's latest earlier request on the same instructions, tools and output format; it is the
same on a ChatGPT login and on an API key:

| Turn | Share |
| --- | --- |
| Run instructions and note unchanged | 88-92% |
| A browser turn that adds or withdraws the note | 89-91% |
| A browser turn after building turns, as when a card's chat goes back to the browser (its browser thread holds none of them) | 88-91% |
| A building turn after browser turns (its building thread holds none of them) | 87% |
| A turn whose run text changed, on the same tools (an approval start, an MCP turn after an ordinary one) | 83-96% |
| An ordinary turn back after a Summarize or a write turn (what those added is not cached) | 70-78% |

While each chat had one thread, a browser turn back after an ordinary turn started 81% cached (what
the ordinary turn added was not), and the first ordinary turn after browser turns 0%: a browser turn
turned helper agents off on the shared thread, so its tools differed. Before run instructions
followed each turn after its history, every change of run instructions or note was 0%: it changed
the start of every later request. A thread started before run
instructions followed each turn is given its run's instructions once more at its next turn, after
its history too. A Chat Completions upstream (a DeepSeek, Z.ai or Gemini key) still gets every
developer message in its first message, because those providers differ on instructions later in a
request; there a turn that changes its run instructions or note still pays its history uncached
once.

The same test prices every turn as billing would (its `cost` lines): a request's tokens are its
bytes / 4, the cached ones are the start it shares with its thread's latest earlier request on the
same instructions, tools and output format, and a turn is billed for its first run's requests at the
default prices, rounded up as above. Four browser flows run there as a person meets them: a
comparison page whose browser turns hand back twice, research that keeps going in the browser, a
sign-in pause the person lets Octo continue, and a form.

### Measuring root-call usage

The runtime also emits a content-free `ai/task-usage` artifact (`version: 1`) for
instrumented root Codex invocations. Its calls distinguish `routing`, `main`,
`recovery` and `finalization` (a wrap-up pass after a missing answer), and identify each root
invocation and internal
attempt separately. This is diagnostic measurement: it does not change customer
credit deductions, prompt counting or participation, and adds no conversation messages.
The existing credit reconciliation still uses the primary run log's usage.

The controller validates the receipt and stores it under
`runs.metadata.aiTaskUsage[<job UUID>]`, including successful silent evaluations
and failed completions. A repeated write replaces that job's receipt rather than
adding its tokens again. This is the latest accepted completion's receipt, not
an accumulated history of every lease attempt. The receipt is extracted before
the general 1 MiB artifact cap, so large logs do not erase this bounded measurement.
Receipt validation allows at most 128 calls and 64 KiB; run metadata retains at most 32
job receipts and sets `aiTaskUsageTruncated: true` if another is omitted.
Duplicate receipts or call identities, unsupported schemas and malformed
counters are rejected. Older runtimes without receipts leave this field absent.
Dispatch and recorded-message authoring strip `aiTaskUsage` and
`aiTaskUsageTruncated`; only authenticated job completion records these results.

For analysis, use only one copy of each receipt and its
`(invocationId, attempt)` call identity. Do not add the same job's artifact,
streamed `token_usage` messages, completion usage message or ledger usage to it.
Each attempt sums the valid usage counts attached to its native
`RawResponseCompleted` events. This includes ordinary root responses and root
compaction responses when Codex emits those events; it does not derive usage
from changes in the thread's context-window total. `usageStatus: reported`
requires a successfully completed root turn and no observed response with missing
or invalid usage. `partial` retains known counts when the turn fails or response
coverage is incomplete; `unknown` has no trustworthy usage and omits the counters.
Unknown and absent usage are not zero. A receipt with `truncated: true` is
incomplete. Counters remain separate, including cached input, cache writes and
reasoning output; they must not all be summed as disjoint tokens.

Coverage is explicitly `root_turns_only`. Detached/subagent work, HTTP attempts
without a reported response, process loss and lease loss can leave costs unreported,
and a lost process or rejected stale completion may prevent the receipt from reaching
the controller at all. These measurements therefore do not establish a complete
provider bill. Compare actual models and credential paths separately before
applying prices; diagnostic receipt totals do not authorize new charges.

The proxy preserves reported usage when adapting Chat Completions and Responses.
If a Chat provider returns partial or malformed counts that Codex cannot decode,
the adapter omits typed `usage` and retains the original under
`usage_metadata.metadata.instafy_provider_usage`. The answer can still complete,
but those counters are diagnostic observations, not a complete typed usage report.

Cache counts also depend on the reporting boundary. Codex currently normalizes an
absent upstream cache-write counter to zero, so a zero in a runtime receipt does not
prove the provider reported no cache writes. Cache comparisons should retain the
upstream usage object's field presence and collect every request attempt across the
root, native helpers and isolated workers; missing, invalid or interrupted usage
remains unknown. Deduplicate repeated response identities instead of adding runtime
receipts to the same requests. The controller's current pricing uses input, cached
input and output rates, with no separate cache-write rate. This measurement does not
change that credit policy or establish costs for providers with distinct cache-write
pricing. API list-price estimates also do not establish a subscription customer's bill.

### Ledger guard
Every `org_credit_ledger` insert moves the team balance through the ledger's balance trigger,
under a lock on the team's balance row:
- A debit that would leave the balance below zero is refused unless the row sets
  `allow_overdraft`. No controller path sets it today.
- A credit is always applied, including one that leaves a negative balance still negative.
- A row whose idempotency key the team already has for the same project is skipped without
  moving the balance, also under `ON CONFLICT DO NOTHING` and between concurrent writers. Rows
  without a project are never deduplicated, as in the ledger's unique index.

### Usage metering (record-only)
The controller is starting to meter managed AI from the proxy's reports of exact upstream usage,
beside the reserve-and-reconcile billing above, which still decides every charge. Today it only
records which jobs run on the platform key and which tokens they hold:
- Dispatch writes one `ai_usage_jobs` row for every platform job, in the transaction that enqueues
  it: an agent job whose intent needs AI (not a `terminal_command`) and whose target has no
  credential. Service-role dispatches such as plan workers, lead continuations and queued sends
  without a user get one too. BYO jobs, including the BYO targets of a mixed dispatch, and
  terminal commands get none, so they have no platform lane to meter.
- The row is the job's billing identity and is written once. Its `billing_mode` is `record_only`:
  nothing is posted to the ledger from it. Its `decline_waiver_units` is
  `MANAGED_AI_DECLINE_WAIVER_UNITS` (default `2`) for a skill-mode ambient evaluation, as the
  dispatch's own participation decision classified it, and `0` for every other job, scheduled
  automations included. It is never read from the job payload, which a client or a later decline
  can change.
- Every job token the job lease mints now names its job and lease attempt (`job_id`,
  `lease_attempt`). For a platform job, and only for one, the lease also records the token's
  SHA-256 in the job's row under that attempt, in the lease transaction. BYO and terminal leases
  write nothing there, so they never depend on the metering table. The metering checks still to
  come (the managed-key lease and the usage report) accept only a token recorded that way, so even
  a holder of the proxy signing secret can use only tokens the controller minted for that job
  attempt. The controller's other proxy tokens (the agent-login and runtime-register envelopes,
  and those for its own credential checks, inline completions and conversation titles) carry
  neither claim. Proxies ignore both claims for now and accept tokens with or without them, so the
  controller and the proxy can be updated in either order.
- Those checks verify a job token in one of two modes. Both require a signature with the proxy
  signing secret and the `aud` (`proxy`), `iss` (`runtime-controller`), `exp` and `iat` claims; a
  token missing any of them is refused. The live mode, for the managed-key lease, also enforces
  `exp` and requires that the job is still leased (`agent_jobs.status = 'leased'`) to the runtime
  the token names and that the token is the one recorded for the job's current attempt. Cancel,
  finish and requeue leave the attempt unchanged, so a token stops being live the moment its job
  stops being leased, not when it expires. The settle mode, for the usage report, skips `exp`,
  accepts a token issued within the last 24 hours and requires the token recorded for the attempt
  it names, whatever the job's status now, so a finished job and a requeued job's earlier attempt
  still bill.
- The next step (the managed-key lease and the usage report) must keep two rules. The managed-key
  lease requires a bound live token in every case, with no fallback for an unbound or legacy
  token. A settle takes the job and lease attempt from the verified token, never from the report
  body.

## Controller Endpoints
- `GET /projects/{projectId}/ai-policy` returns `projectId`, `allowManagedAi` and `canEdit` for signed-in space members.
- `PUT /projects/{projectId}/ai-policy` accepts `{"allowManagedAi":false}` or `{"allowManagedAi":true}` from the space owner and returns the updated setting. An active managed lease prevents switching off with HTTP 409.
- `GET /credits/status` — current team credit balance/limit.
- `GET /credits/ledger` — recent burn/refill events. An Instafy AI turn's web searches are a
  `managed_ai_web_search` row of their own (`metadata.promptId`, `jobId`, `webSearch.searches` and
  `cost`). An Instafy AI turn's rows (its `managed_ai_prompt` reserve, `managed_ai_adjustment`
  rows, one per reply of a message to several Instafy AI agents, and `managed_ai_refund`, which
  share the turn's `metadata.promptId`) also carry `chatName`, the title of the chat the turn was
  sent in,
  when the viewer may open that chat by Home's rule (a space of theirs, and a chat that is not
  private or that they created or take part in). Other rows, and a turn in a chat they may not
  open, carry none. With `chatName`, a turn in a space other than the one asked about
  (`projectId`) also carries `spaceName`, that space's name (`""` when it has none).
- `GET /credits/policy` — refill policy, plan catalog, and configured usage rates for metered services (including managed AI prompt costs).
- `POST /credits` — burn/refill ledger events.
- `POST /billing/checkout` — checkout or portal sessions.
- `POST /billing/webhooks/stripe` — Stripe webhook ingestion.

## Stripe Configuration
Required envs (GitHub secrets/vars or local env):
- `STRIPE_SECRET_KEY`
- `STRIPE_WEBHOOK_SECRET`
- `STRIPE_PRICE_ID_PRO`
- `STRIPE_PRICE_ID_SCALE`

## Frontend Flow
- Credits panel calls `/credits/status` and `/credits/ledger` via the controller.
- Credits panel now supports `Log` and `Graph` views over the same shared ledger data.
- Under the balance, one line says what the daily refill does: "Tops back up to 800 credits once
  a day", with the team's own `credit_limit`. That is what the ledger does: once per UTC day, the
  first status read or burn that finds the balance under the limit adds the difference as one
  `auto_refill_daily` row, which the log calls "Daily top-up" (`attempt_daily_refill`). That can
  be at any hour: a day that starts at or above the limit tops up at its first dip below it, so
  the line names no hour. The graph's key calls every credit that came in "Added": a top-up, a
  starting balance or a refund.
- The log shows one row per Instafy AI turn: its reserve, adjustments and refund added up, at the
  time it was sent, named by its chat (`chatName`), or "A chat" when the viewer may not open that
  chat. A turn from another space names that space beside its time (`spaceName`), since chats in
  two spaces can share a name. A turn that cost nothing in the end, refunded in full, has no row;
  a failure whose whole message cost nothing says so in the chat instead ("This message used no
  credits.", "Failed turns" above). Every other ledger row
  is a row of its own ("Daily top-up", "Starting balance", "Hosted machine time", and "Web search" for an Instafy AI
  turn's searches). A row shows its name,
  its time and its amount ("1 credit", "14 credits"), never the model, the AI vendor, a token count
  or an id: the ledger keeps those in each row's metadata. The Usage section says what a message
  costs in credits ("From 1 credit a message", then what it used) and lists only a service that
  costs something while it runs, with how long the balance runs one; never a price per million
  tokens, a service at 0 credits a minute, or what an operator might plan for.
- The log shows the newest 8 rows; Show more reveals the rest of the 100 ledger rows the panel
  loads, 20 at a time, and moves focus to the first row it revealed. A turn whose reserve is
  older than those 100 rows has no row either: its later rows alone would show the wrong amount
  (a refunded turn as "+1 credit"). An adjustment's `cost.reservedUnits`, the reserve an
  adjustment names (`reserveIdempotencyKey`, as a later reply's adjustment in a message to
  several agents does) and a refund say that the turn had a reserve.
- Checkout/portal actions call `/billing/checkout` with `action=checkout|portal`.
- Low-balance copy should direct users to upgrade/refill via the billing flow.
