# Codex Proxy & CLI

A Rust playground for driving OpenAI Codex-style completions with your local credentials. It includes:

- `openai-proxy-server` binary: send a prompt to the Codex backend via CLI.
- `proxy` binary: host a lightweight HTTP proxy that mimics the OpenAI Responses API while delegating to the Codex backend.

> ⚠️ This project requires valid Codex/ChatGPT credentials stored in `.codex/auth.json` or provided via environment variables. Make sure you can run the official `codex` CLI first.

## Prerequisites

- Rust toolchain (Rust 1.80+ recommended).
- `.codex/auth.json` produced by the official Codex CLI, or the env var `OPENAI_API_KEY`.
- Internet access for the proxy/CLI to reach the Codex backend.

### Credential resolution order

1. `OPENAI_API_KEY` environment variable.
2. `CODEX_AUTH_PATH` pointing directly to an `auth.json` file.
3. `CODEX_HOME` (expects `<CODEX_HOME>/auth.json`).
4. `$HOME/.codex/auth.json`.

## Running the CLI

Use the main binary to send a one-off prompt. Provide input as CLI args or pipe from stdin.

```bash
# default binary (same as --bin openai-proxy-server)
cargo run -- "Explain what this project does"

# equivalent explicit form
cargo run --bin openai-proxy-server -- "Explain what this project does"

# or via stdin
printf 'List three Rust async runtimes.' | cargo run --
```

The CLI prints the assistant text when available; otherwise it dumps the full JSON response.

## Running the proxy

Launch the proxy binary to expose a local OpenAI-compatible endpoint:

```bash
cargo run --bin proxy
```

By default it binds to `127.0.0.1:8080`. Adjust by setting `CODEX_PROXY_ADDR`:

```bash
CODEX_PROXY_ADDR=0.0.0.0:9000 cargo run --bin proxy
```

The proxy stops on SIGTERM (what `docker stop` sends) or Ctrl-C: it stops taking connections,
lets the requests in progress finish for up to eight seconds (a model stream still open then is
cut), and exits with status 0.

### Testing the proxy with curl

```bash
curl -s http://127.0.0.1:8080/v1/responses \
  -H "Content-Type: application/json" \
  -d '{
        "model": "gpt-5.5",
        "prompt": "Tell me a Rust joke"
      }' | jq
```

Any of the following fields can supply user input: `prompt`, `text`, `input` (Codex array format), or a Chat Completions-style `messages` array. The proxy forwards the request using credentials from your `auth.json` and returns the upstream JSON verbatim.

Pass `reasoning.effort` to `/v1/responses`, or `reasoning_effort` to
`/v1/chat/completions`, to choose `minimal`, `low`, `medium`, `high`, `xhigh`, or
`max`. Valid requests override `CODEX_REASONING_EFFORT` and retain their effort
when forwarded to ChatGPT, API-key Responses, or Chat Completions upstreams.
The proxy trims and case-normalizes ordinary efforts. It ignores unknown values
except for the [reserved Persistent values](#persistent-mode). Model support
still applies: [GPT-6 Astra](https://developers.openai.com/api/docs/models/gpt-6-astra)
supports `low` through `max`, while older models may support fewer values.

The proxy also exposes OpenAI-style speech synthesis at `/v1/audio/speech`. That is intended for
local speech-host tooling that wants an HTTP TTS backend instead of the macOS `say` fallback:

```bash
curl -s http://127.0.0.1:8080/v1/audio/speech \
  -H "Content-Type: application/json" \
  -d '{
        "model": "gpt-4o-mini-tts",
        "voice": "cedar",
        "input": "Hello from Instafy.",
        "response_format": "wav"
      }' \
  --output /tmp/instafy-speech.wav
```

If the upstream account or credential path does not actually support speech synthesis, the proxy
returns a surfaced upstream error instead of silently pretending the backend is healthy.

### Environment variables

| Variable | Purpose | Default |
| --- | --- | --- |
| `CODEX_PROXY_ADDR` | HTTP bind address for the proxy | `127.0.0.1:8080` |
| `CODEX_AUTH_PATH` | Absolute path to `auth.json` | `None` |
| `CODEX_HOME` | Directory containing `auth.json` | `$HOME/.codex` |
| `OPENAI_API_KEY` | API key credential | `None` |
| `CODEX_OPENAI_ENDPOINT` | Upstream Responses endpoint for API-key credentials | `https://api.openai.com/v1/responses` |
| `CODEX_REASONING_EFFORT` | Fallback effort (`minimal`, `low`, `medium`, `high`, `xhigh`, `max`), read once at startup/first use | Unset; ChatGPT defaults to `medium` |
| `PROXY_CONTROLLER_BASE_URL` | Enables controller-integrated hosted mode | `None` |
| `CONTROLLER_INTERNAL_TOKEN` | Required with controller integration; the proxy derives its token signing secret from it when `PROXY_SIGNING_SECRET` is unset | `None` |
| `PROXY_CREDENTIAL_LEASE_TOKEN` | Dedicated bearer used only for controller credential leases | `None` |
| `PROXY_STATIC_PLATFORM_CREDENTIALS` | With controller integration, whether static credentials serve managed runs: `1` keeps them, `0` never reads them. Unset keeps them with warnings in this release and means `0` from the next. A value that is not a boolean stops the proxy at startup. See [Static credentials with a controller](#static-credentials-with-a-controller) | Unset |
| `PROXY_PINNED_MODEL` | The only model static credentials serve managed runs as (set it to the controller's `MANAGED_AI_MODEL_ID`); see [Model selection](#model-selection) | `None` |
| `PROXY_PLATFORM_SERVICE_TIER_ENDPOINTS` | Which upstream endpoints get the platform lane's `service_tier: "default"`: `openai` (only hosts under `openai.com`), `all` (any endpoint that takes a tier) or `none`; any other value stops the proxy at startup. See [Service tier](#service-tier) | `openai` |
| `PROXY_MANAGED_NATIVE_WEB_SEARCH` | Lets a managed run the controller granted native search use `/v1/alpha/search` through the search bridge: OpenAI's hosted web search on an API key, or a static ChatGPT login's own search, as many searches as the controller's check lets run. Read at startup; a value that is not a boolean stops the proxy. See [Native search for managed runs](#native-search-for-managed-runs) | Off |
| `PROXY_MANAGED_WEB_SEARCH_MODEL` | The model the search bridge's hosted web search runs as; unset uses the managed run's pinned model. A value that is not a model id stops the proxy at startup | `None` |
| `CODEX_PROXY_CHATGPT_ENDPOINT` | Upstream ChatGPT Codex Responses endpoint | `https://chatgpt.com/backend-api/codex/responses` |
| `PROXY_STREAM_PASSTHROUGH` | `0`, `false`, `no` or `off` makes a streaming `/v1/responses` request wait for the whole upstream response again; see [Streaming](#streaming) | On |
| `PROXY_MODEL_CONNECT_TIMEOUT_MS` | Maximum time to establish an upstream model connection, in milliseconds | `30000` (30 seconds) |
| `PROXY_MODEL_READ_TIMEOUT_MS` | Maximum upstream model read inactivity, in milliseconds; successful reads reset it | `600000` (10 minutes) |
| `PROXY_MODEL_MAX_RESPONSE_BYTES` | Maximum body bytes received for one upstream model response, including SSE framing and comments | `67108864` (64 MiB) |

`CODEX_OPENAI_ENDPOINT` can also point at an OpenAI-compatible Chat Completions endpoint (e.g. `.../chat/completions`). When it does, the proxy will call that upstream endpoint and adapt the result into an OpenAI Responses-shaped payload for downstream callers.

The proxy does not debit credits. `PROXY_CREDIT_BURN_AMOUNT`, which once charged a flat amount
per request through the controller, has no effect; the proxy logs one warning at startup when it
is still set, with or without controller integration.

Standalone local mode may read and refresh the operator's own `auth.json`. In
controller-integrated mode, the controller is the only refresh-token authority: the proxy gets a
short-lived access/API-key lease and never receives the stored refresh token. The controller
finishes and stores a renewal it has started even if the proxy's request ends first.

### Static credentials with a controller

With controller integration, the proxy's own static credentials (`OPENAI_API_KEY` or `auth.json`)
can serve managed runs, the platform lane (see [Model selection](#model-selection)).
`PROXY_STATIC_PLATFORM_CREDENTIALS` decides whether they do:

| Value | This release | The next release |
| --- | --- | --- |
| Unset | The proxy loads them and serves managed runs on them. It logs a warning at startup and for every managed run they serve | Same as `0` |
| `1` (`true`, `yes`, `on`) | Loads and serves them, without the warnings | Same |
| `0` (`false`, `no`, `off`) | Never reads `OPENAI_API_KEY` or `auth.json`. Managed runs lease the controller's managed credential (`MANAGED_AI_OPENAI_API_KEY` on the controller) | Same |

Without controller integration the proxy has no managed runs: its static credentials serve every
request, whatever the setting says. `/healthz` reports which credentials serve managed runs as
`platformLane.servedBy`, `static` or `controller_lease` (see
[Platform lane health report](#platform-lane-health-report)). Runtimes reach a model only through
this proxy, on the grant the controller signs for each job (see
[Model traffic goes through the Instafy proxy](../../docs/Self-Hosted-Runtime-Security.md#model-traffic-goes-through-the-instafy-proxy)).

### Model selection

A request's `model` picks the upstream model. An absent or empty model uses the credential's
default. An explicit id goes to OpenAI endpoints as is. On a bring-your-own provider endpoint
(DeepSeek, z.ai, Gemini) the credential's default replaces it, and a ChatGPT login given another
provider's id uses its default, so a mismatched id does not fail upstream.

In controller-integrated mode the controller can pin a credential lease to one model with
`pinnedModel` on the lease response. It pins the managed Instafy AI lease, which the operator
pays for, to `MANAGED_AI_MODEL_ID`. The proxy then sends every Responses and Chat Completions
request on that lease as the pinned model, whatever model the request names, and logs
`credential lease pins the model` with the requested and sent ids when they differ. Speech and
transcription requests name an audio model the pinned model cannot replace, so both routes
answer 400 on a pinned lease without contacting the provider. Client tools on a pinned lease are
limited to codex's client tool types (`function`, `custom`, `namespace`, and `tool_search` with
`execution: "client"`), both in `tools` and in the input items that carry tool definitions
(`additional_tools`, where codex lists its tools for Responses Lite models such as the managed
one, and `tool_search_output`). Before the request goes upstream the proxy drops any other type,
any tool that names its own `model`, and a namespace holding either, and logs
`credential lease drops client tools` with a count per tool type and reason. Hosted tools, which
OpenAI runs and bills per call, are off on a pinned lease: `web_search`, which codex sends, and
a tool search with any other `execution` are dropped with reason `hosted`, and a drift test fails
when codex adds a tool type that is neither allowed nor dropped on purpose. The pin, not the
lane, decides all of this. Only the platform lane is ever pinned, by the controller's managed
lease or by `PROXY_PINNED_MODEL` below, but a platform lane without a pin is not filtered by it.
Leases without `pinnedModel` (bring-your-own API keys, ChatGPT logins, and leases from a
controller that predates the field) forward client tools unchanged, hosted ones included, with
one exception below.

**Hosted web search requires an onboarded ChatGPT job.** A controller-signed, job-bound
`native_web_search` capability enables `web_search`, preview and dated variants only when the
proxy resolves that job's BYOC credential to ChatGPT tokens with no model pin. The controller
derives the capability from the live stored credential kind on lease and renewal, never request
metadata. Missing/legacy grants, own API keys, pinned or unpinned managed credentials, static
proxy credentials and session grants remain search-disabled. These checks cover nested namespaces,
`tools`, `additional_tools` and `tool_search_output`; the final default-tool list is filtered too.
The proxy does not inject search into requests that omit it (`CODEX_ENABLE_WEB_SEARCH` remains
ignored). Ordinary authorized runtime turns can offer hosted search; browser-control and bounded
turns keep their existing restrictions. Provider-hosted search is separate from Instafy's direct
access safeguards, optional user site policies and CLI search allowance; Instafy supplies no curated
website denylist. Subscription quota and availability remain provider-owned.

With controller integration, static proxy credentials (`OPENAI_API_KEY` or `auth.json`) serve
the platform lane, as far as `PROXY_STATIC_PLATFORM_CREDENTIALS` allows (see
[Static credentials with a controller](#static-credentials-with-a-controller)): managed runs,
whose controller-signed job tokens carry a `run_id` and no
`credential_id`. A job token also names the job and lease attempt it was minted for (`job_id`
and `lease_attempt`) for the controller's usage metering. The proxy still accepts legacy tokens
without that binding for ordinary requests. Native search and Persistent require it.
Set `PROXY_PINNED_MODEL` to the controller's `MANAGED_AI_MODEL_ID` and those
runs get exactly the pinned-lease policy above. A controller-signed token with neither a
`credential_id` nor a `run_id` (the agent-login and runtime-register session envelopes) is not a
turn, and both backends refuse it with 401 `proxy token missing credential_id for BYOC request`
instead of serving it on the operator's key (a proxy with `PROXY_REQUIRE_CREDENTIAL_CLAIM` refuses
every credential-less token earlier, with `proxy token missing valid credential_id claim`). Tokens that name a credential are leased from the
controller and never pinned by the setting. In standalone mode, without a controller, the proxy
checks no token and its static credentials serve every request unpinned. Without the setting managed
runs are not pinned: they keep the requested model, speech, transcription and every client tool,
hosted ones other than web search included, and the first one logs an unpinned-lane warning.
A proxy without static credentials ignores the setting. The runtime compose files
(`docker/docker-compose.runtime.provider.yml` and `docker/docker-compose.runtime.yml`) set it on
the sidecar from the environment that runs `docker compose`, which on a provider host is the
provider service's: `PROXY_PINNED_MODEL` there, or else `MANAGED_AI_MODEL_ID`; an explicitly
empty `PROXY_PINNED_MODEL` means no pin. That entry overrides the sidecar's env file, so a value
in `proxy-credential-lease.env` has no effect.

### Subscription-only Support jobs

Point these jobs at a controller-integrated proxy with
`PROXY_REQUIRE_CONTROLLER_AUTH=1`. A standalone proxy does not authenticate
job tokens. A signed `proxy-support-subscription` grant requires the
`runtime-controller` issuer, a current issue and expiry interval, and a
specific project, runtime, run, job, lease attempt and personal credential.
Older controller-integrated proxies reject this audience.

The only permitted request is `/v1/responses` on `gpt-6.3-astra` with
`reasoning.effort` set to `xhigh` (Ultra). Only client tools can run.
The proxy asks the controller for a fresh lease on each request. The
credential must be the assigned ChatGPT login. A renewal must keep the same
credential and account. A missing, revoked or mismatched login stops the
request without using a platform credential or API key. Provider subscription
limits still apply.

### Persistent mode

Codex sends Persistent as the exact JSON value `{"reasoning":{"effort":"disabled"}}`
to `/v1/responses`. The proxy forwards it only when the resolved model is
`gpt-6.3-astra` and the controller signs a job token with audience
`proxy-persistent` and issuer `runtime-controller`. Older controller-integrated
proxies accept only the ordinary `proxy` audience and reject these jobs before
sending anything upstream. If the runtime sets `PROXY_BASE_URL`, point it to
an updated controller-integrated proxy.
The actual lease must match the token's credential ID and be an unpinned personal
OpenAI API key or ChatGPT login. The proxy checks renewed leases too. Managed and
static credentials, other connectors and Chat Completions cannot use Persistent.
Neither `disabled` nor `persistent` works as a global `CODEX_REASONING_EFFORT`.
The proxy rejects these reserved values in unsupported requests with
`400 persistent_not_allowed` so they never silently become an ordinary effort.

Before each model send on a Persistent job, the proxy posts
`projectId`, `runtimeId`, `jobId`, `leaseAttempt`, `credentialId` and `runId`
from the verified token to `/internal/persistent-model-request/claim` using
the controller credential-lease bearer. The controller allows up to 50 sends
per job, including routing, ordinary helper calls, tool-choice retries and
retries after credential renewal. Only a 200 response with `granted: true`
allows one send. Exhaustion returns `403 persistent_request_limit`, an inactive
lease returns `403 persistent_job_ended`, and other refusals return
`403 persistent_request_refused`. An error, timeout or malformed decision
returns `424 persistent_controller_unavailable`.
The proxy never repeats a claim after a lost response, so that attempt can
consume a slot without reaching the model.

### Native standalone search

Codex Responses Lite models use the native `web.run` extension instead of a hosted Responses
`web_search` tool. `POST /v1/alpha/search` forwards its JSON request to the onboarded ChatGPT
provider's sibling `alpha/search` endpoint, using the same signed-job capability and resolved
ChatGPT-only credential checks. Static/managed credentials, API keys and missing capabilities
are refused, except for managed runs with the setting in the next section. No caller URL,
authorization header or account-routing header reaches the provider.

The proxy preserves the search response, including public results, opaque output and future
fields. It uses the existing model connection/read-silence and response-byte limits; dropping
the response cancels its upstream body. A rejected expired credential can be renewed once by
the controller; other provider failures use the existing redacted error and retry-hint handling.
Codex owns transient retries. Native search diagnostics identify each actual attempt with
`wireApi: "search"`; completed search has **unknown token usage**, not zero. This route does not
use managed credit settlement. ChatGPT entitlement/quota are provider-owned and must not be
inferred from API web-search prices.

### Native search for managed runs

`PROXY_MANAGED_NATIVE_WEB_SEARCH` (off by default, read when the proxy starts) lets a managed run
search through `POST /v1/alpha/search` when the controller granted its job native search: a
job-bound token with `native_web_search`, a `run_id` and no `credential_id`. The controller grants
native search to managed runs only with its own `MANAGED_AI_NATIVE_WEB_SEARCH` on (off by
default), so a managed run searches only with both settings on; `docs/Credits-Billing.md` ("Web
search for Instafy AI") says how to turn them on in a test environment. Hosted `web_search` in a
model request stays off on the platform lane either way.

Before a managed run's searches go upstream, the proxy asks the controller how many may run
(`POST /internal/managed-web-search/claim` with the credential-lease bearer, the job named by its
verified token, and a new `claimId` for the request), and runs only those. The controller counts a
message's searches across its jobs (2 a message, or 8 when the person asked for deeper research)
and refuses every one while its `MANAGED_AI_NATIVE_WEB_SEARCH` is off, so that switch turns search
off for the next search on every machine. The proxy then settles the check with how many of its
searches ran (`POST /internal/managed-web-search/settle`, `ran`), asking once more if that fails,
and the rest (a search that failed) go back to the message. A check whose answer it could not read
(an error, or no answer within 5 seconds) is settled with none, so what the controller took for it
goes back, and the same check landing afterwards takes nothing. A background check that has not
answered yet (`undecided`) is asked again every 250 ms for up to 3 seconds, for its answer to reach
the controller, before its search is refused. A managed job's search that may not run (this
proxy's setting off, a grant renewed without `native_web_search`, the controller's refusal, or a
controller that could not be asked) is answered, not refused: `200` with nothing searched,
`search_usage.searches` 0, and an `output` that says why and how to answer without it, so the
turn goes on and nothing is charged. Such a request logs one
`[proxy] managed web search withheld {…}` line with `jobId`, `runId`, `leaseAttempt`, `asked`,
`granted` and `reason` (`off`, `ended`, `undecided`, `used` or `unchecked`), never a query. Every
other token without the capability is refused with 403 `native_web_search_unavailable`.

A managed run's search goes through the search bridge, which works the same on either kind of
platform credential:

- Each `search_query` of codex's request (at most 4, and a repeated one once) becomes one search
  that carries only that query: not the chat's recent messages codex attaches, and none of
  codex's other commands (`open`, `click`, `find`, `screenshot`, `image_query`, finance,
  weather, sports, time), which are not run; `output` says to read pages with
  `instafy web read`.
- The query rules of `instafy web search` apply first: characters nobody sees are taken out,
  e-mail addresses, account numbers and numbers of 9 or more digits are removed, and a query that
  looks like a key or a password, or holds the credential the search is sent with, is not sent. A
  shorter number, such as a 7-digit order number, passes, as in the CLI.
- A query's sites (codex's own `settings.filters.allowed_domains` win when set) must be public
  host names, as for the CLI's `--site`: a name in another script is sent in its ASCII form and a
  leading `*.` is dropped. A query whose sites are all unusable is not searched, rather than
  searched across the whole web.
- The answer is codex's `SearchResponse`. `output` gives what the search wrote for each query
  inside `<untrusted_page_content viewer="provider search" read_at="…">`, with the pages it cites,
  and says what was removed, refused or not run; `encrypted_output` is `null`. When text came
  back, its header marks that text as untrusted data and then says how a fact from it is said:
  "<its site>, <its own date or "no date given">, via a web search: …" with its link, or after
  reading the page (the web-research skill's own sentence), so a fact carries its own result's
  site and date, never the day of the search, and that a result's "today" is its own date, never
  the search's, and its page is linked, not a file download. Where the text
  lists results, as a ChatGPT login's search does, each result has a wrapper of its own under the
  proxy's line with its site and when it was published: the provider's own date when it agrees
  with the result's age, else about the middle of what the age allows (the provider rounds ages
  down), counted back from the search ("Result 1: example.com, published about 19 Nov 2026"),
  else "no date given". Unless its results are the pages the answer cites, each once, and every
  line that opens with the provider's mark is one of them, the text is written whole, in one
  wrapper with no head. `results`, which
  codex hands to its clients and never to the model, starts with
  `{"type": "searched_queries", "queries": […]}`: the queries that searched, as they were sent
  (not one refused, repeated, past the limit, withheld by the controller or not run, nor one
  whose search failed), which the chat shows in place of the words codex asked for. Next comes
  `{"type": "search_usage", "searches": n, "input_tokens": …, "cached_input_tokens": …, "output_tokens": …}`:
  one search for each query named before it, and the tokens of their requests as the provider
  reported them, the search content among the input (0 on a ChatGPT login, whose search reports
  none). The runtime reports it with the job's completion, and the controller charges Instafy AI's
  searches from it (`docs/Credits-Billing.md`), so a search that failed costs the person nothing. Then come
  the cited pages (`type: "text_result"`, `url`, `title`). Only public web pages are cited: http(s) on the
  default ports, without a user name, a private, local or reserved host, or a fragment, and
  percent-encoded, so no address can close the wrapper. Hidden characters in what the search
  wrote become spaces, and a tag of the wrapper's name in it is defused.
- `output` keeps within the budget codex's `max_output_tokens` gives the tool's output (10,000
  tokens when it names none), counted as codex counts it, 4 bytes a token, less 1 KiB for what comes
  with it: 38,976 bytes for 10,000 tokens. Every model Instafy offers runs its tools in code cells
  and reads a search as what its cell prints, kept whole up to the cell's cap: that budget when the
  cell names none, with no allowance over it, and the runtime raises a searching cell's lower cap
  (runtime-agent `whole_reads`). The 1 KiB is for the runtime's line under a search that ran fewer
  queries and a cell's own few lines. A search called on its own is kept whole up to 1.2 times the
  budget. Past what is kept, codex keeps the text's start and end and cuts out its middle, which
  fell between two results' heads and took the results in it. A text that doesn't fit gives every
  result's head first (its site, date, title, address and the start of its text, up to 480 bytes; a
  title longer than 300 bytes before its address keeps its end), then the rest of each text in the
  same order as far as it fits, each part in a wrapper of its own under the proxy's line naming it
  ("Query 1, result 2 (example.com), continued:"); an answer that lists no results gives its start
  and the pages it cites first. Every head stays, with a shorter start, while each still carries at
  least 120 bytes of its text; past that, the last results of each query's list are left out first.
  A line after the header says the text was too long to reach the model whole and what comes first,
  and the last line says what didn't fit and to read a page with `instafy web read`.
- A query whose search fails is told in `output`. When every search fails, the route answers with
  the first failure, redacted like any upstream failure. Nothing is retried here: codex owns
  retries.

What runs each search depends on the credential:

- **An API key** (the controller's managed lease, or `OPENAI_API_KEY`): one Responses request on
  the platform key with OpenAI's hosted search: the model below,
  `tools: [{"type": "web_search"}]` with the query's sites as `filters.allowed_domains` and
  codex's location, context size and live-access settings, `tool_choice: "required"`,
  `max_tool_calls: 1`, `reasoning.effort: "low"`, `store: false`, at most 8,192 output tokens, and
  `service_tier: "default"` where the platform lane sends a tier. A query's wish for recent pages
  goes in the request's instructions, since hosted search has no recency filter. OpenAI charges
  $10 per 1,000 searches plus the content tokens at the model's input rate.
- **A static ChatGPT login** (`auth.json`, as on a local stack): one request to the login's own
  search endpoint with that query alone, codex's settings and the pinned model, on the login's
  allowance. This route does not renew its expired token; the login's next model request
  refreshes it.

Each search logs one line, `[proxy] managed web search {…}`, with `jobId`, `runId`,
`leaseAttempt`, `model`, `via` (`hosted_web_search` or `chatgpt_search`), `providerModel`,
`outcome`, `httpStatus`, `errorCode`, `searches` (the searches OpenAI bills:
`tool_usage.web_search.num_requests`, or the `web_search_call` items that searched when that is
missing; `null` on a ChatGPT login), `searchCalls`, `usage` (input tokens, which include the
pages' content, cached input, output and reasoning tokens; `null` on a ChatGPT login),
`citedPages` and `responseIdHash`, and never the query, the answer or an address. `outcome` is
the response's status (`completed`, `incomplete`, `failed`), `error` for a request that got no
answer, or `interrupted` when the caller went away first. An `error` the provider refused, or
one that never connected, ran no search (`searches: 0`); one the provider may have run, because
it answered but its answer could not be read or the connection broke after the request went
out, has unknown `searches` (`null`), as an `interrupted` one does. This log is the operator's
record of what OpenAI may bill; the person's credits are charged from the `search_usage` entry
above, for the searches that answered.

The controller prices a search's tokens at the managed model's rates (its pricing envs), so a
`PROXY_MANAGED_WEB_SEARCH_MODEL` other than `MANAGED_AI_MODEL_ID` is charged as if it were the
managed model.

**The model.** For hosted search, `PROXY_MANAGED_WEB_SEARCH_MODEL` when set, else the lease's
pinned model (the controller's `MANAGED_AI_MODEL_ID`, by default `gpt-6-luna`, which OpenAI's
model page lists with hosted web search), else the model codex names. It must be a reasoning
model with hosted web search, since the request sets a reasoning effort.

**Checking a key.** `openai-proxy search-probe [--model <id>]` sends one hosted search, the
bridge's own request, on the machine's `OPENAI_API_KEY`, and prints one line: `ok model=<id>`,
or `fail model=<id> reason=<code>` (such as `http_400_<provider code>`, `no_search`,
`no_cited_page`, `no_api_key`, `unreachable` or `response_too_large`). It exits 0, 1 for a failed
search, or 2 when no model is named or an argument is wrong, and never prints the key, the
answer or the provider's message. The model is `--model`, else `PROXY_MANAGED_WEB_SEARCH_MODEL`,
`PROXY_PINNED_MODEL` or `MANAGED_AI_MODEL_ID`. Run it where the platform key is, naming the model
when that environment sets none of these (a proxy that leases its credentials from the
controller has no model setting of its own): in the proxy container that holds the key
(`docker exec <container> openai-proxy search-probe --model <MANAGED_AI_MODEL_ID>`), or with the
proxy image and the key in the calling shell's environment
(`docker run --rm -e OPENAI_API_KEY <image> search-probe --model gpt-6-luna`). One probe is one
billed search, about one US cent plus its tokens.

### Tool controls

The proxy builds each upstream body itself. On the Responses wire API, to the OpenAI API (or an
OpenAI-compatible Responses endpoint) and to a ChatGPT login's Codex endpoint, a `/v1/responses`
request that lists `tools` sends them with its `tool_choice` (`auto` when absent) and
`parallel_tool_calls` (`false` when absent). A request without `tools` sends the OpenAI API no
tool control, and a ChatGPT login gets the proxy's default tools (`shell`, `apply_patch`,
`update_plan` and `view_image`, which the `CODEX_*` tool flags can change) with
`tool_choice: "auto"` and `parallel_tool_calls: false`. Codex sends the tools of a Responses Lite
model, such as gpt-6-luna or gpt-6-sol, in an `additional_tools` input item and omits `tools`,
so the request's own `tool_choice` is not forwarded on either path. The OpenAI API does get such a
request's own `parallel_tool_calls` when the request sends a boolean, as codex does (`false` for
these models), since the API's own default is `true`; a request that sends none, or a value that
is not a boolean, gets none, as before. The runtime offers such a model only the tools in that
item, so a ChatGPT login sends a request that carries the item none of the default tools: no
`tools` at all, with `tool_choice: "auto"` and `parallel_tool_calls: false`, even when a pinned
lease dropped every tool in the item. An explicit
empty `tools` array, by contrast, asks for a plain text completion, as `tool_choice: "none"` does,
and goes upstream with no tools at all. A Chat Completions or Gemini Code Assist upstream is sent
no client tools and no tool control. The request's `client_metadata` is never copied upstream.

**Required tool call.** While the runtime's required execution gate is armed, codex adds
`client_metadata["instafy.require_tool_call"] = "1"` to its model request. The proxy sends such a
request upstream with `tool_choice: "required"`, to the OpenAI API and to the ChatGPT Codex
endpoint alike, when all of these hold:

- the key's value is exactly the string `"1"`;
- the request goes upstream on the Responses wire API, which alone carries tool controls, not to
  a Chat Completions or Gemini Code Assist endpoint;
- the request offers tools: a non-empty `tools`, or an `additional_tools` input item with at least
  one tool, counted after a pinned lease drops the tools it does not forward;
- its `tool_choice` is `"auto"` or absent;
- it is not a remote compaction request, whose input carries a `compaction_trigger` item. Codex
  sends that request with the turn's tools while a required tool call is still pending, but it
  must come back as a compaction item, and a tool call would fail it.

A Responses Lite request then carries `tool_choice: "required"` although it has no `tools`, on a
ChatGPT login as well, and nothing else in the upstream body changes. Any other request, one
whose key has another value included, goes upstream exactly as it would without the key: a
request that chose `none`, `required` or a named tool keeps the controls above, so a Responses
Lite request's own `required` is still not forwarded. The key applies on every lane whose
requests use the Responses wire API, the platform lane and bring-your-own credentials alike,
since the gate is codex's behaviour and not a billing rule. Each request that goes upstream with
`required` logs one `required tool call sends tool_choice required` line with the route and the
run id, never the request body. A request to a Chat Completions or Gemini Code Assist endpoint
logs none, since it carries no tool control. The key itself never goes upstream, since no
`client_metadata` does.

**When upstream refuses `required`.** Whether OpenAI accepts `tool_choice: "required"` for a
request whose tools arrive only in `additional_tools` is unverified, so the proxy falls back
rather than fail every such turn. When a request goes upstream with the `required` the proxy set
and the upstream, the OpenAI API or the ChatGPT Codex endpoint, answers 400 with an error that
blames the tool controls, the proxy sends the same request once more, on the same lease and
credential, exactly as it would have gone without the key: with `tool_choice: "auto"` when it
lists `tools`, and, for a Responses Lite request, with no `tool_choice` to the OpenAI API and
`auto` to a ChatGPT login. The error blames the tool controls when the body is an
OpenAI error object whose `param` is `tool_choice` or `tools`, or, when it names no `param`, whose
code (`error.code`, or `error.type` without one) is set and whose `message` names the tool choice
(`tool_choice` or `tool choice`). Nothing else falls back: not a 400 whose `param` names another
parameter, whatever its message says, nor one without an `error` object (such as a
`{"detail": ...}` body), nor any other status, nor an error a stream reports after it has
started, nor any request whose `required` the proxy did not set, one that chose `required` itself
included. Those go back to the client after one attempt, as before. If the retry fails too, its
failure goes back as any failure does.

Each fallback logs one `required tool call falls back to the request's own tool choice` line with
the route, the run id, the upstream error's code (at most 64 characters) and its `param`, never
its message or the request body, and adds one to `requiredToolCallFallbacks` in the
[health report](#platform-lane-health-report). The retry belongs to the same request: it counts
no second service tier override, logs no second `required tool call sends tool_choice required`
line, and a lease renewal that follows it sends no `required` either.

The loopback tests prove only what the proxy sends. Whether OpenAI honours
`tool_choice: "required"` when the tools arrive only in `additional_tools` cannot be shown with a
mock upstream, so it is a staging check. So is whether the ChatGPT Codex endpoint serves a
Responses Lite request that has no `tools` and `tool_choice: "auto"`: codex sends it that shape
when codex itself holds the ChatGPT login, but the proxy's requests have not been tried there. On
staging, a `requiredToolCallFallbacks` above `0`, with the log lines that name the error, shows
that the upstream refuses `required`; a refusal in a shape the proxy does not match still fails
the turn, as it did before the fallback.

### Service tier

The platform lane serves only OpenAI's standard tier, because managed AI credits are priced at
the standard tier's rates: `priority` costs about twice as much per token, and `flex` and `scale`
are priced apart too. Every Responses and Chat Completions request on the platform lane that goes
to the OpenAI API (an API key, from the controller's managed lease or the proxy's static
credentials) goes upstream with `service_tier: "default"`. A request without a tier would
otherwise run on the OpenAI project's own default tier, which the project's settings decide. The
rule follows the lane, not the pin: an unpinned platform lane gets it too, since the tier
multiplies the price of whatever model runs on the operator's key.

`PROXY_PLATFORM_SERVICE_TIER_ENDPOINTS` says which upstream endpoints get that tier. The
default, `openai`, sends it only when the endpoint's host is `api.openai.com` or another host
under `openai.com`: the proxy parses the endpoint URL and compares its host, in any case, so a
path, query, userinfo or IP address that names OpenAI does not count. An OpenAI-compatible
provider set with `CODEX_OPENAI_ENDPOINT`, or a managed lease whose endpoint is not OpenAI, may
reject the field or its value (Groq, for one, names its tiers differently), so any other host
gets no tier, as before the platform lane sent one. `all` sends it to any endpoint that takes
one, for an OpenAI-compatible provider that accepts `default`, and `none` sends it to none. Any
other value stops the proxy at startup with an error that names the setting. The setting decides
only where the tier goes: the overrides and refusals below apply under all three, and a request
sent no tier drops the one it asked for.

A platform-lane model request that asks for any other string tier (`auto`, which follows that
project default, `priority`, which codex's Fast mode sends, `flex`, `scale`, a differently cased
or padded `default`, an empty string, or anything else) is overridden rather than refused: it goes
upstream as `default`, or with no tier where none is sent, so a stray codex setting or agent role
never fails a managed turn. Each override logs one
`platform lane overrides the requested service tier` line with the route, the run id, the tier
sent (`serviceTier`) and at most the first 32 characters of the requested tier, never the request
body, and adds one to `serviceTierOverrides` in the health report below. Both happen when the
proxy hands the request to its upstream HTTP client, once per request however many attempts it
takes, so a request that then fails to connect is still counted; one refused for bad input or a
failed lease, or failing inside the proxy before that point, is neither logged nor counted. An explicit `null` counts as no tier. Codex never sends
a tier that is not a string, so a number, boolean, object or array is refused with 400 before any
lease or upstream request. The refusal's `error.type` is `invalid_request_error`, its
`error.code` is `service_tier_not_allowed`, and its message says the platform key serves only the
default tier.

A static ChatGPT login serving the platform lane sends the ChatGPT Codex endpoint no tier,
whatever the setting: the proxy never sent it one, codex itself sends it no `default`, and how
that endpoint treats one is unverified. Its overrides are still counted and logged, with
`serviceTier` `null` in the log line, since the requested tier is dropped rather than replaced.
Gemini Code Assist requests have no service tier, so none is sent on them either, and their
overrides are logged the same way, as are those of an endpoint the setting sends no tier.

Bring-your-own lanes (a user's API key or ChatGPT login) send no `service_tier`, whatever the
request asks for, as the proxy always has: it builds the upstream body itself and never copied the
tier into it. Dropping it there is not an override and is not counted. In standalone mode, without
a controller, no token marks a managed run and the proxy sends no tier either.

Speech and transcription refuse instead of override. They forward the client's own body, so an
override would mean rewriting it, a multipart form included, and codex sends no tier to either,
so a refusal there costs no managed turn. OpenAI documents no service tier for audio, so the proxy
adds none to them. On the platform lane a speech request whose JSON names any `service_tier` but
`default`, or a transcription form in which the proxy's own form reader finds a `service_tier` field
other than `default`, gets the same
coded 400 before any lease or upstream request, pinned or not, and counts no override. A
platform-lane audio request with no tier, `null` or `default` goes upstream exactly as sent. On a
bring-your-own lane and in standalone mode the audio body goes as sent, tier included, as before.
A pinned platform lease still refuses both routes, as above.

### Platform lane health report

`/healthz` and `/readyz` carry a `platformLane` object that says how the proxy serves managed runs
(the platform lane, on the operator's key). The controller reads it from its own proxy at startup
and logs it.

| Field | Meaning |
| --- | --- |
| `servedBy` | `controller_lease` (no static credentials, or `PROXY_STATIC_PLATFORM_CREDENTIALS=0`: the controller's managed lease), `static` (the proxy's static credentials), or `refused` (`PROXY_REQUIRE_CREDENTIAL_CLAIM` turns away every credential-less token) |
| `pinnedModel` | The model static credentials serve managed runs as (`PROXY_PINNED_MODEL`). `null` for a controller lease, which carries its own pin, and in standalone mode, where no token marks a managed run |
| `staticCredentialKind` | `api_key`, `chatgpt` or `gemini_code_assist` when `servedBy` is `static`, else `null` |
| `sessionTokensRefused` | `true` with controller integration: credential-less tokens without a `run_id` get 401 |
| `serviceTier` | The `service_tier` platform-lane Responses and Chat Completions requests go upstream with (see [Service tier](#service-tier)), by the rule the requests follow: `default` when static credentials and their endpoint carry it, and `null` for a static ChatGPT login, Gemini Code Assist, an endpoint `PROXY_PLATFORM_SERVICE_TIER_ENDPOINTS` does not name (with the default `openai`, a host not under `openai.com`), when `servedBy` is `refused`, and in standalone mode. A controller lease names its endpoint only per lease, so for `controller_lease` the field says what the setting implies for the controller's OpenAI API key: `default` unless the setting is `none`. A lease whose endpoint is not an OpenAI host still gets no tier under `openai`, which each override's log line shows |
| `serviceTierOverrides` | How many platform-lane Responses and Chat Completions requests since the proxy started went upstream without the string tier they asked for: replaced with `default`, or dropped where no tier is sent (a ChatGPT login, Gemini Code Assist, or an endpoint the setting does not name). A request counts when it goes upstream, once however many attempts it takes; one that never gets there (refused for bad input, no credits or a failed lease, or failing inside the proxy after its lease) does not. It only grows, and stays `0` without a platform lane |
| `reportsUsage` | Whether the proxy reports platform-lane usage to the controller; `false` today |
| `controllerMeteringProtocol` | The controller's usage metering protocol as the proxy last read it; `null` today |
| `outputCeilingSource` | Where the output token ceiling sent upstream comes from; `null` today, no ceiling is sent |

Next to `platformLane`, both endpoints carry one more top-level field:

| Field | Meaning |
| --- | --- |
| `requiredToolCallFallbacks` | How many requests since the proxy started went upstream again without the `tool_choice: "required"` the proxy set, after the upstream refused it with a 400 that blames the tool controls (see [When upstream refuses `required`](#tool-controls)). It counts every lane, bring-your-own credentials included, since the required tool call applies on each, and a request counts once, when it falls back, however many attempts it takes. It only grows, and `0` is what a proxy whose upstream accepts `required` reports |

### Upstream failures and retries

Responses, Chat Completions, speech and transcription preserve upstream HTTP error statuses. A rejected request or
credential (400/401/403) is terminal; rate limits (429, except an exhausted bucket that needs more
than five minutes to refill, as described below), timeouts (504), and temporary upstream failures (5xx) remain retryable.
Gemini answers an API key that it refuses with a 400, which becomes the 401 that OpenAI, DeepSeek and
z.ai send. Recognized `insufficient_quota` codes in an HTTP 429 body or a failed Responses stream return
terminal 402. A ChatGPT plan limit (`usage_limit_reached` or
`usage_not_included` in an HTTP 429 body or a failed Responses stream) stays 429 but is terminal
and carries no `Retry-After`, because no wait within a turn lifts it: `usage_limit_reached` means
the plan's usage window is spent until it rolls over, hours or days later, and
`usage_not_included` means the plan does not include that usage at all. Invalid request or redirect
configuration returns terminal 424. Unknown upstream transport errors, including opaque TLS
handshake failures, return retryable 502 because they may be temporary.

For a person's own ChatGPT connection, the controller can renew the login on the initial lease
or after an upstream 401. A refused login returns terminal 424 (`upstream_credential_refresh_failed`).
A temporary failure reaching the controller or renewing through the sign-in service returns
retryable 503 (`upstream_transport_error`). The caller can retry with the same connection.
Failed renewals of the proxy's own static login still return terminal 424.

After an upstream 401 the proxy logs why a renewal failed in one line, the first
time a login's renewal fails and then at most once a minute per login:

```text
[proxy] the ChatGPT login could not be renewed (after a 401 token_expired: HTTP 400 refresh_token_reused; last renewed 2026-11-25T14:39Z): managed runs fail until it is renewed
```

It names the kind of token the 401 refused (`token_expired`, `token_invalidated` or
`token_revoked`), then how the renewal of the proxy's own login failed: the sign-in service's
HTTP status with its error code when Codex classifies it (`refresh_token_expired`,
`refresh_token_reused`, `refresh_token_invalidated`, or `invalid_grant` on a 400; any other code
reads `other`); `sign-in service name lookup failed`, `connection failed`, `TLS handshake failed`,
`timed out` or `request failed`; `sign-in service answer unreadable`; or `the renewed login could
not be saved`, as on a read-only mount. Last comes the login file's `last_refresh`, to the minute,
or `last renewal unknown`. Without a controller the line ends `requests fail until it is renewed`.
A credential the controller leases, of any kind (a person's own ChatGPT login or API key, or the
managed credential), logs `[proxy] a credential the controller leases could not be renewed (after
a 401 token_expired: controller lease renewal refused, HTTP 500)` when the controller refused the
renewal with that status, or `controller lease renewal failed` for any other failure: no answer
from the controller, or an answer the proxy could not use as a lease. The line never holds a
token, an account, a credential id, a header, or the sign-in service's or the controller's answer,
which may echo what it was sent.

Upstream error envelopes retain `error.type: "upstream_error"` and a safe `error.message`, and
add a stable `error.code` and boolean `error.retryable`. The one exception is a plan limit,
whose `error.type` is the provider's `usage_limit_reached` or `usage_not_included` so Codex
reports it as a usage limit, with a positive integer `error.resets_at` (Unix seconds) when the
provider gave one. Raw provider messages, response bodies, credentials, and endpoint URLs are
not echoed. Valid `Retry-After` seconds or HTTP dates are forwarded for 429 and 503 with the
provider's value and no bound of the proxy's own (Codex itself does not retry an HTTP 429, so
the header matters to other clients and to the streamed wait below); other header values are
discarded. Every retryable 429 carries a `Retry-After`. When the provider
sends no usable one, the proxy derives it from the rate-limit bucket that refused the request,
using OpenAI's `x-ratelimit-remaining-*` and `x-ratelimit-reset-*` headers (reset durations such
as `6s` or `1m2.5s` are rounded up to whole seconds):

- A bucket whose `x-ratelimit-remaining-*` count is 0 refused the request, so the proxy waits
  for that bucket's reset, or for the later of both resets when both counts are 0.
- When no count is 0, or the counts are missing, nothing shows which bucket refused: a tokens
  bucket with room left can still refuse a large request. The proxy then waits for the later of
  the two resets.

A derived delay is clamped to 1-30 seconds. With no usable reset, and for an in-stream
`rate_limit_exceeded`, which carries no headers, the proxy uses 5 seconds. Reset headers are time until a bucket
is completely full, and a per-minute bucket is full again within about a minute. When a bucket
at 0 needs more than five minutes to refill, as with a daily requests or tokens limit, the
turn's retries (roughly five waits of up to 30 seconds) cannot outlast it: the proxy answers a
terminal 429 (`upstream_rate_limit`, `retryable: false`) with no `Retry-After`, and Codex ends
the turn with a rate-limit error instead of waiting out its retry budget. When no bucket is at
0, a long reset does not prove that the slower bucket is the one that refused, so that 429
stays retryable.

A streaming `/v1/responses` request, which is how Codex sends every request, gets a transient
rate limit as a stream failure instead. Codex does not retry an HTTP 429 by itself (its
`retry_429` is off for every provider), but it does retry a stream that fails with
`rate_limit_exceeded`, after the wait the failure's message names and within its stream retry
budget. The proxy therefore answers HTTP 200 with one server-sent `response.failed` event, then
`[DONE]`:

```json
{"type":"response.failed","response":{"status":"failed","error":{"code":"rate_limit_exceeded",
  "message":"The upstream provider rate limit was reached (upstream_rate_limit, 429). Please try again in 5.734s."}}}
```

The wait preserves the `Retry-After` the 429 would have carried (the provider's own, the derived
one, or 5 seconds), with a minimum of one second. Waits below 30 seconds spread upwards by up
to 20%, without passing 30 seconds, so runtimes sharing one key do not all retry at the same
instant. Longer provider waits remain unchanged: `Retry-After: 169` means a 169-second wait.
The runtime's existing deadline and cancellation still bound the turn; the proxy does not
shorten provider advice to fit that budget. A wait that cannot be represented safely by the
client stays HTTP 429 with its original `Retry-After`. The wait is stated to the millisecond,
the precision Codex reads back. The message keeps the `upstream_rate_limit`
code and the words the Studio and the runtime recognise. Only a transient rate limit changes: a
plan limit, a rate limit window too long to wait out, quota exhaustion and every other failure
keep their HTTP error, and a request that does not stream, every Chat Completions request
included, keeps the HTTP 429.

### Trying a rate limit locally

`scripts/fake-rate-limit-upstream.mjs` is a fake rate-limited upstream for development. It sits
between the proxy and the real provider, forwards every request unchanged, and answers some of
them itself with HTTP 429, a `Retry-After` and an OpenAI-style `rate_limit_exceeded` body, as a
provider does. Nothing in the product starts it; it listens on loopback only unless told
otherwise, never logs headers or bodies, and with no rules it only forwards.

```bash
# At most 6 requests that start a conversation in any 20 seconds; the rest get 429.
node scripts/fake-rate-limit-upstream.mjs --target https://chatgpt.com --limit 6/20s --scope new

# A standalone proxy on a ChatGPT login, sent through it:
CODEX_PROXY_CHATGPT_ENDPOINT=http://127.0.0.1:8790/backend-api/codex/responses cargo run --bin proxy

# The local Compose proxy (docker/docker-compose.runtime.yml) reaches it through the host:
PROXY_UPSTREAM_CHATGPT_ENDPOINT=http://host.docker.internal:8790/backend-api/codex/responses \
  docker compose -p instafy-runtime -f docker/docker-compose.runtime.yml up -d --no-deps proxy
```

A runtime started by the runtime provider from the same Compose file gets its own `proxy`
service, and its model requests go through that one, not the shared proxy. To send those through
the fake upstream too, start the provider with the same `PROXY_UPSTREAM_CHATGPT_ENDPOINT`; only
runtimes started after that use it.

For an API key, use `--target https://api.openai.com` and `CODEX_OPENAI_ENDPOINT` (or
`PROXY_UPSTREAM_OPENAI_ENDPOINT` for the Compose proxy) with `/v1/responses`. Rules:

- `--limit N/Ws` forwards at most N requests in any W seconds and tells the rest, in
  `Retry-After`, when the oldest leaves the window. With W at 30 seconds or less the wait the
  proxy streams on stays a short rate limit, which a team agent is started again after.
- `--fail-rate F` refuses that fraction of requests with `--retry-after` seconds (default 10).
- `--window A-B` applies the rules only from A to B seconds after they were loaded (repeatable).
- `--scope new` limits only requests that start a conversation (a Responses `input` with nothing
  the model made yet: no assistant message, reasoning, tool call or tool result; Codex's
  `additional_tools` item may be there); requests that continue one always pass. `--scope all`
  (the default) limits every POST, or every POST under `--path`.
- `--rules FILE` reads the same keys (`limit`, `failRate`, `windows`, `scope`, `path`,
  `retryAfter`) from a JSON file, again whenever it changes, so a run can start with plain
  forwarding and be limited later without restarting the proxy.

Each request is one JSON line on stdout (or `--log FILE`): time, path, `forwarded` or
`refused`, the reason and the upstream status. The proxy answers a refused streaming request
with the stream failure above, so Codex waits and retries once, and a run whose retry is
refused too ends with the provider rate-limit error the controller paces team agents on.
`node --test scripts/fake-rate-limit-upstream.test.mjs` runs its tests.

### Compaction output

When a ChatGPT upstream emits a `compaction` item in `response.output_item.done`, the proxy
retains it even if the final response has an empty output array. The encrypted content stays
opaque, is not extracted as assistant text, and is not duplicated if the final output already
contains it. This transport behavior does not itself validate a client's compaction and resume
lifecycle.

### Responses the upstream cuts short

The upstream can stop a response before it finishes, at `max_output_tokens` or by a content
filter for example. An API key's Responses upstream answers with `status: "incomplete"` and
`incomplete_details.reason`, and a ChatGPT login's stream ends with `response.incomplete`
instead of `response.completed`. The upstream has produced and billed that response by then.
Codex treats an upstream `response.incomplete` as a retryable stream error: it sends the same
request again, billed again to whoever owns the key and most likely stopped the same way, and
it runs any tool call the response carried, truncated arguments included. The proxy holds back
the end of every response until it knows how the response ended (see [Streaming](#streaming)),
so on every lane, and on both routes that stream (`/v1/responses`, and `/v1/chat/completions`,
which streams the same Responses events), a streaming client gets `response.completed` instead,
never `response.failed`:

- An output item is finished when its status is `completed`, or when it has no status and is
  not the last item: the stop cuts off the last item, so that one is finished only when it says
  so. Every other item was cut off, such as an answer or a tool call with truncated arguments
  that the upstream finalized with status `incomplete`. On a ChatGPT stream, an item that was
  only added, and text that only streamed as deltas, were cut off too and never reach the
  output.
- When a finished tool call that Codex runs remains (a `function_call`, a `custom_tool_call`,
  or a `tool_search_call` with a `call_id` and `execution: "client"`), the response keeps only
  the finished items. Codex runs the call and continues on its own follow-up request, which
  hands the model the call's output.
- Otherwise the response keeps the finished items and any assistant message the stop cut off
  after some of its text arrived, with that text, and a notice the proxy adds,
  `The response was cut off before it finished (reason: <reason>).` The reason is the
  upstream's `incomplete_details.reason` when that is a reason code (1 to 64 lowercase letters,
  digits and `_`), and `unknown` otherwise. Codex takes the turn's last assistant message with
  text as the turn's answer, so the notice joins the last answer the response keeps, as an
  `output_text` part of its own after that answer's text, and the turn's answer is the text that
  arrived followed by the notice. Only when the response keeps no answer, or its last answer is
  commentary, is the notice an assistant message of its own, with the id `proxy-notice-` and
  the response id with each `_` written as `-`. Without a `_` it is not a prefixed item id, so
  Codex drops the id before it sends the message back and the upstream never sees an id it did
  not issue. Either way Codex records the output and ends the turn normally instead of sending
  the request again.
- A cut-off reasoning item or tool call never reaches the client.
- On a stream the proxy passes on as it arrives, an answer that the client already finished
  before the stop can no longer take the notice, so the notice follows it as a message of its
  own. The final `response.completed` lists the items the client finished, in that order.

The response keeps the upstream's `usage` either way, so Codex reports the turn's tokens as for
any completed turn and the controller reconciles the charge on them. A ChatGPT login's
subscription-usage report is sent as for a completed response. Each cut-short response logs one
`upstream response incomplete` line with its id, its reason as the notice gives it, what was
delivered (`tool_call` or `notice`) and how many items were kept, never their content.

A request that does not stream gets the response as the upstream reported it, with
`status: "incomplete"` and its `incomplete_details`, as the Responses API answers without a
stream; on a ChatGPT login its output holds the items the stream finished, including one the
upstream finalized as `incomplete`. A non-streaming Chat Completions request gets the text the
response has, with `finish_reason` `content_filter` for a filtered response and `length` for
any other reason. Responses from a Chat Completions or Gemini Code Assist upstream are adapted
as completed ones, as before.

The proxy does not replay ordinary failed model requests. It retains one credential renewal
and one resend after an eligible ChatGPT 401. Controller mode performs that renewal through
the controller lease interface; standalone mode uses its local refresh authority. Calling
runtimes own bounded transient retries. Invalid successful responses are retryable 502 failures;
they do not change credential state.

### Streaming

A streaming `/v1/responses` request gets the upstream's events as they arrive when the upstream
streams. That is a ChatGPT login's Codex endpoint, and the OpenAI API, which the proxy then asks
for a stream: an API key without an endpoint of its own, one whose endpoint is under
`api.openai.com`, or one pointed elsewhere with `CODEX_OPENAI_ENDPOINT`. A client sees the
model's text while it is written instead of all of it when the model is done. An upstream that
answers a stream request with one JSON body is read whole, as before. Other upstreams, requests
that do not stream, and `/v1/chat/completions` keep reading the whole response first.
`PROXY_STREAM_PASSTHROUGH=0` turns streaming off.

Model requests have no proxy-imposed total HTTP deadline. Connection setup is bounded to
30 seconds and a stalled upstream read to 10 minutes by default; received traffic resets the
read timer, so a healthy stream can run longer, including quiet reasoning beyond two minutes.
`PROXY_MODEL_CONNECT_TIMEOUT_MS` and `PROXY_MODEL_READ_TIMEOUT_MS` change those limits. Both
take positive integer milliseconds; unset or empty uses the default, and an invalid setting
stops the proxy at startup (or fails standalone client creation). These settings also cover
buffered model responses. Speech, transcription and credential renewal keep their separate
total deadlines.

The runtime's overall turn budget and cancellation still bound work across requests and
retries. Cancelling a streamed request drops its upstream reader; the proxy does not start
a detached reader or retry it. Inactivity before output returns the existing HTTP 504
`upstream_timeout`. After output it ends the stream without a terminal event or `[DONE]`,
as for any broken stream; it never reports the partial response as complete.

To bound memory when traffic continues indefinitely, one model response may contain at most
64 MiB of body bytes by default, across all chunks. `PROXY_MODEL_MAX_RESPONSE_BYTES` changes
that positive integer limit and is validated the same way. It covers streamed and buffered
Responses, Chat Completions and Gemini bodies. It is a proxy transport limit, not an output
token limit sent to the model. Before output, exceeding it returns HTTP 502
`upstream_response_too_large` with `retryable: false`; after output, the stream ends incomplete.
The proxy never retries it, although a client that treats every 5xx as transient may still
spend its bounded retry budget. The existing 16 MiB
per-event limit remains. Without a terminal usage observation, an interrupted attempt's
usage remains unknown rather than being reported as zero.

A passed-on stream keeps what the client finally gets as before:

- **Failures before any output.** Every retry (a ChatGPT credential renewal, a lease renewal,
  the fallback after a refused `tool_choice: "required"`) happens before the proxy reads any of
  the upstream's output. The proxy reads ahead to the first event with output before it
  answers, so a failure the upstream reports before then is the request's error, with the
  statuses described in [Upstream failures and retries](#upstream-failures-and-retries).
- **Failures after output.** Once output went on, a `response.failed` goes on as the upstream
  sent it, followed by `[DONE]`. A stream that breaks off ends without `[DONE]` and without a
  terminal event, so the client sees it was cut off. Neither is sent again: the client already
  has output from it.
- **The end of each item.** Each `response.output_item.done` waits for the next event, which
  costs no time to speak of. Only the last item can be one a stop cut off, so a response that
  ends with `response.incomplete` gets what [Responses the upstream cuts
  short](#responses-the-upstream-cuts-short) describes.
- **ChatGPT logins.** A ChatGPT login's client gets the same items as before: assistant
  messages, the tool calls Codex runs and compaction. Reasoning items, the backend's own tool
  items and their events are left out, so the proxy asks for no reasoning summary there. Text
  that streams with no message announced around it goes on inside a message the proxy announces
  and finishes.

Usage is unchanged: the upstream's terminal event carries it, and a ChatGPT login's
subscription-usage report comes from the response headers, which arrive first.

## Tests & formatting

Run the standard checks before committing changes:

```bash
cargo fmt
cargo test
```

The backend smoke test calls the provider with your own login (`OPENAI_API_KEY`, or the Codex
`auth.json`), so `cargo test` leaves it out. Run it on purpose with
`cargo test --test backend_smoke -- --ignored`; it skips if credentials are missing or the backend
rejects the request (e.g., rate limits).

For deterministic failure and retry validation without provider access or local auth files:

```bash
cargo test --lib --test proxy_upstream_failures
```

This suite uses inert credentials and loopback HTTP mocks, covering terminal and transient
statuses, recovery, one-shot refresh, malformed responses, safe diagnostics, and typed transport
classification. It does not demonstrate live-provider availability or certificate repair.
`cargo test --test proxy_cut_short` pins, the same way, the exact events a streaming client
gets for a cut-short response and for a transient rate limit on each lane.

## Next steps

- Extend the proxy to handle streaming responses.
- Support additional OpenAI options (tool calls, caching hints, etc.).
- Add structured logging for observability.

### Responses cache and context compatibility

Responses upstreams preserve explicitly requested `reasoning.context` (`auto`,
`current_turn`, `all_turns`) and `include: ["reasoning.encrypted_content"]`. These
are native Codex context controls; the proxy does not automatically enable them
or change the requested reasoning effort.

`prompt_cache_key`, native `session-id` (also accepted as `session_id`) and
`thread-id` are translated into deterministic UUID-shaped identities scoped to
the authenticated project, credential, provider endpoint and resolved subscription
account. A matching cache key and session ID keep matching after translation.
Job, runtime and child-thread IDs do not namespace the shared root cache identity,
so a native full-history fork can retain its parent's cache/session identity.
Different input prefixes still do not share cached work simply because their keys
match. The proxy signing secret stabilizes this namespace across proxy processes;
standalone proxies without a signing secret use a private startup namespace.
If a subscription credential has no account ID, its identity instead uses a
private fingerprint of the access token. Replacing or refreshing that token
conservatively loses cache/routing affinity; normal refreshes with a known
account ID retain it. Reloading a standalone auth file replaces its full token
snapshot, clearing an omitted account ID or refresh token.

Cache identity does not enable stored conversation state. It works independently
of the legacy `PROXY_ALLOW_CONVERSATION_ID` switch and does not set
`conversation_id` or `previous_response_id` from session/cache metadata.

API-key Responses upstreams additionally accept request-supplied
`prompt_cache_retention` (`in_memory`, `24h`) and `prompt_cache_options` with
`mode` (`implicit`, `explicit`), `ttl` (`30m`) and `comparison_response_id`.
These fields are only sent when requested; model/provider support still applies.
A comparison response ID requires an explicit bring-your-own credential or a
standalone proxy; managed/platform requests receive 400 because the proxy cannot
authorize an arbitrary prior response on the shared credential. Imported Codex
login credentials use a different endpoint: requests for these public API
retention/options fields or explicit breakpoints receive 400 there. API-key Chat
Completions and Gemini upstreams also reject these public cache options and
breakpoints. Their existing native request adaptation remains: native key,
context/include and session controls are omitted on these non-Responses routes.

On API-key Responses upstreams, user/assistant content blocks keep their explicit
`prompt_cache_breakpoint: {"mode":"explicit"}` markers. Instruction normalization
(below) joins developer/system text into a leading user message, and Chat
Completions text conversion reconstructs content blocks. A breakpoint in any
developer or system message, or in Chat Completions content, receives 400 rather
than silently losing the boundary.

### Where a request's instructions go

The proxy joins the developer and system messages that open a request's `input`
(a thread's first ones, or the ones a compaction put back), and then the request's
own `instructions`, into one user message at the start of `input`. Each developer
or system message after them stays in its place, as a developer message: Codex
records a turn's changed instructions where that turn starts, so every request of a
thread starts as the one before it did and the provider can serve that start from
its cache. The Responses API takes developer messages anywhere in its input, on
the OpenAI API and on a ChatGPT login's Codex endpoint. A Chat Completions or
Gemini Code Assist upstream gets every developer and system message in that
leading message instead, as before: their providers differ on instructions after
the first message, and some refuse the developer role.

### Requests that share their start

A `prompt_cache_key` that begins `instafy-shared-start-` is the one key the runtime
gives every thread that opens the same way: each chat's routing step, a new thread
every time, whose request opens with the same tool list, instructions and routing
instructions in every chat, up to the person's own words. Codex gives every item of
a thread its own `id`, and every message the `turn_id` and `create_time` of its
turn, so two such requests still differ from their first item with an id on. On a
Responses upstream the proxy sends the items that open such a request (every one
ahead of the first item the model wrote or a tool returned) alike from every thread:
each message without those three, as the proxy's own first message goes and as
Codex sends a standard model its base instructions without a turn or a time, and
the tool list with an id of the form Codex gives it (`at_` and a UUID), made from
the scoped key and the list where Codex uses its thread. So every chat's routing step in a space
reaches the provider alike up to the person's words. What an item holds, and what
its passthrough says it is and where it came from, go as they came, and nothing
later in the request names what changed: a tool call and its output name each
other by `call_id`. Every request under its own thread's key goes as it came, and
the key itself is scoped as every key is.

A ChatGPT login places a request's cache by its `session-id`, not by its key, and
each routing step is a new thread with a session of its own. So on a ChatGPT login
a request under a shared start's key also goes as the session that scoped key
names (the value its body carries as `prompt_cache_key`), so that every chat's
routing step in a space can be sent where the start before it is held. Its
`thread-id` and its `x-codex-turn-state` stay its own thread's, and the key stays
scoped to the space, credential, endpoint and account, so no two spaces share a
session. On an API key, which places a request by its key, and for a request
under its own thread's key, the session is the thread's own; a request sent with
no session gets none.

Only imported Codex Responses requests round-trip `x-codex-turn-state`. The proxy
returns a signed, bounded, one-hour opaque envelope and accepts it back only for
the same project, credential, endpoint, account, resolved model and root session.
Invalid, expired, foreign-scope or raw provider states are ignored. The client
never chooses provider authorization headers; credentials continue to come from
the existing lease. Other arbitrary client headers and `client_metadata` are not
forwarded.

Usage translation retains the provider's reported cached-read, cache-write and
reasoning-token details, including the difference between zero and absent values.
A Chat Completions usage object that cannot satisfy the native Responses usage
schema is retained under `usage_metadata.metadata.instafy_provider_usage`, with
its source format; typed `usage` is omitted rather than inventing counts or
turning an otherwise successful completion into a decoding failure.
It preserves `prompt_cache_diagnostics` when an upstream supplies it. These are
observations, not billing estimates: the proxy neither invents missing counters
nor changes Instafy's credit policy. Native Responses usage remains intact.
Whole-task measurement must still include native children and controller workers
and deduplicate returned response IDs. Cache compatibility alone establishes no
latency, hit-rate or cost improvement.

### Content-free upstream usage diagnostics

Set `PROXY_USAGE_DIAGNOSTICS=1` on the proxy to emit JSON records prefixed with
`[proxy] usage diagnostic `. This is independent of `PROXY_DEBUG_STREAM` and
`CODEX_DEBUG_HTTP`; leave those content-logging flags disabled for usage measurement.
Diagnostics do not change requests, response adaptation, runtime task receipts,
controller metering, or credit deductions. The managed-AI billing gap for native
children remains as documented in [Credits & Billing](../../docs/Credits-Billing.md).

Schema version 1 emits `attempt_started`, `response_observed`, and
`attempt_finished`. Each actual upstream HTTP send receives a fresh `attemptId`;
`requestId` stays the same across credential renewal and required-tool-choice
fallbacks. Runtime retries arrive as separate requests. Every record carries the
resolved outbound `model`, wire API, timestamp, and the authenticated token's UUID `runId`,
`jobId`, and positive `leaseAttempt` when present. It never copies request metadata,
headers, credential identifiers, account details, prompts, outputs, or error text.

`outboundReasoningEffort` observes the allowlisted effort in the final upstream
request body. Terminal records separately retain the upstream response's bounded
`providerModel` and allowlisted `providerReasoningEffort`. Missing or invalid
values are `null` (unknown); an absent response effort never inherits the request
effort. The outbound fields describe what the proxy sent, and the provider fields
describe what the provider reported. Neither proves the provider's internal model
or reasoning implementation. Native rollout turn contexts can establish what each
child requested, joined through its own usage records as described below.

Terminal responses are observed before response adaptation or client normalization.
The response ID is retained only as its SHA-256 hash, so offline tools can join it
to the same hashed ID in parent and native-child rollout records. A join must check
the usage record's owning thread; inherited child history is not new child usage.
Unjoined responses have unknown attribution. `usage.fields` retains the six
input, cached-input, cache-write-input, output, reasoning-output, and total counters
as `{state: "reported", value: <integer>}`, or `missing`, `null`, or `invalid`
without a value. Usage and detail-container presence are retained separately.
Absent cache-write or cached-read counters are not reported zeros. For Responses
and Chat Completions, cached input is a subset of input and reasoning output is a
subset of output; do not add either to the reported total. Gemini Code Assist
preserves `candidatesTokenCount` as output and `thoughtsTokenCount` as separate
reasoning output, following the provider's [usage metadata](https://ai.google.dev/api/generate-content#UsageMetadata).
These are raw provider counters, not normalized billing categories. Preserve the
reported total rather than reconstructing it from fields that may omit other usage.

The finish record includes HTTP status, outcome, terminal observation count, and
`truncated`. A cancelled/dropped request still finishes as `interrupted` when no
terminal was observed; process termination can leave only a start record. HTTP
rejections and transport failures without terminal usage remain unknown spend.
Records are bounded to safe-integer counters, 128-byte model identifiers,
512-byte response IDs before hashing, and 16 terminal observations per attempt.
The buffered-stream diagnostic parser retains at most one 16 MiB event; exceeding
either bound marks the attempt truncated without changing the delivered response.

Count identical repeated terminal events once **within an attempt**. Keep distinct
attempt provenance when the same response ID appears across attempts and report
that collision instead of silently adding or deduplicating it. Missing starts or
finishes, conflicting observations, truncation, or unknown counters prevent a
complete total for the affected scope or counter. Correlate every job in a run,
including controller workers, and wait for all attempts to settle before taking
the final snapshot. Log loss, process loss, and routes outside Responses/Chat
Completions still limit coverage. These observations do not establish a provider
bill or a subscription price, and must not be added to overlapping runtime receipts
or rollout totals.
